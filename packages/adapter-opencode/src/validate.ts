import type { Effect } from "@hooknostic/sdk";

/** An object, not an array, with the plain prototype or none: what a tool input is, and all a rewrite can be. */
export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * Payload constraints that apply with or without a live call, in both
 * families. Both shims write a replacement into the tool input object the
 * host handed over, in place (v1 ignores a reassigned one, verified on
 * 1.18.18), and only a plain object can be written that way: an array would
 * leave it "0" keys, and anything else has no keys to write.
 */
export function validateOpenCodeEffect(effect: Effect): string | undefined {
  if (effect.kind === "replaceInput" && !isPlainRecord(effect.input)) {
    return "OpenCode cannot apply a replacement that is not a plain object";
  }
  return undefined;
}

/**
 * The same, against the live call: the tool input the host handed over must
 * be a plain object too, for the replacement to be written into it.
 */
export function validateOpenCodeRewrite(effect: Effect, live: unknown): string | undefined {
  if (effect.kind === "replaceInput" && !isPlainRecord(live)) {
    return "OpenCode cannot apply a rewrite because the live tool input is not a plain object";
  }
  return validateOpenCodeEffect(effect);
}
