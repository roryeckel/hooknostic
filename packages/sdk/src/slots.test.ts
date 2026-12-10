import { types } from "node:util";

import { describe, expect, it } from "vitest";

import type { SlotCheck, SlotRuntime } from "./slots.js";
import { RUNTIME_SLOT_CHECKS, slotChecksFor } from "./slots.js";

const tells = (checks: readonly SlotCheck[], value: object) => checks.some((check) => check(value));
const posed = (value: object, prototype: object | null) =>
  Object.assign(Object.setPrototypeOf(value, prototype) as object, { command: "x" });

// Every kind rule (f) advertises (json.ts), as .capture/sdk-slot-checks
// records it on each runtime.
const kinds: [string, () => object][] = [
  ["typed array", () => new Uint8Array(2)],
  ["DataView", () => new DataView(new ArrayBuffer(1))],
  ["ArrayBuffer", () => new ArrayBuffer(1)],
  ["SharedArrayBuffer", () => new SharedArrayBuffer(1)],
  ["Boolean wrapper", () => Object(false) as object],
  ["Number wrapper", () => Object(1) as object],
  ["String wrapper", () => Object("ab") as object],
  ["BigInt wrapper", () => Object(1n) as object],
  ["Symbol wrapper", () => Object(Symbol("x")) as object],
  ["Date", () => new Date(0)],
  ["RegExp", () => /x/],
  ["Map", () => new Map()],
  ["Set", () => new Set()],
  ["WeakMap", () => new WeakMap()],
  ["WeakSet", () => new WeakSet()],
  ["Map iterator", () => new Map().keys()],
  ["Set iterator", () => new Set().values()],
  ["generator", () => (function* () {})()],
  ["Promise", () => Promise.resolve(1)],
  ["Error", () => new Error("x")],
];
const plain = (): [string, object][] => [
  ["a plain record", { command: "x" }],
  ["a null-prototype record", posed({}, null)],
  ["a Proxy of a record", new Proxy({ command: "x" }, {})],
  ["an array", ["x"]],
];

describe("this runtime's slot checks", () => {
  it.each(kinds)("tell a %s, with its own prototype, Object.prototype or null", (_name, make) => {
    expect(tells(RUNTIME_SLOT_CHECKS, make())).toBe(true);
    expect(tells(RUNTIME_SLOT_CHECKS, posed(make(), Object.prototype))).toBe(true);
    expect(tells(RUNTIME_SLOT_CHECKS, posed(make(), null))).toBe(true);
  });

  it("tell nothing of a plain record, a Proxy or an array", () => {
    for (const [, value] of plain()) expect(tells(RUNTIME_SLOT_CHECKS, value)).toBe(false);
  });
});

// Bun 1.3.14's node:util, as observed (.capture/sdk-slot-checks): its
// isBoxedPrimitive, isBigIntObject and isSymbolObject tell a boxed BigInt or
// Symbol by its original structure, so not once its prototype changed.
const originalPrototype = (value: object) =>
  Object.getPrototypeOf(value) === (types.isBigIntObject(value) ? BigInt.prototype : Symbol.prototype);
const bun1314Types: Readonly<Record<string, unknown>> = {
  ...types,
  isBoxedPrimitive: (value: unknown) =>
    types.isBoxedPrimitive(value) &&
    (!(types.isBigIntObject(value) || types.isSymbolObject(value)) || originalPrototype(value as object)),
};
// Its bun:jsc describes an object in this form, naming the engine's class
// whatever the prototype; a Proxy is a ProxyObject.
const jscClass = (value: object) =>
  types.isProxy(value)
    ? "ProxyObject"
    : types.isBigIntObject(value)
      ? "BigInt"
      : types.isSymbolObject(value)
        ? "Symbol"
        : Array.isArray(value)
          ? "Array"
          : "Object";
const bun1314Jsc = (describeAs: (value: object) => string = jscClass) => ({
  jscDescribe: (value: object) =>
    `Object: 0x000002BF6106BD48 with butterfly 0x0000000000000000 (Structure 0x000002C0010089C0:[0x00000000010089C0/16812480, ${describeAs(value)}, (0/0, 0/0){}, NonArray, ChangePrototype]), StructureID: 16812480`,
});
const runtime = (overrides: Partial<SlotRuntime>): SlotRuntime => ({
  isView: ArrayBuffer.isView,
  types: bun1314Types,
  jsc: undefined,
  ...overrides,
});
const boxed: [string, () => object][] = [
  ["BigInt", () => Object(1n) as object],
  ["Symbol", () => Object(Symbol("x")) as object],
];

describe("slot checks on a runtime whose node:util misses a re-prototyped boxed BigInt or Symbol", () => {
  it.each(boxed)("tell a boxed %s through bun:jsc, with Object.prototype or null", (_name, make) => {
    const checks = slotChecksFor(runtime({ jsc: bun1314Jsc() }));
    expect(tells(checks, posed(make(), Object.prototype))).toBe(true);
    expect(tells(checks, posed(make(), null))).toBe(true);
    for (const [, value] of plain()) expect(tells(checks, value)).toBe(false);
  });

  it.each(boxed)("leave a boxed %s undetected without bun:jsc, and still tell every other kind", (_name, make) => {
    const checks = slotChecksFor(runtime({}));
    expect(tells(checks, posed(make(), Object.prototype))).toBe(false);
    for (const [kind, other] of kinds)
      if (kind !== "BigInt wrapper" && kind !== "Symbol wrapper")
        expect(tells(checks, posed(other(), Object.prototype))).toBe(true);
  });

  it("does not use a bun:jsc description that cannot tell a boxed BigInt or Symbol from a plain record", () => {
    for (const describeAs of [() => "BigInt", () => "Object", () => "Symbol"]) {
      const checks = slotChecksFor(runtime({ jsc: bun1314Jsc(describeAs) }));
      expect(tells(checks, { command: "x" })).toBe(false);
      expect(tells(checks, posed(Object(1n) as object, Object.prototype))).toBe(false);
    }
    // One in another format, or none.
    for (const jsc of [{ jscDescribe: () => "BigInt" }, { jscDescribe: "not a function" }, {}]) {
      const checks = slotChecksFor(runtime({ jsc }));
      expect(tells(checks, posed(Object(1n) as object, Object.prototype))).toBe(false);
    }
  });

  it("never asks bun:jsc where node:util tells both kinds", () => {
    let asked = 0;
    const checks = slotChecksFor({
      isView: ArrayBuffer.isView,
      types,
      jsc: { jscDescribe: () => ((asked += 1), "") },
    });
    for (const [, value] of plain()) tells(checks, value);
    expect(tells(checks, posed(Object(1n) as object, Object.prototype))).toBe(true);
    expect(asked).toBe(0);
  });
});

describe("slot checks on a runtime missing some of them", () => {
  it("leave out a predicate the runtime lacks, and tell the rest", () => {
    const { isDate: _isDate, ...withoutDate } = types;
    const checks = slotChecksFor({ isView: ArrayBuffer.isView, types: withoutDate, jsc: undefined });
    expect(tells(checks, posed(new Date(0), Object.prototype))).toBe(false);
    expect(tells(checks, posed(new Map(), Object.prototype))).toBe(true);
  });

  it("keep ArrayBuffer.isView without node:util's types", () => {
    const checks = slotChecksFor({ isView: ArrayBuffer.isView, types: undefined, jsc: undefined });
    expect(tells(checks, posed(new Uint8Array(2), Object.prototype))).toBe(true);
    expect(tells(checks, posed(new Date(0), Object.prototype))).toBe(false);
  });
});
