// Records, per kind, which slot checks a JavaScript runtime makes and whether
// the SDK's JSON walk refuses the kind once its prototype is changed.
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
const kinds = {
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
  Promise: () => Promise.resolve(1),
  Error: () => new Error("x"),
};
const present = slots.UTIL_SLOT_PREDICATES.filter((name) => typeof types[name] === "function");
// One check for ArrayBuffer.isView, one per node:util predicate present, and
// one more when the bun:jsc check is in use.
const jscCheckInUse = slots.RUNTIME_SLOT_CHECKS.length === 1 + present.length + 1;
const ask = (value) => {
  const hits = [];
  if (ArrayBuffer.isView(value)) hits.push("isView");
  for (const name of [...present, "isBigIntObject", "isSymbolObject"])
    if (typeof types[name] === "function" && types[name](value)) hits.push(name);
  return hits.join("+") || "-";
};
const refused = (value) => sdk.findNonJsonPath(value) === "$";
const posed = (make, prototype) => Object.assign(Object.setPrototypeOf(make(), prototype), { command: "x" });
const rows = Object.entries(kinds).map(([kind, make]) => ({
  kind,
  utilOwnPrototype: ask(make()),
  utilObjectPrototype: ask(posed(make, Object.prototype)),
  utilNullPrototype: ask(posed(make, null)),
  walkRefusesObjectPrototype: refused(posed(make, Object.prototype)),
  walkRefusesNullPrototype: refused(posed(make, null)),
}));
const controls = {
  "plain record": { command: "x" },
  "null-prototype record": Object.setPrototypeOf({ command: "x" }, null),
  "Proxy of a record": new Proxy({ command: "x" }, {}),
};
const walkAcceptsControls = Object.fromEntries(
  Object.entries(controls).map(([name, value]) => [name, sdk.findNonJsonPath(value) === undefined]),
);
writeFileSync(
  out,
  JSON.stringify(
    {
      runtime,
      utilPredicatesMissing: slots.UTIL_SLOT_PREDICATES.filter((name) => !present.includes(name)),
      jscCheckInUse,
      walkAcceptsControls,
      rows,
    },
    null,
    2,
  ) + "\n",
);
