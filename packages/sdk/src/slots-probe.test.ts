import { types } from "node:util";

import { describe, expect, it } from "vitest";

import { findNonJsonPathWithSlotChecks } from "./json.js";
import type { SlotCheck } from "./slots.js";
import { slotChecksFor, UTIL_SLOT_PREDICATES } from "./slots.js";

// The classifier .capture/sdk-slot-checks/probe.mjs records each kind's
// refusedWithoutEngineBy with, from which slots.test.ts derives the Bun
// allow-lists. Loaded by URL: it is a plain script outside this package.
type Classify = (
  value: unknown,
  options: {
    findPath: (value: unknown) => string | undefined;
    findPathWithoutEngine: (value: unknown) => string | undefined;
    types: Readonly<Record<string, (value: unknown) => boolean>>;
    present: readonly string[];
  },
) => string | null;
const { refusedWithoutEngineBy } = (await import(
  new URL("../../../.capture/sdk-slot-checks/classify.mjs", import.meta.url).href
)) as { refusedWithoutEngineBy: Classify };

// A stand-in for a kind only Bun's engine-class check refuses: no
// node:util predicate tells it, and it has only enumerable data.
const engineOnly = new WeakSet<object>();
const make = () => {
  const value = { command: "x" };
  engineOnly.add(value);
  return value;
};
const withoutEngine: readonly SlotCheck[] = slotChecksFor({ isView: ArrayBuffer.isView, types, jsc: undefined });
const withEngine: readonly SlotCheck[] = [...withoutEngine, (value) => engineOnly.has(value)];
const options = {
  findPath: (value: unknown) => findNonJsonPathWithSlotChecks(value, withEngine),
  findPathWithoutEngine: (value: unknown) => findNonJsonPathWithSlotChecks(value, withoutEngine),
  types: types as unknown as Readonly<Record<string, (value: unknown) => boolean>>,
  present: UTIL_SLOT_PREDICATES.filter((name) => typeof (types as Record<string, unknown>)[name] === "function"),
};

describe("the probe's refusedWithoutEngineBy", () => {
  it("leaves the engine-class check out at every depth of the walk", () => {
    // The full walk refuses each, at the stand-in, at its depth.
    expect(options.findPath(make())).toBe("$");
    expect(options.findPath({ command: "x", inner: make() })).toBe("$.inner");
    expect(options.findPath({ command: "x", list: [make()] })).toBe("$.list[0]");
    // Without the engine-class check, nothing refuses any of them.
    expect(refusedWithoutEngineBy(make(), options)).toBeNull();
    expect(refusedWithoutEngineBy({ command: "x", inner: make() }, options)).toBeNull();
    expect(refusedWithoutEngineBy({ command: "x", list: [make()] }, options)).toBeNull();
  });

  it("names what refuses a value without the engine-class check, at the top or nested", () => {
    expect(refusedWithoutEngineBy(new Uint8Array(1), options)).toBe("rule (a)");
    expect(refusedWithoutEngineBy(Object.setPrototypeOf(new Uint8Array(1), null), options)).toBe("ArrayBuffer.isView");
    expect(refusedWithoutEngineBy(Object.setPrototypeOf(new Date(0), Object.prototype), options)).toBe(
      "node:util isDate",
    );
    expect(refusedWithoutEngineBy({ [Symbol("s")]: 1 }, options)).toBe("rule (c): own symbol key Symbol(s)");
    expect(refusedWithoutEngineBy(Object.defineProperty({}, "hidden", { value: 1 }), options)).toBe(
      "rule (c): own non-enumerable key hidden",
    );
    expect(
      refusedWithoutEngineBy(Object.defineProperty({}, "computed", { get: () => 1, enumerable: true }), options),
    ).toBe("rule (e): own accessor computed");
    expect(refusedWithoutEngineBy({ command: "x", inner: new Date(0) }, options)).toBe("nested value at $.inner");
    expect(refusedWithoutEngineBy({ command: "x" }, options)).toBeNull();
  });

  it("throws if the engine-free walk refuses what the full walk accepts", () => {
    expect(() => refusedWithoutEngineBy({ command: "x" }, { ...options, findPathWithoutEngine: () => "$" })).toThrow(
      "refused at $ without the engine-class check, but accepted with it",
    );
  });
});
