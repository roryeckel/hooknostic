/** Agent Plugins 1.1.0 §§7.3.3–8. These are wire decisions, not SDK effects. */
type StandardEvent = "SessionStart" | "UserPromptSubmit" | "PreToolUse" | "PostToolUse" | "Stop";
export type StandardReply =
  { additional_context: string } | { decision: "deny" | "continue"; reason: string } | { decision: "allow" };

interface Completion {
  /** null for abnormal termination, including a host limit, even if the child wrote a reply. */
  status: number | null;
  stdout: Uint8Array;
}

// Keep a BOM visible: it is not JSON whitespace. Never repair malformed UTF-8
// into a different, valid decision or silently lose part of a prompt.
export function standardText(bytes: Uint8Array): string {
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
}

function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

// Every valid 1.1 reply is flat. In syntactically valid JSON each colon
// outside a string introduces one member. Counting before comparing with
// Object.keys catches repeats even when the names use different escapes.
function memberCount(text: string): number {
  let quoted = false;
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "\\") i++;
    else if (text[i] === '"') quoted = !quoted;
    else if (!quoted && text[i] === ":") count++;
  }
  return count;
}

/** undefined means no opinion; null means the invocation failed. */
function readReply(event: StandardEvent, completion: Completion): StandardReply | null | undefined {
  if (completion.status !== 0) return null;
  let text: string;
  let value: unknown;
  try {
    text = standardText(completion.stdout);
    if (/^[ \t\r\n]*$/.test(text)) return undefined;
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const keys = Object.keys(value);
  if (memberCount(text) !== keys.length) return null;
  const { decision, reason, additional_context } = value as Record<string, unknown>;
  if (keys.length === 1) {
    if (
      keys[0] === "additional_context" &&
      nonempty(additional_context) &&
      (event === "SessionStart" || event === "UserPromptSubmit" || event === "PostToolUse")
    )
      return { additional_context };
    if (keys[0] === "decision" && event === "PreToolUse" && decision === "allow") return { decision };
  }
  if (keys.length === 2 && keys.includes("decision") && keys.includes("reason") && nonempty(reason)) {
    if (decision === "deny" && (event === "UserPromptSubmit" || event === "PreToolUse")) return { decision, reason };
    if (decision === "continue" && event === "Stop") return { decision, reason };
  }
  return null;
}

/**
 * Combine independent processes, never individual SDK hooks. Failures name
 * original positions for attribution. The host still owns discretionary
 * permission, failure policy and continuation limits.
 */
export function aggregateStandardReplies(event: StandardEvent, completions: readonly Completion[]) {
  const failures: number[] = [];
  const contexts: string[] = [];
  const reasons: string[] = [];
  let allowed = false;
  for (const [index, completion] of completions.entries()) {
    const reply = readReply(event, completion);
    if (reply === null) failures.push(index);
    else if (reply !== undefined) {
      if ("additional_context" in reply) contexts.push(reply.additional_context);
      else if (reply.decision === "allow") allowed = true;
      else reasons.push(reply.reason);
    }
  }
  if (reasons.length > 0) {
    return { decision: event === "Stop" ? "continue" : "deny", reasons, failures } as const;
  }
  if (allowed) return { decision: "allow", failures } as const;
  if (event === "Stop" || event === "PreToolUse") return { failures };
  return { contexts, failures };
}
