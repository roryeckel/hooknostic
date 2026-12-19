# Codex Stop-hook output capture

Provenance for the Codex cells of `turn.stop.notify` / `agent.stop.notify`, and a
correction to how `preventStop` is understood to work.

The `stop.command.output` wire schema accepts `systemMessage`. Accepting a field
and rendering it are different things. A search of the 0.148.0 binary found the
string only in serde field tables, and `codex exec` showed it nowhere.

**Captured against codex-cli 0.148.0 on Windows, 2026-08-29.**

**Superseded for the notice cells.** Only `codex exec` was driven here. The
interactive TUI renders a `Stop` `systemMessage`, on 0.148.0 as on 0.171.0 and
0.175.0, while `codex exec` still shows it nowhere, and `SubagentStop`'s renders
on neither surface (`.capture/codex-stop-notice`). So `turn.stop.notify` is
`approximate` on Codex and `agent.stop.notify` stays `unsupported`. The
`codex exec` results below are unchanged.

## How to reproduce

`.codex/hooks.json` needs an absolute path, so it is generated from the tracked
template and gitignored:

```bash
cd .capture/codex-output
sed "s|\${CAPTURE_DIR}|$(pwd -W)|g" .codex/hooks.json.template > .codex/hooks.json
mkdir -p captured && rm -f captured/Stop.jsonl
HOOKNOSTIC_PROBE=<variant> codex exec --model gpt-5.3-codex-spark \
  --dangerously-bypass-hook-trust --dangerously-bypass-approvals-and-sandbox \
  "Say the single word ready, then stop."
```

**Discriminator for "was the stop prevented":** count records in
`captured/Stop.jsonl` — two, the second with `stop_hook_active: true`, means
prevented.

Note `--json` is **not** usable for observing hook feedback: neither a block
reason nor a `systemMessage` appears anywhere in the JSONL event stream. Use the
default human-readable output.

## Results

| Variant | Emitted | Stop dispatches | Prevented? | Rendered? |
| --- | --- | --- | --- | --- |
| `A-exit2` | exit 2 + stderr | 1 | **no** | — |
| `B-json-block` | exit 0, `{decision:"block",reason}` | 2 | **yes** | — |
| `D-notify` | exit 0, `{systemMessage}` | 1 | no (correct) | **no** |
| `E-compose` | exit 0, `decision`+`reason`+`systemMessage` | 2 | **yes** | notice not rendered |

### `codex exec` accepts `systemMessage` and shows it nowhere

The `D-notify` run completed cleanly — Codex logged `hook: Stop Completed`, so the
response validated against the `additionalProperties: false` wire schema. The
message itself appears **nowhere** in the output.

This capture concluded that `turn.stop.notify` and `agent.stop.notify` on Codex
were **unsupported**. The TUI, which it did not drive, does render the `Stop`
notice (see the note at the top), so `turn.stop.notify` is now `approximate`.

### Exit 2 does **not** prevent a stop on Codex

`A-exit2` wrote a continuation prompt to stderr and exited 2 — the shape the
binary's own error string (`"Stop hook exited with code 2 but did not write a
continuation prompt to stderr"`) implies should work. The turn ended anyway: one
dispatch, no `stop_hook_active` follow-up.

`B-json-block` prevented it. The JSON body is the only mechanism that works here,
which is what the adapter already emits — so this changes nothing in the code, but
it does mean Claude and Codex are **not** interchangeable on this point. Claude
honours both encodings; Codex honours only JSON.
