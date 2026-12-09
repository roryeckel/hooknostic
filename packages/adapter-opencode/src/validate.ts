import type { Effect, HookEvent } from "@hooknostic/sdk";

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
 * The same, against the tool input the replacement would be written into,
 * which must be a plain object too. Only a rewrite is checked: any other
 * effect is accepted without looking at the input.
 */
export function validateOpenCodeRewrite(effect: Effect, input: unknown): string | undefined {
  if (effect.kind !== "replaceInput") return undefined;
  if (!isPlainRecord(input)) {
    return "OpenCode cannot apply a rewrite because the live tool input is not a plain object";
  }
  return validateOpenCodeEffect(effect);
}

/**
 * For `hooknostic dispatch`, which has no live call to write into: the
 * decoded tool input stands for it (the input the hooks were given, or the
 * last rewrite accepted), so dispatch refuses what the shims refuse.
 */
export function validateOpenCodeDispatchEffect(effect: Effect, event: HookEvent): string | undefined {
  if (effect.kind !== "replaceInput") return undefined;
  return validateOpenCodeRewrite(effect, (event as { tool?: { input?: unknown } }).tool?.input);
}

/**
 * Write a validated replacement into the tool input the host handed the
 * callback (`entry`), in place. Everything that could stop the write is
 * checked before anything is deleted, so a failure throws, for the callback's
 * guard to report as an internal error, and leaves the input whole:
 *
 * - the slot must still hold `entry` (`current`, read by the caller): a hook
 *   that put another object there through event.raw would have the rewrite
 *   written where the host does not look (v1 runs the object it handed over,
 *   verified on 1.18.18);
 * - every own key of `entry` must be deletable, and it must take new keys.
 */
export function writeRewrite(entry: unknown, current: unknown, replacement: unknown): void {
  if (current !== entry) throw new Error("the tool input was replaced after the hooks were given it");
  if (!isPlainRecord(entry) || !isPlainRecord(replacement))
    throw new Error("the rewritten tool input could not be written in place");
  if (
    !Object.isExtensible(entry) ||
    Reflect.ownKeys(entry).some((key) => Object.getOwnPropertyDescriptor(entry, key)?.configurable !== true)
  )
    throw new Error("the tool input cannot be rewritten in place: it takes no new keys, or a key cannot be removed");
  // Cloned before the input is cleared, so a replacement that shares objects
  // with it cannot be erased by the write.
  const snapshot = structuredClone(replacement);
  for (const key of Object.keys(entry)) delete entry[key];
  // Data properties, so an inherited setter (notably __proto__) is never called.
  Object.defineProperties(entry, Object.getOwnPropertyDescriptors(snapshot));
}
