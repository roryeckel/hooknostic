import type { Effect, HookEvent } from "@hooknostic/sdk";

/*
 * What the in-place rewrite (writeRewrite) relies on, and what upholds each:
 *
 * I1. It writes into the object the host handed the callback, which is the
 *     one the host runs: the shim reads the slot once (`entry`), and before
 *     writing reads it again and refuses if it no longer holds `entry`.
 * I2. That object is an ordinary object: the decoders clone the very `entry`
 *     with the clone captured here, which a proxy fails; dispatch refuses a
 *     rewrite unless both it and the replacement are writable (below); and
 *     the write checks isOrdinaryRecord on it and on its copy of the
 *     replacement again.
 * I3. An ordinary object has no internal slots: isOrdinaryRecord refuses an
 *     array, a buffer view, and each brand structuredClone can produce (Date,
 *     RegExp, Map, Set, Error, the primitive wrappers, ArrayBuffer,
 *     SharedArrayBuffer, Blob and File where present), by brand checks taken
 *     here, never by prototype or Symbol.toStringTag. At dispatch,
 *     clonesAsOrdinary is the backstop for a brand no check names (an Error
 *     where the runtime has no Error.isError), since the clone makes an
 *     ordinary object only from an ordinary object. Internal slots never
 *     change, so that still holds at the write; the prototype can, and is
 *     checked again there.
 * I4. No hook code runs between the last check and the end of the write.
 *     Everything that can run it comes first: copying the replacement (its
 *     getters) and rereading the slot (a getter there). After that the write
 *     reads `entry` only through prototype, extensibility, brand and
 *     descriptor queries, which do not call into an ordinary object, and
 *     calls only the built-ins captured below, when the shim loaded, so a
 *     hook that replaces one later cannot run there.
 * I5. Nothing the write reads can be supplied by a polluted prototype: keys
 *     are walked by index (no array method or iterator), descriptors have no
 *     prototype, and the replacement written is the shim's own copy, with own
 *     data properties only.
 * I6. Every check precedes every change: the input takes new keys, every own
 *     key can be removed, and every descriptor is built, before the first
 *     key is deleted. Deleting and defining data properties on an ordinary
 *     object call no getter or setter, and cannot fail once those hold.
 *
 * A failed check throws before anything changes, for the callback's guard to
 * report as an internal error. Tampering before the shim loads (the plugin's
 * own top-level code runs first) is out of reach of the capture.
 */

const { create, defineProperty, getOwnPropertyDescriptor, getPrototypeOf, isExtensible, keys } = Object;
const objectPrototype = Object.prototype;
const { apply, ownKeys } = Reflect;
const { isArray } = Array;
const { isView } = ArrayBuffer;

/** The structured clone the decoders and the write use, as it was when the shim loaded. */
export const clone: <T>(value: T) => T = structuredClone.bind(globalThis);

/** Error.isError where the runtime has it; the clone backstop covers an Error where it does not. */
const isError = (Error as unknown as { isError?: (value: unknown) => boolean }).isError;

/**
 * Brand checks: each throws unless its argument has that internal slot, and
 * none calls into its argument. Built from the built-ins as they were when
 * the shim loaded.
 */
const brands: ((value: object) => unknown)[] = (() => {
  const checks: ((value: object) => unknown)[] = [];
  const getter = (owner: { prototype: object } | undefined, name: string) => {
    const get = owner === undefined ? undefined : getOwnPropertyDescriptor(owner.prototype, name)?.get;
    if (get !== undefined) checks.push((value) => apply(get, value, []));
  };
  const method = (owner: { prototype: object } | undefined, name: string, args: unknown[] = []) => {
    const fn = owner === undefined ? undefined : (owner.prototype as Record<string, unknown>)[name];
    if (typeof fn === "function") checks.push((value) => apply(fn, value, args));
  };
  const present = <T>(name: string) => (globalThis as Record<string, unknown>)[name] as T | undefined;
  method(Date, "getTime");
  getter(RegExp, "source");
  getter(Map, "size");
  getter(Set, "size");
  method(WeakMap, "has", [undefined]);
  method(WeakSet, "has", [undefined]);
  getter(ArrayBuffer, "byteLength");
  getter(present<{ prototype: object }>("SharedArrayBuffer"), "byteLength");
  method(Boolean, "valueOf");
  method(Number, "valueOf");
  method(String, "valueOf");
  method(present<{ prototype: object }>("BigInt"), "valueOf");
  method(Symbol, "valueOf");
  // File extends Blob, so this checks both.
  getter(present<{ prototype: object }>("Blob"), "size");
  return checks;
})();

/**
 * An ordinary object with the plain prototype or none and no internal slots:
 * what a tool input is, and all a rewrite can be (I3). Calls into nothing.
 */
export function isOrdinaryRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object") return false;
  const prototype: unknown = getPrototypeOf(value);
  if (prototype !== objectPrototype && prototype !== null) return false;
  if (isArray(value) || isView(value)) return false;
  if (isError !== undefined && isError(value)) return false;
  for (let index = 0; index < brands.length; index += 1) {
    try {
      brands[index]!(value);
      return false;
    } catch {
      // Not this brand.
    }
  }
  return true;
}

/**
 * Whether a structured clone of `value` is an ordinary object, which the
 * clone makes only from an ordinary object without internal slots: the
 * backstop for a brand no check above names. Cloning can run getters on
 * `value`, so this comes before any check the write relies on.
 */
export function clonesAsOrdinary(value: unknown): boolean {
  let copy: unknown;
  try {
    copy = clone(value);
  } catch {
    return false;
  }
  return isOrdinaryRecord(copy);
}

/** Writable in place: an ordinary object, by its brands and by its clone. */
const writable = (value: unknown): boolean => isOrdinaryRecord(value) && clonesAsOrdinary(value);

/**
 * Payload constraints that apply with or without a live call, in both
 * families. Both shims write a replacement into the tool input object the
 * host handed over, in place (v1 ignores a reassigned one, verified on
 * 1.18.18), and only an ordinary object can be written that way: an array
 * would leave it "0" keys, and anything else has no keys to write.
 */
export function validateOpenCodeEffect(effect: Effect): string | undefined {
  if (effect.kind === "replaceInput" && !writable(effect.input)) {
    return "OpenCode cannot apply a replacement that is not a plain object";
  }
  return undefined;
}

/**
 * The same, against the tool input the replacement would be written into,
 * which must be an ordinary object too. Only a rewrite is checked: any other
 * effect is accepted without looking at the input.
 */
export function validateOpenCodeRewrite(effect: Effect, input: unknown): string | undefined {
  if (effect.kind !== "replaceInput") return undefined;
  if (!writable(input)) {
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
 * callback (`entry`), in place, upholding I1 to I6 above. A failure throws,
 * for the callback's guard to report as an internal error, and leaves the
 * input whole.
 */
export function writeRewrite(entry: unknown, readSlot: () => unknown, replacement: unknown): void {
  // What can run hook code, first (I4): copying the replacement, and
  // rereading the slot.
  const snapshot: unknown = clone(replacement);
  const current = readSlot();
  // From here to the end, nothing runs hook code or reads a prototype a hook
  // can pollute.
  if (current !== entry) throw new Error("the tool input was replaced after the hooks were given it");
  if (!isOrdinaryRecord(entry) || !isOrdinaryRecord(snapshot))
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
