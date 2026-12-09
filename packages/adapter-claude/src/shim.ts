import type { CapabilityLevels } from "@hooknostic/runtime";
import {
  claimProtocolStdout,
  type CommandPluginSource,
  debugEnabled,
  debugTracer,
  describeDecodedEvent,
  describeHookResult,
  dispatch,
  formatHandlerErrors,
  formatInternalError,
  guardCommandShim,
  isInstance,
  loadCommandPlugin,
} from "@hooknostic/runtime";
import type { RuntimePolicy, SupportLevel } from "@hooknostic/sdk";

import { applyClaude } from "./apply.js";
import { ClaudeDecodeError, decodeClaude } from "./decode.js";
import { claudeFileCodec, claudeShellCodec } from "./toolmap.js";
import { validateClaudeEffect } from "./validate.js";

export interface ClaudeShimOptions {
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
}

async function readStdin(): Promise<string> {
  let data = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) data += chunk;
  return data;
}

/** The native event a payload states, read without decoding it. */
function statedHook(payload: unknown): string | undefined {
  const name = (payload as { hook_event_name?: unknown } | null)?.hook_event_name;
  return typeof name === "string" ? name : undefined;
}

/**
 * Command-hook entry point executed by Claude Code: JSON event on stdin →
 * decode → portable dispatch → encode structured JSON stdout / exit code.
 * Fail-open on protocol-level problems: an undecodable payload must never
 * block the user's session.
 */
export async function runClaudeCommandShim(source: CommandPluginSource, options: ClaudeShimOptions): Promise<void> {
  let hook: string | undefined;
  // First: an async rejection or a process.exit from the hook source must not
  // decide the exit code, and exit 2 is a block on Claude Code (#186).
  const guard = guardCommandShim((error) =>
    formatInternalError(error, { ...(hook !== undefined ? { hook } : {}), stack: debugEnabled() }),
  );
  let exitCode = 0;
  const stdout = claimProtocolStdout();
  const trace = debugTracer();
  try {
    let nativeEvent: unknown;
    try {
      nativeEvent = JSON.parse(await readStdin());
    } catch (error) {
      throw new ClaudeDecodeError(`payload is not JSON: ${error instanceof Error ? error.message : String(error)}`);
    }
    // Read before the plugin loads, so a plugin that fails to load is reported
    // against the event it interrupted. Parsed JSON has no getters to throw.
    hook = statedHook(nativeEvent);
    const plugin = await loadCommandPlugin(source);
    const invocation = {
      targetId: "claude",
      ...(options.harnessVersion !== undefined ? { harnessVersion: options.harnessVersion } : {}),
    };
    const event = decodeClaude(nativeEvent, invocation);
    trace?.(describeDecodedEvent(event));
    const result = await dispatch(plugin.hooks, event, {
      targetId: options.targetId ?? "claude",
      harness: event.harness,
      capabilities: options.capabilities,
      ...(options.minimumCapabilityLevel !== undefined
        ? { minimumCapabilityLevel: options.minimumCapabilityLevel }
        : {}),
      ...(options.policy !== undefined ? { policy: options.policy } : {}),
      shellCodec: claudeShellCodec,
      fileCodec: claudeFileCodec,
      validateEffect: validateClaudeEffect,
      ...(options.pluginRoot !== undefined ? { plugin: { root: options.pluginRoot } } : {}),
    });
    trace?.(describeHookResult(result));
    const native = await applyClaude(result, nativeEvent, invocation);
    // The decision: a stray failure from here on keeps this code, so a block stays one.
    exitCode = native.exitCode ?? 0;
    guard.decide(exitCode);
    if (native.body !== undefined) await stdout.writeReply(JSON.stringify(native.body));
    else if (native.stdout !== undefined) await stdout.writeReply(native.stdout);
    if (native.stderr !== undefined) await guard.write(native.stderr);
    // Handler failures go to stderr on the exit-0 path. Both harnesses capture
    // it, and it must not go in the JSON body: Codex's wire schemas are
    // additionalProperties:false, so an unknown field is a hard vendor error.
    const diagnostics = formatHandlerErrors(result);
    if (diagnostics !== undefined) {
      // Separator guard: a native stderr payload (e.g. a block reason) need
      // not end in a newline, and concatenating onto it would corrupt the
      // machine-greppable "hooknostic HNxxx" prefix.
      const separator = native.stderr !== undefined && !native.stderr.endsWith("\n") ? "\n" : "";
      await guard.write(`${separator}${diagnostics}\n`);
    }
  } catch (error) {
    if (isInstance(error, ClaudeDecodeError)) trace?.(`ignored payload: ${error.message}`);
    else {
      // A Hooknostic defect, not a hook's: the same line the in-process shims report.
      await guard.report(error);
    }
    exitCode = 0; // fail-open
  }
  await stdout.release().catch(() => {});
  guard.finish(exitCode);
}

// The generated entry resolves `pluginRoot` with this; it imports only the
// shim subpath, so the helper is re-exported here rather than from the runtime.
export { pluginRootFrom } from "@hooknostic/runtime";
