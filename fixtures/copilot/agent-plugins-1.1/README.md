# Copilot CLI as an Agent Plugins 1.1 client

Captured 2026-12-19 by [the round-trip probe](../../../.capture/agent-plugins-copilot/README.md)
on `--plugin-dir`, `Describe`, headless `-p` against loopback. These are
the parsed stdin objects received by command `a`, with only the account path
segment replaced by `user`. They go to the protocol decoder, not the native
Copilot decoder. Canonicals omit `raw`.

| Case | Provenance | Client |
| --- | --- | --- |
| `session-start` | captured | 1.0.128, Linux x64 (WSL2) |
| `prompt-before` | captured | 1.0.129, Windows x64 |
| `stop-initial` | captured, after the first response | 1.0.128, Linux x64 (WSL2) |
| `stop-continuing` | captured, after the requested continuation | 1.0.129, Windows x64 |
