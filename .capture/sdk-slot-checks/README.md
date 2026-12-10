# SDK slot checks per JavaScript runtime

**Question.** The SDK's JSON walk (`packages/sdk/src/json.ts`, rule (f)) refuses an
object the engine or the host made with state no own property shows, such as a typed
array, a `Date`, a boxed primitive or a `Blob`, even when its prototype was changed to
`Object.prototype` or null. It tells such an object with checks that read no property,
run no Proxy trap and throw nothing (`packages/sdk/src/slots.ts`). Which kinds does each
runtime a shim runs in refuse, by which check, and what does the copy of a kind it does
not refuse hold?

The walk runs in the runtime of whatever process loads a shim. For the in-process
OpenCode shims that is the Bun build OpenCode ships with; for the others it is Node.

This probe drives no harness. It is not a capture runner in the sense of
`.capture/README.md`: it starts no session, spawns no child and reads no environment, so
`--scratch` and `HKN_CAPTURE_DIR` do not apply.

## Which runtimes

| Runtime | Why |
|---|---|
| Node 22.22.2 | `.github/node/compatibility/.node-version` |
| Node 24.23.0 | `.github/node/{ci,playback,publishing}/.node-version` |
| Bun 1.3.14 | OpenCode 1.18.18's `packageManager` |
| Bun 1.4.2 | OpenCode 2.0.17's `packageManager` |
| Bun 1.4.4 | OpenCode 1.19.6's, 2.4.6's and 2.5.0's `packageManager` |

The Bun builds come from the `packageManager` field of OpenCode's root `package.json` at
the tags `v1.18.18`, `v1.19.6`, `v2.0.17`, `v2.4.6` and `v2.5.0` (upstream
`anomalyco/opencode`, read 2026-12-10). This is weaker provenance than a capture: the
Bun version inside each shipped OpenCode binary was not read, and other OpenCode builds
in the supported ranges were not looked up.

## Method

2026-12-10, Windows x64. Each runtime was installed into an empty scratch folder outside
the checkout, never globally, and run by absolute path. npm picked the
`@oven/bun-windows-x64-baseline` binary for Bun 1.3.14 and `bun`'s own for 1.4.2 and
1.4.4.

```sh
npm install --prefix <scratch>/bun-1.3.14 bun@1.3.14
npm install --prefix <scratch>/bun-1.4.2 bun@1.4.2
npm install --prefix <scratch>/bun-1.4.4 bun@1.4.4
npm install --prefix <scratch>/node-22.22.2 node@22.22.2
npm install --prefix <scratch>/node-24.23.0 node@24.23.0
pnpm build
<runtime> .capture/sdk-slot-checks/probe.mjs <out.json>   # from the repository root
<runtime> .capture/sdk-slot-checks/shim.mjs               # from the repository root
```

`probe.mjs` loads the built SDK. For each kind it gives a fresh object `Object.prototype`
and, separately, null, adds an enumerable `command`, and records:

- whether `findNonJsonPath` refuses it;
- if so, which check decided it, asked in the walk's order (`ArrayBuffer.isView`, a
  `node:util` predicate, the engine-class check, or a symbol-keyed, non-enumerable or
  accessor own property, which rules (c) and (e) refuse);
- if not, the copy `copyJsonValue` makes.

It also records whether `slots.ts` turned on its engine-class check, and that 14 records
the walk must keep accepting are accepted: plain, null-prototype, parsed, frozen,
sealed, non-extensible, dictionary-mode, 5000-key, numeric-key, structured-cloned, a
null-prototype one from another realm, the SDK's own frozen copy, a Proxy of a record,
and one with `BigInt` and `Symbol` keys. Outputs are in `observations/<runtime>.json`.

## Observation

Every row is the same with `Object.prototype` and with null. Every runtime accepted all
14 controls, and no runtime lacked any `node:util` predicate the walk asks. The
engine-class check was in use on all three Bun builds and on neither Node.

| Kind | node 22.22.2 | node 24.23.0 | bun 1.3.14 | bun 1.4.2 | bun 1.4.4 |
|---|---|---|---|---|---|
| typed array | **refused** (ArrayBuffer.isView) | **refused** (ArrayBuffer.isView) | **refused** (ArrayBuffer.isView) | **refused** (ArrayBuffer.isView) | **refused** (ArrayBuffer.isView) |
| DataView | **refused** (ArrayBuffer.isView) | **refused** (ArrayBuffer.isView) | **refused** (ArrayBuffer.isView) | **refused** (ArrayBuffer.isView) | **refused** (ArrayBuffer.isView) |
| ArrayBuffer | **refused** (isAnyArrayBuffer) | **refused** (isAnyArrayBuffer) | **refused** (isAnyArrayBuffer) | **refused** (isAnyArrayBuffer) | **refused** (isAnyArrayBuffer) |
| SharedArrayBuffer | **refused** (isAnyArrayBuffer) | **refused** (isAnyArrayBuffer) | **refused** (isAnyArrayBuffer) | **refused** (isAnyArrayBuffer) | **refused** (isAnyArrayBuffer) |
| Boolean wrapper | **refused** (isBoxedPrimitive) | **refused** (isBoxedPrimitive) | **refused** (isBoxedPrimitive) | **refused** (isBoxedPrimitive) | **refused** (isBoxedPrimitive) |
| Number wrapper | **refused** (isBoxedPrimitive) | **refused** (isBoxedPrimitive) | **refused** (isBoxedPrimitive) | **refused** (isBoxedPrimitive) | **refused** (isBoxedPrimitive) |
| String wrapper | **refused** (isBoxedPrimitive) | **refused** (isBoxedPrimitive) | **refused** (isBoxedPrimitive) | **refused** (isBoxedPrimitive) | **refused** (isBoxedPrimitive) |
| BigInt wrapper | **refused** (isBoxedPrimitive) | **refused** (isBoxedPrimitive) | **refused** (engine class) | **refused** (isBoxedPrimitive) | **refused** (isBoxedPrimitive) |
| Symbol wrapper | **refused** (isBoxedPrimitive) | **refused** (isBoxedPrimitive) | **refused** (engine class) | **refused** (isBoxedPrimitive) | **refused** (isBoxedPrimitive) |
| Date | **refused** (isDate) | **refused** (isDate) | **refused** (isDate) | **refused** (isDate) | **refused** (isDate) |
| RegExp | **refused** (isRegExp) | **refused** (isRegExp) | **refused** (isRegExp) | **refused** (isRegExp) | **refused** (isRegExp) |
| Map | **refused** (isMap) | **refused** (isMap) | **refused** (isMap) | **refused** (isMap) | **refused** (isMap) |
| Set | **refused** (isSet) | **refused** (isSet) | **refused** (isSet) | **refused** (isSet) | **refused** (isSet) |
| WeakMap | **refused** (isWeakMap) | **refused** (isWeakMap) | **refused** (isWeakMap) | **refused** (isWeakMap) | **refused** (isWeakMap) |
| WeakSet | **refused** (isWeakSet) | **refused** (isWeakSet) | **refused** (isWeakSet) | **refused** (isWeakSet) | **refused** (isWeakSet) |
| Map iterator | **refused** (isMapIterator) | **refused** (isMapIterator) | **refused** (isMapIterator) | **refused** (isMapIterator) | **refused** (isMapIterator) |
| Set iterator | **refused** (isSetIterator) | **refused** (isSetIterator) | **refused** (isSetIterator) | **refused** (isSetIterator) | **refused** (isSetIterator) |
| generator | **refused** (isGeneratorObject) | **refused** (isGeneratorObject) | **refused** (isGeneratorObject) | **refused** (isGeneratorObject) | **refused** (isGeneratorObject) |
| async generator | **refused** (isGeneratorObject) | **refused** (isGeneratorObject) | **refused** (isGeneratorObject) | **refused** (isGeneratorObject) | **refused** (isGeneratorObject) |
| Promise | **refused** (isPromise) | **refused** (isPromise) | **refused** (isPromise) | **refused** (isPromise) | **refused** (isPromise) |
| Error | **refused** (isNativeError) | **refused** (isNativeError) | **refused** (isNativeError) | **refused** (isNativeError) | **refused** (isNativeError) |
| WeakRef | accepted, copy `{"command":"x"}` | accepted, copy `{"command":"x"}` | **refused** (engine class) | **refused** (engine class) | **refused** (engine class) |
| FinalizationRegistry | accepted, copy `{"command":"x"}` | accepted, copy `{"command":"x"}` | **refused** (engine class) | **refused** (engine class) | **refused** (engine class) |
| Array iterator | accepted, copy `{"command":"x"}` | accepted, copy `{"command":"x"}` | **refused** (engine class) | **refused** (engine class) | **refused** (engine class) |
| String iterator | accepted, copy `{"command":"x"}` | accepted, copy `{"command":"x"}` | **refused** (engine class) | **refused** (engine class) | **refused** (engine class) |
| Intl.DateTimeFormat | accepted, copy `{"command":"x"}` | accepted, copy `{"command":"x"}` | accepted, copy `{"command":"x"}` | accepted, copy `{"command":"x"}` | accepted, copy `{"command":"x"}` |
| Intl.NumberFormat | accepted, copy `{"command":"x"}` | accepted, copy `{"command":"x"}` | accepted, copy `{"command":"x"}` | accepted, copy `{"command":"x"}` | accepted, copy `{"command":"x"}` |
| Intl.Collator | accepted, copy `{"command":"x"}` | accepted, copy `{"command":"x"}` | accepted, copy `{"command":"x"}` | accepted, copy `{"command":"x"}` | accepted, copy `{"command":"x"}` |
| Intl.PluralRules | accepted, copy `{"command":"x"}` | accepted, copy `{"command":"x"}` | accepted, copy `{"command":"x"}` | accepted, copy `{"command":"x"}` | accepted, copy `{"command":"x"}` |
| Intl.RelativeTimeFormat | accepted, copy `{"command":"x"}` | accepted, copy `{"command":"x"}` | accepted, copy `{"command":"x"}` | accepted, copy `{"command":"x"}` | accepted, copy `{"command":"x"}` |
| Intl.ListFormat | accepted, copy `{"command":"x"}` | accepted, copy `{"command":"x"}` | accepted, copy `{"command":"x"}` | accepted, copy `{"command":"x"}` | accepted, copy `{"command":"x"}` |
| Intl.Locale | accepted, copy `{"command":"x"}` | accepted, copy `{"command":"x"}` | accepted, copy `{"command":"x"}` | accepted, copy `{"command":"x"}` | accepted, copy `{"command":"x"}` |
| Intl.Segmenter | accepted, copy `{"command":"x"}` | accepted, copy `{"command":"x"}` | accepted, copy `{"command":"x"}` | accepted, copy `{"command":"x"}` | accepted, copy `{"command":"x"}` |
| Intl.DisplayNames | accepted, copy `{"command":"x"}` | accepted, copy `{"command":"x"}` | accepted, copy `{"command":"x"}` | accepted, copy `{"command":"x"}` | accepted, copy `{"command":"x"}` |
| Temporal.Instant | n/a | n/a | n/a | accepted, copy `{"command":"x"}` | accepted, copy `{"command":"x"}` |
| WebAssembly.Module | accepted, copy `{"command":"x"}` | accepted, copy `{"command":"x"}` | **refused** (engine class) | **refused** (engine class) | **refused** (engine class) |
| WebAssembly.Instance | accepted, copy `{"command":"x"}` | accepted, copy `{"command":"x"}` | **refused** (engine class) | **refused** (engine class) | **refused** (engine class) |
| WebAssembly.Memory | accepted, copy `{"command":"x"}` | accepted, copy `{"command":"x"}` | **refused** (engine class) | **refused** (engine class) | **refused** (engine class) |
| WebAssembly.Table | accepted, copy `{"command":"x"}` | accepted, copy `{"command":"x"}` | **refused** (engine class) | **refused** (engine class) | **refused** (engine class) |
| WebAssembly.Global | accepted, copy `{"command":"x"}` | accepted, copy `{"command":"x"}` | **refused** (engine class) | **refused** (engine class) | **refused** (engine class) |
| Blob | **refused** (rule (c), symbol key kHandle) | **refused** (rule (c), symbol key kHandle) | **refused** (engine class) | **refused** (engine class) | **refused** (engine class) |
| File | **refused** (rule (c), symbol key kHandle) | **refused** (rule (c), symbol key kHandle) | **refused** (engine class) | **refused** (engine class) | **refused** (engine class) |
| URL | accepted, copy `{"command":"x"}` | accepted, copy `{"command":"x"}` | **refused** (engine class) | **refused** (engine class) | **refused** (engine class) |
| URLSearchParams | accepted, copy `{"command":"x"}` | accepted, copy `{"command":"x"}` | **refused** (engine class) | **refused** (engine class) | **refused** (engine class) |
| Headers | accepted, copy `{"command":"x"}` | accepted, copy `{"command":"x"}` | **refused** (engine class) | **refused** (engine class) | **refused** (engine class) |
| Request | **refused** (rule (c), symbol key dispatcher) | accepted, copy `{"command":"x"}` | **refused** (engine class) | **refused** (engine class) | **refused** (engine class) |
| Response | **refused** (rule (c), symbol key state) | accepted, copy `{"command":"x"}` | **refused** (engine class) | **refused** (engine class) | **refused** (engine class) |
| FormData | **refused** (rule (c), symbol key state) | accepted, copy `{"command":"x"}` | **refused** (engine class) | **refused** (engine class) | **refused** (engine class) |
| ReadableStream | **refused** (rule (c), symbol key kType) | **refused** (rule (c), symbol key kType) | **refused** (engine class) | **refused** (engine class) | **refused** (engine class) |
| WritableStream | **refused** (rule (c), symbol key kType) | **refused** (rule (c), symbol key kType) | **refused** (engine class) | **refused** (engine class) | **refused** (engine class) |
| TransformStream | **refused** (rule (c), symbol key kType) | **refused** (rule (c), symbol key kType) | **refused** (engine class) | **refused** (engine class) | **refused** (engine class) |
| AbortController | accepted, copy `{"command":"x"}` | accepted, copy `{"command":"x"}` | **refused** (engine class) | **refused** (engine class) | **refused** (engine class) |
| AbortSignal | **refused** (rule (c), symbol key kEvents) | **refused** (rule (c), symbol key kEvents) | **refused** (engine class) | **refused** (engine class) | **refused** (engine class) |
| EventTarget | **refused** (rule (c), symbol key kEvents) | **refused** (rule (c), symbol key kEvents) | **refused** (engine class) | **refused** (engine class) | **refused** (engine class) |
| Event | **refused** (rule (c), symbol key type) | **refused** (rule (c), symbol key type) | **refused** (engine class) | **refused** (engine class) | **refused** (engine class) |
| TextEncoder | **refused** (rule (c), symbol key encoder) | **refused** (rule (c), symbol key encoder) | **refused** (engine class) | **refused** (engine class) | **refused** (engine class) |
| TextDecoder | **refused** (rule (c), symbol key decoder) | **refused** (rule (c), symbol key decoder) | **refused** (engine class) | **refused** (engine class) | **refused** (engine class) |
| DOMException | **refused** (isNativeError) | **refused** (isNativeError) | **refused** (engine class) | **refused** (engine class) | **refused** (engine class) |
| MessageChannel | **refused** (nested: $.port1) | **refused** (nested: $.port1) | **refused** (engine class) | **refused** (engine class) | **refused** (engine class) |
| MessagePort | **refused** (rule (c), symbol key kEvents) | **refused** (rule (c), symbol key kEvents) | **refused** (engine class) | **refused** (engine class) | **refused** (engine class) |
| BroadcastChannel | **refused** (rule (c), symbol key kEvents) | **refused** (rule (c), symbol key kEvents) | **refused** (engine class) | **refused** (engine class) | **refused** (engine class) |
| Buffer | **refused** (ArrayBuffer.isView) | **refused** (ArrayBuffer.isView) | **refused** (ArrayBuffer.isView) | **refused** (ArrayBuffer.isView) | **refused** (ArrayBuffer.isView) |

Totals refused, of the kinds available: Node 22.22.2 39 of 61, Node 24.23.0 36 of 61,
Bun 1.3.14 52 of 61, Bun 1.4.2 and 1.4.4 52 of 62 (`Temporal` exists from 1.4.2).

A record from another realm (`node:vm`) is refused at `$` on every runtime, because its
prototype is that realm's `Object.prototype`. That is rule (a), unchanged since the
2026-12-09 amendment. A null-prototype record from another realm is accepted.

**Where each check comes from.**

- **Node** refuses many host objects only because Node implements them with
  symbol-keyed own properties, which rule (c) refuses: `Blob`, `File`, the streams,
  `EventTarget`, `AbortSignal`, `Event`, `MessagePort`, `BroadcastChannel`,
  `TextEncoder`, `TextDecoder`, and on Node 22 also `Request`, `Response` and
  `FormData`. Node 24's undici keeps `Request`, `Response` and `FormData` in private
  fields instead, so there they are accepted.
- **Node cannot detect the rest without breaking the walk's rules.** `URL`,
  `URLSearchParams`, `Headers`, `AbortController`, `WeakRef`, `FinalizationRegistry`,
  the array and string iterators, `Intl`, and `WebAssembly` objects keep their state in
  private fields or in internal slots no `node:util` predicate names. The only other
  ways to tell them call a brand-checking method that throws for every other object, or
  read properties. Their copy holds only their own enumerable data.
- **Bun** refuses every one of those through the engine-class check, except `Intl` and
  `Temporal` objects. `jscDescribe` names their class `Object`, like a plain record's.

**On Bun 1.3.14**, `node:util`'s `isBoxedPrimitive`, `isBigIntObject` and
`isSymbolObject` all answer false for a boxed BigInt or Symbol whose prototype changed,
and true for one with its own. Bun's own source agrees: at `bun-v1.3.14`,
`src/jsc/modules/NodeUtilTypesModule.cpp` (lines 320–344) recognizes those two by their
original structure, which a prototype change replaces. Bun 1.4.2 and 1.4.4 tell them
either way. On 1.3.14 they are refused only by the engine-class check.

**The engine-class check.** `process.getBuiltinModule("bun:jsc")` returns Bun's module,
and Node returns undefined. Its `jscDescribe(value)` returns a line that names the
engine's class of the object, which a prototype change leaves alone. For example, a
boxed BigInt given `Object.prototype` reads
`Object: 0x… with butterfly 0x… (Structure 0x…:[0x…/16812480, BigInt, (0/0, 0/0){}, NonArray, ChangePrototype…`.

- **Class names seen:** every accepted control reads `Object`, and a Proxy
  `ProxyObject`. Host objects read their own class (`Blob` for a `Blob` or `File`, `URL`,
  `Headers`, `WeakRef`, `WebAssembly.Module`, `String Iterator`…).
- **No trap runs:** describing a Proxy whose `getPrototypeOf` and `ownKeys` traps logged
  ran neither trap.
- **Cost:** one call took about 1.6 µs for a small record, and about 700 µs for a
  5000-key record, since the line lists the property table. That is one call more per
  non-array object the walk visits on Bun.
- **Gating:** `jscDescribe` is a debugging aid, not a documented API, so `slots.ts` uses
  the check only after it shows, when the SDK loads, that it names five shapes as
  ordinary (plain, null-prototype, parsed and frozen records, and a Proxy) and three as
  something else (a boxed BigInt, a boxed Symbol and a `Blob`, each with either changed
  prototype). Otherwise the check is not used, and the kinds only it tells are accepted
  on that runtime. A line it cannot parse tells nothing.

## What the deleted validator test covered

Before the walk asked for slots, `packages/adapter-opencode/src/validate.test.ts` (as
at `4e44c749`) fed OpenCode's validator these values directly, each given
`Object.prototype` and a `command`: a typed array, a `DataView`, an `ArrayBuffer`, a
`Date`, a `RegExp`, a `Map`, a `Set`, an `Error`, a Boolean, Number, String and BigInt
wrapper, and a `Blob`; and `{ run: () => undefined }`. The validator refused each by
cloning it with `structuredClone` and requiring a plain record back.

- **On the real path**, dispatch gives the validator its own copy (the 2026-12-09
  amendment), made of plain records and arrays. So the clone could catch nothing the
  walk had not, and, by that order of the code, the `Blob` was lost from the merge of
  that amendment on. That commit was not re-run; the loss was observed at `31f363b2`,
  above. The unit test never noticed, because it called the validator directly.
- **Now**, every one of those values is refused by the walk on all five runtimes, per
  the table: the `Blob` by rule (c) on Node and by its engine class on Bun. The function
  value is refused there too, as a non-JSON value.

Running the clone on the hook's own value instead would read that value a second time,
which the amendment forbids. So the refusals now live in the walk, at the one read.

## Through the OpenCode shims

`shim.mjs` loads the built OpenCode shim bundle (`packages/cli/dist/shims/opencode.mjs`,
which leaves the SDK external). It drives one call per case through each entry point:
`createHooknosticHooks` for v1, and `setupOpenCodeV2`'s registered `execute.before` for
v2. A hook returns, as `replaceInput`, a `Blob`, a `File`, a `URL`, a `WeakRef`, a boxed
BigInt or a typed array, each given `Object.prototype` and a `command`, or a plain record
as a control. Each case runs under `onHookError: "continue"` and `"block"`. The outputs
are `observations/shim-fixed.txt` and `observations/shim-31f363b2.txt`.

- **With the fix:**
  - On the three Bun builds, every slotted value left the tool input
    `{"command":"echo original"}` and reported HN401. Under `block`, the call was
    blocked.
  - On Node, all but `URL` and `WeakRef` did the same. Those two were written as
    `{"command":"echo rewritten"}`, which is their own enumerable data and nothing else.
  - The control was written everywhere.
- **Before, at `31f363b2`:** that commit's `slots.ts` and SDK tests, with the whole tree
  rebuilt. On all three Bun builds, the `Blob`, `File`, `URL` and `WeakRef` were written
  with no report, through both shims, under `continue` and under `block` alike. Node was
  as with the fix.

## Consequences

- On Bun, the walk refuses natively implemented host objects whatever their prototype,
  while the engine-class check passes its load-time check. On Bun 1.3.14 that includes a
  boxed BigInt or Symbol.
- What is not refused is written as its own enumerable JSON data only.
- `packages/sdk/src/slots.test.ts` pins Node's per-kind behaviour. It also stands in for
  Bun's `node:util` and `jscDescribe` to pin the engine-class check and its gating,
  since CI runs no Bun. `packages/sdk/src/json.test.ts` pins the guarantee for each
  host kind: refused, or copied as exactly its own enumerable data. This record is the
  evidence for the Bun rows.
- A newer Bun whose `jscDescribe` line changes form fails the load-time check. The
  kinds only that check tells are then accepted there, rather than plain records being
  refused. Re-run both scripts when OpenCode moves to a Bun build not listed here.
