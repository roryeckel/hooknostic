# Tutorial 2 — Rewriting tool input

**Example:** [`examples/rewrite-shell`](../../examples/rewrite-shell/) ·
**You'll learn:** the `updateShell` effect, `required` vs `optional` capabilities,
runtime feature detection, and the two escape hatches beneath the portable path.

This example ships one hook that does two jobs of different importance:

1. **Must-have:** block `rm -rf /` outright.
2. **Nice-to-have:** rewrite `npm ...` commands to `pnpm ...` before they run.

If a harness couldn't block, the hook would be broken there — so blocking is
`required`. But a harness that can't rewrite input still benefits from the guard — so
rewriting is `optional`, and the hook checks at runtime whether it's available.

## The code

[`src/hooks.ts`](../../examples/rewrite-shell/src/hooks.ts):

```ts
hook("tool.before", {
  id: "protect-and-normalize-shell",
  match: { kind: "shell" },
  capabilities: { block: "required", "input.replace": "optional" },
  run({ tool }, ctx) {
    const command = tool.shell?.command;
    if (command === undefined) return block(`Unrecognized ${tool.nativeName} input`);
    if (command.includes("rm -rf /")) {
      return block("Refusing destructive root deletion");
    }

    if (ctx.capabilities.has("input.replace") && command.startsWith("npm ")) {
      return updateShell({ command: command.replace(/^npm /, "pnpm ") });
    }
  },
}),
```

Both the read and the write are portable here. `event.tool.shell.command` is
normalized by the adapter, and `updateShell` reverses the same mapping: the new
command lands under whichever key this harness's captured shape names, with every
sibling input field — OpenCode v2's `workdir`, say — preserved. One hook body, every
captured shell shape.

## How required and optional differ

| | `required` | `optional` |
| --- | --- | --- |
| At build time | Target must support it (to your configured minimum) or the target **fails with a diagnostic** | Never fails a build; an unavailable optional is recorded as info in the report |
| At runtime | Always available — you may return the effect unconditionally | Ask first: `ctx.capabilities.has("input.replace")` |

The second half of the contract matters as much as the first: an optional capability
being unavailable does **not** mean returning the effect is quietly ignored. Returning
a rewrite on a target where you didn't confirm availability is a runtime contract
violation (diagnostic HN401, handled per your configured error policy). The
`ctx.capabilities.has()` check isn't decoration — it's how the hook keeps its promises.

## The second guard: the early return

`updateShell` needs one more check than the capability, and it is per-invocation,
not per-target: **the tool's argument shape must be captured.** `tool.shell` being
defined is that signal, for reading and writing alike. Where it's undefined — a
shell-kind tool whose shape was never observed, such as Codex's tool literally named
`shell` — returning `updateShell` is HN401. No build-time matrix can carry this,
because it depends on which tool the harness invoked, which is why the capability
stays `input.replace` and the shape check is a runtime guard.

In this hook the guard is the first line: a command it cannot read is refused, so
every line after it runs with `tool.shell` defined and `updateShell` legal. A hook
that is only advice — a rewrite with no guard attached — would `return` there instead
and stay quiet (fail open). Either way the choice is written in the code, not left to
an empty-string default.

## The escape hatches

Two, in increasing rawness — the portable path never replaces them:

1. **Portable key, hand-built input.** When you need to touch native keys *outside*
   the normalized view (delete one, set a harness-specific flag), build the input
   yourself but take the key name from the adapter instead of restating it:

   ```ts
   const input = tool.input as Record<string, unknown>;
   return replaceInput({ ...input, [tool.shell.commandKey]: next });
   ```

   `shell.commandKey` (and `shell.cwdKey`, where the tool has a working-directory
   key) is the same data `updateShell` uses, so it can't drift from the adapter's
   fixtures. Note `replaceInput` replaces the *whole* input object — spread the
   original and change only what you mean to. The spread is also how you change an
   earlier hook's replacement: `tool.input` is then that replacement, frozen, and
   writing into it fails. Writing into an input no hook replaced changes nothing the
   harness runs, but later hooks see the edit
   ([writing hooks safely](../writing-hooks-safely.md#change-a-tool-call-by-returning-an-effect)).

2. **Fully native.** When `tool.shell` is undefined, the shape is uncaptured or the
   input does not match it: read `tool.input` directly, treat the tool as unknown
   rather than assuming a key, and use `replaceInput` with whatever native shape you
   have verified yourself.
   `rawInputString(tool, key)` reads one string argument without the cast-and-`typeof`
   dance — pair it with a `nativeName` check, because the key is per harness.

## See the degradation ledger

Build it:

```bash
cd examples/rewrite-shell && node ../../packages/cli/bin/hooknostic.mjs build
```

Then open `hooknostic-build.json`. For this plugin all four targets support both
capabilities, but not equally. `tool.before.input.replace` is `exact` on Codex
(`allow` + `updatedInput`), OpenCode and Pi (in-place args mutation), and
`approximate` on Claude Code: there `updatedInput` rewrites the call, but in auto
mode Claude Code can refuse rewritten calls instead of running them, including
documented-exempt tools: on 2.1.337, a paid run with
`CLAUDE_CODE_DISABLE_FEATURE_FLAGS` set refused a Bash rewrite, and one with it
unset ran the Bash rewrite and refused an MCP rewrite
([capture](../../.capture/claude-auto-mode-rewrite/README.md)). A refused call
does not run, so the rewrite fails closed. Under the default floor (`minimum: "emulated"`)
an approximate capability is unavailable, so the example's Claude target accepts
it explicitly:

```ts
claude: {
  version: ">=2.1.139 <3",
  delivery: "package",
  output: "./dist/claude",
  compatibility: { minimum: "approximate" },
},
```

With that line the report carries an HN101 (`info`) for the rewrite on Claude,
whose rationale says how it falls short: the auto-mode refusals above, and that a
hook selecting `Bash` by name cannot rewrite Monitor commands. Without it the
Claude build still succeeds, because the rewrite is optional, and the report
records `input.replace` as unavailable there (HN102): the guard blocks and the
rewrite is skipped. Every optional capability that *didn't* resolve gets
recorded the same way, so "which targets are actually rewriting npm to pnpm?" is a
question the report answers — you never have to guess what degraded where.

`inspect` answers the same question before you even write the hook:

```bash
node ../../packages/cli/bin/hooknostic.mjs inspect opencode
```

renders the OpenCode adapter's capability table with a support level and rationale per
row.

## The design idea underneath

This tutorial is [Decision 0001](../decisions/0001-semantic-capability-model.md) in
action: the event (`tool.before`) and the things you can do with it (block, rewrite)
are modeled separately, each with its own portability answer per target. And the
rewrite path is [Decision 0007](../decisions/0007-portable-shell-write-back.md): the
adapter's per-tool key knowledge is one table driving both the normalized read and
the lowered write, so the two directions cannot skew — and where the table has no
entry, both directions decline rather than guess.

## Next

[Tutorial 3 — Injecting context](03-injecting-context.md): what happens when a target
genuinely *can't* do what a hook requires, and the two honest ways to respond.
