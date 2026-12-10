import * as util from "node:util";

/*
 * Slot checks for the JSON walk (json.ts, rule (f)): whether an object
 * carries an internal slot that gives it a meaning no own property shows (a
 * typed array's elements, a Date's time, a Map's entries, a boxed
 * primitive's value). Each asks the engine what kind of object it is: no
 * property is read, no Proxy trap runs (a Proxy has no such slot), nothing a
 * hook defines is called, and nothing is thrown. Everything here is taken
 * when the SDK loads, so a hook that later replaces a global, or a method
 * on a built-in prototype, cannot change an answer.
 *
 * A runtime may lack some of them. Each one missing is left out, and the
 * kinds only it tells go undetected there, their copy holding their own
 * enumerable data properties as before; the module still loads, since a
 * shim that failed to load would run no hook at all. `node:util` itself is
 * imported statically, so a runtime without that module fails to load the
 * SDK: every supported runtime has it.
 *
 * Observed per kind, with each kind given Object.prototype and null
 * (.capture/sdk-slot-checks, 2026-12-10): Node 22.22.2 and 24.23.0, and Bun
 * 1.4.2 and 1.4.4, tell every kind below through `ArrayBuffer.isView` and
 * `node:util`'s `types`. Bun 1.3.14, which OpenCode 1.18.18 is built with,
 * tells every kind but two that way: its `types.isBoxedPrimitive` (and
 * `isBigIntObject`, `isSymbolObject`) recognize a boxed BigInt or Symbol by
 * its original structure, which changing its prototype replaces. There the
 * engine's own description of the object, from Bun's `bun:jsc`, still names
 * its class, and is used for those two kinds only, after it has shown at
 * load that it tells them from a plain object; a runtime where it cannot is
 * left without them.
 */

/** A slot check: whether `value` carries one of the slots it tells. */
export type SlotCheck = (value: object) => boolean;

/** What the slot checks are built from: this runtime's own, unless a test stands in for one. */
export interface SlotRuntime {
  /** `ArrayBuffer.isView`. */
  isView: (value: unknown) => boolean;
  /** `node:util`'s `types`, or what this runtime has of it. */
  types: Readonly<Record<string, unknown>> | undefined;
  /** Bun's `bun:jsc` module, where the runtime has one. */
  jsc: { readonly jscDescribe?: unknown } | undefined;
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

const { setPrototypeOf } = Object;
const regExpExec = RegExp.prototype.exec;
const { call } = Function.prototype;

/**
 * The class name in a `jscDescribe` line, such as `BigInt` in
 * `Object: 0x… (Structure 0x…:[0x…/16812480, BigInt, (0/0, 0/0){}, …`.
 */
const JSC_CLASS = /Structure 0x[0-9A-Fa-f]+:\[0x[0-9A-Fa-f]+\/\d+, ([A-Za-z]+),/;

/** The kinds the `bun:jsc` check is for, made with the given prototype. */
function boxedBigIntAndSymbol(prototype: object | null): object[] {
  return [setPrototypeOf(Object(1n), prototype) as object, setPrototypeOf(Object(Symbol("slot")), prototype) as object];
}

/**
 * A check for a boxed BigInt or Symbol from the engine's own description,
 * or undefined unless it tells both, with either prototype, from a plain
 * object, a null-prototype one and a Proxy.
 */
function jscBoxedCheck(jsc: SlotRuntime["jsc"]): SlotCheck | undefined {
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
  const check: SlotCheck = (value) => {
    const name = classOf(value);
    return name === "BigInt" || name === "Symbol";
  };
  const plain = [{ command: "x" }, setPrototypeOf({ command: "x" }, null) as object, new Proxy({}, {})];
  if (plain.some(check)) return undefined;
  if (![...boxedBigIntAndSymbol(Object.prototype), ...boxedBigIntAndSymbol(null)].every(check)) return undefined;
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
  const told = (value: object) => checks.some((check) => check(value));
  const boxed = [...boxedBigIntAndSymbol(Object.prototype), ...boxedBigIntAndSymbol(null)];
  if (!boxed.every(told)) {
    const fallback = jscBoxedCheck(runtime.jsc);
    if (fallback !== undefined) checks.push(fallback);
  }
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
  }),
);
