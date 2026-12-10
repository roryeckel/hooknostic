// Records, per kind, whether the SDK's JSON walk refuses an object once its
// prototype is changed to Object.prototype or null, which check decided it,
// and, when it is accepted, what the copy holds.
//
//   <runtime> .capture/sdk-slot-checks/probe.mjs <out.json>
//
// Run from the repository root after `pnpm build`: it loads the built SDK
// (packages/sdk/dist). It starts no harness and reads no environment.
import { writeFileSync } from "node:fs";
import { types } from "node:util";

const dist = new URL("../../packages/sdk/dist/", import.meta.url);
const sdk = await import(new URL("index.js", dist).href);
const slots = await import(new URL("slots.js", dist).href);
const out = process.argv[2];
if (out === undefined) throw new Error("usage: <runtime> probe.mjs <out.json>");

const runtime = typeof Bun === "undefined" ? `node ${process.versions.node}` : `bun ${Bun.version}`;
const wasm = new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]);
const opened = [];
const portClose = MessagePort.prototype.close;
const broadcastClose = BroadcastChannel.prototype.close;
const openChannel = () => {
  const channel = new MessageChannel();
  const { port1, port2 } = channel;
  opened.push(() => (portClose.call(port1), portClose.call(port2)));
  return { channel, port1 };
};
const kinds = {
  // Language built-ins rule (f) names.
  "typed array": () => new Uint8Array(2),
  DataView: () => new DataView(new ArrayBuffer(1)),
  ArrayBuffer: () => new ArrayBuffer(1),
  SharedArrayBuffer: () => new SharedArrayBuffer(1),
  "Boolean wrapper": () => Object(false),
  "Number wrapper": () => Object(1),
  "String wrapper": () => Object("ab"),
  "BigInt wrapper": () => Object(1n),
  "Symbol wrapper": () => Object(Symbol("x")),
  Date: () => new Date(0),
  RegExp: () => /x/,
  Map: () => new Map(),
  Set: () => new Set(),
  WeakMap: () => new WeakMap(),
  WeakSet: () => new WeakSet(),
  "Map iterator": () => new Map().keys(),
  "Set iterator": () => new Set().values(),
  generator: () => (function* () {})(),
  "async generator": () => (async function* () {})(),
  Promise: () => Promise.resolve(1),
  Error: () => new Error("x"),
  // Language built-ins with no node:util predicate.
  WeakRef: () => new WeakRef({}),
  FinalizationRegistry: () => new FinalizationRegistry(() => {}),
  "Array iterator": () => [][Symbol.iterator](),
  "String iterator": () => ""[Symbol.iterator](),
  "Intl.DateTimeFormat": () => new Intl.DateTimeFormat("en"),
  "Intl.NumberFormat": () => new Intl.NumberFormat("en"),
  "Intl.Collator": () => new Intl.Collator("en"),
  "Intl.PluralRules": () => new Intl.PluralRules("en"),
  "Intl.RelativeTimeFormat": () => new Intl.RelativeTimeFormat("en"),
  "Intl.ListFormat": () => new Intl.ListFormat("en"),
  "Intl.Locale": () => new Intl.Locale("en"),
  "Intl.Segmenter": () => new Intl.Segmenter("en"),
  "Intl.DisplayNames": () => new Intl.DisplayNames("en", { type: "region" }),
  "Temporal.Instant": globalThis.Temporal ? () => globalThis.Temporal.Now.instant() : undefined,
  "WebAssembly.Module": () => new WebAssembly.Module(wasm),
  "WebAssembly.Instance": () => new WebAssembly.Instance(new WebAssembly.Module(wasm)),
  "WebAssembly.Memory": () => new WebAssembly.Memory({ initial: 1 }),
  "WebAssembly.Table": () => new WebAssembly.Table({ initial: 1, element: "anyfunc" }),
  "WebAssembly.Global": () => new WebAssembly.Global({ value: "i32" }, 1),
  // Host objects.
  Blob: () => new Blob(["x"]),
  File: () => new File(["x"], "f.txt"),
  URL: () => new URL("http://example.invalid/"),
  URLSearchParams: () => new URLSearchParams("a=1"),
  Headers: () => new Headers({ a: "1" }),
  Request: () => new Request("http://example.invalid/"),
  Response: () => new Response("x"),
  FormData: () => new FormData(),
  ReadableStream: () => new ReadableStream(),
  WritableStream: () => new WritableStream(),
  TransformStream: () => new TransformStream(),
  AbortController: () => new AbortController(),
  AbortSignal: () => new AbortController().signal,
  EventTarget: () => new EventTarget(),
  Event: () => new Event("x"),
  TextEncoder: () => new TextEncoder(),
  TextDecoder: () => new TextDecoder(),
  DOMException: () => new DOMException("x"),
  // Ports and channels are closed at the end through the built-ins taken
  // here, since a changed prototype no longer offers them.
  MessageChannel: () => openChannel().channel,
  MessagePort: () => openChannel().port1,
  BroadcastChannel: () => {
    const channel = new BroadcastChannel("hkn-slot-probe");
    opened.push(() => broadcastClose.call(channel));
    return channel;
  },
  Buffer: () => Buffer.from("x"),
};

const present = slots.UTIL_SLOT_PREDICATES.filter((name) => typeof types[name] === "function");
// ArrayBuffer.isView, one check per node:util predicate present, then the
// engine-class check when it passed its load-time check.
const engineCheck =
  slots.RUNTIME_SLOT_CHECKS.length === 1 + present.length + 1 ? slots.RUNTIME_SLOT_CHECKS.at(-1) : undefined;

// The engine's class for an object, read straight from bun:jsc with the
// pattern slots.ts parses, independent of which classes the SDK refuses.
const getBuiltinModule = process.getBuiltinModule;
const jsc = typeof getBuiltinModule === "function" ? getBuiltinModule.call(process, "bun:jsc") : undefined;
const engineClassOf = (value) => {
  if (typeof jsc?.jscDescribe !== "function") return null;
  return slots.JSC_CLASS.exec(String(jsc.jscDescribe(value)))?.[1] ?? null;
};

/**
 * What refuses `value` without the engine-class check, asked in the walk's
 * order, or null when only that check could: `ArrayBuffer.isView`, a
 * `node:util` predicate, an own key rules (c) or (e) refuse, or an own value
 * that is itself refused.
 */
function refusedWithoutEngineBy(value) {
  if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) return "rule (a)";
  if (ArrayBuffer.isView(value)) return "ArrayBuffer.isView";
  const predicate = present.find((name) => types[name](value));
  if (predicate !== undefined) return `node:util ${predicate}`;
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (typeof key === "symbol") return `rule (c): own symbol key ${key.toString()}`;
    if (!descriptor.enumerable) return `rule (c): own non-enumerable key ${key}`;
    if (!("value" in descriptor)) return `rule (e): own accessor ${key}`;
    const nested = sdk.findNonJsonPath(descriptor.value);
    if (nested !== undefined) return `nested value at $.${key}`;
  }
  return null;
}

const judge = (make, prototype) => {
  const value = Object.setPrototypeOf(make(), prototype);
  try {
    value.command = "x";
  } catch {
    // Not extensible: judged without the extra key.
  }
  const engineClass = engineClassOf(value);
  const withoutEngine = refusedWithoutEngineBy(value);
  const path = sdk.findNonJsonPath(value);
  if (path === undefined)
    return { refused: false, engineClass, refusedWithoutEngineBy: withoutEngine, copy: sdk.copyJsonValue(value, { freeze: false }) };
  return {
    refused: true,
    by: withoutEngine ?? (engineCheck?.(value) ? `engine class ${engineClass}` : "other"),
    engineClass,
    refusedWithoutEngineBy: withoutEngine,
  };
};
const rows = [];
for (const [kind, make] of Object.entries(kinds)) {
  if (make === undefined) {
    rows.push({ kind, available: false });
    continue;
  }
  try {
    make();
  } catch (error) {
    rows.push({ kind, available: false, error: String(error).slice(0, 120) });
    continue;
  }
  rows.push({ kind, available: true, objectPrototype: judge(make, Object.prototype), nullPrototype: judge(make, null) });
}
// Records the walk must keep accepting, in the shapes a hook or a host can make them.
const vm = await import("node:vm");
const dictionary = { a: 1, b: 2, c: 3 };
delete dictionary.b;
const controls = {
  "plain record": { command: "x" },
  "null-prototype record": Object.setPrototypeOf({ command: "x" }, null),
  "parsed record": JSON.parse('{"command":"x","n":[1,{"a":null}]}'),
  "frozen record": Object.freeze({ command: "x" }),
  "sealed record": Object.seal({ command: "x" }),
  "non-extensible record": Object.preventExtensions({ command: "x" }),
  "dictionary-mode record": dictionary,
  "record with 5000 keys": Object.fromEntries(Array.from({ length: 5000 }, (_, i) => [`k${i}`, i])),
  "record with numeric keys": { 0: "a", 1: "b" },
  "structured-cloned record": structuredClone({ command: "x" }),
  "null-prototype record from another realm": vm.runInNewContext('Object.assign(Object.create(null), { command: "x" })'),
  "the SDK's own frozen copy": sdk.copyJsonValue({ command: "x", nested: { a: [1] } }, { freeze: true }),
  "Proxy of a record": new Proxy({ command: "x" }, {}),
  "record with BigInt and Symbol keys": { BigInt: 1, Symbol: "x" },
};
// A record from another realm has that realm's Object.prototype, which rule (a)
// refuses as it has since the 2026-12-09 amendment; recorded, not a control.
const crossRealmRecordRefusedAt = sdk.findNonJsonPath(vm.runInNewContext('({ command: "x" })')) ?? null;
const walkAcceptsControls = Object.fromEntries(
  Object.entries(controls).map(([name, value]) => [name, sdk.findNonJsonPath(value) === undefined]),
);
const controlEngineClasses = Object.fromEntries(
  Object.entries(controls).map(([name, value]) => [name, engineClassOf(value)]),
);
for (const close of opened) close();
writeFileSync(
  out,
  JSON.stringify(
    {
      runtime,
      utilPredicatesMissing: slots.UTIL_SLOT_PREDICATES.filter((name) => !present.includes(name)),
      engineClassCheckInUse: engineCheck !== undefined,
      walkAcceptsControls,
      controlEngineClasses,
      crossRealmRecordRefusedAt,
      rows,
    },
    null,
    2,
  ) + "\n",
);
// A message port or channel left open would keep the event loop alive.
process.exit(0);
