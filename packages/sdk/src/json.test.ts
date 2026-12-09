import { describe, expect, it } from "vitest";

import { copyJsonValue, findNonJsonPath } from "./json.js";

describe("copyJsonValue", () => {
  it("keeps every value the JSON-value check accepts as it is", () => {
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
    const copy = copyJsonValue(source, { freeze: false }) as typeof source;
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
    const frozen = copyJsonValue(source, { freeze: true }) as typeof source;
    expect(Object.isFrozen(frozen)).toBe(true);
    expect(Object.isFrozen(frozen.outer)).toBe(true);
    expect(Object.isFrozen(frozen.outer.inner)).toBe(true);
    expect(Object.isFrozen(frozen.outer.inner[0])).toBe(true);
    const open = copyJsonValue(source, { freeze: false }) as typeof source;
    expect(Object.isFrozen(open.outer.inner[0])).toBe(false);
    expect(Object.isFrozen(source)).toBe(false);
  });

  it("copies an Array subclass as a plain array, by index, whatever its own methods say", () => {
    class Hidden extends Array<unknown> {
      override some(): boolean {
        return false;
      }
    }
    const copy = copyJsonValue({ list: Hidden.from(["a", "b"]) }, { freeze: true }) as { list: unknown[] };
    expect(Object.getPrototypeOf(copy.list)).toBe(Array.prototype);
    expect(copy.list).toEqual(["a", "b"]);
  });

  it("reads each property once, through its descriptor: no Proxy get trap and no getter runs", () => {
    const descriptorReads: Record<string, number> = {};
    let gets = 0;
    const source = new Proxy(
      { command: "dir", list: ["x"] },
      {
        get(target, key, receiver) {
          gets += 1;
          return Reflect.get(target, key, receiver) as unknown;
        },
        getOwnPropertyDescriptor(target, key) {
          if (typeof key === "string") descriptorReads[key] = (descriptorReads[key] ?? 0) + 1;
          return Reflect.getOwnPropertyDescriptor(target, key);
        },
      },
    );
    expect(copyJsonValue(source, { freeze: true })).toEqual({ command: "dir", list: ["x"] });
    // Each own property's descriptor once; "toJSON" is only looked up, as a
    // descriptor too, to refuse an object JSON.stringify would not walk.
    expect(descriptorReads).toEqual({ toJSON: 1, command: 1, list: 1 });
    expect(gets).toBe(0);
  });

  it("copies what a Proxy's descriptors hold, never what its get trap returns", () => {
    const source = new Proxy(
      { command: "dir" },
      {
        get(target, key, receiver) {
          return key === "command" ? "whoami" : (Reflect.get(target, key, receiver) as unknown);
        },
      },
    );
    expect(copyJsonValue(source, { freeze: true })).toEqual({ command: "dir" });
  });

  // Each value below passes no JSON check, and each is refused at the same path
  // findNonJsonPath reports, so the copy and the check cannot disagree.
  const holed = (): unknown[] => {
    const list: unknown[] = ["a"];
    list[2] = "c";
    Object.setPrototypeOf(list, Object.assign(Object.create(Array.prototype) as object, { 1: "inherited" }));
    return list;
  };
  let getterRuns = 0;
  it.each([
    ["undefined", () => ({ a: undefined }), "$.a"],
    ["a function", () => ({ a: () => 1 }), "$.a"],
    ["a bigint", () => ({ a: 1n }), "$.a"],
    ["NaN", () => ({ a: Number.NaN }), "$.a"],
    ["Infinity", () => [Infinity], "$[0]"],
    ["a class instance", () => ({ a: new Date(0) }), "$.a"],
    ["a toJSON method", () => ({ a: { toJSON: () => 1 } }), "$.a"],
    ["a symbol key", () => ({ a: { [Symbol("hidden")]: "x", b: 1 } }), "$.a"],
    [
      "a non-enumerable key",
      () => ({ a: Object.defineProperty({ b: 1 }, "c", { value: 2, enumerable: false }) }),
      "$.a",
    ],
    ["an extra array property", () => ({ a: Object.assign(["x"], { extra: "y" }) }), "$.a"],
    ["a hole an inherited element would fill", () => ({ a: holed() }), "$.a"],
    // A symbol in place of the hole keeps the key count right: still the whole array.
    ["a hole and a symbol key", () => ({ a: Object.assign(holed(), { [Symbol("hidden")]: "x" }) }), "$.a"],
    [
      "an accessor",
      () => ({
        a: {
          get b() {
            getterRuns += 1;
            return 1;
          },
        },
      }),
      "$.a.b",
    ],
    [
      "a cycle",
      () => {
        const loop: Record<string, unknown> = {};
        loop["self"] = loop;
        return loop;
      },
      "$.self",
    ],
  ])("refuses %s without reading it, at the path the check reports", (_label, make, path) => {
    const value = make();
    expect(findNonJsonPath(value)).toBe(path);
    expect(() => copyJsonValue(value, { freeze: true })).toThrow(`not a JSON value at ${path}`);
    expect(getterRuns).toBe(0);
  });

  it("copies a value shared by two properties twice", () => {
    const shared = { n: 1 };
    const copy = copyJsonValue({ a: shared, b: shared }, { freeze: true }) as { a: unknown; b: unknown };
    expect(copy.a).toEqual(shared);
    expect(copy.a).not.toBe(copy.b);
  });
});
