# Can Copilot run exported and mixed Agent Plugins 1.1 packages?

**Live probe, 2026-12-19.** Copilot CLI x64 in headless `-p` mode. Windows
and Linux (Ubuntu under WSL2), Node 24.20.0. [Captured protocol inputs](../../fixtures/copilot/agent-plugins-1.1/README.md).

## Reproduce

Run `pnpm run bundle` in the workspace. Use a separate empty absolute prefix
per version and a scratch directory outside the checkout. For Linux:

```sh
npm install --prefix "$prefix" --ignore-scripts --no-save --package-lock=false @github/copilot-linux-x64@1.0.129
node --experimental-strip-types .capture/agent-plugins-copilot/drive.mjs --prefix "$prefix" --scratch "$scratch" --route dir
```

On Windows install `@github/copilot-win32-x64` instead. Repeat for `--route local`
and `--route git`, and for 1.0.128. For each positive case run a second
drive with `--named-version 1.0.129` (use the installed version). For the negative control install 1.0.127 and
use `--route dir --negative`. The runner checks the binary location and prints
its version and a fresh run folder. `captured/` contains command observations;
each `<verb>.json` holds only that invocation's rows, model traffic and result.
Keep these files local. The drive uses the playback launch's fresh homes,
offline mode and loopback chat-completions provider. It checks the process logs
for account use and a new offline-mode indication on each prompt. The git
marketplace serves a disposable fixture repository on loopback. The Linux
drives ran with only loopback up in a private network namespace.

## Method and observations

The packaged CLI builds one mixed plugin and one authored-only plugin.
Move each output, build again from `components.root` alone, compare the
complete file lists and bytes, then load only the second copies. Both
declare `SessionStart` and `UserPromptSubmit` Node commands; the mixed
package also generates one dispatcher per event. Record stdin through EOF,
process directories, roots, data paths and random markers. Check model
messages, including history, rather than trusting a successful exit.

On **1.0.127** on both systems the denying submission reached the model,
exit 0, with no command records. On **1.0.128 and 1.0.129** all three routes
on both systems passed these checks:

- `Describe`: one model request contained all three session contexts and
  both authored prompt contexts plus the two ordered SDK additions.
  Three handlers per event saw equal input once each. The event `cwd`
  was the project, the process `cwd` the plugin root.
- `Deny` and `Sibling`: on resume all three prompt handlers still ran.
  A TypeScript denial alongside a nonzero sibling, then a denial from
  the other plugin, each gave exit 1, the corresponding reason on stderr
  and zero requests. `Later` proceeded without either denied prompt or
  its context. No resume fired `SessionStart`.
- `Fail`: the nonzero handler's otherwise valid context was absent while
  its siblings' contexts arrived. `Abstain`: zero-byte replies let the
  request through without adding the markers.
- `Updated`: start a fresh session after updating one plugin from 1.0.0 to
  1.0.1. `--plugin-dir` and the local marketplace ran live from the source.
  The git marketplace ran from copies under the launch's homes and required
  an explicit `plugin update` in the drive. Commands saw the new manifest
  and the unchanged sibling, with a single registration per occurrence.
  `${PLUGIN_DATA}` matched the environment, differed between plugins and
  retained each owner's file across the update.

### Named package with native TypeScript hooks

`--named-version` builds the first plugin for Copilot with the same authors'
commands and TypeScript source. Check its root registrations contain just
the authored commands, and the native file contains one entry per event.
Move the result. For the second plugin, deliver the portable export as a
named package without an entry, comparing all the bytes before installation.

On **1.0.128 and 1.0.129**, Windows and Linux x64, all three routes:

- Each new session ran both portable `SessionStart` commands once and
  Copilot's native `sessionStart` once. Only the native event ran again
  on resume, with `source: "resume"`; a distinct resumed context reached
  the model in place of the native new-session context.
- All three prompt handlers ran once per submission. The SDK dispatcher
  saw the native Copilot event and the same plugin root as the portable
  command beside it. The two SDK additions retained their order.
- `Deny` (native), `Own` (same package's portable command) and `Sibling`
  (other package) each yielded their reason, exit 1 and zero requests.
  The next successful submission had none of those prompts or contexts.
  The nonzero, abstention, state and update controls also passed.

These observations support a **scoped** direct check for those exact builds.
They do not establish general client conformance, interactive behavior,
subagent or attachment handling, arbitrary command forms, authored native
overlays, MCP or skill loading, other events, timeout behavior, host
limits, or the correctness of the author's executable. The scheduled playback
uses the same assertions on newer builds; a pass does not widen the profile.
