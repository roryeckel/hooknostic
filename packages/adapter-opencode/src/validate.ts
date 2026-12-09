import type { Effect, HookEvent } from "@hooknostic/sdk";

// The built-ins the write uses, taken once when the shim loads, so a hook that
// later replaces one of them on Object, Reflect or Array cannot run code there.
const { create, defineProperty, getOwnPropertyDescriptor, getPrototypeOf, isExtensible, keys } = Object;
const objectPrototype = Object.prototype;
const { ownKeys } = Reflect;
const { isArray } = Array;

/** An object, not an array, with the plain prototype or none: what a tool input is, and all a rewrite can be. */
export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || isArray(value)) return false;
  const prototype: unknown = getPrototypeOf(value);
  return prototype === objectPrototype || prototype === null;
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
 * callback (`entry`), in place. A failure throws, for the callback's guard to
 * report as an internal error, and leaves the input whole.
 *
 * Hook code can still run here: copying the replacement reads its properties,
 * so a getter a later hook added to it runs, and so does one put on the slot,
 * which `readSlot` reads. Both happen first. Only then is everything that
 * could stop the write checked, and the write follows at once, with nothing in
 * between that can run code or read what a hook can change:
 *
 * - `entry` is an ordinary object: the shim read the slot once and the decoder
 *   cloned that very object, which a proxy fails. Its prototype,
 *   extensibility and descriptors are read without calling into it.
 * - The snapshot is the shim's own copy, of own data properties only.
 * - The built-ins were taken when the shim loaded, and keys are walked by
 *   index: no array method or iterator, which a hook could replace.
 * - Every descriptor is built before anything is deleted, with no prototype,
 *   so no field (`get`, `set`, ...) is read from a polluted Object.prototype,
 *   and deleting and defining data properties call no getter or setter.
 *
 * The checks:
 *
 * - the slot must still hold `entry`: a hook that put another object there
 *   through event.raw would have the rewrite written where the host does not
 *   look (v1 runs the object it handed over, verified on 1.18.18);
 * - `entry` and the snapshot must be plain objects;
 * - every own key of `entry` must be deletable, and it must take new keys.
 */
export function writeRewrite(entry: unknown, readSlot: () => unknown, replacement: unknown): void {
  // A copy of its own, so neither a replacement that shares objects with the
  // input nor a later change to it can reach the write.
  const snapshot: unknown = structuredClone(replacement);
  const current = readSlot();
  if (current !== entry) throw new Error("the tool input was replaced after the hooks were given it");
  if (!isPlainRecord(entry) || !isPlainRecord(snapshot))
    throw new Error("the rewritten tool input could not be written in place");
  const fixed = () =>
    new Error("the tool input cannot be rewritten in place: it takes no new keys, or a key cannot be removed");
  if (!isExtensible(entry)) throw fixed();
  const own = ownKeys(entry);
  for (let index = 0; index < own.length; index += 1)
    if (getOwnPropertyDescriptor(entry, own[index]!)?.configurable !== true) throw fixed();
  const names = keys(snapshot);
  const descriptors = create(null) as Record<string, PropertyDescriptor>;
  for (let index = 0; index < names.length; index += 1) {
    const descriptor = create(null) as PropertyDescriptor;
    descriptor.value = snapshot[names[index]!];
    descriptor.writable = true;
    descriptor.enumerable = true;
    descriptor.configurable = true;
    descriptors[names[index]!] = descriptor;
  }
  const old = keys(entry);
  for (let index = 0; index < old.length; index += 1) delete entry[old[index]!];
  // Data properties, so an inherited setter (notably __proto__) is never called.
  for (let index = 0; index < names.length; index += 1)
    defineProperty(entry, names[index]!, descriptors[names[index]!]!);
}
