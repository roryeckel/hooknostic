import type { Effect } from "@hooknostic/sdk";

import { hasLoneSurrogate } from "./well-formed.js";

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** Why Codex cannot apply a rewrite, read as plain JSON data, or undefined if it can. */
function rewriteProblem(sent: unknown): string | undefined {
  if (!isPlainRecord(sent)) return "Codex applies a rewrite only as a JSON object of tool arguments";
  if (hasLoneSurrogate(sent)) {
    return "Codex refuses a reply whose rewrite holds an unpaired UTF-16 surrogate (half a character)";
  }
  return undefined;
}

/**
 * Effects Codex cannot apply, refused at dispatch (HN401) so that
 * `runtime.onHookError` decides, as for any other effect the target cannot
 * take. Shared by portable dispatch and the generated shim.
 *
 * A rewrite must be a JSON object of tool arguments. Codex reads
 * `updatedInput: null` as no rewrite at all and rejects the reply ("returned
 * unsupported permissionDecision:allow"), so the original call runs, or, under
 * `onFailure: "block"`, is blocked with a hook-failure message. An array,
 * string or number passes the reply parser, and then Codex refuses the call
 * ("hook returned updatedInput without string field `command`"). Observed on
 * 0.148.0 and 0.175.0 (.capture/codex-reply-acceptance).
 *
 * A rewrite with an unpaired surrogate in any key or string value is refused
 * too. Codex rejects the whole reply over it, as it does for context. Display
 * text is repaired at the encoder (`wellFormed`), but arguments are never
 * altered: a command with U+FFFD in it is not the command the hook wrote. An
 * `updateShell` reaches this check already lowered to its `replaceInput`.
 *
 * Both rules judge what will be sent. Dispatch hands this check its frozen
 * copy of the rewrite (`copyJsonValue`: plain arrays and objects, every value a
 * JSON value), not the hook's own value, which a Proxy can answer differently
 * each time (an Array subclass, which can override its own methods, is refused
 * by the SDK's JSON-value rules first), and the encoder sends that same copy.
 */
export function validateCodexEffect(effect: Effect): string | undefined {
  if (effect.kind !== "replaceInput") return undefined;
  return rewriteProblem(effect.input);
}
