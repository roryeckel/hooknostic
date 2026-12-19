import { posix } from "node:path";
import { buffer } from "node:stream/consumers";

import type {
  HookDefinition,
  HookEventName,
  HookResult,
  PromptBeforeEvent,
  RuntimePolicy,
  SessionStartEvent,
} from "@hooknostic/sdk";

import { type StandardReply, standardText } from "./agent-plugins-results.js";
import {
  claimProtocolStdout,
  type CommandPluginSource,
  guardCommandShim,
  loadCommandPlugin,
  writeHandlerErrors,
} from "./command-io.js";
import { type CapabilityLevels, contextAdditions, dispatch, terminalEffect } from "./dispatch.js";
import { debugEnabled, formatInternalError } from "./report.js";

export { pluginRootFrom } from "./plugin-root.js";

/** Agent Plugins 1.1.0 §§7.3.4–5. Encoding support only, independent of client behavior. */
export const standardEvents = {
  "session.start": "SessionStart",
  "prompt.before": "UserPromptSubmit",
} as const satisfies Partial<Record<HookEventName, string>>;
export const standardCapabilities: CapabilityLevels = {
  "session.start.observe": "exact",
  "session.start.context.add": "exact",
  "prompt.before.observe": "exact",
  "prompt.before.context.add": "exact",
  "prompt.before.block": "exact",
};

type StandardInput = SessionStartEvent | PromptBeforeEvent;
interface StandardOptions {
  targetId: string;
  pluginRoot: string;
  policy?: RuntimePolicy;
}

/** Readers ignore additive fields (§7.3.3) but must never route on them. */
export function decodeStandardEvent(expected: string | undefined, raw: unknown): StandardInput {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Expected one hook input object.");
  const { hook_event_name, session_id, cwd, prompt } = raw as Record<string, unknown>;
  if (
    (expected !== standardEvents["session.start"] && expected !== standardEvents["prompt.before"]) ||
    hook_event_name !== expected
  )
    throw new Error("Unexpected Agent Plugins hook event.");
  if (typeof session_id !== "string" || !session_id) throw new Error("Expected a nonempty session_id.");
  if (
    typeof cwd !== "string" ||
    cwd.includes("\0") ||
    !(posix.isAbsolute(cwd) || /^(?:[a-z]:[\\/]|\\\\[^\\]+\\[^\\]+)/i.test(cwd))
  )
    throw new Error("Expected an absolute agent cwd.");
  const base = {
    schemaVersion: 1 as const,
    harness: { id: "agent-plugins", nativeEvent: expected },
    session: { id: session_id, cwd },
    correlation: {},
    raw,
  };
  if (expected === standardEvents["session.start"]) return { ...base, event: "session.start" };
  if (typeof prompt !== "string") throw new Error("Expected a prompt string.");
  return { ...base, event: "prompt.before", prompt };
}

export function dispatchStandardEvent(
  hooks: readonly HookDefinition[],
  event: StandardInput,
  options: StandardOptions,
) {
  return dispatch(hooks, event, {
    targetId: options.targetId,
    harness: { id: event.harness.id },
    capabilities: standardCapabilities,
    plugin: { root: options.pluginRoot },
    ...(options.policy === undefined ? {} : { policy: options.policy }),
    validateEffect: (effect) =>
      effect.kind === "block" && !effect.reason ? "Agent Plugins requires a nonempty denial reason." : undefined,
  });
}

/** One group makes one reply. A denial must never carry preceding context. */
export function encodeStandardReply(result: HookResult): StandardReply | undefined {
  const terminal = terminalEffect(result);
  if (terminal?.kind === "block") return { decision: "deny", reason: terminal.reason };
  const context = contextAdditions(result).filter(Boolean).join("\n");
  return context ? { additional_context: context } : undefined;
}

/** The registration supplies the expected wire event as a separate argument. */
export async function runStandardCommand(source: CommandPluginSource, options: StandardOptions): Promise<void> {
  const expected = process.argv[2];
  const guard = guardCommandShim((error) =>
    formatInternalError(error, { hook: expected ?? "agent-plugins", stack: debugEnabled() }),
  );
  // Until a complete reply exists, even an unsettled entry import is a
  // process failure (§7.3.3), not a successful zero-byte abstention.
  guard.decide(1);
  const stdout = claimProtocolStdout();
  try {
    const event = decodeStandardEvent(expected, JSON.parse(standardText(await buffer(process.stdin))));
    const plugin = await loadCommandPlugin(source);
    const result = await dispatchStandardEvent(plugin.hooks, event, options);
    const reply = encodeStandardReply(result);
    if (reply !== undefined) await stdout.writeReply(JSON.stringify(reply));
    guard.decide(0);
    await writeHandlerErrors(guard, result);
  } catch (error) {
    await guard.report(error);
  }
  await stdout.release().catch(() => {});
  guard.finish();
}
