# Claude Code `model` canonicals (2.1.347 on)

Three captured inputs in the parent directory, decoded for the range the
`model` ratings hold for (`CLAUDE_MODEL_RANGE`, 2.1.347 and later 2.x builds, within the one
profile in `packages/adapter-claude/src/profile.ts`; ADR-0049). They differ from the
parent's canonicals only by `model`. They live apart because the adapter
contract reads the parent against the recommended range, which reaches builds
before 2.1.347, where the field is not rated, so the decoder leaves it off
there.

`packages/cli/test/model-canonicals.test.ts` writes them with the adapter's own
decoder (`HKN_WRITE_CANONICAL=1`) and checks them otherwise; the contract suite
holds each to that decode (`modelCanonicals`).

| Canonical | Input | Source |
| --- | --- | --- |
| pre-tool-bash-model, post-tool-bash-model, stop-model | `../<name>.input.json` | **captured** 2.1.347 (2026-12-14), Linux, harness-watch run 49413878041; the parent README describes the run. Each carries a top-level `model`, the `--model` name the drive passed (`"hooknostic-drift"`), copied verbatim as `model.id`. Claude states no provider. `context_window` stays in `raw`. |

The same session's `SessionStart`, `UserPromptSubmit` and `SessionEnd` carried
no `model` (captured absence), so those events are not rated.
