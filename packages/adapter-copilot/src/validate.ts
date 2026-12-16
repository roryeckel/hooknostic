import type { Effect, HookEvent } from "@hooknostic/sdk";

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * The form a call's input arrived in: the bare patch text of the freeform
 * `apply_patch` tool, or the object of arguments every other captured tool
 * takes (fixtures/copilot/1.0); undefined for anything else.
 */
function inputForm(input: unknown): "text" | "object" | undefined {
  if (typeof input === "string") return "text";
  if (isPlainRecord(input)) return "object";
  return undefined;
}

/**
 * Effects Copilot cannot apply, refused at dispatch (HN401) so that
 * `runtime.onHookError` decides, as for any other effect the target cannot
 * take. Shared by portable dispatch and the generated shim.
 *
 * A rewrite (`modifiedArgs`) is accepted only in the form of the input it
 * replaces: patch text for `apply_patch`, whose input is the bare patch
 * string, and an object for a call whose input is an object of arguments.
 * What Copilot did with the other forms, by effect on 1.0.101, 1.0.110 and
 * 1.0.126 over the loopback model (.capture/copilot/README.md, "Rewriting
 * apply_patch"):
 *
 * - in place of the patch, an object, an array, a number or a boolean was
 *   JSON-encoded into the patch text, which failed to parse: neither the
 *   original nor the rewritten patch was applied, and the call failed;
 * - in place of a `powershell` call's arguments, an array, a number or a
 *   boolean failed the call ("Expected JSON object but got array"), and so did
 *   a string holding the bare command ("expected value at line 1 column 1"):
 *   Copilot reads a string there as JSON text. A string holding the arguments'
 *   JSON text ran. It is refused all the same: later hooks would hold a string
 *   where the call's arguments are an object, and whether it runs depends on
 *   Copilot parsing it. A hook rewrites such a call with the object itself;
 * - `null` was read as no rewrite on 1.0.110 and 1.0.126, so the original
 *   call ran, and failed the call on 1.0.101.
 *
 * Only `powershell` was driven for an object input; every other tool taking
 * an object of arguments, MCP tools included, is held to the same contract.
 *
 * The form is judged against the event's tool input as dispatch holds it when
 * the rewrite arrives: the input Copilot sent, or an earlier rewrite accepted
 * in the same form. An input in neither form (a portable event without one)
 * has no form a Copilot rewrite was observed in, so any rewrite of it is
 * refused.
 *
 * Dispatch hands this check its frozen copy of the rewrite (`copyJsonValue`),
 * the value the encoder sends, and an `updateShell` reaches it already lowered
 * to its `replaceInput`.
 */
export function validateCopilotEffect(effect: Effect, event: HookEvent): string | undefined {
  if (effect.kind !== "replaceInput") return undefined;
  const input = "tool" in event ? event.tool.input : undefined;
  const form = inputForm(input);
  if (form === undefined) {
    return "this call's input is neither patch text nor an object of tool arguments, the two forms a Copilot rewrite was observed in";
  }
  if (inputForm(effect.input) === form) return undefined;
  return form === "text"
    ? "a rewrite of this call must be patch text (a string), the form of its input: Copilot JSON-encodes anything else into the patch, which then fails to parse, or ignores null"
    : "a rewrite of this call must be an object of tool arguments, the form of its input: Copilot fails the call on an array, a number, a boolean or a string that is not JSON text of the arguments, or ignores null";
}
