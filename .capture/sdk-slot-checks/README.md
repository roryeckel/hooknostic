# SDK slot checks per JavaScript runtime

**Question.** The SDK's JSON walk (`packages/sdk/src/json.ts`, rule (f)) refuses an
object whose meaning lives in an internal slot, such as a typed array, a `Date` or a
boxed primitive, even when its prototype was changed to `Object.prototype` or null. It
tells such an object with engine type checks that read no property, run no Proxy trap
and throw nothing (`packages/sdk/src/slots.ts`). Does each runtime a shim runs in tell
every kind the walk advertises?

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
```

`probe.mjs` loads the built SDK. For each kind it records which checks tell it with its
own prototype, with `Object.prototype` and with null (`util*` fields, `isView` for
`ArrayBuffer.isView`), and whether `findNonJsonPath` refuses it with each changed
prototype. It also records whether `slots.ts` turned on its `bun:jsc` check, and that a
plain record, a null-prototype record and a Proxy of a record are still accepted. The
outputs are in `observations/`, one file per runtime.

## Observation

With the fix, every runtime refuses all 20 kinds with both changed prototypes, and
accepts the three plain controls. No runtime lacked any `node:util` predicate the walk
asks.

| Kind | Node 22.22.2, 24.23.0; Bun 1.4.2, 1.4.4 | Bun 1.3.14 |
|---|---|---|
| typed array, DataView | `ArrayBuffer.isView` | `ArrayBuffer.isView` |
| ArrayBuffer, SharedArrayBuffer | `isAnyArrayBuffer` | `isAnyArrayBuffer` |
| Boolean, Number, String wrapper | `isBoxedPrimitive` | `isBoxedPrimitive` |
| **BigInt, Symbol wrapper** | `isBoxedPrimitive` | **none in `node:util`; `bun:jsc`** |
| Date, RegExp, Map, Set, WeakMap, WeakSet | `isDate` … `isWeakSet` | the same |
| Map iterator, Set iterator, generator, Promise | `isMapIterator` … `isPromise` | the same |
| Error | `isNativeError` | `isNativeError` |

On Bun 1.3.14, `node:util`'s `isBoxedPrimitive`, `isBigIntObject` and `isSymbolObject`
all answer false for a boxed BigInt or Symbol whose prototype was changed. They answer
true for one with its own prototype. Bun's own source agrees: at `bun-v1.3.14`,
`src/jsc/modules/NodeUtilTypesModule.cpp` (lines 320–344) recognizes those two by their
original structure, which a prototype change replaces. Bun 1.4.2 and 1.4.4 tell them
either way.

**Before the fix** (the build at `009a18ef`, probed with an earlier ad hoc version of
this script that had no `bun:jsc` check or `jscCheckInUse` field), Bun 1.3.14's walk
accepted a boxed BigInt and a boxed Symbol with either changed prototype, as a record of
their own enumerable properties. Every other kind was refused there, and every kind on
Bun 1.4.2, Bun 1.4.4 and Node 24.20.0, the only Node probed before the fix.

**`bun:jsc` on Bun 1.3.14.** `process.getBuiltinModule("bun:jsc")` returns Bun's module.
On Node it returns undefined. The module's `jscDescribe(value)` returns a line that names
the engine's class of the object, unchanged by its prototype. For example, a boxed
BigInt given `Object.prototype` reads
`Object: 0x… with butterfly 0x… (Structure 0x…:[0x…/16812480, BigInt, (0/0, 0/0){}, NonArray, ChangePrototype…`.
A boxed Symbol reads `Symbol`, a plain or null-prototype record `Object`, an array
`Array`, and a Proxy `ProxyObject`. Describing a Proxy whose `getPrototypeOf` and
`ownKeys` traps logged ran neither trap. One call cost about 1.4 µs, against about
0.4 µs for a thrown `BigInt.prototype.valueOf` check. It is a debugging aid, not a
documented API, so `slots.ts` uses it only on a runtime whose `node:util` misses either
kind, and only after it has shown when the SDK loads that it names both kinds, with
either prototype, and names neither a plain record, a null-prototype one nor a Proxy.
Then it is asked for those two kinds only. Otherwise those two kinds go undetected on
that runtime.

## Through the OpenCode shim

`shim.mjs` loads the built OpenCode shim bundle (`packages/cli/dist/shims/opencode.mjs`,
which leaves the SDK external) and drives one `tool.execute.before` per case through
`createHooknosticHooks`. A hook returns, as `replaceInput`, a boxed BigInt, a boxed
Symbol or a typed array, each given `Object.prototype` and a `command` key, or a plain
record as a control. It runs under `onHookError: "continue"` and `"block"`.

```sh
<runtime> .capture/sdk-slot-checks/shim.mjs   # from the repository root, after pnpm build
```

- **With the fix**, on all five runtimes: each slotted kind left the args
  `{"command":"echo original"}` and reported HN401 under `continue`. Under `block` the
  callback threw `hook "rewrite" failed: hook "rewrite" returned a value that is not a
  valid effect…` and the args stayed whole. The control was written
  (`{"command":"echo rewritten"}`) and reported nothing.
- **Before the fix**, on Bun 1.3.14: the build at `009a18ef`, with only
  `packages/sdk/src/json.ts` taken from that commit and the whole tree rebuilt. The boxed
  BigInt and boxed Symbol were written, args `{"command":"echo rewritten"}`, with no
  report, under `continue` and under `block` alike. The typed array was refused as with
  the fix.

## Consequences

- `slots.ts` asks `bun:jsc` for a boxed BigInt or Symbol where `node:util` cannot tell
  them. On Bun 1.3.14 every object that is not an array costs one `jscDescribe` call
  more in the walk; elsewhere nothing changes.
- `packages/sdk/src/slots.test.ts` pins Node's per-kind behaviour, and stands in for
  Bun 1.3.14's `node:util` and `jscDescribe` to pin the fallback's gating, since CI runs
  no Bun. This record is the evidence for the Bun rows.
- A newer Bun whose `jscDescribe` line changes form fails the load-time check, and those
  two kinds go undetected there rather than plain records being refused. Re-run the probe
  when OpenCode moves to a Bun build not listed here.
