# Claude plugin MCP environment names in two spellings

Evidence class: **live-probe**. Tested Claude Code **2.1.340** and **2.1.341**
on **2026-12-09**, on native Windows, with Node 24.20.0 as the server's runtime.
The observations are what each spawned stdio server recorded about its own
environment, plus Claude's `mcp list` status lines. No model request was made.

| Run | Record | Servers | Home and temporary locations |
|---|---|---|---|
| 2.1.340 | `observations-2.1.340.json` | the first four below | `HOMEDRIVE`, `HOMEPATH`, `TEMP` and `TMP` not redirected, so the capturing account's reached Claude |
| 2.1.341 | `observations-2.1.341.json` | all six | all redirected and checked, as described under Method |

The probe writes `observations-<version>.json`, so a run on one version never
replaces another version's record.

## Question

Windows environment names are case-insensitive. Agent Plugins 1.0 has a
server's declared `env` entries replace same-name entries "according to platform
environment-name semantics", and then has the client set `PLUGIN_ROOT` and
`PLUGIN_DATA` the same way (9.1). Under package delivery the Claude projection
writes the declared `env` into Claude's own plugin declaration and adds
`PLUGIN_ROOT` and `PLUGIN_DATA` (`packages/adapter-claude/src/project-agent-plugin.ts`,
`translateServer`), so Claude decides what reaches the server.

- Before the loader refused every spelling of those two names, a package
  declaring `plugin_root` reached Claude with both spellings in one `env`
  block. What does the server receive then?
- Does a declared key replace another spelling of it in Claude's own
  environment?

## Method

`probe.mjs` writes a `--plugin-dir` plugin whose `.mcp.json` declares six stdio
servers. Each one runs a recorder that writes every spelling of the probed names
found in its environment, the value it reads for each spelling (Windows looks a
name up by its own rule), and its home, state and temporary locations. Then it
completes an MCP handshake. The `env` blocks, in declaration order:

| Server | Declared `env` | In Claude's environment |
|---|---|---|
| `projected` | `plugin_root`, then `PLUGIN_ROOT`, `PLUGIN_DATA` (what the projection emitted) | -- |
| `reversed` | `PLUGIN_ROOT`, `PLUGIN_DATA`, then `plugin_root` | -- |
| `ambientMixed` | `Hkn_Case_Probe: declared-mixed` | `HKN_CASE_PROBE=ambient-upper` |
| `ambientLower` | `HKN_CASE_UPPER: declared-upper` | `hkn_case_upper=ambient-lower` |
| `ambientAccent` | `Hkn_Case_é: declared-e-acute` | `HKN_CASE_É=ambient-e-acute-upper` |
| `ambientDotless` | `HKN_CASE_ı: declared-dotless-i` | `HKN_CASE_I=ambient-ascii-i` |

The last two separate Windows' rule from `toUpperCase()`, which merges both
pairs. `windows-folding.mjs` records Windows' rule in `windows-folding.json`,
with no harness involved: it sets one spelling through `SetEnvironmentVariableW`
and reads the other back through `GetEnvironmentVariableW`.

- Windows treats `é` and `É` as one name, and ASCII letters of either case.
- It keeps the dotless `ı`, the long `ſ`, the Kelvin sign and the dotted `İ`
  apart from `I`, `S`, `K` and `i`.
- A block that `cmd.exe` builds itself holds both `PLUGıN_ROOT` and
  `PLUGIN_ROOT`, while Node's spawn, given both, passes only `PLUGIN_ROOT`.

The probe runs `claude --plugin-dir <plugin> mcp list`. The health check this
command runs spawns each server and makes no model request. It follows the
runner conventions in `.capture/README.md`:

- **`--scratch <dir>`** names the folder Claude runs in. Without it, Claude runs
  in a `project` folder inside the probe's new temporary folder. The temporary
  config trusts that folder, because Claude health-checks no server in an
  untrusted one.
- **`HKN_CAPTURE_DIR`** is set by the probe to a folder it built, and the
  recorder writes its records there. With no runner, the recorder writes to
  `captured/` beside itself.
- **Claude's environment is built from an allow list** rather than by removing
  names with `scripts/environment-names.mjs`, so no credential and no variable
  of an enclosing session can reach it in any spelling.

Both recorded runs predate the first two: Claude ran in the temporary folder's
`project`, and each server was handed its records file as an argument. Neither
changes what a server records: a run of the current probe on 2.1.341 with
`--scratch`, not kept, recorded the same six cases.

`requestedEnvironment` in each record lists the names of the environment the
probe asked Claude to start with. It is not the environment Claude received:

- **Requested:** the ambient values above; a short pass-through list from the
  capturing shell (`PATH`, `PATHEXT`, `ComSpec`, `SystemRoot`, `SystemDrive`,
  `windir`, `OS`, `PROCESSOR_ARCHITECTURE`); and, in the 2.1.341 run, these
  locations, each redirected into the scratch folder: `CLAUDE_CONFIG_DIR`,
  `HOME`, `USERPROFILE`, `HOMEDRIVE`, `HOMEPATH`, `APPDATA`, `LOCALAPPDATA`,
  `TEMP`, `TMP` and `TMPDIR`. The 2.1.340 run redirected `CLAUDE_CONFIG_DIR`,
  `HOME`, `USERPROFILE`, `APPDATA` and `LOCALAPPDATA` only. The probe now also
  requests `HKN_CAPTURE_DIR`, which neither recorded run did.
- **Added by Windows:** libuv adds any of its required variables that a
  child's environment omits, from the parent: `HOMEDRIVE`, `HOMEPATH`,
  `LOGONSERVER`, `PATH`, `SYSTEMDRIVE`, `SYSTEMROOT`, `TEMP`, `USERDOMAIN`,
  `USERNAME`, `USERPROFILE` and `WINDIR`. In the 2.1.341 run that left
  `LOGONSERVER`, `USERDOMAIN` and `USERNAME`, which name the capturing account
  but no location. Windows may add others.

The request holds no credential. In the 2.1.341 run each server's recorded
locations are checked to lie inside the temporary folder, and the probe fails
otherwise. Paths in that folder are normalized to `<SCRATCH>` and the plugin
root to `<PLUGIN_ROOT>`, so the records hold no account name. The 2.1.341
record's `requestedEnvironment` was written as `claudeEnvironment` and renamed
afterwards, with its contents unchanged; the 2.1.340 record has none.

Reproduce from the repository root on Windows:

```powershell
node .capture/claude-mcp-env-spelling/windows-folding.mjs
node .capture/claude-mcp-env-spelling/probe.mjs [--scratch <dir>]
```

The probe's server has changed its reply since these observations were
recorded. `record.mjs`, which the probe held as a string when both runs were
recorded, now answers a method it does not serve, `server/discover` included,
with JSON-RPC error -32601 where it returned an empty success. The 2.1.340 and
2.1.341 observations predate that change and were not re-run
([MCP servers changed after their observations](../README.md#mcp-servers-changed-after-their-observations)).

## Observations

All servers connected in both runs, and in the 2.1.341 run every server's
`HOME`, `USERPROFILE`, `HOMEDRIVE` plus `HOMEPATH`, `APPDATA`, `LOCALAPPDATA`,
`TEMP`, `TMP` and `TMPDIR` lay inside the scratch folder.

Wherever Claude's environment and a server's `env` block held two spellings that
`toUpperCase()` merges, the server received one of them. It was the
all-uppercase one in every case tested, whichever side held it and in either
declaration order:

| Server | What the server received |
|---|---|
| `projected`, `reversed` | Claude's plugin root under `PLUGIN_ROOT`; `declared-lower` nowhere |
| `ambientMixed` | `HKN_CASE_PROBE=ambient-upper`; the declared value lost |
| `ambientLower` | `HKN_CASE_UPPER=declared-upper`; the declared key replaced the ambient one |
| `ambientAccent` | `HKN_CASE_É=ambient-e-acute-upper`; the declared value lost (2.1.341 only) |
| `ambientDotless` | `HKN_CASE_I=ambient-ascii-i`; `HKN_CASE_ı` absent, though Windows treats it as another name (2.1.341 only) |

The first four agree across both versions. A name nothing else spelled arrived
as spelled: the ambient `hkn_case_upper` reached every server but `ambientLower`
in lowercase.

These cases are consistent with the rule Node's own spawn applies on Windows:
keep the first of the spellings `toUpperCase()` merges, in code-unit order.
Only these cases were observed.

## Consequences

- **The loader refuses `PLUGIN_ROOT` and `PLUGIN_DATA` as `env` keys in every
  spelling Windows treats as those names, on every platform**
  (`packages/agent-plugin/src/load.ts`). For these all-ASCII names that is ASCII
  case folding, so `plugin_root` is refused and `PLUGıN_ROOT` is not. Through
  Claude a declared `plugin_root` is silently replaced. The generated launcher
  replaces it too, because it binds the two names last. A refusal at build time
  tells the author instead.
- **A valid `PLUGıN_ROOT` still cannot reach a server on Windows** wherever
  Hooknostic's generated launcher starts it: Node's spawn merges it with the
  launcher's `PLUGIN_ROOT`. The build reports such a key as `HN105`, for each
  target whose output starts the server through the self-resolving launcher,
  and only for a pair `windows-folding.json` shows Windows keeping apart: a
  dotless `ı` or a long `ſ` where the other name has `I` or `S`. A pair such as
  `é` and `É`, which Windows folds, is not reported.
- **The Claude package projection reports `claude:mcp-environment-name-case`
  (HN106, ADR-0019)** for every stdio server declaring an `env` key that
  `toUpperCase()` changes. Such a key lost in every collision tested, and which
  names a consumer's Claude will hold is unknown at build time. The server is
  still emitted, as declared.
- **Project delivery is not affected.** Claude sees only the generated
  launcher, which applies the declared `env` itself: on Windows it drops every
  spelling Node would merge and keeps the declared one, except for a name Node
  writes by exact key itself (`packages/core/src/mcp-launcher.ts`).

## Not measured

- POSIX, where the spellings are distinct names.
- Two declared spellings of a name other than `PLUGIN_ROOT` or `PLUGIN_DATA`.
- An all-uppercase declared key whose ambient spelling sorts before it in code
  units, such as `Ÿ` beside `ÿ`.
- A declared key that is not all-uppercase where nothing else spells its name.
  The ambient `hkn_case_upper` suggests it arrives as spelled.
- GitHub Copilot CLI, whose package projection ships the loader's `mcp.json`
  for Copilot to apply.
