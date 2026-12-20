import { type ChildProcessWithoutNullStreams, execSync, spawn, type SpawnOptions, spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo, Socket } from "node:net";
import { homedir, tmpdir, userInfo } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

import { spawn as crossSpawn } from "cross-spawn";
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
import { deleteNames, SESSION_MARKERS, withoutNames } from "../../../scripts/environment-names.mjs";
// @ts-expect-error The shared launch builders are plain JavaScript.
import { assertCaseLaunch, caseEnvironment, caseLaunch } from "../../../scripts/isolated-launch.mjs";
// @ts-expect-error The shared launch builders are plain JavaScript.
import { CREDENTIALS, npmCache, PACKAGE_TOOL_SETTINGS } from "../../../scripts/isolated-launch.mjs";
// @ts-expect-error The shared launch builders are plain JavaScript.
import { accountProfile, profileReadLimit as sharedProfileReadLimit } from "../../../scripts/isolated-launch.mjs";
// @ts-expect-error The shared launch builders are plain JavaScript.
import { toolEnvironment as sharedToolEnv, toolFolder as sharedToolDir } from "../../../scripts/isolated-launch.mjs";
import { redactor } from "./probe-observation.js";

/**
 * The working folder and environment for a lookup or process-control tool a
 * test starts itself (`where`/`which`, `taskkill`, `tar`): a scratch
 * folder and only what the tool needs to run (scripts/isolated-launch.mjs).
 */
export function toolOptions(): { cwd: string; env: Record<string, string> } {
  return { cwd: sharedToolDir() as string, env: sharedToolEnv() as Record<string, string> };
}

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
  /**
   * When each entry of `requests` arrived (`Date.now()`, the same index), so a
   * capture can place model turns among hook events on one clock.
   */
  requestTimes: number[];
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
 * Events whose `context.add` cell resolves for the build's target: the
 * adapter's referenceVersion, or the override's version. The single source of
 * truth for both the IR declarations and the generated plugin source:
 * `addContext` on an event outside this set is an HN401 unsupported-effect
 * error at runtime (fail-open, unasserted), so both views must limit the
 * effect to this set. It follows the same target as the capabilities the shim
 * receives, so a cell claimed only above referenceVersion is driven too.
 */
export function contextAddEvents(
  adapter: HarnessAdapter,
  override: PlaybackTargetOverride = {},
): ReadonlySet<HookEventName> {
  const target = targetFor(adapter, ".", override);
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
          continuationActive: event.continuationActive,
          rawStopHookActive: event.raw?.stop_hook_active,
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
  const contextAdd = contextAddEvents(adapter, override);
  const target = targetFor(adapter, artifactDir, override);
  const resolution = adapter.capabilities(target);
  const fields = (
    [
      "prompt.before.correlation.turnId",
      "model.request.before.correlation.turnId",
      "turn.stop.lastMessage",
      "turn.stop.continuationActive",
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
      // And the hooks it compiles: what an adapter decides from them, its
      // entry and its shim decide alike.
      hooks: ir.hooks,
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

/**
 * The file a Windows command name resolves to, as runProcess's own lookup
 * finds it: each PATH entry with its quotes removed and a relative one taken
 * from `cwd`, trying PATHEXT's extensions in order (a name with one is tried
 * as is). A name with a path separator is taken as a path. Undefined when
 * nothing matches. cross-spawn 8 offers no lookup of its own.
 */
export function windowsCommandFile(command: string, env: NodeJS.ProcessEnv, cwd: string): string | undefined {
  // The spelling written last wins, as runProcess's windowsEnvironment keeps it.
  const value = (name: string) =>
    Object.entries(env)
      .filter(([key]) => key.toUpperCase() === name)
      .at(-1)?.[1];
  const isFile = (path: string) => {
    try {
      return statSync(path).isFile();
    } catch {
      return false;
    }
  };
  if (/[\\/]/.test(command)) return isFile(resolve(cwd, command)) ? resolve(cwd, command) : undefined;
  const extensions = (value("PATHEXT") ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean);
  const names = extname(command) === "" ? extensions.map((extension) => command + extension) : [command];
  for (const entry of (value("PATH") ?? "").split(";")) {
    const directory = entry.replace(/"/g, "");
    if (directory === "") continue;
    for (const name of names) {
      const path = resolve(cwd, directory, name);
      if (isFile(path)) return path;
    }
  }
  return undefined;
}

/**
 * The native executable behind the file `runProcess(command)` launches on
 * Windows ({@link windowsCommandFile}). An `.exe` is returned as is; a `.cmd`
 * shim must name exactly one native `.exe` other than node.exe (npm `%dp0%`
 * and pnpm `%~dp0` forms). Anything else throws rather than letting a caller
 * substitute another binary. Undefined when nothing matches; always undefined
 * off Windows, where no shim layer exists.
 */
export async function resolveNativeExecutable(
  command: string,
  env: NodeJS.ProcessEnv,
  cwd: string,
): Promise<string | undefined> {
  if (process.platform !== "win32") return undefined;
  const found = windowsCommandFile(command, env, cwd);
  if (found === undefined || /\.exe$/i.test(found)) return found;
  const named = /\.cmd$/i.test(found)
    ? [...new Set([...(await readFile(found, "utf8")).matchAll(/"%~?dp0%?\\([^"]+\.exe)"/gi)].map((m) => m[1]!))]
    : [];
  const native = named.filter((path) => !/(^|\\)node\.exe$/i.test(path));
  if (native.length !== 1) throw new Error(`${found} names no single native ${command} executable`);
  return resolve(dirname(found), native[0]!);
}

/**
 * Pi 1.3.0's answer to its `powershell` tool when it finds no PowerShell
 * (`getPowerShellConfig` in `dist/utils/shell.js` of the published package,
 * read without running it).
 */
export const PI_NO_POWERSHELL = "No PowerShell executable found";

/**
 * A short PATH for a Pi drive whose `powershell` tool must start: Windows
 * PowerShell's folder first, then Pi's own folder, Node's and System32
 * (`where.exe`, `cmd.exe`), each named by its full path. Pi 1.3.0 finds
 * PowerShell only by running `where pwsh.exe`, then `where powershell.exe`,
 * each under a 5 s timeout, and gives {@link PI_NO_POWERSHELL} alike for a
 * timeout, a failed or empty `where`, or a path that does not exist. `where`
 * reads the working directory and every PATH entry, so this leaves it the
 * drive's fresh scratch folder and four folders rather than a hosted runner's
 * whole PATH.
 *
 * On CI, Pi gave that answer twice on master, though the same tree had passed
 * on the pull request; those runs took about 10 s longer than the pass, which
 * suggests both lookups timed out, but the cause was not established. In this
 * scripted print-mode drive Pi starts no other program by name.
 *
 * Pi looks for `pwsh.exe` in every entry before `powershell.exe`, so its answer
 * is Windows PowerShell only while no other entry holds a `pwsh.exe`
 * (PowerShell 7 installs in a folder of its own, left out here). A host where
 * one does, or where Windows PowerShell is missing, throws as a problem of the
 * environment rather than letting Pi take another answer. Undefined off
 * Windows, or when Pi is not found on `env`'s PATH.
 */
export function piPowerShellPath(env: NodeJS.ProcessEnv, cwd: string): string | undefined {
  if (process.platform !== "win32") return undefined;
  const pi = windowsCommandFile("pi", env, cwd);
  if (pi === undefined) return undefined;
  const systemRoot = process.env["SystemRoot"] ?? "C:\\Windows";
  const system32 = join(systemRoot, "System32");
  const [powershell, ...rest] = [
    join(system32, "WindowsPowerShell", "v1.0"),
    dirname(pi),
    dirname(process.execPath),
    system32,
  ];
  const problem = !existsSync(join(powershell!, "powershell.exe"))
    ? `${join(powershell!, "powershell.exe")} is missing`
    : [powershell!, ...rest]
        .filter((folder) => existsSync(join(folder, "pwsh.exe")))
        .map((folder) => `${join(folder, "pwsh.exe")} would be Pi's answer before Windows PowerShell`)[0];
  if (problem !== undefined) {
    throw new Error(`environment problem, not the extension: ${withAccountRedacted(problem)}`);
  }
  return [powershell, ...rest].join(";");
}

/** This account's names, as probe-observation finds them: one without an account entry is left out. */
function accountNames(): string[] {
  const names = [basename(homedir())];
  try {
    names.push(userInfo().username);
  } catch {
    // No account entry: the environment's and the home folder's names remain.
  }
  for (const key of ["USERNAME", "USER", "LOGNAME"]) {
    const value = process.env[key];
    if (value !== undefined && value !== "") names.push(value);
  }
  return names;
}

/** Text with this account's home and temp folders, and its name, replaced by labels (probe-observation's redactor). */
function withAccountRedacted(text: string): string {
  return redactor({
    roots: [
      [homedir(), "<home>"],
      [tmpdir(), "<tmp>"],
    ],
    names: accountNames(),
  })(text);
}
/**
 * Why a Pi drive's `powershell` tool never ran its command, when Pi answered
 * it with {@link PI_NO_POWERSHELL}: a problem of the host, not of the
 * extension or the probe, so it is reported as one rather than as a missing
 * probe file. Undefined when no tool result in the requests the loopback
 * received says so.
 */
export function piPowerShellMissing(
  requests: readonly unknown[] | undefined,
  path: string | undefined,
): string | undefined {
  const said = (requests ?? []).some((request) => {
    const messages = (request as { messages?: unknown } | null)?.messages;
    return (
      Array.isArray(messages) &&
      messages.some(
        (message) =>
          (message as { role?: unknown } | null)?.role === "tool" &&
          JSON.stringify((message as { content?: unknown }).content ?? "").includes(PI_NO_POWERSHELL),
      )
    );
  });
  if (!said) return undefined;
  return (
    `environment problem, not the extension: Pi answered the powershell tool "${PI_NO_POWERSHELL}", so the ` +
    "probe never ran. Pi 1.3.0 finds PowerShell only by `where pwsh.exe`, then `where powershell.exe`, each " +
    `under a 5 s timeout, and neither gave it one on this host; the PATH Pi was given: ${path === undefined ? "the inherited one" : withAccountRedacted(path)}`
  );
}
/**
 * Spawn without a shell splitting arguments: cross-spawn's own `spawn`. On
 * Windows a harness CLI is usually an npm `.cmd` shim, which cross-spawn runs
 * through cmd.exe, quoting each argument so that the shim's `%*` passes it on
 * intact.
 */
export function spawnIntact(
  command: string,
  args: string[],
  options: SpawnOptions & { stdio: ["pipe", "pipe", "pipe"] },
): ChildProcessWithoutNullStreams {
  return crossSpawn(command, args, options) as ChildProcessWithoutNullStreams;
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
  // An enclosing agent session's AI_AGENT and TRACEPARENT, which would make
  // the harness look like that session's child (scripts/environment-names.mjs).
  ...SESSION_MARKERS.map((name: string) => new RegExp(`^${name}$`)),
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
    // An enclosing agent session's AI_AGENT and TRACEPARENT (SESSION_MARKERS)
    // go from a caller's base as from the default one.
    // Then #368's credential filter (scripts/isolated-launch.mjs, CREDENTIALS:
    // npm_config__auth and every other credential shape), on whichever base,
    // the default or a caller's, before the names a caller passes are set back.
    withoutNames(
      options.base ?? withoutCredentials(process.env, { platform }),
      [/^XDG_/, ...ACCOUNT_LOCATIONS, ...HARNESS_CHILD_REMOVED, ...SESSION_MARKERS, ...CREDENTIALS],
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
 * without HARNESS_CHILD_REMOVED or an enclosing agent session's AI_AGENT and
 * TRACEPARENT (from a caller's base too), under a scratch account home `home` (by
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
      [/^XDG_/, ...ACCOUNT_LOCATIONS, ...HARNESS_CHILD_REMOVED, ...SESSION_MARKERS],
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

/** writeFileSync, after assertScratchFile has checked `path` against `root`. */
export function writeScratchFile(path: string, data: string, root: string | readonly string[]): void {
  assertScratchFile(path, root);
  writeFileSync(path, data);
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

/**
 * The SKILL.md paths Codex's skill list gives skill `name` in `text`, one
 * request's text: from each line `- <name>: [<description> ](file: <path>)`,
 * the path between the line's last `(file: ` and its final `)`, so a `)` in a
 * folder name stays in the path. A path whose first segment is a root id the
 * same text declares in its roots table is resolved against that root; an
 * absolute path (0.148.0) is kept as it is; any other path is dropped.
 * Separators come back as `/`. The roots table is read as 0.177.4 sent it: rows
 * `` - `r1` = `<folder>` `` under a `### Skill roots` line, up to the next
 * heading line (there `### Available skills`). A row anywhere else declares
 * nothing.
 */
export function codexSkillListingPaths(text: string, name: string): string[] {
  const roots = new Map<string, string>();
  let inRoots = false;
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith("#")) {
      inRoots = line === "### Skill roots";
      continue;
    }
    const row = inRoots ? /^- `([^`/\\]+)` = `([^`]+)`$/.exec(line) : null;
    if (row) roots.set(row[1]!, row[2]!);
  }
  const absolute = (path: string) => path.startsWith("/") || path.startsWith("\\") || /^[A-Za-z]:[\\/]/.test(path);
  const paths: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith(`- ${name}: `) || !line.endsWith(")")) continue;
    const start = line.lastIndexOf("(file: ");
    if (start === -1) continue;
    const path = line.slice(start + "(file: ".length, -1);
    const [head, ...rest] = path.split(/[\\/]/);
    const root = roots.get(head!);
    const resolved =
      root !== undefined && rest.length > 0 ? `${root}/${rest.join("/")}` : absolute(path) ? path : undefined;
    if (resolved !== undefined) paths.push(resolved.replaceAll("\\", "/"));
  }
  return paths;
}

/**
 * Whether Codex's skill list in `text`, one request's text, gives skill
 * `name` exactly the path `<root>/<name>/SKILL.md` for one of `skillRoots`
 * (codexSkillListingPaths). Compared without regard to case on Windows.
 */
export function codexListsSkill(
  text: string,
  name: string,
  skillRoots: readonly string[],
  platform: NodeJS.Platform = process.platform,
): boolean {
  const fold = (path: string) => (platform === "win32" ? path.toLowerCase() : path);
  const expected = new Set(
    skillRoots.map((root) => fold(`${root.replaceAll("\\", "/").replace(/\/+$/, "")}/${name}/SKILL.md`)),
  );
  return codexSkillListingPaths(text, name).some((path) => expected.has(fold(path)));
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

/** One running process, as {@link listWindowsProcesses} reads it. */
export interface ListedProcess {
  pid: number;
  ppid: number;
  /** Milliseconds since the epoch; 0 when Windows did not say. */
  started: number;
  /** The image name, such as `node.exe`. */
  name: string;
  /**
   * The command line, or "" when Windows withheld it (another user's process).
   * Read only to choose a fixed label ({@link processLabel}); never printed.
   */
  command: string;
}

/** How long a timeout report waits for the process listing before it reports without one. */
export const PROCESS_LISTING_DEADLINE_MS = 5_000;

/**
 * Every process on the machine, from Win32_Process, as structured records
 * (ConvertTo-Json, so a command line with tabs or line breaks stays one field),
 * or the reason the listing failed. Asynchronous and best-effort: the listing
 * is abandoned, and its PowerShell ended, after `deadlineMs`. Windows only. A
 * lookup tool with toolOptions(): it starts no harness.
 */
export function listWindowsProcesses(deadlineMs = PROCESS_LISTING_DEADLINE_MS): Promise<ListedProcess[] | string> {
  const script =
    "Get-CimInstance -ClassName Win32_Process -Property ProcessId,ParentProcessId,CreationDate,Name,CommandLine | " +
    "ForEach-Object { [pscustomobject]@{ p = $_.ProcessId; q = $_.ParentProcessId; " +
    "s = $(if ($_.CreationDate) { [string]$_.CreationDate.ToFileTimeUtc() } else { '0' }); n = $_.Name; c = $_.CommandLine } } | " +
    "ConvertTo-Json -Compress";
  return new Promise((resolveListing) => {
    let out = "";
    let done = false;
    const finish = (value: ListedProcess[] | string): void => {
      if (done) return;
      done = true;
      clearTimeout(deadline);
      resolveListing(value);
    };
    const lister = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
      ...toolOptions(),
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    });
    const deadline = setTimeout(() => {
      lister.kill();
      finish(`process listing: no answer within ${Math.round(deadlineMs / 1000)}s`);
    }, deadlineMs);
    lister.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      out += chunk;
    });
    // Fixed categories only: an error's own text can name a path, and a parse
    // error can quote the listing, which holds every command line.
    lister.on("error", () => finish(LISTING_FAILURES.start));
    lister.on("close", (code) => finish(listingFromOutput(code, out)));
  });
}

/** The fixed failure texts a timeout report may carry for its listing; nothing else reaches it. */
export const LISTING_FAILURES = {
  start: "process listing failed: could not start",
  exit: "process listing failed: nonzero exit",
  unreadable: "process listing unreadable",
  deadline: `process listing: no answer within ${(PROCESS_LISTING_DEADLINE_MS / 1000).toFixed(0)}s`,
  other: "process listing failed",
} as const;

/** A finished listing's records, or a fixed failure category. Never echoes the output. */
export function listingFromOutput(code: number | null, out: string): ListedProcess[] | string {
  if (code !== 0) return LISTING_FAILURES.exit;
  try {
    return parseProcessListing(out);
  } catch {
    return LISTING_FAILURES.unreadable;
  }
}

/** {@link listWindowsProcesses}'s JSON, parsed. Throws on anything else. */
export function parseProcessListing(json: string): ListedProcess[] {
  const parsed = JSON.parse(json) as unknown;
  const rows = Array.isArray(parsed) ? parsed : [parsed];
  return rows.map((row) => {
    const { p, q, s, n, c } = row as { p: unknown; q: unknown; s: unknown; n: unknown; c: unknown };
    if (typeof p !== "number" || typeof q !== "number") throw new Error("a record without numeric ids");
    // A FILETIME (100 ns since 1601), in milliseconds since 1970.
    const started =
      typeof s === "string" && /^\d+$/.test(s) && s !== "0" ? Number(BigInt(s) / 10_000n) - 11_644_473_600_000 : 0;
    return { pid: p, ppid: q, started, name: typeof n === "string" ? n : "", command: typeof c === "string" ? c : "" };
  });
}

/** Images a fixed label may name; any other is "(other image)". */
const KNOWN_IMAGES = new Set([
  "codex.exe",
  "node.exe",
  "cmd.exe",
  "conhost.exe",
  "powershell.exe",
  "pwsh.exe",
  "git.exe",
  "bash.exe",
  "sh.exe",
  "copilot.exe",
  "claude.exe",
  "opencode.exe",
  "pi.exe",
]);

/** Scripts a Node process gets a fixed label for, by the script's own file name. */
// A Map, not an object: a script named like an inherited property
// (`constructor`, `toString`) must not find a label.
const KNOWN_SCRIPTS: ReadonlyMap<string, string> = new Map([
  ["codex.js", "codex launcher"],
  ["hooknostic.mjs", "hook"],
  ["hooknostic.js", "hook"],
  ["mcp-fixture-server.mjs", "MCP fixture"],
]);

/**
 * A command line's arguments, by the rules Windows programs commonly use:
 * whitespace separates, double quotes group. Good enough to find a script's
 * position; a misread only yields a generic label.
 */
function splitCommandLine(line: string): string[] {
  const args: string[] = [];
  let current = "";
  let quoted = false;
  let any = false;
  for (const ch of line) {
    if (ch === '"') {
      quoted = !quoted;
      any = true;
    } else if (/\s/.test(ch) && !quoted) {
      if (any) args.push(current);
      current = "";
      any = false;
    } else {
      current += ch;
      any = true;
    }
  }
  if (any) args.push(current);
  return args;
}

/** Node options whose value is the next argument. */
const NODE_VALUE_OPTIONS = new Set([
  "--import",
  "--require",
  "-r",
  "--loader",
  "--experimental-loader",
  "--conditions",
  "-C",
  "--input-type",
  "--env-file",
  "--title",
]);

/** Node options known to take no value. */
const NODE_FLAG_OPTIONS = new Set([
  "--experimental-strip-types",
  "--no-warnings",
  "--enable-source-maps",
  "--no-deprecation",
  "--trace-warnings",
  "--trace-uncaught",
  "--expose-gc",
  "--experimental-vm-modules",
  "--preserve-symlinks",
  "--inspect",
  "--inspect-brk",
]);

/**
 * A fixed label for a listed process, never any text from its command line: a
 * known image's name or "(other image)", and for Node what it runs, "node
 * (eval)", a known script's label, or "node (other)".
 */
export function processLabel(entry: Pick<ListedProcess, "name" | "command">): string {
  const image = entry.name.toLowerCase();
  if (!KNOWN_IMAGES.has(image)) return "(other image)";
  if (image !== "node.exe") return image;
  const args = splitCommandLine(entry.command).slice(1);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "-e" || arg === "--eval" || arg === "-p" || arg === "--print" || arg.startsWith("--eval=")) {
      return "node (eval)";
    }
    if (NODE_VALUE_OPTIONS.has(arg)) {
      i++;
      continue;
    }
    // An option with its value attached, or one known to take none.
    if (arg.startsWith("-") && (arg.includes("=") || NODE_FLAG_OPTIONS.has(arg))) continue;
    // Any other option may take the next argument as its value: which argument
    // is the script is then unknown.
    if (arg.startsWith("-")) return "node (other)";
    // The first argument that is not an option is the script.
    const base = arg.split(/[\\/]/).pop()!.toLowerCase();
    const known = KNOWN_SCRIPTS.get(base);
    return known === undefined ? "node (other)" : `node (${known})`;
  }
  return "node (other)";
}

/**
 * Images a playback drive starts on Windows, directly or through a harness: a
 * process of one of these that started around or after the drive and whose
 * parent is gone is listed as a machine-wide candidate.
 */
const DRIVE_IMAGES = /^(?:codex|node|cmd|powershell|pwsh|git|bash|sh|conhost|copilot|claude|opencode|pi)\.exe$/i;

/** At most this many lines per section of a report; the rest are counted. */
const REPORT_ROWS = 40;

/**
 * What a timeout report says about the running processes, from one listing.
 *
 * - `tree`: when `rootPid` is given, that process and its descendants, linked
 *   through parents still running (each started no earlier than its parent),
 *   its direct children first. The root counts only if the listing shows it
 *   started no earlier than `spawnedAt` less a second: a pid an exited root
 *   left and another process reused seeds nothing. A caller passes a root only
 *   while it still holds the process's handle (its exit not observed).
 * - `candidates`: machine-wide, processes of {@link DRIVE_IMAGES} not in the
 *   tree that started from a second before `spawnedAt` and whose parent no
 *   longer runs as itself. Any user's process can be one; the window also
 *   admits processes started while the listing ran. With `exitedRootPid`
 *   (the started process's pid, once its exit was observed), candidates whose
 *   parent pid is that number come first, marked so: likely its direct
 *   children, though the pid alone does not prove it.
 *
 * Fixed labels only ({@link processLabel}), never command-line text. Each
 * section is cut at {@link REPORT_ROWS} lines, with the rest counted.
 */
export function heldProcesses(
  listing: readonly ListedProcess[],
  rootPid: number | undefined,
  spawnedAt: number,
  exitedRootPid?: number,
): { tree: string[]; candidates: string[] } {
  const byPid = new Map(listing.map((entry) => [entry.pid, entry]));
  const depth = new Map<number, number>();
  const root = rootPid === undefined ? undefined : byPid.get(rootPid);
  if (root !== undefined && root.started !== 0 && root.started >= spawnedAt - 1000) depth.set(root.pid, 0);
  for (let grew = true; grew;) {
    grew = false;
    for (const entry of listing) {
      if (depth.has(entry.pid)) continue;
      const parentDepth = depth.get(entry.ppid);
      if (parentDepth === undefined) continue;
      const parent = byPid.get(entry.ppid)!;
      if (entry.started !== 0 && parent.started !== 0 && entry.started < parent.started) continue;
      depth.set(entry.pid, parentDepth + 1);
      grew = true;
    }
  }
  const age = (entry: ListedProcess): string =>
    entry.started === 0
      ? "start unknown"
      : `started ${((entry.started - spawnedAt) / 1000).toFixed(1)}s after the drive`;
  const cut = (lines: string[]): string[] =>
    lines.length <= REPORT_ROWS
      ? lines
      : [...lines.slice(0, REPORT_ROWS), `(${lines.length - REPORT_ROWS} more not shown)`];
  const tree = listing
    .filter((entry) => depth.has(entry.pid))
    .sort((a, b) => depth.get(a.pid)! - depth.get(b.pid)!)
    .map((entry) => `${processLabel(entry)} pid ${entry.pid} parent ${entry.ppid}, ${age(entry)}`);
  const candidates = listing
    .filter((entry) => {
      if (depth.has(entry.pid) || !DRIVE_IMAGES.test(entry.name)) return false;
      if (entry.started === 0 || entry.started < spawnedAt - 1000) return false;
      const parent = byPid.get(entry.ppid);
      return parent === undefined || (parent.started !== 0 && parent.started > entry.started);
    })
    .sort((a, b) => Number(b.ppid === exitedRootPid) - Number(a.ppid === exitedRootPid))
    .map(
      (entry) =>
        `${processLabel(entry)} pid ${entry.pid} parent ${entry.ppid} (gone${entry.ppid === exitedRootPid ? "; the started process's pid" : ""}), ${age(entry)}`,
    );
  return { tree: cut(tree), candidates: cut(candidates) };
}

/**
 * A timed-out child's report, for its error: what was observed of its exit
 * and, given a listing, the processes still running ({@link heldProcesses}).
 * `listing` is the listing, the reason there is none, or undefined when none
 * was taken (not Windows). The tree is listed only when the exit was not
 * observed: an exited root's pid may already name another process.
 */
export function describeTimeout(
  state: { spawnedAt: number; exitedAt: number | undefined; timedOutAt: number; pid: number | undefined },
  listing: ListedProcess[] | string | undefined,
): string {
  const seconds = (ms: number): string => `${(ms / 1000).toFixed(1)}s`;
  const lines = [
    state.exitedAt === undefined
      ? `no exit observed of the started process in ${seconds(state.timedOutAt - state.spawnedAt)}`
      : state.exitedAt > state.timedOutAt
        ? `no exit observed of the started process in ${seconds(state.timedOutAt - state.spawnedAt)}; it exited while this report was taken`
        : `exit observed of the started process after ${seconds(state.exitedAt - state.spawnedAt)}; its stdio had not closed ${seconds(state.timedOutAt - state.exitedAt)} later`,
  ];
  if (typeof listing === "string") {
    lines.push(listing);
  } else if (listing !== undefined) {
    const { tree, candidates } = heldProcesses(
      listing,
      state.exitedAt === undefined ? state.pid : undefined,
      state.spawnedAt,
      state.exitedAt === undefined ? undefined : state.pid,
    );
    lines.push(
      state.exitedAt !== undefined
        ? "its process tree: not listed (the started process had exited)"
        : tree.length === 0
          ? "its process tree: not found in the listing"
          : `its process tree, direct children first:\n  ${tree.join("\n  ")}`,
      candidates.length === 0
        ? "machine-wide candidates (drive images started since, parent gone): none"
        : `machine-wide candidates (drive images started since, parent gone; any user's):\n  ${candidates.join("\n  ")}`,
    );
  }
  return lines.join("\n");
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
    /**
     * The started process's pid and its handle, as soon as it has a pid: a
     * caller that follows its process tree (the handle says whether its exit
     * has been seen).
     */
    onSpawn?: (pid: number, child: Pick<ChildProcessWithoutNullStreams, "exitCode" | "signalCode" | "kill">) => void;
    /**
     * The process listing a timeout report reads (a test's own); by default
     * {@link listWindowsProcesses} on Windows and none elsewhere. Whatever it
     * returns, the report waits at most {@link PROCESS_LISTING_DEADLINE_MS}.
     */
    listProcesses?: () => Promise<ListedProcess[] | string>;
  },
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawnIntact(command, args, {
      cwd: options.cwd,
      env: options.env,
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
    });
    if (child.pid !== undefined) options.onSpawn?.(child.pid, child);
    const spawnedAt = Date.now();
    // `close` waits for the child's exit and for its stdio pipes to close; a
    // timeout report says whether the exit was observed.
    let exitedAt: number | undefined;
    child.on("exit", () => {
      exitedAt ??= Date.now();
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
      void timedOut();
    }, options.timeoutMs ?? 60_000);
    const timedOut = async (): Promise<void> => {
      const timedOutAt = Date.now();
      // The listing comes before any kill, while the tree is still there, and
      // is bounded: a listing that is slow, fails or never answers leaves the
      // report with the observed exit state alone.
      const lister = options.listProcesses ?? (process.platform === "win32" ? () => listWindowsProcesses() : undefined);
      let listing: ListedProcess[] | string | undefined;
      if (lister !== undefined) {
        let deadline: NodeJS.Timeout | undefined;
        const answer = await Promise.race([
          // A rejection's own text is not carried: it can name a path.
          lister().catch(() => LISTING_FAILURES.other),
          new Promise<string>((resolveDeadline) => {
            deadline = setTimeout(() => resolveDeadline(LISTING_FAILURES.deadline), PROCESS_LISTING_DEADLINE_MS);
          }),
        ]);
        // Records, or one of the fixed failure texts; any other text is not carried.
        listing =
          typeof answer !== "string" || (Object.values(LISTING_FAILURES) as string[]).includes(answer)
            ? answer
            : LISTING_FAILURES.other;
        clearTimeout(deadline);
      }
      // Whether the exit is observed now, at the kill: while it is not, this
      // process still holds the child's handle, so its pid names the child.
      const exitObserved = exitedAt !== undefined || child.exitCode !== null || child.signalCode !== null;
      const held = describeTimeout({ spawnedAt, exitedAt, timedOutAt, pid: child.pid }, listing);
      if (process.platform === "win32" && child.pid !== undefined) {
        // The whole tree: a .cmd shim (npm, pnpm, a harness) is what started,
        // and what it started in turn would outlive child.kill(). Never by pid
        // once the exit is observed: the pid may name another process by now.
        if (!exitObserved) {
          const tool = toolOptions();
          const killed = spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
            ...tool,
            stdio: "ignore",
            windowsHide: true,
          });
          if (killed.status !== 0) child.kill();
        }
      } else if (child.pid === undefined) {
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
      rejectPromise(new Error(`${command} timed out\n${held}\nstdout:\n${stdout}\nstderr:\n${stderr}`));
    };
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
 * The folder beside a launch's project that holds every home it runs in:
 * `<project>.homes`, with one case folder per harness (playbackLaunch). Beside
 * the project, not in it: OpenCode snapshots the project's work tree into a git
 * repository in its data home, and with that home inside the project one drift
 * drive's snapshot held 943 paths, 936 of them OpenCode's own state, the
 * snapshot repository included (1.18.18). A caller whose project is its own
 * temporary folder removes this one with it.
 */
export function playbackHomesRoot(projectDir: string): string {
  return join(dirname(projectDir), `${basename(projectDir)}.homes`);
}

/**
 * A new project folder under the system temporary folder, registered in
 * `registry` for removal together with its {@link playbackHomesRoot}, which
 * any launch in it (a replay's included) makes beside it.
 */
export async function playbackProjectDir(prefix: string, registry: string[]): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  registry.push(dir, playbackHomesRoot(dir));
  return dir;
}

/** OpenCode's homes' root: the shared {@link playbackHomesRoot}. */
export function openCodePlaybackHomeRoot(projectDir: string): string {
  return playbackHomesRoot(projectDir);
}

/**
 * Where an OpenCode launch's homes are ({@link openCodeLaunch} makes them): the
 * config home inside its throwaway project, the others in its case folder
 * beside it. OpenCode reads them on every platform, Windows included, and falls
 * back to the user's own (`~/.local/share/opencode` and so on). The data root
 * holds the session store: a drive that set only the config home wrote each
 * playback session into the store of the user who ran the lane. The home holds
 * the account skills and instructions OpenCode reads (~/.claude, ~/.agents) and
 * Bun's install cache (~/.bun); HOMEDRIVE and HOMEPATH name it on Windows.
 * Paths only: nothing is created.
 */
export function openCodePlaybackHomes(
  projectDir: string,
  platform: NodeJS.Platform = process.platform,
): {
  XDG_CONFIG_HOME: string;
  XDG_DATA_HOME: string;
  XDG_STATE_HOME: string;
  XDG_CACHE_HOME: string;
  HOME: string;
  USERPROFILE: string;
  HOMEDRIVE?: string;
  HOMEPATH?: string;
} {
  const caseRoot = join(playbackHomesRoot(projectDir), "opencode");
  const own = join(caseRoot, "home");
  const xdg = join(caseRoot, "xdg");
  return {
    HOME: own,
    USERPROFILE: own,
    ...(platform === "win32" ? { HOMEDRIVE: own.slice(0, 2), HOMEPATH: own.slice(2) } : {}),
    XDG_CONFIG_HOME: openCodePlaybackConfigHome(projectDir),
    XDG_DATA_HOME: join(xdg, "data"),
    XDG_STATE_HOME: join(xdg, "state"),
    XDG_CACHE_HOME: join(xdg, "cache"),
  };
}

/**
 * One harness launch's isolation (scripts/isolated-launch.mjs), for the lanes
 * and the drift driver: the case's folders in `<project>.homes/<harness>`
 * (home, application data, temp, git's global config, the XDG base folders and
 * the harness's `own` state folders), `set` values, where each location name may
 * be (`roots`), and the inherited names it keeps (`keep`).
 */
export interface PlaybackLaunch {
  harness: string;
  project: string;
  /** `<project>.homes`, the launch's scratch folder (caseLaunch). */
  root: string;
  scratch: string;
  caseRoot: string;
  values: Record<string, string>;
  names: string[];
  roots: string[];
  keep: (string | RegExp)[];
  drop: (string | RegExp)[];
  platform: NodeJS.Platform;
}

/**
 * Makes a launch's folders: `<project>.homes` (refused if it is a link or a
 * junction leading elsewhere) and its case folder for `harness`, every
 * destination checked to resolve inside it before anything is created
 * (caseFolders). `own` names harness-state folders relative to the case
 * folder (CODEX_HOME: "codex-home"); `set` adds values, such as a prepared home
 * or OpenCode's config home in the project, whose folder then goes in `roots`.
 */
export function playbackLaunch(
  projectDir: string,
  harness: string,
  options: {
    own?: Record<string, string>;
    set?: Record<string, string>;
    roots?: string[];
    keep?: (string | RegExp)[];
    drop?: (string | RegExp)[];
    platform?: NodeJS.Platform;
  } = {},
): PlaybackLaunch {
  const { own = {}, set = {}, roots = [], keep = [], drop = [], platform = process.platform } = options;
  const root = playbackHomesRoot(projectDir);
  mkdirSync(root, { recursive: true });
  if (realpathSync.native(root) !== join(realpathSync.native(dirname(root)), basename(root))) {
    throw new Error(`${root} is a link or junction; a launch's homes must be a folder of its own`);
  }
  const values = harness === "copilot" ? { ...set, ...COPILOT_OFFLINE } : set;
  const launch = caseLaunch({
    scratch: root,
    caseRoot: join(root, harness),
    own,
    set: values,
    roots,
    keep,
    drop,
    platform,
  });
  return { harness, project: projectDir, root, ...launch } as PlaybackLaunch;
}

/**
 * Copilot's offline mode, which every Copilot launch here sets
 * (playbackLaunch: the lanes, the drift drives, the shell-dialect drive).
 * Copilot then attempts no GitHub authentication (GitHub's Copilot CLI docs,
 * "Offline mode"), so a login stored outside its temporary homes is never
 * used: on Windows, loopback runs on 2026-12-11 used the account's stored
 * login without it, and with it 29 lane runs on 1.0.126 logged offline mode
 * and no sign-in (docs/testing.md). BYOK traffic to the loopback still flows.
 * A launch drops every inherited COPILOT_*, so an outer value never reaches
 * it; assertPlaybackLaunch refuses a Copilot start without this.
 */
export const COPILOT_OFFLINE = { COPILOT_OFFLINE: "true" } as const;

/**
 * A package step's launch (npm or pnpm, run by a drive itself, not by a
 * harness): {@link playbackLaunch}'s folders in `<project>.homes/<tool>`, and
 * every inherited npm and pnpm setting dropped (PACKAGE_TOOL_SETTINGS in
 * scripts/isolated-launch.mjs), so the account's .npmrc, registry, token or
 * prefix reaches no step. `roots` names further folders the step may work in.
 */
export function packageToolLaunch(projectDir: string, tool: "npm" | "pnpm", roots: string[] = []): PlaybackLaunch {
  return playbackLaunch(projectDir, tool, { roots, drop: [...PACKAGE_TOOL_SETTINGS] });
}

/**
 * The settings a package step sets back after its launch dropped the
 * inherited ones: for npm, only `npm_config_cache`, the cache the outer
 * environment names (npmCache in scripts/isolated-launch.mjs), which the
 * offline lanes fill and install from; for pnpm, none (`pnpm pack` reads no
 * cache).
 */
export function packageToolSettings(
  tool: "npm" | "pnpm",
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  return tool === "npm" ? { npm_config_cache: npmCache(env, { home: REAL_PROFILE }) as string } : {};
}

/**
 * The account's profile folder as the OS names it, whatever HOME or USERPROFILE
 * say (os.userInfo reads the account, os.homedir the environment, which a lane
 * or a sentinel run may have stubbed): where a harness that resolves a folder
 * from the OS, or walks a project's ancestors, reaches the account.
 */
const REAL_PROFILE: string = accountProfile();

/**
 * What a launch cannot redirect with environment variables, for `harness` run
 * in `project`: scripts/isolated-launch.mjs profileReadLimit, which fires only
 * when a folder the harness would read exists in the account's profile or an
 * ancestor of the project's real location (docs/testing.md, "What a launch
 * cannot redirect").
 */
export function profileReadLimit(
  harness: string,
  project?: string,
  options: { platform?: NodeJS.Platform; profile?: string; top?: string } = {},
): string | undefined {
  return sharedProfileReadLimit(harness, project, options) as string | undefined;
}
/** OpenCode's launch: {@link playbackLaunch} with its config home in the project, as {@link openCodePlaybackHomes} names. */
export function openCodeLaunch(projectDir: string, { keep = [] }: { keep?: (string | RegExp)[] } = {}): PlaybackLaunch {
  return playbackLaunch(projectDir, "opencode", {
    set: { XDG_CONFIG_HOME: openCodePlaybackConfigHome(projectDir) },
    roots: [projectDir],
    keep,
  });
}

/**
 * The environment a launch's child gets, from this process's: credentials,
 * the inherited families and every harness's settings removed in every
 * spelling, then the launch's values and `extra` (isolatedEnvironment), with
 * what the child must then see (`expected`).
 */
export function launchEnvironment(
  launch: PlaybackLaunch,
  extra: Record<string, string | undefined> = {},
): { env: NodeJS.ProcessEnv; expected: Record<string, string> } {
  return caseEnvironment(launch, extra) as { env: NodeJS.ProcessEnv; expected: Record<string, string> };
}

/**
 * Throws unless a child of `launch` may start in `cwd` with `env`: its working
 * folder is the project or inside it (`workRoot`, the project by default), its
 * environment is exactly the launch's (assertLaunch), and a Copilot launch's
 * sets COPILOT_OFFLINE=true.
 */
export function assertPlaybackLaunch(
  launch: PlaybackLaunch,
  cwd: string,
  env: NodeJS.ProcessEnv,
  expected: Record<string, string>,
  workRoot: string = launch.project,
): void {
  assertCaseLaunch(launch, cwd, env, expected, workRoot);
  if (launch.harness === "copilot" && env["COPILOT_OFFLINE"] !== COPILOT_OFFLINE.COPILOT_OFFLINE) {
    throw new Error(
      "A Copilot launch must set COPILOT_OFFLINE=true, so a GitHub login stored outside its homes is never used",
    );
  }
}

/** runProcess for a child of `launch`: its environment built and checked first, in the project unless `cwd` names a folder in it. */
export async function runLaunched(
  launch: PlaybackLaunch,
  command: string,
  args: string[],
  options: {
    cwd?: string;
    input?: string;
    timeoutMs?: number;
    onSpawn?: Parameters<typeof runProcess>[2]["onSpawn"];
    extra?: Record<string, string | undefined>;
    workRoot?: string;
  } = {},
): Promise<Awaited<ReturnType<typeof runProcess>>> {
  const cwd = options.cwd ?? launch.project;
  const { env, expected } = launchEnvironment(launch, options.extra);
  assertPlaybackLaunch(launch, cwd, env, expected, options.workRoot);
  return runProcess(command, args, {
    cwd,
    env,
    ...(options.input === undefined ? {} : { input: options.input }),
    ...(options.onSpawn === undefined ? {} : { onSpawn: options.onSpawn }),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
  });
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

/**
 * `env` without the variables a host passes down to configure OpenCode: every
 * name that starts with OPENCODE, and on Windows every spelling of one, since a
 * child there reads `opencode_config` as OPENCODE_CONFIG. An OpenCode host
 * exports them to whatever runs inside it. OpenChamber sets OPENCODE_CONFIG to
 * its own managed configuration, which OpenCode v1 rejects, along with
 * OPENCODE=1, OPENCODE_SESSION_ID and paths to its own binaries
 * (OPENCODE_PTY_BIN and others). A drive removes them all, then sets the
 * OpenCode variables it means to (playbackQuiet, the serve drive's credential),
 * so the harness runs on the drive's settings alone. Anchored: HKN_OPENCODE_BINARY
 * and other names of the drive's own stay.
 */
export function withoutOpenCodeHostConfig(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  return withoutNames(env, [/^OPENCODE/], { platform });
}

/** A free TCP port the OS is not holding (bind-and-close race is acceptable here). */
/**
 * Removes each of `dirs`, retrying `attempts` times `delayMs` apart while a
 * harness that just exited still holds a file in one, and returns the folders
 * still there, each with the last error. A lane reports them rather than fail a
 * passing suite on cleanup, and rather than drop them silently.
 */
export async function removeScratchDirs(
  dirs: readonly string[],
  {
    attempts = 5,
    delayMs = 1_000,
    remove = (dir: string) => rm(dir, { recursive: true, force: true }),
  }: { attempts?: number; delayMs?: number; remove?: (dir: string) => Promise<void> } = {},
): Promise<{ dir: string; error: unknown }[]> {
  const left = await Promise.all(
    dirs.map(async (dir) => {
      let error: unknown;
      for (let attempt = 0; attempt < attempts; attempt += 1) {
        try {
          await remove(dir);
          return undefined;
        } catch (caught) {
          error = caught;
          if (attempt + 1 < attempts) await new Promise((r) => setTimeout(r, delayMs));
        }
      }
      return { dir, error };
    }),
  );
  return left.filter((entry) => entry !== undefined);
}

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
  const launch = packageToolLaunch(projectDir, "npm");
  for (const dependencyDir of dependencyDirs) {
    const result = await runLaunched(
      launch,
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
      // A launch of its own with npm's settings dropped, and npm's cache, which
      // the offline lanes fill, set back by name (packageToolSettings).
      { cwd: projectDir, timeoutMs: 60_000, extra: packageToolSettings("npm") },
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
  /**
   * The id the model gives the call (`tool_call_id`, `call_id` or a tool_use
   * id, as the wire names it); each wire's fixed playback id by default. A
   * drive that makes several calls in one session sets it so each tool output
   * and hook payload names its own call.
   */
  callId?: string;
  /**
   * Decide the step from the request it answers, for arguments only the
   * harness knows: Codex's `write_stdin` takes the `session_id` its
   * `exec_command` reported, which 0.175.0 draws at random. The returned action
   * replaces this one for that request.
   */
  resolve?: (request: Record<string, unknown>) => TurnAction;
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
        content_block: { type: "tool_use", id: action.callId ?? `toolu_playback_${turn}`, name: tool.name, input: {} },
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
      call_id: action.callId ?? "call_playback",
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
      call_id: action.callId ?? `call_playback_${turn}`,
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
      id: action.callId === undefined ? "fc_playback" : `fc_${action.callId}`,
      call_id: action.callId ?? "call_playback",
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
                  id: action.callId ?? "call_playback",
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
  const requestTimes: number[] = [];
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
      requestTimes.push(Date.now());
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
        const step = isAgentTurn ? (turns[Math.min(turn, turns.length) - 1] ?? auxiliaryAction) : auxiliaryAction;
        const scripted = step.resolve === undefined ? step : step.resolve(parsed);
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
    requestTimes,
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
        .then((text) => JSON.parse(text) as { nativeEvent?: string; transcript?: unknown })
        .catch(() => undefined);
      return {
        name,
        input: JSON.parse(await readFile(join(fixturesDir, name), "utf8")) as Record<string, unknown>,
        hint: enrichment?.nativeEvent,
        // Copilot's stops: the session event log the payload names, as the
        // capture's hook read it (fixtures/copilot/1.0/README.md).
        transcript: typeof enrichment?.transcript === "string" ? enrichment.transcript : undefined,
        canonical: declined.has(stem)
          ? undefined
          : (JSON.parse(await readFile(join(fixturesDir, `${stem}.canonical.json`), "utf8")) as TraceEvent),
      };
    }),
  );
}

interface TraceEvent {
  event: HookEventName;
  lastMessage?: string;
  continuationActive?: boolean;
  rawStopHookActive?: unknown;
  correlationAgentId?: string;
}

export async function readTrace(path: string): Promise<TraceEvent[]> {
  const contents = await readFile(path, "utf8");
  return contents
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as TraceEvent);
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
  // The hook runtime runs as a harness would start it, in a checked launch:
  // no host NODE_OPTIONS preload, credential or harness setting reaches it.
  const launch = playbackLaunch(build.artifactDir, "replay");
  const { env, expected } = launchEnvironment(launch, { HOOKNOSTIC_PLAYBACK_TRACE: build.tracePath });
  assertPlaybackLaunch(launch, build.artifactDir, env, expected);
  // A stop fixture of Copilot's carries, beside its payload, the session event
  // log the payload names: the shim reads that file to produce
  // turn.stop.lastMessage, and the captured path is the capture host's. The
  // replay writes the captured text to a file of its own and pipes the payload
  // with that one value, the path, repointed at it; every other fixture, and
  // every other value, is piped as captured. A stop fixture without one names a
  // file that does not exist here, and replays as a stop with no last message
  // once the shim has waited out its bound.
  const transcripts = join(build.artifactDir, "replayed-transcripts");
  for (const fixture of pairs) {
    let input = fixture.input;
    if (fixture.transcript !== undefined) {
      const key = ["transcriptPath", "transcript_path"].find((name) => typeof input[name] === "string");
      expect(key, `${fixture.name}: a transcript beside a payload that names no file`).toBeDefined();
      await mkdir(transcripts, { recursive: true });
      const path = join(transcripts, `${fixture.name.slice(0, -".input.json".length)}.events.jsonl`);
      await writeFile(path, fixture.transcript, "utf8");
      input = { ...input, [key!]: path };
    }
    const result = await runNode([build.runtimePath, ...(fixture.hint === undefined ? [] : [fixture.hint])], {
      cwd: build.artifactDir,
      input: JSON.stringify(input),
      env,
    });
    expect(result.code, `${fixture.name}: ${result.stderr}`).toBe(0);
  }
  const traced = await readTrace(build.tracePath);
  expect(traced.map((entry) => entry.event)).toEqual(canonicalEvents(pairs));
  // And the last message each traced event carried is its canonical's: the
  // payload's own on Claude Code and Codex, and on Copilot's stops the one the
  // built shim read from the transcript, or none where the canonical has none.
  const replayed = pairs.filter((fixture) => fixture.canonical !== undefined);
  expect(
    traced.map((entry, index) => `${replayed[index]?.name}: ${entry.lastMessage ?? "<none>"}`),
    "lastMessage of each replayed fixture",
  ).toEqual(replayed.map((fixture) => `${fixture.name}: ${fixture.canonical!.lastMessage ?? "<none>"}`));
  expect(
    traced.map((entry) => entry.continuationActive),
    "continuation flag of each replayed fixture",
  ).toEqual(replayed.map((fixture) => fixture.canonical!.continuationActive));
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
