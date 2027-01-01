# Does a portable `UserPromptSubmit` run?

**Live probe, 2026-12-19.** Windows x64, Node 24.20.0, GitHub Copilot CLI
1.0.127, 1.0.128 and 1.0.129 (`--plugin-dir`, `-p`) and Codex CLI 0.179.0
and 0.180.0-alpha.8 (local marketplace, `plugin add`, `exec`). This is research for
[proposed ADR-0042](../../docs/decisions/0042-agent-plugins-portable-hooks.md).
Neither client is rated for this route by the probe.

## Question and method

Can the client load a root
[1.1.0](https://github.com/agentplugins/agent-plugins-spec/tree/v1.1.0)
`plugin.json` and `hooks.json`? Does a second command see the same input,
does each context reach the model, and can either command deny the prompt?
Repeat across two plugins. Finally, can one ordinary command carry several
ordered TypeScript hooks, including alongside an independent authored command?

`probe.mjs` constructs each package, **moves** it to its delivery location,
then starts the real client with fresh homes and a separate project. The
model is the repository's loopback playback server, scripted to return text,
with no real model or account. The native positive control must record a
prompt invocation and the server must receive the prompt. Copilot runs
offline; the runner checks the process logs for account use and offline
mode. Codex on Windows can still read account skill directories; the
playback helper writes disable rules in the scratch home (see
[testing](../../docs/testing.md)). Only the probe's own packages are trusted.

- `bare-*`: two root manifests without hook files. Only the schema URL
  differs. A successful prompt alone cannot establish plugin discovery.
- `single-*`: two commands in one `UserPromptSubmit` array. `pair-*`: one
  command per plugin. `a` returns a unique `additional_context`; `b` returns
  another context or a denial with a unique reason. `deny-first` reverses
  declaration or plugin order, **not** necessarily invocation order.
  Each command records stdin and the two plugin variables. `sameInput`
  compares parsed objects, not byte order.
- `bundle-*`: [prompt.ts](prompt.ts) is a **constructed** shim for this one
  event, bundled with `bundleRuntime`, the SDK and the real `dispatch`.
  Three hooks add a marker, optionally block, then add a second marker.
  One `node` command returns the joined markers or a denial. `mixed-*`
  adds independent command `a` to that array. `fired` counts only the
  recording commands; `tsContexts` counts the ordered marker pair in model
  inputs. The bundle is observed by its effects, not by a tee.

The markers are random, absent from the prompt. Check the structured model
input, total request count, process exit and denial reason on stderr. The
runner prints observations, including negative results; its exit code alone
is not a verdict. `captured/`, `session.json` and `*-install.json` under
each scratch case retain the raw evidence locally.

## Reproduce

From the repo root with the workspace installed and `pnpm run bundle` run,
use a fresh absolute npm prefix outside the checkout and a scratch folder.
These are the Windows x64 packages and paths used:

```powershell
npm install --prefix "$prefix" --ignore-scripts --no-save --package-lock=false @github/copilot-win32-x64@1.0.129 @openai/codex@0.179.0
node --experimental-strip-types .capture/agent-plugins-1.1/probe.mjs copilot --prefix "$prefix" --scratch "$scratch" --binary "$prefix/node_modules/@github/copilot-win32-x64/copilot.exe"
node --experimental-strip-types .capture/agent-plugins-1.1/probe.mjs codex --prefix "$prefix" --scratch "$scratch" --binary "$prefix/node_modules/@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc/bin/codex.exe"
```

For the version comparison, repeat with a fresh prefix per build, changing
only the relevant package version in the install command. Run the same
probe against the corresponding binary.

## Observations

Every native control fired once and sent one request. For each build, all
14 constructed 1.1 manifests and 13 hook documents passed a separate
offline Draft 2020-12 check against the published schemas at
`3d00b03add3144cf21697ece5b233cb2af41d886` (Ajv 8). The counts include both
plugins in each `pair-*` case and the bare 1.1 manifest.

**Copilot 1.0.127.** Every portable prompt reached the model, including
all six denial cases. None of the recording commands fired, and no bundle
marker or denial reason appeared. The process exited 0 throughout. An exit
code alone would have missed the absent guard.

**Copilot 1.0.128 and 1.0.129.** The change coincides with the
[1.0.128 release announcement](https://github.com/github/copilot-cli/releases/tag/v1.0.128).
Each bare run sent one request. For `single` and `pair`, both
commands ran once with equal input in all six cases. All 14 portable tee
inputs per build (including `mixed`) and their configured replies passed the event
schemas. The event directory was the project; the process directory was
the plugin root. The `${PLUGIN_ROOT}` argument found the script, and the
`${PLUGIN_DATA}` argument matched an existing absolute path in the
environment. Example captured stdin from `single-context`, with only the
account path segment replaced by `user`:

```json
{
  "hook_event_name": "UserPromptSubmit",
  "session_id": "70f4cb53-6af8-4139-a4ae-b428e4094d81",
  "cwd": "C:\\Users\\user\\AppData\\Local\\Temp\\opencode\\ap11-NyGFLq\\runs\\ap11-copilot-2G4w2Y\\single-context\\project",
  "prompt": "Describe 78967b44-62ad-4380-aa8f-6e2fd2325ccb"
}
```

| Cases | Directly observed |
| --- | --- |
| `single-context`, `pair-context` | One request with the prompt and both context tokens; exit 0. |
| `single-deny`, `pair-deny`, both `deny-first` cases | Zero requests; `b`'s reason on stderr; exit 1. |
| `bundle-context`, `mixed-context` | One request with the ordered TypeScript pair once; also `a`'s marker in `mixed`; exit 0. |
| `bundle-deny`, `mixed-deny` | Zero requests; the TypeScript reason on stderr; exit 1. In `mixed`, `a` still ran once. |

**Independent replay (constructed, separate from client playback).** For
each of those four `bundle-*` and `mixed-*` directories, a scratch reader
validated and reserialized `plugin.json` and `hooks.json`, copied every
other file as opaque bytes to a new directory containing a space, then
read the package back. All four retained the same parsed declarations and
opaque bytes. For each `bundle-*`, follow only the reloaded command and
args, supply fresh `PLUGIN_ROOT` and `PLUGIN_DATA`, set cwd to that root,
and pipe a `UserPromptSubmit` with a new session id and absolute agent cwd.
Empty prompt and `Describe this` both returned the ordered pair, `Deny this`
returned only the denial; all six replies passed the output schema and all
processes exited 0. The two `mixed-*` packages retained two declarations
each; their recording commands were not re-run against the capture folder.

**Codex 0.179.0 and 0.180.0-alpha.8.** The bare 1.0 manifest installed and the prompt went through.
Changing only `https://agent-plugins.org/schemas/1.0.0/plugin.schema.json`
to the `1.1.0` identifier made `plugin add` exit 1 with
`missing or invalid plugin.json`. All ten cases with a 1.1 hooks file
failed at that same first install. The client never reached a portable
prompt in these cases. This isolates a manifest compatibility problem on
this route; it tells us nothing about how Codex would interpret a portable
hook result if loaded another way.

## Consequence and limits

Use the Copilot path for the first generated-package playback. Keep the
Codex install control separate from tests of its native hook format.
The prototype hands a package to an independent client; it does not exercise
a released Hooknostic 1.1 reader or writer. No conclusion about the other
four events, later turns after denial, interactive mode, installed copies on
Copilot, persistence across updates, timeout or failure policy, other hosts
or versions, or client conformance follows. Promote input/output fixtures
and `validatedOn` records with the actual adapter route they exercise.
