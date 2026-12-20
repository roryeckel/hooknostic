# Copilot CLI as an Agent Plugins 1.1 client

Unless noted below, captured 2026-12-19 by [the round-trip probe](../../../.capture/agent-plugins-copilot/README.md)
on `--plugin-dir`, `Describe`, headless `-p` against loopback. These are
the parsed stdin objects received by command `a` (tool cases below use
the generated dispatcher's `event.raw` on `Later`), with only the account path
segment replaced by `user`. They go to the protocol decoder, not the native
Copilot decoder. Canonicals omit `raw`.

| Case | Provenance | Client |
| --- | --- | --- |
| `session-start` | captured | 1.0.128, Linux x64 (WSL2) |
| `prompt-before` | captured | 1.0.129, Windows x64 |
| `prompt-delegated` | captured 2026-12-20, [mixed local marketplace probe](../../../.capture/agent-plugins-copilot/README.md#can-a-guard-identify-a-delegated-prompt), `Own`, scripted `explore` task, command `a`. Identical input on external replay. Compare the [native hook](../1.0/prompt-before-delegated.input.json). | 1.0.128, Windows x64 |
| `stop-initial` | captured, after the first response | 1.0.128, Linux x64 (WSL2) |
| `stop-continuing` | captured, after the requested continuation | 1.0.129, Windows x64 |
| `tool-unprofiled` | captured, scripted `glob` denied before execution | 1.0.128, Windows x64 |
| `tool-failed-read` | captured, scripted `view` of a missing file | 1.0.129, Linux x64 (WSL2) |
