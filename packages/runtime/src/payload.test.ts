import { describe, expect, it } from "vitest";

import { copyPayload } from "./payload.js";

describe("copyPayload", () => {
  it("keeps every value the SDK's JSON-value check accepts as it is", () => {
    const bare = Object.assign(Object.create(null) as Record<string, unknown>, { zero: -0 });
    const withProtoKey = JSON.parse('{"__proto__":{"injected":"yes"},"kept":true}') as Record<string, unknown>;
    const source = {
      text: "a\u0085b",
      flag: false,
      none: null,
      zero: -0,
      big: 2 ** 53,
      list: [1, -0, "x"],
      bare,
      withProtoKey,
    };
    const copy = copyPayload(source, { freeze: false }) as typeof source;
    expect(copy).not.toBe(source);
    expect(copy).toEqual(source);
    expect(Object.is(copy.zero, -0)).toBe(true);
    expect(Object.is(copy.list[1], -0)).toBe(true);
    expect(Object.getPrototypeOf(copy.bare)).toBeNull();
    expect(Object.is(copy.bare["zero"], -0)).toBe(true);
    expect(Object.getPrototypeOf(copy.withProtoKey)).toBe(Object.prototype);
    expect(Object.getOwnPropertyDescriptor(copy.withProtoKey, "__proto__")?.value).toEqual({ injected: "yes" });
  });

  it("freezes the whole copy when asked, and leaves it writable otherwise", () => {
    const source = { outer: { inner: [{ deep: 1 }] } };
    const frozen = copyPayload(source, { freeze: true }) as typeof source;
    expect(Object.isFrozen(frozen)).toBe(true);
    expect(Object.isFrozen(frozen.outer)).toBe(true);
    expect(Object.isFrozen(frozen.outer.inner)).toBe(true);
    expect(Object.isFrozen(frozen.outer.inner[0])).toBe(true);
    const open = copyPayload(source, { freeze: false }) as typeof source;
    expect(Object.isFrozen(open.outer.inner[0])).toBe(false);
    expect(Object.isFrozen(source)).toBe(false);
  });

  it("copies an Array subclass as a plain array, by index, whatever its own methods say", () => {
    class Hidden extends Array<unknown> {
      override some(): boolean {
        return false;
      }
    }
    const copy = copyPayload({ list: Hidden.from(["a", "b"]) }, { freeze: true }) as { list: unknown[] };
    expect(Object.getPrototypeOf(copy.list)).toBe(Array.prototype);
    expect(copy.list).toEqual(["a", "b"]);
  });

  it("reads each property once", () => {
    const reads: Record<string, number> = {};
    const source = new Proxy(
      { command: "dir", list: ["x"] },
      {
        get(target, key, receiver) {
          if (typeof key === "string") reads[key] = (reads[key] ?? 0) + 1;
          return Reflect.get(target, key, receiver) as unknown;
        },
      },
    );
    expect(copyPayload(source, { freeze: true })).toEqual({ command: "dir", list: ["x"] });
    expect(reads).toEqual({ command: 1, list: 1 });
  });

  it.each([
    ["undefined", { a: undefined }, "$.a is undefined"],
    ["a function", { a: () => 1 }, "$.a is function"],
    ["a bigint", { a: 1n }, "$.a is bigint"],
    ["NaN", { a: Number.NaN }, "$.a is NaN"],
    ["Infinity", [Infinity], "$[0] is Infinity"],
    ["a class instance", { a: new Date(0) }, "$.a is not a plain object"],
  ])("refuses %s", (_label, source, message) => {
    expect(() => copyPayload(source, { freeze: true })).toThrow(message);
  });

  it("refuses a cycle and copies a value shared by two properties twice", () => {
    const loop: Record<string, unknown> = {};
    loop["self"] = loop;
    expect(() => copyPayload(loop, { freeze: true })).toThrow("refers back to an enclosing value");
    const shared = { n: 1 };
    const copy = copyPayload({ a: shared, b: shared }, { freeze: true }) as { a: unknown; b: unknown };
    expect(copy.a).toEqual(shared);
    expect(copy.a).not.toBe(copy.b);
  });
});
