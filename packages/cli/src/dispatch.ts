import { isUtf8 } from "node:buffer";
import { dirname, resolve } from "node:path";

import type {
  AdapterRegistry,
  CapabilityResolutionResult,
  EvaluateOptions,
  FieldMatrix,
  HarnessAdapter,
  NativeHookResult,
  RuntimeAdapter,
  SchemaIssue,
  StagedUserModule,
  TargetSpec,
} from "@hooknostic/core";
import {
  analyzeCapabilities,
  buildPluginIR,
  effectiveCompatibility,
  effectiveRuntime,
  EvaluationStalledError,
  formatDiagnostics,
  formatSchemaIssue,
  hookPluginRoot,
  levelsFromMatrix,
  loadConfig,
  movedSchemasOf,
  registeredAdapter,
  resolveTargetAdapter,
  stageUserModule,
  stalledLoadMessage,
  statedMcpEvents,
  targetSpecFromConfig,
} from "@hooknostic/core";
import {
  checkStandardInputKeys,
  decodeStandardEvent,
  dispatch,
  dispatchStandardEvent,
  encodeStandardReply,
  errorMessage,
  isInstance,
  standardDeclarations,
  standardEvents,
  standardNumberReader,
  standardNumberTokens,
} from "@hooknostic/runtime";
import type {
  Effect,
  EventFieldId,
  HookEvent,
  HookEventName,
  HookResult,
  PluginSpec,
  ShellDialect,
} from "@hooknostic/sdk";
import { fieldsForEvent, isModelField, isToolScopedEvent, readEventField, SHELL_DIALECTS } from "@hooknostic/sdk";
import { baseHookEventSchema, reportedObjectSchema } from "@hooknostic/sdk/schemas";

import type { CommandIO } from "./check.js";

/** `harness.nativeEvent` of a dispatched event that names none: no harness sent it. */
export const DISPATCH_NATIVE_EVENT = "hooknostic.dispatch";

export interface DispatchResult extends HookResult {
  /** The configured target the event was dispatched as. */
  target: string;
  /** What the target's shim would send its harness, from the adapter's own encoder. */
  native: NativeHookResult;
}

export type DispatchOutcome = { ok: true; results: DispatchResult[] } | { ok: false; errors: string[] };

export interface DispatchEventsOptions {
  /** Path to hooknostic.config.ts; defaults to ./hooknostic.config.ts. */
  config?: string;
  /** The one configured target to dispatch as. */
  target: string;
  /** Portable events, completed as docs/testing-your-hooks.md describes.
   * Agent Plugins fixtures must be JSON data. For source tokens use runDispatch(). */
  events: readonly unknown[];
  registry: AdapterRegistry;
  /** Module resolution overrides for fixture/self-hosted evaluation. */
  evaluate?: EvaluateOptions;
}

export interface DispatchCommandOptions extends Omit<DispatchEventsOptions, "events"> {
  /** JSON Lines, one portable event per line. */
  input: string;
  io: CommandIO;
}

/**
 * Told as each event runs, for the `hooknostic dispatch` command's guard
 * (#189). Internal: the package's entry re-exports neither this nor the
 * `...With` functions that take it, so the public options stay as they were.
 */
export interface DispatchEventHooks {
  /**
   * Event `index` (0-based) starts, with the target's adapter: its id, which
   * a target may name differently, and how its shim runs. A
   * command target then loads a fresh module instance for it, so what that
   * load does falls inside the event. The first event instead reuses the
   * instance loaded before any event to analyse the hooks, so what that load
   * does synchronously happens before this is called for index 0.
   */
  onEventStart?(index: number, adapter: { id: string; execution: "command" | "module" | undefined }): void;
  /** Awaited once event `index` has its result, before the next event starts. */
  onEventEnd?(index: number): Promise<void>;
  /**
   * The hooks are staged in `directory`, which dispatch removes when it
   * returns: a process that ends before then can remove it itself.
   */
  onStaged?(directory: string): void;
  /**
   * Settle as `load`, one load of the hook source, does, or reject with an
   * `EvaluationStalledError` should the event loop empty while it is
   * pending (#201).
   */
  watchStall?<T>(load: Promise<T>): Promise<T>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function describeIssues(issues: readonly SchemaIssue[]): string {
  return issues.map(formatSchemaIssue).join("; ");
}

type FieldCheck = (value: unknown) => string | undefined;

/** The inspect command that shows one field's rating for the target's range, quoted for a shell. */
function inspectHint(adapterId: string, version: string, field: string): string {
  return `\`hooknostic inspect ${adapterId} --version ${JSON.stringify(version)} --field ${field}\``;
}

const optionalString: FieldCheck = (value) =>
  value === undefined || typeof value === "string" ? undefined : "must be a string when present";
const requiredString: FieldCheck = (value) => (typeof value === "string" ? undefined : "must be a string");
const anyValue: FieldCheck = () => undefined;

function objectOfOptionalStrings(keys: readonly string[]): FieldCheck {
  return (value) =>
    isRecord(value) && Object.entries(value).every(([key, field]) => keys.includes(key) && typeof field === "string")
      ? undefined
      : `must be an object with optional string ${keys.join(" and ")}`;
}

const ENVELOPE_FIELDS = ["schemaVersion", "event", "harness", "session", "correlation", "model", "raw"];

/**
 * Each event's own fields beyond the envelope and `tool`, mirroring its
 * interface in the SDK's events.ts. A decoder always supplies the required
 * ones, so a test must too, and a new event does not compile until it is listed.
 */
const EVENT_FIELDS: Record<HookEventName, Readonly<Record<string, FieldCheck>>> = {
  "session.start": { how: optionalString },
  "session.end": { reason: optionalString },
  "prompt.before": { prompt: requiredString },
  "model.request.before": {},
  "tool.before": {},
  "tool.after": { output: anyValue },
  "tool.error": { error: objectOfOptionalStrings(["message"]) },
  "permission.request": {},
  "context.compact.before": { trigger: optionalString },
  "context.compact.after": {},
  "agent.start": { agent: objectOfOptionalStrings(["id", "type"]) },
  "agent.stop": { agent: objectOfOptionalStrings(["id", "type"]), lastMessage: optionalString },
  "turn.stop": {
    lastMessage: optionalString,
    continuationActive: (value) =>
      value === undefined || typeof value === "boolean" ? undefined : "must be a boolean when present",
  },
};

/**
 * What the target's classifier derives. A test supplies `nativeName` and `input`,
 * and may state one part of `shell`: see {@link statesOnlyDialect}.
 */
const DERIVED_TOOL_FIELDS = ["kind", "mcp", "shell", "cwd"];

/** Whether a test's tool.mcp is a stated identity: server and tool, both strings, nothing else (ADR-0032). */
function statesMcpIdentity(value: unknown): value is { server: string; tool: string } {
  return (
    isRecord(value) &&
    Object.keys(value).length === 2 &&
    typeof value["server"] === "string" &&
    typeof value["tool"] === "string"
  );
}

/**
 * The one part of `tool.shell` a test may supply is its `dialect`, for a
 * target whose harness states the shell at run time rather than in the tool
 * call (ADR-0029). A `shell` holding nothing else is that statement, not a
 * derived view.
 */
function statesOnlyDialect(shell: unknown): shell is { dialect?: unknown } {
  return isRecord(shell) && Object.keys(shell).length === 1 && "dialect" in shell;
}

/**
 * Complete a portable event the way a decoder completes a native one, so a
 * test cannot hand a hook an event its harness never would (ADR-0023). The
 * envelope gets its defaults, the event's own fields must be as its type
 * declares them, and the tool is the target's classification of its name and
 * input.
 */
function completeEvent(
  value: unknown,
  adapter: HarnessAdapter,
  fieldMatrix: FieldMatrix,
  version: string,
): { event: HookEvent; shellDialect?: ShellDialect } | { problem: string } {
  if (!isRecord(value)) return { problem: "an event must be a JSON object" };
  for (const key of ["harness", "session", "correlation", "tool"]) {
    if (value[key] !== undefined && !isRecord(value[key])) return { problem: `${key} must be an object` };
  }
  // A decoder sets a model only with its id (ADR-0049).
  if (value["model"] !== undefined && (!isRecord(value["model"]) || typeof value["model"]["id"] !== "string")) {
    return { problem: "model must be an object with a string id, and an optional string provider" };
  }
  const harness = (value["harness"] ?? {}) as Record<string, unknown>;
  if (harness["id"] !== undefined && harness["id"] !== adapter.id) {
    return {
      problem: `harness.id ${JSON.stringify(harness["id"])} is not this target's adapter, ${JSON.stringify(adapter.id)}`,
    };
  }
  // Where the harness states the call's directory in the field session.cwd
  // also comes from (Codex, ADR-0045), a test's two values must be one, and an
  // omitted session.cwd is the stated directory, as the decoder would make it.
  const session = value["session"] as Record<string, unknown> | undefined;
  const statedTool = value["tool"] as Record<string, unknown> | undefined;
  const linkedCwd =
    adapter.toolCwd?.source === "envelope" && adapter.toolCwd.sameAsSessionCwd === true && statedTool !== undefined
      ? statedTool["cwd"]
      : undefined;
  if (typeof linkedCwd === "string" && session?.["cwd"] !== undefined && session["cwd"] !== linkedCwd) {
    return {
      problem: `tool.cwd and session.cwd differ, but the ${adapter.id} harness reports both from one field; state one value, or omit session.cwd`,
    };
  }
  const event: Record<string, unknown> = {
    schemaVersion: 1,
    correlation: {},
    raw: null,
    ...value,
    harness: { nativeEvent: DISPATCH_NATIVE_EVENT, ...harness, id: adapter.id },
    session: { cwd: typeof linkedCwd === "string" && linkedCwd !== "" ? linkedCwd : process.cwd(), ...session },
  };
  const envelope = baseHookEventSchema.safeParse(event);
  if (!envelope.success) return { problem: describeIssues(envelope.error.issues) };

  const name = envelope.data.event;
  const fields = EVENT_FIELDS[name];
  const tool = value["tool"] as Record<string, unknown> | undefined;
  if (tool === undefined && isToolScopedEvent(name)) return { problem: `${name} needs a tool` };
  if (tool !== undefined && !isToolScopedEvent(name)) {
    return { problem: `${name} is not tool-scoped, so it takes no tool` };
  }
  const unknown = Object.keys(value).find(
    (key) => !ENVELOPE_FIELDS.includes(key) && key !== "tool" && !Object.hasOwn(fields, key),
  );
  if (unknown !== undefined) return { problem: `${name} has no field ${JSON.stringify(unknown)}` };
  for (const [field, check] of Object.entries(fields)) {
    const problem = check(value[field]);
    if (problem !== undefined) return { problem: `${field} ${problem}` };
  }
  // An optional field the target's decoder never sets is one no hook there can
  // receive (ADR-0027), so a test may not hand it one either.
  const registered = fieldsForEvent(name);
  for (const key of Object.keys(envelope.data.correlation)) {
    if (!registered.includes(`correlation.${key}`)) return { problem: `${name} has no field "correlation.${key}"` };
  }
  for (const path of registered) {
    if (readEventField(event, path) === undefined) continue;
    const id = `${name}.${path}` as EventFieldId;
    // Absent and explicitly unsupported mean the same (ADR-0027), as they do
    // in the build's own analysis.
    const rating = fieldMatrix[id];
    if (rating === undefined || rating.level === "unsupported") {
      return {
        problem: `${id} is never produced by the ${adapter.id} decoder for this target's version range; omit it (see ${inspectHint(adapter.id, version, id)})`,
      };
    }
    // A model field is filled only from the native sources the target declares
    // for it (ADR-0049, decision 7). An event naming no native event claims
    // none, and is held to the rating alone.
    const nativeEvent = envelope.data.harness.nativeEvent;
    if (isModelField(path) && nativeEvent !== DISPATCH_NATIVE_EVENT) {
      const sources = rating.sources ?? [];
      if (!sources.includes(nativeEvent)) {
        return {
          problem: `${id} is not filled from native event ${JSON.stringify(nativeEvent)} by the ${adapter.id} decoder for this target's version range; its sources there are ${sources.map((source) => JSON.stringify(source)).join(", ") || "none"}. Name one of them, name no native event, or omit model (see ${inspectHint(adapter.id, version, id)})`,
        };
      }
    }
  }
  if (tool === undefined) return { event: event as unknown as HookEvent };

  // A harness that states an MCP tool's server and tool outside its name does
  // so on the events its adapter declares (ADR-0032); there a test may state it.
  // Only within the versions whose evidence establishes the statement.
  const identity = adapter.mcpIdentity;
  const mcpEvents = statedMcpEvents(identity, version);
  const mcpStatable = mcpEvents.includes(name as (typeof mcpEvents)[number]);
  const statedMcp = mcpStatable && statesMcpIdentity(tool["mcp"]) ? tool["mcp"] : undefined;
  // A directory the harness states beside the call (ADR-0045) may be stated by
  // a test, on a target whose adapter takes it from there; the field check above
  // has already refused it where the target's range never produces it. One the
  // adapter takes from the input is derived, like the shell view.
  const cwdStatable = adapter.toolCwd?.source === "envelope";
  const statedCwd = cwdStatable && "cwd" in tool ? tool["cwd"] : undefined;
  // A decoder never sets an empty one.
  if (statedCwd !== undefined && (typeof statedCwd !== "string" || statedCwd === "")) {
    return { problem: "tool.cwd must be a non-empty string" };
  }
  const derived = DERIVED_TOOL_FIELDS.filter(
    (key) =>
      key in tool &&
      !(key === "shell" && statesOnlyDialect(tool[key])) &&
      !(key === "mcp" && statedMcp !== undefined) &&
      !(key === "cwd" && cwdStatable),
  );
  if (derived.length > 0) {
    const [verb, pronoun] = derived.length === 1 ? ["is", "it"] : ["are", "them"];
    // Someone who tried to state a dialect or an identity should learn whether
    // it can be stated, when that is what was refused.
    const refusedMcp = derived.includes("mcp");
    const hint =
      derived.includes("shell") && isRecord(tool["shell"]) && "dialect" in tool["shell"]
        ? " (tool.shell may hold dialect and nothing else)"
        : refusedMcp && mcpStatable
          ? " (tool.mcp may hold server and tool, both strings, and nothing else)"
          : refusedMcp && mcpEvents.length > 0
            ? ` (this target's harness states tool.mcp only on ${mcpEvents.join(", ")})`
            : refusedMcp && identity?.source === "statement" && identity.range !== undefined
              ? ` (this target's harness states tool.mcp only for ${identity.range}, which ${JSON.stringify(version)} is not within)`
              : "";
    return {
      problem: `${derived.map((key) => `tool.${key}`).join(" and ")} ${verb} derived from tool.nativeName and tool.input by the target's classifier; omit ${pronoun}${hint}`,
    };
  }
  const extra = Object.keys(tool).find(
    (key) =>
      key !== "nativeName" &&
      key !== "input" &&
      key !== "shell" &&
      !(key === "mcp" && statedMcp !== undefined) &&
      !(key === "cwd" && statedCwd !== undefined),
  );
  if (extra !== undefined) return { problem: `tool has no field ${JSON.stringify(extra)}` };
  const stated = statesOnlyDialect(tool["shell"]) ? tool["shell"].dialect : undefined;
  if (stated !== undefined && !(SHELL_DIALECTS as readonly unknown[]).includes(stated)) {
    return { problem: `tool.shell.dialect must be one of ${SHELL_DIALECTS.join(", ")}` };
  }
  const dialect = stated as ShellDialect | undefined;
  const nativeName = tool["nativeName"];
  if (typeof nativeName !== "string" || nativeName === "")
    return { problem: "tool.nativeName must be a non-empty string" };
  if (adapter.classifyTool === undefined) {
    return { problem: `the ${adapter.id} adapter cannot classify tools, so it cannot dispatch ${name}` };
  }
  const reported = {
    ...(dialect === undefined ? {} : { shellDialect: dialect }),
    ...(statedMcp === undefined ? {} : { mcp: { server: statedMcp.server, tool: statedMcp.tool } }),
    ...(statedCwd === undefined ? {} : { cwd: statedCwd as string }),
    // The decoder's own: the directory the harness reported for the event.
    eventDirectory: envelope.data.session.cwd,
  };
  // For the target's range, as its generated shim decodes (ADR-0032).
  const classified = adapter.classifyTool(
    nativeName,
    tool["input"],
    Object.keys(reported).length ? reported : undefined,
    version,
  );
  // As for a dialect, the classifier decides whether a stated identity applies.
  if (
    statedMcp !== undefined &&
    (classified.mcp?.server !== statedMcp.server || classified.mcp?.tool !== statedMcp.tool)
  ) {
    return {
      problem: `tool.mcp is not what the ${adapter.id} target would give ${nativeName}: ${classified.kind === "mcp" ? "it does not apply a stated identity" : "it is not an MCP tool there"}; omit it`,
    };
  }
  // A shell call whose input has no view can still follow a statement: on a
  // target that hears one, the dialect waits for a rewrite to make a view. That
  // holds only for a tool the target's codec has a shape for. A shell-kind tool
  // without one never gets a view, so a dialect stated for it has nowhere to go.
  const viewable = Object.values(adapter.shellShapes ?? {}).some(
    (shape) => adapter.shellCodec?.classify(nativeName, { [shape.commandKey]: "" }) !== undefined,
  );
  const awaitsView =
    classified.shell === undefined &&
    classified.kind === "shell" &&
    viewable &&
    adapter.shellDialect?.source === "statement";
  // The classifier decides whether a stated dialect applies, so one the target
  // would not report for this call is refused rather than silently dropped.
  if (dialect !== undefined && !awaitsView && classified.shell?.dialect !== dialect) {
    const actual =
      classified.shell === undefined
        ? "it has no shell view"
        : classified.shell.dialect === undefined
          ? "this target cannot establish one"
          : `this target reports ${classified.shell.dialect} for the tool`;
    return {
      problem: `tool.shell.dialect ${JSON.stringify(dialect)} is not what the ${adapter.id} target would give ${nativeName}: ${actual}; omit it`,
    };
  }
  // Likewise for a stated directory: the classifier decides whether the target
  // would give this tool one (ADR-0045).
  if (statedCwd !== undefined && classified.cwd !== statedCwd) {
    return {
      problem: `tool.cwd is not what the ${adapter.id} target would give ${nativeName}: it takes none for that tool; omit it`,
    };
  }
  // A directory the classifier derives from the input reaches a hook only on an
  // event whose field the target produces (ADR-0027): OpenCode 2.x derives one
  // for a shell call, and leaves it off tool.error.
  const cwdRating = fieldMatrix[`${name}.tool.cwd` as EventFieldId];
  if (classified.cwd !== undefined && (cwdRating === undefined || cwdRating.level === "unsupported")) {
    delete classified.cwd;
  }
  event["tool"] = classified;
  return { event: event as unknown as HookEvent, ...(dialect === undefined ? {} : { shellDialect: dialect }) };
}

// Decoded values already agree. Only numeric tokens are strings in this
// view. Follow the canonical keys: raw may also have additive fields and
// the fixture may have omitted the canonical profile altogether.
function checkNumberText(left: unknown, right: unknown, field: string, wire: string) {
  const pending: [unknown, unknown, string][] = [[left, right, ""]];
  while (pending.length) {
    const [value, raw, path] = pending.pop()!;
    if (typeof value === "string" && value !== raw) {
      throw new Error(
        `Number text at ${JSON.stringify(field + path)} must exactly match ${JSON.stringify(wire + path)}. ` +
          "Use the same spelling or omit raw.",
      );
    }
    if (!value || typeof value !== "object" || !raw || typeof raw !== "object") continue;
    for (const [key, child] of Object.entries(value)) {
      const token = key.replaceAll("~", "~0").replaceAll("/", "~1");
      pending.push([child, (raw as Record<string, unknown>)[key], `${path}/${token}`]);
    }
  }
}

function standardFixtureNumbers(line: string, value: unknown) {
  const source = () => {
    const { raw, tool, output } = standardNumberTokens(line);
    if (!isRecord(tool)) return raw ?? {};
    if (!isRecord(raw)) return { tool_input: tool.input, tool_profile: tool.profile, tool_result: output };
    checkNumberText(tool.input, raw.tool_input, "/tool/input", "/raw/tool_input");
    checkNumberText(output, raw.tool_result, "/output", "/raw/tool_result");
    checkNumberText(tool.profile, raw.tool_profile, "/tool/profile", "/raw/tool_profile");
    return raw;
  };
  // Check a mirrored fixture before any handler runs, even if the hook
  // never asks for a number. Keep single-source fixtures lazy (ADR-0064).
  if (isRecord(value) && isRecord(value.tool) && isRecord(value.raw)) {
    const checked = source();
    return standardNumberReader(() => checked);
  }
  return standardNumberReader(source);
}

// Both sides are decoded JSON trees, potentially deeper than the call stack.
// Compare by value, independent of object key order, including -0.
function sameStandardData(a: unknown, b: unknown): boolean {
  const pending: [unknown, unknown][] = [[a, b]];
  while (pending.length) {
    const [left, right] = pending.pop()!;
    if (Object.is(left, right)) continue;
    if (!left || !right || typeof left !== "object" || typeof right !== "object") return false;
    if (Array.isArray(left) !== Array.isArray(right)) return false;
    const keys = Object.keys(left);
    if (keys.length !== Object.keys(right).length) return false;
    for (const key of keys) {
      if (!Object.hasOwn(right, key)) return false;
      pending.push([(left as Record<string, unknown>)[key], (right as Record<string, unknown>)[key]]);
    }
  }
  return true;
}

// Read the index by descriptor too: a hole is a missing event, and an
// accessor is not fixture data. Never run a getter to find out its value.
function standardFixture(events: readonly unknown[], index: number) {
  const entry = Object.getOwnPropertyDescriptor(events, index);
  if (!entry || !("value" in entry)) throw new Error("Expected a JSON object at $.");
  const fixture = reportedObjectSchema.safeParse(entry.value);
  if (!fixture.success) throw new Error(fixture.error.issues[0]!.message);
  return fixture.data;
}

/** Simulate only data the generated command can receive. Require real
 * session data in the fixture rather than manufacturing a wire identity. */
function completeStandardEvent(value: unknown) {
  if (!isRecord(value) || typeof value.event !== "string" || !Object.hasOwn(standardEvents, value.event))
    throw new Error(`Expected an encodable Agent Plugins event: ${Object.keys(standardEvents).join(", ")}.`);
  const wire = standardEvents[value.event as keyof typeof standardEvents];
  const isTool = value.event === "tool.before" || value.event === "tool.after";
  const fields = ["schemaVersion", "event", "session", "harness", "correlation", "raw"];
  if (value.event === "prompt.before") fields.push("prompt");
  if (value.event === "turn.stop") fields.push("continuationActive");
  if (isTool) fields.push("tool");
  if (value.event === "tool.after") fields.push("output");
  const extra = Object.keys(value).find((key) => !fields.includes(key));
  if (extra !== undefined) throw new Error(`Agent Plugins cannot supply ${JSON.stringify(extra)} on ${value.event}.`);
  if (!isRecord(value.session) || Object.keys(value.session).some((key) => key !== "id" && key !== "cwd"))
    throw new Error("Expected session.id and session.cwd.");
  if (value.schemaVersion !== undefined && value.schemaVersion !== 1) throw new Error("Expected schemaVersion 1.");
  if (
    !isTool &&
    value.correlation !== undefined &&
    (!isRecord(value.correlation) || Object.keys(value.correlation).length)
  )
    throw new Error("Agent Plugins supplies no correlation fields on this event.");
  if (
    value.harness !== undefined &&
    (!isRecord(value.harness) ||
      Object.entries(value.harness).some(
        ([key, field]) => !(key === "id" && field === "agent-plugins") && !(key === "nativeEvent" && field === wire),
      ))
  )
    throw new Error("Harness fields must agree with the Agent Plugins protocol.");
  const raw: Record<string, unknown> = {
    hook_event_name: wire,
    session_id: value.session.id,
    cwd: value.session.cwd,
    ...(value.event === "prompt.before" ? { prompt: value.prompt } : {}),
    ...(value.event === "turn.stop" ? { continuation_active: value.continuationActive } : {}),
  };
  let profile: unknown;
  if (isTool) {
    if (!isRecord(value.correlation) || Object.keys(value.correlation).some((key) => key !== "toolCallId"))
      throw new Error("Expected only correlation.toolCallId on a tool call.");
    if (!isRecord(value.tool)) throw new Error("Expected tool.nativeName and tool.input.");
    const extraTool = Object.keys(value.tool).find((key) => !["nativeName", "input", "profile"].includes(key));
    if (extraTool !== undefined)
      throw new Error(`Omit tool.${extraTool}; supply nativeName, input and optional profile.`);
    raw.tool_use_id = value.correlation.toolCallId;
    raw.tool_name = value.tool.nativeName;
    raw.tool_input = value.tool.input;
    if (value.event === "tool.after") raw.tool_result = value.output;
    profile = value.tool.profile;
  }
  if (value.raw != null) {
    const provided = value.raw;
    if (!isRecord(provided) || Object.entries(raw).some(([key, field]) => !sameStandardData(provided[key], field)))
      throw new Error("raw must agree with the Agent Plugins event.");
  } else if (profile !== undefined) raw.tool_profile = profile;
  const decoded = decodeStandardEvent(wire, value.raw ?? raw);
  if (profile !== undefined && (!("tool" in decoded) || !sameStandardData(profile, decoded.tool.profile)))
    throw new Error("tool.profile must be a recognized profile for this event and agree with raw.");
  return decoded;
}

/**
 * Dispatch portable events through a configured target's hooks in this
 * process, and report each result with the native reply the target's shim
 * would send (ADR-0023).
 */
export async function dispatchEvents(options: DispatchEventsOptions): Promise<DispatchOutcome> {
  return dispatchEventsWith(options, {});
}

/** {@link dispatchEvents}, telling `hooks` as each event runs. Internal. */
export async function dispatchEventsWith(
  options: DispatchEventsOptions,
  hooks: DispatchEventHooks,
  lines?: readonly (string | null)[],
): Promise<DispatchOutcome> {
  const configPath = resolve(options.config ?? "hooknostic.config.ts");
  const loaded = await loadConfig(configPath, options.evaluate);
  if (!loaded.config) return { ok: false, errors: [formatDiagnostics(loaded.diagnostics)] };
  const config = loaded.config;
  // Own keys only: `--target toString` is not configured, not inherited (#195).
  const targetConfig = Object.hasOwn(config.targets, options.target) ? config.targets[options.target] : undefined;
  if (targetConfig === undefined) {
    const configured = Object.keys(config.targets).join(", ") || "none";
    return {
      ok: false,
      errors: [`target ${JSON.stringify(options.target)} is not configured; configured targets: ${configured}.`],
    };
  }
  let nativeTarget: { adapter: HarnessAdapter; spec: TargetSpec; resolved: CapabilityResolutionResult } | undefined;
  if (!targetConfig.format) {
    const adapterId = targetConfig.adapter ?? options.target;
    const registered = registeredAdapter(options.registry, adapterId);
    if (registered === undefined)
      return { ok: false, errors: [`no adapter is registered as ${JSON.stringify(adapterId)}.`] };
    const spec = targetSpecFromConfig(options.target, targetConfig);
    const selected = resolveTargetAdapter(registered, spec);
    if (!selected.adapter) return { ok: false, errors: selected.diagnostics.map((d) => `${d.code}: ${d.message}`) };
    nativeTarget = { adapter: selected.adapter, spec, resolved: selected.adapter.capabilities(spec) };
  }
  if (config.entry === undefined) {
    if (targetConfig.format)
      return {
        ok: false,
        errors: ["dispatch requires a TypeScript entry; it does not run authored hooks.json commands."],
      };
    return { ok: false, errors: ["the configuration declares no entry, so there are no hooks to dispatch."] };
  }

  const events: { event: HookEvent; shellDialect?: ShellDialect }[] = [];
  const standard: {
    event: ReturnType<typeof decodeStandardEvent>;
    rawNumberText?: ReturnType<typeof standardNumberReader>;
  }[] = [];
  const problems: string[] = [];
  if (!nativeTarget) {
    for (let index = 0; index < options.events.length; index++) {
      try {
        // JSON.parse accepts repeated keys. Check the original line before
        // decoding; object fixtures instead need a detached JSON snapshot.
        const line = lines?.[index];
        if (line === null) throw new Error("Expected UTF-8 JSON Lines. Check the input encoding.");
        if (line !== undefined) checkStandardInputKeys(line);
        const value = line === undefined ? standardFixture(options.events, index) : options.events[index];
        const event = completeStandardEvent(value);
        standard.push({ event, ...(line === undefined ? {} : { rawNumberText: standardFixtureNumbers(line, value) }) });
      } catch (error) {
        problems.push(`event ${index + 1}: ${errorMessage(error)}`);
      }
    }
  } else {
    const { adapter, spec, resolved } = nativeTarget;
    options.events.forEach((value, index) => {
      const completed = completeEvent(value, adapter, resolved.fields ?? {}, spec.version);
      if ("event" in completed) events.push(completed);
      else problems.push(`event ${index + 1}: ${completed.problem}`);
    });
  }
  if (problems.length > 0) return { ok: false, errors: problems };

  const configDir = dirname(configPath);
  let staged: StagedUserModule;
  try {
    staged = await stageUserModule(resolve(configDir, config.entry), options.evaluate);
  } catch (error) {
    const failure = `failed to bundle entry ${config.entry}: ${errorMessage(error)}`;
    // Laid out as the diagnostics printer lays out a remediation, as in the config's HN501 above (#247).
    const moved = movedSchemasOf(error);
    return { ok: false, errors: [moved === undefined ? failure : `${failure}\n\n  Remediation: ${moved.remediation}`] };
  }
  hooks.onStaged?.(staged.directory);
  try {
    let instances = 0;
    const load = async (): Promise<unknown> => {
      let imported = false;
      const loading = (async () => {
        const mod = (await import(`${staged.href}?instance=${instances++}`)) as { default?: unknown };
        imported = true;
        // Returned from an async function, so a thenable default export is adopted.
        return mod.default;
      })();
      try {
        return await (hooks.watchStall === undefined ? loading : hooks.watchStall(loading));
      } catch (error) {
        if (isInstance(error, EvaluationStalledError)) throw new Error(stalledLoadMessage(imported));
        throw error;
      }
    };
    const first = await load();
    const ir = buildPluginIR(first);
    if (!ir.ir) return { ok: false, errors: [formatDiagnostics(ir.diagnostics)] };
    // What `build` would refuse for this target, dispatch refuses too: a test
    // must not pass against hooks that cannot ship there.
    const analysis = analyzeCapabilities(ir.ir, config, options.registry, [options.target]);
    // The whole analysis, not only this target's: a global problem such as an
    // invalid compatibility.accept fails the build, so it fails dispatch too.
    if (!analysis.ok || analysis.targets[options.target]?.ok !== true) {
      return { ok: false, errors: [formatDiagnostics(analysis.diagnostics.filter((d) => d.severity === "error"))] };
    }

    const results: DispatchResult[] = [];
    if (!nativeTarget) {
      const settings = {
        targetId: options.target,
        declarations: standardDeclarations(ir.ir.hooks, options.target),
        pluginRoot: resolve(configDir, targetConfig.output),
        policy: effectiveRuntime(config),
      };
      for (const [index, { event, rawNumberText }] of standard.entries()) {
        hooks.onEventStart?.(index, { id: "agent-plugins", execution: "command" });
        const plugin = (index === 0 ? first : await load()) as PluginSpec;
        const result = await dispatchStandardEvent(plugin.hooks, event, {
          ...settings,
          ...(rawNumberText ? { rawNumberText } : {}),
        });
        const body = encodeStandardReply(result);
        results.push({ ...result, target: options.target, native: { exitCode: 0, ...(body ? { body } : {}) } });
        await hooks.onEventEnd?.(index);
      }
      return { ok: true, results };
    }
    const { adapter, spec, resolved } = nativeTarget;
    const pluginRoot = hookPluginRoot(config, configDir, options.target, adapter);
    const common = {
      targetId: options.target,
      capabilities: levelsFromMatrix(resolved.matrix ?? {}),
      minimumCapabilityLevel: effectiveCompatibility(config, options.target).minimum,
      policy: effectiveRuntime(config),
      ...(adapter.shellCodec === undefined ? {} : { shellCodec: adapter.shellCodec }),
      ...(adapter.fileCodec === undefined ? {} : { fileCodec: adapter.fileCodec }),
      ...(pluginRoot === undefined ? {} : { plugin: { root: pluginRoot } }),
    };
    for (const [index, { event, shellDialect }] of events.entries()) {
      hooks.onEventStart?.(index, { id: adapter.id, execution: adapter.shimExecution });
      // A command harness starts a fresh process for every dispatch, so no
      // module state may carry between events there; an in-process one keeps a
      // single instance for its lifetime.
      const plugin = (index === 0 || adapter.shimExecution === "module" ? first : await load()) as PluginSpec;
      // One decision, before any hook can replace the input or output: what the
      // target's effect checks and its reply read in raw's place. The hooks
      // themselves still see raw as the event has it.
      const { native: nativeEvent, standIn } = nativeForPortableEvent(adapter.runtime, event);
      const validateEffect = adapter.runtime.validateEffect;
      // What the shim re-derives tool.cwd with after a rewrite (ADR-0045), on
      // an event whose field the target's range rates, as the shim settles it
      // from the same rating; elsewhere a rewrite must not create one.
      const cwdRating = (resolved.fields ?? {})[`${event.event}.tool.cwd` as EventFieldId];
      const deriveCwd =
        adapter.toolCwd?.fromInput !== undefined && cwdRating !== undefined && cwdRating.level !== "unsupported"
          ? adapter.toolCwd.fromInput
          : undefined;
      const result = await dispatch(plugin.hooks, event, {
        ...common,
        ...(deriveCwd === undefined ? {} : { toolCwd: deriveCwd }),
        harness: event.harness,
        // What a shim that heard the harness state its shell hands dispatch (ADR-0029).
        ...(shellDialect === undefined ? {} : { shellDialect }),
        ...(validateEffect === undefined
          ? {}
          : {
              validateEffect: standIn
                ? (effect: Effect, current: HookEvent) =>
                    validateEffect.call(adapter.runtime, effect, { ...current, raw: nativeEvent })
                : validateEffect.bind(adapter.runtime),
            }),
      });
      const native = await adapter.runtime.apply(result, nativeEvent, {
        targetId: adapter.id,
        ...(event.harness.version === undefined ? {} : { harnessVersion: event.harness.version }),
        // The encoding a shim built for this range would use (ShimEntryOptions.targetRange).
        targetRange: spec.version,
      });
      results.push({ ...result, target: options.target, native });
      await hooks.onEventEnd?.(index);
    }
    return { ok: true, results };
  } catch (error) {
    return { ok: false, errors: [`failed to dispatch through entry ${config.entry}: ${errorMessage(error)}`] };
  } finally {
    await staged.dispose();
  }
}

/**
 * What an adapter's effect checks and its `apply` read for one portable event
 * (ADR-0023). An event that carries no native payload, `raw` null or
 * undefined, gets the adapter's stand-in when it builds one, built from a copy
 * taken now, before dispatch, so it keeps the original input and output.
 * Otherwise `raw` passes through exactly as the event has it, for an adapter
 * without a stand-in as for an event that carries its own payload.
 */
export function nativeForPortableEvent(
  runtime: Pick<RuntimeAdapter, "nativeStandIn">,
  event: HookEvent,
): { native: unknown; standIn: boolean } {
  if ((event.raw === null || event.raw === undefined) && runtime.nativeStandIn !== undefined) {
    return { native: runtime.nativeStandIn(structuredClone(event)), standIn: true };
  }
  return { native: event.raw, standIn: false };
}

/**
 * `hooknostic dispatch`: JSON Lines of portable events in, one JSON result line
 * out per event. Every line must be an event; a single trailing newline is
 * allowed, so event N is line N.
 */
export async function runDispatch(options: DispatchCommandOptions): Promise<number> {
  return runDispatchWith(options, {});
}

// Only the CLI has bytes. Mark damaged lines for the standard decoder;
// native simulations still use the parsed events. LF is a single byte
// and cannot be part of a multibyte character, even at a chunk boundary.
function originalLines(input: string | Buffer, lines: readonly string[]) {
  if (typeof input === "string" || isUtf8(input)) return lines;
  let start = 0;
  return lines.map((line) => {
    const lf = input.indexOf(0x0a, start);
    const bytes = input.subarray(start, lf === -1 ? input.length : lf);
    start += bytes.length + 1;
    return isUtf8(bytes) ? line : null;
  });
}

/** {@link runDispatch}, telling `hooks` as each event runs. Internal. */
export async function runDispatchWith(
  options: Omit<DispatchCommandOptions, "input"> & { input: string | Buffer },
  hooks: DispatchEventHooks,
): Promise<number> {
  const { input, io, ...rest } = options;
  const lines = input.toString().split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  const events: unknown[] = [];
  const problems: string[] = [];
  lines.forEach((line, index) => {
    try {
      events.push(JSON.parse(line));
    } catch (error) {
      problems.push(`line ${index + 1}: not JSON (${errorMessage(error)})`);
    }
  });
  const outcome =
    problems.length > 0
      ? { ok: false as const, errors: problems }
      : await dispatchEventsWith({ ...rest, events }, hooks, originalLines(input, lines));
  if (!outcome.ok) {
    for (const error of outcome.errors) io.stderr(error);
    return 2;
  }
  for (const result of outcome.results) io.stdout(JSON.stringify(result));
  return 0;
}
