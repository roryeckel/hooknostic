# Tutorial 1 — Your first hook

**Example:** [`examples/basic`](../../examples/basic/) ·
**You'll learn:** defining a plugin, blocking a tool call, observing an event, and the
difference between `check` and `build`.

The finished example blocks `git push --force` (while allowing the safer
`--force-with-lease`) and quietly observes session-end events — the two simplest kinds
of hook: one that intervenes, one that only watches.

## Run it first

From a checkout of this repository:

```bash
pnpm install
```

```bash
pnpm build
```

```bash
cd examples/basic && node ../../packages/cli/bin/hooknostic.mjs check
```

(In your own project you'd have the CLI installed as a dependency and run
`npx hooknostic check` — see [Getting started](../getting-started.md).)

`check` resolves both hooks against all four configured targets and passes: every
capability this plugin needs is supported everywhere.

## The code, piece by piece

[`src/hooks.ts`](../../examples/basic/src/hooks.ts):

```ts
import { definePlugin, hook, block } from "@hooknostic/sdk";

export default definePlugin({
  name: "basic-example",
  version: "0.1.0",
  description: "Minimal hooknostic example",
  hooks: [ /* ... */ ],
});
```

A plugin is a default export made with `definePlugin`: a name, a version, and a list of
hooks. The name and version flow into the generated output (they become the Claude
plugin's manifest, for instance).

### Hook 1: intervening

```ts
hook("tool.before", {
  id: "no-force-push",
  match: { kind: "shell" },
  capabilities: { block: "required" },
  run({ tool }) {
    const command = tool.shell?.command;
    if (command === undefined) return block(`Unrecognized ${tool.nativeName} input`);
    if (/git\s+push\s+.*--force(?!-with-lease)/.test(command)) {
      return block("Use --force-with-lease instead of --force.");
    }
  },
}),
```

Reading it top to bottom:

- **`hook("tool.before", ...)`** — subscribe to the normalized "a tool is about to run"
  event. On Claude Code and Codex that's the native `PreToolUse` event; on OpenCode
  it's the `tool.execute.before` callback; on Pi it is `tool_call`. You never see those names.
- **`id`** — a stable identifier. Diagnostics and the build report refer to hooks by
  id, so make it meaningful.
- **`match: { kind: "shell" }`** — only fire for shell tools, using the portable
  classification (Claude's `Bash`, Codex's exec tools, etc. all count as `shell`). The
  hook simply never runs for file edits or web fetches.
- **`capabilities`** — the contract. This hook is pointless if it can't block, so
  `block` is `required`: any target that can't block a pending tool call would fail
  the build with a clear diagnostic, rather than shipping a guard that silently doesn't
  guard. Keys are relative to the hook's event — `block` here is the capability
  `tool.before.block`, which is the name the build report and diagnostics use.
- **`run`** — the logic. `tool.shell.command` is the command, normalized: the adapter
  reads it from the argument key each harness's captured shape names, so the hook never
  hard-codes one. It is undefined for a shell tool whose argument shape has never been
  captured, or whose input does not match that shape; a guard that can't read a
  command refuses it (fails closed) rather than letting it through unchecked. The raw
  `tool.input` is always there too. Returning `block(reason)` stops the call and shows
  the reason; returning nothing (the fall-through) lets it proceed.

### Hook 2: observing

```ts
hook("session.end", {
  id: "observe-session-end",
  timeoutMs: 1_500,
  async run(event) {
    void event.reason;   // observation only: no effect means continue
  },
}),
```

No `capabilities` block at all: merely using an event implies its `observe` capability,
and observing is all this hook does. A hook that returns nothing never changes
behavior — useful for logging or metrics.

`timeoutMs` is there because the harnesses cap session teardown themselves. Without the
line this hook gets the default 5-second budget (`runtime.timeoutMs`). Claude Code gives
a plugin's `SessionEnd` hooks 1.5 seconds in all by default, so the Claude package build
warns **HN111**; Codex clamps `SessionEnd` to 3 seconds, so the Codex target fails with
**HN301**, and `check` with it. See
[writing hooks safely](../writing-hooks-safely.md#budget-for-what-the-hook-waits-on).

## Build it

```bash
node ../../packages/cli/bin/hooknostic.mjs build
```

You get one self-contained directory per target under `dist/`, plus
`hooknostic-build.json`. Open the report and find `no-force-push`: you'll see
`tool.before.block` resolved as `exact` on all four targets — Claude blocks via a
`permissionDecision: "deny"` response, Codex the same, OpenCode by throwing inside the
callback, and Pi by returning `{ block: true, reason }`. Same hook, one declared meaning.

## Try it live

Pick a harness and follow [Installing built output](../installing-artifacts.md) — the
quickest is Claude Code's one-session flag:

```bash
claude --plugin-dir ./dist/claude
```

Then ask the agent to force-push something. It can't.

## Next

[Tutorial 2 — Rewriting tool input](02-rewriting-tool-input.md) adds the feature that
makes portability practical: capabilities your hook would *like* but can live without.
