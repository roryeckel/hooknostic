import * as util from "node:util";

/*
 * Slot checks for the JSON walk (json.ts, rule (f)): whether an object is
 * one the engine or the host made with internal state no own property shows
 * (a typed array's elements, a Date's time, a Map's entries, a boxed
 * primitive's value, a Blob's bytes). Each asks the engine what kind of
 * object it is: no property is read, no Proxy trap runs (a Proxy has no such
 * state of its own), nothing a hook defines is called, and nothing is
 * thrown. Everything here is taken when the SDK loads, so a hook that later
 * replaces a global, or a method on a built-in prototype, cannot change an
 * answer.
 *
 * Two sources:
 * - `ArrayBuffer.isView` and `node:util`'s `types` predicates, on every
 *   runtime that has them.
 * - On Bun, the engine's own class for the object, from `bun:jsc`'s
 *   `jscDescribe`. An object is refused only when that class is one of
 *   REFUSED_ENGINE_CLASSES: names observed on the Bun builds below for kinds
 *   that must be refused and that nothing else refuses. Any other name,
 *   known or not, refuses nothing, and the walk's own rules judge the
 *   object as usual, so a Bun build that names some plain record
 *   differently cannot block a valid call.
 *
 * `jscDescribe` is a debugging aid, not a documented API. So the engine-class
 * check is used only once it has shown, when the SDK loads, that it names a
 * plain, a null-prototype, a parsed and a frozen record `Object` and a Proxy
 * `ProxyObject`, and a boxed BigInt, a boxed Symbol and a Blob, each given
 * Object.prototype and null, by a refused name. Anything missing, any throw
 * and any other answer during that check disables the engine-class check,
 * and nothing else: the SDK still loads, and plain records are still
 * accepted. The kinds only it tells are then accepted on that runtime, as
 * their own enumerable data. A description it cannot parse later refuses
 * nothing.
 *
 * A runtime may lack some checks. Each one missing is left out, the kinds
 * only it tells go undetected there, and the SDK still loads: a shim that
 * failed to load would run no hook at all. `node:util` itself is imported
 * statically, so a runtime without that module fails to load the SDK; every
 * supported runtime has it.
 *
 * What each runtime refuses, kind by kind, is in .capture/sdk-slot-checks
 * (observed 2026-12-10 on Node 22.22.2 and 24.23.0 and on Bun 1.3.14, 1.4.2
 * and 1.4.4). On Bun 1.3.14, `node:util` misses a boxed BigInt or Symbol
 * whose prototype changed, so there the engine-class check is the only one
 * that tells them, and their refusal holds only while its load-time check
 * passes.
 */

/** A slot check: whether `value` carries state the walk cannot see. */
export type SlotCheck = (value: object) => boolean;

/** What the slot checks are built from: this runtime's own, unless a test stands in for one. */
export interface SlotRuntime {
  /** `ArrayBuffer.isView`. */
  isView: (value: unknown) => boolean;
  /** `node:util`'s `types`, or what this runtime has of it. */
  types: Readonly<Record<string, unknown>> | undefined;
  /** Bun's `bun:jsc` module, where the runtime has one. */
  jsc: { readonly jscDescribe?: unknown } | undefined;
  /** This runtime's `Blob`, which the engine-class check's load-time check needs. */
  Blob?: (new (parts: string[]) => object) | undefined;
  /** `Object.setPrototypeOf`, unless a test stands in for it. */
  setPrototypeOf?: (value: object, prototype: object | null) => object;
}

/** The `node:util` predicates asked, in this order. */
export const UTIL_SLOT_PREDICATES = [
  "isAnyArrayBuffer",
  "isBoxedPrimitive",
  "isDate",
  "isRegExp",
  "isMap",
  "isSet",
  "isWeakMap",
  "isWeakSet",
  "isMapIterator",
  "isSetIterator",
  "isGeneratorObject",
  "isPromise",
  "isNativeError",
  "isModuleNamespaceObject",
] as const;

/**
 * Per Bun build, the engine classes `jscDescribe` gave the kinds in
 * .capture/sdk-slot-checks that must be refused and that nothing but the
 * engine-class check refuses there (no `ArrayBuffer.isView`, no `node:util`
 * predicate, no own key rule (c) or (e) refuses, no own value refused).
 * `slots.test.ts` derives each list from that build's observation file and
 * requires it to match, so the list and the evidence cannot drift apart.
 */
export const REFUSED_ENGINE_CLASSES_BY_BUN: Readonly<Record<string, readonly string[]>> = Object.freeze({
  "1.3.14": Object.freeze([
    "AbortController",
    "AbortSignal",
    "ArrayIterator",
    "BigInt",
    "Blob",
    "BroadcastChannel",
    "DOMException",
    "EventTarget",
    "FinalizationRegistry",
    "FormData",
    "Headers",
    "MessageChannel",
    "MessagePort",
    "ReadableStream",
    "Request",
    "Response",
    "String Iterator",
    "Symbol",
    "TextDecoder",
    "TextEncoder",
    "TransformStream",
    "URL",
    "URLSearchParams",
    "WeakRef",
    "WebAssembly.Global",
    "WebAssembly.Instance",
    "WebAssembly.Memory",
    "WebAssembly.Module",
    "WebAssembly.Table",
    "WritableStream",
  ]),
  "1.4.2": Object.freeze([
    "AbortController",
    "AbortSignal",
    "ArrayIterator",
    "Blob",
    "BroadcastChannel",
    "DOMException",
    "EventTarget",
    "FinalizationRegistry",
    "FormData",
    "Headers",
    "MessageChannel",
    "MessagePort",
    "ReadableStream",
    "Request",
    "Response",
    "String Iterator",
    "TextDecoder",
    "TextEncoder",
    "TransformStream",
    "URL",
    "URLSearchParams",
    "WeakRef",
    "WebAssembly.Global",
    "WebAssembly.Instance",
    "WebAssembly.Memory",
    "WebAssembly.Module",
    "WebAssembly.Table",
    "WritableStream",
  ]),
  "1.4.4": Object.freeze([
    "AbortController",
    "AbortSignal",
    "ArrayIterator",
    "Blob",
    "BroadcastChannel",
    "DOMException",
    "EventTarget",
    "FinalizationRegistry",
    "FormData",
    "Headers",
    "MessageChannel",
    "MessagePort",
    "ReadableStream",
    "Request",
    "Response",
    "String Iterator",
    "TextDecoder",
    "TextEncoder",
    "TransformStream",
    "URL",
    "URLSearchParams",
    "WeakRef",
    "WebAssembly.Global",
    "WebAssembly.Instance",
    "WebAssembly.Memory",
    "WebAssembly.Module",
    "WebAssembly.Table",
    "WritableStream",
  ]),
});

/**
 * The classes `jscDescribe` gave every record the walk must accept (`Object`),
 * a Proxy (`ProxyObject`) and an array (`Array`) on the builds observed. The
 * check never refuses them, being on no list; tests use them to keep the
 * lists and the observations apart from each other's mistakes.
 */
export const ORDINARY_ENGINE_CLASS_NAMES: readonly string[] = Object.freeze(["Object", "ProxyObject", "Array"]);

/**
 * The names the engine-class check refuses on any Bun: every build's. On a
 * build not observed here, that union applies only once the check has passed
 * its load-time check there; a name on no list refuses nothing, so a kind
 * that build names differently is accepted until it is observed and listed.
 */
export const REFUSED_ENGINE_CLASSES: readonly string[] = Object.freeze(
  [...new Set(Object.values(REFUSED_ENGINE_CLASSES_BY_BUN).flat())].sort(),
);

/** A refused name looked up with no prototype, so nothing a hook replaces later takes part. */
const refusedName: Record<string, true> = Object.create(null) as Record<string, true>;
for (const name of REFUSED_ENGINE_CLASSES) refusedName[name] = true;

const regExpExec = RegExp.prototype.exec;
const { call } = Function.prototype;

/**
 * The class in a `jscDescribe` line, such as `BigInt` in
 * `Object: 0x… (Structure 0x…:[0x…/16812480, BigInt, (0/0, 0/0){}, …` or
 * `WebAssembly.Module`. The structure header comes before the property
 * table, so a property name cannot be taken for it.
 */
export const JSC_CLASS = /Structure 0x[0-9A-Fa-f]+:\[0x[0-9A-Fa-f]+\/\d+, ([^,\]]+),/;

/** What the load-time check requires `jscDescribe` to name an ordinary record, and a Proxy. */
const ORDINARY_CONTROLS: readonly (readonly [() => object, string])[] = [
  [() => ({ command: "x" }), "Object"],
  [() => Object.assign(Object.create(null) as object, { command: "x" }), "Object"],
  [() => JSON.parse('{"command":"x"}') as object, "Object"],
  [() => Object.freeze({ command: "x" }), "Object"],
  [() => new Proxy({}, {}), "ProxyObject"],
];

/**
 * The engine-class check from `bun:jsc`, or undefined unless it passes its
 * load-time check. Never throws.
 */
function engineClassCheck(runtime: SlotRuntime): SlotCheck | undefined {
  try {
    const { jsc, Blob } = runtime;
    const setPrototypeOf = runtime.setPrototypeOf ?? Object.setPrototypeOf;
    const describe = jsc?.jscDescribe;
    if (typeof describe !== "function" || typeof Blob !== "function") return undefined;
    // Throws are left to the guard around the whole load-time check.
    const strictClassOf = (value: object): string | undefined => {
      const line: unknown = call.call(describe, jsc, value);
      if (typeof line !== "string") return undefined;
      return (call.call(regExpExec, JSC_CLASS, line) as RegExpExecArray | null)?.[1];
    };
    for (const [make, expected] of ORDINARY_CONTROLS) if (strictClassOf(make()) !== expected) return undefined;
    const special: (() => object)[] = [
      () => Object(1n) as object,
      () => Object(Symbol("slot")) as object,
      () => new Blob(["x"]),
    ];
    for (const make of special)
      for (const prototype of [Object.prototype, null]) {
        const name = strictClassOf(setPrototypeOf(make(), prototype));
        if (name === undefined || refusedName[name] !== true) return undefined;
      }
    // From here on, a describe call that throws, or a line that does not
    // parse, refuses nothing.
    return (value) => {
      try {
        const name = strictClassOf(value);
        return name !== undefined && refusedName[name] === true;
      } catch {
        return false;
      }
    };
  } catch {
    return undefined;
  }
}

/** The slot checks this runtime (or the one given) can make, in the order the walk asks them. Never throws. */
export function slotChecksFor(runtime: SlotRuntime): SlotCheck[] {
  const { isView } = runtime;
  const checks: SlotCheck[] = [(value) => isView(value)];
  try {
    for (const name of UTIL_SLOT_PREDICATES) {
      const predicate = runtime.types?.[name];
      if (typeof predicate === "function") checks.push(predicate as SlotCheck);
    }
  } catch {
    // A types object that throws when read leaves the predicates read so far.
  }
  const engine = engineClassCheck(runtime);
  if (engine !== undefined) checks.push(engine);
  return checks;
}

/** `bun:jsc`, where this runtime has it: `process.getBuiltinModule` answers undefined on Node. */
function loadJsc(): SlotRuntime["jsc"] {
  try {
    const host = globalThis as { process?: { getBuiltinModule?: unknown } };
    const getBuiltinModule = host.process?.getBuiltinModule;
    if (typeof getBuiltinModule !== "function") return undefined;
    return call.call(getBuiltinModule, host.process, "bun:jsc") as SlotRuntime["jsc"];
  } catch {
    return undefined;
  }
}

/** This runtime's own, taken when the SDK loads. */
export const RUNTIME_SLOT_CHECKS: readonly SlotCheck[] = Object.freeze(
  slotChecksFor({
    isView: ArrayBuffer.isView,
    types: (util as { types?: Readonly<Record<string, unknown>> }).types,
    jsc: loadJsc(),
    Blob: (globalThis as { Blob?: SlotRuntime["Blob"] }).Blob,
  }),
);
