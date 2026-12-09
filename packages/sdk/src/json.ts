/**
 * Canonical JSON values.
 *
 * Effect payloads that cross the native wire boundary (`replaceInput`,
 * `replaceOutput`) must be JSON values: every harness protocol is JSON, and
 * anything else is silently dropped (`undefined`, functions, symbols), throws
 * (`bigint`, cycles), or changes type (`Date`, `Map`, class instances) on the
 * way out. The dispatcher rejects non-JSON payloads as HN401 instead.
 */
export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };

/** The path of the first value that breaks the rules, thrown out of the walk. */
class NotJson {
  constructor(readonly path: string) {}
}

function isPlainPrototype(prototype: unknown): prototype is object | null {
  return prototype === Object.prototype || prototype === null;
}

/** JSON.stringify invokes toJSON before it visits an object's data fields. */
function hasToJson(value: object): boolean {
  let prototype: object | null = value;
  while (prototype !== null) {
    if (Object.getOwnPropertyDescriptor(prototype, "toJSON") !== undefined) return true;
    prototype = Object.getPrototypeOf(prototype) as object | null;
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

/**
 * Read one object by the JSON-value rules, each own property once and through
 * its own descriptor, so no getter and no Proxy `get` trap runs:
 *
 * - no `toJSON` anywhere on its prototype chain;
 * - an array has exactly its indices and `length` as own keys: no hole (which
 *   would read an inherited element) and no extra property, which JSON drops;
 * - an object has only enumerable string keys, which JSON drops otherwise, and
 *   the prototype `Object.prototype` or null;
 * - every element and property is a data property: an accessor is refused
 *   without being called.
 */
function inspect(current: object, path: string): Inspected {
  if (hasToJson(current)) throw new NotJson(path);
  const keys = Reflect.ownKeys(current);
  if (Array.isArray(current)) {
    const length = dataValue(Object.getOwnPropertyDescriptor(current, "length"))?.value;
    if (typeof length !== "number" || keys.length !== length + 1) throw new NotJson(path); // sparse or extra fields
    for (const key of keys) {
      if (key === "length") continue;
      if (typeof key !== "string") throw new NotJson(path);
      const index = Number(key);
      if (!Number.isInteger(index) || index < 0 || index >= length || String(index) !== key) throw new NotJson(path);
    }
    const children: [string, unknown][] = [];
    for (let index = 0; index < length; index += 1) {
      const item = dataValue(Object.getOwnPropertyDescriptor(current, String(index)));
      if (item === undefined) throw new NotJson(`${path}[${index}]`);
      children.push([String(index), item.value]);
    }
    return { array: true, prototype: null, children };
  }
  const descriptors: [string, PropertyDescriptor][] = [];
  for (const key of keys) {
    if (typeof key !== "string") throw new NotJson(path);
    const descriptor = Object.getOwnPropertyDescriptor(current, key);
    if (descriptor?.enumerable !== true) throw new NotJson(path);
    descriptors.push([key, descriptor]);
  }
  const prototype = Object.getPrototypeOf(current) as unknown;
  if (!isPlainPrototype(prototype)) throw new NotJson(path);
  const children: [string, unknown][] = [];
  for (const [key, descriptor] of descriptors) {
    const property = dataValue(descriptor);
    if (property === undefined) throw new NotJson(`${path}.${key}`);
    children.push([key, property.value]);
  }
  return { array: false, prototype, children };
}

/**
 * Walk a value by the canonical JSON rules and, with `copy`, build a copy of
 * exactly what was walked. The check and the copy are one walk, so a copy
 * never holds a value the check did not see. Throws `NotJson`.
 */
function walk(value: unknown, copy: { freeze: boolean } | undefined): unknown {
  const ancestors = new Set<object>();
  const visit = (current: unknown, path: string): unknown => {
    switch (typeof current) {
      case "string":
      case "boolean":
        return current;
      case "number":
        if (!Number.isFinite(current)) throw new NotJson(path);
        return current;
      case "object":
        break;
      default:
        throw new NotJson(path); // undefined, function, symbol, bigint
    }
    if (current === null) return null;
    if (ancestors.has(current)) throw new NotJson(path); // cycle
    let inspected: Inspected;
    try {
      inspected = inspect(current, path);
    } catch (error) {
      // Proxies can throw during inspection. They cannot be proven JSON-safe,
      // so they are rejected like any other non-JSON payload.
      if (error instanceof NotJson) throw error;
      throw new NotJson(path);
    }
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
  };
  return visit(value, "$");
}

/**
 * Locate the first value that is not a canonical JSON value (null, boolean,
 * finite number, string, array, plain object — acyclic, data properties only).
 * Returns a path such as `$`, `$.tool.args[2]` or `undefined` when the whole
 * value is JSON. Reads each property once, through its descriptor: no getter
 * runs.
 */
export function findNonJsonPath(value: unknown): string | undefined {
  try {
    walk(value, undefined);
    return undefined;
  } catch (error) {
    if (error instanceof NotJson) return error.path;
    throw error;
  }
}

/** True when `value` survives JSON serialization unchanged. */
export function isJsonValue(value: unknown): value is JsonValue {
  return findNonJsonPath(value) === undefined;
}

/**
 * A deep copy of a canonical JSON value, checked and copied in one walk by
 * the rules `findNonJsonPath` applies, so the copy holds exactly the values
 * the check saw. Each property is read once, through its own descriptor: no
 * getter and no Proxy `get` trap runs, so a Proxy cannot pass the check with
 * one value and hand the copy another.
 *
 * Every value is kept as it is, which a JSON round trip would not do: -0
 * stays -0, an object keeps its prototype (`Object.prototype` or null), and an
 * own `__proto__` key stays a data property. An array subclass is copied as a
 * plain array. With `freeze`, the copy is immutable all the way down.
 *
 * Throws when the value is not a canonical JSON value, naming the first path
 * that is not.
 */
export function copyJsonValue(value: unknown, options: { freeze: boolean }): unknown {
  try {
    return walk(value, options);
  } catch (error) {
    if (error instanceof NotJson) {
      throw new TypeError(
        `not a JSON value at ${error.path}: only null, booleans, finite numbers, strings, arrays and ` +
          `plain objects with enumerable data properties are allowed`,
      );
    }
    throw error;
  }
}
