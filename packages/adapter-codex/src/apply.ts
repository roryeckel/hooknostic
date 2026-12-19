import type { InvocationContext, NativeHookResult } from "@hooknostic/core";
import type { HookResult } from "@hooknostic/sdk";

import { wellFormed } from "./well-formed.js";

const NATIVE_EVENT: Record<string, string> = {
  "session.start": "SessionStart",
  "session.end": "SessionEnd",
  "prompt.before": "UserPromptSubmit",
  "model.request.before": "PreModelRequest",
  "tool.before": "PreToolUse",
  "tool.after": "PostToolUse",
  "permission.request": "PermissionRequest",
  "context.compact.before": "PreCompact",
  "context.compact.after": "PostCompact",
  "agent.start": "SubagentStart",
  "agent.stop": "SubagentStop",
  "turn.stop": "Stop",
};

/** The reason sent for a block whose own reason is empty or whitespace. */
export const CODEX_DEFAULT_BLOCK_REASON = "hooknostic: blocked by a hook";
/** The reason sent for a prevented stop that gave none, or only whitespace. */
export const CODEX_DEFAULT_CONTINUE_REASON = "hooknostic: continue working";

/**
 * Codex rejects a deny or a `decision: "block"` whose reason is empty after
 * trimming ("... without a non-empty reason"), on every event that takes one:
 * the run is marked failed and the block is dropped, so the call, prompt or
 * stop goes ahead (codex-rs hooks/src/engine/output_parser.rs, identical at
 * rust-v0.148.0 and rust-v0.175.0; observed on both in
 * .capture/codex-reply-acceptance). A portable block with an empty reason
 * still means block, so it is sent with a default.
 */
function nonEmptyReason(reason: string | undefined, fallback: string): string {
  // Codex trims with Rust's str::trim, which strips the Unicode White_Space
  // property (char::is_whitespace). JavaScript's trim() is not that set: it
  // keeps U+0085 NEXT LINE, so a "\u0085" reason passed it and Codex still
  // dropped the block (.capture/codex-reply-acceptance).
  return reason !== undefined && !/^\p{White_Space}*$/u.test(reason) ? wellFormed(reason) : fallback;
}

/**
 * Encode a composed HookResult into Codex's native control output, strictly
 * following the 0.148.0 wire schemas (which are additionalProperties:false —
 * unknown fields are hard errors on the vendor side).
 *
 * Every display string (context, reasons, notices) goes through `wellFormed`:
 * Codex refuses a whole reply with an unpaired surrogate in it. A rewrite is
 * never altered here; `validateCodexEffect` refuses a malformed one (HN401),
 * and the rewrite sent is the copy dispatch recorded and validated.
 */
export function applyCodex(
  result: HookResult,
  _nativeEvent: unknown,
  _invocation: InvocationContext,
): Promise<NativeHookResult> {
  // PreModelRequest output is diagnostic: no field of it changes the request
  // or the model's context (.capture/codex-model-request), so nothing is
  // written. The profile rates only observe; any other effect is refused by
  // capability analysis before it gets here.
  if (result.event === "model.request.before") return Promise.resolve({ exitCode: 0 });
  const context = result.effects
    .filter((e) => e.effect.kind === "addContext")
    .map((e) => (e.effect as { context: string }).context);
  const terminal = result.terminatedBy !== undefined ? result.effects[result.effects.length - 1]?.effect : undefined;
  const replacedInput = [...result.effects].reverse().find((e) => e.effect.kind === "replaceInput")?.effect as
    { input: unknown } | undefined;
  const replacedOutput = [...result.effects].reverse().find((e) => e.effect.kind === "replaceOutput")?.effect as
    { output: unknown } | undefined;

  const body: Record<string, unknown> = {};
  const hookSpecificOutput: Record<string, unknown> = {
    hookEventName: NATIVE_EVENT[result.event] ?? result.event,
  };
  let hasHookSpecific = false;

  // The stop-family wire schemas have no hookSpecificOutput property at all and
  // are additionalProperties:false, so emitting one there is a hard vendor-side
  // error. Unreachable today (no stop-scoped context capability is registered),
  // but this wire now carries new fields and the guard costs one condition.
  const stopFamily = result.event === "turn.stop" || result.event === "agent.stop";

  if (context.length > 0 && !stopFamily) {
    hookSpecificOutput["additionalContext"] = wellFormed(context.join("\n"));
    hasHookSpecific = true;
  }
  // SessionStart and Stop: their systemMessage renders in the TUI, never in
  // codex exec, and never reaches the model (.capture/codex-session-start;
  // .capture/codex-stop-notice, 0.148.0, 0.171.0 and 0.175.0). SubagentStop's
  // renders nowhere, so agent.stop has no notice channel.
  if (result.event === "session.start" || result.event === "turn.stop") {
    const notices = result.effects
      .filter((e) => e.effect.kind === "notify")
      .map((e) => (e.effect as { message: string }).message);
    if (notices.length > 0) body["systemMessage"] = wellFormed(notices.join("\n"));
  }
  if (replacedInput !== undefined && result.event === "tool.before") {
    // 0.148.0 protocol: a rewrite is expressed as allow + updatedInput.
    //
    // Sent as recorded, never read again here: dispatch read the hook's value
    // once into a frozen copy, and that copy is what validateCodexEffect
    // judged and what every later hook saw as event.tool.input.
    hookSpecificOutput["permissionDecision"] = "allow";
    hookSpecificOutput["updatedInput"] = replacedInput.input;
    hasHookSpecific = true;
  }
  if (replacedOutput !== undefined && result.event === "tool.after") {
    // Only MCP tool outputs have a wire field (updatedMCPToolOutput). Note the
    // hook engine REJECTS this field at runtime (fails open, "PostToolUse hook
    // returned unsupported updatedMCPToolOutput"; captured live on 0.151.0) —
    // this encoding is kept for wire correctness, and the profile rates the
    // cell unsupported. If a future codex honours it, the inverted watch in
    // the playback suite fails and this comment is revisited.
    hookSpecificOutput["updatedMCPToolOutput"] = replacedOutput.output;
    hasHookSpecific = true;
  }

  switch (terminal?.kind) {
    case "block": {
      if (result.event === "tool.before") {
        hookSpecificOutput["permissionDecision"] = "deny";
        hookSpecificOutput["permissionDecisionReason"] = nonEmptyReason(terminal.reason, CODEX_DEFAULT_BLOCK_REASON);
        delete hookSpecificOutput["updatedInput"];
        hasHookSpecific = true;
      } else if (result.event === "permission.request") {
        // An empty message is accepted here: Codex substitutes its own
        // ("PermissionRequest hook denied approval").
        hookSpecificOutput["decision"] = { behavior: "deny", message: wellFormed(terminal.reason) };
        hasHookSpecific = true;
      } else if (result.event === "context.compact.before") {
        // The pre-compact wire has no decision: continue:false skips the
        // compaction, and interrupts the turn with it (.capture/codex-model-request).
        body["continue"] = false;
        body["stopReason"] = wellFormed(terminal.reason);
      } else {
        // prompt.before: decision "block" + reason.
        body["decision"] = "block";
        body["reason"] = nonEmptyReason(terminal.reason, CODEX_DEFAULT_BLOCK_REASON);
      }
      break;
    }
    case "requestApproval": {
      // "ask" is in the PreToolUse output schema, but the hook engine REJECTS
      // it at runtime: the run is marked failed and the call runs unprompted
      // (live-probed on 0.148.0 and 0.174.0, .capture/codex-hook-ask). The
      // profile rates the cell unsupported, so dispatch gates this effect off
      // (HN401) before it gets here. The encoding stays as defensive wire, as
      // updatedMCPToolOutput does; the tool-before-approval playback drive
      // sends it natively as an inverted watch.
      hookSpecificOutput["permissionDecision"] = "ask";
      if (terminal.reason !== undefined) {
        hookSpecificOutput["permissionDecisionReason"] = wellFormed(terminal.reason);
      }
      hasHookSpecific = true;
      break;
    }
    case "preventStop": {
      // JSON only. Verified on 0.148.0: exit 2 with a continuation prompt on
      // stderr does NOT prevent a stop here, despite the binary carrying an
      // error string that implies it should. Claude honours both encodings;
      // Codex honours only this one.
      body["decision"] = "block";
      body["reason"] = nonEmptyReason(terminal.reason, CODEX_DEFAULT_CONTINUE_REASON);
      break;
    }
    case "blockContinuation": {
      body["decision"] = "block";
      body["reason"] = nonEmptyReason(terminal.reason, CODEX_DEFAULT_BLOCK_REASON);
      break;
    }
    default:
      break;
  }

  if (hasHookSpecific) body["hookSpecificOutput"] = hookSpecificOutput;
  if (Object.keys(body).length === 0) {
    return Promise.resolve({ exitCode: 0 });
  }
  return Promise.resolve({ exitCode: 0, body });
}
