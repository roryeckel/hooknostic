// What refuses a value when Bun's engine-class check is left out of the walk
// entirely, at every depth: used by probe.mjs, and tested by
// packages/sdk/src/slots-probe.test.ts.

/**
 * Null when the SDK's walk, run without the engine-class check for every
 * object it visits (`findPathWithoutEngine`), accepts `value`; otherwise the
 * reason it refuses it: rule (a), `ArrayBuffer.isView`, a `node:util`
 * predicate, an own key rules (c) or (e) refuse, or a nested value refused at
 * a deeper path. The verdict is that walk's alone; the label only names what
 * stopped it.
 *
 * `findPath` is the walk with every check, as the SDK runs it. It decides
 * nothing here: it is asked only to confirm that what the engine-free walk
 * refuses, the full walk refuses too, and a contradiction throws.
 */
export function refusedWithoutEngineBy(value, { findPath, findPathWithoutEngine, types, present }) {
  const path = findPathWithoutEngine(value);
  if (path === undefined) return null;
  if (findPath(value) === undefined)
    throw new Error(`refused at ${path} without the engine-class check, but accepted with it`);
  if (path === "$") {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null && !Array.isArray(value)) return "rule (a)";
    if (ArrayBuffer.isView(value)) return "ArrayBuffer.isView";
    const predicate = present.find((name) => types[name](value));
    if (predicate !== undefined) return `node:util ${predicate}`;
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key === "symbol") return `rule (c): own symbol key ${key.toString()}`;
      if (key === "toJSON") return "rule (c): own toJSON";
      if (Object.getOwnPropertyDescriptor(value, key)?.enumerable !== true)
        return `rule (c): own non-enumerable key ${key}`;
    }
    return "refused at $";
  }
  const key = /^\$\.([^.[]+)$/.exec(path)?.[1];
  if (key !== undefined) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (descriptor !== undefined && !("value" in descriptor)) return `rule (e): own accessor ${key}`;
  }
  return `nested value at ${path}`;
}
