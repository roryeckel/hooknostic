import { type ChildProcessWithoutNullStreams, execSync, spawn, type SpawnOptions } from "node:child_process";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { chmod, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo, Socket } from "node:net";
import { userInfo } from "node:os";
import { basename, dirname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

import { expect } from "vitest";

import { dialectOfStatedShell } from "@hooknostic/adapter-opencode";
import type { ProjectComponents } from "@hooknostic/agent-plugin";
import type { HarnessAdapter, ProjectComponentOptions, TargetSpec } from "@hooknostic/core";
import { applyProject, dispatcherRuntimePolicy, reconcileProject } from "@hooknostic/core";
import { buildPluginIR, bundleRuntime } from "@hooknostic/core";
import type { CapabilityId, EventFieldId, HookEventName, RuntimePolicy, ShellDialect } from "@hooknostic/sdk";
import { DEFAULT_RUNTIME, definePlugin, hook, HOOK_EVENT_NAMES } from "@hooknostic/sdk";
// The fixtures entry, not the package index: the capture drivers import this
// module under plain Node, where the contract suite's vitest import fails.
import { declinedFixtures } from "@hooknostic/testkit/fixtures";

// @ts-expect-error The shared environment-name helper is plain JavaScript.
import { deleteNames, withoutClaudeSession, withoutNames } from "../../../scripts/environment-names.mjs";

// The product defaults, spread rather than copied: a lane that restated them
// would drift the moment DEFAULT_RUNTIME changed, which is the divergence
// ADR-0039 removed. Each native deadline is the hooks' budgets plus the process
// allowance, which is what gives a contended host time to start `cmd.exe` and
// `node.exe` (.capture/codex-hook-failure).
const RUNTIME_POLICY: Required<RuntimePolicy> = { ...DEFAULT_RUNTIME };

/**
 * A playback hook's own handler budget, or undefined to inherit the policy's.
 *
 * SessionEnd declares 2s because Codex clamps that event to 3s: the allowance
 * shrinks to the 1s that is left, and asking for the 5s default would leave the
 * dispatcher's budget itself above the cap, which the build refuses. Every other
 * hook inherits the product default; a capture reproducing a tighter native
 * timeout overrides `hookTimeoutMs` and `processAllowanceMs` together.
 */
function playbackHookTimeoutMs(event: HookEventName, override?: number): number | undefined {
  return event === "session.end" ? 2_000 : override;
}

const require = createRequire(import.meta.url);

export interface PlaybackBuild {
  project?: boolean;
  artifactDir: string;
  runtimePath: string;
  tracePath: string;
  events: HookEventName[];
  fields: readonly EventFieldId[];
  /**
   * Every file on disk the runtime bundle was built from (bundleRuntime's
   * esbuild metafile); undefined when esbuild reported none, which means
   * unknown, not empty.
   */
  bundleInputs?: readonly string[] | undefined;
}

export type ModelProtocol = "anthropic-messages" | "openai-responses" | "openai-chat";
export type PlaybackScenario = "rewrite" | "block" | "fail" | "continuation";
// These model-side envelopes are constructed test inputs, not captured hook
// payloads. Keep their evidence boundary and promotion procedure explicit in
// .capture/harness-playback/README.md.

export interface ModelPlayback {
  baseUrl: string;
  requests: unknown[];
  errors: string[];
  urls: string[];
  /**
   * How many agent turns (model requests carrying tools) have been served. A
   * request answered by discovering a tool or waiting for its server is not one.
   */
  readonly turnCount: number;
  close(): Promise<void>;
}

/**
 * Overrides for a lane exercising something other than the default boundary.
 *
 * A mode other than the adapter's first is a different delivery path, whose
 * effect channels the default does not evidence (ADR-0011, sixth amendment);
 * such a mode may also be established only above `referenceVersion`, which is
 * why the version travels with it.
 */
export interface PlaybackTargetOverride {
  components?: ProjectComponents;
  componentOptions?: ProjectComponentOptions;
  project?: boolean;
  delivery?: TargetSpec["delivery"];
  version?: string;
  /** Written into every trace line, to tell apart copies sharing one trace file. */
  label?: string;
  /**
   * Give the tool.before hook `match: { kind: "shell" }`, so the generated
   * native matcher (where the adapter emits one) is part of what the drive
   * exercises. The default hook matches every tool and emits no matcher.
   */
  shellMatch?: boolean;
  /**
   * Every hook's handler budget except session.end's, replacing the inherited
   * policy budget. For a capture that reproduces a tighter native timeout:
   * set `processAllowanceMs` too, since the deadline is their sum.
   */
  hookTimeoutMs?: number;
  /**
   * The process allowance for this build, replacing the product default. The
   * native deadline is the hooks' budgets plus this.
   */
  processAllowanceMs?: number;
  /**
   * The build's `runtime.onHookError`, replacing the product default. It
   * reaches both the dispatcher's policy and the generator, which emits the
   * native `onFailure` switch from it.
   */
  onHookError?: RuntimePolicy["onHookError"];
}

function targetFor(adapter: HarnessAdapter, output: string, override: PlaybackTargetOverride = {}) {
  return {
    id: adapter.id,
    version: override.version ?? adapter.harness.referenceVersion,
    delivery: override.delivery ?? adapter.supportedDeliveries()[0]!,
    output,
  };
}

/**
 * Events whose `observe` cell resolves for the build: the adapter's
 * referenceVersion, or the version an artifact is built for, where a newer
 * profile can observe more (Codex's model.request.before from 0.171.0).
 */
export function observedEvents(adapter: HarnessAdapter, version?: string): HookEventName[] {
  const target = targetFor(adapter, ".", version === undefined ? {} : { version });
  const resolved = adapter.capabilities(target);
  if (resolved.matrix === undefined || resolved.diagnostics.length > 0) {
    throw new Error(
      `${adapter.id}: reference-version capabilities did not resolve: ${resolved.diagnostics
        .map((diagnostic) => diagnostic.message)
        .join("; ")}`,
    );
  }
  return HOOK_EVENT_NAMES.filter(
    (event) => resolved.matrix?.[`${event}.observe` as keyof typeof resolved.matrix] !== undefined,
  );
}

/**
 * Events whose `context.add` cell resolves at the adapter's referenceVersion.
 * The single source of truth for both the IR declarations and the generated
 * plugin source: `addContext` on an event outside this set is an HN401
 * unsupported-effect error at runtime (fail-open, unasserted), so both views
 * must limit the effect to this set.
 */
export function contextAddEvents(adapter: HarnessAdapter): ReadonlySet<HookEventName> {
  const target = targetFor(adapter, ".");
  const matrix = adapter.capabilities(target).matrix ?? {};
  return new Set(
    HOOK_EVENT_NAMES.filter((event) => matrix[`${event}.context.add` as keyof typeof matrix] !== undefined),
  );
}

/**
 * Effect behaviors the generated playback artifact wires in, on top of trace
 * observation. All env-gated at runtime so one artifact serves every scenario
 * drive: `HOOKNOSTIC_PLAYBACK_EFFECTS` is a comma-separated list.
 */
export type PlaybackEffect =
  | "context-add" // addContext on every event that has the cell
  | "block-prompt" // prompt.before.block fires on the sentinel prompt
  | "prevent-stop-once" // stop.prevent on the first stop event only
  | "notify" // notify on stop events
  | "session-start-notify" // notify on session.start
  | "block-continuation" // tool.after.blockContinuation on the sentinel marker
  | "request-approval" // tool.before.requestApproval on the sentinel marker
  | "permission-deny" // permission.request.block on any permission prompt
  | "replace-outputs" // tool.after.output.replace
  | "replace-mcp-outputs" // tool.after.output.replace, on MCP tools only
  | "block-compact" // context.compact.before.block on every compaction
  | "handler-error" // tool.before throws, before any effect, so the shim must report it
  | "internal-error" // tool.before leaves the shim a rewrite it cannot apply (OpenCode v2 only)
  | "unwritable-rewrite" // tool.before answers the rewrite marker with replaceInput(null), which is refused
  | "slow-stop"; // stop hooks wait HOOKNOSTIC_PLAYBACK_STOP_DELAY_MS (default 3000) before any effect

/**
 * Every effect that can be driven together. `handler-error` is left out: its
 * throw comes before every other branch of the tool.before hook, so enabling
 * it would silently disable every other tool.before behaviour driven beside
 * it: context-add, request-approval and the marker-driven block and rewrite.
 * `internal-error` is left out because it makes the rewrite fail, and
 * `unwritable-rewrite` because it replaces the rewrite. `slow-stop` only
 * delays, to let a drive act while a stop hook is still running.
 */
export const ALL_PLAYBACK_EFFECTS: readonly Exclude<
  PlaybackEffect,
  "handler-error" | "internal-error" | "unwritable-rewrite" | "slow-stop"
>[] = [
  "context-add",
  "block-prompt",
  "prevent-stop-once",
  "notify",
  "session-start-notify",
  "block-continuation",
  "request-approval",
  "permission-deny",
  "replace-outputs",
  "replace-mcp-outputs",
  "block-compact",
];

/** The message the `handler-error` effect throws, and the line a shim must report for it. */
export const PLAYBACK_HANDLER_ERROR = "hooknostic-playback-handler-error";
export const PLAYBACK_HANDLER_ERROR_LINE = new RegExp(
  `^hooknostic \\S+ \\[playback-tool\\.before\\]: ${PLAYBACK_HANDLER_ERROR}$`,
  "m",
);

/** The line the OpenCode v2 shim reports when the `internal-error` rewrite cannot be applied. */
export const PLAYBACK_INTERNAL_ERROR_LINE = /^hooknostic internal \[execute\.before\]: /m;
/** The line an OpenCode shim reports when it refuses the `unwritable-rewrite` replacement. */
export const PLAYBACK_UNWRITABLE_REWRITE_LINE =
  /^hooknostic HN401 \[playback-tool\.before\]: hook "playback-tool\.before" returned "replaceInput" that target "opencode" cannot apply: /m;
/** Any other internal report, such as one from the subscription as the host shuts down. */
export const PLAYBACK_STRAY_INTERNAL_ERROR_LINE = /^hooknostic internal(?! \[execute\.before\]: )/m;

function playbackPluginSource(
  events: readonly HookEventName[],
  contextAdd: ReadonlySet<HookEventName>,
  fields: readonly EventFieldId[],
  label?: string,
  shellMatch = false,
  timeoutMsFor: (event: HookEventName) => number | undefined = (event) => playbackHookTimeoutMs(event),
): string {
  const definitions = events.map((event) => {
    const capabilities = [
      event === "tool.before"
        ? `"tool.before.block": "optional",
        "tool.before.input.replace": "optional",
        "tool.before.requestApproval": "optional"`
        : undefined,
      event === "tool.after"
        ? `"tool.after.blockContinuation": "optional",
        "tool.after.output.replace": "optional"`
        : undefined,
      event === "permission.request" ? `"permission.request.block": "optional"` : undefined,
      event === "prompt.before" ? `"prompt.before.block": "optional"` : undefined,
      event === "context.compact.before" ? `"context.compact.before.block": "optional"` : undefined,
      event === "session.start" ? `"session.start.notify": "optional"` : undefined,
      event === "agent.stop"
        ? `"agent.stop.prevent": "optional",
        "agent.stop.notify": "optional"`
        : undefined,
      event === "turn.stop"
        ? `"turn.stop.prevent": "optional",
        "turn.stop.notify": "optional"`
        : undefined,
      // context-add is declared and emitted only on events whose context.add
      // cell resolved at build time — exactly the IR's declaration set. It
      // must mirror contextAddEvents(): addContext on an unsupported event is
      // an HN401 unsupported-effect error at runtime (fail-open), so a
      // declared-but-unresolved cell would produce unasserted dispatch noise.
      contextAdd.has(event) ? `"${event}.context.add": "optional"` : undefined,
    ].filter(Boolean);
    // ADR-0027: declare only fields this target rates. Pi observes these
    // events without claiming their optional turn id or last-message fields.
    const eventFields = fields.filter((field) => field.startsWith(`${event}.`));
    const turnFields = eventFields.length > 0 ? `fields: ${JSON.stringify(eventFields)},\n      ` : "";
    const capabilityBlock =
      capabilities.length > 0
        ? `capabilities: {
        ${capabilities.join(",\n        ")},
      },`
        : "";

    const contextAddBranch = contextAdd.has(event)
      ? `
        if (effects.includes("context-add")) {
          return addContext("hooknostic-context [${event}]");
        }`
      : "";

    const extraEffects = `
        const effects = (process.env["HOOKNOSTIC_PLAYBACK_EFFECTS"] ?? "").split(",").filter(Boolean);
        const command = event.tool?.shell?.command;
        if (effects.includes("handler-error") && "${event}" === "tool.before") {
          throw new Error(${JSON.stringify(PLAYBACK_HANDLER_ERROR)});
        }
        // Constructed test infrastructure, not a harness behaviour: no real
        // host is known to freeze a tool input. The v2 envelope's input is
        // swapped for a frozen copy, so the shim finds a different input in
        // the slot than the one it was handed, and reports that instead of
        // writing the rewrite below; the host's own input object is never
        // touched.
        if (effects.includes("internal-error") && "${event}" === "tool.before" &&
            typeof event.raw?.event?.input === "object" && event.raw.event.input !== null) {
          event.raw.event.input = Object.freeze({ ...event.raw.event.input });
        }${contextAddBranch}
        if (effects.includes("block-prompt") && "${event}" === "prompt.before" &&
            typeof event.prompt === "string" && event.prompt.includes("hooknostic-block-this-prompt")) {
          return block("prompt blocked by harness playback");
        }
        if (effects.includes("block-continuation") && "${event}" === "tool.after") {
          const outputText =
            typeof event.output === "string"
              ? event.output
              : typeof event.output === "object" && event.output !== null &&
                  typeof (event.output as { stdout?: unknown }).stdout === "string"
                ? (event.output as { stdout: string }).stdout
                : // Copilot's postToolUse toolResult (captured): {resultType, textResultForLlm}.
                  typeof event.output === "object" && event.output !== null &&
                    typeof (event.output as { textResultForLlm?: unknown }).textResultForLlm === "string"
                  ? (event.output as { textResultForLlm: string }).textResultForLlm
                  : "";
          if (outputText.includes("hooknostic-block-continuation")) {
            return blockContinuation("continuation blocked by harness playback");
          }
        }
        if (effects.includes("replace-outputs") && "${event}" === "tool.after") {
          return replaceOutput("hooknostic-replaced-tool-output");
        }
        if (effects.includes("replace-mcp-outputs") && "${event}" === "tool.after" && event.tool?.kind === "mcp") {
          return replaceOutput("hooknostic-replaced-tool-output");
        }
        if (effects.includes("request-approval") && "${event}" === "tool.before" &&
            command?.includes("hooknostic-approval")) {
          return requestApproval("approval requested by harness playback");
        }
        if (effects.includes("permission-deny") && "${event}" === "permission.request") {
          return block("permission denied by harness playback");
        }
        if (effects.includes("block-compact") && "${event}" === "context.compact.before") {
          return block("compaction blocked by harness playback");
        }
        if (effects.includes("slow-stop") && ("${event}" === "turn.stop" || "${event}" === "agent.stop")) {
          const delayMs = Number(process.env["HOOKNOSTIC_PLAYBACK_STOP_DELAY_MS"] ?? "3000");
          await new Promise((done) => setTimeout(done, delayMs));
          appendFileSync(tracePath, JSON.stringify({ event: "slow-stop.resumed", at: Date.now() }) + "\\n");
        }
        if (effects.includes("prevent-stop-once") && ("${event}" === "turn.stop" || "${event}" === "agent.stop") &&
            (event.raw?.stop_hook_active ?? false) !== true && !preventedSessions.has("${event}:" + (event.session.id ?? ""))) {
          preventedSessions.add("${event}:" + (event.session.id ?? ""));
          return preventStop("stop prevented once by harness playback");
        }
        if (effects.includes("session-start-notify") && "${event}" === "session.start") {
          return notify("hooknostic-session-notice-marker");
        }
        if (effects.includes("notify") && ("${event}" === "turn.stop" || "${event}" === "agent.stop")) {
          return notify("hooknostic-notify-marker");
        }
        if (event.event === "tool.before" && command?.includes("hooknostic-blocked")) {
          return block("blocked by harness playback");
        }
        // A replacement no OpenCode build can write into the tool's input.
        if (effects.includes("unwritable-rewrite") && event.event === "tool.before" &&
            command?.includes("hooknostic-original")) {
          return replaceInput(null);
        }
        if (event.event === "tool.before" && command?.includes("hooknostic-original")) {
          return updateShell({
            command: command.replace("hooknostic-original", "hooknostic-rewritten"),
          });
        }`;

    const timeoutMs = timeoutMsFor(event);
    const timeoutMsLine = timeoutMs === undefined ? "" : `\n      timeoutMs: ${timeoutMs},`;
    return `
    hook(${JSON.stringify(event)}, {
      id: ${JSON.stringify(`playback-${event}`)},${timeoutMsLine}${shellMatch && event === "tool.before" ? `\n      match: { kind: "shell" },` : ""}
      ${turnFields}${capabilityBlock}
      async run(event) {
        appendFileSync(tracePath, JSON.stringify({
          event: event.event,
          nativeEvent: event.harness.nativeEvent,
          harnessVersion: event.harness.version,
          toolKind: event.tool?.kind,
          toolNativeName: event.tool?.nativeName,
          toolMcp: event.tool?.mcp,
          shellDialect: event.tool?.shell?.dialect,
          shellCwd: event.tool?.shell?.cwd,
          toolInput: event.tool?.input,
          lastMessage: event.lastMessage,
          output: event.output,
          turnId: event.correlation.turnId,
          toolCallId: event.correlation.toolCallId,
          sessionId: event.session.id,
          agentId: event.agent?.id,
          agentType: event.agent?.type,
          correlationAgentId: event.correlation.agentId,
          parentAgentId: event.correlation.parentAgentId,
          instance: playbackInstance,
          nativeId: event.raw?.event?.id,
          // Codex's PreModelRequest names the request it precedes: sampling
          // or foreground_compaction (fixtures/codex/0.171). Raw, so a drive
          // can count each kind's dispatches.
          requestKind: event.event === "model.request.before" ? event.raw?.kind : undefined,${label === undefined ? "" : `\n          label: ${JSON.stringify(label)},`}
        }) + "\\n");${extraEffects}
      },
    })`;
  });

  return `
import { appendFileSync } from "node:fs";
import {
  addContext,
  block,
  blockContinuation,
  definePlugin,
  hook,
  notify,
  preventStop,
  replaceInput,
  replaceOutput,
  requestApproval,
  updateShell,
} from "@hooknostic/sdk";

const tracePath = process.env["HOOKNOSTIC_PLAYBACK_TRACE"];
if (!tracePath) throw new Error("HOOKNOSTIC_PLAYBACK_TRACE is required");
// OpenCode has no stop_hook_active flag and runs hooks in-process; command-hook
// harnesses start a fresh process per dispatch, where this stays empty. Keyed
// by event and session: OpenCode v2 reports a child's agent.stop under its
// parent's session, which must not use up the parent's own turn.stop prevention.
const preventedSessions = new Set();
// One tag per module evaluation, so a reloaded plugin instance is told apart;
// with nativeId (OpenCode v2's event id, the same in every instance), #236's
// playback counts each native event's dispatches.
const playbackInstance = Math.random().toString(36).slice(2, 7);

export default definePlugin({
  name: "harness-playback",
  version: "0.0.0",
  hooks: [${definitions.join(",")}
  ],
});
`;
}

export async function buildPlaybackArtifact(
  adapter: HarnessAdapter,
  artifactDir: string,
  override: PlaybackTargetOverride = {},
): Promise<PlaybackBuild> {
  if (adapter.shimEntry === undefined || adapter.shimAliases === undefined) {
    throw new Error(`${adapter.id}: playback requires a generated shim entry and aliases`);
  }

  const events = observedEvents(adapter, override.version);
  const contextAdd = contextAddEvents(adapter);
  const target = targetFor(adapter, artifactDir, override);
  const resolution = adapter.capabilities(target);
  const fields = (
    [
      "prompt.before.correlation.turnId",
      "model.request.before.correlation.turnId",
      "turn.stop.lastMessage",
      "turn.stop.correlation.turnId",
      "agent.stop.lastMessage",
      "agent.stop.agent.type",
      "agent.stop.correlation.parentAgentId",
      "agent.start.agent.type",
      "agent.start.correlation.parentAgentId",
      "turn.stop.correlation.agentId",
      "turn.stop.correlation.parentAgentId",
    ] as const
  ).filter((field) => {
    const level = resolution.fields?.[field]?.level;
    return level !== undefined && level !== "unsupported";
  });
  const entryPath = join(artifactDir, "playback-hooks.ts");
  const tracePath = join(artifactDir, "hook-trace.jsonl");
  await mkdir(artifactDir, { recursive: true });
  // The source the runtime bundles and the IR the native timeout is derived
  // from must carry the same budgets.
  const timeoutMsFor = (event: HookEventName): number | undefined =>
    playbackHookTimeoutMs(event, override.hookTimeoutMs);
  // The allowance is build-time, so it stays out of the policy the shim
  // receives (ADR-0039).
  const buildRuntime: Required<RuntimePolicy> = {
    ...RUNTIME_POLICY,
    ...(override.processAllowanceMs === undefined ? {} : { processAllowanceMs: override.processAllowanceMs }),
    ...(override.onHookError === undefined ? {} : { onHookError: override.onHookError }),
  };
  await writeFile(
    entryPath,
    playbackPluginSource(events, contextAdd, fields, override.label, override.shellMatch, timeoutMsFor),
    "utf8",
  );

  // IR capability declarations must mirror the generated source's `capabilities`
  // blocks: the analyzer validates every returned effect against the declared
  // set, so an effect the source can emit must also be declared here. Both
  // views take their context.add set from the same contextAddEvents()
  // resolution.
  const contextCapabilityFor = (event: HookEventName): string | undefined =>
    contextAdd.has(event) ? `${event}.context.add` : undefined;
  // `event` spans the whole union here, so no single typed capability map fits
  // `hook()`; the full-id declarations go straight onto the erased definition,
  // which is the form hook() itself produces.
  const hooks = events.map((event) => {
    const ownTimeoutMs = timeoutMsFor(event);
    const definition = hook(event, {
      id: `playback-${event}`,
      ...(ownTimeoutMs === undefined ? {} : { timeoutMs: ownTimeoutMs }),
      ...(override.shellMatch && event === "tool.before" ? { match: { kind: "shell" as const } } : {}),
      async run() {},
    });
    definition.fields = fields.filter((field) => field.startsWith(`${event}.`));
    definition.capabilities = ((): Partial<Record<CapabilityId, "optional">> => {
      const declared: Partial<Record<CapabilityId, "optional">> = {};
      if (event === "tool.before") {
        declared["tool.before.block"] = "optional" as const;
        declared["tool.before.input.replace"] = "optional" as const;
        declared["tool.before.requestApproval"] = "optional" as const;
      }
      if (event === "tool.after") {
        declared["tool.after.blockContinuation"] = "optional" as const;
        declared["tool.after.output.replace"] = "optional" as const;
      }
      if (event === "permission.request") {
        declared["permission.request.block"] = "optional" as const;
      }
      if (event === "prompt.before") {
        declared["prompt.before.block"] = "optional" as const;
      }
      if (event === "context.compact.before") {
        declared["context.compact.before.block"] = "optional" as const;
      }
      if (event === "session.start") declared["session.start.notify"] = "optional" as const;
      if (event === "agent.stop") {
        declared["agent.stop.prevent"] = "optional" as const;
        declared["agent.stop.notify"] = "optional" as const;
      }
      if (event === "turn.stop") {
        declared["turn.stop.prevent"] = "optional" as const;
        declared["turn.stop.notify"] = "optional" as const;
      }
      const context = contextCapabilityFor(event);
      if (context !== undefined) declared[context as CapabilityId] = "optional" as const;
      return declared;
    })();
    return definition;
  });
  const { ir, diagnostics } = buildPluginIR(definePlugin({ name: "harness-playback", version: "0.0.0", hooks }));
  if (ir === undefined) {
    throw new Error(
      `${adapter.id}: could not build playback IR: ${diagnostics.map((diagnostic) => diagnostic.message).join("; ")}`,
    );
  }

  const capabilities = Object.fromEntries(
    Object.entries(resolution.matrix ?? {}).map(([id, entry]) => [id, entry.level]),
  );
  const bundle = await bundleRuntime({
    source: adapter.shimEntry({
      entryImportPath: entryPath.replaceAll("\\", "/"),
      capabilities,
      minimumCapabilityLevel: "approximate",
      policy: dispatcherRuntimePolicy(buildRuntime),
      harnessVersion: override.version ?? adapter.harness.referenceVersion,
      // As buildProject does: the shim settles version-line facts from it.
      targetRange: target.version,
    }),
    resolveDir: artifactDir,
    alias: {
      ...adapter.shimAliases(),
      // The generated source lives in a scratch project with no node_modules.
      // Point its one user-facing import back at this workspace; imports from
      // the adapter shim resolve relative to the shim package itself.
      "@hooknostic/sdk": require.resolve("@hooknostic/sdk"),
    },
  });
  const artifacts = await adapter.compile(ir, target, bundle, { runtime: buildRuntime });
  const prefix = override.project ? `.hooknostic/artifacts/${adapter.id}` : "";
  if (override.project) {
    if (!adapter.projectIntegration) throw new Error("missing project integrator");
    const integration = adapter.projectIntegration(artifacts, prefix, "hooknostic.config.ts");
    if (override.components) {
      if (!adapter.projectComponents) throw new Error("missing project component integrator");
      const components = await adapter.projectComponents(
        override.components,
        artifactDir,
        prefix,
        "hooknostic.config.ts",
        override.componentOptions ?? {},
      );
      integration.files.push(...components.files);
      integration.entries.push(...components.entries);
      if (components.absent) integration.absent = components.absent;
    }
    integration.files.push(...artifacts.map((file) => ({ ...file, path: `${prefix}/${file.path}` })));
    const plan = await reconcileProject(artifactDir, "hooknostic.config.ts", integration);
    await applyProject(artifactDir, "hooknostic.config.ts", plan);
  }
  for (const artifact of override.project ? [] : artifacts) {
    const path = join(artifactDir, artifact.path);
    await mkdir(join(path, ".."), { recursive: true });
    await writeFile(path, artifact.contents, "utf8");
    if (artifact.executable === true) await chmod(path, 0o755);
  }

  const runtime = artifacts.find((artifact) =>
    adapter.shimExecution === "command"
      ? artifact.path.endsWith("hooknostic.mjs")
      : artifact.path.endsWith("hooknostic.js"),
  );
  if (runtime === undefined) throw new Error(`${adapter.id}: generated runtime artifact not found`);
  return {
    artifactDir,
    runtimePath: join(artifactDir, prefix, runtime.path),
    tracePath,
    events,
    fields,
    bundleInputs: bundle.inputs,
    ...(override.project ? { project: true } : {}),
  };
}

function runNode(
  args: string[],
  options: { cwd: string; input: string; env: NodeJS.ProcessEnv },
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    child.on("error", rejectPromise);
    child.on("close", (code) => resolvePromise({ code, stdout, stderr }));
    child.stdin.end(options.input);
  });
}

const crossSpawn = require("cross-spawn") as {
  _parse(
    command: string,
    args: string[],
    options: SpawnOptions,
  ): { command: string; args: string[]; options: SpawnOptions; file?: string };
};
const cmdEscape = require("cross-spawn/lib/util/escape.js") as {
  command(value: string): string;
  argument(value: string, doubleEscape: boolean): string;
  batchArgument?(value: string): string;
};

/**
 * The native executable behind the file `runProcess(command)` launches on
 * Windows, found by cross-spawn's PATH x PATHEXT lookup from `cwd`. An `.exe`
 * is returned as is; a `.cmd` shim must name exactly one native `.exe` other
 * than node.exe (npm `%dp0%` and pnpm `%~dp0` forms). Anything else throws
 * rather than letting a caller substitute another binary. Undefined when
 * nothing matches; always undefined off Windows, where no shim layer exists.
 */
export async function resolveNativeExecutable(
  command: string,
  env: NodeJS.ProcessEnv,
  cwd: string,
): Promise<string | undefined> {
  if (process.platform !== "win32") return undefined;
  const found = crossSpawn._parse(command, [], { env, cwd }).file;
  if (found === undefined || /\.exe$/i.test(found)) return found;
  const named = /\.cmd$/i.test(found)
    ? [...new Set([...(await readFile(found, "utf8")).matchAll(/"%~?dp0%?\\([^"]+\.exe)"/gi)].map((m) => m[1]!))]
    : [];
  const native = named.filter((path) => !/(^|\\)node\.exe$/i.test(path));
  if (native.length !== 1) throw new Error(`${found} names no single native ${command} executable`);
  return resolve(dirname(found), native[0]!);
}

/**
 * Spawn without a shell splitting arguments. On Windows a harness CLI is usually
 * an npm `.cmd` shim, which cross-spawn resolves through cmd.exe. cross-spawn 7.1
 * escapes every batch file itself; older versions only double-escape shims under
 * `node_modules/.bin`, so those get the double escape the MCP launcher applies.
 */
export function spawnIntact(
  command: string,
  args: string[],
  options: SpawnOptions & { stdio: ["pipe", "pipe", "pipe"] },
): ChildProcessWithoutNullStreams {
  const parsed = crossSpawn._parse(command, args, options);
  if (
    process.platform === "win32" &&
    typeof cmdEscape.batchArgument !== "function" &&
    /\.(cmd|bat)$/i.test(parsed.file ?? "")
  ) {
    const line = [cmdEscape.command(normalize(parsed.file!)), ...args.map((arg) => cmdEscape.argument(arg, true))].join(
      " ",
    );
    parsed.args = ["/d", "/s", "/c", `"${line}"`];
  }
  return spawn(parsed.command, parsed.args, parsed.options) as ChildProcessWithoutNullStreams;
}

/**
 * Inherited names a harness-setting rule below matches but a drive needs: the
 * suite's own variables (HOOKNOSTIC_PLAYBACK_VERSION, HKN_RIPGREP_DIR, the
 * HKN_OPENCODE_BINARY runner selector, ...), passed on deliberately, and the
 * shell Claude Code needs on Windows, which is the host's configuration, not a
 * setting of the run. Never a credential: INHERITED_CREDENTIALS applies after
 * this, with no exception.
 */
const KEPT_INHERITED: readonly (string | RegExp)[] = [/^(?:HOOKNOSTIC|HKN)_/, "CLAUDE_CODE_GIT_BASH_PATH"];

/**
 * Inherited variables that configure a harness a drive starts, or that a hook
 * or tool process below it would inherit: each can run a command, redirect the
 * model or its endpoint, or carry a credential. Names are compared ignoring
 * case on every platform (EVERY_SPELLING): on Windows a child reads an
 * inherited `Copilot_Model` as COPILOT_MODEL, beside the drive's own, and
 * leaves the harness to pick one; on POSIX another spelling is another
 * variable, which no harness needs, and a strip that behaves the same on every
 * platform removes more, never less. The names are from each harness's own build (`copilot help
 * environment` on 1.0.123; the strings of Claude Code 2.1.337, Codex 0.169.0
 * and OpenCode 2.4.5; Pi's package source), and every drive sets what it needs
 * after this strip.
 */
/**
 * Every strip in this module matches names ignoring case, whatever the
 * platform (scripts/environment-names.mjs, caseInsensitive): the Windows rule,
 * where a child reads every spelling as one name, applied everywhere.
 */
const EVERY_SPELLING = { caseInsensitive: true } as const;

const INHERITED_HARNESS_SETTINGS: readonly RegExp[] = [
  // Copilot CLI: the BYOK provider and model (COPILOT_MODEL wins over a drive's
  // COPILOT_PROVIDER_MODEL_ID), COPILOT_PROVIDER_API_KEY_COMMAND (run per
  // request), COPILOT_PROVIDERS_CONFIG, COPILOT_PROVIDER_HEADERS and
  // COPILOT_GITHUB_TOKEN.
  /^COPILOT_/,
  // Claude Code: ANTHROPIC_MODEL and the ANTHROPIC_DEFAULT_*_MODEL set, the
  // *_BASE_URL endpoints, ANTHROPIC_CUSTOM_HEADERS.
  /^ANTHROPIC_/,
  // Claude Code: CLAUDE_CODE_SHELL_PREFIX (wraps every shell command),
  // CLAUDE_ENV_FILE (sourced before each), CLAUDE_CODE_SHELL,
  // CLAUDE_CODE_PLUGIN_DIRS, CLAUDE_CODE_SUBAGENT_MODEL,
  // CLAUDE_CODE_API_BASE_URL, CLAUDE_CODE_USE_BEDROCK/VERTEX/FOUNDRY, and an
  // enclosing session's CLAUDECODE and CLAUDE_CODE_* markers.
  /^CLAUDE/,
  // Codex, OpenCode and Pi: OPENAI_BASE_URL and OPENAI_CUSTOM_HEADERS.
  /^OPENAI_/,
  // OpenCode: OPENCODE_CONFIG, OPENCODE_CONFIG_CONTENT (providers, MCP
  // commands, plugins), OPENCODE_CONFIG_DIR, OPENCODE_MODELS_URL, and a host
  // session's OPENCODE / OPENCODE_PID linkage.
  /^OPENCODE(?:_|$)/,
  // An OpenChamber agent host's own settings (OPENCHAMBER_RUNTIME, _HOST,
  // _PORT, _CHATS_DIR, _INJECTED_ENV, its tool token), which an OpenCode run
  // under it inherits.
  /^OPENCHAMBER_/,
  // Pi: PI_PROVIDER, PI_MODEL, PI_CODING_AGENT_DIR (settings, models.json,
  // extensions).
  /^PI_/,
  // Codex: where it keeps its state databases, ahead of CODEX_HOME when no
  // config setting names one (sqlite_home, codex-rs/config/src/config_toml.rs,
  // rust-v0.148.0 and rust-v0.175.0). An inherited one is the account's.
  /^CODEX_SQLITE_HOME$/,
];

/**
 * Any credential, for any harness or the processes it starts: CODEX_API_KEY,
 * GH_TOKEN and GITHUB_TOKEN (Copilot, Codex and OpenCode read both), AWS_*
 * keys, GEMINI_API_KEY, GOOGLE_APPLICATION_CREDENTIALS, and the drift
 * workflow's disposable proxy credential (docs/harness-watch.md), which the
 * Codex llm drive restores for its own provider
 * (scripts/drive-capture-session.mjs). No kept prefix exempts one: an
 * inherited HKN_PRIVATE_TOKEN or HOOKNOSTIC_API_KEY goes too.
 */
const INHERITED_CREDENTIALS: readonly RegExp[] = [
  /API_KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|ACCESS_KEY/,
  /^HARNESS_LLM_PROXY_KEY$/,
];

/**
 * The inherited environment every harness process a drive or capture probe
 * starts begins from: `base` (default this process's) without any
 * INHERITED_HARNESS_SETTINGS name but those KEPT_INHERITED keeps, and then
 * without any INHERITED_CREDENTIALS name at all, each in every spelling on
 * every platform (EVERY_SPELLING; `caseInsensitive: false` gives exact names
 * on POSIX only, since Windows always matches in any case). A developer's own
 * harness configuration -- a model, a provider, a key command, a token -- must
 * never run or override anything in a loopback session; the drive then sets
 * the harness's own variables. The name predates the wider strip.
 */
export function withoutCredentials(
  base: NodeJS.ProcessEnv = process.env,
  {
    platform = process.platform,
    caseInsensitive = EVERY_SPELLING.caseInsensitive,
  }: {
    platform?: NodeJS.Platform;
    /** Every spelling of each name on every platform (the default), or false for exact names on POSIX only. */
    caseInsensitive?: boolean;
  } = {},
): NodeJS.ProcessEnv {
  const settings = withoutNames(base, INHERITED_HARNESS_SETTINGS, {
    except: KEPT_INHERITED,
    platform,
    caseInsensitive,
  });
  // Credentials last, with no exception, so a kept prefix never shelters one.
  return withoutNames(settings, INHERITED_CREDENTIALS, { platform, caseInsensitive }) as NodeJS.ProcessEnv;
}

/**
 * What a Claude PTY drive starts from: `base` (default this process's)
 * without credentials or inherited harness settings (withoutCredentials), and
 * without an enclosing Claude session's CLAUDECODE, AI_AGENT, TRACEPARENT and
 * CLAUDE_* names (withoutClaudeSession), which keeps only the Git Bash
 * locator. Every spelling of each, on every platform (EVERY_SPELLING).
 * `platform` is whose name rules apply otherwise.
 */
export function claudePtyBase(
  base: NodeJS.ProcessEnv = process.env,
  { platform = process.platform }: { platform?: NodeJS.Platform } = {},
): NodeJS.ProcessEnv {
  return withoutClaudeSession(withoutCredentials(base, { platform }), {
    platform,
    ...EVERY_SPELLING,
  }) as NodeJS.ProcessEnv;
}

/**
 * `base` with `own` set over it: every spelling of an `own` name is removed
 * first, on every platform (deleteNames with EVERY_SPELLING), so an inherited
 * `LocalAppData` or `Home` cannot stand beside the drive's value: on Windows
 * the child would pick one, and on POSIX the twin would carry the account's
 * path into the child. A setting whose value is
 * `null` or `undefined` unsets the name: every spelling goes and nothing is
 * set, as a capture case that runs without a variable needs.
 */
export type OwnSettings = Record<string, string | null | undefined>;
export function withOwnSettings(base: NodeJS.ProcessEnv, ...own: OwnSettings[]): NodeJS.ProcessEnv {
  const settings: OwnSettings = Object.assign({}, ...own);
  const env = deleteNames({ ...base }, Object.keys(settings), EVERY_SPELLING) as NodeJS.ProcessEnv;
  for (const [name, value] of Object.entries(settings)) if (typeof value === "string") env[name] = value;
  return env;
}

/**
 * Runs `probe` while this process's own environment lacks every name
 * {@link withoutCredentials} strips, then restores it. For a harness process the
 * suite starts through product code that inherits `process.env` rather than
 * taking an environment: the lane's version pin calls an adapter's `detect()`,
 * which `hooknostic doctor` shares and which runs `<harness> --version` with
 * the caller's environment. The probe must not run concurrently with anything
 * else in this process that reads those names.
 */
export async function withInheritedHarnessSettingsHidden<T>(probe: () => Promise<T>): Promise<T> {
  const kept = new Set(Object.keys(withoutCredentials(process.env)));
  const hidden = Object.entries(process.env).filter(([name]) => !kept.has(name));
  for (const [name] of hidden) delete process.env[name];
  try {
    return await probe();
  } finally {
    for (const [name, value] of hidden) process.env[name] = value;
  }
}

/**
 * Runs `probe` while this process has a helper's checked environment
 * (helperProcessEnv, with its homes in `scratch`) and `scratch` as its working
 * folder, then restores both. Product code that starts a harness with this
 * process's own environment and folder, such as an adapter's detect(), which
 * the lane's version pin shares with `hooknostic doctor`, so starts it under
 * the same isolation as everything else. Nothing else in this process may run
 * meanwhile: the probe owns this process's environment and folder.
 */
export async function withCheckedHarnessProcess<T>(
  scratch: string,
  probe: () => Promise<T>,
  harness: string,
): Promise<T> {
  assertScratchFolder(scratch, scratch);
  const checked = harnessProbeEnv(harness, { scratch });
  const saved = Object.entries(process.env);
  const folder = process.cwd();
  const replace = (entries: [string, string | undefined][]) => {
    for (const name of Object.keys(process.env)) delete process.env[name];
    for (const [name, value] of entries) if (value !== undefined) process.env[name] = value;
  };
  replace(Object.entries(checked));
  process.chdir(scratch);
  try {
    return await probe();
  } finally {
    process.chdir(folder);
    replace(saved);
  }
}

/**
 * A lane's `git init` in `project`, which must lie inside `scratch`, under a
 * helper's checked environment: no inherited Git, Node or proxy setting, and
 * Git's global and XDG configuration in scratch.
 */
export function initScratchRepository(project: string, scratch: string): void {
  assertScratchFolder(project, scratch);
  execSync("git init -q", { cwd: project, env: helperProcessEnv({ scratch }), stdio: "ignore" });
}

/**
 * A scratch account home for a harness process: HOME and USERPROFILE (and on
 * Windows HOMEDRIVE and HOMEPATH) name `home`, created if missing. A local
 * run otherwise hands a harness, and every process it starts, the developer's
 * own home, where each harness keeps user skills, instructions, settings and
 * data. Windows CI's lane wrapper gives the whole lane a scratch profile
 * (scripts/without-network.ps1) and a Linux runner's home starts empty, so
 * this makes a local run match them. It does not move a home a harness
 * resolves through the operating system rather than the environment: Codex on
 * Windows finds the profile directory itself, so its drives also name a
 * CODEX_HOME and disable the profile's skills (writeCodexAccountSkillRules;
 * .capture/harness-playback/README.md, "Account home").
 */
export function scratchHomeEnv(home: string, { create = true }: { create?: boolean } = {}): NodeJS.ProcessEnv {
  if (create) mkdirSync(home, { recursive: true });
  const drive = /^[A-Za-z]:/.exec(home)?.[0];
  return {
    HOME: home,
    USERPROFILE: home,
    ...(process.platform === "win32" && drive !== undefined ? { HOMEDRIVE: drive, HOMEPATH: home.slice(2) } : {}),
  };
}

/**
 * Copilot's Windows application-data directories, under a scratch account home
 * `home`: 1.0.123 writes its search-index runtime and experiment cache under
 * %LOCALAPPDATA%\copilot whatever COPILOT_HOME says (.capture/copilot/README.md,
 * "Shared caches"). APPDATA moves with it, as Windows CI's lane wrapper moves
 * both (scripts/without-network.ps1), so no per-user directory of the account
 * reaches the drive. Elsewhere the scratch home already holds its caches.
 */
export function copilotCacheEnv(home: string, { create = true }: { create?: boolean } = {}): NodeJS.ProcessEnv {
  if (process.platform !== "win32") return {};
  const localAppData = join(home, "AppData", "Local");
  const appData = join(home, "AppData", "Roaming");
  if (create) {
    mkdirSync(localAppData, { recursive: true });
    mkdirSync(appData, { recursive: true });
  }
  return { LOCALAPPDATA: localAppData, APPDATA: appData };
}

/**
 * Creates the folders a checked environment names (HOME, the application
 * data folders, COPILOT_HOME, CODEX_HOME): only after assertScratchEnv has
 * placed each inside the run's scratch folder, so nothing is ever created
 * through a link that leads out of it.
 */
function createCheckedLocations(env: NodeJS.ProcessEnv, names: readonly string[]): void {
  for (const name of names) {
    const value = checkedEnvValue(env, name);
    if (value !== undefined) mkdirSync(value, { recursive: true });
  }
}

/**
 * The value `env` gives `name`, in whichever spelling it holds it: on Windows a
 * caller's setting may spell a name in any case (withOwnSettings).
 */
export function checkedEnvValue(
  env: NodeJS.ProcessEnv,
  name: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (platform !== "win32") return env[name];
  const upper = name.toUpperCase();
  return Object.entries(env).find(([key, value]) => key.toUpperCase() === upper && value !== undefined)?.[1];
}

/**
 * The variables a caller named on purpose, read from this process's
 * environment: the provider credentials and settings a capture that drives a
 * real provider passes on (a probe's `--pass NAME`). Nothing else the shell
 * holds reaches the harness. A name that is not set is an error, not an empty
 * setting, so a run never silently goes without the credential it named.
 */
export function passedSettings(
  names: readonly string[],
  from: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const passed: Record<string, string> = {};
  for (const name of names) {
    const value = from[name];
    if (value === undefined) throw new Error(`${name} was named to pass to the harness, but it is not set`);
    passed[name] = value;
  }
  return passed;
}

/**
 * The environment of every Copilot process this repository starts: the
 * playback lane's, the drift driver's and every capture probe's. `base` (the
 * stripped inheritance by default; the drift driver passes its
 * driveEnvironment()) loses any inherited XDG_* directory, which would name
 * the account's; then come a scratch account home `accountHome` with
 * Copilot's Windows application data in it (copilotCacheEnv), the drive's own
 * COPILOT_HOME `home`, the variables `pass` names (passedSettings), and the
 * caller's `extra`. Every name set here replaces each inherited spelling of it
 * (withOwnSettings), and `null` in `extra` unsets one.
 */
/**
 * What a Copilot child, and every helper a Copilot run starts (Git included),
 * inherits nothing of, in every spelling a Windows child reads:
 * - the whole GIT_* family, which can name another repository, config or
 *   hooks (GIT_DIR, GIT_CONFIG_GLOBAL, GIT_CONFIG_PARAMETERS, GIT_EXEC_PATH);
 * - the whole NODE_* family, which can preload code (NODE_OPTIONS), trust
 *   other certificates or resolve other modules;
 * - proxy variables, lowercase and uppercase on every platform;
 * - cloud credential selectors and locators, which pick an account's
 *   credentials without being credentials themselves;
 * - GitHub host and gh configuration (GH_*), and the Azure OpenAI and GitHub
 *   endpoint settings a provider reads.
 * The test process keeps all of them: this applies only to the environment
 * built for the harness child and its helpers.
 */
const HARNESS_CHILD_REMOVED: readonly (string | RegExp)[] = [
  /^GIT_/,
  /^NODE_/,
  ...["http_proxy", "https_proxy", "all_proxy", "no_proxy", "ftp_proxy"].flatMap((name) => [name, name.toUpperCase()]),
  "AWS_PROFILE",
  "AWS_DEFAULT_PROFILE",
  "AWS_CONFIG_FILE",
  "AWS_SHARED_CREDENTIALS_FILE",
  "AWS_ROLE_ARN",
  "AWS_WEB_IDENTITY_TOKEN_FILE",
  /^AWS_CONTAINER_/,
  /^AWS_EC2_METADATA_/,
  "GOOGLE_APPLICATION_CREDENTIALS",
  "CLOUDSDK_CONFIG",
  "GOOGLE_CLOUD_PROJECT",
  "AZURE_CONFIG_DIR",
  /^AZURE_OPENAI_/,
  /^GH_/,
  "GITHUB_SERVER_URL",
  "GITHUB_API_URL",
];

/**
 * The settings every Copilot child, and its helpers, get in place of what
 * HARNESS_CHILD_REMOVED takes away, under the scratch account home
 * `accountHome`:
 * - Git reads no system configuration (GIT_CONFIG_NOSYSTEM) and a global one
 *   of its own (GIT_CONFIG_GLOBAL);
 * - the XDG base directories are the account home's own, so Git's
 *   $XDG_CONFIG_HOME/git/config and git/ignore, and anything else that
 *   follows XDG, are scratch ones;
 * - NODE_V8_COVERAGE is held empty. Node's spawn copies this process's value
 *   into a child whose environment lacks that exact key
 *   (packages/core/src/mcp-launcher.ts), and an empty one turns coverage off.
 */
function harnessChildSettings(accountHome: string): Record<string, string> {
  return {
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: join(accountHome, ".gitconfig"),
    XDG_CONFIG_HOME: join(accountHome, ".config"),
    XDG_DATA_HOME: join(accountHome, ".local", "share"),
    XDG_CACHE_HOME: join(accountHome, ".cache"),
    XDG_STATE_HOME: join(accountHome, ".local", "state"),
    NODE_V8_COVERAGE: "",
  };
}

export function copilotAccountEnv(options: {
  /** The run's scratch folder, or folders: every home and state location must lie in one (assertScratchEnv). */
  scratch: string | readonly string[];
  home: string;
  accountHome: string;
  base?: NodeJS.ProcessEnv;
  pass?: readonly string[];
  extra?: OwnSettings;
  /** Whose rules the name matching follows (this process's by default); paths are checked as this host's. */
  platform?: NodeJS.Platform;
}): NodeJS.ProcessEnv {
  const platform = options.platform ?? process.platform;
  const env = withOwnSettings(
    // No inherited account location: XDG_*, and a CODEX_HOME, CLAUDE_CONFIG_DIR
    // or the like another harness's run left set. Every family this strips
    // (Git, Node, proxies, cloud selectors, XDG and account locations, and the
    // credentials of the default base) goes in every spelling on every
    // platform (EVERY_SPELLING).
    withoutNames(
      options.base ?? withoutCredentials(process.env, { platform }),
      [/^XDG_/, ...ACCOUNT_LOCATIONS, ...HARNESS_CHILD_REMOVED],
      { platform, ...EVERY_SPELLING },
    ) as NodeJS.ProcessEnv,
    scratchHomeEnv(options.accountHome, { create: false }),
    copilotCacheEnv(options.accountHome, { create: false }),
    harnessChildSettings(options.accountHome),
    { COPILOT_HOME: options.home },
    passedSettings(options.pass ?? []),
    options.extra ?? {},
  );
  // Checked before anything is created (assertScratchEnv).
  assertScratchEnv(env, options.scratch, { required: ["COPILOT_HOME"] });
  createCheckedLocations(env, [
    "HOME",
    "APPDATA",
    "LOCALAPPDATA",
    "COPILOT_HOME",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "XDG_CACHE_HOME",
    "XDG_STATE_HOME",
  ]);
  // An empty global Git configuration of the run's own.
  const gitConfig = env["GIT_CONFIG_GLOBAL"];
  if (gitConfig !== undefined && !existsSync(gitConfig)) writeScratchFile(gitConfig, "", options.scratch);
  return env;
}

/**
 * The environment of a helper process a run starts beside its harness: Git
 * setup, a `--version` probe, a package lookup, a loopback server. It is
 * checked as a harness's is (assertScratchEnv). It is the stripped inheritance
 * without HARNESS_CHILD_REMOVED, under a scratch account home `home` (by
 * default `.hooknostic-helper-home` in the first scratch folder) with the
 * Windows application data, XDG base directories, Git's global configuration
 * and an empty NODE_V8_COVERAGE all in it. Nothing is created. A helper needs
 * none of these folders to exist, and Git reads a missing global
 * configuration as empty. So a helper run inside a project before its first
 * commit adds nothing to the project.
 */
export function helperProcessEnv(options: {
  scratch: string | readonly string[];
  home?: string;
  base?: NodeJS.ProcessEnv;
  extra?: OwnSettings;
}): NodeJS.ProcessEnv {
  const first = typeof options.scratch === "string" ? options.scratch : options.scratch[0]!;
  const home = options.home ?? join(first, ".hooknostic-helper-home");
  const env = withOwnSettings(
    withoutNames(
      options.base ?? withoutCredentials(),
      [/^XDG_/, ...ACCOUNT_LOCATIONS, ...HARNESS_CHILD_REMOVED],
      EVERY_SPELLING,
    ) as NodeJS.ProcessEnv,
    scratchHomeEnv(home, { create: false }),
    copilotCacheEnv(home, { create: false }),
    harnessChildSettings(home),
    options.extra ?? {},
  );
  assertScratchEnv(env, options.scratch);
  return env;
}

/**
 * The home variables each harness reads, which helperProcessEnv strips (the
 * XDG base directories it sets in its scratch home are OpenCode's homes).
 */
const HARNESS_HOMES: Record<string, readonly string[]> = {
  codex: ["CODEX_HOME"],
  copilot: ["COPILOT_HOME"],
  claude: ["CLAUDE_CONFIG_DIR"],
  pi: ["PI_CODING_AGENT_DIR"],
  opencode: ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_STATE_HOME"],
};

/**
 * The environment of a probe that starts `harness` itself, such as its
 * `--version` or doctor's detect(): a helper's checked environment
 * (helperProcessEnv), plus a scratch folder of its own for each home variable
 * that harness reads, in place of the one the helper environment strips. Without
 * one the probe would run the harness against its default home, the account's.
 * Each is checked with the rest, then created. `harness` is an adapter id;
 * `opencode-v1` and `opencode-v2` are OpenCode's.
 */
export function harnessProbeEnv(
  harness: string,
  options: { scratch: string | readonly string[]; extra?: OwnSettings },
): NodeJS.ProcessEnv {
  const first = typeof options.scratch === "string" ? options.scratch : options.scratch[0]!;
  const homes = HARNESS_HOMES[harness.startsWith("opencode") ? "opencode" : harness] ?? [];
  const own = Object.fromEntries(
    homes
      .filter((name) => !name.startsWith("XDG_"))
      .map((name) => [name, join(first, ".hooknostic-helper-home", `${harness}-${name.toLowerCase()}`)]),
  );
  const env = helperProcessEnv({ scratch: options.scratch, extra: { ...own, ...options.extra } });
  // Checked by helperProcessEnv before anything here is created.
  createCheckedLocations(env, homes);
  return env;
}

/**
 * Where a harness keeps an account's settings, sessions, caches and state.
 * Each that an environment sets, in any spelling a child on `platform` reads,
 * must lie inside the run's scratch folder (assertScratchEnv).
 */
const ACCOUNT_LOCATIONS = [
  "HOME",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "XDG_STATE_HOME",
  "XDG_RUNTIME_DIR",
  "COPILOT_HOME",
  "CODEX_HOME",
  "CODEX_SQLITE_HOME",
  "CLAUDE_CONFIG_DIR",
  "PI_CODING_AGENT_DIR",
  "GIT_CONFIG_GLOBAL",
] as const;

/**
 * Where `path` is on disk: the nearest folder of it that exists, canonical
 * (realpathSync.native: links and junctions followed, Windows 8.3 short names
 * expanded, the disk's own case), and the rest of it as written. Throws for a
 * path with a `..` component, and for one whose nearest existing entry is a
 * link that leads nowhere, since creating through it could land anywhere.
 */
export function canonicalLocation(path: string): string {
  if (path.split(/[\\/]/).includes("..")) throw new Error(`${path} climbs with ..`);
  let existing = resolve(path);
  const rest: string[] = [];
  for (;;) {
    try {
      lstatSync(existing);
      break;
    } catch {
      const parent = dirname(existing);
      if (parent === existing) break;
      rest.unshift(basename(existing));
      existing = parent;
    }
  }
  let real: string;
  try {
    real = realpathSync.native(existing);
  } catch (error) {
    throw new Error(`${existing} cannot be resolved on disk: ${String(error)}`, { cause: error });
  }
  return rest.length === 0 ? real : join(real, ...rest);
}

/**
 * Throws unless `path`, a file about to be written, may be written inside
 * `root` (or one of the folders it lists), compared on disk
 * (canonicalLocation). Its folder must lie inside the root. An existing file
 * must be a plain file with one link: not a symbolic link, a junction or another
 * reparse point (whose real location is not where it stands), and not a hard
 * link, since writing through any of them could change a file outside the
 * root. Its real location must lie inside the root as well. Every file a
 * drive writes is checked so before the write (writeScratchFile).
 */
export function assertScratchFile(
  path: string,
  root: string | readonly string[],
  { platform = process.platform }: { platform?: NodeJS.Platform } = {},
): void {
  const fold = (value: string) => (platform === "win32" ? value.toLowerCase() : value);
  const roots = (typeof root === "string" ? [root] : root).map((folder) => fold(canonicalLocation(folder)));
  const within = (location: string) =>
    roots.some((folder) => location === folder || location.startsWith(folder.endsWith(sep) ? folder : folder + sep));
  const refuse = (why: string) => {
    throw new Error(
      `Refusing to write ${path}: ${why}. A drive writes only plain files inside ${[root].flat().join(", ")}.`,
    );
  };
  const standing = join(canonicalLocation(dirname(path)), basename(path));
  if (!within(fold(standing))) refuse("it lies outside the scratch folder");
  let stat: ReturnType<typeof lstatSync> | undefined;
  try {
    stat = lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (stat === undefined) return;
  if (stat.isSymbolicLink()) refuse("it is a symbolic link or junction");
  if (!stat.isFile()) refuse("it is not a plain file");
  if (stat.nlink > 1) refuse(`it is a hard link (${stat.nlink} names for one file)`);
  const real = realpathSync.native(path);
  if (fold(real) !== fold(standing)) refuse(`it is a reparse point whose real location is ${real}`);
  if (!within(fold(real))) refuse(`its real location ${real} lies outside the scratch folder`);
}

/**
 * Throws unless `folder`, which a drive is about to create, clear or write
 * into, lies inside `root`, the folder its caller authorized, where both are
 * on disk (canonicalLocation), and is not itself a symbolic link or junction,
 * which clearing would remove and writing would follow. A link on the way to
 * it that leads out of the root fails the first check. Checked against the
 * caller's root, never against a folder inside it, which a link could move.
 */
export function assertScratchSubfolder(folder: string, root: string | readonly string[]): void {
  const where = [root].flat().join(", ");
  let stat: ReturnType<typeof lstatSync> | undefined;
  try {
    stat = lstatSync(folder);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (stat?.isSymbolicLink()) {
    throw new Error(
      `Refusing to use ${folder}: it is a symbolic link or junction. A drive uses only folders inside ${where}.`,
    );
  }
  if (stat !== undefined && !stat.isDirectory()) throw new Error(`Refusing to use ${folder}: it is not a folder.`);
  try {
    assertScratchFolder(folder, root);
  } catch (error) {
    throw new Error(`Refusing to use ${folder}: on disk it lies outside ${where}.`, { cause: error });
  }
}

/**
 * `folder` created inside `root` after assertScratchSubfolder, and with
 * `reset` cleared first: a reused scratch folder's previous records go.
 */
export function scratchSubfolder(folder: string, root: string | readonly string[], { reset = false } = {}): string {
  assertScratchSubfolder(folder, root);
  if (reset) rmSync(folder, { recursive: true, force: true });
  mkdirSync(folder, { recursive: true });
  return folder;
}

/** writeFileSync, after assertScratchFile has checked `path` against `root`. */
export function writeScratchFile(path: string, data: string, root: string | readonly string[]): void {
  assertScratchFile(path, root);
  writeFileSync(path, data);
}

/**
 * cpSync `source` (a file or a folder) to `destination` inside `root`, after
 * every file it would write there is checked (assertScratchFile), and every
 * folder it would write into is neither a link nor outside the root.
 */
export function copyIntoScratch(source: string, destination: string, root: string | readonly string[]): void {
  const check = (from: string, to: string) => {
    if (lstatSync(from).isDirectory()) {
      let stat: ReturnType<typeof lstatSync> | undefined;
      try {
        stat = lstatSync(to);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      if (stat?.isSymbolicLink()) throw new Error(`Refusing to copy into ${to}: it is a symbolic link or junction.`);
      assertScratchFolder(to, root);
      for (const name of readdirSync(from)) check(join(from, name), join(to, name));
    } else {
      assertScratchFile(to, root);
    }
  };
  check(source, destination);
  cpSync(source, destination, { recursive: true });
}

/**
 * Throws unless `folder`, a child process's working folder, is given and lies
 * inside `scratch` (or one of the folders it lists), where both are on disk
 * (canonicalLocation). A child given none would run in this process's own
 * folder, the checkout for a runner started from it.
 */
export function assertScratchFolder(
  folder: string | undefined,
  scratch: string | readonly string[],
  { platform = process.platform }: { platform?: NodeJS.Platform } = {},
): void {
  if (typeof folder !== "string" || folder === "") {
    throw new Error("Refusing to start a child process with no working folder: every child gets a scratch one.");
  }
  const fold = (path: string) => (platform === "win32" ? path.toLowerCase() : path);
  let location: string;
  try {
    location = fold(canonicalLocation(folder));
  } catch (error) {
    throw new Error(`Refusing to start a child process in working folder ${folder}: ${String(error)}`, {
      cause: error,
    });
  }
  const roots = (typeof scratch === "string" ? [scratch] : scratch).map((root) => fold(canonicalLocation(root)));
  if (!roots.some((root) => location === root || location.startsWith(root.endsWith(sep) ? root : root + sep))) {
    throw new Error(
      `Refusing to start a child process in working folder ${folder}, outside its scratch folder ${[scratch].flat().join(", ")}.`,
    );
  }
}

/**
 * Throws unless every home and state location `env` gives a harness lies
 * inside `scratch` (or one of the folders it lists): each ACCOUNT_LOCATIONS
 * name it sets, in every spelling a child reads, and on Windows HOMEDRIVE plus
 * HOMEPATH. Both sides are compared where they are on disk (canonicalLocation),
 * so a link inside the scratch folder that leads out of it does not pass, while
 * the folder named through a link or by its 8.3 short name does; on Windows the
 * comparison ignores case. A location with a `..` component is refused. HOME
 * and USERPROFILE, on Windows APPDATA and LOCALAPPDATA, and `required` must be
 * set, since an unset one falls back to the account's. Every builder of a
 * harness environment calls this before it creates a folder, and every runner
 * before it starts a harness, `--version` included.
 */
export function assertScratchEnv(
  env: NodeJS.ProcessEnv,
  scratch: string | readonly string[],
  { required = [], platform = process.platform }: { required?: readonly string[]; platform?: NodeJS.Platform } = {},
): void {
  const folded = platform === "win32";
  const same = (left: string, right: string) => (folded ? left.toUpperCase() === right.toUpperCase() : left === right);
  const values = (name: string) =>
    Object.entries(env).filter(([key, value]) => same(key, name) && value !== undefined) as [string, string][];
  const fold = (path: string) => (folded ? path.toLowerCase() : path);
  const roots = (typeof scratch === "string" ? [scratch] : scratch).map((root) => fold(canonicalLocation(root)));
  const inside = (path: string) => {
    let location: string;
    try {
      location = fold(canonicalLocation(path));
    } catch {
      return false;
    }
    return roots.some((root) => location === root || location.startsWith(root.endsWith(sep) ? root : root + sep));
  };
  const problems: string[] = [];
  const mustBeSet = ["HOME", "USERPROFILE", ...(folded ? ["APPDATA", "LOCALAPPDATA"] : []), ...required];
  for (const name of mustBeSet) if (values(name).length === 0) problems.push(`${name} is not set`);
  for (const name of ACCOUNT_LOCATIONS) {
    for (const [key, value] of values(name)) if (!inside(value)) problems.push(`${key}=${value}`);
  }
  if (folded) {
    const drive = values("HOMEDRIVE")[0]?.[1];
    const path = values("HOMEPATH")[0]?.[1];
    if ((drive === undefined) !== (path === undefined) || (drive !== undefined && !inside(drive + path)))
      problems.push(`HOMEDRIVE+HOMEPATH=${drive ?? ""}${path ?? ""}`);
  }
  if (problems.length > 0) {
    throw new Error(
      `Refusing to start a harness outside its scratch folder ${[scratch].flat().join(", ")}: ${problems.join(", ")}. ` +
        "A harness never runs against the account's own home or state.",
    );
  }
}

/**
 * The environment of every Copilot process a drive starts, the playback lane's
 * and the drift driver's alike: copilotAccountEnv's isolation, then BYOK chat
 * completions against `baseUrl`, so no GitHub login or provider key is
 * involved, then the caller's `extra`.
 */
export function copilotPlaybackEnv(options: {
  /** The run's scratch folder, or folders (copilotAccountEnv). */
  scratch: string | readonly string[];
  baseUrl: string;
  home: string;
  accountHome: string;
  base?: NodeJS.ProcessEnv;
  apiKey?: string;
  /** The wire model's name; the loopback's own by default. */
  model?: string;
  /** The caller's own settings, last; `null` unsets a name (withOwnSettings). */
  extra?: OwnSettings;
}): NodeJS.ProcessEnv {
  const model = options.model ?? "hooknostic-playback";
  return copilotAccountEnv({
    scratch: options.scratch,
    home: options.home,
    accountHome: options.accountHome,
    ...(options.base === undefined ? {} : { base: options.base }),
    extra: {
      COPILOT_PROVIDER_BASE_URL: `${options.baseUrl.replace(/\/$/, "")}/v1`,
      COPILOT_PROVIDER_TYPE: "openai",
      COPILOT_PROVIDER_WIRE_API: "completions",
      COPILOT_PROVIDER_API_KEY: options.apiKey ?? "hooknostic-playback",
      // A known catalog id keeps tool support and token limits on the
      // model-specific path; the wire model is the loopback's own name.
      // COPILOT_MODEL must name that wire model: on 1.0.123 a different one (an
      // inherited one, say) replaced both the wire model and the catalog id
      // (.capture/copilot/README.md, "Inherited BYOK variables").
      COPILOT_MODEL: model,
      COPILOT_PROVIDER_MODEL_ID: "gpt-5.4",
      COPILOT_PROVIDER_WIRE_MODEL: model,
      COPILOT_PROVIDER_MAX_PROMPT_TOKENS: "128000",
      COPILOT_PROVIDER_MAX_OUTPUT_TOKENS: "8192",
      ...options.extra,
    },
  });
}

/**
 * The environment of every Codex process the lane starts: the stripped
 * inheritance, a scratch account home, and the drive's own CODEX_HOME, created
 * if missing. Without CODEX_HOME, Codex on Windows reads the account's
 * ~/.codex (its config.toml, MCP servers included, AGENTS.md, skills and plugin
 * cache) whatever HOME and USERPROFILE say. The scratch home keeps the
 * processes Codex starts, such as an MCP server or a hook, out of the account
 * home too. Neither moves ~/.agents/skills on Windows; every `exec` also
 * writes writeCodexAccountSkillRules (.capture/harness-playback/README.md,
 * "Account home").
 */
export function codexPlaybackEnv(
  options: {
    /** The run's scratch folder, or folders: every home and state location must lie in one (assertScratchEnv). */
    scratch: string | readonly string[];
    codexHome: string;
    home: string;
    base?: NodeJS.ProcessEnv;
    /**
     * The caller's own settings, last of all and before the check, so none can
     * move a location after it was checked; `null` unsets a name.
     */
    settings?: OwnSettings;
    /** False to plan only: check, and create nothing (createCodexLocations later). */
    create?: boolean;
  },
  extra: OwnSettings = {},
): NodeJS.ProcessEnv {
  const env = withOwnSettings(
    // No inherited account location, XDG_* among them: each would name the
    // account's (or another run's) folder.
    withoutNames(
      options.base ?? withoutCredentials(),
      [/^XDG_/, ...ACCOUNT_LOCATIONS],
      EVERY_SPELLING,
    ) as NodeJS.ProcessEnv,
    scratchHomeEnv(options.home, { create: false }),
    // The Windows application-data folders move into the scratch home too, as
    // Windows CI's lane wrapper moves them (scripts/without-network.ps1).
    copilotCacheEnv(options.home, { create: false }),
    { CODEX_HOME: options.codexHome },
    extra,
    options.settings ?? {},
  );
  // Checked before anything is created (assertScratchEnv).
  assertScratchEnv(env, options.scratch, { required: ["CODEX_HOME"] });
  if (options.create !== false) createCodexLocations(env);
  return env;
}

/** Creates the folders a checked Codex environment (codexPlaybackEnv) names. */
export function createCodexLocations(env: NodeJS.ProcessEnv): void {
  createCheckedLocations(env, ["HOME", "APPDATA", "LOCALAPPDATA", "CODEX_HOME"]);
}

/**
 * The disposable local account Windows CI runs a lane as: scripts/without-network.ps1
 * creates it, runs the lane as it, and disables it after. A test pins this to
 * the script's $LaneUser.
 */
export const WINDOWS_LANE_USER = "hknoffline";

/**
 * Why Codex must not start here, or undefined where it may. On Windows,
 * Codex reads ~/.agents/skills from the operating system's profile folder,
 * whatever HOME, USERPROFILE or CODEX_HOME say
 * (.capture/harness-playback/README.md, "Account home"). The rules
 * writeCodexAccountSkillRules writes disable those skills, but do not stop
 * Codex from reading them. So on Windows the playback lane and the drift
 * driver start Codex only as the disposable account Windows CI's lane wrapper
 * creates, recognised by the operating system's own account name
 * (os.userInfo), not by any variable. Elsewhere Codex follows HOME, which
 * every drive points into scratch.
 */
export function codexWindowsAccountRefusal(
  platform: NodeJS.Platform = process.platform,
  username: string = userInfo().username,
): string | undefined {
  if (platform !== "win32" || username.toLowerCase() === WINDOWS_LANE_USER) return undefined;
  return (
    "Refusing to start Codex on Windows outside CI's disposable lane account. Codex reads ~/.agents/skills " +
    "from this account's real profile folder whatever HOME, USERPROFILE or CODEX_HOME say, and disabling " +
    'those skills does not stop it reading them (.capture/harness-playback/README.md, "Account home"). ' +
    `Run Codex playback on Windows only inside scripts/without-network.ps1, which runs it as the disposable ` +
    `local account ${WINDOWS_LANE_USER} on an elevated GitHub-hosted runner (CI's "Codex Code Mode playback" ` +
    "job), or run the Codex lane on Linux or macOS, where its scratch HOME holds that folder."
  );
}

/**
 * How Codex walks a user or repository skill root: discover_skills
 * (codex-rs/ext/skills/src/loader/discovery.rs) passes MAX_SCAN_DEPTH (6),
 * MAX_SKILLS_DIRS_PER_ROOT (2,000) and MAX_SKILLS_ENTRIES_PER_ROOT (20,000) to
 * the file system's walk: walk_via_directory_reads in
 * codex-rs/file-system/src/lib.rs at rust-v0.148.0, and the same algorithm as
 * sync_walk in codex-rs/exec-server/src/local_file_system.rs at rust-v0.175.0.
 */
const CODEX_SKILL_WALK = { maxDepth: 6, maxDirectories: 2_000, maxEntries: 20_000 } as const;

/** Rust's order for the names in a directory: by their UTF-8 bytes. */
const byUtf8 = (left: string, right: string) => Buffer.compare(Buffer.from(left), Buffer.from(right));

/**
 * The SKILL.md documents Codex lists under a user or repository skill root, as
 * canonical paths, found by Codex's own walk (CODEX_SKILL_WALK). It is
 * breadth-first, each directory's entries in name order. A directory is
 * queued, and only then marked visited by its canonical path, while its
 * parent is shallower than the depth limit, so directories down to depth six
 * are read. The shallowest path to a linked directory is the one that reads
 * it, and one reached too deep to queue is not marked. Directory links,
 * junctions included, are followed; file links are left out; hidden
 * directories are listed but not read. Past a cap Codex stops listing, and so
 * does this; its 4 MiB response cap is not modelled. A missing root holds
 * none. Any other error is thrown, where Codex records it and goes on: a drive
 * that disables the account's skills must not run on a partial list.
 */
export function codexSkillDocuments(root: string): string[] {
  try {
    statSync(root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new Error(`Cannot read the Codex skill root ${root}: ${String(error)}`, { cause: error });
  }
  const documents = new Set<string>();
  try {
    const visited = new Set([realpathSync.native(root)]);
    const queue: [directory: string, depth: number][] = [[root, 0]];
    let directories = 1;
    let entries = 0;
    walk: for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
      const [directory, depth] = next;
      for (const name of readdirSync(directory).sort(byUtf8)) {
        if (entries === CODEX_SKILL_WALK.maxEntries) break walk;
        entries += 1;
        const path = join(directory, name);
        const link = lstatSync(path).isSymbolicLink();
        const stats = statSync(path);
        if (link && !stats.isDirectory()) continue;
        if (stats.isFile()) {
          if (name === "SKILL.md") documents.add(realpathSync.native(path));
          continue;
        }
        if (!stats.isDirectory() || depth >= CODEX_SKILL_WALK.maxDepth || name.startsWith(".")) continue;
        const identity = realpathSync.native(path);
        if (visited.has(identity)) continue;
        visited.add(identity);
        if (directories < CODEX_SKILL_WALK.maxDirectories) {
          directories += 1;
          queue.push([path, depth + 1]);
        }
      }
    }
  } catch (error) {
    throw new Error(`Cannot list the Codex skills under ${root}: ${String(error)}`, { cause: error });
  }
  return [...documents].sort();
}

/**
 * The repository skill roots Codex lists for a session in `cwd`: .agents/skills
 * in every directory from the project root down to `cwd`
 * (repo_agents_skill_roots and dirs_between_project_root_and_cwd,
 * codex-rs/ext/skills/src/host_roots.rs, rust-v0.148.0 and rust-v0.175.0), and
 * each one's .codex/skills, a project config layer's skills.
 */
function codexProjectSkillRoots(projectDir: string, cwd: string): string[] {
  const below = relative(projectDir, cwd);
  // Outside the project only when the first component is "..": a directory
  // named "..fixtures" is inside it.
  const outside = below.split(/[\\/]/)[0] === ".." || isAbsolute(below);
  const steps = below === "" || outside ? [] : below.split(/[\\/]/);
  const directories = [projectDir, ...steps.map((_, index) => join(projectDir, ...steps.slice(0, index + 1)))];
  if (steps.length === 0 && below !== "") directories.push(cwd);
  return directories.flatMap((directory) => [
    join(directory, ".agents", "skills"),
    join(directory, ".codex", "skills"),
  ]);
}

const ACCOUNT_SKILL_RULES_BEGIN = "# >>> hooknostic: the account's own skills, disabled for this drive";
const ACCOUNT_SKILL_RULES_END = "# <<< hooknostic: the account's own skills";

/**
 * Keeps the account's own skills out of a Codex drive on Windows: writes a
 * `[[skills.config]]` rule disabling each SKILL.md Codex would list under the
 * profile's ~/.agents/skills into the drive's CODEX_HOME/config.toml, replacing
 * any it wrote there before, and returns their paths. Codex lists that root
 * from dirs::home_dir() (codex-rs/ext/skills/src/host_roots.rs,
 * rust-v0.148.0), which on Windows asks the operating system for the profile
 * folder, so neither a scratch home nor CODEX_HOME moves it. The rules live in
 * the config, not on the command line, which a .cmd launcher caps. Codex
 * matches a rule to a skill's canonical path, so an account skill that
 * resolves to the same SKILL.md as a skill of the project, listed from
 * `projectDir` for a session in `cwd` (codexProjectSkillRoots), would
 * disable the project's own; the drive stops instead, wherever that document
 * lies. On other platforms Codex follows HOME, which the drive's
 * scratch home moves, and this writes nothing
 * (.capture/harness-playback/README.md, "Account home").
 */
export function writeCodexAccountSkillRules(options: {
  codexHome: string;
  projectDir: string;
  /** The session's directory, in `projectDir`; `projectDir` itself by default. */
  cwd?: string;
  profile?: string;
  platform?: NodeJS.Platform;
  /** The scratch folder config.toml must lie in (assertScratchFile); `codexHome` by default. */
  root?: string | readonly string[];
}): string[] {
  if ((options.platform ?? process.platform) !== "win32") return [];
  const root = join(options.profile ?? userInfo().homedir, ".agents", "skills");
  const documents = codexSkillDocuments(root);
  const project = new Set(
    codexProjectSkillRoots(options.projectDir, options.cwd ?? options.projectDir).flatMap(codexSkillDocuments),
  );
  const shared = documents.filter((path) => project.has(path));
  if (shared.length > 0) {
    throw new Error(
      `An account skill under ${root} and a project skill resolve to the same SKILL.md: ${shared.join(", ")}. ` +
        "Codex matches a skill rule to its canonical path, so the rule disabling the account skill would disable " +
        "the project's too. Remove that link from the account's skills, or run the lane from an account without it.",
    );
  }
  mkdirSync(options.codexHome, { recursive: true });
  const config = join(options.codexHome, "config.toml");
  // Before reading it too: a link would read, and then write, another file.
  assertScratchFile(config, options.root ?? options.codexHome);
  let existing = "";
  try {
    existing = readFileSync(config, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const begin = existing.indexOf(ACCOUNT_SKILL_RULES_BEGIN);
  const end = existing.indexOf(ACCOUNT_SKILL_RULES_END);
  if (begin !== -1 && end > begin) {
    existing = existing.slice(0, begin) + existing.slice(end + ACCOUNT_SKILL_RULES_END.length).replace(/^\r?\n/, "");
  }
  // JSON string syntax is a TOML basic string.
  const block =
    documents.length === 0
      ? ""
      : [
          ACCOUNT_SKILL_RULES_BEGIN,
          ...documents.map((path) => `[[skills.config]]\npath = ${JSON.stringify(path)}\nenabled = false`),
          ACCOUNT_SKILL_RULES_END,
          "",
        ].join("\n");
  const separator = existing === "" || existing.endsWith("\n") ? "" : "\n";
  writeScratchFile(config, existing + separator + block, options.root ?? options.codexHome);
  return documents;
}

/**
 * An OpenCode v1 process's own directories in `projectDir`: PWD (which OpenCode
 * trusts over the spawn cwd), a scratch account home `home`, and XDG
 * directories: config inside the project, where the plugin dependency is
 * installed (prepareOpenCodePluginDependency), and data, cache and state under
 * `home`, which must lie outside the project because OpenCode snapshots the
 * project into its data directory. On Windows OpenCode 1.18.18 kept all of
 * these, and Bun's install cache, under the home directory, and nothing under
 * LOCALAPPDATA or APPDATA (.capture/harness-playback/README.md, "Account home").
 */
export function openCodeV1HomeEnv(projectDir: string, home: string): NodeJS.ProcessEnv {
  return {
    ...scratchHomeEnv(home),
    PWD: projectDir,
    XDG_CONFIG_HOME: openCodePlaybackConfigHome(projectDir),
    XDG_DATA_HOME: join(home, ".local", "share"),
    XDG_CACHE_HOME: join(home, ".cache"),
    XDG_STATE_HOME: join(home, ".local", "state"),
  };
}

/**
 * The environment of every OpenCode v1 process the lane starts in
 * `projectDir`: the stripped inheritance (every OPENCODE* and OPENCHAMBER_*
 * name, in every spelling a child reads), the network-quiet settings, then the
 * drive's own directories (openCodeV1HomeEnv), each replacing every inherited
 * spelling of its name (withOwnSettings).
 */
export function openCodeV1PlaybackEnv(
  projectDir: string,
  home: string,
  extra: NodeJS.ProcessEnv = {},
): NodeJS.ProcessEnv {
  return withOwnSettings(withoutCredentials(), playbackQuiet.opencodeV1Env, openCodeV1HomeEnv(projectDir, home), extra);
}

/**
 * The environment of every OpenCode v2 process a drive starts: the stripped
 * inheritance (every OPENCODE* name, in every spelling a child reads), the
 * drive's own settings, then the ones that keep OpenCode off the network apart
 * from the model (.capture/network-egress), each replacing every inherited
 * spelling of its name (withOwnSettings). A drive adds settings of its own
 * after this, such as a host OPENCODE_CONFIG_CONTENT layer.
 */
export function openCodeV2PlaybackEnv(own: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return withOwnSettings(withoutCredentials(), own, playbackQuiet.opencodeV2Env);
}

/**
 * A scratch Claude config directory for a drive, under `dir`. The strip drops
 * an inherited CLAUDE_CONFIG_DIR, and without one of its own Claude reads the
 * account's ~/.claude, its settings and hooks included; so every Claude drive
 * names one. Constructed playback-only state (.capture/harness-playback/README.md):
 * onboarding done and the drive's key accepted.
 */
export async function prepareClaudeConfigDir(dir: string, apiKey: string): Promise<string> {
  const configDir = join(dir, "claude-config");
  await mkdir(configDir, { recursive: true });
  assertScratchFile(join(configDir, ".claude.json"), dir);
  await writeFile(
    join(configDir, ".claude.json"),
    JSON.stringify({ hasCompletedOnboarding: true, customApiKeyResponses: { approved: [apiKey], rejected: [] } }),
  );
  return configDir;
}

export function runProcess(
  command: string,
  args: string[],
  options: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    input?: string;
    timeoutMs?: number;
    onOutput?: (stream: "stdout" | "stderr", chunk: string) => void;
  },
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawnIntact(command, args, {
      cwd: options.cwd,
      env: options.env,
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
      options.onOutput?.("stdout", chunk);
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
      options.onOutput?.("stderr", chunk);
    });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      if (process.platform === "win32" || child.pid === undefined) {
        child.kill();
      } else {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          child.kill("SIGKILL");
        }
      }
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
      rejectPromise(new Error(`${command} timed out\nstdout:\n${stdout}\nstderr:\n${stderr}`));
    }, options.timeoutMs ?? 60_000);
    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectPromise(error);
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise({ code, stdout, stderr });
    });
    child.stdin.on("error", (error) => {
      // A harness may exit before consuming stdin; that is not a playback
      // failure, but Node otherwise reports the failed write as unhandled.
      // Which code reports it is the platform's choice: EPIPE on Windows and
      // Linux, while macOS can report ENOTCONN or ECONNRESET.
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EPIPE" || code === "ENOTCONN" || code === "ECONNRESET") return;
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectPromise(error);
    });
    child.stdin.end(options.input ?? "");
  });
}

/**
 * Prepares the project-local dependency OpenCode installs before loading a
 * plugin. OpenCode's internal installer can remain pending indefinitely in a
 * fresh non-interactive container, so playback makes the same install
 * explicit before starting the harness. The dependency remains confined to
 * the throwaway playback project.
 */
export function openCodePlaybackConfigHome(projectDir: string): string {
  return join(projectDir, ".opencode-config");
}

/**
 * Settings that stop each harness's avoidable network calls during playback.
 * Each one was captured removing its destination, and none changes what a
 * drive asserts (.capture/network-egress). On Linux CI the lanes run without
 * network (scripts/without-network.sh), where these calls would fail
 * harmlessly; with the settings, they are never made.
 */
export const playbackQuiet = {
  /**
   * Codex's built-in metrics exporter (ab.chatgpt.com). Only `exec` made the
   * call on the captured builds; the `plugin` subcommands pass it too, and
   * only `--version` goes without.
   */
  codexArgs: ["-c", "analytics.enabled=false"],
  /** OpenCode v1's model catalog fetch (models.opencode.ai). */
  opencodeV1Env: { OPENCODE_DISABLE_MODELS_FETCH: "1" },
  /** OpenCode v2's model catalog fetch, and the TUI's update check (opencode.ai). */
  opencodeV2Env: { OPENCODE_DISABLE_MODELS_FETCH: "1", OPENCODE_DISABLE_AUTOUPDATE: "1" },
} as const;

/** A free TCP port the OS is not holding (bind-and-close race is acceptable here). */
export async function freePort(): Promise<number> {
  const net = await import("node:net");
  return new Promise((resolvePromise, rejectPromise) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const address = srv.address() as { port: number };
      srv.close(() => resolvePromise(address.port));
    });
    srv.on("error", rejectPromise);
  });
}

export async function prepareOpenCodePluginDependency(projectDir: string, harnessVersion: string): Promise<void> {
  const dependencyDirs = [join(projectDir, ".opencode"), join(openCodePlaybackConfigHome(projectDir), "opencode")];
  for (const dependencyDir of dependencyDirs) {
    const result = await runProcess(
      "npm",
      [
        "install",
        "--prefix",
        dependencyDir,
        "--ignore-scripts",
        "--no-fund",
        "--no-audit",
        "--save-exact",
        // Without network (scripts/without-network.sh sets this), install only
        // from the cache that scripts/prepare-offline-playback.mjs filled just
        // before, so a gap fails at once with ENOTCACHED instead of retrying
        // into the timeout. Elsewhere npm resolves online as it always has, so
        // a capture drive never records a dependency set from a stale cache.
        ...(process.env["HOOKNOSTIC_PLAYBACK_NETWORK"] === "none" ? ["--offline"] : []),
        `@opencode-ai/plugin@${harnessVersion}`,
      ],
      { cwd: projectDir, env: process.env, timeoutMs: 60_000 },
    );
    if (result.code !== 0) {
      throw new Error(
        `OpenCode plugin dependency install exited ${result.code}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
      );
    }
  }
}

function jsonSchemaForTool(tool: Record<string, unknown>): Record<string, unknown> {
  const direct = tool["parameters"] ?? tool["input_schema"];
  if (direct !== null && typeof direct === "object") return direct as Record<string, unknown>;
  const fn = tool["function"];
  if (fn !== null && typeof fn === "object") {
    const parameters = (fn as Record<string, unknown>)["parameters"];
    if (parameters !== null && typeof parameters === "object") {
      return parameters as Record<string, unknown>;
    }
  }
  return {};
}

function toolName(tool: Record<string, unknown>): string | undefined {
  if (typeof tool["name"] === "string") return tool["name"];
  const fn = tool["function"];
  if (fn !== null && typeof fn === "object") {
    const name = (fn as Record<string, unknown>)["name"];
    if (typeof name === "string") return name;
  }
  return undefined;
}

function requestTools(request: Record<string, unknown>): Record<string, unknown>[] {
  const tools = request["tools"];
  // Codex wraps MCP tools in namespace groups: {type:"namespace", name:
  // "mcp__<server>", tools:[...]}. Track the namespace so a scripted call can
  // emit the fully-qualified routable name `mcp__<server>.<tool>` (verified on
  // codex 0.151.0 -- the router rejects the bare inner name).
  const flatten = (entries: unknown[], namespace?: string): Record<string, unknown>[] =>
    entries.flatMap((entry) => {
      if (entry === null || typeof entry !== "object") return [];
      const record = entry as Record<string, unknown>;
      if (record["type"] === "namespace" && Array.isArray(record["tools"])) {
        return flatten(record["tools"] as unknown[], String(record["name"] ?? ""));
      }
      return [namespace ? { ...record, namespace } : record];
    });
  if (Array.isArray(tools)) return flatten(tools);
  if (tools !== null && typeof tools === "object") {
    return Object.entries(tools).map(([name, value]) => ({
      ...(value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {}),
      name,
    }));
  }
  return [];
}

/**
 * The tools a model request advertised: name, wire type, and the argument keys
 * its schema declares. Capture drives read this from a discovery turn to script
 * calls against the harness's own live schemas instead of remembered ones.
 */
export function describeTools(
  request: Record<string, unknown>,
): { name: string; type?: string; namespace?: string; properties: string[] }[] {
  return requestTools(request).flatMap((tool) => {
    const name = toolName(tool);
    if (name === undefined) return [];
    const schema = jsonSchemaForTool(tool);
    const properties =
      schema["properties"] !== null && typeof schema["properties"] === "object"
        ? Object.keys(schema["properties"] as object)
        : [];
    return [
      {
        name,
        ...(typeof tool["type"] === "string" ? { type: tool["type"] } : {}),
        ...(tool["namespace"] !== undefined ? { namespace: String(tool["namespace"]) } : {}),
        properties,
      },
    ];
  });
}

function scriptedNodeScript(scenario: PlaybackScenario, marker: string): string {
  let script: string;
  if (scenario === "rewrite") {
    script = `require('node:fs').writeFileSync('${marker}','hooknostic-original')`;
  } else if (scenario === "block") {
    script = `require('node:fs').writeFileSync('hooknostic-blocked.txt','unexpected-execution')`;
  } else if (scenario === "continuation") {
    script = `process.stdout.write('hooknostic-block-continuation')`;
  } else {
    script = "process.stderr.write('hooknostic-intentional-failure');process.exit(17)";
  }
  if (process.env["HOOKNOSTIC_PLAYBACK_FILL"] !== undefined) {
    // Compaction drive: the command emits a huge stdout payload on top of the
    // marker write so each tool result fills the context window and forces the
    // harness to compact. The fill marker in the output lets the test assert
    // the growth reached the model side.
    script += `;process.stdout.write(process.env['HOOKNOSTIC_PLAYBACK_FILL'])`;
  }
  return script;
}

function scriptedShellCommand(scenario: PlaybackScenario, marker: string): string {
  return `node -e "${scriptedNodeScript(scenario, marker)}"`;
}

/** The advertised tool a script step names: its exact name, or a name ending in it. */
function namedTool(tools: Record<string, unknown>[], name: string): Record<string, unknown> | undefined {
  // Exact name first: a bare suffix match would resolve `Edit` to whichever of
  // `Edit`, `MultiEdit` or `NotebookEdit` the harness happened to list first.
  return (
    tools.find((candidate) => toolName(candidate) === name) ??
    tools.find((candidate) => toolName(candidate)?.endsWith(name))
  );
}

/**
 * Claude Code's tool for waiting on MCP servers that are still connecting. On
 * 2.1.295 and 2.1.296 a `-p` run sent its first request before a plugin's
 * stdio server had connected: the request listed this tool and the tools of
 * the servers that had connected, and not the stdio server's. Called with no
 * arguments it waits for every pending server, and the next request lists
 * their tools (.capture/harness-playback).
 */
const PENDING_SERVERS_TOOL = "WaitForMcpServers";
/** Discovery calls one script step gets before its tool is reported missing. */
const TOOL_DISCOVERY_ATTEMPTS = 2;

/**
 * Use only a discovery tool the request actually offers. Claude 2.1.306's
 * ToolSearch both waits for connecting servers and loads deferred schemas;
 * the next request lists the requested tool (.capture/harness-playback).
 * Older requests offer WaitForMcpServers instead. Both share one step budget.
 */
function discoverMissingTool(request: Record<string, unknown>, action: TurnAction): TurnAction | undefined {
  if (action.kind !== "tool" || action.toolName === undefined) return undefined;
  const tools = requestTools(request);
  if (namedTool(tools, action.toolName) !== undefined) return undefined;
  if (tools.some((candidate) => toolName(candidate) === "ToolSearch"))
    return { kind: "tool", toolName: "ToolSearch", arguments: { query: action.toolName, max_results: 5 } };
  if (tools.some((candidate) => toolName(candidate) === PENDING_SERVERS_TOOL))
    return { kind: "tool", toolName: PENDING_SERVERS_TOOL, arguments: {} };
  return undefined;
}

export function scriptedTool(
  request: Record<string, unknown>,
  scenario: PlaybackScenario,
  marker = "hooknostic-tool.txt",
  preferredTool?: string,
  explicitArguments?: Record<string, unknown>,
): { name: string; namespace?: string; arguments: string } {
  const tools = requestTools(request);
  const tool = preferredTool
    ? namedTool(tools, preferredTool)
    : tools.find((candidate) => /bash|shell|exec|powershell/i.test(toolName(candidate) ?? ""));
  if (tool === undefined) {
    throw new Error(`playback request exposed no usable tool: ${JSON.stringify(tools)}`);
  }
  const name = toolName(tool)!;
  // Namespace tools (Codex MCP groups, multi_agent_v1) resolve by the exact
  // {namespace, name} pair; the pair emission is the same for every payload,
  // so compute it once and branch only on the arguments below.
  const namespaceEmission =
    tool["namespace"] !== undefined
      ? {
          // The namespace tool spec the model sees carries name
          // "mcp__<server>", and the callable emission mirrors it verbatim:
          // name = bare inner tool name, namespace = the container name
          // ("mcp__<server>", no trailing underscores). The flattened-name form
          // (`mcp__<server>__<tool>` in `name` alone) and the trailing-__
          // namespace variant both fail the exact match with "unsupported
          // call" on codex 0.151.0 (verified live; upstream openai/codex#33263
          // records the same resolution failure for proxy-flattened calls).
          name,
          namespace: String(tool["namespace"]),
        }
      : { name };
  // A capture script names the exact arguments; the harness's own validation
  // then decides whether the call reaches its hooks at all.
  if (explicitArguments !== undefined) return { ...namespaceEmission, arguments: JSON.stringify(explicitArguments) };
  const schema = jsonSchemaForTool(tool);
  const properties =
    schema["properties"] !== null && typeof schema["properties"] === "object"
      ? (schema["properties"] as Record<string, Record<string, unknown>>)
      : {};
  const key = ["command", "cmd"].find((candidate) => properties[candidate] !== undefined);
  if (key === undefined) {
    // Agent tools (Claude `Agent`, Codex `spawn_agent`) take a prompt, not a
    // command. The subagent drive emits a minimal call; the harness's own
    // router validates it against the live tool schema. `run_in_background:
    // false` keeps the subagent synchronous so SubagentStart/SubagentStop
    // both dispatch inside the turn.
    // Codex 0.151.0's spawn_agent names the task `message` ("Use either
    // message or items"); Claude's Agent uses `prompt`. `description` last:
    // some schemas carry one, and emitting it alone fails the harness's own
    // "one of: message or items" validation (observed live on 0.151.0).
    const promptKey = ["message", "prompt", "task", "description"].find(
      (candidate) => properties[candidate] !== undefined,
    );
    if (promptKey !== undefined) {
      return {
        ...namespaceEmission,
        arguments: JSON.stringify({
          ...(properties["description"] !== undefined ? { description: "Playback subagent probe" } : {}),
          [promptKey]: "Say the single word ready, then stop.",
          ...(properties["agent_type"] !== undefined ? { agent_type: "explore" } : {}),
          ...(properties["name"] !== undefined ? { name: "playback-probe" } : {}),
          ...(properties["subagent_type"] !== undefined ? { subagent_type: "general-purpose" } : {}),
          ...(properties["run_in_background"] !== undefined ? { run_in_background: false } : {}),
        }),
      };
    }
    // No prompt key either: a namespace tool taking no arguments (the MCP
    // fixture tool).
    return { ...namespaceEmission, arguments: JSON.stringify({}) };
  }
  const script = scriptedNodeScript(scenario, marker);
  const command = `node -e "${script}"`;
  const value = properties[key]?.["type"] === "array" ? ["node", "-e", script] : command;
  // Emit `description` when the tool schema declares one (Claude's Bash does;
  // fixtures carry it in tool_input). Without it a live capture reads as
  // shape drift against the committed fixtures for purely scripted reasons.
  return {
    ...namespaceEmission,
    arguments: JSON.stringify({
      [key]: value,
      ...(properties["description"] !== undefined ? { description: "Playback probe command" } : {}),
    }),
  };
}

function sse(response: ServerResponse, events: unknown[], namedEvents = false): void {
  response.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive",
  });
  for (const event of events) {
    const name =
      namedEvents && event !== null && typeof event === "object" && "type" in event
        ? `event: ${String(event.type)}\n`
        : "";
    response.write(`${name}data: ${JSON.stringify(event)}\n\n`);
  }
  response.end("data: [DONE]\n\n");
}

/** True for any URL path serving a model list (models-manager refresh). */
function urlPathToModels(urlPath: string): boolean {
  return /\/v\d+\/models$/.test(urlPath) || urlPath === "/models";
}

/**
 * What the scripted model does on one agent turn. `tool` emits one tool call
 * (the harness's shell tool by default, or `toolName` — e.g. the MCP fixture
 * tool — when set), `text` completes the conversation with plain text, and
 * `code` emits one Codex Code Mode `exec` custom tool call whose JavaScript
 * calls the nested `tools.exec_command` (OpenAI Responses only).
 */
export interface TurnAction {
  kind: "tool" | "text" | "code";
  /** The disposition of the emitted tool call; only for `kind: "tool"` / `"code"`. */
  disposition?: PlaybackScenario;
  /** Marker filename the tool script writes; only for `kind: "tool"` / `"code"`. */
  marker?: string;
  /** Exact tool name to call (defaults to the first shell-like tool declared). */
  toolName?: string;
  /** Exact JSON arguments for the call, replacing the shell-probe builder. */
  arguments?: Record<string, unknown>;
  /**
   * Raw input for a freeform (grammar) tool such as Codex's `apply_patch`,
   * emitted as a Responses `custom_tool_call`. `openai-responses` only.
   */
  freeformInput?: string;
  /** Text emitted for `kind: "text"`. */
  text?: string;
  /**
   * The input token count the turn's `response.completed` reports
   * (`openai-responses` only; default 10). Above a harness's auto-compaction
   * limit, it makes the harness compact before its next request: Codex's
   * `model_auto_compact_token_limit` (.capture/codex-model-request).
   */
  reportedInputTokens?: number;
  /** Extra nested `exec_command` arguments beside `cmd`; only for `kind: "code"`. */
  codeArgs?: Record<string, unknown>;
}

/**
 * The Code Mode `exec` source for one scripted nested shell call. The shape
 * copies the live gpt-5.6-luna emission recorded in
 * `.capture/codex-code-mode/README.md` (`await tools.exec_command({cmd, ...})`
 * then `text(r.output)`); under `code_mode_only` the nested `exec_command` is
 * not declared in the request's `tools`, so there is no schema to read the key
 * from.
 */
export function scriptedCodeModeSource(
  scenario: PlaybackScenario,
  marker = "hooknostic-tool.txt",
  codeArgs: Record<string, unknown> = {},
): string {
  const args = { cmd: scriptedShellCommand(scenario, marker), ...codeArgs };
  return `const r = await tools.exec_command(${JSON.stringify(args)});\ntext(r.output);\n`;
}

function anthropicTurn(
  response: ServerResponse,
  request: Record<string, unknown>,
  turn: number,
  action: TurnAction,
): void {
  const message = {
    id: `msg_playback_${turn}`,
    type: "message",
    role: "assistant",
    model: "hooknostic-playback",
    content: [],
    stop_reason: null,
    stop_sequence: null,
    usage: { input_tokens: 10, output_tokens: 1 },
  };
  const events: unknown[] = [{ type: "message_start", message }];
  if (action.kind === "tool") {
    const tool = scriptedTool(
      request,
      action.disposition ?? "rewrite",
      action.marker,
      action.toolName,
      action.arguments,
    );
    events.push(
      {
        type: "content_block_start",
        index: 0,
        content_block: { type: "tool_use", id: `toolu_playback_${turn}`, name: tool.name, input: {} },
      },
      {
        type: "content_block_delta",
        index: 0,
        delta: { type: "input_json_delta", partial_json: tool.arguments },
      },
      { type: "content_block_stop", index: 0 },
      {
        type: "message_delta",
        delta: { stop_reason: "tool_use", stop_sequence: null },
        usage: { output_tokens: 8 },
      },
    );
  } else {
    events.push(
      {
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "" },
      },
      {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: action.text ?? "playback complete" },
      },
      { type: "content_block_stop", index: 0 },
      {
        type: "message_delta",
        delta: { stop_reason: "end_turn", stop_sequence: null },
        usage: { output_tokens: 3 },
      },
    );
  }
  events.push({ type: "message_stop" });
  sse(response, events, true);
}

function responsesTurn(
  response: ServerResponse,
  request: Record<string, unknown>,
  turn: number,
  action: TurnAction,
): void {
  const id = `resp_playback_${turn}`;
  const events: unknown[] = [{ type: "response.created", response: { id } }];
  if (action.kind === "code") {
    // Code Mode's `exec` is a Responses freeform (custom) tool, so the call is
    // a `custom_tool_call` item carrying raw JavaScript in `input`, streamed
    // through `response.custom_tool_call_input.delta` -- the item shape the
    // live gpt-5.6-luna rollout recorded (.capture/codex-code-mode).
    if (!requestTools(request).some((tool) => toolName(tool) === "exec" && tool["type"] === "custom")) {
      throw new Error(`playback request advertised no Code Mode exec tool: ${JSON.stringify(requestTools(request))}`);
    }
    const input = scriptedCodeModeSource(action.disposition ?? "rewrite", action.marker, action.codeArgs);
    const item = {
      id: "ctc_playback",
      call_id: "call_playback",
      type: "custom_tool_call",
      name: "exec",
      input,
      status: "completed",
    };
    events.push(
      { type: "response.output_item.added", output_index: 0, item: { ...item, input: "", status: "in_progress" } },
      {
        type: "response.custom_tool_call_input.delta",
        item_id: item.id,
        call_id: item.call_id,
        output_index: 0,
        delta: input,
      },
      { type: "response.output_item.done", output_index: 0, item },
    );
  } else if (action.kind === "tool" && action.freeformInput !== undefined) {
    // A grammar tool takes raw text, not JSON arguments: the Responses wire
    // carries it as a custom_tool_call whose `input` is the text itself.
    const name = action.toolName ?? "apply_patch";
    if (!requestTools(request).some((candidate) => toolName(candidate) === name)) {
      throw new Error(`playback request exposed no freeform tool named ${name}`);
    }
    const item = {
      id: `ctc_playback_${turn}`,
      call_id: `call_playback_${turn}`,
      type: "custom_tool_call",
      name,
      input: action.freeformInput,
      status: "completed",
    };
    events.push(
      { type: "response.output_item.added", output_index: 0, item: { ...item, input: "" } },
      { type: "response.custom_tool_call_input.delta", item_id: item.id, output_index: 0, delta: item.input },
      { type: "response.custom_tool_call_input.done", item_id: item.id, output_index: 0, input: item.input },
      { type: "response.output_item.done", output_index: 0, item },
    );
  } else if (action.kind === "tool") {
    const tool = scriptedTool(
      request,
      action.disposition ?? "rewrite",
      action.marker,
      action.toolName,
      action.arguments,
    );
    const item = {
      id: "fc_playback",
      call_id: "call_playback",
      type: "function_call",
      name: tool.name,
      ...(tool.namespace !== undefined ? { namespace: tool.namespace } : {}),
      arguments: tool.arguments,
      status: "completed",
    };
    events.push(
      { type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } },
      {
        type: "response.function_call_arguments.delta",
        item_id: item.id,
        output_index: 0,
        delta: tool.arguments,
      },
      { type: "response.output_item.done", output_index: 0, item },
    );
  } else {
    const text = action.text ?? "playback complete";
    const item = { type: "message", role: "assistant", id: "msg_playback", status: "in_progress", content: [] };
    const part = { type: "output_text", text, annotations: [] };
    events.push(
      { type: "response.output_item.added", output_index: 0, item },
      {
        type: "response.content_part.added",
        item_id: item.id,
        output_index: 0,
        content_index: 0,
        part: { ...part, text: "" },
      },
      { type: "response.output_text.delta", item_id: item.id, output_index: 0, content_index: 0, delta: text },
      { type: "response.output_text.done", item_id: item.id, output_index: 0, content_index: 0, text },
      { type: "response.content_part.done", item_id: item.id, output_index: 0, content_index: 0, part },
    );
    events.push({
      type: "response.output_item.done",
      output_index: 0,
      item: {
        type: "message",
        role: "assistant",
        id: "msg_playback",
        status: "completed",
        content: [{ type: "output_text", text: action.text ?? "playback complete", annotations: [] }],
      },
    });
  }
  const inputTokens = action.reportedInputTokens ?? 10;
  events.push({
    type: "response.completed",
    response: {
      id,
      usage: {
        input_tokens: inputTokens,
        input_tokens_details: null,
        output_tokens: 3,
        output_tokens_details: null,
        total_tokens: inputTokens + 3,
      },
    },
  });
  sse(response, events);
}

function chatTurn(response: ServerResponse, request: Record<string, unknown>, turn: number, action: TurnAction): void {
  const base = {
    id: `chatcmpl-playback-${turn}`,
    object: "chat.completion.chunk",
    created: 0,
    model: "hooknostic-playback",
  };
  const events: unknown[] = [];
  if (action.kind === "tool") {
    const tool = scriptedTool(
      request,
      action.disposition ?? "rewrite",
      action.marker,
      action.toolName,
      action.arguments,
    );
    events.push(
      {
        ...base,
        choices: [
          {
            index: 0,
            delta: {
              role: "assistant",
              tool_calls: [
                {
                  index: 0,
                  id: "call_playback",
                  type: "function",
                  function: { name: tool.name, arguments: "" },
                },
              ],
            },
            finish_reason: null,
          },
        ],
      },
      {
        ...base,
        choices: [
          {
            index: 0,
            delta: { tool_calls: [{ index: 0, function: { arguments: tool.arguments } }] },
            finish_reason: null,
          },
        ],
      },
      { ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
    );
  } else {
    events.push(
      {
        ...base,
        choices: [
          {
            index: 0,
            delta: { role: "assistant", content: action.text ?? "playback complete" },
            finish_reason: null,
          },
        ],
      },
      { ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
    );
  }
  sse(response, events);
}

/**
 * A scenario script: one TurnAction per agent turn. Turn 1 runs the shell
 * tool; a final `text` turn completes the conversation; intermediate `tool`
 * turns drive multi-call drives (stop-prevention's second model turn).
 */
export type ScenarioScript = readonly TurnAction[];

/**
 * The playback model's ModelInfo struct, with `overrides` merged over it.
 *
 * The default advertises no Code Mode: `tool_mode: "unified"` is not a Codex
 * ToolMode, which codex-rs deserializes as omitted (Direct unless a feature
 * flag says otherwise). Codex never refreshes `/models` for this
 * unauthenticated custom provider, so an override reaches it only through a
 * static `model_catalog_json` built from this struct -- a Code Mode drive
 * passes `tool_mode: "code_mode_only"`, the value the real gpt-5.6-luna catalog
 * entry carries (.capture/codex-code-mode).
 */
export function playbackModelInfo(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    slug: "hooknostic-playback",
    display_name: "Hooknostic Playback",
    default_reasoning_level: "medium",
    supported_reasoning_levels: [
      { effort: "minimal", description: "fastest" },
      { effort: "low", description: "low" },
      { effort: "medium", description: "default" },
      { effort: "high", description: "deepest" },
    ],
    shell_type: "default",
    visibility: "list",
    supported_in_api: true,
    priority: 1,
    supports_reasoning_summary_parameter: false,
    default_reasoning_summary: "none",
    support_verbosity: false,
    default_verbosity: "medium",
    apply_patch_tool_type: "freeform",
    web_search_tool_type: "text",
    truncation_policy: { mode: "tokens", limit: 30_000 },
    supports_image_detail_original: false,
    max_context_window_tokens: 32_768,
    auto_compact_token_limit: 24_576,
    effective_context_window_percent: 100,
    input_modalities: ["text"],
    experimental_supported_tools: [],
    base_instructions: "You are a playback model for hooknostic tests.",
    supports_search_tool: false,
    use_responses_lite: false,
    tool_mode: "unified",
    multi_agent_reasoning_effort: "medium",
    context_window: 32_768,
    max_output_tokens: 4_096,
    supports_parallel_tool_calls: false,
    supports_reasoning_summaries: false,
    ...overrides,
  };
}

export async function startModelPlayback(
  protocol: ModelProtocol,
  scenario: PlaybackScenario = "rewrite",
  script?: ScenarioScript,
): Promise<ModelPlayback> {
  const turns: ScenarioScript =
    script ??
    (scenario === "rewrite" || scenario === "block" || scenario === "fail" || scenario === "continuation"
      ? [{ kind: "tool", disposition: scenario }, { kind: "text" }]
      : [{ kind: "text", text: "playback complete" }]);
  const auxiliaryAction: TurnAction = [...turns].reverse().find((action) => action.kind === "text") ?? { kind: "text" };
  const requests: unknown[] = [];
  const errors: string[] = [];
  const urls: string[] = [];
  let turn = 0;
  let discoveries = 0;
  let stepDiscoveries = 0;
  const sockets = new Set<Socket>();
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    urls.push(`${request.method} ${request.url}`);
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      // Models refresh hits /models, /v1/models, sometimes with a query
      // string. Codex's manager expects `models` as a list of ModelInfo
      // structs (slug, supported_reasoning_levels, ...); other harnesses
      // expect the OpenAI `data` list. Serve both keys with a full struct.
      const urlPath = request.url?.split("?")[0] ?? "";
      if (urlPathToModels(urlPath)) {
        response.writeHead(200, { "content-type": "application/json" });
        const modelInfo = playbackModelInfo();
        response.end(
          JSON.stringify({
            object: "list",
            models: [modelInfo],
            data: [{ ...modelInfo, object: "model", owned_by: "hooknostic" }],
          }),
        );
        return;
      }
      const body = Buffer.concat(chunks).toString("utf8");
      const parsed = body === "" ? {} : (JSON.parse(body) as Record<string, unknown>);
      requests.push(parsed);
      if (request.url?.includes("count_tokens")) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ input_tokens: 10 }));
        return;
      }
      try {
        // Harnesses may make auxiliary model calls (for example, to title a
        // session). They carry no tools and must not consume an agent-turn
        // playback step.
        const isAgentTurn = requestTools(parsed).length > 0;
        if (isAgentTurn) turn += 1;
        // Past the script's last turn the model keeps completing with text:
        // a harness that re-prompts (stop prevention) or retries gets a
        // defined response, never a 500.
        const scripted = isAgentTurn ? (turns[Math.min(turn, turns.length) - 1] ?? auxiliaryAction) : auxiliaryAction;
        // Discovery is a turn to the harness, not to the script. Keep the
        // named call pending, with a bounded budget even if discovery tools
        // change between requests. Auxiliary requests do not reset the budget.
        const discovery =
          isAgentTurn && stepDiscoveries < TOOL_DISCOVERY_ATTEMPTS ? discoverMissingTool(parsed, scripted) : undefined;
        if (discovery !== undefined) {
          turn -= 1;
          stepDiscoveries += 1;
          discoveries += 1;
        } else if (isAgentTurn) {
          stepDiscoveries = 0;
        }
        const action = discovery ?? scripted;
        if (action.kind === "code" && protocol !== "openai-responses") {
          throw new Error(`Code Mode turns are only scripted for openai-responses, not ${protocol}`);
        }
        // Counts discovery too, so no two calls of a session share an id.
        const ordinal = turn + discoveries;
        if (protocol === "anthropic-messages") {
          anthropicTurn(response, parsed, ordinal, action);
        } else if (protocol === "openai-responses") {
          responsesTurn(response, parsed, ordinal, action);
        } else {
          chatTurn(response, parsed, ordinal, action);
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        errors.push(message);
        response.writeHead(500, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: { message } }));
      }
    });
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolvePromise, rejectPromise) => {
    server.once("error", rejectPromise);
    server.listen(0, "127.0.0.1", () => resolvePromise());
  });
  const address = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    requests,
    errors,
    urls,
    get turnCount() {
      return turn;
    },
    close: () =>
      new Promise<void>((resolvePromise, rejectPromise) => {
        server.close((error) => {
          if (error) rejectPromise(error);
          else resolvePromise();
        });
        for (const socket of sockets) socket.destroy();
      }),
  };
}

/**
 * Captured input/canonical pairs. An input the directory's declined.json lists
 * is a captured invocation the adapter deliberately does not map: it has no
 * canonical, and its replay must dispatch no hook. Every other input must have
 * a canonical.
 */
async function fixturePairs(fixturesDir: string) {
  const declined = declinedFixtures(fixturesDir);
  const names = (await readdir(fixturesDir)).filter((name) => name.endsWith(".input.json")).sort();
  return Promise.all(
    names.map(async (name) => {
      const stem = name.slice(0, -".input.json".length);
      const enrichment = await readFile(join(fixturesDir, `${stem}.enrichment.json`), "utf8")
        .then((text) => JSON.parse(text) as { nativeEvent?: string })
        .catch(() => undefined);
      return {
        name,
        input: JSON.parse(await readFile(join(fixturesDir, name), "utf8")) as Record<string, unknown>,
        hint: enrichment?.nativeEvent,
        canonical: declined.has(stem)
          ? undefined
          : (JSON.parse(await readFile(join(fixturesDir, `${stem}.canonical.json`), "utf8")) as {
              event: HookEventName;
            }),
      };
    }),
  );
}

async function readTrace(path: string): Promise<{ event: HookEventName }[]> {
  const contents = await readFile(path, "utf8");
  return contents
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { event: HookEventName });
}

export async function traceEvents(path: string): Promise<HookEventName[]> {
  return (await readTrace(path)).map((entry) => entry.event);
}

const HOOK_PROCESS_RECORDER = pathToFileURL(require.resolve("./hook-process-recorder.mjs")).href;

/**
 * Environment that makes every generated hook process record its own start,
 * exit code, wall time, stdout and stderr to `logPath`, through a test-only
 * Node preload (`hook-process-recorder.mjs`). Codex 0.156.1 reports a failed
 * hook as `hook: <Event> Failed` and nothing else, so this is how a failed
 * drive names its cause. Existing NODE_OPTIONS are kept.
 */
export function hookProcessRecorderEnv(logPath: string, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  // A file URL percent-encodes spaces and has no backslashes, so it needs no
  // quoting in NODE_OPTIONS, which splits on spaces.
  const preload = `--import ${HOOK_PROCESS_RECORDER}`;
  const existing = base["NODE_OPTIONS"];
  return {
    HOOKNOSTIC_PLAYBACK_HOOK_LOG: logPath,
    NODE_OPTIONS: existing ? `${existing} ${preload}` : preload,
  };
}

interface HookProcessRecord {
  pid: number;
  phase: "start" | "stdin" | "uncaught" | "exit";
  atMs?: number;
  startedAt?: number;
  bootMs?: number;
  nativeEvent?: string;
  code?: number;
  durationMs?: number;
  stdout?: string;
  stderr?: string;
  origin?: string;
  error?: string;
  writeErrors?: string[];
}

/** A recorder log's records, by hook process. Throws when the log directory is unreadable. */
async function readHookProcessRecords(logPath: string): Promise<Map<number, HookProcessRecord[]>> {
  // The recorder writes `<logPath>.<pid>.jsonl`, one file per hook process.
  let contents = "";
  const prefix = `${basename(logPath)}.`;
  for (const name of await readdir(dirname(logPath))) {
    if (name.startsWith(prefix) && name.endsWith(".jsonl")) {
      contents += await readFile(join(dirname(logPath), name), "utf8");
    }
  }
  const byPid = new Map<number, HookProcessRecord[]>();
  for (const line of contents.split("\n").filter(Boolean)) {
    let parsed: HookProcessRecord;
    try {
      parsed = JSON.parse(line) as HookProcessRecord;
    } catch {
      continue;
    }
    byPid.set(parsed.pid, [...(byPid.get(parsed.pid) ?? []), parsed]);
  }
  return byPid;
}

/**
 * What each hook process that exited wrote to its real stdout, the harness's
 * wire, with the native event it read from stdin; in no particular order. A
 * process with no exit record is left out (hookProcessReport names those).
 */
export async function hookProcessOutputs(
  logPath: string,
): Promise<{ nativeEvent: string | undefined; stdout: string }[]> {
  return [...(await readHookProcessRecords(logPath)).values()].flatMap((records) => {
    const exit = records.find((record) => record.phase === "exit");
    return exit === undefined ? [] : [{ nativeEvent: exit.nativeEvent, stdout: exit.stdout ?? "" }];
  });
}

/**
 * One block per hook process from a recorder log, in start order: native event,
 * exit code, wall time from process start, and its stdout and stderr. A process
 * with no exit record is called out, because that is a hook killed or aborted
 * before Node could run its exit handlers.
 */
export async function hookProcessReport(logPath: string): Promise<string> {
  let byPid: Map<number, HookProcessRecord[]>;
  try {
    byPid = await readHookProcessRecords(logPath);
  } catch (error) {
    return `hook processes: recorder logs unreadable at ${logPath} (${error instanceof Error ? error.message : String(error)})`;
  }
  const blocks = [...byPid.entries()]
    .map(([pid, records]) => {
      const start = records.find((record) => record.phase === "start");
      const exit = records.find((record) => record.phase === "exit");
      const input = records.find((record) => record.phase === "stdin");
      const uncaught = records.filter((record) => record.phase === "uncaught");
      const startedAt = start?.startedAt === undefined ? "?" : new Date(start.startedAt).toISOString();
      const progress = input ? `stdin read by ${input.atMs}ms` : "stdin never fully read";
      const head = exit
        ? `${exit.nativeEvent ?? "<event unread>"} pid ${pid}: exit ${exit.code} after ${exit.durationMs}ms (node boot ${start?.bootMs ?? "?"}ms, ${progress}, started ${startedAt})`
        : `${input?.nativeEvent ?? "<event unread>"} pid ${pid}: NO EXIT RECORD -- killed or aborted before exit handlers ran (node boot ${start?.bootMs ?? "?"}ms, ${progress}, started ${startedAt})`;
      const lines = [head];
      for (const record of uncaught) lines.push(`  uncaught (${record.origin}): ${record.error}`);
      const writeErrors = records.at(-1)?.writeErrors;
      if (writeErrors?.length) lines.push(`  recorder write retries: ${writeErrors.join("; ")}`);
      if (exit) {
        lines.push(`  stdout: ${exit.stdout === "" ? "<empty>" : JSON.stringify(exit.stdout)}`);
        lines.push(`  stderr: ${exit.stderr === "" ? "<empty>" : JSON.stringify(exit.stderr)}`);
      }
      return { startedAt: start?.startedAt ?? 0, text: lines.join("\n") };
    })
    .sort((a, b) => a.startedAt - b.startedAt);
  return blocks.length === 0
    ? "hook processes: none recorded (no generated hook reached JavaScript)"
    : `hook processes (${blocks.length}):\n${blocks.map((block) => block.text).join("\n")}`;
}

/**
 * The events `codex exec` reported as failed, from its stdout and stderr.
 *
 * A failed event with no recorded process of its own never reached JavaScript:
 * on 0.156.1 that was a hook killed at its hooks.json timeout while its process
 * was still starting (.capture/codex-hook-failure). Codex prints no cause.
 */
export function codexFailedHooks(output: string): string {
  if (output.trim() === "") return "codex produced no output; no hook status was reported";
  const failed = [...output.matchAll(/^hook: (\w+) Failed\s*$/gm)].map((match) => match[1]);
  return failed.length === 0
    ? "codex reported no failed hook"
    : `codex reported failed hooks: ${failed.join(", ")} (Codex prints no cause; compare the hook processes below)`;
}

/** The native `timeout` per event in the drive's generated hooks.json. */
export async function codexHookTimeouts(artifactDir: string): Promise<string> {
  try {
    const hooksJson = JSON.parse(await readFile(join(artifactDir, ".codex/hooks.json"), "utf8")) as {
      hooks: Record<string, { hooks: { timeout?: number }[] }[]>;
    };
    const timeouts = Object.entries(hooksJson.hooks).map(
      ([event, groups]) => `${event}=${groups.flatMap((group) => group.hooks.map((hook) => hook.timeout)).join("/")}s`,
    );
    return `hooks.json timeouts: ${timeouts.join(", ")}`;
  } catch (error) {
    return `hooks.json timeouts: unreadable (${error instanceof Error ? error.message : String(error)})`;
  }
}

/**
 * The dialect an OpenCode shell call should carry on this host, or why the lane
 * cannot say (ADR-0029). OpenCode runs whatever the host points it at, so the
 * expectation comes from the host and only where a capture says what follows
 * (`.capture/shell-dialects`). On Windows and Linux: a `SHELL` naming a shell
 * the adapter maps is the shell stated, with no `SHELL` Windows ran a
 * PowerShell and Linux bash, and Linux ran and stated bash where `SHELL` named
 * fish. On macOS one configuration was captured, a `SHELL` naming bash, which
 * was stated and run. Anywhere else a call without a dialect is correct, and
 * asserting one would blame the harness's wording for the host: a `SHELL` the
 * adapter leaves unmapped, such as sh or tcsh, any other macOS configuration,
 * and any other platform.
 */
export function openCodeShellDialectExpectation(
  env: Readonly<Record<string, string | undefined>> = process.env,
  platform: string = process.platform,
): { dialect: ShellDialect } | { skip: string } {
  if (platform !== "win32" && platform !== "linux" && platform !== "darwin") {
    return { skip: `no capture says what OpenCode states about its shell on ${platform}` };
  }
  const shell = env["SHELL"];
  if (shell === undefined || shell === "") {
    if (platform === "darwin") return { skip: "no capture says what OpenCode states on macOS with SHELL unset" };
    return { dialect: platform === "win32" ? "powershell" : "posix" };
  }
  const name = shell
    .split(/[\\/]/)
    .at(-1)!
    .toLowerCase()
    .replace(/\.exe$/, "");
  if (platform === "darwin") {
    return name === "bash"
      ? { dialect: "posix" }
      : { skip: `no capture says what OpenCode states on macOS with SHELL naming ${name}` };
  }
  // The one shell a capture saw OpenCode refuse: it ran bash instead and said so.
  if (name === "fish" && platform === "linux") return { dialect: "posix" };
  const dialect = dialectOfStatedShell(name);
  return dialect === undefined
    ? { skip: `SHELL names ${name}, which the adapter does not map to a dialect` }
    : { dialect };
}

/**
 * Every shell call in a playback trace carries the dialect this host calls for.
 * The adapter reads the shell's name out of prose the harness writes for the
 * model, so this is the check that notices when a build rewords it: the calls
 * would then carry no dialect at all.
 */
export function expectOpenCodeShellDialect(dialects: readonly unknown[], expected: ShellDialect): void {
  expect(dialects.length, "no shell tool.before reached the trace").toBeGreaterThan(0);
  expect(
    dialects,
    `this host calls for ${expected} (SHELL=${process.env["SHELL"] ?? "unset"}). A call with no dialect means ` +
      "the build no longer states its shell in the wording packages/adapter-opencode/src/shell-statement.ts " +
      "reads; .capture/shell-dialects/drive.mjs records what it states now.",
  ).toEqual(dialects.map(() => expected));
}

/** The events the replayed fixtures should trace, a declined one tracing none. */
function canonicalEvents(pairs: readonly { canonical: { event: HookEventName } | undefined }[]): HookEventName[] {
  return pairs.flatMap((fixture) => (fixture.canonical === undefined ? [] : [fixture.canonical.event]));
}

export async function replayCommandFixtures(build: PlaybackBuild, fixturesDir: string): Promise<void> {
  const pairs = await fixturePairs(fixturesDir);
  for (const fixture of pairs) {
    const result = await runNode([build.runtimePath, ...(fixture.hint === undefined ? [] : [fixture.hint])], {
      cwd: build.artifactDir,
      input: JSON.stringify(fixture.input),
      env: { ...process.env, HOOKNOSTIC_PLAYBACK_TRACE: build.tracePath },
    });
    expect(result.code, `${fixture.name}: ${result.stderr}`).toBe(0);
  }
  expect((await readTrace(build.tracePath)).map((entry) => entry.event)).toEqual(canonicalEvents(pairs));
}

export async function replayOpenCodeFixtures(build: PlaybackBuild, fixturesDir: string): Promise<void> {
  const pairs = await fixturePairs(fixturesDir);
  const previousTrace = process.env["HOOKNOSTIC_PLAYBACK_TRACE"];
  process.env["HOOKNOSTIC_PLAYBACK_TRACE"] = build.tracePath;
  try {
    const imported = (await import(`${pathToFileURL(build.runtimePath).href}?playback=1`)) as {
      default: (input: {
        directory: string;
        worktree?: string;
      }) => Promise<Record<string, (input: unknown, output: unknown) => Promise<void>>>;
    };
    for (const fixture of pairs) {
      const native = fixture.input as {
        hook: string;
        directory: string;
        worktree?: string;
        input: unknown;
        output?: unknown;
      };
      const callbacks = await imported.default({
        directory: native.directory,
        ...(native.worktree !== undefined ? { worktree: native.worktree } : {}),
      });
      const callback = callbacks[native.hook];
      expect(callback, `${fixture.name}: generated plugin did not register ${native.hook}`).toBeDefined();
      await callback!(native.input, native.output ?? {});
    }
  } finally {
    if (previousTrace === undefined) delete process.env["HOOKNOSTIC_PLAYBACK_TRACE"];
    else process.env["HOOKNOSTIC_PLAYBACK_TRACE"] = previousTrace;
  }
  expect((await readTrace(build.tracePath)).map((entry) => entry.event)).toEqual(canonicalEvents(pairs));
}

/**
 * Replay pi fixture invocations through the generated production artifact.
 * pi's shim exports an extension factory, not a callback map: the factory is
 * driven through a recording ExtensionAPI double that routes each native
 * event to the subscription pi would have registered.
 */
export async function replayPiFixtures(build: PlaybackBuild, fixturesDir: string): Promise<void> {
  const pairs = await fixturePairs(fixturesDir);
  const previousTrace = process.env["HOOKNOSTIC_PLAYBACK_TRACE"];
  process.env["HOOKNOSTIC_PLAYBACK_TRACE"] = build.tracePath;
  try {
    const imported = (await import(`${pathToFileURL(build.runtimePath).href}?playback=1`)) as {
      default: (pi: {
        on: (event: string, handler: (event: unknown, ctx: unknown) => Promise<unknown> | unknown) => void;
      }) => void;
    };
    const subscriptions = new Map<string, Array<(event: unknown, ctx: unknown) => Promise<unknown> | unknown>>();
    imported.default({
      on: (event, handler) => {
        const list = subscriptions.get(event) ?? [];
        list.push(handler);
        subscriptions.set(event, list);
      },
    });
    for (const fixture of pairs) {
      const native = fixture.input as {
        event: { type?: unknown };
        ctx: { cwd: string; mode?: string };
      };
      const type = native.event.type;
      expect(typeof type, `${fixture.name}: fixture has no event type`).toBe("string");
      const handlers = subscriptions.get(type as string);
      expect(handlers, `${fixture.name}: generated extension did not register ${type}`).toBeDefined();
      // Every handler the extension registered for the event, in order, as
      // pi's ExtensionRunner calls them: the shim registers run tracking
      // beside its dispatch handler for before_agent_start.
      for (const handler of handlers!) {
        await handler(native.event, { cwd: native.ctx.cwd, ...(native.ctx.mode ? { mode: native.ctx.mode } : {}) });
      }
    }
  } finally {
    if (previousTrace === undefined) delete process.env["HOOKNOSTIC_PLAYBACK_TRACE"];
    else process.env["HOOKNOSTIC_PLAYBACK_TRACE"] = previousTrace;
  }
  expect((await readTrace(build.tracePath)).map((entry) => entry.event)).toEqual(canonicalEvents(pairs));
}

/**
 * The playback provider extension for pi: registers an openai-completions
 * provider pointing at the loopback model server, so the drive needs no
 * credentials and spends nothing. Same mechanism as .capture/pi's
 * provider-ollama.ts (verified live against 0.84.4).
 */
export async function writePiProviderExtension(
  artifactDir: string,
  baseUrl: string,
  options: { provider?: string; model?: string; apiKey?: string } = {},
): Promise<string> {
  const provider = options.provider ?? "hooknostic-playback";
  const model = options.model ?? "hooknostic-playback";
  const apiKey = options.apiKey ?? "playback";
  const path = join(artifactDir, "playback-provider.js");
  assertScratchFile(path, artifactDir);
  await writeFile(
    path,
    `export default function (pi) {
  pi.registerProvider(${JSON.stringify(provider)}, {
    baseUrl: ${JSON.stringify(baseUrl)},
    apiKey: ${JSON.stringify(apiKey)},
    api: "openai-completions",
    models: [
      {
        id: ${JSON.stringify(model)},
        name: ${JSON.stringify(model)},
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128000,
        maxTokens: 8192,
      },
    ],
  });
}
`,
    "utf8",
  );
  return path;
}
