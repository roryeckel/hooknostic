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
import type { RuntimePolicy, SupportLevel } from "@hooknostic/sdk";

import { applyCopilot, type CopilotPromptContextChannel } from "./apply.js";
import { CopilotDecodeError, decodeCopilot } from "./decode.js";
import { copilotFileCodec, copilotShellCodec } from "./toolmap.js";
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
  let hook = process.argv[2];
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
    const event = decodeCopilot(nativeEvent, invocation, process.argv[2], {
      toolCallIds: options.toolCallIds === true,
    });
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
