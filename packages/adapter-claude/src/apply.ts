import type { InvocationContext, NativeHookResult } from "@hooknostic/core";
import type { HookResult } from "@hooknostic/sdk";

import { encodeClaudeToolOutput } from "./output.js";

const NATIVE_EVENT: Record<string, string> = {
  "session.start": "SessionStart",
  "session.end": "SessionEnd",
  "prompt.before": "UserPromptSubmit",
  "tool.before": "PreToolUse",
  "tool.after": "PostToolUse",
  "tool.error": "PostToolUseFailure",
  "permission.request": "PermissionRequest",
  "context.compact.before": "PreCompact",
  "context.compact.after": "PostCompact",
  "agent.start": "SubagentStart",
  "agent.stop": "SubagentStop",
  "turn.stop": "Stop",
};

/**
 * Plain text that opens context which would otherwise start like JSON.
 * Claude Code reads PreCompact stdout whose first non-whitespace character is
 * `{` as a hook object: `{"decision":"block"}` stopped the compaction on
 * 2.1.238 and 2.1.337, leading whitespace or not (.capture/claude-hook-outputs).
 * Context is never a decision, so it must never parse as one.
 */
export const PRECOMPACT_PLAIN_PREFIX = "Compaction instructions from hooks:\n";

/**
 * Claude Code's cap on one PreCompact hook's stdout: from 2.1.314 it cuts
 * longer output at 10,000 characters and appends a marker (CHANGELOG, seen on
 * 2.1.337), and before that large output could fail the compaction or repeat
 * it (CHANGELOG 2.1.314). The generated command is one hook, so every portable
 * hook's context, the line breaks joining them and any plain-text prefix share
 * it, below the portable context budget.
 */
const PRECOMPACT_STDOUT_LIMIT = 10_000;

/**
 * The stdout for PreCompact's contributions, cut to Claude's cap here rather
 * than by Claude, with one HN103 line per hook whose context did not fit.
 * Stderr is safe for those: on 2.1.238 and 2.1.337 a PreCompact hook's stderr
 * on exit 0 never reached the compaction request (.capture/claude-hook-outputs).
 */
function precompactInstructions(contributions: readonly { hookId: string; context: string }[]): {
  stdout: string;
  stderr?: string;
} {
  const joined = contributions.map((contribution) => contribution.context).join("\n");
  const prefix = /^\s*[{[]/.test(joined) ? PRECOMPACT_PLAIN_PREFIX : "";
  const full = `${prefix}${joined}`;
  if (full.length <= PRECOMPACT_STDOUT_LIMIT) return { stdout: full };
  const lastKept = full.charCodeAt(PRECOMPACT_STDOUT_LIMIT - 1);
  const cut = lastKept >= 0xd800 && lastKept <= 0xdbff ? PRECOMPACT_STDOUT_LIMIT - 1 : PRECOMPACT_STDOUT_LIMIT;
  const cutShort: string[] = [];
  let start = prefix.length;
  for (const { hookId, context } of contributions) {
    if (start + context.length > cut) cutShort.push(hookId);
    start += context.length + 1;
  }
  return {
    stdout: full.slice(0, cut),
    stderr: cutShort
      .map(
        (hookId) =>
          `hooknostic HN103 [${hookId}]: PreCompact context truncated: Claude Code takes at most ` +
          `${PRECOMPACT_STDOUT_LIMIT} characters of compaction instructions from one hook, counting every hook's ` +
          `context, the line breaks between them and any plain-text prefix (${full.length} in all).`,
      )
      .join("\n"),
  };
}

/**
 * Encode a composed HookResult into Claude Code's native control output.
 * Strict writer: only documented fields are emitted, and event-specific
 * blocking distinctions are preserved — exit code 2 is used only where
 * Claude honors it (Stop/SubagentStop/PreCompact prevention and the
 * approximate PostToolUse continuation-block), never as a generic deny.
 */
export function applyClaude(
  result: HookResult,
  nativeEvent: unknown,
  _invocation: InvocationContext,
): Promise<NativeHookResult> {
  const context = result.effects
    .filter((e) => e.effect.kind === "addContext")
    .map((e) => (e.effect as { context: string }).context);
  const terminal = result.terminatedBy !== undefined ? result.effects[result.effects.length - 1]?.effect : undefined;
  const replacedInput = [...result.effects].reverse().find((e) => e.effect.kind === "replaceInput")?.effect as
    { input: unknown } | undefined;

  const notices = result.effects
    .filter((e) => e.effect.kind === "notify")
    .map((e) => (e.effect as { message: string }).message);

  // PreCompact reads plain stdout, on exit 0 and no block, as instructions for
  // the compaction summary: it lands under "Additional Instructions" after the
  // user's own /compact text. A JSON body's additionalContext never reached the
  // compaction request (2.1.238 and 2.1.337, .capture/claude-hook-outputs).
  // Nothing else rides along: the hooks reference says Claude discards a
  // PreCompact systemMessage, and notify is not offered on this event.
  if (result.event === "context.compact.before" && terminal?.kind !== "block" && context.length > 0) {
    const contributions = result.effects.flatMap((e) =>
      e.effect.kind === "addContext" ? [{ hookId: e.hookId, context: e.effect.context }] : [],
    );
    return Promise.resolve({ exitCode: 0, ...precompactInstructions(contributions) });
  }

  // `systemMessage` is a TOP-LEVEL field, not part of hookSpecificOutput, so the
  // response has to be assembled as a body rather than as a lone
  // hookSpecificOutput. Verified on 2.1.250: it renders as
  // {"type":"system","subtype":"informational","content":"Stop says: …"} — seen
  // by the user, never by the model, and it does not affect the turn.
  const body: Record<string, unknown> = {};
  const hookSpecificOutput: Record<string, unknown> = {
    hookEventName: NATIVE_EVENT[result.event] ?? result.event,
  };
  let hasJsonOutput = false;

  if (context.length > 0) {
    hookSpecificOutput["additionalContext"] = context.join("\n");
    hasJsonOutput = true;
  }
  if (replacedInput !== undefined) {
    hookSpecificOutput["updatedInput"] = replacedInput.input;
    hasJsonOutput = true;
  }
  // PostToolUse only takes a replacement in the tool's own output shape;
  // output.ts lowers the portable value onto it, or says why it cannot.
  const replacedOutput = [...result.effects].reverse().find((e) => e.effect.kind === "replaceOutput")?.effect as
    { output: unknown } | undefined;
  let undeliverable: string | undefined;
  if (replacedOutput !== undefined && result.event === "tool.after") {
    const encoded = encodeClaudeToolOutput(nativeEvent, replacedOutput.output);
    if ("output" in encoded) {
      hookSpecificOutput["updatedToolOutput"] = encoded.output;
      hasJsonOutput = true;
    } else {
      // Dispatch refuses this first (validateClaudeEffect, HN401); reached
      // only when apply runs on a result that skipped the target check.
      undeliverable = `hooknostic: ${encoded.undeliverable}.`;
    }
  }
  if (notices.length > 0) body["systemMessage"] = notices.join("\n");

  switch (terminal?.kind) {
    case "block": {
      if (result.event === "tool.before") {
        hookSpecificOutput["permissionDecision"] = "deny";
        hookSpecificOutput["permissionDecisionReason"] = terminal.reason;
        // Denial precedence, matching the other adapters: a rewrite recorded
        // earlier in the same dispatch must not ride along on a deny. Without
        // this, one portable plugin denied-and-discarded on two harnesses and
        // denied-carrying-a-rewrite here.
        delete hookSpecificOutput["updatedInput"];
        hasJsonOutput = true;
        break;
      }
      if (result.event === "permission.request") {
        // PermissionRequest uses a DIFFERENT decision shape from PreToolUse:
        // hookSpecificOutput.decision.behavior, not permissionDecision. The
        // permissionDecision spelling is silently ignored on this event — the
        // interactive prompt stays up and the turn never completes (observed
        // live on 2.1.250, 2026-09-01, and independently reported upstream as
        // anthropics/claude-code#19298). `message` carries the deny reason.
        hookSpecificOutput["decision"] = {
          behavior: "deny",
          message: terminal.reason,
        };
        hasJsonOutput = true;
        break;
      }
      // prompt.before / context.compact.before: exit 2 blocks and surfaces
      // the reason via stderr on these events.
      return Promise.resolve({ exitCode: 2, stderr: terminal.reason });
    }
    case "requestApproval": {
      // Verified by the Windows PTY probe in .capture/harness-playback.
      hookSpecificOutput["permissionDecision"] = "ask";
      if (terminal.reason !== undefined) {
        hookSpecificOutput["permissionDecisionReason"] = terminal.reason;
      }
      hasJsonOutput = true;
      break;
    }
    case "preventStop": {
      // Stop/SubagentStop: exit 0 with a top-level `decision` prevents stopping,
      // identically to the exit-2 form this used to emit (both verified on
      // 2.1.250). JSON is what lets a notification ride along in the same
      // response; exit 2 cannot carry a body at all.
      //
      // The enum is "approve"|"block" — NOT "allow"|"deny". A "deny" candidate
      // was rejected outright and did not prevent the stop.
      body["decision"] = "block";
      body["reason"] = terminal.reason ?? "hooknostic: continue working";
      break;
    }
    case "blockContinuation": {
      // Approximate on Claude: the tool already ran and exit 2 is not
      // honored as a hard block on PostToolUse, but stderr reaches the model.
      // Exit 2 carries no body, though, so with a replacement recorded it
      // would send the model the original result the handlers after it never
      // saw. Then the answer is JSON: a top-level decision "block" with the
      // reason beside updatedToolOutput, which put both in front of the model
      // on 2.1.238 and 2.1.337 (.capture/claude-hook-outputs).
      if (hookSpecificOutput["updatedToolOutput"] !== undefined) {
        body["decision"] = "block";
        body["reason"] = terminal.reason;
        break;
      }
      return Promise.resolve({ exitCode: 2, stderr: terminal.reason });
    }
    default:
      break;
  }

  if (hasJsonOutput) body["hookSpecificOutput"] = hookSpecificOutput;
  const stderr = undeliverable === undefined ? {} : { stderr: undeliverable };
  if (Object.keys(body).length === 0) {
    return Promise.resolve({ exitCode: 0, ...stderr });
  }
  return Promise.resolve({ exitCode: 0, body, ...stderr });
}
