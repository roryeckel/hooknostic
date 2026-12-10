import { describe, expect, it } from "vitest";

import { copyJsonValue, findNonJsonPath, isJsonValue } from "./json.js";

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

  class Hidden extends Array<unknown> {
    override some(): boolean {
      return false;
    }
  }
  it.each([
    ["a subclass prototype", (): unknown[] => Hidden.from(["a"])],
    ["a null prototype", (): unknown[] => Object.setPrototypeOf(["a"], null) as unknown[]],
    [
      "a foreign prototype",
      (): unknown[] => Object.setPrototypeOf(["a"], Object.create(Array.prototype) as object) as unknown[],
    ],
  ])("refuses an array with %s: the copy's prototype must be the one validated", (_label, make) => {
    // A copy is a plain array, so only an array whose prototype is
    // Array.prototype keeps its prototype chain through the copy.
    expect(findNonJsonPath({ list: make() })).toBe("$.list");
    expect(() => copyJsonValue({ list: make() }, { freeze: true })).toThrow("not a JSON value at $.list:");
  });

  it("checks the toJSON on the chain the copy gets, so a null-prototype array cannot gain one", () => {
    // With Array.prototype.toJSON installed, a copy of a null-prototype array
    // would be a plain array, and serializing it would call the method.
    const bare = () => Object.setPrototypeOf(["x"], null) as unknown[];
    Object.defineProperty(Array.prototype, "toJSON", { value: () => "called", writable: true, configurable: true });
    try {
      expect(findNonJsonPath(bare())).toBe("$");
      expect(() => copyJsonValue(bare(), { freeze: true })).toThrow("not a JSON value at $:");
      expect(findNonJsonPath(["x"])).toBe("$");
      expect(() => copyJsonValue(["x"], { freeze: true })).toThrow("not a JSON value at $:");
    } finally {
      delete (Array.prototype as { toJSON?: unknown }).toJSON;
    }
  });

  it("never looks at an object again through its prototype chain, whatever its traps answer the second time", () => {
    // An array Proxy that names itself as its own prototype once, then null.
    // Walking the chain from it would observe it a second time and see null.
    const selfThenNull = (calls: string[]) => {
      let looks = 0;
      const array: unknown[] = new Proxy([] as unknown[], {
        getPrototypeOf() {
          calls.push("getPrototypeOf");
          looks += 1;
          return looks === 1 ? array : null;
        },
        getOwnPropertyDescriptor(target, key) {
          calls.push(`getOwnPropertyDescriptor ${String(key)}`);
          return Reflect.getOwnPropertyDescriptor(target, key);
        },
      });
      return array;
    };
    const calls: string[] = [];
    expect(findNonJsonPath(selfThenNull(calls))).toBe("$");
    expect(calls).toEqual(["getPrototypeOf"]);
    expect(() => copyJsonValue(selfThenNull([]), { freeze: true })).toThrow("not a JSON value at $:");
  });

  it("makes only copies its own check accepts", () => {
    const bare = Object.assign(Object.create(null) as Record<string, unknown>, { zero: -0, list: [[], {}] });
    for (const value of [null, -0, "x", [], [1, [2, [3]]], { a: { b: [bare] } }, bare]) {
      expect(findNonJsonPath(copyJsonValue(value, { freeze: true }))).toBeUndefined();
      expect(findNonJsonPath(copyJsonValue(value, { freeze: false }))).toBeUndefined();
    }
  });

  it("observes each trap of an object at most once: its keys, its prototype, each own descriptor", () => {
    // Everything about an object is derived from these observations, so a
    // Proxy that answers differently on a second look never gets one. No get
    // trap runs at all, and toJSON is never looked up on the object itself:
    // an own toJSON would be among its keys.
    const calls: string[] = [];
    const source = new Proxy(
      { command: "dir", list: ["x"] },
      {
        ownKeys(target) {
          calls.push("ownKeys");
          return Reflect.ownKeys(target);
        },
        getPrototypeOf(target) {
          calls.push("getPrototypeOf");
          return Reflect.getPrototypeOf(target);
        },
        getOwnPropertyDescriptor(target, key) {
          calls.push(`getOwnPropertyDescriptor ${String(key)}`);
          return Reflect.getOwnPropertyDescriptor(target, key);
        },
        get(target, key, receiver) {
          calls.push(`get ${String(key)}`);
          return Reflect.get(target, key, receiver) as unknown;
        },
      },
    );
    expect(copyJsonValue(source, { freeze: true })).toEqual({ command: "dir", list: ["x"] });
    expect(calls.sort()).toEqual([
      "getOwnPropertyDescriptor command",
      "getOwnPropertyDescriptor list",
      "getPrototypeOf",
      "ownKeys",
    ]);
  });

  it("never copies what its own check would refuse, whatever a Proxy answers on a second look", () => {
    // It lists toJSON among its keys, hides it from the first lookup, and shows
    // it as an enumerable data property on the next. A copy that kept it would
    // be refused by findNonJsonPath at $.
    const flipping = () => {
      let lookups = 0;
      return new Proxy({ command: "dir" } as Record<string, unknown>, {
        ownKeys: () => ["toJSON", "command"],
        getOwnPropertyDescriptor(target, key) {
          if (key !== "toJSON") return Reflect.getOwnPropertyDescriptor(target, key);
          lookups += 1;
          return lookups === 1 ? undefined : { value: null, writable: true, enumerable: true, configurable: true };
        },
      });
    };
    expect(() => copyJsonValue(flipping(), { freeze: true })).toThrow("not a JSON value at $:");
    expect(findNonJsonPath(flipping())).toBe("$");
    expect(findNonJsonPath({ nested: flipping() })).toBe("$.nested");
  });

  it.each(["ownKeys", "getPrototypeOf", "getOwnPropertyDescriptor"])(
    "reports a path, and never throws, when a %s trap throws a revoked Proxy",
    (trap) => {
      // Asking a revoked Proxy anything throws, even `instanceof`: the walk
      // must not inspect what a trap threw.
      const { proxy: revoked, revoke } = Proxy.revocable({}, {});
      revoke();
      const hostile = () =>
        new Proxy(
          { command: "dir" },
          {
            [trap]: () => {
              throw revoked;
            },
          },
        );
      expect(findNonJsonPath(hostile())).toBe("$");
      expect(findNonJsonPath({ list: [1, hostile()] })).toBe("$.list[1]");
      expect(isJsonValue(hostile())).toBe(false);
      expect(() => copyJsonValue(hostile(), { freeze: true })).toThrow("not a JSON value at $:");
    },
  );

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
    // Refused by the key alone, as the check always did, whatever it holds.
    ["a toJSON data property", () => ({ a: { toJSON: null, b: 1 } }), "$.a"],
    [
      "a Proxy whose prototype chain comes back to itself",
      () => {
        const looping: object = new Proxy({}, { getPrototypeOf: () => looping });
        return { a: looping };
      },
      "$.a",
    ],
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

describe("objects with an internal slot", () => {
  // Behind Object.prototype, each passes a prototype check, and its own keys
  // and descriptors look like a plain record's, but what it holds lives in a
  // slot no property shows: a copy as a record would change its type, and a
  // typed array's elements would become keys. Each kind here was accepted
  // before the walk asked for slots.
  const posing = (make: () => object, prototype: object | null = Object.prototype): object =>
    Object.assign(Object.setPrototypeOf(make(), prototype) as object, { command: "x" });
  const kinds: [string, () => object][] = [
    ["a typed array", () => new Uint8Array(2)],
    ["a DataView", () => new DataView(new ArrayBuffer(1))],
    ["an ArrayBuffer", () => new ArrayBuffer(1)],
    ["a SharedArrayBuffer", () => new SharedArrayBuffer(1)],
    ["a Date", () => new Date(0)],
    ["a Map", () => new Map()],
    ["a Set", () => new Set()],
    ["a WeakMap", () => new WeakMap()],
    ["a WeakSet", () => new WeakSet()],
    ["a Boolean wrapper", () => Object(false) as object],
    ["a Number wrapper", () => Object(1) as object],
    ["a BigInt wrapper", () => Object(1n) as object],
    ["a Symbol wrapper", () => Object(Symbol("x")) as object],
    ["a Promise", () => Promise.resolve(1)],
    ["a Map iterator", () => new Map().keys()],
    ["a Set iterator", () => new Set().values()],
    ["a generator", () => (function* () {})()],
    // Refused before the slot checks too, by a non-enumerable or symbol own key.
    ["a String wrapper", () => Object("ab") as object],
    ["a RegExp", () => /x/],
    ["an Error", () => new Error("x")],
  ];

  it.each(kinds)("refuses %s whatever its prototype, and never copies it", (_name, make) => {
    expect(findNonJsonPath(posing(make))).toBe("$");
    expect(findNonJsonPath({ nested: [posing(make)] })).toBe("$.nested[0]");
    expect(isJsonValue(posing(make))).toBe(false);
    expect(() => copyJsonValue(posing(make), { freeze: true })).toThrow("not a JSON value at $:");
    expect(() => copyJsonValue({ a: posing(make) }, { freeze: false })).toThrow("not a JSON value at $.a:");
    // A null prototype is as plain as Object.prototype to rule (a).
    expect(findNonJsonPath(posing(make, null))).toBe("$");
    expect(() => copyJsonValue(posing(make, null), { freeze: true })).toThrow("not a JSON value at $:");
  });

  // Host objects and the rest .capture/sdk-slot-checks records. Which of
  // them a runtime refuses differs (Node refuses a Blob by its symbol-keyed
  // own properties, Bun by its engine class); what never differs is the
  // guarantee: refused, or copied as exactly its own enumerable data.
  const wasm = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]);
  // The SDK's TypeScript lib has no WebAssembly declarations; every supported runtime has it.
  const { WebAssembly: wasmApi } = globalThis as unknown as {
    WebAssembly: { Module: new (bytes: Uint8Array) => object; Memory: new (descriptor: { initial: number }) => object };
  };
  const hosts: [string, () => object][] = [
    ["a Blob", () => new Blob(["x"])],
    ["a File", () => new File(["x"], "f.txt")],
    ["a URL", () => new URL("http://example.invalid/")],
    ["a URLSearchParams", () => new URLSearchParams("a=1")],
    ["a Headers", () => new Headers({ a: "1" })],
    ["a Request", () => new Request("http://example.invalid/")],
    ["a Response", () => new Response("x")],
    ["a FormData", () => new FormData()],
    ["a ReadableStream", () => new ReadableStream()],
    ["an AbortController", () => new AbortController()],
    ["an AbortSignal", () => new AbortController().signal],
    ["an EventTarget", () => new EventTarget()],
    ["a TextEncoder", () => new TextEncoder()],
    ["a TextDecoder", () => new TextDecoder()],
    ["a DOMException", () => new DOMException("x")],
    ["a Buffer", () => Buffer.from("x")],
    ["a WeakRef", () => new WeakRef({})],
    ["a FinalizationRegistry", () => new FinalizationRegistry(() => {})],
    ["an Intl.DateTimeFormat", () => new Intl.DateTimeFormat("en")],
    ["an Intl.Locale", () => new Intl.Locale("en")],
    ["a WebAssembly.Module", () => new wasmApi.Module(wasm)],
    ["a WebAssembly.Memory", () => new wasmApi.Memory({ initial: 1 })],
    ["an array iterator", () => [][Symbol.iterator]()],
    ["a string iterator", () => ""[Symbol.iterator]()],
  ];

  it.each(hosts)("refuses %s behind a plain prototype, or copies only its own enumerable data", (_name, make) => {
    for (const prototype of [Object.prototype, null]) {
      const value = posing(make, prototype);
      if (findNonJsonPath(value) !== undefined) {
        expect(() => copyJsonValue(value, { freeze: true })).toThrow("not a JSON value at $");
        continue;
      }
      const copy = copyJsonValue(value, { freeze: true });
      expect(Reflect.ownKeys(copy as object)).toEqual(["command"]);
      expect(copy).toEqual({ command: "x" });
    }
  });

  it.each([
    ["a Blob", () => new Blob(["x"])],
    ["a File", () => new File(["x"], "f.txt")],
  ])("refuses %s behind a plain prototype", (_name, make) => {
    expect(findNonJsonPath(posing(make))).toBe("$");
    expect(findNonJsonPath(posing(make, null))).toBe("$");
  });

  it("asks the ArrayBuffer.isView it took when the SDK loaded, whatever replaces it later", () => {
    const isView = ArrayBuffer.isView;
    try {
      ArrayBuffer.isView = (() => false) as unknown as typeof ArrayBuffer.isView;
      expect(findNonJsonPath(posing(() => new Uint8Array(2)))).toBe("$");
      expect(findNonJsonPath(posing(() => new DataView(new ArrayBuffer(1))))).toBe("$");
    } finally {
      ArrayBuffer.isView = isView;
    }
  });

  it("accepts a Proxy of a plain record, asking it nothing more", () => {
    // A Proxy has no slot of its own: what it is, is what its traps answer,
    // each asked once (see "observes each trap of an object at most once").
    expect(copyJsonValue(new Proxy({ command: "x" }, {}), { freeze: true })).toEqual({ command: "x" });
  });
});
