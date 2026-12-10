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
 *   `jscDescribe`: an object the engine does not call an ordinary `Object`,
 *   a `ProxyObject` or an `Array` is refused. That catches host objects Bun implements
 *   natively (Blob, File, URL, Headers, Request, Response, the streams,
 *   AbortController, TextEncoder, WebAssembly objects…), and WeakRef,
 *   FinalizationRegistry and the built-in iterators, which no `node:util`
 *   predicate tells. `jscDescribe` is a debugging aid, not a documented API,
 *   so this check is used only once it has shown, when the SDK loads, that it
 *   names a plain record, a null-prototype one, a parsed one and a Proxy as
 *   ordinary, and a boxed BigInt, a boxed Symbol and a Blob, each given
 *   Object.prototype and null, as something else. If it cannot show that,
 *   the check is not used, and the kinds only it tells go undetected on
 *   that runtime. A description it cannot parse tells nothing.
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
  /** This runtime's `Blob`, for the engine-class check's load-time check, where it has one. */
  Blob?: (new (parts: string[]) => object) | undefined;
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
 * The engine classes the engine-class check never refuses: an ordinary
 * object, a Proxy, and an array (which the walk never asks it about: rules
 * (a) and (b) judge arrays).
 */
export const ORDINARY_ENGINE_CLASSES: readonly string[] = Object.freeze(["Object", "ProxyObject", "Array"]);

const { setPrototypeOf, freeze } = Object;
const { parse } = JSON;
const regExpExec = RegExp.prototype.exec;
const { call } = Function.prototype;

/**
 * The class in a `jscDescribe` line, such as `BigInt` in
 * `Object: 0x… (Structure 0x…:[0x…/16812480, BigInt, (0/0, 0/0){}, …` or
 * `WebAssembly.Module`. The structure header comes before the property
 * table, so a property name cannot be taken for it.
 */
const JSC_CLASS = /Structure 0x[0-9A-Fa-f]+:\[0x[0-9A-Fa-f]+\/\d+, ([^,\]]+),/;

/**
 * The engine-class check from `bun:jsc`, or undefined unless it passes its
 * load-time check (see above).
 */
function engineClassCheck(jsc: SlotRuntime["jsc"], Blob: SlotRuntime["Blob"]): SlotCheck | undefined {
  const describe = jsc?.jscDescribe;
  if (typeof describe !== "function") return undefined;
  const classOf = (value: object): string | undefined => {
    try {
      const line: unknown = call.call(describe, jsc, value);
      if (typeof line !== "string") return undefined;
      const match = call.call(regExpExec, JSC_CLASS, line) as RegExpExecArray | null;
      return match?.[1];
    } catch {
      return undefined;
    }
  };
  // Compared directly, so nothing a hook can replace later runs here.
  const check: SlotCheck = (value) => {
    const name = classOf(value);
    return name !== undefined && name !== "Object" && name !== "ProxyObject" && name !== "Array";
  };
  const ordinary: object[] = [
    { command: "x" },
    setPrototypeOf({ command: "x" }, null) as object,
    parse('{"command":"x"}') as object,
    freeze({ command: "x" }),
    new Proxy({}, {}),
  ];
  if (!ordinary.every((value) => ORDINARY_ENGINE_CLASSES.includes(classOf(value) ?? ""))) return undefined;
  const special: (() => object)[] = [() => Object(1n) as object, () => Object(Symbol("slot")) as object];
  if (typeof Blob === "function") special.push(() => new Blob(["x"]));
  for (const make of special)
    for (const prototype of [Object.prototype, null])
      if (!check(setPrototypeOf(make(), prototype) as object)) return undefined;
  return check;
}

/** The slot checks this runtime (or the one given) can make, in the order the walk asks them. */
export function slotChecksFor(runtime: SlotRuntime): SlotCheck[] {
  const { isView } = runtime;
  const checks: SlotCheck[] = [(value) => isView(value)];
  for (const name of UTIL_SLOT_PREDICATES) {
    const predicate = runtime.types?.[name];
    if (typeof predicate === "function") checks.push(predicate as SlotCheck);
  }
  const engine = engineClassCheck(runtime.jsc, runtime.Blob);
  if (engine !== undefined) checks.push(engine);
  return checks;
}

/** `bun:jsc`, where this runtime has it: `process.getBuiltinModule` answers undefined on Node. */
function loadJsc(): SlotRuntime["jsc"] {
  const host = globalThis as { process?: { getBuiltinModule?: unknown } };
  const getBuiltinModule = host.process?.getBuiltinModule;
  if (typeof getBuiltinModule !== "function") return undefined;
  try {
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
