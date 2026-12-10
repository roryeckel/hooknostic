import type { Effect, HookEvent } from "@hooknostic/sdk";

import { encodeClaudeToolOutput } from "./output.js";

/**
 * An output replacement Claude cannot take, refused before it applies. The
 * encoding is the one apply uses, from the untouched native payload (for a
 * portable event that carries none, `hooknostic dispatch` passes the
 * adapter's stand-in, `claudeNativeStandIn`, built before dispatch, in raw's
 * place), so a value it would not send never becomes the event's output for later handlers
 * and never displaces an earlier replacement that can be sent. Under
 * onHookError "block" this still cannot make a redaction fail closed:
 * tool.after has no portable block, so the original output reaches the model
 * when no deliverable replacement remains.
 */
function refusedOutput(output: unknown, event: HookEvent): string | undefined {
  const encoded = encodeClaudeToolOutput(event.raw, output);
  return "undeliverable" in encoded ? encoded.undeliverable : undefined;
}

/** Which of its two exclusive sources a Monitor input carries (its 2.1.337 schema). */
function monitorSource(input: unknown): "command" | "ws" | "neither or both" | "not an object" {
  if (input === null || typeof input !== "object" || Array.isArray(input)) return "not an object";
  const command = Object.hasOwn(input, "command");
  const ws = Object.hasOwn(input, "ws");
  if (command === ws) return "neither or both";
  return command ? "command" : "ws";
}

/**
 * Claude target constraints on effects, run by portable dispatch and the shim
 * before a returned effect mutates the event (HN401 under onHookError).
 *
 * A Monitor call is a shell call or not by its source (`claudeToolKind`): a
 * `command` is, a `ws` WebSocket watch is not. Dispatch picks the hooks for a
 * call by its kind before any of them runs, so a replacement that switches the
 * source would reach Claude without the hooks its new kind selects: a watch
 * turned into a command skips every `kind: "shell"` guard. How Claude Code
 * treats such a switch is uncaptured too. Refused; a replacement may change a
 * source's value, not which source it is.
 */
export function validateClaudeEffect(effect: Effect, event: HookEvent): string | undefined {
  if (effect.kind === "replaceOutput" && event.event === "tool.after") return refusedOutput(effect.output, event);
  if (effect.kind !== "replaceInput" || event.event !== "tool.before") return undefined;
  if (event.tool.nativeName !== "Monitor") return undefined;
  const from = monitorSource(event.tool.input);
  const to = monitorSource(effect.input);
  if (from === to) return undefined;
  return (
    `a Monitor replacement must keep the call's ${from} source, not make it ${to}: hooks were chosen by the ` +
    `call's original kind, so a shell guard would not see a command a WebSocket watch became, and Claude ` +
    `Code's handling of the switch is uncaptured`
  );
}
