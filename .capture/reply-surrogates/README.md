# Claude Code and Copilot CLI: a hook reply with half a character

Question: Codex refuses a whole hook reply when a string in it holds an
unpaired UTF-16 surrogate, such as `"👋".slice(0, 1)`, which `JSON.stringify`
writes as the escape `\ud83d` (`.capture/codex-reply-acceptance`). Do Claude
Code and GitHub Copilot CLI parse replies that strictly, so that the same
reply loses its context or lets a denied call run there too? The answer decides
whether the repair belongs in the shared runtime or in the Codex encoder.

**Live-probed on Windows, 2026-12-09, over the loopback playback model**, on
Claude Code 2.1.337 and GitHub Copilot CLI 1.0.123, scratch installs run from
their native binaries. Each case had a disposable home (`CLAUDE_CONFIG_DIR`,
`COPILOT_HOME`) and project, and no inherited `CLAUDE*` (bar Claude Code's
Git Bash locator), `CODEX_*`, `COPILOT_*`, `GH_*` or `GITHUB_*` variables, or
`AI_AGENT`. No model credits.
The 2026-12-09 runs removed those names only as spelled in upper case. The
driver now removes every spelling on Windows, and every inherited spelling of a
name a case sets, and it removes an inherited `HKN_CAPTURE_DIR` too
(`environment.mjs`, `scripts/environment-names.mjs`). A Copilot case, and the
Copilot `--version` call, now also go through `.capture/copilot/isolation.mjs`.
That gives a scratch account home in the case's folder, with `HOME`,
`USERPROFILE`, and on Windows `APPDATA` and `LOCALAPPDATA`, and no inherited
XDG directory, and it is checked before Copilot starts. The recorded Copilot
runs inherited the account's `HOME`, `USERPROFILE`, application data and any
XDG directory. The Claude Code branch's `--version` now runs as a harness
helper in a scratch home of its own (`isolation.mjs` `runHelper`). In the
recorded runs, both harnesses' `--version` ran with the shell's whole
environment.

An enclosing Claude Code session's variables now go through the shared filter
(`withoutClaudeSession`: `CLAUDECODE`, `AI_AGENT`, `TRACEPARENT` and every
`CLAUDE_*` name bar the locator). Both `--version` reads run under the shared
helper builders (`harnessProbeEnv` and `copilotCaptureEnv`, `isolation.mjs`),
which remove `TRACEPARENT` and `AI_AGENT` themselves since 2026-12-11. The
recorded runs' filter did not remove `TRACEPARENT`, so it
would have reached each harness had the shell set it; the records do not say
whether it was set. The results below come from those runs, unchanged;
nothing was recaptured.

**Launches (2026-12-13).** The helper builders named above (`runHelper`,
`harnessProbeEnv`, `copilotCaptureEnv`) are gone. Every case's `git init`
runs in the case's own launch. A Copilot case's session, and the Copilot
`--version` read, run in a Copilot launch of the case's folder
(`copilot-env.mjs` `copilotSurrogateLaunch`, over
`.capture/copilot/isolation.mjs`): the launch's own home, application data,
temp, git configuration and XDG folders in `<case>/tmp`, and none of the
driver's own families (`SURROGATE_DROP`: `GH_*`, `GITHUB_*`, `CODEX_*`,
`COPILOT_*`). A Claude case's session and version read already ran in a
Claude launch (`.capture/claude-launch.mjs`). Nothing was re-run.

## Method

`drive.mjs` registers one PreToolUse probe (Claude Code: project
`.claude/settings.json`, exec form; Copilot: `.github/hooks/probe.json`) that
prints an exact reply, written with `JSON.stringify`. The scripted model makes
one shell call that writes a marker file, then answers. Each case records
whether the call ran, and how the reply's text reached the model: as sent (a
lone surrogate), with U+FFFD in its place, as a whole pair, or not at all.

```sh
node .capture/reply-surrogates/drive.mjs --harness claude --bin <claude.exe> [--scratch <dir>]
node .capture/reply-surrogates/drive.mjs --harness copilot --bin <copilot.exe> [--scratch <dir>]
```

`--scratch <dir>` names the folder each case's own subfolder is made in, as
`.capture/README.md` describes; the harness runs in that subfolder's
`project/`. A relative path resolves against the current folder. Without it,
the subfolders go in the system temp folder, as in the recorded runs.

Results: `results-claude-2.1.337.json`, `results-copilot-1.0.123.json`. Raw
stdout, stderr and model requests are in the git-ignored `captured/`.

## Results

| Reply | Claude Code 2.1.337 | Copilot CLI 1.0.123 |
| --- | --- | --- |
| context `HKN-CTX` and a lone high surrogate | call ran; the context reached the model with U+FFFD | the same |
| context `HKN-CTX👋` (control) | call ran; the context reached the model with the pair | the same |
| deny, reason `HKN-DENY` and a lone high surrogate | **call denied**; the reason reached the model with U+FFFD | the same |

Claude Code keeps the half in memory: its stream-json output printed the tool
result as `PreToolUse:Bash hook error: HKN-DENY\ud83d`, but the request to the
model carried U+FFFD. Copilot printed `Denied by preToolUse hook: HKN-DENY`
and U+FFFD.

## What this establishes

- Neither harness drops a reply over an unpaired surrogate in context or a
  deny's reason; each puts U+FFFD in its place, and the deny holds. The
  failure is Codex's alone, so the repair is in the Codex encoder
  (`packages/adapter-codex/src/well-formed.ts`), not the shared runtime.

## Not established

- A rewrite (`updatedInput` on Claude Code, `modifiedArgs` on Copilot) with
  an unpaired surrogate was not driven. A notification (`systemMessage`) was
  not driven either.
- Other events' replies, and other builds.
