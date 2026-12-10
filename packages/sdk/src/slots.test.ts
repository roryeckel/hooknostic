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
// Stands in for a host object Bun implements natively, such as a Blob: no
// node:util predicate tells it, and the engine names its class.
const hostObjects = new WeakSet<object>();
class HostBlob {
  constructor() {
    hostObjects.add(this);
  }
}
// Bun's bun:jsc describes an object in this form, naming the engine's class
// whatever the prototype: ordinary records are Object, a Proxy ProxyObject.
const jscClass = (value: object) =>
  types.isProxy(value)
    ? "ProxyObject"
    : types.isBigIntObject(value)
      ? "BigInt"
      : types.isSymbolObject(value)
        ? "Symbol"
        : hostObjects.has(value)
          ? "Blob"
          : Array.isArray(value)
            ? "Array"
            : "Object";
const bunJsc = (describeAs: (value: object) => string = jscClass) => ({
  jscDescribe: (value: object) =>
    `Object: 0x000002BF6106BD48 with butterfly 0x0000000000000000 (Structure 0x000002C0010089C0:[0x00000000010089C0/16812480, ${describeAs(value)}, (0/0, 0/0){}, NonArray, ChangePrototype]), StructureID: 16812480`,
});
const runtime = (overrides: Partial<SlotRuntime>): SlotRuntime => ({
  isView: ArrayBuffer.isView,
  types: bun1314Types,
  jsc: undefined,
  Blob: HostBlob,
  ...overrides,
});
const engineOnly: [string, () => object][] = [
  ["boxed BigInt", () => Object(1n) as object],
  ["boxed Symbol", () => Object(Symbol("x")) as object],
  ["host object", () => new HostBlob()],
];

describe("the engine-class check on Bun", () => {
  it.each(engineOnly)("tells a %s with Object.prototype or null, and no plain record", (_name, make) => {
    for (const utilTypes of [bun1314Types, { ...types }]) {
      const checks = slotChecksFor(runtime({ types: utilTypes, jsc: bunJsc() }));
      expect(tells(checks, posed(make(), Object.prototype))).toBe(true);
      expect(tells(checks, posed(make(), null))).toBe(true);
      for (const [, value] of plain()) expect(tells(checks, value)).toBe(false);
    }
  });

  it.each(engineOnly)("leaves a %s undetected without bun:jsc, and still tells every other kind", (_name, make) => {
    const checks = slotChecksFor(runtime({}));
    expect(tells(checks, posed(make(), Object.prototype))).toBe(false);
    for (const [kind, other] of kinds)
      if (kind !== "BigInt wrapper" && kind !== "Symbol wrapper")
        expect(tells(checks, posed(other(), Object.prototype))).toBe(true);
  });

  it("is not used when its load-time check fails, so no plain record is refused", () => {
    const failing: [string, SlotRuntime["jsc"]][] = [
      ["names everything a Blob", bunJsc(() => "Blob")],
      ["names everything an Object", bunJsc(() => "Object")],
      ["names a Proxy something else", bunJsc((value) => (types.isProxy(value) ? "Proxy" : jscClass(value)))],
      ["cannot tell the Blob", bunJsc((value) => (hostObjects.has(value) ? "Object" : jscClass(value)))],
      ["cannot tell a boxed Symbol", bunJsc((value) => (types.isSymbolObject(value) ? "Object" : jscClass(value)))],
      ["answers in another form", { jscDescribe: (value: object) => jscClass(value) }],
      ["is not a function", { jscDescribe: "not a function" }],
      [
        "throws",
        {
          jscDescribe: () => {
            throw new Error("no");
          },
        },
      ],
      ["is missing", {}],
    ];
    for (const [, jsc] of failing) {
      const checks = slotChecksFor(runtime({ jsc }));
      for (const [, value] of plain()) expect(tells(checks, value)).toBe(false);
      expect(tells(checks, posed(new HostBlob(), Object.prototype))).toBe(false);
    }
  });

  it("tells nothing of an object whose description it cannot read", () => {
    const odd = posed(new HostBlob(), Object.prototype);
    const describing = bunJsc();
    const checks = slotChecksFor(
      runtime({
        jsc: { jscDescribe: (value: object) => (value === odd ? "garbled" : describing.jscDescribe(value)) },
      }),
    );
    expect(tells(checks, posed(new HostBlob(), Object.prototype))).toBe(true);
    expect(tells(checks, odd)).toBe(false);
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
