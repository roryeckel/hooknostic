# Codex PreToolUse `permissionDecision: "ask"` probe

Question: when a Codex `PreToolUse` hook answers a tool call with
`hookSpecificOutput.permissionDecision: "ask"`, does Codex show the user an
approval prompt before the call runs? The adapter rated
`tool.before.requestApproval` **exact** on that assumption, and `apply.ts`
encodes `requestApproval` as `ask`. The only evidence was the wire schema,
which lists `ask` in the enum, and a constructed output fixture
(`fixtures/codex/0.148/pre-tool-ask.output.json`). No live `ask` had been
observed on Codex; the one in `.capture/harness-playback` is Claude's.

**Live-probed against codex-cli 0.148.0 (the reference build) and 0.174.0 on
Windows, 2026-12-08, over the loopback playback model.** 0.165.0 and 0.166.0
ran the headless half too, and 0.175.0 (published the same day) the headless
half plus the TUI `ask` and `native` runs. Every build was a scratch `npm install --prefix`
install, run directly from its `codex.exe`. No model credits were spent.

## Method

```bash
node --experimental-strip-types .capture/codex-hook-ask/drive.mjs \
  --prefix <install prefix> --bin <codex.exe inside it> [--out <dir>] [--surface exec|tui|all] [variant...]
```

(`--prefix` from 2026-12-10; the runs below passed `--bin` alone.)

Each run gets a fresh scratch project and a fresh `CODEX_HOME` holding the
playback provider, a trust entry for the project and `[windows] sandbox =
"unelevated"`, so `~/.codex` is never read or written. The project's
`.codex/hooks.json` runs one probe script on `SessionStart`,
`UserPromptSubmit`, `PreToolUse`, `PermissionRequest`, `PostToolUse` and
`Stop`. The probe tees each payload to a log. On `PreToolUse`, for the call
that names the marker file, it answers per variant:

| Variant | PreToolUse answer | Role |
| --- | --- | --- |
| `ask` | `permissionDecision: "ask"` + a nonce reason | the question |
| `deny` | `permissionDecision: "deny"` + the same reason | control: the hook is live and its answer is read |
| `none` | nothing | control: the call runs |
| `native` | nothing; the call asks for `sandbox_permissions: "require_escalated"` under `sandbox_mode = "workspace-write"` | control (TUI only): what Codex's own approval prompt looks like, so the detector is known to see one |

A discovery turn first reads the build's shell tool from its live schema
(`exec_command {cmd, workdir, sandbox_permissions, ...}` on both builds). The
scripted model then makes one call: `node -e` writing `hkn-ask-marker.txt`
(holding `process.cwd()`) with `workdir` set to the project's `sub/`. The
marker file is the observation: it exists only if the command ran.

- **exec surface:** `codex exec -` with `approval_policy = "never"` and
  `sandbox_mode = "danger-full-access"`, as the playback lane runs.
- **TUI surface:** the interactive TUI under node-pty, read through a headless
  xterm, with `approval_policy = "on-request"` (a policy under which Codex can
  prompt) and `sandbox_mode = "danger-full-access"` for every variant but
  `native`, so nothing but the hook's answer could cause a prompt. The driver
  submits the prompt, then waits for either an approval overlay ("Would you
  like to run the following command?", "Yes, proceed", "don't ask again") or
  the scripted turn's completion, and snapshots the viewport. 0.174.0 refuses
  `approval_policy = "untrusted"` at config load ("no longer supported"), which
  is why the native control escalates instead.

## Observed

Identical on 0.148.0 and 0.174.0, per `observations.json` (the per-run
summaries, with the account name redacted):

| Variant | Surface | Marker written? | Approval prompt? | Codex's report of the hook |
| --- | --- | --- | --- | --- |
| `ask` | exec | **yes** | no | `hook: PreToolUse Failed` |
| `ask` | TUI | **yes** | **no** | 0.174.0: `• Hook failed` / `└ PreToolUse hook returned unsupported permissionDecision:ask`; 0.148.0: `• PreToolUse hook (failed)` / `error: PreToolUse hook returned unsupported permissionDecision:ask` |
| `deny` | exec | no | no | `hook: PreToolUse Blocked`; the reason reached the model |
| `deny` | TUI | no | no | `• Blocked by hook` (0.174.0), `• PreToolUse hook (blocked)` (0.148.0) |
| `none` | exec, TUI | yes | no | `Completed` |
| `native` | TUI | no (declined) | **yes**: "Would you like to run the following command?" / "› 1. Yes, proceed (y)" | `Completed`; a `PermissionRequest` hook fired |

0.165.0 and 0.166.0 gave the exec rows above unchanged, and 0.175.0 gave the
exec rows and the TUI `ask` and `native` rows unchanged (its TUI drew 0.174.0's
wording). The `ask` reason never
reached the model or either output stream; with `ask` the turn continued
exactly as with `none`.

The drive's `--call patch|background` and `--workdir sub|omit|empty` options
belong to `.capture/codex-tool-cwd`; they do not change this probe.

From 2026-12-10, every child the drive starts gets a home, temp, git and XDG
folders inside its run folder, `--version` and `--help` included
(`scripts/isolated-launch.mjs`). The drive now takes `--prefix <install
prefix>` beside `--bin`. It runs `--bin` only if that is a native executable
whose canonical location lies inside `<prefix>/node_modules`
(`assertScratchInstall`), and checks this before the binary first runs, so a
link or launcher shim to another install is refused. So is a prefix whose
`node_modules` resolves outside it, or that is the account's global modules
folder (`npm root -g`). The runs recorded above
predate this: those children
had the caller's home, with credentials and `CLAUDE*`/`CODEX_*` names removed
and a scratch `CODEX_HOME`.

Upstream source agrees at every tag checked (`rust-v0.148.0`, `0.165.0`,
`0.166.0`, `0.174.0`): `codex-rs/hooks/src/engine/output_parser.rs` maps
`PreToolUsePermissionDecisionWire::Ask` to the invalid reason "PreToolUse hook
returned unsupported permissionDecision:ask", and
`hooks/src/events/pre_tool_use.rs`'s `unsupported_permission_decision_fails_open`
test pins the outcome: not blocked, no updated input, run status `Failed`.

## What this establishes

- **`permissionDecision: "ask"` is rejected, not honoured.** The hook run is
  marked failed, no approval prompt appears on either surface, and the tool
  call runs as though the hook had not answered. The schema accepting the
  value is not support; this is the `updatedMCPToolOutput` pattern
  (`.capture/codex-tools`) on PreToolUse.
- A hook that relies on `requestApproval` to hold a call for review does the
  opposite on Codex: the call runs unreviewed.

## Consequences recorded in the adapter

- `tool.before.requestApproval` is rated **unsupported** in
  `packages/adapter-codex/src/profile.ts`, with `validatedOn` records for both
  builds. A hook that declares it `required` for a Codex target fails `check`
  and `build` with HN201; `optional` reports HN102 (info by default), and
  dispatch refuses the effect at runtime (HN401) rather than send `ask`.
- `apply.ts` keeps the `ask` encoding as defensive wire, as it keeps
  `updatedMCPToolOutput`, and `pre-tool-ask.output.json` is relabelled
  constructed.
- The `native` control's PermissionRequest payloads replaced the schema-derived
  `permission-request` fixture (0.148.0) and added `permission-request-workdir`
  (0.174.0); see the fixtures README.
- The `tool-before-approval` scenario drives Codex on the loopback lane as an
  **inverted watch** (ADR-0010). The generated artifact cannot emit `ask` any
  more, so the drive adds a raw native PreToolUse hook beside it that answers
  with `pre-tool-ask.output.json`'s body. It requires that hook to be reported
  `Failed` while the artifact's own hook `Completed`, and the call to run. If
  upstream starts honouring `ask`, the watch fails and this probe is rerun.

## Which policy `codex exec` runs under

The watch runs headless (`codex exec`) and asks for `approval_policy =
"on-request"`, a policy under which Codex can prompt. The lane's CI job on the
reference build 0.148.0 showed `approval: never` in the session header instead.
`exec-approval.mjs` checks, per build, what a configured policy does in `codex
exec`: set by the lane's own `-c` order (`never`, then `on-request`), by
`-c` alone, by `config.toml`, or not at all. Windows, loopback model, isolated
`CODEX_HOME`, 2026-12-09; results in `exec-approval.json`.

| Build | Every variant reports |
| --- | --- |
| 0.148.0, 0.172.0, 0.173.0 | `approval: never` |
| 0.174.0, 0.175.0 | `approval: on-request` (unset included: the default changed too) |

By source: up to rust-v0.173.0, `codex-rs/exec/src/lib.rs` passes
`approval_policy: Some(AskForApproval::Never)` as a config override, which
beats `-c` and `config.toml` ("Default to never ask for approvals in headless
mode"), and drops it only when the approvals reviewer resolves to AutoReview.
From rust-v0.174.0 exec sets `never` only under
`--dangerously-bypass-approvals-and-sandbox`. There is no 0.173.x patch
release between the two.

So below 0.174.0 the watch cannot run `codex exec` under a policy that can
prompt. It still checks the parser's rejection there: the ask hook must be
reported `Failed` and the call must run, as the `exec-ask` case above observed
on 0.148.0 under `never`. A build that started honouring `ask` would stop
reporting `Failed` under either policy. The header assertion is gated on the
profile's 0.174.0 record: from that build it must read `on-request`, and below
it `never`, which holds the recorded reason.

**Session markers (2026-12-11).** `exec-approval.mjs` now removes an enclosing agent session's `AI_AGENT` and `TRACEPARENT` (`SESSION_MARKERS`, `scripts/environment-names.mjs`) from each case's Codex and from its `--version` read, which had the shell's whole environment and now has it less those two. No version of the runner removed either, so in the runs recorded here an inherited marker would have reached Codex had the shell set it; the records do not say whether one was set. The observations are unchanged; nothing was recaptured.

## Not established

- macOS and Linux; the app-server and desktop surfaces.
- Whether a future build honours `ask` under some other approval policy.
- Plugin-delivered hooks (`.capture/codex-plugin-hooks`); the parser is shared,
  so the same rejection is expected but was not observed.

The raw captures (`captured/<version>/<surface>-<variant>/`, git-ignored, or
the directory given with `--out`) hold each run's stdout and stderr, TUI
viewport snapshots, every playback request, the hook's received payloads and a
summary.
