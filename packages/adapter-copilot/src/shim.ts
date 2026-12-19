import type { CapabilityLevels } from "@hooknostic/runtime";
import {
  claimProtocolStdout,
  type CommandPluginSource,
  debugEnabled,
  debugTracer,
  describeDecodedEvent,
  describeHookResult,
  dispatch,
  formatInternalError,
  guardCommandShim,
  isInstance,
  loadCommandPlugin,
  writeHandlerErrors,
} from "@hooknostic/runtime";
import type { HookEvent, PluginSpec, RuntimePolicy, SupportLevel } from "@hooknostic/sdk";
// Value imports must stay on the SDK/runtime: pulling `@hooknostic/core` into
// the shim bundles esbuild into every generated artifact (see docs/design.md).
import { hookAppliesToTarget } from "@hooknostic/sdk";

import { applyCopilot, type CopilotPromptContextChannel } from "./apply.js";
import { CopilotDecodeError, type CopilotEnrichment, decodeCopilot } from "./decode.js";
import { copilotFileCodec, copilotShellCodec } from "./toolmap.js";
import { copilotStopIdentity, copilotTranscriptPath } from "./transcript.js";
import { declaresStopLastMessage, readSettledStopTranscript, STOP_TRANSCRIPT_NATIVE_EVENT } from "./transcript-read.js";
import { validateCopilotEffect } from "./validate.js";

export interface CopilotShimOptions {
  targetId?: string;
  /** Build-time-resolved capability levels for the executing target range. */
  capabilities: CapabilityLevels;
  minimumCapabilityLevel?: SupportLevel;
  policy?: RuntimePolicy;
  harnessVersion?: string;
  /**
   * Absolute Agent Plugin root, surfaced to handlers as `ctx.plugin.root`
   * (ADR-0020). The generated entry resolves it from its own location.
   */
  pluginRoot?: string;
  /**
   * The prompt.before context channel the target's builds honour, settled at
   * build time from the prompt.before.context.add rating resolved for the
   * target (the shim carries no semver library).
   */
  promptContext?: CopilotPromptContextChannel;
  /**
   * Whether the build's target range rates the tool call id, so the decoder
   * reads it (settled at build time; the shim bundles no semver library).
   */
  toolCallIds?: boolean;
  /**
   * Whether the build budgeted the wait for the stop transcript: it added
   * the reader's bound to this target's `agentStop` deadline, which it does
   * where the target's range rates `turn.stop.lastMessage` and a hook of the
   * build-time IR that reaches `agentStop` declares the field
   * (`copilotGathersStopTranscript`, generate.ts, decides both). Settled at
   * build time, like `toolCallIds`. Without it the shim never looks at the
   * file, whatever the plugin it loads declares.
   */
  stopTranscript?: boolean;
}

/**
 * Whether a `turn.stop` hook that applies to the target declares
 * `turn.stop.lastMessage`, in the plugin as loaded. The second condition,
 * after the build's own answer (`stopTranscript`): a plugin whose hooks
 * differ at run time from the ones the build saw is read for only where both
 * declare the field.
 */
function readsStopMessage(plugin: PluginSpec, targetId: string): boolean {
  return declaresStopLastMessage(plugin.hooks.filter((hook) => hookAppliesToTarget(hook, targetId)));
}

/**
 * What the shim gathers beside a stop's payload: the session event log the
 * payload names, once it holds this stop's own `hook.start`. Copilot writes
 * that file about 100 ms behind the hook, so the shim looks again until it
 * does, and starts no wait past its bound (STOP_TRANSCRIPT_WAIT_MS,
 * transcript-read.ts), which the generated entry's deadline budgets.
 *
 * `event` is the payload already decoded, so a payload the decoder declines
 * never gets here, and what counts as a stop is the decoder's answer alone.
 * Gathered only when all of these hold: the build budgeted the wait
 * (`stopTranscript`), the event is a `turn.stop`, the entry was not
 * registered for another event, a hook of the loaded plugin that applies to
 * the target declares the field, and the payload names a file and states
 * what its `hook.start` is found by, an instant and a session. Anything
 * else, and a file that is missing, unreadable or never settles, costs the
 * field alone: the event stays a bare `turn.stop`, and the file is never
 * opened.
 *
 * `hint` is the event the entry was registered for, as the shim read it at
 * its start. The wait is in the `agentStop` entry's deadline and in no
 * other, and a payload that states `Stop` decodes as a `turn.stop` under any
 * hint, so an entry registered for another event does not wait. With no hint
 * the entry is not one a build generated, and the payload's own word stands.
 *
 * Under HOOKNOSTIC_DEBUG a line says how the look went, and only when the file
 * was looked at.
 */
async function gatherStopTranscript(
  event: HookEvent,
  nativeEvent: unknown,
  hint: string | undefined,
  plugin: PluginSpec,
  options: CopilotShimOptions,
  trace: ((message: () => string) => void) | undefined,
): Promise<CopilotEnrichment> {
  try {
    if (options.stopTranscript !== true || event.event !== "turn.stop") return {};
    if (hint !== undefined && hint !== STOP_TRANSCRIPT_NATIVE_EVENT) return {};
    if (!readsStopMessage(plugin, options.targetId ?? "copilot")) return {};
    const path = copilotTranscriptPath(nativeEvent);
    if (path === undefined || copilotStopIdentity(nativeEvent) === undefined) return {};
    const read = await readSettledStopTranscript(path, nativeEvent);
    const waited = `${Math.round(read.waitedMs)} ms`;
    if (read.text === undefined) {
      trace?.(() => `stop transcript did not hold this stop in ${read.looks} looks over ${waited}: no lastMessage`);
      return {};
    }
    trace?.(() => `stop transcript held this stop on look ${read.looks}, after ${waited}`);
    return { transcript: read.text };
  } catch {
    return {}; // Fail open: the turn still stops, without its last message.
  }
}
async function readStdin(): Promise<string> {
  let data = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) data += chunk;
  return data;
}

/** The native event a payload states, as the decoder prefers it over the hint, read without decoding it. */
function statedHook(payload: unknown): string | undefined {
  const record = payload as { hook_event_name?: unknown; hookName?: unknown } | null;
  const name = typeof record?.hook_event_name === "string" ? record.hook_event_name : record?.hookName;
  return typeof name === "string" ? name : undefined;
}

/**
 * Command-hook entry point executed by GitHub Copilot CLI: JSON event on stdin
 * → decode → portable dispatch → encode JSON stdout. The registered native
 * event name arrives as the first argument because the camelCase payloads do
 * not carry one. Fail-open on protocol-level problems: an undecodable payload
 * must never block the user's session.
 */
export async function runCopilotCommandShim(source: CommandPluginSource, options: CopilotShimOptions): Promise<void> {
  // The event the entry was registered for and how a payload is decoded, read
  // once, before anything is awaited. A stop is decoded twice, with the plugin
  // loaded and a wait between: a plugin that edits process.argv as it loads,
  // or on a timer, changes neither decode.
  const hint = process.argv[2];
  const decoding = { toolCallIds: options.toolCallIds === true };
  let hook = hint;
  // First: an async rejection or a process.exit from the hook source must not
  // end the process with a code preToolUse reads as a denial (#186).
  const guard = guardCommandShim((error) =>
    formatInternalError(error, { ...(hook !== undefined ? { hook } : {}), stack: debugEnabled() }),
  );
  const stdout = claimProtocolStdout();
  const trace = debugTracer();
  try {
    let nativeEvent: unknown;
    try {
      nativeEvent = JSON.parse(await readStdin());
    } catch (error) {
      throw new CopilotDecodeError(`payload is not JSON: ${error instanceof Error ? error.message : String(error)}`);
    }
    // Read before the plugin loads, so a plugin that fails to load is reported
    // against the event it interrupted. Parsed JSON has no getters to throw.
    hook = statedHook(nativeEvent) ?? hook;
    const plugin = await loadCommandPlugin(source);
    const invocation = {
      targetId: "copilot",
      ...(options.harnessVersion !== undefined ? { harnessVersion: options.harnessVersion } : {}),
    };
    const decode = (enrichment?: CopilotEnrichment) =>
      decodeCopilot(nativeEvent, invocation, hint, decoding, enrichment);
    // Decoded first, from the payload alone: one the decoder declines leaves
    // here, before any file is looked at. A stop is then decoded again with
    // what was gathered beside it.
    let event = decode();
    const enrichment = await gatherStopTranscript(event, nativeEvent, hint, plugin, options, trace);
    if (enrichment.transcript !== undefined) {
      try {
        event = decode(enrichment);
      } catch {
        // What was gathered costs the field, never the dispatch: the event
        // decoded from the payload alone is the one the hooks get.
        trace?.(() => "no lastMessage: the stop transcript could not be decoded");
      }
    }
    trace?.(() => describeDecodedEvent(event));
    const result = await dispatch(plugin.hooks, event, {
      targetId: options.targetId ?? "copilot",
      harness: event.harness,
      capabilities: options.capabilities,
      ...(options.minimumCapabilityLevel !== undefined
        ? { minimumCapabilityLevel: options.minimumCapabilityLevel }
        : {}),
      ...(options.policy !== undefined ? { policy: options.policy } : {}),
      shellCodec: copilotShellCodec,
      fileCodec: copilotFileCodec,
      // A rewrite Copilot would ignore or fail on is refused here (HN401).
      validateEffect: validateCopilotEffect,
      ...(options.pluginRoot !== undefined ? { plugin: { root: options.pluginRoot } } : {}),
    });
    trace?.(() => describeHookResult(result));
    const native = await applyCopilot(
      result,
      nativeEvent,
      invocation,
      options.promptContext !== undefined ? { promptContext: options.promptContext } : {},
    );
    // The decision, held by the guard alone: no failure from here on, stray or
    // thrown, changes this code, so a block stays one.
    guard.decide(native.exitCode ?? 0);
    if (native.body !== undefined) await stdout.writeReply(JSON.stringify(native.body));
    if (native.stderr !== undefined) await guard.write(native.stderr);
    // Handler failures go to stderr on the exit-0 path. Copilot surfaces hook
    // stderr, and nothing machine-readable belongs in the JSON body.
    await writeHandlerErrors(guard, result, native.stderr);
  } catch (error) {
    if (isInstance(error, CopilotDecodeError)) trace?.(() => `ignored payload: ${error.message}`);
    else {
      // A Hooknostic defect, not a hook's: the same line the in-process shims report.
      await guard.report(error);
    }
    // Fail open: before the decision the guard leaves with 0, and after it
    // the decision stands.
  }
  await stdout.release().catch(() => {});
  guard.finish();
}

// The generated entry resolves `pluginRoot` with this; it imports only the shim
// subpath, so the helper is re-exported here rather than imported from runtime.
export { pluginRootFrom } from "@hooknostic/runtime";
