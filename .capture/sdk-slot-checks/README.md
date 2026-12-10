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
- `engineClass`: the engine's class for it, read straight from `bun:jsc`'s `jscDescribe`
  with the pattern `slots.ts` parses (null on Node), whatever the SDK's list holds;
- `refusedWithoutEngineBy`: what refuses it when the engine-class check is left out of
  the SDK's walk at every depth, or null when only that check could. The verdict comes
  from that engine-free walk (`findNonJsonPathWithSlotChecks` in `json.ts`, given this
  runtime's slot checks without the engine check), and `classify.mjs` labels it:
  `ArrayBuffer.isView`, a `node:util` predicate, an own symbol-keyed, non-enumerable
  or accessor property, which rules (c) and (e) refuse, or a nested value refused
  deeper. `packages/sdk/src/slots-probe.test.ts` checks that a kind only the engine
  check refuses, nested one level down, is reported as not refused without it;
- if refused, `by`: that same reason, or the engine class that refused it;
- if not refused, the copy `copyJsonValue` makes.

It also records whether `slots.ts` turned on its engine-class check, and that 14 records
the walk must keep accepting are accepted, with the engine class of each: plain,
null-prototype, parsed, frozen, sealed, non-extensible, dictionary-mode, 5000-key,
numeric-key, structured-cloned, a null-prototype one from another realm, the SDK's own
frozen copy, a Proxy of a record, and one with `BigInt` and `Symbol` keys. Outputs are
in `observations/<runtime>.json`.

## Observation

Every kind gives the same answer with `Object.prototype` and with null. Every runtime
accepted all 14 controls, and no runtime lacked any `node:util` predicate the walk asks.
The engine-class check was in use on all three Bun builds and on neither Node. Every
control's engine class was `Object`, and a Proxy's `ProxyObject`.

Each cell is a tier:

- **T1:** refused by a check that does not depend on Bun's engine-class self-check.
- **T2:** refused only by the engine-class check, and so only while it passes its
  load-time check and lists that class.
- **ND:** not detected. The copy, and so what an adapter writes, is only the object's
  own enumerable data.
- **not present:** the runtime has no such object, so nothing is established there.

| Kind | Node 22.22.2 | Node 24.23.0 | Bun 1.3.14 | Bun 1.4.2 | Bun 1.4.4 |
|---|---|---|---|---|---|
| typed array | T1 (ArrayBuffer.isView) | T1 (ArrayBuffer.isView) | T1 (ArrayBuffer.isView) | T1 (ArrayBuffer.isView) | T1 (ArrayBuffer.isView) |
| DataView | T1 (ArrayBuffer.isView) | T1 (ArrayBuffer.isView) | T1 (ArrayBuffer.isView) | T1 (ArrayBuffer.isView) | T1 (ArrayBuffer.isView) |
| ArrayBuffer | T1 (isAnyArrayBuffer) | T1 (isAnyArrayBuffer) | T1 (isAnyArrayBuffer) | T1 (isAnyArrayBuffer) | T1 (isAnyArrayBuffer) |
| SharedArrayBuffer | T1 (isAnyArrayBuffer) | T1 (isAnyArrayBuffer) | T1 (isAnyArrayBuffer) | T1 (isAnyArrayBuffer) | T1 (isAnyArrayBuffer) |
| Boolean wrapper | T1 (isBoxedPrimitive) | T1 (isBoxedPrimitive) | T1 (isBoxedPrimitive) | T1 (isBoxedPrimitive) | T1 (isBoxedPrimitive) |
| Number wrapper | T1 (isBoxedPrimitive) | T1 (isBoxedPrimitive) | T1 (isBoxedPrimitive) | T1 (isBoxedPrimitive) | T1 (isBoxedPrimitive) |
| String wrapper | T1 (isBoxedPrimitive) | T1 (isBoxedPrimitive) | T1 (isBoxedPrimitive) | T1 (isBoxedPrimitive) | T1 (isBoxedPrimitive) |
| BigInt wrapper | T1 (isBoxedPrimitive) | T1 (isBoxedPrimitive) | T2 (engine class `BigInt`) | T1 (isBoxedPrimitive) | T1 (isBoxedPrimitive) |
| Symbol wrapper | T1 (isBoxedPrimitive) | T1 (isBoxedPrimitive) | T2 (engine class `Symbol`) | T1 (isBoxedPrimitive) | T1 (isBoxedPrimitive) |
| Date | T1 (isDate) | T1 (isDate) | T1 (isDate) | T1 (isDate) | T1 (isDate) |
| RegExp | T1 (isRegExp) | T1 (isRegExp) | T1 (isRegExp) | T1 (isRegExp) | T1 (isRegExp) |
| Map | T1 (isMap) | T1 (isMap) | T1 (isMap) | T1 (isMap) | T1 (isMap) |
| Set | T1 (isSet) | T1 (isSet) | T1 (isSet) | T1 (isSet) | T1 (isSet) |
| WeakMap | T1 (isWeakMap) | T1 (isWeakMap) | T1 (isWeakMap) | T1 (isWeakMap) | T1 (isWeakMap) |
| WeakSet | T1 (isWeakSet) | T1 (isWeakSet) | T1 (isWeakSet) | T1 (isWeakSet) | T1 (isWeakSet) |
| Map iterator | T1 (isMapIterator) | T1 (isMapIterator) | T1 (isMapIterator) | T1 (isMapIterator) | T1 (isMapIterator) |
| Set iterator | T1 (isSetIterator) | T1 (isSetIterator) | T1 (isSetIterator) | T1 (isSetIterator) | T1 (isSetIterator) |
| generator | T1 (isGeneratorObject) | T1 (isGeneratorObject) | T1 (isGeneratorObject) | T1 (isGeneratorObject) | T1 (isGeneratorObject) |
| async generator | T1 (isGeneratorObject) | T1 (isGeneratorObject) | T1 (isGeneratorObject) | T1 (isGeneratorObject) | T1 (isGeneratorObject) |
| Promise | T1 (isPromise) | T1 (isPromise) | T1 (isPromise) | T1 (isPromise) | T1 (isPromise) |
| Error | T1 (isNativeError) | T1 (isNativeError) | T1 (isNativeError) | T1 (isNativeError) | T1 (isNativeError) |
| WeakRef | ND, copy `{"command":"x"}` | ND, copy `{"command":"x"}` | T2 (engine class `WeakRef`) | T2 (engine class `WeakRef`) | T2 (engine class `WeakRef`) |
| FinalizationRegistry | ND, copy `{"command":"x"}` | ND, copy `{"command":"x"}` | T2 (engine class `FinalizationRegistry`) | T2 (engine class `FinalizationRegistry`) | T2 (engine class `FinalizationRegistry`) |
| Array iterator | ND, copy `{"command":"x"}` | ND, copy `{"command":"x"}` | T2 (engine class `ArrayIterator`) | T2 (engine class `ArrayIterator`) | T2 (engine class `ArrayIterator`) |
| String iterator | ND, copy `{"command":"x"}` | ND, copy `{"command":"x"}` | T2 (engine class `String Iterator`) | T2 (engine class `String Iterator`) | T2 (engine class `String Iterator`) |
| Intl.DateTimeFormat | ND, copy `{"command":"x"}` | ND, copy `{"command":"x"}` | ND, copy `{"command":"x"}` | ND, copy `{"command":"x"}` | ND, copy `{"command":"x"}` |
| Intl.NumberFormat | ND, copy `{"command":"x"}` | ND, copy `{"command":"x"}` | ND, copy `{"command":"x"}` | ND, copy `{"command":"x"}` | ND, copy `{"command":"x"}` |
| Intl.Collator | ND, copy `{"command":"x"}` | ND, copy `{"command":"x"}` | ND, copy `{"command":"x"}` | ND, copy `{"command":"x"}` | ND, copy `{"command":"x"}` |
| Intl.PluralRules | ND, copy `{"command":"x"}` | ND, copy `{"command":"x"}` | ND, copy `{"command":"x"}` | ND, copy `{"command":"x"}` | ND, copy `{"command":"x"}` |
| Intl.RelativeTimeFormat | ND, copy `{"command":"x"}` | ND, copy `{"command":"x"}` | ND, copy `{"command":"x"}` | ND, copy `{"command":"x"}` | ND, copy `{"command":"x"}` |
| Intl.ListFormat | ND, copy `{"command":"x"}` | ND, copy `{"command":"x"}` | ND, copy `{"command":"x"}` | ND, copy `{"command":"x"}` | ND, copy `{"command":"x"}` |
| Intl.Locale | ND, copy `{"command":"x"}` | ND, copy `{"command":"x"}` | ND, copy `{"command":"x"}` | ND, copy `{"command":"x"}` | ND, copy `{"command":"x"}` |
| Intl.Segmenter | ND, copy `{"command":"x"}` | ND, copy `{"command":"x"}` | ND, copy `{"command":"x"}` | ND, copy `{"command":"x"}` | ND, copy `{"command":"x"}` |
| Intl.DisplayNames | ND, copy `{"command":"x"}` | ND, copy `{"command":"x"}` | ND, copy `{"command":"x"}` | ND, copy `{"command":"x"}` | ND, copy `{"command":"x"}` |
| Temporal.Instant | not present | not present | not present | ND, copy `{"command":"x"}` | ND, copy `{"command":"x"}` |
| WebAssembly.Module | ND, copy `{"command":"x"}` | ND, copy `{"command":"x"}` | T2 (engine class `WebAssembly.Module`) | T2 (engine class `WebAssembly.Module`) | T2 (engine class `WebAssembly.Module`) |
| WebAssembly.Instance | ND, copy `{"command":"x"}` | ND, copy `{"command":"x"}` | T2 (engine class `WebAssembly.Instance`) | T2 (engine class `WebAssembly.Instance`) | T2 (engine class `WebAssembly.Instance`) |
| WebAssembly.Memory | ND, copy `{"command":"x"}` | ND, copy `{"command":"x"}` | T2 (engine class `WebAssembly.Memory`) | T2 (engine class `WebAssembly.Memory`) | T2 (engine class `WebAssembly.Memory`) |
| WebAssembly.Table | ND, copy `{"command":"x"}` | ND, copy `{"command":"x"}` | T2 (engine class `WebAssembly.Table`) | T2 (engine class `WebAssembly.Table`) | T2 (engine class `WebAssembly.Table`) |
| WebAssembly.Global | ND, copy `{"command":"x"}` | ND, copy `{"command":"x"}` | T2 (engine class `WebAssembly.Global`) | T2 (engine class `WebAssembly.Global`) | T2 (engine class `WebAssembly.Global`) |
| Blob | T1 (rule (c), symbol key `kHandle`) | T1 (rule (c), symbol key `kHandle`) | T2 (engine class `Blob`) | T2 (engine class `Blob`) | T2 (engine class `Blob`) |
| File | T1 (rule (c), symbol key `kHandle`) | T1 (rule (c), symbol key `kHandle`) | T2 (engine class `Blob`) | T2 (engine class `Blob`) | T2 (engine class `Blob`) |
| URL | ND, copy `{"command":"x"}` | ND, copy `{"command":"x"}` | T2 (engine class `URL`) | T2 (engine class `URL`) | T2 (engine class `URL`) |
| URLSearchParams | ND, copy `{"command":"x"}` | ND, copy `{"command":"x"}` | T2 (engine class `URLSearchParams`) | T2 (engine class `URLSearchParams`) | T2 (engine class `URLSearchParams`) |
| Headers | ND, copy `{"command":"x"}` | ND, copy `{"command":"x"}` | T2 (engine class `Headers`) | T2 (engine class `Headers`) | T2 (engine class `Headers`) |
| Request | T1 (rule (c), symbol key `dispatcher`) | ND, copy `{"command":"x"}` | T2 (engine class `Request`) | T2 (engine class `Request`) | T2 (engine class `Request`) |
| Response | T1 (rule (c), symbol key `state`) | ND, copy `{"command":"x"}` | T2 (engine class `Response`) | T2 (engine class `Response`) | T2 (engine class `Response`) |
| FormData | T1 (rule (c), symbol key `state`) | ND, copy `{"command":"x"}` | T2 (engine class `FormData`) | T2 (engine class `FormData`) | T2 (engine class `FormData`) |
| ReadableStream | T1 (rule (c), symbol key `kType`) | T1 (rule (c), symbol key `kType`) | T2 (engine class `ReadableStream`) | T2 (engine class `ReadableStream`) | T2 (engine class `ReadableStream`) |
| WritableStream | T1 (rule (c), symbol key `kType`) | T1 (rule (c), symbol key `kType`) | T2 (engine class `WritableStream`) | T2 (engine class `WritableStream`) | T2 (engine class `WritableStream`) |
| TransformStream | T1 (rule (c), symbol key `kType`) | T1 (rule (c), symbol key `kType`) | T2 (engine class `TransformStream`) | T2 (engine class `TransformStream`) | T2 (engine class `TransformStream`) |
| AbortController | ND, copy `{"command":"x"}` | ND, copy `{"command":"x"}` | T2 (engine class `AbortController`) | T2 (engine class `AbortController`) | T2 (engine class `AbortController`) |
| AbortSignal | T1 (rule (c), symbol key `kEvents`) | T1 (rule (c), symbol key `kEvents`) | T2 (engine class `AbortSignal`) | T2 (engine class `AbortSignal`) | T2 (engine class `AbortSignal`) |
| EventTarget | T1 (rule (c), symbol key `kEvents`) | T1 (rule (c), symbol key `kEvents`) | T2 (engine class `EventTarget`) | T2 (engine class `EventTarget`) | T2 (engine class `EventTarget`) |
| Event | T1 (rule (c), symbol key `type`) | T1 (rule (c), symbol key `type`) | T1 (rule (e), accessor `isTrusted`) | T1 (rule (e), accessor `isTrusted`) | T1 (rule (e), accessor `isTrusted`) |
| TextEncoder | T1 (rule (c), symbol key `encoder`) | T1 (rule (c), symbol key `encoder`) | T2 (engine class `TextEncoder`) | T2 (engine class `TextEncoder`) | T2 (engine class `TextEncoder`) |
| TextDecoder | T1 (rule (c), symbol key `decoder`) | T1 (rule (c), symbol key `decoder`) | T2 (engine class `TextDecoder`) | T2 (engine class `TextDecoder`) | T2 (engine class `TextDecoder`) |
| DOMException | T1 (isNativeError) | T1 (isNativeError) | T2 (engine class `DOMException`) | T2 (engine class `DOMException`) | T2 (engine class `DOMException`) |
| MessageChannel | T1 (nested `$.port1`) | T1 (nested `$.port1`) | T2 (engine class `MessageChannel`) | T2 (engine class `MessageChannel`) | T2 (engine class `MessageChannel`) |
| MessagePort | T1 (rule (c), symbol key `kEvents`) | T1 (rule (c), symbol key `kEvents`) | T2 (engine class `MessagePort`) | T2 (engine class `MessagePort`) | T2 (engine class `MessagePort`) |
| BroadcastChannel | T1 (rule (c), symbol key `kEvents`) | T1 (rule (c), symbol key `kEvents`) | T2 (engine class `BroadcastChannel`) | T2 (engine class `BroadcastChannel`) | T2 (engine class `BroadcastChannel`) |
| Buffer | T1 (ArrayBuffer.isView) | T1 (ArrayBuffer.isView) | T1 (ArrayBuffer.isView) | T1 (ArrayBuffer.isView) | T1 (ArrayBuffer.isView) |

Totals refused, of the kinds present: Node 22.22.2 39 of 61, Node 24.23.0 36 of 61,
Bun 1.3.14 52 of 61, Bun 1.4.2 and 1.4.4 52 of 62.

- **Bun 1.3.14:** T2 covers 31 kinds.
- **Bun 1.4.2 and 1.4.4:** T2 covers 29 kinds, since there a boxed BigInt or Symbol is
  T1.

A record from another realm (`node:vm`) is refused at `$` on every runtime, because its
prototype is that realm's `Object.prototype`. That is rule (a), unchanged since the
2026-12-09 amendment. A null-prototype record from another realm is accepted.

**Where each check comes from.**

- **Node** refuses many host objects only because Node implements them with
  symbol-keyed own properties, which rule (c) refuses: `Blob`, `File`, the streams,
  `EventTarget`, `AbortSignal`, `Event`, `MessagePort`, `BroadcastChannel`,
  `TextEncoder`, `TextDecoder`, and on Node 22 also `Request`, `Response` and
  `FormData`. Node 24's undici keeps those three in private fields instead. Node refuses
  a `DOMException` as a native error, and a `MessageChannel` by its own `port1`.
- **Node cannot detect the rest without breaking the walk's rules.** `URL`,
  `URLSearchParams`, `Headers`, `AbortController`, `WeakRef`, `FinalizationRegistry`,
  the array and string iterators, the `WebAssembly` objects tested, and
  the `Intl` kinds tested (`Intl.DateTimeFormat`, `Intl.NumberFormat`, `Intl.Collator`,
  `Intl.PluralRules`, `Intl.RelativeTimeFormat`, `Intl.ListFormat`, `Intl.Locale`,
  `Intl.Segmenter` and `Intl.DisplayNames`) keep their state in private fields or in internal slots no `node:util` predicate names. The only other
  ways to tell them call a brand-checking method that throws for every other object, or
  read properties.
- **Bun** refuses every T2 kind through the engine-class check. It refuses an `Event`
  without it, by its own `isTrusted` accessor (rule (e)). The `Intl` kinds tested, and
  `Temporal.Instant` on Bun 1.4.2 and 1.4.4 (the only runtimes here that have it), read
  `Object` there, like a plain record, and are not detected.

**On Bun 1.3.14**, `node:util`'s `isBoxedPrimitive`, `isBigIntObject` and
`isSymbolObject` all answer false for a boxed BigInt or Symbol whose prototype changed,
and true for one with its own. Bun's own source agrees: at `bun-v1.3.14`,
`src/jsc/modules/NodeUtilTypesModule.cpp` (lines 320–344) recognizes those two by their
original structure, which a prototype change replaces. Bun 1.4.2 and 1.4.4 tell them
either way.

## The engine-class check, and its list

`process.getBuiltinModule("bun:jsc")` returns Bun's module, and Node returns undefined.
Its `jscDescribe(value)` returns a line that names the engine's class of the object,
which a prototype change leaves alone. For example, a boxed BigInt given
`Object.prototype` reads
`Object: 0x… with butterfly 0x… (Structure 0x…:[0x…/16812480, BigInt, (0/0, 0/0){}, NonArray, ChangePrototype…`.

**It refuses only listed names.** `REFUSED_ENGINE_CLASSES_BY_BUN` in `slots.ts` holds,
per Bun build, the classes of the kinds whose `refusedWithoutEngineBy` is null and whose
class is not `Object`, `ProxyObject` or `Array`. Every Bun refuses the union. A name on
no list refuses nothing, and the walk's own rules judge the object, so a Bun build that
gives some valid record a new class name cannot block a call. `slots.test.ts` derives
each build's list from `observations/bun-<build>.json` and requires the committed list
to match it exactly. It also requires a list for exactly the builds observed, and no
control's class on any list.

| Bun build | Refused classes |
|---|---|
| 1.4.2, 1.4.4 | `AbortController`, `AbortSignal`, `ArrayIterator`, `Blob` (a `Blob` and a `File`), `BroadcastChannel`, `DOMException`, `EventTarget`, `FinalizationRegistry`, `FormData`, `Headers`, `MessageChannel`, `MessagePort`, `ReadableStream`, `Request`, `Response`, `String Iterator`, `TextDecoder`, `TextEncoder`, `TransformStream`, `URL`, `URLSearchParams`, `WeakRef`, `WebAssembly.Global`, `WebAssembly.Instance`, `WebAssembly.Memory`, `WebAssembly.Module`, `WebAssembly.Table`, `WritableStream` |
| 1.3.14 | the same, and `BigInt` and `Symbol` |

Compared with the check's earlier form, which refused every class but `Object`,
`ProxyObject` and `Array`, no observed kind moved from refused to accepted on Bun. An
`Event` reads `Event` but is not listed: rule (e) refuses it without the check.

**Its load-time check.** `jscDescribe` is a debugging aid, not a documented API. So
`slots.ts` uses the check only after it shows, when the SDK loads, that:

- it names plain, null-prototype, parsed and frozen records `Object`, and a Proxy
  `ProxyObject`;
- it names a boxed BigInt, a boxed Symbol and a `Blob`, each with either changed
  prototype, by a listed name.

Anything missing during that check (no `bun:jsc`, no `Blob`), any throw (from
`jscDescribe`, a control's constructor, or `setPrototypeOf`), and any other answer
disables the engine-class check and nothing else. The SDK still loads, plain records
are still accepted, and the T2 kinds are accepted on that runtime as their own
enumerable data. After loading, a description that throws or does not parse refuses
nothing.

**Other observations.** Describing a Proxy whose `getPrototypeOf` and `ownKeys` traps
logged ran neither trap. One call took about 1.6 µs for a small record, and about
700 µs for a 5000-key record, since the line lists the property table. That is one call
more per non-array object the walk visits on Bun, when no other check refused it first.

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
  below. The unit test never noticed, because it called the validator directly.
- **Now**, the walk refuses each of those values on all five runtimes, per the table:
  - all T1, except the BigInt wrapper on Bun 1.3.14 and the `Blob` on Bun, which are T2;
  - the function value as a non-JSON value.

Running the clone on the hook's own value instead would read that value a second time,
which the amendment forbids. So the refusals now live in the walk, at the one read.

## Through the OpenCode shims

`shim.mjs` loads the built OpenCode shim bundle (`packages/cli/dist/shims/opencode.mjs`,
which leaves the SDK external). It drives one call per case through each entry point:
`createHooknosticHooks` for v1, and `setupOpenCodeV2`'s registered `execute.before` for
v2. A hook returns, as `replaceInput`, a `Blob`, a `File`, a `URL`, a `WeakRef`, a boxed
BigInt or a typed array, each given `Object.prototype` and a `command`, or a plain record
as a control. Each case runs under `onHookError: "continue"` and `"block"`. The outputs
are `observations/shim-fixed.txt` (with the list) and `observations/shim-31f363b2.txt`.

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

- On Bun, the walk refuses the T2 kinds while the engine-class check passes its
  load-time check and lists their class. On Bun 1.3.14 that includes a boxed BigInt or
  Symbol.
- What is not refused is written as its own enumerable JSON data only.
- `packages/sdk/src/slots.test.ts`:
  - pins Node's per-kind behaviour;
  - ties each Bun build's list to its observation file;
  - stands in for Bun's `node:util` and `jscDescribe` to pin the check, its refusal of
    listed names only, and every way its load-time check can fail, since CI runs no Bun.
- `packages/sdk/src/json.test.ts` pins the guarantee for each host kind: refused, or
  copied as exactly its own enumerable data.
- This record is the evidence for the Bun rows.
- On a Bun build nobody has observed, the engine-class check uses the union of the
  observed builds' lists, and only once it has passed its load-time check there. A
  class name on no list refuses nothing, so a kind that build names differently is
  accepted until it is observed and listed. A build whose `jscDescribe` line changes
  form fails the load-time check, and the T2 kinds are accepted there. Either way, no
  record is refused for a name nobody observed. Re-run both scripts, and update the list from
  the new observation file, when OpenCode moves to a Bun build not listed here.
