import { posix } from "node:path";
import { buffer } from "node:stream/consumers";

import type {
  EventFieldId,
  HookContext,
  HookDefinition,
  HookEventMap,
  HookResult,
  RuntimePolicy,
  ToolInvocation,
} from "@hooknostic/sdk";
import { readToolProfile } from "@hooknostic/sdk/schemas";

import {
  checkedStandardGroup,
  type StandardDeclaration,
  StandardDeclarationError,
} from "./agent-plugins-declarations.js";
import { type StandardReply, standardText } from "./agent-plugins-results.js";
import {
  claimProtocolStdout,
  type CommandPluginSource,
  guardCommandShim,
  loadCommandPlugin,
  writeHandlerErrors,
} from "./command-io.js";
import { type CapabilityLevels, contextAdditions, dispatch, terminalEffect } from "./dispatch.js";
import { debugEnabled, formatInternalError, isInstance } from "./report.js";

export { pluginRootFrom } from "./plugin-root.js";

/** Agent Plugins 1.1.0 §§7.3.4–8. Encoding support only, independent of client behavior. */
export const standardEvents = {
  "session.start": "SessionStart",
  "prompt.before": "UserPromptSubmit",
  "tool.before": "PreToolUse",
  "tool.after": "PostToolUse",
  "turn.stop": "Stop",
} as const satisfies Partial<Record<keyof HookEventMap, string>>;
export const standardFields: ReadonlySet<EventFieldId> = new Set<EventFieldId>([
  "tool.before.correlation.toolCallId",
  "tool.after.correlation.toolCallId",
  "tool.before.tool.profile",
  "tool.after.tool.profile",
  "turn.stop.continuationActive",
]);
export const standardCapabilities: CapabilityLevels = {
  "session.start.observe": "exact",
  "session.start.context.add": "exact",
  "prompt.before.observe": "exact",
  "prompt.before.context.add": "exact",
  "prompt.before.block": "exact",
  "tool.before.observe": "exact",
  "tool.before.block": "exact",
  "tool.after.observe": "exact",
  "tool.after.context.add": "exact",
  "turn.stop.observe": "exact",
  "turn.stop.prevent": "exact",
};

type StandardInput = HookEventMap[keyof typeof standardEvents];
interface StandardOptions {
  targetId: string;
  pluginRoot: string;
  policy?: RuntimePolicy;
  /** Present for a compiled group or a simulation, absent for direct codec calls. */
  declarations?: readonly StandardDeclaration[];
  rawNumberText?: NonNullable<HookContext["rawNumberText"]>;
}

class RepeatedInputKeyError extends Error {}

/** Run only after JSON.parse has checked the syntax. It keeps just the
 * last value, so inspect the original text before trusting any field.
 * Skip whole strings and count names only within their enclosing object.
 * Arrays need no state: their elements never share an object's keys. */
export function checkStandardInputKeys(text: string): void {
  const objects: Set<string>[] = [];
  for (const match of text.matchAll(/("[^"\\]*(?:\\.[^"\\]*)*")(\s*:)?|[{}]/g)) {
    if (match[0] === "{") objects.push(new Set());
    else if (match[0] === "}") objects.pop();
    else if (match[2]) {
      const key: string = JSON.parse(match[1]!);
      const keys = objects.at(-1)!;
      if (keys.has(key)) {
        throw new RepeatedInputKeyError(`Repeated JSON key ${JSON.stringify(key)} at position ${match.index}.`);
      }
      keys.add(key);
    }
  }
}

/** Parse already validated JSON with only number tokens as string leaves.
 * A reviver would lower the nesting limit even for ignored fields. Keep
 * keys, replace string values with null and quote the number tokens. */
export function standardNumberTokens(text: string): Record<string, unknown> {
  const tokens = text.replace(/"[^"\\]*(?:\\.[^"\\]*)*"(\s*:)?|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g, (token, key) =>
    key ? token : token.startsWith('"') ? "null" : `"${token}"`,
  );
  return JSON.parse(tokens);
}

/** A command parses on first use. A fixture can reuse the wire subtree
 * it already checked against the canonical fields. */
export function standardNumberReader(source: () => unknown) {
  let root: unknown;
  return (pointer: string): string | undefined => {
    if (!pointer.startsWith("/") || /~(?![01])/.test(pointer)) return;
    root ??= source();
    let value = root;
    for (const part of pointer.slice(1).split("/")) {
      const key = part.replaceAll("~1", "/").replaceAll("~0", "~");
      if (!value || typeof value !== "object" || !Object.hasOwn(value, key)) return;
      value = (value as Record<string, unknown>)[key];
    }
    return typeof value === "string" ? value : undefined;
  };
}

/** Readers ignore additive fields (§7.3.3) but must never route on them. */
export function decodeStandardEvent(expected: string | undefined, raw: unknown): StandardInput {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Expected one hook input object.");
  const input = raw as Record<string, unknown>;
  const { hook_event_name, session_id, cwd, prompt } = input;
  if (!expected || !Object.values(standardEvents).some((name) => name === expected) || hook_event_name !== expected)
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
  if (expected === standardEvents["turn.stop"]) {
    if (typeof input.continuation_active !== "boolean") throw new Error("Expected a boolean continuation_active.");
    return { ...base, event: "turn.stop", continuationActive: input.continuation_active };
  }
  if (expected === standardEvents["tool.before"] || expected === standardEvents["tool.after"]) {
    const { tool_name, tool_use_id, tool_input, tool_profile, tool_result } = input;
    if (typeof tool_use_id !== "string" || !tool_use_id) throw new Error("Expected a nonempty tool_use_id.");
    if (typeof tool_name !== "string" || !tool_name) throw new Error("Expected a nonempty tool_name.");
    if (tool_input === undefined) throw new Error("Expected tool_input.");
    const profile = readToolProfile(tool_profile, expected);
    // A profile describes the call, not the native argument shape. Even a
    // single file.modify operation need not identify a native write tool.
    const tool: ToolInvocation = {
      nativeName: tool_name,
      input: tool_input,
      kind: !profile || profile.name === "file.modify" ? "other" : profile.name,
      ...(profile ? { profile } : {}),
    };
    const call = { ...base, correlation: { toolCallId: tool_use_id }, tool };
    if (expected === standardEvents["tool.before"]) return { ...call, event: "tool.before" };
    if (tool_result === undefined) throw new Error("Expected tool_result.");
    return { ...call, event: "tool.after", output: tool_result };
  }
  if (typeof prompt !== "string") throw new Error("Expected a prompt string.");
  return { ...base, event: "prompt.before", prompt };
}

/** Standard commands have no rewrite channel. Give each handler a writable
 * copy of the decoded JSON, keeping the detached, deeply frozen profile.
 * Walk iteratively: structuredClone can overflow on a valid, deeply nested
 * tool result or even an ignored field. The map keeps tool.input and output
 * aliased to their raw counterparts within this handler only. */
function privateEvent(event: StandardInput): StandardInput {
  const profile = "tool" in event ? event.tool.profile : undefined;
  const result = { ...event };
  const copies = new Map<object, object>([[event, result]]);
  // Map iteration also visits the copies added while processing a parent.
  for (const copy of copies.values()) {
    const fields = copy as Record<string, unknown>;
    for (const key of Object.keys(fields)) {
      const value = fields[key];
      if (value === null || typeof value !== "object" || value === profile) continue;
      let child = copies.get(value);
      if (!child) {
        // Spread creates own data properties even for a literal "__proto__".
        child = Array.isArray(value) ? [...value] : { ...value };
        copies.set(value, child);
      }
      fields[key] = child;
    }
  }
  return result;
}

export function dispatchStandardEvent(
  hooks: readonly HookDefinition[],
  event: StandardInput,
  options: StandardOptions,
) {
  const group = options.declarations
    ? checkedStandardGroup(hooks, event.event, standardEvents[event.event], options.targetId, options.declarations)
    : hooks;
  // Copy only when a handler actually runs. Matching, effect validation and
  // the error policy always see the client's original event (ADR-0060).
  const isolated = group.map<HookDefinition>((hook) => ({
    ...hook,
    run: (_, ctx) => {
      if (options.rawNumberText) ctx.rawNumberText = options.rawNumberText;
      return hook.run(privateEvent(event), ctx);
    },
  }));
  return dispatch(isolated, event, {
    targetId: options.targetId,
    harness: { id: event.harness.id },
    capabilities: standardCapabilities,
    plugin: { root: options.pluginRoot },
    ...(options.policy === undefined ? {} : { policy: options.policy }),
    validateEffect: (effect) => {
      if (effect.kind === "block" && !effect.reason) return "Agent Plugins requires a nonempty denial reason.";
      // Only omission gets the default. Refuse an empty instruction before
      // the terminal effect could suppress a later hook (ADR-0052).
      if (effect.kind === "preventStop" && effect.reason === "")
        return "Agent Plugins requires a nonempty continuation reason.";
    },
  });
}

/** One group makes one reply. A denial must never carry preceding context. */
export function encodeStandardReply(result: HookResult): StandardReply | undefined {
  const terminal = terminalEffect(result);
  if (terminal?.kind === "block") return { decision: "deny", reason: terminal.reason };
  if (terminal?.kind === "preventStop")
    return { decision: "continue", reason: terminal.reason ?? "hooknostic: continue working" };
  const context = contextAdditions(result).filter(Boolean).join("\n");
  return context ? { additional_context: context } : undefined;
}

/** The registration supplies the expected wire event as a separate argument. */
export async function runStandardCommand(
  source: CommandPluginSource,
  options: StandardOptions & { declarations: readonly StandardDeclaration[] },
): Promise<void> {
  const expected = process.argv[2];
  const guard = guardCommandShim((error) =>
    isInstance(error, StandardDeclarationError) || isInstance(error, RepeatedInputKeyError)
      ? `hooknostic: ${error.message}`
      : formatInternalError(error, { hook: expected ?? "agent-plugins", stack: debugEnabled() }),
  );
  // Until a complete reply exists, even an unsettled entry import is a
  // process failure (§7.3.3), not a successful zero-byte abstention.
  guard.decide(1);
  const stdout = claimProtocolStdout();
  try {
    const text = standardText(await buffer(process.stdin));
    const raw: unknown = JSON.parse(text);
    checkStandardInputKeys(text);
    const event = decodeStandardEvent(expected, raw);
    const plugin = await loadCommandPlugin(source);
    const result = await dispatchStandardEvent(plugin.hooks, event, {
      ...options,
      rawNumberText: standardNumberReader(() => standardNumberTokens(text)),
    });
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
