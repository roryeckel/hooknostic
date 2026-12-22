/**
 * Canonical JSON values.
 *
 * Effect payloads that cross the native wire boundary (`replaceInput`,
 * `replaceOutput`) must be JSON values: every harness protocol is JSON, and
 * anything else is silently dropped (`undefined`, functions, symbols), throws
 * (`bigint`, cycles), or changes type (`Date`, `Map`, class instances) on the
 * way out. The dispatcher rejects non-JSON payloads as HN401 instead.
 */
import type { SlotCheck } from "./slots.js";
import { RUNTIME_SLOT_CHECKS } from "./slots.js";

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };

/**
 * The one value a walk throws, and only after recording where it stopped.
 * A catch compares what was thrown to it by identity and asks nothing else:
 * a Proxy, or a revoked one, can throw from any question asked of it,
 * `instanceof` included.
 */
const STOP = new Error("not a canonical JSON value");

/** Ends the walk at `path`: records it, then throws `STOP`. */
type Stop = (path: string) => never;

/** Whether `current` has an internal slot one of this runtime's slot checks tells (slots.ts). */
function hasSlot(current: object, checks: readonly SlotCheck[]): boolean {
  for (let index = 0; index < checks.length; index += 1) if (checks[index]!(current)) return true;
  return false;
}

function isPlainPrototype(prototype: unknown): prototype is object | null {
  return prototype === Object.prototype || prototype === null;
}

/**
 * Whether an object on the chain from `prototype` up has an own `toJSON`,
 * which JSON.stringify would invoke instead of visiting the data fields.
 * `prototype` is one `inspect` already validated (`Array.prototype`,
 * `Object.prototype` or null), so this walks the chain the copy will have.
 * Each link is observed once: its `toJSON` descriptor, then its prototype.
 * `origin` seeds the visited set, so the object being inspected is never
 * observed again, and a chain that comes back on itself is refused.
 */
function inheritsToJson(prototype: object | null, origin: object): boolean {
  const seen = new Set<object>([origin]);
  for (let link = prototype; link !== null; link = Object.getPrototypeOf(link) as object | null) {
    if (seen.has(link)) return true;
    seen.add(link);
    if (Object.getOwnPropertyDescriptor(link, "toJSON") !== undefined) return true;
  }
  return false;
}

/** A data descriptor's value, or undefined for an accessor or a missing property. */
function dataValue(descriptor: PropertyDescriptor | undefined): { value: unknown } | undefined {
  return descriptor !== undefined && "value" in descriptor ? { value: descriptor.value as unknown } : undefined;
}

/** One object's children, read by the rules below: [key, value] in JSON order. */
interface Inspected {
  array: boolean;
  prototype: object | null;
  children: [string, unknown][];
}

// A fixture key can itself contain dots, brackets or even be empty.
function reportedField(path: string, key: string): string {
  return /^[a-zA-Z_$][\w$]*$/.test(key) ? `${path}.${key}` : `${path}[${JSON.stringify(key)}]`;
}

/**
 * Read one object by the JSON-value rules.
 *
 * Observations, each made at most once per object, and nothing else:
 * 1. `Reflect.ownKeys(current)`: its own keys.
 * 2. `Object.getPrototypeOf(current)`: its prototype.
 * 3. `Array.isArray(current)`: not a trap (a Proxy answers from its target).
 * 4. For an array, the descriptor of `length` and of each index below it,
 *    which rule (b) makes exactly the other keys; for an object, the
 *    descriptor of each key from 1. Each key is looked up once.
 * 5. Above `current`, the chain of the prototype from 2, once validated:
 *    each link's `toJSON` descriptor and prototype, once (`inheritsToJson`,
 *    which never observes `current` again).
 * 6. For an object, which internal slots it has (`hasSlot`): engine type
 *    checks taken at load (slots.ts), which read no property, run no trap
 *    and throw nothing.
 * Everything below is derived from those observations, and the copy is
 * built only from them: its prototype is the validated prototype from 2,
 * whose chain 5 checked, and its values come from the data descriptors of 4.
 *
 * The rules:
 * (a) the prototype is exactly the one the copy gets: `Array.prototype` for
 *     an array, `Object.prototype` or null for an object, so no subclass,
 *     null-prototype or foreign-prototype array, and no class instance;
 * (b) an array has exactly its indices and `length` as own keys: no hole
 *     (which would read an inherited element) and no extra property, which
 *     JSON drops;
 * (c) an object has only enumerable string keys, which JSON drops otherwise,
 *     and no own `toJSON`, refused by its key without a lookup (except
 *     when reading opaque JSON data from the wire, see copyReportedObject);
 * (d) nothing on the validated prototype's chain has a `toJSON`;
 * (e) every element and property is a data property: an accessor is refused
 *     without being called, and no getter or `get` trap ever runs;
 * (f) an object the engine or the host made with state no own property
 *     shows is refused, whatever its prototype, where the runtime can tell:
 *     behind a plain prototype it would pass (a) to (e), and its copy would
 *     be a record of its own enumerable data, not of that state (a typed
 *     array's elements as keys, a Date, Map or Blob as an empty record).
 *     What is refused depends on the runtime and on how (slots.ts; per kind
 *     and runtime in .capture/sdk-slot-checks, observed 2026-12-10 on Node
 *     22.22.2 and 24.23.0 and Bun 1.3.14, 1.4.2 and 1.4.4, each kind with
 *     Object.prototype and with null):
 *     - Refused on every one of them by checks that do not depend on Bun's
 *       engine-class self-check (`ArrayBuffer.isView`, `node:util`, rules (c)
 *       and (e)): a typed array (a Buffer too) or DataView, an ArrayBuffer
 *       or SharedArrayBuffer, a Boolean, Number or String wrapper, a Date,
 *       RegExp, Map, Set, WeakMap or WeakSet, a Map or Set iterator, a
 *       generator or async generator, a Promise, an Error, and an Event;
 *       and a BigInt or Symbol wrapper everywhere but Bun 1.3.14.
 *     - Refused on Node by those checks (mostly by the symbol-keyed own
 *       properties Node gives them), and on Bun only by the engine-class
 *       check: a Blob, File, ReadableStream, WritableStream or
 *       TransformStream, an AbortSignal, EventTarget, TextEncoder,
 *       TextDecoder, DOMException, MessageChannel, MessagePort or
 *       BroadcastChannel; and a Request, Response or FormData on Node
 *       22.22.2 (not detected on Node 24.23.0).
 *     - Refused on Bun only by the engine-class check, and not detected on
 *       Node: a URL, URLSearchParams, Headers, AbortController, WeakRef,
 *       FinalizationRegistry, array or string iterator, or WebAssembly
 *       object; and, on Bun 1.3.14, a BigInt or Symbol wrapper.
 *     - Every refusal on Bun by the engine-class check, in the two tiers
 *       above, holds only while that check passes its load-time check, and
 *       only for the class names its committed list holds. If the check
 *       fails or is missing, or a Bun build names one of these kinds
 *       differently, they are accepted on that build, as their own
 *       enumerable data.
 *     - On a Bun build not observed here, the engine-class check uses the
 *       union of the observed builds' lists, and only once it has passed its
 *       load-time check there; a class name on no list refuses nothing, so a
 *       kind that build names differently is accepted until it is observed
 *       and listed.
 *     - Not detected on any runtime where tested: the Intl kinds tested
 *       (Intl.DateTimeFormat, NumberFormat, Collator, PluralRules,
 *       RelativeTimeFormat, ListFormat, Locale, Segmenter and DisplayNames),
 *       which Bun names Object. Temporal.Instant was tested only where the
 *       runtime has it, Bun 1.4.2 and 1.4.4, and is not detected there.
 *     For anything not refused, the copy, and so what an adapter writes, is
 *     only the object's own enumerable data properties, each a JSON value by
 *     these same rules.
 */
function inspect(current: object, path: string, stop: Stop, checks: readonly SlotCheck[], wire: boolean): Inspected {
  const keys = Reflect.ownKeys(current);
  const prototype = Object.getPrototypeOf(current) as object | null;
  const array = Array.isArray(current);
  if (array ? prototype !== Array.prototype : !isPlainPrototype(prototype)) return stop(path);
  if (!array && hasSlot(current, checks)) return stop(path);
  if (inheritsToJson(prototype, current)) return stop(path);
  if (array) {
    // "length" is one of the keys, so this is its one look.
    const length = dataValue(Object.getOwnPropertyDescriptor(current, "length"))?.value;
    if (typeof length !== "number" || keys.length !== length + 1) return stop(path); // sparse or extra fields
    for (const key of keys) {
      if (key === "length") continue;
      if (typeof key !== "string") return stop(path);
      const index = Number(key);
      if (!Number.isInteger(index) || index < 0 || index >= length || String(index) !== key) return stop(path);
    }
    const children: [string, unknown][] = [];
    for (let index = 0; index < length; index += 1) {
      const item = dataValue(Object.getOwnPropertyDescriptor(current, String(index)));
      if (item === undefined) return stop(`${path}[${index}]`);
      children.push([String(index), item.value]);
    }
    return { array: true, prototype, children };
  }
  const descriptors: [string, PropertyDescriptor][] = [];
  for (const key of keys) {
    if (typeof key !== "string" || (!wire && key === "toJSON")) return stop(path);
    const descriptor = Object.getOwnPropertyDescriptor(current, key);
    if (descriptor?.enumerable !== true) return stop(wire ? reportedField(path, key) : path);
    descriptors.push([key, descriptor]);
  }
  const children: [string, unknown][] = [];
  for (const [key, descriptor] of descriptors) {
    const property = dataValue(descriptor);
    if (property === undefined) return stop(wire ? reportedField(path, key) : `${path}.${key}`);
    children.push([key, property.value]);
  }
  return { array: false, prototype, children };
}

/**
 * Walk a value by the canonical JSON rules and, with `copy`, build a copy of
 * exactly what was walked. The check and the copy are one walk, so a copy
 * never holds a value the check did not see. The copy is built from what
 * `inspect` observed and nothing else: an array's copy is a plain array,
 * whose prototype is the `Array.prototype` that `inspect` required, and an
 * object's copy is created from the prototype `inspect` validated, so the
 * copy's prototype chain is the one whose `toJSON` was checked. Throws only
 * `STOP`, after recording in `state` the path where the walk stopped.
 */
function walk(
  value: unknown,
  copy: { freeze: boolean } | undefined,
  state: { stoppedAt?: string },
  checks: readonly SlotCheck[],
): unknown {
  const stop: Stop = (path) => {
    state.stoppedAt = path;
    throw STOP;
  };
  const ancestors = new Set<object>();
  const visit = (current: unknown, path: string): unknown => {
    switch (typeof current) {
      case "string":
      case "boolean":
        return current;
      case "number":
        return Number.isFinite(current) ? current : stop(path);
      case "object":
        break;
      default:
        return stop(path); // undefined, function, symbol, bigint
    }
    if (current === null) return null;
    if (ancestors.has(current)) return stop(path); // cycle
    try {
      const inspected = inspect(current, path, stop, checks, false);
      ancestors.add(current);
      const childPath = (key: string) => (inspected.array ? `${path}[${key}]` : `${path}.${key}`);
      let result: unknown;
      if (copy === undefined) {
        for (const [key, child] of inspected.children) visit(child, childPath(key));
      } else if (inspected.array) {
        result = inspected.children.map(([key, child]) => visit(child, childPath(key)));
      } else {
        const record = Object.create(inspected.prototype) as Record<string, unknown>;
        for (const [key, child] of inspected.children) {
          // Defined, not assigned: an own "__proto__" key stays a data property.
          Object.defineProperty(record, key, {
            value: visit(child, childPath(key)),
            writable: true,
            enumerable: true,
            configurable: true,
          });
        }
        result = record;
      }
      ancestors.delete(current);
      return copy?.freeze === true ? Object.freeze(result) : result;
    } catch (error) {
      // A walk that already stopped deeper keeps that path. Anything else
      // thrown here, such as a Proxy trap throwing, cannot be proven JSON-safe
      // either, so it stops the walk at this object. Only identity is tested:
      // asking a thrown value anything could throw again.
      if (error === STOP) throw STOP;
      return stop(path);
    }
  };
  return visit(value, "$");
}

/**
 * Opaque objects read from a protocol, never replacement payloads. An own
 * `toJSON` here is data like `__proto__`; it still cannot be a method or
 * accessor. Detach before freezing so the raw event stays untouched. Unlike
 * outgoing replacements these values model incoming data. Walk them
 * iteratively: a deep argument must not cost a guard its MCP profile
 * just because it exceeds the JS recursion limit.
 * @internal
 */
export function copyReportedObject(
  value: unknown,
  state: { stoppedAt?: string },
  numbers: "finite" | "decoded",
): Readonly<Record<string, unknown>> | undefined {
  let path = "$";
  try {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return;
    const stop: Stop = (at) => {
      path = at;
      throw STOP;
    };
    const ancestors = new Set<object>();
    const stack: { source: object; copy: object; children: Inspected["children"]; next: number; path: string }[] = [];
    const enter = (source: object) => {
      if (ancestors.has(source)) return stop(path);
      const { array, prototype, children } = inspect(source, path, stop, RUNTIME_SLOT_CHECKS, true);
      const copy: object = array ? [] : Object.create(prototype);
      ancestors.add(source);
      stack.push({ source, copy, children, next: 0, path });
      return copy;
    };
    const result = enter(value);
    while (stack.length) {
      const frame = stack[stack.length - 1]!;
      const entry = frame.children[frame.next++];
      if (!entry) {
        Object.freeze(frame.copy);
        ancestors.delete(frame.source);
        stack.pop();
        continue;
      }
      const [key, child] = entry;
      path = Array.isArray(frame.copy) ? `${frame.path}[${key}]` : reportedField(frame.path, key);
      let item = child;
      if (child !== null && typeof child === "object") item = enter(child);
      else if (typeof child === "number") {
        // JSON.parse("1e309") gives Infinity, but no JSON number yields NaN.
        // Object fixtures have no source text and must start with finite numbers.
        if (numbers === "finite" ? !Number.isFinite(child) : Number.isNaN(child)) return stop(path);
      } else if (child !== null && typeof child !== "string" && typeof child !== "boolean") return stop(path);
      // A literal "__proto__" is data. Define indices as well as object
      // fields so an inherited setter cannot intercept a copied value.
      Object.defineProperty(frame.copy, key, { value: item, enumerable: true });
    }
    return result as Readonly<Record<string, unknown>>;
  } catch {
    state.stoppedAt = path;
    return undefined;
  }
}

/**
 * Locate the first value that is not a canonical JSON value (null, boolean,
 * finite number, string, array, plain object — acyclic, data properties only).
 * Returns a path such as `$`, `$.tool.args[2]` or `undefined` when the whole
 * value is JSON. Observes each object's keys, prototype and own descriptors
 * once: no getter runs. Never throws, whatever a Proxy trap does.
 */
export function findNonJsonPath(value: unknown): string | undefined {
  return findNonJsonPathWithSlotChecks(value, RUNTIME_SLOT_CHECKS);
}

/**
 * `findNonJsonPath` with the given slot checks in place of this runtime's
 * own, for every object the walk visits. Not part of the SDK's public API
 * (index.ts re-exports this module by name, without it): .capture/sdk-slot-checks
 * uses it to judge a value with Bun's engine-class check left out.
 *
 * @internal
 */
export function findNonJsonPathWithSlotChecks(value: unknown, checks: readonly SlotCheck[]): string | undefined {
  const state: { stoppedAt?: string } = {};
  try {
    walk(value, undefined, state, checks);
    return undefined;
  } catch {
    // Only STOP leaves a walk; the thrown value is not inspected regardless.
    return state.stoppedAt ?? "$";
  }
}

/** True when `value` survives JSON serialization unchanged. */
export function isJsonValue(value: unknown): value is JsonValue {
  return findNonJsonPath(value) === undefined;
}

/**
 * A deep copy of a canonical JSON value, checked and copied in one walk by
 * the rules `findNonJsonPath` applies, so the copy holds exactly the values
 * the check saw, and `findNonJsonPath` accepts the copy. Each object's keys,
 * prototype and own descriptors are observed once, and values come from the
 * descriptors: no getter and no Proxy `get` trap runs, so a Proxy cannot pass
 * the check with one answer and hand the copy another.
 *
 * Every value is kept as it is, which a JSON round trip would not do: -0
 * stays -0, an object keeps its prototype (`Object.prototype` or null), and an
 * own `__proto__` key stays a data property. An array must have
 * `Array.prototype`, which its copy has too, so the copy's prototype chain is
 * always the one validated. With `freeze`, the copy is immutable all the way
 * down.
 *
 * Throws a TypeError naming the first path that is not a canonical JSON
 * value, whatever a Proxy trap threw on the way.
 */
export function copyJsonValue(value: unknown, options: { freeze: boolean }): unknown {
  const state: { stoppedAt?: string } = {};
  try {
    return walk(value, options, state, RUNTIME_SLOT_CHECKS);
  } catch {
    // Only STOP leaves a walk; the thrown value is not inspected regardless.
    throw new TypeError(
      `not a JSON value at ${state.stoppedAt ?? "$"}: only null, booleans, finite numbers, strings, arrays and ` +
        `plain objects with enumerable data properties are allowed`,
    );
  }
}
