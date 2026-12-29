# OpenCode v2 capture

Question: which portable hook channels survive the v2 plugin API change?

Run `node --experimental-strip-types .capture/opencode-v2/drive.mjs <effect>`
from the repository root. On Windows the driver runs the native executable
behind the file `runProcess("opencode")` launches, found by the same PATH
lookup as `runProcess`'s (`resolveNativeExecutable` in `packages/cli/test/harness-playback.ts`): a
native `.exe` runs directly, and an npm (`%dp0%`) or pnpm (`%~dp0`) `.cmd` shim
runs the one `.exe` it names. Any other first match, such as a `.bat` or a
Node-script shim, fails rather than being skipped. When PATH has no
`opencode` the driver fails: it used to fall back to npm's global root, but
inside the drive's launch npm names that root from the launch's own `APPDATA`.
`HKN_OPENCODE_BINARY` overrides all of this. The drive's environment is a
launch's (`playbackLaunch` in `packages/cli/test/harness-playback.ts`, over
`scripts/isolated-launch.mjs`): HOME and the XDG folders in its root,
application data, temp and git's global config in `<root>/project.homes`,
and credentials, host and harness settings, `GIT_*`, `NODE_*`, `XDG_*` and
proxies removed before its own settings go in. Under
`HOOKNOSTIC_PLAYBACK=opencode-v2` the driver fails with "opencode-v2 playback
binary mismatch" unless that binary reports the expected build
(`HOOKNOSTIC_PLAYBACK_VERSION` or `referenceVersion`): a global 2.2.5 once
shadowed an isolated 2.0.17 on PATH and surfaced only as an unexpected
custom-tool error (issue #151). `verify-mutations.mjs` treats that failure as
an unexercised mutant, never a killed one. Each run creates a fresh OS-temp directory printed to stdout,
containing `result.json`, `captured/events.jsonl`, and the scratch project.
The driver strips model credentials, redirects all four XDG homes, and uses
`run --standalone` with the loopback model server. It does not use the user's
background service. The model replies are constructed; hook payloads are live.

### A case root is single-use

Every run makes a fresh folder of its own, its case root,
`hooknostic-v2-XXXXXX`, under the caller's root (`HKN_CAPTURE_ROOT`, else
`HKN_PLAYBACK_ARTIFACT_DIR`, else the OS temp folder), and prints it
(`{"root": ...}`). Nothing else in the caller's root is read or touched. The
drive never deletes anything in a case root, and never resets one for another
run. A run starts only in a root that holds none of the names it would create
(`.capture/opencode-v2/run-files.mjs`), which a fresh folder does unless
something puts one there first:

- every output any mode writes: the sinks (`trace.jsonl`, `mcp-calls.jsonl`,
  `results.jsonl`, `notifications.jsonl`, `guard.jsonl`),
  `captured/events.jsonl`, the diagnostics (`phases.jsonl`,
  `current-phase.json`, `failure.json`, `<phase>.stdout.log` and
  `<phase>.stderr.log`), and each mode's files (`result.json`, `model.json`,
  `oauth.json` and the rest of `WRITTEN_FILES`);
- the folders it creates: `project`, `package-source`, `relocated`,
  `npm-cache`, and any `packed-*`; and OpenCode's XDG homes, `data`,
  `config`, `cache` and `state`, which its launch names in the case root and
  OpenCode creates;
- in `package-registry` mode, `.npmrc`.

What a caller keeps, notes, settings, an archive, an `.npmrc`, stays in the
caller's root, beside the case roots, and is left alone. `package-registry`
mode writes its own `.npmrc` in the case root, pointing npm at the run's
loopback registry.

A root holding any of those names is refused before anything is written or
started, and nothing in it changes:

```text
Refusing to run in the case root <root>: it already holds phases.jsonl, relocated, which this run would create. A case root is single-use: nothing in it was deleted or changed. Use a fresh case root.
```

The drift driver hands its `--scratch` folder to the drive as the caller's
root and reads the case root the drive printed. Old case roots are the
developer's to remove (`.capture/README.md`, "What a run keeps").

While a run goes, the drive creates each output exclusively when it first
writes it, keeps that file's descriptor open for the run, and writes through
it. Before every later write it checks that the path is still that file
(the held file still has a link, and the path has its device and inode),
stopping with a refusal that names it if not. Every folder it creates in the
root (`project`, the XDG homes, `npm-cache`, `package-source`, `relocated`,
`packed-*`) is created exclusively too, as it is first needed: one that
appeared after the start is refused. Its device and inode are recorded then
and checked at exit, not before each later write into it. No descriptor is
held for a folder, so a folder removed and recreated with the same inode
number is not detected.

OpenCode, the tee and the MCP servers append to the sinks and
`captured/events.jsonl` by name, through their own handles, and nothing makes
them check. So the drive creates those files exclusively when it starts, and
when it exits checks that each file it created is still the file it created
(device, inode, a link, and the held descriptor's size equal to the path's),
and each folder it created is still that folder (device and inode). A file or
folder replaced or removed while the run went fails the run: exit code 1, and
"Refusing to accept this run's records: …" on stderr and in `failure.json`.
That run's records are not to be used; nothing is deleted. The check is made
once, at exit: a sink replaced and then put back before the end passes it,
and what OpenCode wrote to the replacement meanwhile is not seen. Package
mode still packs into a `packed-<uuid>` folder it creates and installs that
archive only. And a link out of the root, or a hard link to a file outside
it, is still refused before anything is written and before each child starts
(`outward-links.mjs`).

## Observations (Windows, 2.0.17, 2026-09-26)

| Probe | Observable result |
| --- | --- |
| observe | Three model requests, original marker written, callbacks captured |
| rewrite | Replacement marker contains `rewritten`; original marker absent |
| block | Original marker absent; tool failure delivered to model |
| output | Replacement content appears in next recorded model request |
| context | Injected system text in all three requests, including title |
| permission | Changing evaluation effect to deny prevents command execution |
| block-prompt | Exit 1, zero model requests, no tool execution |
| fail | Shell exit 17 is a completed tool result, not an error callback |

An initial rewrite using `echo text>file` printed the redirection literally
on this Windows shell path. The marker probe therefore uses a Node file-write
command. Only the latter run establishes filesystem-effect delivery.

The installed `@opencode/plugin` 2.0.17 implementation makes `Plugin.define`
an identity function. The probe uses its structural definition (`id`, `setup`)
without bundling the SDK; successful loading verifies this entrypoint live.
Permission evaluation also runs for already-allowed actions, so its occurrence
alone is not evidence of a portable permission request. The later ask-only
audit in `../opencode-v2-session` establishes the supported subset.
Ordinary run teardown did not produce a cleanup
record, so automatic host cleanup is not claimed from these captures.

The follow-up session audit establishes generation, compaction and failed/
interrupted completion. Persistent-session stop prevention and notification
are established by the `stop` drive below. Captures establish the
OpenAI-compatible provider path only; no paid smoke was run.

## Component and packed-output probes

`components` observed an injected skill and native `.agents/skills` entry,
and a local MCP server reaching connected status. `package` builds the
combined example with its server body replaced by the repository's
dependency-free MCP fixture, packs the generated output using pnpm, installs
the local tarball offline with npm in a different directory, and loads its
installed package by absolute path. The combined and components-only packages
carry the scoped coordinate `@hooknostic-probe/v2`.
The package's skill is listed under `combined-example/greet`, its MCP server
connects, and its generated hook rewrites the shell marker. The dependency
substitution is constructed probe infrastructure; it is not evidence that
OpenCode installs an author's missing dependencies. `package-components`
exercises the same route without a hook artifact.

Windows still discovers compatibility skills under the actual user home even
with redirected HOME/USERPROFILE and XDG paths. Probes never call those skills;
all model replies are scripted. Only scratch state is written.

## Host-disabled projected servers (2.0.17 and 2.2.0, 2026-11-03)

`project-components-host-disabled` projects two stdio servers (`greeter` and
`other`), then launches OpenCode with an `OPENCODE_CONFIG_CONTENT` layer that
declares `greeter` as a remote server with `enabled: false`. `greeter`'s startup
witness is never written, `other`'s is, the copied `greet` skill is listed and
the generated hook still rewrites the marker. `project-components-host-enabled`
is the control: the same layer declares `greeter` enabled at its own URL, and
the projection still replaces it, so `startup.json` is written.

What the v2 MCP editor reports for such a host entry — and what the v1 config
hook receives — is recorded in
[`../opencode-disabled-mcp`](../opencode-disabled-mcp/README.md). The guard's
mutants are `host-disabled-guard`, `host-disabled-inverted`,
`host-disabled-presence` and `host-disabled-playback` in
`verify-mutations.mjs`.

## Timeout diagnostics

The driver prints its scratch root before setup and records each setup/native
phase in `phases.jsonl` and `current-phase.json`. Package-manager phases include
the command, arguments and working directory. Their stdout/stderr and the native
run's output are written as they arrive, so a parent test timeout cannot discard
the last output. Loopback model, remote MCP and registry observations are also
snapshotted once per second while the harness runs.

Set `HKN_PLAYBACK_ARTIFACT_DIR` to collect each drive's fresh scratch directory
under one parent. CI does this for playback and uploads phase logs, subprocess
output, generated package inputs and capture observations when either OpenCode
v2 lane fails. Dependency trees and isolated user homes are excluded. Unset,
the playback suite gives its drives and effect runs a parent of its own and
removes it when the suite ends; set, the parent is left for collection. The
driver run by hand keeps its root in the system temp directory. An
unfinished `started` phase identifies where an externally killed driver stopped;
an ordinary exception records `failure.json` with that phase and its stack.


`project-components` exercises generated project integration, including the
native wrapper, skill copy and MCP launcher. The stdio command is the portable
ambient `node`; an initial absolute Node path was rejected by the portable
loader and established no MCP behavior. Loader warnings now fail the probe.
`package-hooks` separately exercises a packed hooks-only artifact.

`lifecycle` starts a private loopback `serve --stdio` process with a throwaway
password, sends prompts in two distinct sessions around `/api/location/reload`,
and terminates the process in a finally block. The capture records two setups,
one cleanup, and exactly one prompt callback per session. Generated portable
hooks also record two prompts. The first server-created session precedes lazy
plugin setup, so its `session.created` event is missed; later sessions are
observed. Session-start support is therefore approximate.

The lifecycle probe separately calls the generation and compaction APIs and
records their callbacks and requests in `lifecycle.json`, with separate context
markers and successful-summary assertions documented in the session audit.
Normal abrupt process termination is still not evidence of host cleanup.


Regression verification: `node .capture/opencode-v2/verify-mutations.mjs`
(with the native binary override on Windows) removes family selection, raw
payload preservation, disposal, effect application, MCP registration, reload,
lane separation and unknown-tool drift handling in turn. Each relevant test
failed; originals were restored byte-for-byte after every mutant. The named
output regression also fails when the old global duplicate-project guard is
restored. Run `pnpm run bundle` first.


The generated project/packed server writes a startup record. Playback asserts
its marker environment variable, expanded plugin root, and working directory
(project source root, or relocated package `src`). This checks the actual
child process rather than only the emitted MCP configuration.
The initial generation and compaction probes exposed missing generated context
and a rejected compaction summary. The completed audit now verifies each route
and summary success: see `../opencode-v2-session`. Remote transport captures
and generated delivery checks are in `../opencode-v2-remote`.

## Broader tools and npm coordinates (Windows, same version/date)

`tools` uses the constructed `tool-model.mjs` loopback responses to drive
write, read, edit, glob, grep, shell with an explicit working directory,
webfetch from loopback, native and injected skills, and the local MCP fixture.
File contents, recorded model requests, tool results and the generated hook
trace establish execution and classification. Search and subagent attempts
are captured and deliberately blocked before execution: only their names and
input envelopes are established. The initial exploratory run had its blocking
guard in the wrong callback; the corrected run supplies the committed fixtures.

The shell reports the explicitly selected directory containing a space.
Native skills load by their directory ID (`native`), distinct from their
authored name (`hooknostic-native`). Both native/injected instructions and the
MCP sentinel reach recorded model requests. The MCP call uses Code Mode's
`execute`; hooks observe both the outer tool and an inner
`hooknostic_hooknostic_echo` invocation. The initial inspection missed the
inner pair; comparison against the complete capture exposed it. Both pairs
are now fixtures and playback assertions. The envelopes contain no MCP
discriminator; both remain `kind: other`, and arbitrary underscore/dot names
are not inferred to be MCP. File tools, webfetch, websearch and subagent use
existing SDK kinds. Reliable MCP identity normalization remains follow-up work.

`package-registry` serves an actual `pnpm pack` tarball through `registry.mjs`,
a read-only loopback npm protocol fixture. The generated config names the
scoped npm coordinate, not a filesystem path. OpenCode fetches the manifest
and tarball and loads the installed package from its isolated cache. Generated
hooks rewrite the shell marker; the skill is registered; the MCP startup
record confirms the relocated root, environment and cwd. All registry requests
are GETs. There is no publication, and this probe does not establish installing
an author's dependency closure. Local-path relocation probes remain separate.

New regression mutants: `tool-kinds`, `shell-cwd`, `outer-boundary`,
`tool-playback`, `registry-loading`. Pass these names to `verify-mutations.mjs`
to run only this increment's checks after bundling.

## ripgrep pre-seed (#264)

**Question.** The `tools` playback failed intermittently on the Windows CI lane
because `glob` and `grep` never completed. Where does the harness get the
ripgrep those tools run, and can the drive supply it so that no run downloads
one?

**CI evidence (2.0.17, windows-latest).** Five failures in about three hours:
runs 44475089995 (artifact root `hooknostic-v2-HXDIzn`), 44476763090
(`hooknostic-v2-W5x0Ba`), 44481822329 (`hooknostic-v2-0GXLoO`) and 44490554414
attempts 1 and 2 (`hooknostic-v2-OFfBCC`, `hooknostic-v2-u9UdoH`). In each, the
only unexpected `session.tool.failed` rows were `glob` and `grep` with
`ripgrep archive did not contain executable:
<root>\cache\opencode\bin\ripgrep-XXXXXX\ripgrep-15.1.0-x86_64-pc-windows-msvc\rg.exe`.
`grep` failed milliseconds after it was called with the same temporary
directory: the harness keeps a failed bootstrap for the life of the process.
Every other tool completed. The test, the drive and the shim were not involved.

**Method.**

1. *Binary reading* (weaker than capture, used only to direct it): the
   ripgrep service in `@opencode/cli-<platform>` 2.0.17 (windows-x64,
   linux-x64, darwin-arm64, darwin-x64) and 2.3.2 (windows-x64, linux-x64).
   All six look for `rg` (`rg.exe` on Windows) on `PATH`, then in
   `<cache>/opencode/bin`, where `<cache>` is `XDG_CACHE_HOME` or
   `~/.cache` on every platform; only then do they log
   `downloading ripgrep` and fetch ripgrep 15.1.0 from GitHub into that
   directory. On Windows 2.0.17 extracts the zip with PowerShell
   `Expand-Archive` and checks no checksum; 2.3.2 uses
   `System32\tar.exe` and checks a SHA-256 pin per asset. Each of 2.3.2's
   seven pins matches ripgrep's published `.sha256` file.
2. *Live probes* of the `tools` drive with an isolated `XDG_CACHE_HOME` and
   `XDG_DATA_HOME`, no `rg` on `PATH`, unseeded and then seeded. Dates are
   UTC:
   - Windows 11, 2.0.17 (2026-11-20).
   - Linux (WSL Ubuntu, x86_64, ext4), 2.0.17 and 2.3.2 (2026-11-20).
   - macOS: GitHub Actions run 44652663725 (2026-11-20 01:19 UTC), image
     `macos-26-arm64` 20261112.0504.1, macOS 26.7.2 (25G332), arm64, 2.0.17.
     It ran from a temporary workflow on a throwaway orphan branch, which was
     deleted after the run. The log is the record; the run uploaded no
     artifacts.

**Observed.**

- Unseeded, every probed build and platform logged, at the default level, in
  `$XDG_DATA_HOME/opencode/log/opencode.log`:

  ```
  level=INFO … message="downloading ripgrep" url=https://github.com/BurntSushi/ripgrep/releases/download/15.1.0/ripgrep-15.1.0-<target>.<zip|tar.gz>
  ```

  It then left the executable as `$XDG_CACHE_HOME/opencode/bin/rg.exe` on
  Windows or `…/bin/rg` (mode 0755) on Linux and macOS. The archive and
  extraction directory are removed after a successful bootstrap, so a
  directory listing cannot tell a download from a seed. (2.3.2 also keeps an
  `opencode-pty` directory there.)
- 2.0.17 also logs each process it spawns: `Expand-Archive` through
  `powershell.exe` on Windows, `tar -xzf` on Linux and macOS, then `<bin>/rg`
  for `glob` and `grep`. The extraction line names the archive. 2.3.2 logs no
  process spawns.
- Most lines carry the role of the process that wrote it. The `serve`
  process, where the bootstrap runs, writes `role=server`; the download line is
  one of its lines. The `--version` check the drive runs first, and each
  process's `cli starting` line, write `role=cli` to the same file. Observed on
  2.0.17 (Windows, Linux) and 2.3.2 (Linux).
- Not every line is tagged. In CI run 44667110009's artifact (39 logs, 2.0.17),
  420 of 2530 lines have no role: 370 `watcher subscribe` lines and 50 `event`
  lines. Every one of them carries the `run=` id of its log's `role=server`
  lines, and none is a spawn line; every spawn line in those logs is tagged.
  The check therefore counts as the server's: lines tagged `role=server`, and
  untagged lines whose run id also appears on `role=server` lines. A
  `role=cli` line never counts, although the serve process logs its own
  `cli starting` under the server's run id.
- Seeded with the pinned build at that path, no probed build logged a download,
  and `glob` and `grep` completed. On 2.0.17 the spawned `rg` was the
  seeded file on all three platforms.
- The server's lines can be missing from the file. In CI run 44667110009
  (attempt 1, windows-latest, 2.0.17, `tools` drive `hooknostic-v2-UxvfHm`),
  the harness exited 0 and both `glob` and `grep` completed, but the log was
  incomplete:
  - It had 51 lines and ended at 03:24:27.889Z. `glob` was called at
    03:24:28.066Z, by its `session.tool.called` event.
  - Its only `spawning process` line was the run CLI (`role=cli`) starting
    `opencode serve`, and it held no download line.
  - The job's failure artifact holds 39 logs. 31 of them, this one included,
    end on a startup event (`command.updated` 13, `model.updated` 18). The
    other 8 end later: 3 at `session generation usage diagnostic`, 2 at
    `Failed to drain Session`, 1 at `mcp connected`, 1 at a spawn line, and
    1 at a Bun `InterruptError` line. So the loss is not shown for the
    whole job. It is shown for this run by the timestamps above. (The commit
    that first recorded this, `b501ee52`, said all 39 ended at the startup
    events, and that was wrong.)

  A complete local 2.0.17 log of the same drive on Windows has three
  `role=server` lines after the first tool call: the two `rg.exe` spawns and
  the shell's `powershell` spawn. In 2.0.17 those spawns are the server's only
  lines during the tools. The round-2 check counted the CLI's spawn as "this
  build logs its processes" and failed the run with "no ripgrep among them".

**Reproduction attempts (Windows 11, 2.0.17, 2026-11-20).** The failure did
not reproduce locally, so the CI artifacts above remain the evidence of record:

- The unseeded `tools` drive (`HOOKNOSTIC_PLAYBACK=opencode-v2`, seed call
  removed) ran 50 times. 48 runs downloaded ripgrep, and `glob` and `grep`
  completed in each; none ended in the bootstrap error. The other 2 failed
  before the harness started, because a concurrent `pnpm build` had removed
  the bundle.
- The harness's own extraction command (`Expand-Archive -LiteralPath <zip>
  -DestinationPath <dir> -Force` under `powershell.exe -NoProfile
  -NonInteractive`) ran 200 times on the verified zip. It exited 0 and left
  `rg.exe` every time. This exercises 2.0.17's extractor, not the drive's.

So the cause inside the bootstrap remains open. Because 2.0.17 does not check
the download, a truncated archive is still a candidate. The CI failure upload
now keeps the harness log and any archive left in `cache/opencode/bin`. The
seed removes the dependency whatever the cause.

**The drive's own Windows extraction (2026-11-20).** `ensureRipgrep` ran end to
end on Windows 11 x64, each time into a fresh directory, with the verified zip
served from memory. Each run checks the archive pin, extracts with
`System32\tar.exe -xf`, checks the executable pin and `rg --version`, and moves
the result into place.

- In the first order, `rg --version` ran on the extracted file before it was
  moved. 3 of 250 runs failed with `EBUSY` on moving or deleting the
  just-run `rg.exe`, and one more failed in an earlier, aborted loop. A
  freshly written or just-run executable can stay locked for a moment on
  Windows: the same class of fault as a bootstrap that extracts and then
  cannot find or use its `rg.exe`.
- The executable is now moved into place before it ever runs. Moves and
  deletes retry the transient lock errors (`EBUSY`, `EPERM`, `EACCES`; about
  4.5 s at most), and a leftover temporary directory no longer fails the seed.
  With these changes, 600 of 600 runs succeeded (two loops of 300).

**Consequences.** `ripgrep.mjs` holds the harness's platform table with two
SHA-256 pins per asset: the archive (2.3.2's pins) and the executable inside
it. The executable pins were hashed from a verified extraction of each of the
seven archives. The x64-win32 and arm64-darwin values also equal the `rg` the
harness itself downloaded in the unseeded captures. For the `tools` effect
only, the drive does the following:

1. *Seed* (phase `seed-ripgrep`).
   - The shared copy lives in `HKN_RIPGREP_DIR`, or by default in a per-user
     cache: `%LOCALAPPDATA%`, `~/Library/Caches`, or `$XDG_CACHE_HOME`
     (`~/.cache`), under `hooknostic/ripgrep/15.1.0/<target>`. It is never
     in a shared temporary directory.
   - A copy there is used only if it matches the executable pin byte for byte.
   - Otherwise the drive fetches the asset (three attempts of 20 s each),
     checks the archive pin, extracts, checks the executable pin, moves the
     file into place, and checks `rg --version`.
   - It then copies the file to `<XDG_CACHE_HOME>/opencode/bin/rg[.exe]`,
     checks the copy against the pin, and sets its modification time to
     2001-01-01T00:00:00Z.
   - Any failure reads `ripgrep pre-seed failed: …`.
2. *Verify* (phase `verify-ripgrep-seed`). This runs only after the harness
   exits 0; a failed harness is reported by its exit code and `result.json`
   instead. The check reads the run's harness logs and fails on any of the
   following:
   - A line names the download: the `downloading ripgrep` message, the
     release URL, or an archive name (2.0.17's extraction line), at any level
     and under any message name.
   - No INFO line comes from the server process (`role=server`). The drive's
     own `--version` call does not count.
   - The server logged an `rg` other than the one the build's lookup should
     reach. The server's lines are those tagged `role=server`, plus untagged
     lines from the same run; the CLI's own spawns do not count. That `rg` is
     the harness's `PATH` one if it has one (`lookup: path`, looked up first by
     every build read); else, if the build wrote its own copy under
     `<cache>/opencode/bin/ripgrep/` (`lookup: embedded`, 2.4.5 and later),
     that copy; else the seeded file (`lookup: legacy`). Only the legacy
     lookup requires the seed.
   - The log covers the tool calls, the server logs the processes it starts
     (2.0.17), and no `rg` is among them. "Covers" means at least one server
     line at or after the first `glob`/`grep` call, timed by the capture's
     `session.tool.called` event.
   - The seeded file no longer carries its modification time, meaning
     something replaced it.

   `ripgrep.json` records the seed, `downloaded: false`, the `lookup`, the
   `rg` paths it `accepted`, any `embedded` copy found, the `rg` processes
   logged, `coversTools`, and, separately from "no download", which
   `executable` ran and whether that was the seed (`usedSeed`). Both are null
   when the server logged no `rg` spawn (2.3.2 and later log none): unknown,
   not "the seed". Its `verified: true` means the checks ran and passed; with
   `coversTools: false` they could not see the tool calls.

   A `tools` run that produced no seed record fails before the harness
   starts, so the check is never skipped. The playback test also requires
   `ripgrep.json` with the seeded path and `verified: true`.

What this guarantees: the checks are text-based plus one file check. When the
log covers the tool calls (`coversTools: true`), each of 2.0.17 and 2.3.2
writes the download line from the server process, so a download by either
build fails the run. A future build is caught if it logs the URL or an archive
name, if it logs its processes (an `rg` that is not the seed, or an
extraction), or if it writes its own copy over the seed.

When the server's lines stop before the tools ran (`coversTools: false`, as in
CI run 44667110009), the log can show neither a download nor which `rg` ran.
Only the download scan of what the log does contain and the seed-file check
apply. The current builds look for the seed before downloading, and download
only into that same place, which the file check covers. A build that downloads to another place while
logging none of these, or whose log is cut off, would not be caught.
harness-watch's latest-build lane runs this check against each new build.

The playback test fetches the asset before starting the drive, so a slow first
fetch is not charged to the drive's own timeout.

The download has moved, not disappeared. A developer machine fetches once. CI
caches the shared copy (`actions/cache`, keyed on the runner OS and
architecture and on `ripgrep.mjs`, which holds the version and pins), so only a
cache miss fetches. That fetch is checksum-verified and retried, and a
restored copy is still checked against the executable pin before use.

Fail-first evidence:

- *Seed removed, verification kept.* The tools test failed on Windows
  (2.0.17) and on Linux (2.0.17 and 2.3.2) with `OpenCode downloaded ripgrep
  despite the pre-seed`. This held even when the harness's own download
  succeeded and `glob` and `grep` completed.
- *Each new guarantee* has a unit test that failed under its mutant:
  - the server-role guard (a log holding only the `--version` line);
  - the URL and archive scan (a renamed download message, and a DEBUG line
    with a changed prefix);
  - the expected-`rg` comparison;
  - a logged process list without `rg`;
  - the seed's directory and file name;
  - reuse of an unpinned cached file;
  - the replaced-seed check;
  - a temporary-directory default.
- *The truncated CI log* (`hooknostic-v2-UxvfHm`) has a unit test built from
  its real lines.
  - Against the round-2 check it failed with CI's own error, "the harness
    logged the processes it started but no ripgrep among them". It now passes
    with `coversTools: false`.
  - Mutants that count the CLI's spawns, ignore coverage, never find
    coverage, or date the search tools by any tool's call each fail a test.
  - So do mutants that drop `toolsFrom` inside `verifyRipgrepSeed`, accept any
    line (a CLI line) as coverage, ignore untagged server lines, or count
    untagged lines from any run.
  - Replayed through the new check, the real artifact gives
    `{"spawned":[],"coversTools":false}`. A complete local Windows 2.0.17 run
    gives `coversTools: true` with the seeded `rg.exe` as the one spawned.

The pins move with ripgrep's version in the harness.

**Without network on Linux (2026-11-20).** The Linux CI lane now runs in a
loopback-only namespace (`docs/testing.md`, "Network isolation on Linux").
`ensureRipgrep` therefore runs once more, earlier, in
`scripts/prepare-offline-playback.mjs opencode-v2`, a step that still has
network. That step restores from the CI cache or fetches the archive, and
checks both pins. The test's own `ensureRipgrep()` call and the drive's seed
and verify phases are unchanged. Inside the namespace they find the verified
copy, and any fetch they attempted would fail as `ripgrep pre-seed failed: …`
instead of downloading.

**2.4.4 to 2.4.6: an embedded ripgrep (2026-12-08).** Release notes say
ripgrep is bundled from 2.4.4 or 2.4.5. Binary reading (weaker than capture,
as above) of the Windows x64 executables:

- 2.4.4 downloads ripgrep **15.2.0**, not 15.1.0, and still looks for `rg.exe`
  on `PATH`, then in `<cache>/opencode/bin/rg.exe`, so the pre-seed (15.1.0)
  is still found first and used.
- 2.4.5 and 2.4.6 embed ripgrep **16.0.0** in the executable
  (`B:/~BUN/root/rg-*.exe`, with a SHA-256 pin). The lookup is `rg.exe` on
  `PATH`, then `OPENCODE_RIPGREP_PATH`, then the embedded copy, which is
  written to `<cache>/opencode/bin/ripgrep/<version>-<hash>/rg.exe`. A download
  remains only for a build with nothing embedded. `<cache>/opencode/bin/rg.exe`
  is no longer looked up at all.

Live, the `tools` drive on 2.4.6: `glob` and `grep` completed; the harness
wrote its embedded copy to `bin/ripgrep/16.0.0-73fbf84fb6190911/rg.exe`
(SHA-256 `73fbf84f…`, the embedded pin); the seed at `bin/rg.exe` was left
untouched and unused; the log named no ripgrep at all; and the seed check
passed with `verified: true` and `coversTools: true`. So from 2.4.5 the
pre-seed is inert but harmless, and the download scan still holds.

The check now tells the two apart (review follow-up, 2026-12-08). It still
seeds every run: the reference build and every build through 2.4.4 use the
seed, and the Linux and macOS executables of 2.4.5 and later were not read.
It records the embedded candidate on its own and accepts it as the `rg` an
embedded build runs, so a later build that logs spawning it is not
rejected, while a spawn of the seed or of any other `rg` on such a build
still fails. Re-run on 2.4.6: `lookup: embedded`, the 16.0.0 copy recorded,
`executable` and `usedSeed` null (no spawn logged). On 2.0.17: `lookup:
legacy`, `executable` the seed, `usedSeed: true`. Unit mutants (the old
seed-only lookup, accepting any `rg` once a copy exists, and reporting the
seed as used with no spawn logged) each fail a test.

## Remaining-capability audit

The later `results`, `notifications`, `provider-anthropic`, `provider-responses`,
`subagent`, `subagent-late`, `subagent-fail`, `subagent-followup`,
`subagent-opt-in`, `project-oauth` and `package-oauth` drives are
described in `../opencode-v2-audit`. They extend the initial coverage above
without changing the earlier captures. They establish typed tool errors, richer
replacement delivery, native server-to-TUI toast delivery, two additional HTTP
provider paths, foreground subagent execution (background from 2.3.0, where
`subagent-late` makes the child finish after its parent), and default MCP OAuth
with refresh.
A generated user-only notification, WebSocket/provider OAuth, search execution
and SSE remain outside verified support.

The user-only notification question was answered for session start on
2026-10-30 (2.0.17 and 2.2.0, `../opencode-notice`). A **server-only** plugin
has no `ctx.ui` or `ctx.attention` at runtime. Its RPC event reaches the event
stream, but no built-in TUI renders it, whether local or attached to `serve`.
`session.synthetic` with `resume:false` at `session.created` was not rendered
and reached the model with the next prompt. Only the companion `./tui` route
renders a notice: `notifications` re-ran green on 2.2.0.

## Stop prevention and notification

`stop` drives a private `serve --stdio` server, because a posted continuation
needs a session that outlives the stop. The generated playback hook prevents
each session's first `turn.stop` and notifies on later ones. Four sessions run
in turn: a shell turn, a user interrupt of a pending request, a model HTTP 400,
and a parent that delegates one task to a `general` subagent child.

After the first succeeded execution, `session.synthetic` with `resume` started
exactly one more execution, and its request carried the stop reason as a
user-role message. The later notice (`resume: false`) started no execution and
appeared in no request until the next user prompt, whose request then carried
it as a user-role message. The interrupt (`reason: "user"`), the failure and
the child each completed exactly once. The child's `session.created` carries
the parent's ID as `parentID`. Six real prompts produced six `prompt.before`
dispatches: `session.synthetic` does not run the prompt hook. No `session.idle`
event was published at any point. Every completion still dispatched
`turn.stop`: eight in total.

The same scenarios were repeated against `deepseek-v4.1-flash` on Ollama Cloud
(a paid model, run once at the owner's request, not a committed drive) with the
same execution counts; the model quoted the notice once the next prompt ran. In
the real TUI (`--standalone`), the notice was enqueued in the session inbox as
a synthetic item, started no execution, and was not rendered during two idle
minutes: a notice is deferred to the session's next run.

A detached `session.synthetic` call also succeeded, so no receiver requirement
is claimed.

**From 2.3.0 the child runs in the background** (Windows, 2026-11-16,
`../opencode-v2-audit`). Its result reaches the parent as a user-role
`<subagent>` message instead of the tool result. If the result arrives after
the prevention continuation has ended, it starts a third parent execution,
which no prompt hook started: it dispatches `turn.stop` without a turn id, and
the earlier notice reaches the model in its request. Prevention does not wait
for the child. So one prompt can end in several top-level stops. The stage now
waits for the child's own success and then for an idle parent, rather than for
two parent completions, and records the launch status and the requests that
carry the `<subagent>` message. Playback accepts the one extra parent execution
and stop on 2.3.0 and later only. To check the stage against a late child, set
`HKN_CHILD_DELAY_MS` (constructed timing; 6000 was used) before
`drive.mjs stop`. 2.2.7 kept the child in the foreground with the same delay.

`promote-stops.mjs <stop-root>` promotes the child `session.created`, the
user-interrupt completion and `stop-audit/outcomes.json`. The `stop-*` mutants
in `verify-mutations.mjs` remove the success gate, the child gate, the notice's
`resume: false`, notice ordering, per-post fail-open and the per-session event
queue; each fails its unit or playback test.

The stage's child also dispatches one `agent.stop`, under the parent, after
its own `turn.stop` (#231). The playback hook prevents once per event and
session, so that `agent.stop` does not use up the parent's own `turn.stop`
prevention: keyed by session alone, the parent's first stop was never
prevented and the drive timed out. The shim posts nothing for `agent.stop`,
so every count above is unchanged.

## Subagent completion as agent.stop (#231)

Question: when did OpenCode v2 first expose what `agent.stop` needs, and what
does a plugin see when a subagent child finishes?

Every signal predates the adapter. The first supported build, 2.0.17, was
published on 2026-09-25 and the adapter added on 2026-09-26; dates are the
npm registry's publish times.

| Signal | First seen | Evidence |
| --- | --- | --- |
| The child's own `session.execution.started`, `session.text.ended` and `session.execution.succeeded` or `failed`, on the plugin's event subscription | 2.0.0 (2026-09-11) | Loopback drives on 2.0.0 and 2.1.4 with the opt-in `background` argument (out of range, so not profile records, ADR-0008); `fixtures/opencode/2.0/subagent-stop` on 2.0.17 and 2.3.0 |
| The parent/child link: `session.created` `parentID` and `agent`, and the subagent tool result's `sessionID` | 2.0.0 | The same drives; `session-created-child` on 2.0.17 |
| The parent's `session.inbox.enqueued` item, `metadata { source: "subagent", childID, agent, state }` | 2.0.0 for an opt-in background child; every child from 2.3.0 | The same drives; `subagent-background/inbox-subagent-completed.json` on 2.3.0. 2.3.0 dropped the event's `location` |
| The child's last text, from its `session.text.ended` | 2.0.0 | The same drives |

Two later changes matter. From 2.3.0 every subagent runs in the background
(above and `../opencode-v2-audit`). And `opencode run --standalone` waits for
a background child on 2.2.6, where it did not on 2.0.17 (below). Release
notes date that change to 2.2.6. The builds between were not probed.

The shim therefore remembers each child's `parentID` and `agent` from its
`session.created`, in the plugin's own location. When that child's own
execution succeeds or fails, it queues the child's `turn.stop` as before and
then `agent.stop` in the same per-session queue. `session.id` and
`correlation.parentAgentId` are the parent, `agent.id` and
`correlation.agentId` the child, and `agent.type` its agent. `lastMessage` is
the child's buffered text, and is buffered only when a hook declares it. The
inbox item is not used: it exists only for background children. Nothing is
posted for `agent.stop`. The child's result has already gone back to the
parent, or been queued for it, and a post under the parent's id would steer
the parent.

What was probed, each on Windows with isolated state and the loopback model
(constructed replies, no paid model):

- `subagent` on 2.0.17 (foreground) and 2.3.0 (background): the child's
  `turn.stop`, then one `agent.stop` with every field. Promoted with
  `promote-audits.mjs subagent-stop <2.0.17-root> <2.3.0-root>`.
- `subagent-late` on 2.3.0: the same order when the child outlives the
  parent's first execution.
- `subagent-fail`: the child's model request answers HTTP 400, so it fails
  within seconds (a 500 is retried for about 90 s). One `agent.stop`, with no
  `lastMessage`, on 2.0.17 and 2.3.0.
- `subagent-followup`: a second `subagent` call sends a follow-up to the same
  child by its `sessionID`. Two `agent.stop`s, same `agent.id`, each with its
  own execution's text, on 2.0.17 and 2.3.0.
  - Constructed ordering: the tool model answers the parent's follow-up call
    only once the capture has recorded the child's first
    `session.execution.succeeded`. A background child (2.3.0 and later) can
    still be running when its parent asks again. Without the ordering, the
    playback test failed intermittently on 2.3.2 (`expected 1 to be 2`) in
    harness-watch verify on master and on the branch.
  - Observed, not claimed (WSL, 2026-11-21): a follow-up that reaches a
    child while its first execution runs is queued into that execution's
    inbox (`session.inbox.enqueued`, then `session.inbox.delivered` with no
    new `session.execution.started`), and the execution succeeds once. The
    adapter then dispatches one `turn.stop` and one `agent.stop`, whose
    `lastMessage` is the follow-up's text. This happened in 3 of 3 runs on
    2.3.0 and on 2.3.2 when the child's first answer was delayed 3 s. Unforced,
    the follow-up arrived early in 0 of 10 runs on 2.3.0, 2 of 10 on 2.3.2
    (filtered), and 7 of 15 whole-file runs on 2.3.2, whether on master or
    the branch, with or without network. The same mechanism on both builds,
    so a timing change, not a behavior change.
- `subagent-opt-in`: the opt-in `background: true` argument on 2.0.17 and
  2.2.6. On 2.0.17, a child that finished while `run` was still going
  dispatched `agent.stop`, and its result started a second parent execution
  without a turn id. With `HKN_CHILD_DELAY_MS=3000` (constructed timing,
  unset by default), `run --standalone` exited first: the child only started,
  and neither its `turn.stop` nor `agent.stop` dispatched. 2.2.6 waited for the
  same late child, and its result started a second parent execution.
- `stop` on 2.0.17, 2.2.6 and 2.3.0, and with `HKN_CHILD_DELAY_MS=6000` on
  2.3.0: one `agent.stop`, and every other count as before.

Not probed, and not claimed: a child created before plugin setup or in another
location (recognizing one would need a `session.get` lookup), an interrupted
child, a 2.3.0 inbox item whose `state` is not `completed`, the opt-in
`background` argument on builds other than 2.0.17 and 2.2.6, and deeper
nesting. A child created before plugin setup or elsewhere dispatches no
`agent.stop`, and an interrupted child dispatches only its own `turn.stop`.
`agent.start`, agent ids on the child's own `turn.stop`, and the `session.get`
recovery are #232, below.

## Subagent start, agent ids and recovery (#232)

Three additions on top of #231, all from signals the subscription and the
plugin context already carry.

**`agent.start`.** The child's `session.created` (with `parentID`), seen in
the plugin's own location, is also the subagent's start. The shim queues
`agent.start` under the parent, then the child's own `session.start`, in the
child's queue, so the agent's lifecycle encloses the child session's. Every
field comes from that one event, so `agent.id`, `correlation.agentId`,
`agent.type` and `correlation.parentAgentId` are rated `exact`. The event is
`approximate` because it is asynchronous: in every drive the child's own
prompt hook ran before its `session.created` reached the subscription, so the
child's `prompt.before` precedes `agent.start`. The dispatch is not ordered
with the parent's `tool.after`: a background child's launch notice can come
first or second. No vocabulary change: the subagent tool's `description` is
`raw.event.data.title`, and its prompt is the child's own `prompt.before`.

**Agent ids on the child's own `turn.stop`.** The child's completion now
carries `correlation.agentId` (the child, `exact`: the completion's own
`sessionID`) and `correlation.parentAgentId` (the parent, `emulated`:
remembered or looked up). This is the shape of Copilot's captured
`turn-stop-subagent`. The runtime does not strip undeclared fields
(ADR-0027 rates them), so every `turn.stop` hook sees them; a top-level
`turn.stop` has neither.

**Recovery (`session.get`).** Any session whose `session.created` this
instance never saw is looked up when its prompt reaches this instance's
prompt hook, and only there. That is not only a child: a top-level `serve`
session created before lazy setup, and every existing session's first prompt
after a reload, are looked up too. The lookup is not awaited by the prompt.
Only that session's own completion waits for it, in its own queue, at most
2 s (about 0.5 ms measured), so a top-level session's `turn.stop` can wait as
well. Cleanup's abort settles a pending lookup at once, so disposal never
waits on it. A lookup that throws, times out, or returns no `parentID` or
another location leaves the session as before, silently. A recovered child is
stored as a known child, so it also takes no stop prevention or notices.

The procedure is `../opencode-v2-audit/session-get` (`probe.mjs` runs `serve`
with only a probe plugin, which calls `ctx.session.get` from the prompt hook
and from the subscription and records each instance's view). Windows,
isolated state, loopback model, 2026-11-16:

| Scenario | 2.0.17 | 2.2.6 | 2.3.0 |
| --- | --- | --- | --- |
| `reload-followup`: idle reload (old instance disposed), then a follow-up to the same child | The new instance sees the child's prompt and completion, never its `session.created`; the lookup at the prompt returns the parent | same | same |
| `api-child-presetup`: `POST /session {parentID}` before any prompt, so before lazy setup, then a prompt to the child | The API dropped `parentID`: not a child | Missed `session.created`; the lookup returns the parent | same as 2.2.6 |
| `reload-mid-child`: reload while a child runs (its reply 4 s late) | The old instance is never disposed (8 s after everything ended) and handles the child; the new one also receives every later event | The old instance handles the child's completion, then is disposed | The old instance is disposed before the child completes; the new one sees only the completion, with no prompt: a miss |
| `reload-mid-child-then-followup` | After the follow-up both instances dispatch the parent's and the child's stops | old instance disposed; no duplicates | old instance disposed; no duplicates |
| `otherloc-both`: API child with `parentID` and another `location` | Location kept, `parentID` dropped | Put in the parent's location | Put in the parent's location |

`ctx.session.get` was a function on all three builds and returned the
stored record itself (not `{ data }`), with `parentID`, `agent`, `location`
and `title` for a child. An unknown id rejected with
`Session.NotFoundError` in under 1 ms. Over every lookup in those runs, from
the prompt hook and from the subscription, none hung:

| Build | Lookups | Median | p95 | Max |
| --- | --- | --- | --- | --- |
| 2.0.17 | 48 | 0.5 ms | 1.8 ms | 7 ms |
| 2.2.6 | 42 | 0.5 ms | 2.4 ms | 2.8 ms |
| 2.3.0 | 55 | 0.5 ms | 7 ms | 7.3 ms |

Through the shim, with the generated playback hooks (`drive.mjs`
`subagent-reload`, `subagent-api-child`, `subagent-reload-stop`; playback
tests "after a plugin reload", "created through the API", "takes no stop
prevention"):

- `subagent-reload` on 2.0.17, 2.2.6 and 2.3.0: after the capture plugin's
  `cleanup` record confirms the old instance is gone, the follow-up child's
  `turn.stop` carries both agent ids, and exactly one more `agent.stop`
  follows, with `agent.type` from the lookup. No second `agent.start`. Since
  #236 the old instance hands the child over when it is disposed, so this
  drive no longer needs the lookup; `subagent-reload-restart` and
  `subagent-reload-restart-stop` restart `serve` with the same state instead,
  where only the lookup can recognize the child, and pin the same outcomes on
  every build.
- `subagent-api-child`: the child's `turn.stop` carries both ids and one
  `agent.stop` follows on 2.2.6 and 2.3.0, where the API kept `parentID`. On
  2.0.17 it is an ordinary session. The test branches on the API's response,
  not on the version.
- `subagent-reload-stop` (prevention and notices on every stop), then a
  prompt straight to the child: the child ran exactly three executions and
  none of its requests carried the stop reason or the notice. With the child
  not stored (mutant `recovery-not-stored-playback`) the recovered child's
  stop was prevented and it ran a third execution before the direct prompt.

Not recovered, and not claimed:

- **A child in another location.** Not reproduced: subagent children took
  the parent's location in every capture, and 2.2.6 and 2.3.0 put an API
  child for another location in the parent's. If one occurs, the lookup in
  its own location's instance would cover it.
- An interrupted child (its `turn.stop` carries the ids; no `agent.stop`),
  and agent ids on the child's other events (`tool.*`, `session.start`,
  `prompt.before`).

A background child still running across a reload, and the 2.0.17 reload
leak's duplicates, were listed here as not recovered; #236 covers both
(below).

## Reloaded plugin instances (#236)

A reload while an execution runs leaves two plugin instances in one `serve`
process. The host side, from `.capture/opencode-v2-audit/session-get`
(`probe.mjs` with the probe plugin only, then `instances.mjs`; Windows,
isolated state, loopback model, 2026-11-16):

| Build | Idle reload | Reload while a child runs |
| --- | --- | --- |
| 2.0.17 | the old instance is disposed before the new one is set up | the old instance is **never** disposed |
| 2.2.6 | the same | the old instance is disposed when the execution ends, about 3.9 s after the new one's setup; it hears the child's completion first |
| 2.3.0 | the same | the old instance is disposed **before** the child's completion reaches the new one, and never hears it (8 of 8 runs, 12 to 27 ms) |

Over 17 runs and 187 watched events: every event had an `id`; the 34 ids
both instances heard were heard by the old one first (23) or in the same
millisecond (11), never by the new one first; the new instance never heard an
event published before its setup; and no event the old one heard after that
setup was missing from the new one. On 2.0.17 a new child created after the
reload is seen created by both instances.

Through the shim, with the generated playback hooks (`drive.mjs`
`subagent-reload-running` and `subagent-reload-running-stop`, through
`reload-audit.mjs`). The parent delegates a child that answers 4 s late; the
location reloads while it runs, and the drive waits for the capture plugin's
second `setup`. A fresh top-level session is prompted while both instances
live (`overlap`, asserted). Then the parent follows up the same child, and
delegates a new one. The drive counts completions by distinct event id: on
2.0.17 the leaked old capture instance records every event a second time.

| Playback test | 2.0.17 | 2.2.6 | 2.3.0 |
| --- | --- | --- | --- |
| A session started during the overlap reports once | before: `session.start` twice | before: twice | before: twice |
| Every completion once (parent, the child across the reload, the new child), `agent.start` once per child | before: duplicate stops and `agent.stop`s; the new child's `agent.start` twice | before: the parent's stop after the reload missed | before: the child's `turn.stop` and `agent.stop`, and the parent's follow-on stop, missed |
| Prevention once, never into a child | before: the fresh session's model saw the stop reason twice | before: twice | before: twice |
| A prompt steered into an execution the old instance still runs (`subagent-reload-running-steer`) | before: the child's `turn.stop` without its text or turn id, and the parent's continuation carried the steered prompt's id (2 of 2) | before: the child's `turn.stop` without its text or turn id | before: a later parent stop carried the steered prompt's id (3 of 3) |

The steer drive (review round) prompts the parent and the running child after
the reload, with prevention on; on 2.3.0 the parent's prevention continuation
answers 1.5 s late, so the steered parent execution ends while the old
instance lives (constructed timing). Whether a prompt was steered or started
its own execution is read from the captured events: the session's next
execution event after the prompt is a start or a completion.

With the shim all four pass on each build: 10 runs of the four tests per
build, no re-drive needed (and 10 runs of the first three per build before
the review round). The test drives once more if the
old instance was gone before the fresh session completed (once among the
captured 2.3.0 runs), or if the drive timed out on its transport before the
reload; never for a failed assertion.

Not claimed, or claimed with a limit (see `docs/opencode-families.md`):

- **The order of disposal on 2.3.0** is observed in every capture, not
  promised. Worst case, a build that delivers the child's completion first:
  if the old instance still receives it, it reports it, once; it is missed
  only if the host stops delivering events to the old instance before
  calling its cleanup, and then the new one skips it because it does not
  know the session yet.
- **A second reload** while the newer instance still has work running,
  queued or pending can drop an event the older one would have reported (a
  stop, or a `session.start`, `agent.start` or `context.compact.after`)
  (accepted and documented; #238 records the reasoning; pinned by unit
  tests L1 and L2).
- **Compaction during an overlap,** a prompt the new instance took after
  the handover but before reading the session's events (unit test Q3), and
  a segment both instances buffered around a steered prompt (Q5), a reload
  that adds hooks reading the turn's fields (Q7), and three instances where
  the newest other one's execution must be copied (Q8), are covered by unit
  tests only: no drive reproduces them. The playback hooks are generated once
  per drive with every field they can read, so a drive cannot reload into
  hooks that declare different fields without building a second artifact.
- **A reload that adds the first subscribing hook:** the old instance had no
  subscription, tracked no execution, and a steered prompt's id can still
  reach a later execution, as before #236.
- A server restart, or a reload across two Hooknostic releases: each
  instance reports as before.

## Nested checkouts

`nested` builds generated project wiring into an outer checkout and into
`.claude/worktrees/nested` inside it, each tracing under its own label, then
prompts one session in each location on a single `serve --stdio` server. V2
loaded both checkouts' `.opencode/plugins` for the nested location. With the
shared generated id the outer copy stayed active and the nested copy failed
with `Duplicate plugin ID`, so the nested session ran the outer checkout's
hooks. The plugin instance for the nested location also received the outer
session's `session.created` and execution events and dispatched `session.start`
and `turn.stop` for it; `prompt` and tool callbacks stayed location-scoped.
With per-checkout ids, nearest-integration serving and location filtering, both
copies are active and every dispatch in each location carries that location's
label. The `nested-*` and `location-*` mutants in `verify-mutations.mjs` remove
the serving guard, the id suffix, the components guard and each filter branch.

The distribution example now bundles its MCP server. The package capture driver still substitutes its dependency-free fixture and redirects the MCP argument to that fixture; marketplace registration files are excluded from the source inventory.

## Turn fields

Question: does a v2 plugin see the text of an execution's last assistant message
and the prompt that started it? `session.execution.succeeded` carries only
`{ sessionID }`, and `ctx.session` has no message-list API.

`drive.mjs observe` against 2.0.18 (Windows, 2026-09-28; the driver isolates
HOME, USERPROFILE and all four XDG homes, so a side-by-side OpenCode 1 install
shares no state). The capture plugin's `ctx.event.subscribe` loop recorded, for
the one session: `session.inbox.enqueued` (its `inboxID` equal to the prompt
hook's `messageID`), `session.execution.started`, per model step
`session.step.started` with a fresh `assistantMessageID`, then
`session.text.started`, `session.text.delta` and
`session.text.ended { assistantMessageID, ordinal, text }` for the answer step,
`session.step.ended`, and finally `session.execution.succeeded`. So plugins do
receive `session.text.*`, in order, before completion.

The shim therefore buffers `session.text.ended` per running execution, keyed by
session and reset at `session.execution.started`, and reports the last
assistant message's segments as `turn.stop.lastMessage`. The prompt hook's
`messageID` waits for the execution it starts and becomes
`turn.stop.correlation.turnId`; a synthetic continuation, which runs no prompt
hook, has none, and a prompt admitted while an execution runs is handed to no
later execution. What the shim gathered reaches the decoder beside the
completion envelope, never inside `event.raw`. Both are rated `emulated`, and both are skipped unless a
`turn.stop` hook declares them. Promoted as `fixtures/opencode/2.0/turn-fields`
and `execution-succeeded-with-turn`.

## 2.4.0 and 2.4.1 (#303)

Question: harness-watch run 45213265898 failed model-free playback on 2.4.1
and the free drift lane reported drift. Which changes reach the adapter?

The failing scenarios were repeated on Windows (2026-11-23) against native
`@opencode/cli` 2.3.2, 2.4.0 and 2.4.1 installs in scratch prefixes, each
bootstrapped by its own `postinstall.mjs`, through `HKN_OPENCODE_BINARY` and a
`PATH` prefix, with `HOOKNOSTIC_PLAYBACK_VERSION` set to match. Loopback model
only; no credential or paid model. Two harness changes, both first seen on
2.4.0 and absent on 2.3.2:

- **The background child's result wrapper.** `drive.mjs subagent`: the
  parent receives `<background-result kind="subagent" sessionID=... state=...
  description=...>` instead of `<subagent ...>`, from the same synthetic
  `session.inbox.enqueued` item (`metadata.source: subagent`, `childID`). No
  decoder or shim code reads the wrapper; playback and `stop-audit.mjs` matched
  the old one. `promote-audits.mjs background-result <subagent-root>` promoted
  the 2.4.0 item as `subagent-background/inbox-background-result.json`.
- **A `server/discover` POST before `initialize`.** `drive.mjs remote`: each
  remote server first receives `server/discover` with
  `mcp-protocol-version: 2026-07-28`. The constructed Streamable HTTP peer
  answers any unknown method with an empty result, after which OpenCode
  initialized, listed and called the tool with the declared headers. The
  legacy SSE endpoint answered both POSTs 405 and received no GET, so the
  missing fallback stands. `promote-remote.mjs --as
  observations-server-discover.json remote <remote-root>` promoted the 2.4.0
  drive beside the baseline. How a real 2026-07-28 server answers discovery,
  and what OpenCode does with a non-empty answer, was not probed here; see
  "MCP 2026-07-28 discovery (2.4.6)".

The drift lane's remaining differences are payload shapes that no decoder
reads: shell `execute.before` gains `codemode` and `info`; shell
`execute.after` replaces `result.output.{exit,truncated,status}` with
`exitCode` and `wallTimeSeconds` (`result.metadata` still has the old three,
and `tool.after` reads `result.content`); the `context` callback's messages
lose `metadata` and its tools gain `generate_image` and `generate_video`. The
missing `workdir` in the drift report is the scripted call omitting it; the
advertised shell schema still lists `command` and `workdir`.
`promote-audits.mjs watch-variants <events.jsonl> watch-linux` promoted the
first snapshot of each new shape from the run's artifact (SHA-256
`e5a9ce66503cde97dc25cdabf294eb7b06b9bef6faf6035af26e3052a543d93d`), so the
same session compares clean.

Consequence: 2.4.1 stays inside the `>=2.0.17 <3` profile. No normalized view,
effect or capability cell changed. Playback now matches whichever wrapper the
build's validation record says, and asserts the SSE sequence as discovery
POSTs, one failed `initialize` and no GET.

## MCP 2026-07-28 discovery (2.4.6)

Question: MCP 2026-07-28 drops the `initialize` handshake and requires
`server/discover`. A client that also speaks the older protocol detects the
server's era before falling back to `initialize`. What does OpenCode do
against a legacy peer that refuses its probe, and against a real discovery
answer? Do hooked MCP tool calls still work either way?

What the specification requires (Streamable HTTP, which these peers serve):

- A dual-era client sends a modern request first. On `400 Bad Request` it
  inspects the body. An empty body, or one that is not a recognized modern
  error, means a legacy server, and the client falls back to `initialize`
  (2026-07-28 Streamable HTTP binding, "Backward Compatibility"). The
  binding names no fallback on a 200 answer.
- The probe carries `MCP-Protocol-Version: 2026-07-28`. A legacy server
  MUST answer a request whose `MCP-Protocol-Version` it does not support
  with 400 Bad Request (2025-11-25 binding, "Protocol Version Header").
- So a spec-following legacy peer answers the probe with a plain 400. At a
  version it supports, or with no header, an unserved method is an ordinary
  200 with JSON-RPC error -32601.
- On stdio there is no status code: the client falls back on any error
  that is not a recognized modern one, or on no answer.

Method: Windows, `@opencode/cli` 2.4.6 in a scratch prefix, through
`HKN_OPENCODE_BINARY` with `HOOKNOSTIC_PLAYBACK_VERSION=2.4.6`. The drive
isolates HOME and the XDG homes and uses the loopback model only.
`drive.mjs remote` and `drive.mjs project-remote` ran against each peer:

1. 2026-12-08, legacy peer answering the probe with 200 and -32601: not
   what the binding prescribes, kept as a record of OpenCode's tolerance.
2. 2026-12-09, `HKN_REMOTE_MCP_ERA=legacy`, the default and what the remote
   fixtures model: the plain 400 above
   (`packages/cli/test/mcp-legacy-http.mjs`). Its `initialize` answers the
   version asked for when it supports it. `drive.mjs project-oauth` also ran
   against the OAuth peer, which applies the same rule once authorized.
3. 2026-12-08 and, against the validating peer, 2026-12-09:
   `HKN_REMOTE_MCP_ERA=modern`, a 2026-07-28 server (`remote-mcp.mjs`).
   - It answers `server/discover` with `supportedVersions` `["2026-07-28"]`,
     `capabilities`, `resultType`, `ttlMs`, `cacheScope` and `_meta` server
     info. Every result carries `resultType`.
   - It validates each request (Server Validation). A missing or
     mismatched `MCP-Protocol-Version`, `Mcp-Method` or `Mcp-Name` is 400
     HeaderMismatch (-32020). `Mcp-Name` is decoded from its Base64 sentinel
     form first, and a sentinel that is not canonical Base64 of UTF-8 is
     refused the same way.
   - Missing `_meta` protocol version, or client capabilities that are not
     an object, is 400 Invalid params (-32602).
   - Which methods carry `Mcp-Name` is an own-key lookup, so a method named
     `toString` is an unknown method like any other.
   - An unsupported version is 400 UnsupportedProtocolVersion (-32022),
     with `supported` and the `requested` string.
   - An unimplemented method, `ping` and `initialize` included, is 404 with
     -32601. A legacy client's headerless `initialize` fails header
     validation, and the error names `2026-07-28`.

`/sse` is the legacy HTTP+SSE server in every run.

Observations:

- **400 (the spec's rule): fallback.** `server/discover`
  (`mcp-protocol-version: 2026-07-28`) got the plain 400. OpenCode then sent
  `initialize`, `notifications/initialized`, a GET, `tools/list` and
  `tools/call`, at `2025-11-25`, the version it asked for and the peer now
  echoes.
- **200 with -32601 (tolerated, not prescribed): the same fallback.** Run 1
  produced the same sequence, at the `2024-11-05` that peer answered with.
  2.4.0 behaved the same after an empty 200 result. So OpenCode 2.4.6 also
  falls back on a 200 answer that is not a DiscoverResult. That is its own
  tolerance, not something the specification promises, and the fixtures no
  longer rely on it.
- **OAuth.** The unauthorized probe got 401, and OpenCode still sent
  `initialize` (also 401) before it ran OAuth. Authorized, the probe got the
  plain 400, and OpenCode fell back to `initialize` at `2025-11-25`. It did
  so again when it reconnected, then called the tool.
- **DiscoverResult: stateless.** After discovery OpenCode sent no
  `initialize`, no `notifications/initialized` and no GET. `tools/list` and
  `tools/call` went straight to `/http`. Each carried
  `MCP-Protocol-Version: 2026-07-28` and `Mcp-Method` matching the body, and
  the call also carried `Mcp-Name: hooknostic_echo`. In `_meta` they carried
  the protocol version, client info (`opencode` 2.4.6) and client
  capabilities, an object, so every request passed the validating peer's
  checks. The `remote` and `project-remote` drives were run again against
  the peer with its last three checks added (own-key method lookup, object
  capabilities, strict Base64) and went the same way. No session header was
  sent.
- **Tool calls, by drive.** Every call reached the model with its peer's
  marker and no recorded errors.

  | Drive | Marker the model received | Capture plugin | Compiled hooks |
  | --- | --- | --- | --- |
  | `remote` | `hooknostic-remote-output` | `execute.before`/`execute.after` saw `hooknostic_echo` | none: this drive installs the capture plugin alone |
  | `project-remote` | `hooknostic-remote-output` | the same | traced `tool.before` and `tool.after` for the call |
  | `project-oauth` | `hooknostic-oauth-output` | the same | traced `tool.before` and `tool.after` for the call |

  In the two project drives the declared header arrived expanded
  (`remote-expanded`).
- The legacy SSE server again got `server/discover` and `initialize` POSTs,
  answered both 405, and received no fallback GET.

Consequence: no decoder, shim or capability change. The playback lane keeps
the legacy peer, whose answer to the probe is now the plain 400 the
specification prescribes. This re-probe left its assertions unchanged:
discovery POSTs, then one failed `initialize` on `/sse`. 2.5.0 later made a
second attempt, and the assertion now follows each build's record (2.5.0,
below).

Every hand-written legacy MCP server and peer in the repository now refuses
the probe as its transport requires
(`packages/cli/test/mcp-peers.test.ts`). Streamable HTTP peers answer a plain
400 for an unsupported `MCP-Protocol-Version`. Stdio and HTTP+SSE servers
answer -32601. The modern era is reachable for re-probing.

Not observed: a modern server that also serves `initialize`, and Linux or
macOS.

## bash and cwd repair (2026-12-08)

**Question.** OpenCode's built-in tool-input repair plugin rewrites some model
calls inside `execute.before`: from 2.2.5 (anomalyco/opencode#60687) it runs a
call to `bash` as `shell` when no tool is named `bash`, and from 2.4.5
(anomalyco/opencode#68184) it renames a shell call's `cwd` to `workdir`, which
it used to drop. The toolmap knows only `shell` and `workdir`. Does the
generated hook see the call before the repair (`bash` is `other`, so a
`kind: "shell"` guard would never run for a command the host then runs; a raw
`cwd` would leave `tool.shell.cwd` missing for a command running there) or
after it?

**Method.** `drive.mjs alias` scripts three calls from the loopback model
(constructed replies; the payloads are the harness's own):
`bash {command}` carrying the playback hook's rewrite marker, `bash {command}`
carrying its block marker, and `shell {command, cwd: "<project>/working
directory"}` whose command writes `cwd-probe.txt` relative to the directory it
ran in. `alias-match` builds the hooks with `match: { kind: "shell" }`, and
`package-hooks-alias` loads them from a packed hooks-only package instead of
project wiring, since the two load at different points. The playback trace now
records each tool event's input and `tool.shell.cwd`, so the run shows what
the generated hook itself received. Windows 11, native scratch installs of
2.0.17, 2.2.4, 2.2.5, 2.4.4, 2.4.5 and 2.4.6 behind `HKN_OPENCODE_BINARY`,
isolated state, no credential or paid model.

**Observed.**

| Build | The hook's view of `bash` | Outcome | The hook's view of `cwd` | Ran in |
| --- | --- | --- | --- | --- |
| 2.0.17, 2.2.4 | `bash`, kind `other` | refused: `No tool named "bash"`; neither marker written | dropped | session directory |
| 2.2.5 | `shell`, kind `shell` | rewrite ran, block held; content gains `There is no "bash" tool, so this ran as "shell"…` | dropped | session directory |
| 2.4.4 | `shell` | the same; the note now first, in `<tool-repair>` | dropped | session directory |
| 2.4.5, 2.4.6 | `shell` | the same | `workdir`, so `tool.shell.cwd` set | `working directory` |

The capture plugin, a project plugin like the generated one, saw the same
repaired call in every run, and on 2.4.6 all three routes agree. No other
plugin was loaded. The bus
events still say what the model sent: `session.tool.input.started` names
`bash`, and `session.tool.called` carries the raw `cwd`. Only the hook
boundary is repaired.

`alias-plugin-bash` (2.4.6) has the capture plugin register its own `bash`
tool, which echoes its input and runs no shell. The repair then left both
`bash` calls alone: the hooks saw `bash` (kind `other`), and the plugin's
tool ran, writing neither marker.

**Consequences.** The guarantee is scoped to what ran. In every configuration
probed, the repair ran before the generated hooks' `execute.before`: project
wiring on each build from 2.2.5, and on 2.4.6 also a packed hooks-only
package and a `kind: "shell"` matcher, which would not have run for these
calls had the hooks seen `bash`. In those configurations a model's `bash`
call that the host runs as its built-in `shell` reached the hooks as `shell`,
and before the repair existed the host refused it. Only the generated plugin
and the capture plugin were loaded, so this does not establish the order
against every other plugin. A plugin that registers its own `bash` tool is a
different case (`alias-plugin-bash`): its calls are not repaired, run that
tool, and reach the hooks as `bash`, kind `other`, so a `kind: "shell"` hook
does not guard them. No hook in these runs saw a raw `cwd`, and
`tool.shell.cwd` matched where the command ran, absent exactly when that was
the session directory. The toolmap is unchanged: `bash` stays absent, which
is right for a plugin's own `bash` tool, whose shape is that plugin's. `promote-audits.mjs alias
<version>=<root> ...` promoted `tool-bash-before` (2.0.17),
`tool-bash-repaired-after` (2.2.5), `tool-shell-cwd-dropped-before` (2.0.17)
and `tool-shell-cwd-renamed-before` (2.4.5), and each build's tool hooks and
bus events as `alias/events-<version>.jsonl`. The playback test "a model's bash
call runs only as a shell call the hooks saw" asserts the matching row for the
build under test, taking the thresholds from the 2.2.5 and 2.4.5 validation
records. Mutants: the 2.2.5 record moved to 2.2.4 and run against 2.2.4 (the
hooks saw `bash`), and `cwdKey: "cwd"` run against 2.4.6 (`tool.shell.cwd`
missing while the command ran in `working directory`), each failed all three
modes.

Not probed: other plugins loaded beside the generated one (npm packages,
user-level plugins, plugins registering `execute.before` themselves) in any
order, Linux and macOS, the TUI and the background service, a Code Mode
script calling `tools.bash` or passing `cwd` (the upstream review says Code
Mode calls take the same repair), and a call sending its whole input as a JSON
string, where upstream says `cwd` is still dropped.

## Permission decline and siblings (2026-12-08)

**Question.** From 2.4.5 a declined permission ends the step as a user stop
(anomalyco/opencode#68079), and a declined or crashed tool stops the step's
parallel tools (#68077). What do the hooks see when a permission is refused,
by the generated `permission.request` hook or by the user: which execution
event ends the turn, does `turn.stop` dispatch, does stop prevention post, and
do the stopped siblings report `tool.error`?

**Method.** `drive.mjs decline` and `decline-reply` run `serve --stdio` with
the generated playback hooks, stop prevention and notices on
(`prevent-stop-once,notify`), through `decline-audit.mjs`. Two sessions each:
`single`, where every permission asks and the model makes one shell call, and
`siblings`, where a session rule asks only for a command naming
`hooknostic-decline` and the model makes that call and an allowed one in the
same step, which writes `sibling-started.txt` at once and
`sibling-finished.txt` 5 s later. In `decline` the hook's
`permission.request` block denies the ask (`permission-deny`); in
`decline-reply` the drive rejects it through
`POST /session/:id/permission/:id/reply` as a user would. The audit then
waits for the prevention continuation and its notice (`decline`), or 8 s
(`decline-reply`). Windows 11, 2.0.17, 2.4.4, 2.4.5 and 2.4.6, isolated
state, loopback model.

**Observed.**

| | 2.0.17, 2.4.4 | 2.4.5, 2.4.6 |
| --- | --- | --- |
| Hook block | `execute.after` error (Tool.Error wrapping `Permission.BlockedError`; on 2.0.17 its message read `Unable to execute command: …`), `tool.error`; the model continues, the execution succeeds, prevention posts and its continuation runs, the next stop takes the notice; the sibling runs to the end and reports `tool.after` | the same, with the hook's message |
| User reject | `session.execution.interrupted`, reason `shutdown`; `turn.stop` once, nothing posted; no `execute.after` for the declined call; the sibling runs to the end, reports `tool.after`, and the execution ends after it | reason `user`; `turn.stop` once, nothing posted; the sibling is interrupted (`session.tool.failed`: `Tool execution interrupted`) before its command wrote a marker, and neither call reaches `execute.after` |

`evaluate` fired with `ask` for the declined call and `allow` for the
sibling. No run executed the declined command.

**Consequences.** No code change. A hook's block is a tool error, not a
decline: it never ends the turn or stops siblings, and prevention still
applies after it. A user's decline ends the turn as interrupted on every
build, so the shim posts nothing, as before. What changed in 2.4.5 is the
reason and the sibling: an interrupted sibling dispatches neither `tool.after`
nor `tool.error`, so a hook pairing `tool.before` with an after-event sees
none for it. The `permission.request.block`, `turn.stop.observe`,
`turn.stop.prevent` and `tool.error.observe` rationales say so.
`promote-audits.mjs decline <version>=<root> ...` promoted each run as
`decline/<effect>-<version>.json` (reduced to the fields the claims read),
`execution-interrupted-decline` (2.4.5) and `tool-shell-denied-after`
(2.4.6). The playback test "a denied ask fails only its call, a declined one
stops the execution" asserts the table for the build under test, with the
2.4.5 threshold read from its validation record.

The serve drives' API calls time out after 15 s. On this machine, under load
from other concurrent harness runs, the first prompt, which sets the plugins
up, sometimes took longer, and the deeper the project directory the longer
(the server watches every ancestor). `HKN_API_TIMEOUT_MS` raises the bound for
a local capture; the runs above used 60000 and the default OS-temp root.
`lifecycle.mjs` now names the route and keeps the server's output when a call
times out.

Not probed: a decline through the TUI, a question cancellation or a crashed
tool (which #68077 also covers), a sibling whose command was already running
when the decline arrived (in every 2.4.5 and 2.4.6 run it was stopped before
it wrote its first marker), and Linux and macOS. The playback test therefore
asserts a stopped sibling only at the hooks (no `tool.after`, no
`tool.error`), not by its marker, which on another OS could still appear if
the host stops the tool without killing its process.

## Code Mode call ids and permission prompts (2026-12-08)

**Question.** From 2.3.1 each tool call inside a Code Mode program gets its
own call id in hooks, while permission prompts stay on the outer `execute`
call's id (anomalyco/opencode#64324). `permission.request.correlation.toolCallId`
is the evaluation's `source.id`, rated `exact`. For a prompt an inner call
raises, which `tool.before` does it match?

**Method.** `drive.mjs codemode-ask` runs `serve --stdio` with the MCP
fixture server and the custom tool beside it (as the `mcp-` drives have them),
through `codemode-audit.mjs`: one session whose every permission asks, and one
scripted `execute` program that calls `tools.hooknostic.hooknostic_echo` and
`tools.hooknostic.custom_echo` together. The drive answers each pending
permission `once` through the API. The playback trace now records each
event's `correlation.toolCallId`. Windows 11, 2.0.17, 2.3.0, 2.3.1 and 2.4.6,
isolated state, loopback model.

**Observed.** Only the MCP call asked (`action` is its tool name, `resources`
`*`); the outer `execute` and the custom tool did not.

| Build | Outer `execute` | Inner calls at `execute.before`/`after` | The prompt's `source.id` |
| --- | --- | --- | --- |
| 2.0.17, 2.3.0 | `call_probe_1` | `call_probe_1`, both | `call_probe_1` |
| 2.3.1, 2.4.6 | `call_probe_1` | one id each, neither the outer's | `call_probe_1` |

The generated hooks' `tool.before`, `tool.after` and `permission.request`
carried the same ids, decoded unchanged. On 2.4.6 the MCP server's
`tools/call` carried no call id (`_meta` has the session id and a progress
token); the other builds' were not compared.

**Consequences.** No code change. `permission.request.correlation.toolCallId`
stays `exact` under ADR-0027 (the native event carries the value), and its
rationale now says that for an inner call the value is the program's id: from
2.3.1 it matches the outer `execute`'s `tool.before` and no inner call's. The
`tool.*.correlation.toolCallId` rationales say inner calls shared the program's
id up to 2.3.0. The rating stays `exact`, and the rationale says the id joins
to the outer `execute` call, not to a unique inner call, and that the inner
call must not be inferred from the evaluation's `action`: it names the inner
tool, but nothing in it tells two concurrent inner calls of the same tool
apart. `promote-audits.mjs codemode <version>=<root> ...`
promoted each run as `codemode/codemode-<version>.json`,
`permission-ask-codemode` and `tool-mcp-inner-own-id-before` (both 2.3.1).
The playback test "keeps a Code Mode prompt on the program's call id" asserts
the table for the build under test, with the 2.3.1 threshold read from its
validation record.

Also seen, not acted on: from 2.3.0 the MCP call's evaluation carries
`metadata: { input: {} }` (2.0.17: `metadata: {}`); shell evaluations carry no
`metadata` on any build probed. Whether `metadata.input` is the inner call's
input was not probed with a non-empty input, and nothing decodes it.

## Shell timeouts and background commands (2026-12-08)

**Question.** From 2.3.1 a shell command that outlives its timeout moves to
the background instead of being killed. What does `execute.after`, and so
`tool.after`, report for it?

**Method.** `drive.mjs shell-background` (`run --standalone`, generated
project wiring) scripts two shell calls: one whose command writes
`timeout-finished.txt` after 12 s, given `timeout: 1000`, and one whose
command writes `background-finished.txt` after 3 s, given `background: true`,
both arguments the advertised shell schema lists (on 2.0.17 too). The
captures below ran with 4 s and 2 s; the playback drive now spaces the two
results about 8 s apart (constructed timing), so each starts an execution of
its own instead of possibly being steered into the other's. Windows 11,
2.0.17, 2.3.0, 2.3.1 and 2.4.6, isolated state, loopback model.

**Observed.**

| Build | Outlived its timeout | `background: true` |
| --- | --- | --- |
| 2.0.17 | killed; `execute.after` completed with `Command exceeded timeout of 1000 ms…` and `Timed out before completion`; the marker never written | the launch notice at once; `run --standalone` exited as the execution ended, before the command finished: no marker, no result |
| 2.3.0 | killed (`exit 143`, `SIGTERM`); `execute.after` completed with `Command timed out after 1 seconds…`; the marker never written | `execute.after` completed at once with `Command moved to the background (shell ID: …)`; the command finished, and its result reached the inbox as a synthetic `<shell id=… state="completed" …>` message that started another execution |
| 2.3.1 | `execute.after` completed at once with the launch notice and `The command did not finish within its timeout of 1 seconds and was moved to the background…` (`result.output` has the `shellID`, `exitCode: null`); the command finished, and its result started another execution as above | the same as 2.3.0 |
| 2.4.6 | as 2.3.1; the result wrapped as `<background-result kind="shell" …>` | as 2.3.1, with the new wrapper |

Each execution a result started dispatched `turn.stop` without a turn id:
two in all on 2.3.0, three on 2.3.1 and 2.4.6 (one on 2.0.17). The builds
between 2.0.17 and 2.3.0 were not probed for when `run` began waiting.

**Consequences.** No code change. `tool.after` for a backgrounded command
reports the launch notice, as for a background subagent, and the command's
output reaches no tool hook; `tool.after.observe`, `turn.stop.observe` and the
`turn.stop.correlation.turnId` rationale say so.
`promote-audits.mjs shell-background <version>=<root> ...` promoted
`tool-shell-timeout-after` (2.3.0), `tool-shell-timeout-background-after`
(2.3.1) and each build's result message as
`shell-background/inbox-<version>.json` (2.0.17's run was not promoted).
The playback test "reports a backgrounded shell command's launch notice"
asserts the table for the build under test, with the 2.3.1 and 2.3.0
thresholds read from their validation records. It reads the portable
`tool.after` output from the generated hooks' trace (now recorded), requires
it to equal the content the model got and to name the launched shell id, and
follows each result from its inbox item, by that shell id, to the execution
it started and that execution's `turn.stop`, which must carry no turn id,
while the prompt's own execution stops with the prompt's id. A decoder
reporting `result.output` instead, and a shim keeping the prompt's id
pending past its execution, each failed it on 2.4.6. Not probed: a backgrounded
command that fails, and the TUI.

## Compaction on 2.4.6 (2026-12-08)

Upstream's 2.3.1 runs automatic compaction in the background by default
(`compaction.background`). `drive.mjs lifecycle` was re-run on 2.4.6
(Windows, isolated state, loopback model). Manual compaction through
`POST /session/:id/compact` now answers with a queued inbox item
(`type: "compaction"`, `delivery: "steer"`) and runs as an execution of its
own (`session.execution.started`, `session.compaction.started`, `…ended`,
`session.execution.succeeded`). The compaction callback ran before summary
generation, the summary request carried the generated
`context.compact.before` marker, and `context.compact.before` and
`context.compact.after` dispatched once each, so the `exact` ratings stand
for manual compaction, and the rationales say they rest on that route.
Automatic compaction was not driven: the free lane cannot fill a context
deterministically (`docs/testing.md`). It is recorded as inconclusive, in the
rationales and in the `context-compact` scenario's OpenCode reason
(`packages/testkit/src/scenarios.ts`), which the scheduled lanes report.

## Approval from a tool.before hook

`drive.mjs approval` checks `tool.before.requestApproval` (2.0.29 and later)
end to end through the generated shim. The probes that established the route
are in `.capture/opencode-v2-routes`. Set `HKN_TARGET_VERSION` to the build
under test: the artifact is built for that version, because the cell is not
claimed below 2.0.29. The playback hook returns `requestApproval` for the
session model's `approval` call, whose command writes the marker. The drive
runs over `serve` (`approval-audit.mjs`), one session per case, all under
allow-everything rules:

- `once`: Allow once through the reply API.
- `reject`: Reject.
- `feedback`: Reject with a message.
- `deny-rule`: a deny rule for `hooknostic-approval`, with nothing to answer.

Each case keeps the pending request, how many times the command ran, the
execution's end, the permission evaluations and what the model read about
the call.

On 2.0.29 and 2.4.6 every case asked under `hooknostic-approval`, with
resource `shell` and the hook's reason in `metadata`. A permission hook
received the request with effect `allow`, and the shim's hook made it ask.

- **Allow once:** the command ran once and the execution succeeded.
- **Reject:** the command did not run, and the execution ended interrupted
  (reason `shutdown` on 2.0.29, `user` on 2.4.6).
- **Reject with a message:** the command did not run, and the model read
  `{"error":{"type":"permission.rejected","message":...}}`. The execution
  succeeded.
- **Deny rule:** nothing asked, the command did not run, and the model read
  `Permission denied: hooknostic-approval`.

`promote-audits.mjs approval <root> <version>` promoted each build's
evaluation and `permission.asked` event to `fixtures/opencode/2.0/approval/`.
`opencode-v2-playback.test.ts` runs the drive on builds from the 2.0.29
record onward. On an earlier build it asserts that the cell is not claimed.
Checked on 2.0.17 (not claimed), 2.0.29 and 2.4.6. On this machine, 2.4.6
first hit the known first-prompt stall over `serve` once, then passed with
`HKN_API_TIMEOUT_MS=120000`.

## Prompt context as an instruction entry

`drive.mjs prompt-context` checks `prompt.before.context.add` (2.2.0 and
later) end to end through the generated shim, with the artifact built for
`HKN_TARGET_VERSION`. The playback hook adds
`hooknostic-context [prompt.before]` to every prompt
(`prompt-context-audit.mjs`). One `serve` session takes two prompts, a
compaction (summary mode) and a third prompt. Each turn records its prompt's
message id, the span of its model requests, and its
`session.instructions.updated` events.

On 2.2.0 and 2.4.6:

- The first turn's first agent request had the context in the system message
  under its prompt's key.
- The second turn's had it in a user-role `<system-update>` just before the
  prompt, escaped, with the first entry still in the system message.
- After the compaction, the third turn's system message held both earlier
  entries, and its own context was announced before its prompt.

Two more sessions post a second prompt while the first prompt's execution
runs. The session model's `slow` mode makes the first prompt call a 4 s shell
command, and the second prompt goes in once `execute.before` has fired:
steered in one session, queued (`delivery: "queue"`) in the other. On both
builds, both second prompts' hooks ran when they were posted, during the
shell call, and the entries were announced at the execution's next request,
after the tool result:

- **Steered:** that request also carried the steered prompt, and the
  announcement was the message just before it.
- **Queued:** that request carried no queued prompt. The queued prompt arrived
  in the request after, so its context had come a step early, in the first
  prompt's turn.

Both ended in one execution. The playback test asserts both placements.

Each put raised `session.instructions.updated`, with `api/<key>` in `delta`
and the rendered text. An earlier attempt keyed by the raw message id was
refused (the key pattern rejects capitals), and the shim reported it and let
the prompt through. That is why the key writes each capital as `.` and its
lower case.

These drives ran with the key `hooknostic-prompt-<prompt>`. The key now also
names the plugin, `hooknostic-prompt-<plugin>-<prompt>`
(`.capture/opencode-v2-routes/README.md`, "Outcome"), so two plugins adding
context to one prompt keep one entry each instead of the second superseding
the first, unless their 48-bit plugin parts coincide, which is negligible but
possible. The drives were not run again with it; the playback test expects
the new key, so a host refusing it would fail the test.

`promote-audits.mjs prompt-context <root> <version>` promoted each build's
second-prompt event, an extraction of each turn's fragments, and the two
concurrent sessions' timelines and fragments to
`fixtures/opencode/2.0/instructions/`. `opencode-v2-playback.test.ts` runs
the drive on builds from the 2.2.0 record onward. Checked on 2.1.4 (not
claimed), 2.2.0 and 2.4.6.

`harness-playback.ts`'s `contextAddEvents` now follows the build's version
override, as the shim's capabilities already did. Before, it resolved at the
reference build, so a context cell claimed only above that build was never
driven.

## 2.4.6 harness-watch drift

The harness-watch dry run 48231874915 (Linux, free playback transport) passed
its lane and reported drift in the `context` callback only. Against the 2.4.1
`context-watch-linux` snapshot the one difference is that the tools no longer
include `generate_image` and `generate_video`. The report's other context lines
(`messages` without `metadata`, the subagent tool without `background`,
`read.offset` without `minimum`) compare against the 2.0.17 fixtures and were
already true of 2.4.1. Which build dropped the two tools is not established:
the local Windows captures on 2.0.17 to 2.4.6 never listed them, and 2.3.1
listed `experimental_image_generate` instead, so the list depends on more than
the build. No decoder reads the tool list. The shell tool's description still
states `Commands run on Linux using bash.`, which `statedShellV2` reads as
`bash` and the shim turns into the `posix` dialect (unit-tested on the
promoted payload). `promote-audits.mjs watch-variants <events.jsonl>
watch-linux-246` promoted the first snapshot (artifact SHA-256
`e06d43e3309e4ff5181f3aa25bc4e1066b2d2b1aeeb5a9ee7d364f66ead1cd83`). The shell
`execute.before` and `execute.after` matched committed shapes and were not
promoted. No normalized view, effect or capability cell changed.

## 2.5.0

Question: a harness-watch dry run of master against 2.5.0 (run 48244350624)
failed one test, "remote records the missing legacy SSE fallback". The test
expected the legacy SSE endpoint to get discovery POSTs followed by one
`initialize`. What does 2.5.0 send, and does it still never fall back to
GET?

Method: Windows, 2026-12-09. Native `@opencode/cli` 2.0.17, 2.4.6 and 2.5.0
installs in scratch prefixes, through `HKN_OPENCODE_BINARY` with
`HOOKNOSTIC_PLAYBACK_VERSION` set to match. Loopback model only, isolated
state. `drive.mjs remote` and `drive.mjs remote-legacy` ran on each build;
`remote` ran five more times on 2.5.0. The `sse` server is the same in both
drives, a legacy HTTP+SSE endpoint that answers POST 405 and would stream
on GET. `remote-legacy` declares it `protocol: "legacy"` (`capture.js`).

POSTs the SSE endpoint received, in order:

| Build | `remote` (default protocol) | `remote-legacy` |
| --- | --- | --- |
| 2.0.17 | `initialize` | `initialize` |
| 2.4.6 | `server/discover`, `initialize` | `initialize` |
| 2.5.0 | `server/discover`, `initialize`, `server/discover`, `initialize` | `initialize` |

Every POST was answered 405, and no build sent a GET. All six 2.5.0
`remote` runs gave the same sequence. The Streamable HTTP server in the same
2.5.0 drive was probed once and initialized twice, then listed and called the
tool. So on 2.5.0 the working endpoint was initialized twice but probed
once, while the failing endpoint was probed before each `initialize`;
whether OpenCode keeps any state between the two attempts is not observed. The release
notes mention remote MCP connection pooling (#68977). That it causes the
second attempt is plausible, not established. 2.4.6 is the last 2.4.x
release, so the change is first seen in 2.5.0.
`promote-remote.mjs --as observations-sse-retry.json remote <root>
remote-legacy <root>` promoted the two 2.5.0 drives.

Consequence: no decoder, shim or capability change; 2.5.0 stays inside the
`>=2.0.17 <3` profile. The playback test now derives the exact SSE POST
sequence from the 2.4.0 discovery record and the 2.5.0 record: one attempt
before 2.5.0, two from it under default protocol selection, one with
`protocol: "legacy"`. It still asserts that no GET reaches the endpoint.

## 2.6.6 harness-watch drift

The harness-watch run 50933090359 (Linux, free playback transport) passed the
2.6.6 lane and reported drift in the shell `execute.after` callback only.
Against the 2.4.1 `tool-after-watch-linux` snapshot, `result.output` adds
`truncated: false`, and the empty command's `result.content` text is
`(no output, exit code 0)` instead of `(no output)`. The report's other
differences compare against older fixtures and were already true of the
2.4.1 snapshot. No decoder or shim reads the added field; `tool.after` passes
`result.content` through as before. `promote-audits.mjs watch-variants
<events.jsonl> watch-linux-266` promoted the first unmatched shell
`execute.after` snapshot (artifact SHA-256
`9818a0228ea9160e1665ac73a00961cff2550fef67e891da38e9bc1b1cd32b08`), and
the saved session compares clean (exit 0; drift, exit 4, without the fixture).
The other compared variants matched committed shapes and were not promoted.
No normalized view, effect or capability cell changed.

## 2.6.7 harness-watch drift

The harness-watch run 52316105847 (Linux, free playback transport) passed the
2.6.7 lane and reported drift in the `context` callback only. Against the
2.4.6 `context-watch-linux-246` snapshot, the advertised `read` tool's `limit`
schema replaces `minimum: 0` with `exclusiveMinimum: 0` (numeric); the other
context lines in the report compare against older fixtures and were already
true of the 2.4.6 snapshot. The raw capture also carries unrelated non-shape
changes in tool descriptions and system instructions (including a
`core/temp-dir` entry), which the shape comparator does not compare. No decoder
or shim reads the advertised tool schemas, and the shell tool still states
`Commands run on Linux using bash.`, which `statedShellV2` reads as `bash` and
`dialectOfStatedShell` maps to `posix`. `promote-audits.mjs watch-variants
<events.jsonl> watch-linux-267` promoted the first unmatched `context` snapshot
from `captured-opencode-v2-1798468742-3043-13367/events.jsonl` (SHA-256
`3d90cbde203d9b97688965a28f32163092c85c40b1815811cb6e899f26b203d2`), and the
saved session compares clean (exit 0; drift, exit 4, without the fixture). The
other compared variants matched committed shapes and were not promoted. No
normalized view, effect or capability cell changed.

## Runner changes after these observations (2026-12)

This branch changed the drive after the observations above were recorded,
through "Compaction on 2.4.6" and "2.5.0", and they were not captured again.
The approval, prompt-context and route drives ("Approval from a tool.before
hook", "Prompt context as an instruction entry", and
`.capture/opencode-v2-routes`) ran with these changes. What the earlier
drives ask the harness is unchanged:

- Every drive's environment now carries `HKN_ROUTE_CONTROL`, a path in the
  drive's root. Only the routes probe plugin reads it, and only the `route-*`
  drives install that plugin.
- `HKN_TARGET_VERSION`, when set, builds the generated artifact for that
  build instead of the reference build. Unset, the artifact is as before.
- `session-model.mjs` has more reply modes (`text`, `summary`,
  `tool-each-turn`, `slow`, `approval`). Its default replies are unchanged.
- `lifecycle.mjs` gives the `approval` drive the `request-approval` playback
  effect. Every other drive's effects are unchanged.
- Every mode now runs through the drive's launch (`scripts/isolated-launch.mjs`,
  `playbackLaunch`), from a fresh run folder under the caller's root, which
  replaced this branch's own `isolation.mjs` when the two were merged. The modes
  added for plugin routes (`approval`, `prompt-context` and every `route-*`
  mode) also drop an enclosing session's `AGENT` and npm's settings, and check
  each child against the launch, with what that start adds, before it starts.
  Their committed observations were recorded before this, with the drive's
  earlier environment: `HOME`, `USERPROFILE` and the XDG folders redirected,
  everything else inherited.
- `promote-audits.mjs approval` and `prompt-context` write through
  `promote-files.mjs`: all of a promotion's files or none, under a lock, each
  by rename, never replacing another record. The files they promoted were
  written before that, by plain writes, with the same content.
