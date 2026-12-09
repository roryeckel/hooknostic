/**
 * A deep, structural copy of a replacement payload (`replaceInput`,
 * `replaceOutput`, and the input an `updateShell` lowers to).
 *
 * It keeps every value the SDK's JSON-value check accepts exactly as it is:
 * null, booleans, strings, finite numbers with -0 included, arrays, and plain
 * objects with their prototype, `Object.prototype` or null, and own
 * `__proto__` keys as data. A JSON round trip would not: it turns -0 into 0
 * and gives a null-prototype object `Object.prototype`. Command-hook adapters
 * serialize the payload anyway, but pi and OpenCode hand it to their harness
 * as live JavaScript arguments, so the copy must not change a value.
 *
 * Each array element and own enumerable property is read once, in the order
 * JSON.stringify reads them, so a Proxy cannot answer this copy one way and a
 * later reader another. The SDK checked the hook's value by its property
 * descriptors, and a Proxy can describe one value and return another, so what
 * this read returns is checked again: anything that is not such a value
 * (undefined, a function, a symbol, a bigint, a non-finite number, a class
 * instance, a cycle) throws.
 *
 * With `freeze`, the copy is immutable all the way down: dispatch's one
 * snapshot of a payload, which later hooks see, the target validates and the
 * adapter emits (ADR-0003, 2026-12-09 amendment). Without it, the copy is a
 * payload for a harness to own and write into.
 */
export function copyPayload(value: unknown, options: { freeze: boolean }): unknown {
  const ancestors = new Set<object>();
  const copy = (current: unknown, path: string): unknown => {
    switch (typeof current) {
      case "string":
      case "boolean":
        return current;
      case "number":
        if (!Number.isFinite(current)) throw new Error(`${path} is ${String(current)}, not a finite number`);
        return current;
      case "object":
        break;
      default:
        throw new Error(`${path} is ${typeof current}, not a JSON value`);
    }
    if (current === null) return null;
    if (ancestors.has(current)) throw new Error(`${path} refers back to an enclosing value`);
    ancestors.add(current);
    let result: unknown[] | Record<string, unknown>;
    if (Array.isArray(current)) {
      const source = current as unknown[];
      const length = source.length;
      const items: unknown[] = [];
      for (let index = 0; index < length; index += 1) items.push(copy(source[index], `${path}[${index}]`));
      result = items;
    } else {
      const prototype = Object.getPrototypeOf(current) as unknown;
      if (prototype !== Object.prototype && prototype !== null) throw new Error(`${path} is not a plain object`);
      const source = current as Record<string, unknown>;
      const record = Object.create(prototype as object | null) as Record<string, unknown>;
      for (const key of Object.keys(source)) {
        // Defined, not assigned: an own "__proto__" key stays a data property.
        Object.defineProperty(record, key, {
          value: copy(source[key], `${path}.${key}`),
          writable: true,
          enumerable: true,
          configurable: true,
        });
      }
      result = record;
    }
    ancestors.delete(current);
    return options.freeze ? Object.freeze(result) : result;
  };
  return copy(value, "$");
}
