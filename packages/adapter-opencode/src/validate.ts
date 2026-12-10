import type { Effect, HookEvent } from "@hooknostic/sdk";

/*
 * Rewriting OpenCode's tool input in place: the threat model.
 *
 * Both shims write a replacement into the tool input object the host handed
 * the callback, since OpenCode runs that object (v1 ignores a reassigned one,
 * verified on 1.18.18). The write defends against:
 *
 * - any value a hook returns as a replacement, of any type or shape: refused
 *   at dispatch with HN401 unless it is a plain record. Dispatch reads it
 *   once, by the shared JSON walk, which refuses anything else that is not
 *   a JSON value (an object with an internal slot behind a plain prototype
 *   included); this validator then refuses a JSON value that is not a
 *   record;
 * - a host input that is not the plain JSON-shaped record OpenCode produces
 *   for a tool call: refused at dispatch with HN401. This is a guarantee
 *   about the top-level record only, and needs no more: the write deletes
 *   the input's own keys and defines the copy's, so nested host values are
 *   dropped whole and never written into;
 * - a later hook replacing the slot, or the event's input (the input the
 *   hooks hold), through ordinary means: the write notices, and writes
 *   nothing.
 *
 * It does not defend against in-process code that tampers with built-ins,
 * prototypes or host objects, or defines accessors or proxies on the live
 * input: such code can rewrite the tool's arguments directly, so defending
 * against it adds no safety to an adapter that fails open. Host-backed
 * objects (a prototype-swapped process.env, an AbortController) are never a
 * tool input OpenCode passes. Where the shim notices tampering, it fails
 * open with a report (an internal error), and never claims a rewrite it did
 * not make. The cheap defences against it that run no user code stay:
 * built-ins taken when the shim loads, keys walked by index, descriptors
 * without a prototype.
 *
 * What the write relies on, and what upholds it:
 *
 * W1. It writes into the object the host handed the callback, the rewrite the
 *     hooks last accepted: the shim reads the slot once (`entry`), the decoder
 *     clones that very object (a proxy fails the clone), and the write reads
 *     the slot again and refuses if it no longer holds `entry`, or if the
 *     input the hooks hold is no longer the accepted rewrite.
 * W2. `entry` is a plain record: its prototype is Object.prototype or null,
 *     it is no array and no buffer view, it takes new keys, and every own key
 *     is a configurable data property. These checks call nothing a hook can
 *     reach: the built-ins were taken below, when the shim loaded.
 * W3. The replacement is dispatch's own copy of the rewrite it accepted last,
 *     read once from the hook's value and frozen (ADR-0003, 2026-12-09 amendment):
 *     the same object the hooks hold as the event's input and the one the
 *     dispatch check judged. The write copies it again, unfrozen, so the host
 *     can write into the arguments it runs, and never reads the hook's own
 *     value. That copy is a plain record of own data properties; its
 *     descriptors are built, without a prototype, before the last check.
 * W4. Hook code that can run during the write (one put on the slot or on the
 *     event's input) runs before the last check; from there to the end of the
 *     write nothing calls into user code.
 * W5. Every check precedes every change, and the write deletes exactly the
 *     own keys it checked, symbols and non-enumerable ones included, then
 *     defines the copy's: once the checks hold, neither can fail on a plain
 *     record, so the input ends as the replacement, never half written.
 */

const { create, defineProperty, getOwnPropertyDescriptor, getPrototypeOf, hasOwn, isExtensible } = Object;
const objectPrototype = Object.prototype;
const { ownKeys } = Reflect;
const { isArray } = Array;
const { isView } = ArrayBuffer;

/** The structured clone the decoders and the write use, as it was when the shim loaded. */
export const clone: <T>(value: T) => T = structuredClone.bind(globalThis);

/**
 * A record with the plain prototype or none, and no array or buffer view:
 * the shape OpenCode gives a tool input, and all a rewrite can be (W2). Calls
 * no user code on an ordinary object.
 */
export function isPlainRecord(value: unknown): value is Record<PropertyKey, unknown> {
  if (value === null || typeof value !== "object" || isArray(value) || isView(value)) return false;
  const prototype: unknown = getPrototypeOf(value);
  return prototype === objectPrototype || prototype === null;
}

/**
 * Payload constraints that apply with or without a live call, in both
 * families: only a plain record can be written in place. An array would
 * leave the input "0" keys, and anything else has no keys to write.
 *
 * `effect.input` is dispatch's frozen copy, never the hook's own value: the
 * shared JSON walk has already refused, as HN401, anything that is not a JSON
 * value, an object with an internal slot (a typed array, a Date, a Map) behind
 * a plain prototype included. So the copy is made of plain records and arrays
 * all the way down, and this needs only its top-level shape.
 */
export function validateOpenCodeEffect(effect: Effect): string | undefined {
  if (effect.kind === "replaceInput" && !isPlainRecord(effect.input)) {
    return "OpenCode cannot apply a replacement that is not a plain object";
  }
  return undefined;
}

/**
 * The same, against the tool input the replacement would be written into,
 * which must be a plain record too. Only a rewrite is checked: any other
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
 * callback (`entry`), in place, upholding W1 to W5 above. `replacement` is
 * the rewrite dispatch accepted last, and `readHooksInput` reads the input
 * the hooks hold now (the event's `tool.input`), which dispatch set to that
 * very object. `copy` makes the unfrozen copy that is written (W3): each
 * family keeps the copy it used before the write moved here (v1 the SDK's
 * structural copy, which keeps -0 and null prototypes; v2 the structured
 * clone). A failure throws, for the callback's guard to report as an
 * internal error, and leaves the input as it was.
 */
export function writeRewrite(
  entry: unknown,
  readSlot: () => unknown,
  replacement: unknown,
  readHooksInput: () => unknown,
  copy: (value: unknown) => unknown,
): void {
  const unwritable = (why: string) => new Error(`the tool input cannot be rewritten in place: ${why}`);
  // What can run hook code, first (W4): rereading the slot and reading the
  // input the hooks hold. Copying dispatch's frozen data copy runs none.
  const snapshot: unknown = copy(replacement);
  const current = readSlot();
  const held = readHooksInput();
  // The copy's descriptors, from its own data properties (W3).
  if (!isPlainRecord(snapshot)) throw new Error("the rewritten tool input could not be written in place");
  const names = ownKeys(snapshot);
  const descriptors = create(null) as Record<PropertyKey, PropertyDescriptor>;
  for (let index = 0; index < names.length; index += 1) {
    const own = getOwnPropertyDescriptor(snapshot, names[index]!);
    if (own === undefined || !hasOwn(own, "value"))
      throw new Error("the rewritten tool input could not be written in place");
    const descriptor = create(null) as PropertyDescriptor;
    descriptor.value = own.value;
    descriptor.writable = true;
    descriptor.enumerable = true;
    descriptor.configurable = true;
    descriptors[names[index]!] = descriptor;
  }
  // The last checks (W1, W2); from here nothing calls into user code (W4).
  if (current !== entry) throw new Error("the tool input was replaced after the hooks were given it");
  if (held !== replacement) throw new Error("the hooks' tool input was replaced after the rewrite was accepted");
  if (!isPlainRecord(entry)) throw new Error("the rewritten tool input could not be written in place");
  if (!isExtensible(entry)) throw unwritable("it takes no new keys, or a key cannot be removed");
  const old = ownKeys(entry);
  for (let index = 0; index < old.length; index += 1) {
    const own = getOwnPropertyDescriptor(entry, old[index]!);
    if (own === undefined || own.configurable !== true)
      throw unwritable("it takes no new keys, or a key cannot be removed");
    if (!hasOwn(own, "value")) throw unwritable("a key is not a data property");
  }
  // The write (W5): exactly the keys checked go, then the copy's arrive.
  for (let index = 0; index < old.length; index += 1) delete entry[old[index]!];
  for (let index = 0; index < names.length; index += 1)
    defineProperty(entry, names[index]!, descriptors[names[index]!]!);
}
