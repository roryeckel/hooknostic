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
import type { ModelSources, RuntimePolicy, SupportLevel } from "@hooknostic/sdk";

import { applyCodex } from "./apply.js";
import { CodexDecodeError, decodeCodex } from "./decode.js";
import { codexFileCodec, codexShellCodec } from "./toolmap.js";
import { validateCodexEffect } from "./validate.js";

export interface CodexShimOptions {
  targetId?: string;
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
   * Whether the build's target range rates `tool.cwd`, so the decoder sets it
   * (ADR-0045; settled at build time, as the shim bundles no semver library).
   */
  toolCwd?: boolean;
  /**
   * The native sources of each model field the build's target range rates
   * (ADR-0049; settled at build time like `toolCwd`). Absent: no model.
   */
  model?: ModelSources;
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
 * Command-hook entry point executed by Codex: JSON stdin → decode →
 * portable dispatch → strict JSON stdout / exit code. Fail-open on
 * protocol-level problems.
 */
export async function runCodexCommandShim(source: CommandPluginSource, options: CodexShimOptions): Promise<void> {
  let hook: string | undefined;
  // First: an async rejection or a process.exit from the hook source must not
  // decide the exit code (#186).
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
      throw new CodexDecodeError(`payload is not JSON: ${error instanceof Error ? error.message : String(error)}`);
    }
    // Read before the plugin loads, so a plugin that fails to load is reported
    // against the event it interrupted. Parsed JSON has no getters to throw.
    hook = statedHook(nativeEvent);
    const plugin = await loadCommandPlugin(source);
    const invocation = {
      targetId: "codex",
      ...(options.harnessVersion !== undefined ? { harnessVersion: options.harnessVersion } : {}),
    };
    // No toolCwd deriver goes to dispatch: Codex states the directory beside
    // the call, so a rewrite drops it (ADR-0045).
    const event = decodeCodex(nativeEvent, invocation, {
      toolCwd: options.toolCwd === true,
      ...(options.model === undefined ? {} : { model: options.model }),
    });
    trace?.(() => describeDecodedEvent(event));
    const result = await dispatch(plugin.hooks, event, {
      targetId: options.targetId ?? "codex",
      harness: event.harness,
      capabilities: options.capabilities,
      ...(options.minimumCapabilityLevel !== undefined
        ? { minimumCapabilityLevel: options.minimumCapabilityLevel }
        : {}),
      ...(options.policy !== undefined ? { policy: options.policy } : {}),
      shellCodec: codexShellCodec,
      fileCodec: codexFileCodec,
      validateEffect: validateCodexEffect,
      ...(options.pluginRoot !== undefined ? { plugin: { root: options.pluginRoot } } : {}),
    });
    trace?.(() => describeHookResult(result));
    const native = await applyCodex(result, nativeEvent, invocation);
    // The decision, held by the guard alone: no failure from here on, stray or
    // thrown, changes this code, so a block stays one.
    guard.decide(native.exitCode ?? 0);
    if (native.body !== undefined) await stdout.writeReply(JSON.stringify(native.body));
    if (native.stderr !== undefined) await guard.write(native.stderr);
    // Handler failures go to stderr on the exit-0 path. Both harnesses capture
    // it, and it must not go in the JSON body: Codex's wire schemas are
    // additionalProperties:false, so an unknown field is a hard vendor error.
    await writeHandlerErrors(guard, result, native.stderr);
  } catch (error) {
    if (isInstance(error, CodexDecodeError)) trace?.(() => `ignored payload: ${error.message}`);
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

// The generated entry resolves `pluginRoot` with this; it imports only the
// shim subpath, so the helper is re-exported here rather than from the runtime.
export { pluginRootFrom } from "@hooknostic/runtime";
