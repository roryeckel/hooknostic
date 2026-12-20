# Testing harness integrations without model spend

The default test suite proves adapter semantics from captured native fixtures.
The `harness-playback` CI job adds two integration layers using the real,
installed harness binaries and no model credentials.

## Confidence layers

1. **Generated-artifact fixture replay** feeds every captured native input for
   a harness through the exact bundled artifact that a consumer installs. This
   covers every event the adapter advertises, including lifecycle events that
   are difficult or expensive to induce in a short headless session. Each
   traced event's `lastMessage` must be its canonical's. A Copilot stop
   fixture that carries its captured transcript (the session event log its
   payload names) has that text written to a file beside the built artifact,
   and its payload is piped with the path, and nothing else, repointed at it:
   the built shim reads the file as it would Copilot's. A stop fixture
   without one names a file that does not exist on the test machine, and
   replays with no `lastMessage` once the shim has waited out its 1 s bound.
2. **Real-harness playback** installs the harness version named by the
   adapter's `harness.referenceVersion` (or `HOOKNOSTIC_PLAYBACK_VERSION` — see
   below), points its model transport at a loopback-only scripted server, loads
   the generated artifact through the harness's real discovery mechanism, and
   drives a per-scenario script of tool calls and completions. The suite proves
   rewrite and block effects through marker-file outcomes, asserts the naturally
   induced session, prompt, tool, and turn lifecycle events, proves hook
   context injections reach the model side (recorded in the scripted server's
   requests), forces a second model turn through a once-only stop prevention,
   drives Claude's `tool.error` path with a nonzero shell exit, and covers
   Claude's interactive permission prompt in a real pseudo-terminal (see the
   pty lane below). `session.end` is asserted for the command-hook harnesses;
   OpenCode's approximate session end maps to session deletion, which
   `opencode run` does not perform. Playback hooks carry the product's own
   budgets, so each command-hook harness's deadline is its handlers plus
   `runtime.processAllowanceMs` (ADR-0039) — except `session.end`, which
   declares 2s so Codex's 3s cap still fits. A run therefore exercises the
   timeouts a consumer's artifact carries rather than a lane-only value. On
   Codex each generated hook process also loads a test-only Node preload that
   records its exit code, wall time, stdout and stderr without altering any of
   them, and a failed drive prints those records beside the events Codex said
   failed (`.capture/codex-hook-failure`). A real harness starts only in a
   case that asks for it while `HOOKNOSTIC_PLAYBACK` selects its lane (see
   "Which harness a test may start" below).
3. **Opt-in live smoke tests** remain available through
   `HOOKNOSTIC_SMOKE=<harness> pnpm test`. They use a real model and are for
   deliberate recapture or behavioral validation only, never normal CI. Each
   runs in a scratch home holding only an access-only login (an API key)
   taken from the harness's credential file, never one that refreshes, and
   writes nothing to the real home (see "Live smoke tests" below).

The first layer is exhaustive over recorded hook payloads. The second proves
that the pinned harness still discovers the generated artifact, honors rewrite
and block results end to end, and delivers the common lifecycle around those
calls. Neither layer upgrades constructed or doc-derived
fixture provenance: a new claim about a harness still starts with the capture
procedure in `.agents/skills/harness-capture/SKILL.md`.

## Scenario coverage (ADR-0010)

The capability profiles and automated verification are tied together by the
scenario registry in `packages/testkit/src/scenarios.ts`: every cell an adapter
resolves — including explicit `unsupported` entries — must map to at least one
scenario, enforced by `describeScenarioCoverage` in the adapter contract suite.
Scenarios declare the driver that produces the harness session (loopback,
pty-approval, mcp-stdio, compaction, subagent, opencode-serve); adding a
capability cell without a scenario fails CI.

Coverage is attribution, not evidence. A scenario can cover a cell that its
drive never asserts, or that is declared inconclusive on the harness that rates
it. `node --experimental-strip-types scripts/audit-capability-evidence.mjs
[--markdown <path>] [--json <path>]` reports what each rating rests on
(ADR-0043):

- the `evidence` it cites;
- the drives that decide it on its own lane, as `scripts/capability-evidence-drives.mjs`
  declares them. Nothing checks that declaration against the drive.
- for an observe cell or a field, a captured fixture of the event.

A record whose text or artifact merely names a cell is a lead to read, not
evidence. The script loads the profiles from source, but Copilot's profile
imports agent-plugin's built `dist`, so run `pnpm run bundle` first in a fresh
checkout. Without it, the script exits with that instruction. It is report-only. CI publishes it to the
step summary as an advisory step, and its own test, in `pnpm test`, is what
fails when the script breaks.

Some capability families cannot be decided by the scheduled free lanes today,
and their tests record exactly why:

- **Codex subagent lifecycle** — `SubagentStart`/`SubagentStop` fire in the
  spawned *child* session, which does not inherit the parent's
  `--dangerously-bypass-hook-trust` (session-scoped override lost in the
  child's config rebuild; observed live on 0.151.0 and matches upstream
  openai/codex#33097). Decisive validation requires a separately prepared
  live session with persisted hook trust.
- **Compaction** — the free lane cannot fill the context deterministically
  (shell results are capped ~30k chars, turn count is capped at 6 against a
  200k-token context). Decisive validation requires a separately captured
  live run. Codex is the exception: its auto-compaction follows the token
  usage a response reports, so a scripted response reporting more than a low
  `model_auto_compact_token_limit` makes it compact before its next request,
  and its drive runs on every lane (`.capture/codex-model-request`).
- **Codex interactive permission** — this suite has no captured Codex
  interactive driver. The Claude pty driver is never treated as evidence for
  Codex; these cells remain explicitly inconclusive in scheduled playback
  until that driver is added.

Codex's `tool.after.output.replace` is rated `unsupported` (captured live on
0.151.0: the hook engine strictly rejects `updatedMCPToolOutput` from a
PostToolUse hook — it fails open with "PostToolUse hook returned unsupported
updatedMCPToolOutput"). The mcp-stdio drive therefore runs as an inverted
watch on the scheduled lane: the MCP tool call must dispatch end to end (the
scripted namespace-pair emission resolves the router's exact
`{namespace, name}` lookup), the model must see the fixture's *original*
output, and the replaced marker must surface nowhere. The generated artifact
gates the effect off and never sends the field, so a raw native PostToolUse
hook beside it answers the MCP call with exactly what the adapter's `apply()`
encodes for a replacement. Codex must report that hook `Failed` and the
artifact's own hook `Completed`. If upstream starts honouring the field, the
watch fails and the rating is revisited.

Codex's `tool.before.requestApproval` is rated `unsupported` too (live-probed
on 0.148.0, 0.174.0 and 0.175.0, in `codex exec` and the interactive TUI: the
engine rejects `permissionDecision: "ask"`, shows no prompt and runs the call;
`.capture/codex-hook-ask`). The generated artifact no longer emits `ask`, so
the `tool-before-approval` drive runs on Codex's loopback lane with a raw
native PreToolUse hook beside the artifact that answers with the adapter's
`ask` wire. Codex must report that hook `Failed`, the artifact's own hook
`Completed`, and the call must run. The watch is headless: it runs `codex exec`
and asks for `approval_policy = "on-request"` over the lane's `"never"`. That
takes effect only from 0.174.0: below it `codex exec` forces `never` whatever
is configured (`.capture/codex-hook-ask/exec-approval.json`). So the watch
asserts the effective policy per build, `on-request` from 0.174.0 and `never`
below it. The session header is evidence of that policy, not that Codex
prompts. On every build the watch fails if the hook engine stops rejecting
`ask` or the call no longer runs; below 0.174.0 it cannot detect behaviour
that only a policy other than `never` would show. A change that honours `ask` only in the
interactive TUI would leave it green; that surface is covered only by rerunning
the manual `.capture/codex-hook-ask` drive with `--surface tui`.

For Agent Plugins 1.1 translation, the separate [Codex marketplace
controls](../.capture/agent-plugins-boundaries/README.md#can-a-native-codex-plugin-host-sessionstart)
compare native `SessionStart` on startup, resume and delegation. They
check markers across an update of one of two same-name installations,
with and without stdio servers. The default drive in the same script
checks for sibling context from a denied prompt on resume. On qualified
builds the playback lane installs translated exports alone and
[alongside native hooks](../.capture/agent-plugins-boundaries/README.md#mixed-native-and-translated-hooks).
It checks the model requests on allowed turns and requires zero requests
on prompt denial and on a failed native guard process under `onHookError: "block"`.
The manual [native Stop controls](../.capture/agent-plugins-boundaries/README.md#can-codex-combine-stop-requests)
check cross-plugin reasons, repeated continuations, resume, delegation,
an empty response, invocation failures, model failure and Linux interruption.
The [translated Stop drives](../.capture/agent-plugins-boundaries/README.md#translated-stop)
in playback require a single combined follow-up, even when every installed
TypeScript group asks again. They also verify the resumed prompt, the
failure-only case and the absence of a root stop on delegated completion.

The [Claude Code installation controls](../.capture/agent-plugins-boundaries/README.md#which-claude-code-installations-run-hooks)
test same-name suppression and saved-data collisions separately. From
the first build in Claude's `sessionBridgeEvidence`, playback installs two
uniquely named [translated packages](../.capture/agent-plugins-boundaries/README.md#translated-claude-sessionstart).
It checks the first request on startup and fork, no new invocations on
same-id resume or delegation, failure isolation and state across an update.
The [Claude `Stop` drive](../.capture/agent-plugins-boundaries/README.md#translated-claude-stop)
uses its own version evidence and the same portable input as Codex.
It checks the combined reasons, the one-follow-up limit, the flag on a
new submission and after delegation, and no `Stop` on a model error or
Linux interruption. Each drive also runs [beside native session and prompt
hooks](../.capture/agent-plugins-boundaries/README.md#native-hooks-alongside-claude-translation)
on builds with separate coexistence evidence. The mixed drives check both
forms of context, native resume and prompt delivery, denial by either
installation and a native guard process that exits 1.

On both clients a [three-plugin drive](../.capture/agent-plugins-boundaries/README.md#native-and-translated-stop-in-one-package)
adds native `turn.stop`. It installs all three nonempty selections of
the two translated events. It checks that a native request can continue
the work a second time and that the translated reasons stay out of that
request, even when the portable commands asked again.
Use `HOOKNOSTIC_PLAYBACK_VERSION` to drive that build when the reference
predates it. A successful watch run does not qualify a new build.

The Claude, Codex, OpenCode v1, Pi and Copilot playback lanes also configure and
call the in-repository stdio MCP fixture server. The dedicated MCP drive requires
its tool to reach both `tool.before` and `tool.after` as normalized `mcp`
events. Claude loads the fixture through `--mcp-config`, Codex through
`mcp_servers`, OpenCode through its local `mcp` configuration, Pi through
a trusted project `.pi/mcp.json`, reaching it from a codemode script, and Copilot
through `--additional-mcp-config`; the
output-replacement drive remains separate because it is a capability-specific
assertion. On Pi the MCP drive also requires `tool.mcp` on `tool.after` only,
taken from the tool's source, and a Pi-only drive replaces the fixture tool's
output inside a codemode script and requires the replacement, not the
original, in the next model request. Pi's lane also checks project `sync`,
local-path and npm-coordinate package installation, native skill discovery,
hook execution, per-request context as a model-visible user message, and
projected MCP servers. The npm-coordinate test uses `pnpm pack` and a local
read-only registry. Windows playback additionally exercises the installed Pi binary.

Copilot's lane loads the package delivery through `--plugin-dir` and points
`COPILOT_PROVIDER_*` at the loopback chat-completions server, so no GitHub login
or provider key is involved. The runtime tool name pins the dialect: `bash` on
Linux and `powershell` on Windows. `permissionRequest` fires in `-p` sessions, so
its observe/deny path is driven without a pty. The interactive
`permissionDecision: "ask"` prompt and its Yes, No and Esc answers are captured
by `.capture/copilot/interactive-approval-probe.mjs` (`--loopback` for no model
spend); the scheduled suite still has no Copilot pty-approval driver, so that
scenario remains inconclusive on the automated lane. Copilot's MCP fixture call is classified as `mcp` from the
server-tool separator, while `tool.mcp` stays absent because the payload never
states the split. When the lane verifies a build of 1.0.111 or later
(`HOOKNOSTIC_PLAYBACK_VERSION`), one more drive builds the artifact for that
build and requires `prompt.before` context to arrive through native
`additionalContext`, as a system reminder; the reference build predates it.
From the first recorded direct Agent Plugins 1.1 build the Copilot lane
also runs the [portable package drive](../.capture/agent-plugins-copilot/README.md)
on all three routes. It compares re-exported bytes, checks protocol inputs
and observes command counts, context, denial, resume and update behavior.
The generated tool guard must stop a shell write despite a sibling
`allow`, and deny unprofiled searches in the root and child agent. The
drive checks post contexts in the next request of the right agent, including
after a failed read. A [separate control](../.capture/agent-plugins-boundaries/README.md#does-the-call-id-identify-a-unique-pending-call)
reuses a call id across model conversations.
It checks that successful `Stop` reasons reach a single continuation,
nonzero replies contribute nothing and the continuation flag resets
on a new submission.
It repeats each route with native session and prompt hooks beside authored
portable commands, checking the two session boundaries and denial from each
source. Three further [named builds](../.capture/agent-plugins-copilot/README.md#native-session-and-stop-hooks-alongside-portable-stop)
per route pair portable `Stop` with native `session.start`, `turn.stop` or
both. Check the ordered flags and the actual instructions in the next model
request, including when only one channel asks for a follow-up. Two more
[named builds](../.capture/agent-plugins-copilot/README.md#native-stop-without-portable-stop)
per route omit portable `Stop` entirely and check native `turn.stop` alone
and with `session.start`, including after resume and update.
Repeat those two builds [with a native prompt guard](../.capture/agent-plugins-copilot/README.md#native-prompt-and-stop-in-one-named-build).
Check that it can block a follow-up and an identical external submission,
and that only the external submission runs the portable prompt commands.
The copied install and update use a loopback git marketplace.

Every Copilot run also checks the Claude-settings exclusion (ADR-0033): in a
project whose `.claude/settings.json` holds the entry the Claude project
integration generates, a hand-written sibling must not run and the scripted
shell call must not be denied, while the sibling alone must run.

The loopback suite never switches to a paid model. Every declared driver
limitation is written to the harness-watch workflow summary as an
**inconclusive** outcome, including the affected capability cells. A decisive
check requires the relevant captured live procedure; an environment flag must
not turn a constructed loopback session into a claimed real-model validation.

## Verifying a newer harness build

harness-watch installs a build newer than `referenceVersion` and names it in
`HOOKNOSTIC_PLAYBACK_VERSION`; the version-pin test then accepts that build.
Unset, the assertion stays CI's exact reference pin. The playback artifact keeps
baking `referenceVersion` into its capability resolution deliberately — the
load-bearing question is whether the artifact consumers already have keeps
working on the new binary:

```bash
HOOKNOSTIC_PLAYBACK=claude HOOKNOSTIC_PLAYBACK_VERSION=2.1.250 \
  pnpm exec vitest run packages/cli/test/harness-playback.test.ts
```

### The pty lane

Claude's reference build fires PermissionRequest only in interactive
sessions: its headless `-p` sessions decide without prompting. From 2.1.268
`-p` fires it too in the prompting modes (`.capture/claude-hook-surface`), so a
headless drive could replace this one once `referenceVersion` reaches that
build; `tool.before.requestApproval` still needs the native prompt. The pty-approval scenario starts the
interactive TUI under `node-pty`, walks the first-run dialogs by polling for
their screen markers, sends a prompt whose scripted tool call trips the native
approval prompt, and lets the generated hook deny it — asserted from the hook
trace (the request fired) and the filesystem (denied command never executed).
The drive forces the prompting permission mode: newer builds start interactive
sessions in auto mode, where no prompt fires. It also drops the `CLAUDECODE`
and `CLAUDE_*` variables it would inherit (all but `CLAUDE_CODE_GIT_BASH_PATH`),
so a run from inside a Claude session starts a fresh top-level session as CI
does (`.capture/claude-permission-mode`).
Scenario-to-lane mapping lives in the registry's `driverByHarness` overrides,
and `docs/harness-watch.md` documents which lane runs on which schedule.

### node-pty on macOS

The pty lane runs on Windows and Linux only. On macOS, the repository's
install does not produce a node-pty that can open a terminal. node-pty 1.1.0
publishes `prebuilds/darwin-{arm64,x64}/spawn-helper` with mode 0644 (the
1.2.0 betas pack it 0755). Its install script runs in CI (`allowBuilds`), but
it only checks that the prebuild folder exists before it skips
`node-gyp rebuild`, so nothing sets the execute bit. On macOS node-pty
`posix_spawn`s that helper for every terminal, and the kernel refuses it.
node-pty then reports only `posix_spawnp failed.`, without the errno.

The PTY host in `scripts/pty-host.mjs` (started by `startPtyHost` in
`scripts/pty-process.mjs`) checks the helper before it spawns, with
`scripts/pty-helper.mjs`. A non-executable helper refuses the session, with
the path, the mode and the fix. Any other failure to spawn is reported with
the command, the working folder and the helper, and whether each exists, and
no environment value. A terminal that cannot start ends the host, and its
report reaches the runner's `onError` (stderr by default).

It is the one host every capture runner that drives a terminal from a
separate process uses: the `.capture/claude-hook-outputs` runners, the pi
sessions runner (`.capture/pi/probe-sessions.mjs`, which keeps the host in
the case folder and pi in its project with `programCwd`), the OpenCode v2 TUI
probe (`.capture/opencode-v2-routes/tui-probe.mjs`), and the Copilot terminal
runners (`.capture/copilot`'s surface, session-start, approval, compact and
skill probes, and `.capture/interrupt/copilot-pty.mjs`).
Other runners still open their terminal with node-pty in their own process.
`scripts/launch-inventory.test.mjs` lists each of them with its reason. It
fails when any other tracked source file opens one (`pty.spawn(`, whatever
the file is named), so a new host or a new in-process terminal must be added
there and justified.

The tests that open a real terminal through it (`scripts/pty-process.test.mjs`,
`scripts/pi-probe-sessions-runner.test.mjs`, and the coverage test in
`scripts/claude-hook-outputs-environment.test.mjs`) skip with that same
reason, printed once to the log. They skip only when the check fails, which
can happen only on macOS, so they still run on Windows and Linux. CI's macOS
job therefore does not exercise node-pty. On a Mac, `chmod +x` the helper the
message names to run those tests, or a capture that needs a terminal.

### The shared PTY host

`startPtyHost` (`scripts/pty-process.mjs`) starts `scripts/pty-host.mjs` with
the caller's explicit environment and working folder. The host owns the
terminal, and node-pty's own children inherit both from it.

**When the caller dies first on Windows.** CI job 149233997275 (run
48569691458) failed `pty-process.test.mjs` on Windows: 15 s after a caller
exited without killing or disconnecting, the terminal's program was still
running. The cause is how Node starts children on Windows. libuv
(`src/win/process.c`) assigns every child it does not start detached to a
caller-held libuv job: a job object, with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`
and `JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK`, whose only handle the parent
process holds. When the caller exits, that handle closes and Windows ends the
host outright. The host's own children break away from the job silently, so
the terminal's program and the ConPTY's conhost are not in it and survive the
host. A detached child skips the assignment, though it may remain in an
enclosing job, depending on its breakaway policy.

What was established, locally and without a harness, with Node as the
terminal's program:

- The host ran none of its teardown. It was gone 7 ms after the caller
  exited, and a preload in it recorded neither `disconnect` nor `exit`.
- After the program's first output, conhost ended it when the host died:
  conhost sends `CTRL_CLOSE_EVENT` and ends a program that is still running
  5 s later.
- When the host died at the instant it reported `ready`, the program
  survived: 20 of 20 runs with the host terminated directly, and 7 of 10
  with a real caller exiting at `ready`. The survivors were the program
  itself (its own image, the dead host as parent), not reused pids.

Inferred, not established: that the program escapes because it had not yet
attached to the console when conhost ran down. CI's own path was not
recorded either: the orphan test's host wrote to a stderr pipe the test
discarded.

The `AttachConsole failed` lines node-pty's console-list agent prints are
not this failure. On a kill, node-pty forks the agent and then closes the
pseudo-console at once, which ends the program. The agent then attaches to a
pid that has gone, throws and exits, and five seconds later node-pty kills
the shell pid it already had (its own retry by pid). An explicit kill ended
the program within about 20 ms every time, agent error or not.

So an `AttachConsole failed` can follow any kill of a running terminal, and
the host cannot avoid it while it kills through node-pty: node-pty 1.1.0
forks the agent and closes the pseudo-console in one call
(`lib/windowsPtyAgent.js`, `kill`). The agent failed in 3 of 3 probes that
killed a running program. Forking before closing does not mean the agent
always loses the race, so a kill can also go without the line. Suppressing
the agent's stderr would hide it, but also any other agent failure, so the
host does not.

The host does avoid the case it caused itself, under ConPTY: a kill after
the program had exited but before node-pty reported it. node-pty reports a
program's exit only once the console has been quiet for 1 s
(`FLUSH_DATA_INTERVAL`). A kill in that time printed the line as well (3 of
3), and five seconds later killed by number a pid that had already gone. So,
on Windows with ConPTY (node-pty's default from build 18309,
`killListsConsoleByProgramPid` in `scripts/pty-helper.mjs`), the host first
probes the program's pid. Only a probe that fails with `ESRCH` counts as the
program being gone, and the host then remembers it: the caller's kill is a
`kill` message followed by a disconnect, and a second probe could find the
number already reused. A child the program left in the console is ended when
the host exits, 250 ms after the caller disconnects, and the pseudo-console
closes. The kill closed it about 250 ms sooner, and its agent could not list
that child either: it attaches through the program's pid, which had gone.
Under winpty, node-pty lists the console through winpty's own agent pid, so
the host kills there as before, as it does on Linux and macOS.

A probe that finds the pid running does not prove it is still the program's
process: the host compares no start time and holds no handle, and node-pty
can defer its own kill. In that case the host kills as it always has.

node-pty does not keep a handle to the program open for the host. Once the
program exits, its exit thread waits on the process handle, reads the exit
code and closes the handle, and only then calls JavaScript (node-pty 1.1.0,
`src/win/conpty.cc`, `SetupExitCallback`). So neither `onExit` nor a check
that the process is alive keeps its pid from being reused. The host adds no
kill by pid of its own; node-pty keeps its retry by pid after five seconds.

**What the host does now.**

- On Windows only, `startPtyHost` starts the host `detached`, so it is not in
  the caller's job. A caller that dies is then a `disconnect` in the host.
  POSIX is unchanged: there the host already outlives its caller and handles
  the loss of IPC, and closing the pty master can send `SIGHUP` to the
  terminal's foreground group.
- The host arms its `disconnect` handling before it starts the terminal,
  then checks `process.connected`. Node reads the IPC channel before the
  host's module evaluates and does not replay a `disconnect` that fired
  meanwhile, so a caller that died while the host was loading is seen only by
  that check: the host exits without starting anything. Anything that can
  start a terminal or wait on the caller stays behind it, the
  private-environment handshake included: a host that asks for its private
  values does so only after that check, and a caller that goes before
  answering is a `disconnect` like any other, so the host starts nothing and
  ends itself. On
  `disconnect` it calls node-pty's kill once, then exits 6 s after that
  kill, or 250 ms after the
  `disconnect` if there was nothing to kill. 6 s is node-pty's 5 s
  console-list timeout plus a margin, so node-pty's own kill of the listed
  processes still runs from a live host. A terminal that has exited is left
  alone: one node-pty has reported, and under ConPTY one whose pid a probe
  has found gone (`ESRCH`) before the report. That probe shows the
  program's death; a probe that finds the pid running does not show the
  program is still alive (see above).
- That exit is a timer started in the host's `disconnect` handling, and it
  does not wait for node-pty to report the program's exit. It is not an
  operating-system deadline: a wedged host is no longer ended with its
  caller.
- A message sent to a caller that has gone is dropped, not thrown.
- `pty-process.test.mjs` pins this from outside the host. A test-only
  `--import` preload, carried in the environment the test's caller hands
  `startPtyHost` (`NODE_OPTIONS`), records every Node process the host starts.
  - A caller that exits the instant the host reports `ready`: the program is
    gone within 10 s, and the host within 15 s. With the detachment
    reverted, this failed 10 of 10, with the program outliving the host
    every time.
  - The same caller, with the host kept from ending: the preload keeps a timer
    pending and makes `process.exit` return. The host's exit closes the
    pseudo-terminal, which stops the program too, so with the kill in the
    `disconnect` handling removed, every other test still passed. Here the
    program must be gone within 30 s while the host still runs. With that
    kill removed, it failed and was the only test in the file that did.
  - On Windows with ConPTY, a program that has exited after a child it left
    in the console has said it is writing, and a caller that kills it while
    the child's output keeps node-pty from reporting the exit. The preload
    records, in the host, when the kill arrives and when the exit is
    reported. A run in which the report came first never reached the host's
    check; it is retried, at most three times, and never counted as a pass.
    The preload also answers "running" to any probe of a pid after one has
    found it gone, as a reused number would. node-pty's console-list agent
    must not be forked, the host must probe once and find the pid gone, and
    the child and the host must still end. With the probe removed, the agent
    was forked and printed `AttachConsole failed`. With the observation not
    remembered, the second chance to kill (the disconnect) probed again and
    the agent was forked. The preload now records such a fork and hands
    node-pty a stand-in agent that lists nothing, so a failing run kills no
    pid by number. A kill message that never reaches the host fails the
    test; only a run whose exit report came first is retried.
  - Unit tests pin the probe's scope (Windows ConPTY only) and that only
    `ESRCH` counts as gone.
  - A caller that exits as soon as the host process exists: the host is gone
    within 15 s, and so is any program it started. It passed with the
    detachment reverted, because the job then ends the host before it starts
    anything, so it covers the path rather than pinning the defect.
  - A caller that dies while the host is loading: the preload holds the
    host's module until the `disconnect` has fired. No program is started,
    and the host ends. Without the `process.connected` check it failed 5 of
    5: the host started a terminal and never ended.
  - A caller that dies during the private-environment handshake, after the
    host has asked and before the caller answers, and the same caller dying
    while a private-environment host is loading. No program is started, and
    the host is gone within 15 s. Here the preload also keeps a timer
    pending in the host: with no terminal and a closed channel, the host
    would otherwise exit once its event loop is empty, and the test could not
    tell that from the host ending itself. With the `disconnect` handling
    skipped while no terminal exists, the first failed 3 of 3; with the
    `process.connected` check moved past the handshake, the second failed 3
    of 3.
  - A caller that stays connected and never answers the request: the host
    refuses after its 10 s wait (`PRIVATE_ENV_WAIT_MS`), reports that through
    the caller's error path, starts nothing, and exits with code 1 within
    15 s of asking. With the wait unbounded it failed 3 of 3: the host was
    still waiting when the test's caller timed out at 30 s.

**What a detached host changes on a desktop.** A detached host has no
console, so node-pty's console-list agent, which node-pty forks without
`windowsHide`, is given a console of its own on every kill. `startPtyHost`
already starts the host with `windowsHide`, which does not prevent this:
detachment gives the host no console, hidden or otherwise, for the agent to
inherit.

Observed before the host hid its forks:

- Where Windows Terminal is the default terminal, each teardown started a
  Windows Terminal process. With the agent held alive for 2.5 s, its window
  became visible every time (4 of 4).
- At the agent's own speed, about 25 ms window sampling saw no visible window
  in 6 teardowns, which can miss a brief one, and the windows closed when the
  agent exited.
- With the host not detached, the agent had no console and no new window
  appeared.
- A full suite run opened 8 new visible terminal windows, counted as they
  appeared.
- CI runners have no interactive desktop.

Now, on Windows only, the host makes `windowsHide` the default for its own
forks before node-pty loads (`hideForkedConsoles`, `scripts/pty-helper.mjs`);
the arguments otherwise reach Node's `fork` unchanged. The agent's console is
then hidden, and a full suite run opened no new visible window. Nothing about
the host's job, its `disconnect` handling or its exit changes.
`pty-process.test.mjs` checks that the agent's fork reaches Node with
`windowsHide: true`. That check, and the fix, depend on node-pty starting the
agent with `fork`: after a node-pty update that changes how it starts the
agent, count the windows a run opens again.
**Where the host's errors go.** The host's own reports (a refused or failed
spawn, a failed kill) travel over IPC to `onError`, detached or not. What
goes to the stderr it inherits, such as the agent's `AttachConsole failed`
text, still reaches a pipe or a file. A console it cannot reach: with the
caller's stderr on a console, the detached host's writes failed with
`EBADF`, while `onError` still received its spawn failure.

The pi sessions runner had a PTY host of its own, `.capture/pi/pty-host.mjs`,
started with a non-detached `fork`, so on Windows it had the same exposure:
it was ended with its caller, and a terminal program it had just started
could outlive it. The runner now uses this host (`startPty` in
`.capture/pi/probe-sessions-runner.mjs`), and its own host is gone. It keeps:

- its separate host and program folders (`programCwd`), each checked to lie
  inside the case's own folder, links followed, before anything starts;
- pi's 120 by 40 terminal;
- its readiness and error reporting: `ready` rejects with the host's report.

After a kill, only the host's report of pi's exit confirms it (`stopPty`).
The host process ending is not that report. Without the report the session
fails and nothing is recorded. pi's saved pid is never signalled: a pid that
answers can belong to another process by then. The host must exit too. It
gets its cleanup interval, and is then ended through the ChildProcess handle
the runner holds. If it is still running after that, the session fails with
an incomplete teardown.

## Version pinning

CI does not copy harness patch versions into workflow YAML.
`scripts/harness-playback-version.mjs` reads each adapter's
`harness.referenceVersion`, and the matrix installs that exact npm package
version:

| Harness | npm package |
| --- | --- |
| Claude Code | `@anthropic-ai/claude-code` |
| Codex CLI | `@openai/codex` |
| GitHub Copilot CLI (`copilot`) | `@github/copilot` |
| OpenCode v1 (`opencode-v1`) | `opencode-ai` |
| OpenCode v2 (`opencode-v2`) | `@opencode/cli` |
| Pi (`pi`) | `@earendil-works/pi-coding-agent` |

The playback test also calls the adapter's normal detector and fails unless the
installed binary reports the expected version — `referenceVersion`, or the build
named in `HOOKNOSTIC_PLAYBACK_VERSION` when harness-watch verifies a newer one.
For OpenCode it runs the detector with the test's environment set as a drive's:
homes of its own and no inherited `OPENCODE*` variable. `opencode --version`
alone makes OpenCode's folders in whatever homes it is given, so the detector
run as `hooknostic doctor` runs it would make them in the real home of whoever
ran the lane. The v1 lane points its host's XDG homes at a folder of its own and
fails if any OpenCode it started made a folder there.

The model-side request inspection and scripted response envelopes are test
infrastructure, not harness fixtures. Their constructed provenance, the exact
claims a passing run establishes, and the procedure for promoting a successful
run to validation evidence are recorded in
`.capture/harness-playback/README.md`.

## Local execution

### Before you run a lane: what a launch cannot redirect

Some harnesses read the account's profile folder, or folders above the
project, whatever the environment says. A run is not refused or skipped for
this. Instead, just before the session starts, the drive prints a line naming
each folder it found that the session could read (`[playback] limit:`,
`[drift] limit:` or `[launch] limit:`; `profileReadLimit` and
`reportProfileLimit` in `scripts/isolated-launch.mjs`). A line appears only
when such a folder exists. The check walks the project's real location, with
links, junctions and short names followed. The project's own folders are the
drive's and count for none. Where it shows: a playback suite's own sessions
write `[playback] limit:` to the test worker's stderr, which reaches the step
log; `.capture/opencode-v2/drive.mjs`, started by the v2 suite, writes it into
output the suite captures and shows only in a failing test's message; the
drift driver's lines are in its report log.

- **Codex on Windows** reads `.agents\skills` from the account's profile
  folder as the OS names it, whatever `HOME` or `USERPROFILE` says. A Codex
  drive on Windows prints the limit when that folder exists.
- **OpenCode 1.x** reads every `.opencode` folder from the project up to its
  worktree's root, and installs `@opencode-ai/plugin` into each. The worktree
  is the project's own repository, or the repository it sits inside. With no
  repository the walk goes up to the filesystem root
  (`ConfigPaths.directories`, read from the 1.18.18 binary; observed on
  Windows whatever `HOME`, `USERPROFILE` or `OPENCODE_TEST_HOME` said). The
  drives make their project a repository first, so the walk usually stops
  there.
- **OpenCode 2.x** walks from the session's folder to the filesystem root with
  no stop (`ConfigDiscovery.discover`). It reads `.claude`, `.agents`,
  `.opencode` and `opencode.json(c)` in each ancestor as project
  configuration, repository or not. Only the global folders it resolves from
  its own config home and home are excluded from that walk. This was read
  from the 2.0.17 binary, not captured: no run has shown it.
  - **Windows:** the system temporary folder is under the profile
    (`%LOCALAPPDATA%\Temp`). A local Windows v2 run therefore reaches the
    account's `~/.claude`, `~/.agents` and `~/.opencode` and prints the
    limit, unless `HKN_PLAYBACK_ARTIFACT_DIR` names a folder outside the
    profile.
  - **The one setting found:** 2.0.17 reads `OPENCODE_DISABLE_PROJECT_CONFIG`
    (or `OPENCODE_CONFIG_PROJECT_DISABLE`) into its config's `project`
    switch, and `discover` skips the whole walk when its `project` option is
    false. Whether that switch reaches `discover` is not established without
    running it. It would also drop the project's own configuration, which
    every drive depends on, so the drives do not set it.
Install the exact reference build of one harness, bundle the compiler and its dependencies, and
run:

```bash
pnpm run bundle
HOOKNOSTIC_PLAYBACK=codex pnpm exec vitest run packages/cli/test/harness-playback.test.ts
```

### The local Windows Codex lane can hang

On one developer's Windows machine, the Codex lane (codex-cli 0.148.0) hung
after `SessionEnd` in about 1 run in 3: Codex's output never closed and the
drive hit its 90 s timeout. No hang appeared in 12 runs of the Codex lane on
CI's Windows runners: 6 offline (run 49176105151, as the CI lane runs; five of
those jobs failed only on a since-replaced timeout-report test) and 6 with the
network allowed (run 49188872813, all passed). The cause is not established.

A drive that times out says which kind of hang it was: either no exit of the
started process was observed, with its process tree still running, or its exit
was observed but its stdio had not closed, with the machine-wide candidates
that could hold it. Processes are named by fixed labels such as `codex.exe` or
`node (hook)`, never by command line. The process listing is best-effort: the
exit observation is always there, even when the listing returns no tree or
candidates. If you hit it, paste only the timeout summary above the first
`stdout:` line into an issue. What follows it is the drive's raw output and,
for Codex, hook diagnostics, which can hold local paths.

### Which harness a test may start

Every harness launch in the drift driver's drives, in OpenCode v2's drive and
in shell-dialects' version check goes through `scripts/harness-launch.mjs`. It
resolves the exact file the launch would start (on Windows the working folder
first, then `PATH` with `PATHEXT`; an override such as `HKN_OPENCODE_BINARY`
as given), and that file is what starts. Under vitest (`VITEST` or
`VITEST_WORKER_ID`, which every worker and every process it starts carries) the
file must be a stand-in from `scripts/harness-stand-ins.mjs`. The one exception
is a case that grants one real harness by name (`withRealHarness`, which sets
`HKN_REAL_HARNESS` in its own child's environment) while `HOOKNOSTIC_PLAYBACK`
selects that harness's lane. `vitest.config.ts` removes an inherited
`HKN_REAL_HARNESS`, so a grant never comes from the shell, and a grant for one
harness covers no other. Anything else, or a name that resolves to nothing, is
refused.

Every candidate is made absolute first, a relative `PATH` folder from the
child's working folder, and the launch starts that absolute path, so what is
checked is what runs. A stand-in is registered, never recognised: each run
(`vitest.config.ts`, `scripts/stand-in-run.mjs`) creates a fresh folder,
replacing any inherited `HKN_STAND_IN_RUN`, with a registry and the main
process's pid. The helper writes each launcher inside it and registers its real
path. The check accepts only a resolved file whose real location
(`realpathSync.native`) is registered there, inside that folder, while that
process lives, and only while the file there is still the one registered: its
device and inode, size and SHA-256 are recorded at registration and compared at
every launch, so another executable later put at that path is refused, and
never handed the stand-in's argument prefix. The identity is read again immediately before each spawn (`launchHarness`), which refuses a file changed since the check rather than starting it. The launch starts
that real path. A link, or a folder
reached through a junction, that leads to an installed harness is not
registered. A child without a live run, and a leftover run from a crashed
process, have no stand-ins. A run removes its own folder when it ends normally,
and this code never removes any other. A killed run's folder
(`hooknostic-stand-in-run-*`) stays in the test temp folder, the real
`os.tmpdir()` of the vitest run (`TMPDIR`, `TMP` or `TEMP`), refused by the
identity check; removing such folders is the developer's to do. The identity check asks again at every check whether the run's process still lives. On Windows a thread of the run's process listens on a named pipe with a random name and answers each connection with the run's pid and a random nonce; the run records all three only after its own server has bound the name (a name another process already holds fails the bind, and the run is then refused with the reason). A check connects through a thread of the checking process (no process is started) and accepts only that pid and nonce, answered within 10 seconds: no such pipe, another answer, or no answer in time is no live run, so neither a recycled pid nor another process later listening on the recorded name passes. What remains: the nonce is in the run folder, readable by the same account, so a process that read it and answered with it on that name would pass; this guards against stale and accidental matches, not against a process deliberately impersonating the run, and is no security boundary. Both threads start with an empty environment and none of the parent's `execArgv`, so no `NODE_OPTIONS` preload runs in them, and the identity reaches the owner thread by message, not in the thread's options, which `NODE_DEBUG=worker` prints. Elsewhere it asks the OS for the run process's start time (`/proc/<pid>/stat` on Linux, `/bin/ps -o lstart=` elsewhere) and compares it with the one recorded. A host where neither can be read says so once, on stderr, when the run starts, and every stand-in launch is then refused with the reason; a drive check that finds no live run says why, rather than naming a harness. A Windows `.cmd` shim is itself the file started,
so a shim must be registered, and what a registered shim starts in turn is
outside the check. A `.ps1` override is refused, since `cmd` does not run one.
On POSIX a candidate without an execute bit is passed over, as the shell does.

The cases that grant one are `scripts/pi-drift-driver.test.mjs`'s three pi
playback cases and the OpenCode v2 lane's drive cases in
`packages/cli/test/opencode-v2-playback.test.ts`. They run wherever their lane
is selected, locally as in CI, with or without the offline wrapper. The harness
lanes in `packages/cli/test/harness-playback.test.ts` start their harness
themselves when `HOOKNOSTIC_PLAYBACK` selects their lane: through the checked
environment builders, but not through this launch check.

Each package's bundle builds into a staging directory beside its `dist/`,
holding the package's `.dist.lock` (`scripts/dist-output.mjs`). A second
bundle in the same checkout waits for the first. Before anything reaches
`dist/`, the bundle refuses a build if any of these is true:

- an entry point is missing;
- a file is empty or holds NUL bytes;
- a script holds nothing but comments, or does not parse;
- in the CLI, an output lacks an export that esbuild reported for it.

The bundle then publishes in five steps:

1. Mark the package with `.dist.publishing`.
2. Move each file into `dist/` with one rename, the entry points last.
3. Remove the files the new build no longer has.
4. Record every file's SHA-256 in `.dist.manifest.json`, and check `dist/`
   against it.
5. Remove the mark.

A suite reading `dist/` meanwhile sees each file whole.

- **A bundle that fails before publishing** leaves `dist/` as it was.
- **A bundle that fails or is killed while moving files** leaves `dist/`
  mixing two builds, with the mark still in place. The next bundle replaces
  the whole build.

Before any test runs, the suite takes each package's lock in turn, waiting
for a bundle still running. It refuses a `dist/` in any of these cases:

- the mark is still there;
- `dist/` differs from its manifest;
- with no manifest, a file is empty, holds NUL bytes, or is a script with
  nothing but comments.

The check has limits:

- **It runs once, before the tests.** A bundle that runs in the same
  checkout during a suite still moves files under the tests. When the
  sources differ, a test that loads `dist/` during the move can get files
  from both builds.
- **Running a package's emit config directly bypasses it.** That means
  `tsc -p tsconfig.build.json` in `packages/sdk` or `packages/agent-plugin`,
  or `tsc -p tsconfig.types.json` in `packages/cli`. Each writes `dist/`
  with no staging, lock or manifest, and the next suite refuses whatever
  then differs from the manifest.

Separate checkouts are independent.

The lock is `.dist.lock`, next to the package's `dist/`. It records the
owner's process ID and a scope, which says where that ID names one process.
A hostname can't do this: two machines sharing a checkout can have the same
name, and WSL reports the Windows computer name as its own. The scope
therefore holds:

- the hostname and OS, for people reading the lock;
- a random machine token, kept in `hooknostic-dist-lock-machine` in the
  system temporary directory and created once, whole. Each machine has its
  own temporary directory, and so do WSL and Windows;
- on Linux, the boot ID and PID namespace, which tell boots and containers
  apart.

A process that can't read or create the token (or, on Linux, read `/proc`)
has no scope and reclaims no lock automatically. Its errors say so. Deleting
the token file is harmless when no bundle is running, but a lock written
under the old token then counts as another machine's.

A bundle releases its lock when it ends, including on Ctrl+C and SIGTERM.
If, at that point, its lock is gone or belongs to another process, the
bundle fails, since another build may have written the same `dist/`.

Another process may briefly hold a lock or break file open; on Windows
this is a sharing violation. Reads and removals of these files retry such
an error for up to a second. Which errors count:

- **Windows:** `EBUSY`, `EPERM` and `EACCES` may each be a sharing
  violation, so all three are retried.
- **Linux and macOS:** only `EBUSY` is retried. There `EPERM` and `EACCES`
  mean permission is denied, so they fail at once.

When a filesystem error ends a wait or an acquisition, the error names its
code and file. It also carries them as `code` and `path`, with the original
error as `cause`; that holds for any read, link or removal on the way. It
also covers a failure met before a reclaim, unless the last look at the
lock as the wait ends meets a newer one; that look's own failure is
reported, never thrown in place of the timeout. When giving the lock back
after a failed sweep also fails, that failure is printed with its code and
file, and the sweep's error stands. A file that stays busy is never taken
for a missing one:

- while waiting for a lock, it counts as held;
- on release, sweep or cleanup, it fails the bundle, which reports the
  error.

To take over a lock whose owner has exited, a bundle briefly holds a second
file, `.dist.lock.break`. That way, two bundles that find the same dead lock
cannot each remove the other's new one.

**Reclaimed automatically:**

- **A dead lock.** A `.dist.lock` whose owner is known to have exited: its
  scope matches this process's exactly, and no process now has its ID. A
  bundle killed outright leaves one, and the next bundle takes it over.
- **A dead break.** A `.dist.lock.break` whose owner has exited, while no
  dead lock remains. The bundle that next takes the lock removes it before
  doing any work. If that removal fails, the bundle releases the lock it
  just took, then fails with the removal's error.
- **Leftovers.** Staging directories, and temporary files whose writer has
  exited.

**Waited for, then fails closed:**

- a lock or break owned by a process that is still running;
- a lock or break whose scope differs from this process's, or that has no
  scope: another machine, even one with the same hostname; WSL and Windows;
  another container or boot; or a process that couldn't establish its scope;
- a lock or break that cannot be read, including a lock written by an
  earlier version of this protocol.

The age of a lock never counts, so a suspended or slow bundle keeps its
lock. The next bundle or suite waits up to five minutes; set
`HOOKNOSTIC_DIST_LOCK_WAIT_SECONDS` to wait longer, for example on slow CI.
The value must be more than 0 and at most 86400 seconds (a day); anything
else is refused before any wait. After the wait, the bundle fails, naming
the file. A dead owner whose process ID has already
been reused ends here too: a clear error, never two writers.

The limit is one deadline on a monotonic clock. Every attempt after the
first counts against it, with backoff:

- waiting on a lock;
- waiting on a break;
- a reclaim that keeps finding a file busy.

The first attempt at the lock always runs. After that, the deadline is
checked:

- before every attempt at the lock, including straight after a reclaim
  (the next attempt skips the backoff, but not the check);
- before every attempt at the break, the first included;
- immediately before linking the lock or the break into place, once its
  temporary file is written (writing can take long);
- immediately before removing the dead lock;
- inside a retry of a busy file, which never tries again once it reaches
  its bound.

Past the deadline, a bundle creates no lock or break and removes no lock.
So dead locks that keep reappearing cannot hold a bundle past the
deadline. Removing the bundle's own break has its own bound, so a bundle
past its deadline still lets the break go.

**Fails closed at once:** a stuck break, which means all three of these
hold:

- the break's owner has exited;
- the break is still that owner's;
- the dead lock the bundle came for is still there.

That owner died before removing the lock, and no contender can safely clear
the break on its own. The bundle checks these in an order that rules out a
break whose owner removed the lock just before exiting.

Anything less isn't stuck: the dead lock is gone, or the break has changed
hands or disappeared. Then the bundle tries to take the lock afresh, and
clears a dead break once it holds the lock.

**What to delete:** only the file an error names, and only when no bundle
or suite is running in that checkout. After a dead lock and dead break,
deleting the break is enough; the next bundle then reclaims the dead lock.

**OpenCode v2's case roots are single-use.** `.capture/opencode-v2/drive.mjs`
makes a fresh case root for every run, `hooknostic-v2-XXXXXX` under the
caller's root (`HKN_CAPTURE_ROOT`, else `HKN_PLAYBACK_ARTIFACT_DIR`, else the
temporary folder), and never deletes or resets anything in it. It still
refuses, before writing or starting anything, a case root that already holds
any name a run would create, and it creates each folder exclusively, holds
each file it writes open for the run, and fails a run whose files or folders
were replaced while it ran ("Refusing to accept this run's records"). Old case
roots are the developer's to remove. The names are in
`.capture/opencode-v2/README.md`, "A case root is single-use".

Use `claude`, `codex`, `copilot`, `opencode-v1`, `opencode-v2`, or `pi`. The historical
`opencode` lane selector remains a v1 alias. V2 uses
`packages/cli/test/opencode-v2-playback.test.ts`; see
[OpenCode families](opencode-families.md) for its independently verified
capabilities and limits. Model requests are served on `127.0.0.1` and never
forwarded; a harness gets only a dummy credential where it requires a
non-empty value.

### How a launch is isolated

Every harness process a lane, the drift driver
(`scripts/drive-capture-session.mjs`) or a capture runner the suites start
launches, with the `--version` probes and `git init` runs around it, runs in a
launch built by `scripts/isolated-launch.mjs` (`playbackLaunch` in
`packages/cli/test/harness-playback.ts` for the lanes and the driver). The
exceptions are pinned by `scripts/launch-inventory.test.mjs` and listed below,
under "What the launch inventory excepts"; `skill-directory`'s paid claude
mode is one. A launch gives its child:

- **Its own folders.** A home (`HOME`, `USERPROFILE`, and on Windows
  `HOMEDRIVE`, `HOMEPATH`, `APPDATA` and `LOCALAPPDATA` inside it), `TEMP` and
  `TMP`, git's global config (`GIT_CONFIG_GLOBAL`, with `GIT_CONFIG_NOSYSTEM`),
  the four XDG folders, and the harness's own state folders (`CLAUDE_CONFIG_DIR`,
  `CODEX_HOME` and `CODEX_SQLITE_HOME`, `COPILOT_HOME`, `PI_CODING_AGENT_DIR`)
  in `<project>.homes/<harness>/`, beside the project. Each is checked to
  resolve there, links, junctions and short names followed, before anything
  is created, and a `<project>.homes` that is itself a link is refused.
  OpenCode keeps its config home in the project; a prepared state folder (a
  capture's own `CODEX_HOME`) is allowed where the caller made it.
- **Nothing inherited that steers it.** Credentials by name, shape and
  selector (`scripts/environment-names.mjs`); every harness's and host's
  settings (`CLAUDE*`, `CODEX_*`, `OPENCODE*`, `OPENCHAMBER*`, `PI_*`,
  `COPILOT_*` and the rest), apart from names a launch keeps on purpose such
  as `CLAUDE_CODE_GIT_BASH_PATH`; an enclosing agent session's markers,
  `AI_AGENT` and `TRACEPARENT`; `GIT_*`, `NODE_*`, `XDG_*` and proxies; and
  the record locations `HKN_CAPTURE_DIR`, `HKN_CAPTURE_ROOT` and
  `HKN_PLAYBACK_ARTIFACT_DIR`, so a run started inside another records in its
  own folder. All of these go in every spelling a Windows child reads.
  `NODE_V8_COVERAGE` is set empty, not removed: Node copies its parent's value
  into a child that lacks the key.
- **A working folder of its own.** The project or a folder in the case, never
  the checkout or the folder the test runs from.

The child is refused before it starts if its working folder or any of these
names is not the launch's.

**Which file starts, under a test runner.** Every harness launch in the drift
driver, the OpenCode v2 drive (version check, native run, `serve --stdio` and
the TUI) and shell-dialects' version check also passes
`scripts/harness-launch.mjs`, which resolves the exact file the launch would
start and checks it. Under a test runner that file must be a stand-in the live
run registered (`scripts/stand-in-run.mjs`), bound to its identity, or the
real harness in a case that granted it by name while `HOOKNOSTIC_PLAYBACK`
selects its lane; anything else is refused. Each start uses the command and
arguments `launchHarness` returns immediately before the spawn
(`scripts/harness-launch-sites.test.mjs` pins this).

**The Copilot capture runners** (`.capture/copilot/`) build each Copilot
process's environment through `.capture/copilot/isolation.mjs`
(`copilotAccountEnv` in `packages/cli/test/harness-playback.ts`), `--version`
calls included: a scratch account home beside the case's `COPILOT_HOME`,
Copilot's Windows caches in it, and every home and state location checked to
be a scratch one where it is on disk before Copilot starts (`assertScratchEnv`).
A Copilot child and every helper it starts also inherit none of the `GIT_*`
and `NODE_*` families, proxy variables, cloud-credential selectors and
locators, `GH_*`, or an enclosing agent session's `AI_AGENT` and
`TRACEPARENT`, in any spelling on any platform. Whatever base a runner
starts from, the launch's credential filter (`CREDENTIALS` in
`scripts/isolated-launch.mjs`, which removes `npm_config__auth` among others)
runs on it before any `--pass` name is set back, so a runner's own settings,
such as a loopback provider key, go in as `extra`, after the filter.

**A stored GitHub login.** No home folder keeps Copilot from a login stored
outside it. On Windows, loopback runs on 2026-12-11 used the account's stored
GitHub login, probably from Windows Credential Manager (not confirmed), with
no token variable set. Copilot was signed in to the account through a stored
login, and fetched its managed-settings policy (empty). Every model request
went to the local playback model; no Copilot model credit was spent. By
GitHub's docs the macOS Keychain and Linux Secret Service would serve the
same way (doc-derived, not observed).

- **The playback lane, the drift drive and the shell-dialect drive** start
  every Copilot process with `COPILOT_OFFLINE=true`, Copilot's offline mode,
  which attempts no GitHub authentication (GitHub's Copilot CLI docs,
  "Offline mode"). `playbackLaunch` sets it for every Copilot launch: drives,
  the version probe and adapter detection. `assertPlaybackLaunch` refuses a
  Copilot start without it. A launch drops every inherited `COPILOT_*`, so
  setting the variable outside has no effect. With it, Copilot 1.0.126 lane
  runs on Windows under an account with a stored login logged
  `Running in offline mode` and no `Signed in to` line, and its Copilot cases
  passed.
- **The Copilot capture runners** (`.capture/copilot/`, and the Copilot
  clients in `.capture/mcp-header-auth`, `.capture/interrupt` and
  `.capture/reply-surrogates`) do not set it, except `surface-probe.mjs`'s
  `patch-rewrite` mode, `stop-transcript-probe.mjs` and
  `stop-transcript-provider-probe.mjs`. The last passes a BYOK endpoint's
  `COPILOT_PROVIDER_*` variables on by name and sets offline mode after them,
  so its model is real and no GitHub authentication is attempted. Some of the
  rest take a real login through `--pass`. Run the rest locally only under a Windows
  user with no stored login, and check that each process log
  (`<COPILOT_HOME>/logs/process-*.log`) has no `Signed in to` line.

CI runners hold no stored login (`.capture/copilot/README.md`, "Account
isolation").

The lane removes its scratch folders when it ends, Copilot's logs with them.
`HOOKNOSTIC_PLAYBACK_KEEP_SCRATCH=<folder>` keeps them. Off when unset; on, it
applies to the `copilot` lane only and refuses, before any drive, a folder that
already exists. When the lane ends, it copies every scratch folder there
(leaving out Copilot's unpacked runtime, `copilot/pkg`) with a `kept.json`. The
run then fails if no Copilot process log was kept, if a Copilot home kept a
session without one, or if a log shows `Signed in to` or an account or policy
fetch (`scripts/copilot-account-check.mjs`). Name a new folder for each run,
and do not start the next build's run until this one has passed.

**The runner itself.** A process that starts a runner (the v2 lane starting
`.capture/opencode-v2/drive.mjs`, the drift driver starting it, the hosted
runners suite starting each `.capture/` runner) builds the runner's own
environment before it starts, with `runnerEnvironment`: the same scrub, less
every inherited `HKN_*`, `HOOKNOSTIC_*`, `npm_config_*`, `pnpm_*` and
`COREPACK_*` name. The caller then hands it, by name, `RUNNER_SETTINGS`
(`HOOKNOSTIC_PLAYBACK`, `HOOKNOSTIC_PLAYBACK_VERSION`,
`HOOKNOSTIC_PLAYBACK_NETWORK`, `HKN_OPENCODE_BINARY`, `HKN_RIPGREP_DIR`),
`npm_config_cache` (the cache the outer environment names, or npm's default),
and the output locations it owns. A host `NODE_OPTIONS` preload therefore never
runs in a runner, and an inherited `HKN_RAW_DIR` or other record folder never
reaches one. The manual-capture knobs (`HKN_MODEL_ID`, `HKN_MCP_*` and the
like) still work when you start a runner yourself; a caller that starts one
does not forward them.

**What the launch inventory excepts.** `scripts/launch-inventory.test.mjs`
lists every raw process start and every hand-off of this process's whole
environment in the files it pins (the playback suites, the drift driver, every
runner a test names, and their imports), each `checked`, `runner` or
`excepted`. What is excepted, and what it gets instead of a launch:

- **Lookup and process-control tools**: `where`/`which claude`, `reg query`,
  `taskkill`, `tar` (a test archive, and the pinned ripgrep's unpacking),
  ripgrep's own `--version`, and `git -C <checkout>` in the Pi abort-prevent
  probe. They get `toolEnvironment()`: `PATH`, `PATHEXT` and the Windows
  system names, `NODE_V8_COVERAGE` empty and `GIT_CONFIG_NOSYSTEM=1`, from a
  scratch folder (`toolFolder()`), except where a test archive is built in its
  own temporary folder. `npm prefix -g` (`.capture/pi/isolated-pi.mjs`) gets
  the inherited environment less credentials and `NODE_*`.
- **`runProcess`'s own tests** in `harness-playback.test.ts`: Node and fixture
  scripts, or a stand-in on `PATH`, with this process's environment.
- **Repository tooling that starts no harness**, with this process's
  environment: `scripts/harness-surface.mjs`'s npm and git, lane preparation's
  network control and version read (`prepare-offline-playback.mjs`),
  `dist-output.mjs`'s syntax check, the vitest runs `verify-code-mode.mjs`
  and `verify-marketplaces.mjs` start as command-line tools (the lanes inside
  them build their own launches), `merge-harness-watch.mjs`'s `gh` with its
  token, and the MCP probes' own `hooknostic build` of their artifacts.
- **`.capture/skill-directory/drive.mjs claude`**, the paid mode: it runs the
  account's Claude Code, with the account's environment, against Sonnet on
  purpose (its README). Nothing about it is isolated.
- **The process host** (`scripts/pty-host.mjs`, the repository's one PTY
  host): it passes on its own environment, which is the checked one its parent
  started it with. The one addition is `scripts/pty-host.mjs`'s opt-in private
  environment: when its caller passes `privateEnv` (only the paid
  auto-mode probe does, for its session token), the host asks for those values
  over IPC and merges them into the terminal's launch only. The host's own
  environment stays credential-free. Once it has them, the host's memory can
  hold them until it exits. The host can outlive its caller, on Windows too
  now that it is detached ("The shared PTY host"); the 6 s there is a cleanup
  timer set after its kill, not a deadline on how long the values stay in
  memory, and a wedged host can keep them longer. A caller that goes before
  answering never sends them. A caller that sends them and then dies can be
  outrun: the terminal may start with them before the host sees the
  `disconnect`, and is killed when it does. A caller that stays connected
  but never answers is refused after 10 s, with nothing started.

**A stand-in harness's recorder is the stand-in's own.** A launch never
inherits `NODE_OPTIONS` and never sets it, so no preload reaches a harness,
a package tool or any other child a launch starts. A test that needs to
record what a stand-in harness was given puts the recording in the stand-in.
A stand-in script imports its recorder. A native stand-in (a copy of
`node.exe` named after the harness) is started by the test's own wrapper
with the recorder as its first argument. Or the test preloads a recorder into
the runner's own process (`node --import <recorder> <runner>`), which then
sees every start the runner makes, as `scripts/runner-launches.test.mjs` does.

The capture runners under `.capture/` that start OpenCode against the loopback
model have their own check, run the same way for an OpenCode lane. With
`HKN_OPENCODE_BINARY` naming the native binary of the build under test (and,
for `opencode-v1`, that build first on `PATH`),
`pnpm exec vitest run scripts/opencode-capture-runners.test.mjs` runs each one
as an OpenCode host would start it. The host passes an `OPENCODE_CONFIG` that
OpenCode v1 rejects, and points `HOME`, `USERPROFILE` and every XDG home at a
sentinel folder. A case fails if the runner fails, or if OpenCode reports that
configuration or makes a folder in the sentinel.

OpenCode v2's `glob` and `grep` run ripgrep, which the harness would otherwise
download from GitHub into each run's fresh cache. The `tools` drive instead
places a pinned ripgrep, checked against its SHA-256, in the harness's cache,
where it looks after `PATH` and before downloading. It fails the run if the
harness log shows a download (#264). From 2.4.5 the Windows build embeds its
own ripgrep and no longer looks there, so the seed goes unused; it stays for
the reference build and every build through 2.4.4. The check accepts such a
build's own copy, and reports "no download" apart from which ripgrep ran,
which stays unknown unless the log shows the spawn. That copy
is itself fetched from GitHub once per machine into a per-user cache, and CI
caches it. In CI the fetch happens in the prepare step, before the lane loses
its network (see below), and the test's own `ensureRipgrep()` then finds the
verified copy. A cached copy is used only if it matches the pinned executable's
SHA-256. Set `HKN_RIPGREP_DIR` to a directory that holds, or should receive,
that build. See `.capture/opencode-v2/README.md`, "ripgrep pre-seed".

## Network isolation in CI

One rule on every OS: every CI job that drives a real harness and is meant
to be offline runs with non-loopback IP blocked. A lane that needs a new
download, or a harness build that starts calling home, then fails loudly
instead of passing with network.

The goal is catching **accidental** egress. Stopping a deliberate escape is
a non-goal: these jobs run our own tests against harness builds pinned by
version, and the threat being guarded against is drift and carelessness,
not a hostile harness.

The block covers what the lane's own processes do. The documented
limitations are what something outside them does on its behalf:
- **Windows DNS**, measured: hostnames still resolve through the system DNS
  Client service. A lane can look a name up, but cannot connect to it.
- **Other Windows service-mediated requests**, not measured: a service such
  as the one fetching certificate revocation lists (`svchost.exe` fetched
  crl.microsoft.com during the copilot and opencode-v2 jobs) makes its
  requests outside the lane user's rule. Whether a lane triggered that fetch
  is not known.
- **Linux unix sockets**: the namespace cuts IP only, so a host daemon that a
  unix socket reaches could reach the network for the lane ("IP only"
  below).

| Job | Block |
| --- | --- |
| ci.yml `harness-playback`, Linux (claude, codex, copilot, pi, opencode-v1, opencode-v2) | a loopback-only network namespace ("Network isolation on Linux") |
| ci.yml `harness-playback`, Windows (codex, copilot, pi, opencode-v2), and `code-mode` | a dedicated user whose outbound traffic a firewall rule blocks ("Network isolation on Windows") |
| ci.yml `marketplace` (claude, codex), harness-watch `verify` | the Linux namespace |
| harness-watch `drift`, playback transport | the drive's container runs with `--network none` (`docs/harness-watch.md`) |
| harness-watch `drift`, llm transport | none: online by design, through the LiteLLM sidecar |
| `shell-interpreter-capture.yml` (manual, macOS) | none: a capture, online by design |

No macOS gate drives a real harness. The one macOS job that does, the manual
`shell-interpreter-capture.yml`, is a capture and stays online by design. A
future macOS gate would run as a dedicated user behind a `pf` rule on that
user, the counterpart of the Windows rule.

## Network isolation on Linux

The six Linux playback lanes, the marketplace gate and harness-watch's
verification of newer builds run in CI with no IP network but loopback.

What this establishes:
- A lane that **needs** the IP network fails.
- Nothing a lane runs can reach an IP network directly. A daemon on the host
  that a unix socket still reaches could reach it on the lane's behalf (see
  "IP only").

It does not detect new egress. A call that a lane does not depend on fails
silently and the lane still passes. Codex's plugin sync is an example: its
lookups fail at once and the sync gives up. New egress is found by a traced
inventory (`.capture/network-egress`, the procedure and the record this rests
on), not by CI.

- **The namespace.** `scripts/without-network.sh <command>` does the
  following:
  - re-runs itself as root through `sudo -n /bin/bash`;
  - enters a new network namespace with `unshare --net`. This is root, so no
    unprivileged user namespace and no AppArmor userns restriction is
    involved;
  - brings `lo` up;
  - in a private mount namespace (`unshare --mount`), binds the namespace's
    own `/etc/resolv.conf`: the host's file with `options timeout:0
    attempts:1` appended. No nameserver is reachable there, so a lookup can
    only fail, and this makes it fail at once. glibc and c-ares already did;
    musl, which codex is built against, waited its 5 s timeout after a send
    that had failed, so every codex process lost about 5 s (about a minute a
    codex lane, 10 s for the codex marketplace gate). The host's file is
    untouched. If the host replaces that file by an atomic rename during a
    run (systemd-resolved does, on a DNS change), the bind is detached inside
    the namespace, and musl's 5 s waits silently return for the rest of the
    run: slower, but nothing becomes reachable, and the isolation check,
    which runs only at the start, does not notice;
  - drops back to the calling user with no supplementary groups, no
    capabilities and `no_new_privs`;
  - sets `HOOKNOSTIC_PLAYBACK_NETWORK=none` inside.
- **IP only.** A network namespace does not cut unix sockets, which are
  reached through the filesystem. That is why the user keeps no supplementary
  groups: on GitHub's images `runner` is in `docker`, whose socket would let
  a process ask dockerd, in the host namespace, to reach the network. A
  daemon reachable without a group (D-Bus, for one) is still reachable. No
  harness was seen to do this.
- **The root hops trust nothing from the caller.**
  - The sudo entry runs `/bin/bash` under sudo's `env_reset`. With the default
    policy (no `PATH`, `BASH_ENV` or `LD_*` in `env_keep`), that leaves no
    caller `PATH`, `BASH_ENV` or `LD_*`. It runs no external command before
    pinning `PATH` to the system directories.
  - Every later hop starts from `env -i PATH=<system>`, and `ip`, `setpriv`
    and `unshare` are found only there.
  - `--as` is numeric `UID:GID` only, and must name the user that invoked
    sudo (`SUDO_UID`/`SUDO_GID`). uid 0 and gid 0 are refused, so the command
    runs neither as root nor with root's group.
  - These refusals, and the ones on the env file below, run before the root
    check. That way `scripts/without-network.test.mjs` exercises them as a
    normal user in the Ubuntu test job.
  - The caller's environment crosses sudo in a file, because the hosted
    runners' sudo ignores `--preserve-env` ("preserving the entire
    environment is not supported"). On the first CI run that ignored option
    silently emptied the environment: every playback test skipped and the
    step passed. The file is created 0600 by `mktemp`. Root only checks that
    it is a regular file of the caller's with that mode, and never reads or
    removes it. It is loaded and removed after the drop, as the user. The
    script's own variables are named `_hkn_*` and readonly, and the file's
    `_hkn_*` names are skipped, so no caller variable can replace the
    required list or the isolation check.
  - On this path no environment value reaches argv or output.
- **Trust boundary.** The wrapper is a test harness, not a privilege boundary.
  - It needs **unrestricted** passwordless sudo, as `runner` has on
    GitHub-hosted runners, or `sudo -v` beforehand.
  - It runs a file from your checkout as root, so use it only on a runner or
    a single-user machine.
  - Never give it a sudoers rule of its own. A rule can name it
    (`NOPASSWD: /bin/bash /path/to/scripts/without-network.sh *` matches the
    wrapper's own call), but the script is a file in your checkout that you
    can edit. Such a rule is therefore a root shell for anything running as
    you.
- **The proof.** Before the command, `scripts/assert-no-network.mjs --offline`
  fails the step unless:
  - only `lo` exists;
  - each public IPv4 probe (1.1.1.1, 8.8.8.8, 9.9.9.9) and every public IPv6
    probe (Cloudflare's `2606:4700:4700::1111` and Google's
    `2001:4860:4860::8888`) fails with `ENETUNREACH`;
  - a loopback round trip works;
  - DNS fails, and within 1 s (`DNS_FAST_MS`);
  - the namespace's `/etc/resolv.conf` sets a resolver timeout of 0 (the
    wrapper passes `--dns-timeout 0`; `resolverTimeout()` reads it as glibc
    and musl do). The check's own lookup goes through glibc, which fails at
    once either way, so this configuration check is the one that catches
    musl's wait;
  - the user is the expected one, with no supplementary groups, no
    capabilities and `no_new_privs`;
  - every name in `HKN_NO_NETWORK_REQUIRE_ENV` is present and non-empty.

  The wrapper reads that list before the sudo hop and passes it on as an
  argument, so a lost environment cannot also lose the list. It refuses an
  empty list, which would check nothing. The check prints
  one line per item and never prints values. Its positive control,
  `--online`, runs in the prepare step outside the namespace: one IPv4 probe
  and the lookup must succeed there, so one filtered address does not fail a
  lane. Every IPv6 result is reported, not required; hosted runners have none.
- **No lane, no pass.** Under `HOOKNOSTIC_PLAYBACK_NETWORK=none`,
  `harness-playback.test.ts` requires `HOOKNOSTIC_PLAYBACK` to name a known
  lane, so a namespaced run that selects nothing fails instead of skipping
  every test. `prepare-offline-playback.mjs` likewise rejects an unknown
  lane. Both use `isKnownLane` (`scripts/harness-lanes.mjs`).
  `scripts/harness-lanes.test.mjs` unit-tests it, and also runs that one guard
  the way a namespaced lane would, with no lane, so the ordinary test job
  fails if the guard is removed.
- **What the lanes fetch beforehand.**
  `node --experimental-strip-types scripts/prepare-offline-playback.mjs <lane>`
  does it, with network:
  - ripgrep for `opencode-v2`;
  - for `opencode-v1`, the npm cache for `@opencode-ai/plugin@<version>`,
    proven by a second, `--offline` install through the test's own helper.
    Inside the namespace that helper installs with `--offline`, so a gap fails
    at once with `ENOTCACHED`. Outside it, it resolves online as before.

    **Registry settings do not reach it.** The helper runs npm in a package
    step's launch (`packageToolLaunch`), which drops every inherited
    `npm_config_*`, `pnpm_*`, `NPM_TOKEN` and `COREPACK_*` name and gives npm a
    home of its own, so neither `npm_config_registry` nor the registry in your
    `~/.npmrc` applies. It keeps only npm's cache folder (`npm_config_cache` if
    you set one, otherwise npm's default). The online install therefore
    always asks registry.npmjs.org. CI reaches it. A machine that reaches npm
    only through a mirror fails here, in preparation or in a local
    `opencode-v1` run outside the namespace. Filling the cache from the mirror
    does not help: npm files package metadata under the registry's URL, so
    the `--offline` install, which looks under registry.npmjs.org's, finds
    none. Nothing you can set changes this today. Run the lane where
    registry.npmjs.org is reachable, or let CI run it.
- **What the harnesses no longer try.** The `playbackQuiet` settings in
  `packages/cli/test/harness-playback.ts`:
  - Codex `analytics.enabled=false`;
  - OpenCode's model-catalog fetch and v2's update check;
  - Claude's `plugin validate` gets the drives' environment.

  Nothing asserts on these; inside the namespace the calls would fail
  harmlessly anyway. The traced inventory is what shows each one works. The
  marketplace gate's install calls get the same treatment: Claude's API on a
  refused loopback port, and Codex's analytics off.

  Two calls remain and fail harmlessly: Codex's curated plugin sync
  (github.com, chatgpt.com, api.github.com) and Claude's official marketplace
  fetch (downloads.claude.ai). Their lookups fail at once (see "The
  namespace"). Turning the sync off with `-c features.plugins=false` was
  measured and is not used: newer Codex builds then load no installed
  plugin, and the plugin drives fail.
- **Not isolated.** harness-watch drift's llm transport, by design, and the
  manual macOS `shell-interpreter-capture.yml`.
- **Rollback.** The enforcement landed as one squashed commit (`4eaee9bd`),
  so it cannot be reverted by job group: reverting that commit restores
  network for every lane below, and the per-group commits exist only on the
  pull request's branch. To keep some lanes isolated, remove their wrapper
  steps by hand instead. After reverting, also revert the hunks that describe
  enforcement as current:
  - "Network isolation in CI" and the per-OS sections below it;
  - the "no network beyond loopback" clause in AGENTS.md;
  - the matching bullet in the harness-integration skill.

  The switches, the npm `--offline` mode and the scripts stay harmless with
  network.

To reproduce a lane on Linux, install its harness and bundle as above. Then
run CI's two commands:

```bash
node --experimental-strip-types scripts/prepare-offline-playback.mjs codex --check-online
HOOKNOSTIC_PLAYBACK=codex HKN_NO_NETWORK_REQUIRE_ENV=HOOKNOSTIC_PLAYBACK scripts/without-network.sh \
  pnpm exec vitest run packages/cli/test/harness-playback.test.ts packages/cli/test/opencode-v2-playback.test.ts scripts/pi-drift-driver.test.mjs
```

The marketplace gate and harness-watch's verification of a newer build use
the same wrapper:

```bash
HOOKNOSTIC_PLAYBACK=codex HKN_NO_NETWORK_REQUIRE_ENV=HOOKNOSTIC_PLAYBACK scripts/without-network.sh \
  node scripts/verify-marketplaces.mjs codex
HOOKNOSTIC_PLAYBACK=opencode-v2 HOOKNOSTIC_PLAYBACK_VERSION=<version> HKN_RIPGREP_DIR=<dir> \
  HKN_NO_NETWORK_REQUIRE_ENV=HOOKNOSTIC_PLAYBACK,HOOKNOSTIC_PLAYBACK_VERSION,HKN_RIPGREP_DIR \
  scripts/without-network.sh pnpm exec vitest run packages/cli/test/harness-playback.test.ts packages/cli/test/opencode-v2-playback.test.ts
```

That needs unrestricted passwordless sudo (see the trust boundary above).
Where sudo prompts (WSL's default user), run the wrapper from a root shell and
name the user. That root shell's environment, with the playback variables,
becomes the user's, and `PATH` and `HOME` come from the arguments:

```bash
scripts/without-network.sh --as "$(id -u user):$(id -g user)" --path "$PATH" --home /home/user -- <command>
```

## Network isolation on Windows

The Windows playback lanes (codex, copilot, pi, opencode-v2) and the Code Mode gate
run in CI as a dedicated standard user, whose outbound traffic one Windows
Firewall rule blocks. There is no network namespace on Windows; the block is
per user.

- **The wrapper.** `scripts/without-network.ps1 -StepTimeoutMinutes N
  -RequireEnv A,B -Run '<command line>'` does the following:
  - refuses unless on a GitHub-hosted runner, elevated, with the firewall
    service running and every profile enabled;
  - creates the user `hknoffline` (a random password held only in memory, a
    member of `Users` only);
  - adds one outbound block rule on its SID (rule group `hkn-offline`). A
    block rule beats every allow rule, and loopback is exempt from firewall
    rules, so the playback model servers still work;
  - points the lane's profile, temp and app-data variables at a scratch
    directory it may write;
  - starts `scripts/without-network-lane.mjs` as that user, through
    `Start-Process -Credential -UseNewEnvironment` (it logs which path ran
    if that switch fails), with output streamed into the log and the lane's
    exit code kept;
  - stops the lane itself 60 s before `-StepTimeoutMinutes`, counted from
    its own start, printing that it did, and exits 124. The step passes its
    own `timeout-minutes` there, so this stop comes before the runner's
    kill. `scripts/actions-readiness.test.mjs` pins that the two agree.
- **The environment is an allowlist**:
  - passed: Windows' own variables; `CI`, `GITHUB_ACTIONS` and
    `RUNNER_OS`/`ARCH`/`ENVIRONMENT`/`TRACKING_ID`; `HOOKNOSTIC_*` and
    `HKN_*`;
  - set: `HOOKNOSTIC_PLAYBACK_NETWORK=none`, and `CODEX_HOME` in the scratch
    directory, for harness paths that set none of their own;
  - kept out: everything else, `ACTIONS_*` and the file-command paths
    included.

  It is cheap, and it keeps tokens out of the lane.
- **The proof.** Before the command, as the lane user,
  `scripts/assert-no-network.mjs --offline` fails the run unless:
  - the process is exactly the SID the wrapper created, and not an
    administrator;
  - each public IPv4 probe is refused by the firewall (`EACCES`), and every
    public IPv6 probe is refused or unroutable. All `ENETUNREACH` passes, but
    the check says so: a host with no IPv6 route cannot distinguish the
    firewall from the missing route, so that result alone does not prove the
    block;
  - a loopback round trip works;
  - the required names (passed as an argument, never read from the lane's
    own environment) are present;
  - no forbidden name reached the lane.

  There is no interface check (the adapters stay up), and DNS is reported
  but not required to fail. The prepare step's `--check-online` is the
  positive control, as on Linux; it reports every IPv6 probe and requires
  none.
- **Cleanup.** Steps 3 to 6 run under one `finally` that stops every process
  the user owns, found by owner SID, with a bounded recheck, then removes the
  rule group and disables the user. It prints what remains; its own failures
  are warnings, so they never replace the lane's error. A successful lane
  reports its own exit code only after that cleanup returns. An `always()`
  step still runs `without-network.ps1 -Cleanup` as the backstop: a runner
  kill runs no managed `finally`. `-Cleanup` needs no precondition, so it is
  safe after a refusal, and is idempotent. It deletes nothing.
  - The step is needed: on windows-latest, lane processes survived the
    runner's kill after a step timeout and after a job timeout, and the
    `always()` step still ran both times.
  - `-Cleanup` fails closed: it exits 1 when either a lane process or a
    `hkn-offline` rule remains, so a dirty runner fails the job instead of
    passing to the next one.
  - A workflow cancelled by hand may skip the `always()` step too; the runner
    is single-use.
- **pnpm.** CI installs pnpm with pnpm/action-setup's `dest:` in the
  toolcache. The default, `~/setup-pnpm`, is in the runner user's profile,
  which the lane user cannot reach, and the tests run pnpm.
- **Vacuous green.** Several guards keep a green run from meaning nothing:
  - `HOOKNOSTIC_PLAYBACK_NETWORK=none` arms the known-lane guard, as on
    Linux;
  - an empty `-RequireEnv` is refused;
  - the SID check means a lane that somehow ran as the runner user, and so
    unblocked, fails;
  - Code Mode keeps `requireGateCoverage`.
- **Out of scope, by the goal above.** A standard user on windows-latest can
  write much of the runner (the workspace, the toolcache, the npm prefix),
  and can read the runner's own credentials. Closing that is not this
  block's job; `.capture/network-egress`, "Hardening findings", records what
  it took.

It runs only on a GitHub-hosted runner, because it creates a user and a
firewall rule. Locally, only its argument checks and refusals run:
`scripts/without-network-ps1.test.mjs` uses `-DryRun`, which stops before
anything is created.

## Live smoke tests

`HOOKNOSTIC_SMOKE=1 pnpm test` (or `HOOKNOSTIC_SMOKE=claude,codex,...`) runs
`packages/adapter-{claude,codex,copilot,opencode}/src/smoke.test.ts` against
the installed harnesses and a real model, with the account's own login. Only
the owner starts them: they spend model credits.

**Where they run.** Each test builds its harness's launch with `smokeHome`
(`scripts/smoke-home.mjs`). The launch is `caseLaunch` from
`scripts/isolated-launch.mjs`, in a folder made for the run,
`hkn-smoke-home-<harness>-XXXXXX`.

- **A private root.** Every smoke home is made in `hkn-smoke-homes-<user>`
  under the system temporary folder.
  - An absent root is made under a name of its own, made private and
    checked, and only then renamed into place. Processes that first use it at
    the same time never see it before it is private.
  - The root is checked again before any login is written. Linux and macOS:
    it must be this user's, mode 0700, and not a link. Windows: it must not
    be a link or a junction, must be owned by the user, must have inheritance
    from its parent cut, and must allow no one else. It must also have the
    user's full-control rule that every folder and file made inside inherits
    (container and object inheritance, no propagation flag), which
    `scripts/smoke-home-acl.ps1` reports with its rights and flags.
  - On Windows a root this run makes is given the user as its owner
    explicitly. An elevated administrator's new folders are owned by the
    Administrators group (seen on windows-latest), so the owner rule holds
    for a standard user and an administrator alike, and stays strict.
  - `scripts/smoke-home-acl.ps1` runs no PowerShell command, only .NET and
    the language. With `Get-Acl`, `Set-Acl`, `New-Object` and
    `ConvertTo-Json`, each start took about 22 s on windows-latest in the
    tool environment, while those commands' modules were found and loaded.
    Without them it takes a quarter of a second. A test parses the script and
    requires that it holds no command.
  - A root that fails is refused, and nothing is written.
- **Its own folders.** The launch gives the harness its own home,
  application data, temp, git config, XDG folders and state folder
  (`CLAUDE_CONFIG_DIR`, `CODEX_HOME` or `COPILOT_HOME`). The project the
  session works in is in the same folder, not `.capture/` in the checkout.
- **An allowlisted environment.** A child gets nothing inherited unless it is
  on the list:
  - `toolEnvironment()`'s names (`PATH`, `PATHEXT` and the Windows system
    folders);
  - `SYSTEM_NAMES`: locale, terminal, time zone, the account's name, and
    Windows' machine-wide folders and processor facts;
  - the names a harness needs (`CLAUDE_CODE_GIT_BASH_PATH`, Copilot's BYOK
    variables);
  - the launch's own values and the harness's settings.

  So no shell startup file (`BASH_ENV`, `ENV`), package-tool setting
  (`npm_config_*`, `BUN_INSTALL_CACHE_DIR`), Node preload or tool home
  reaches it.
- **Programs from `PATH`.** Each program is found on the child's `PATH`. A
  Windows npm `.cmd` shim is replaced by the script it starts, so no
  `cmd.exe` stands between the run and its Job Object. Copilot is found the
  same way, or through `COPILOT_BINARY`. No npm configuration is read.
- **Contained processes.** Every process a smoke test starts, `git` included,
  is started by the smoke home's `run` or `start`, and runs contained. A run
  resolves with a structured teardown result: `confirmed` only once its whole
  tree is known to be gone. Its output is read only once the streams it came
  through have closed, at most 5 s after it settles. On Windows the job
  launcher can exit before the last of its pipes is read.
  - On Windows it is created inside a kill-on-close Job Object that allows no
    breakaway (`.capture/copilot/job-launch.mjs`). The launcher holds the
    job's one handle, ends the job when the process exits, and exits itself
    only once the job is empty.
    - It reports a job it could not empty with exit code 3, so a 3 always
      counts as unconfirmed. An inner exit code 3 does too, which fails
      closed.
    - On the timeout or a stop, the launcher is ended, which closes the job.
      That counts as confirmed only once the launcher is seen to exit.
    - Only the launcher's own `exit` event counts. `runInJob` also settles on
      a launcher error or on its own watchdog without that exit; then the
      teardown is unconfirmed.
    - Nothing is read from the child's output to decide.
  - Elsewhere it leads a process group of its own. When the leader exits, the
    group gets `SIGTERM`, then `SIGKILL`, and must be empty. This happens on
    the leader's exit, not when its output closes, which a descendant holding
    the streams would put off. The streams are then waited for, at most 5 s.
    A zombie keeps its group membership until it is reaped. Where PID 1 does
    not reap orphans (a container's init), the group signal still reaches a
    group whose every member has ended. So once the signal reaches the group,
    its members' states are read: Linux from `/proc/*/stat`, macOS from
    `ps -A -o stat=,pgid=` (from the tool folder with `toolEnvironment()`). A
    listing that fails, or does not show a member the signal reaches, counts
    as live. Making the runner a subreaper (`prctl(PR_SET_CHILD_SUBREAPER)`)
    would need a native addon, and would not help on macOS.
    - A scan that shows zombies only is not the same as a group that has
      gone. The members are read one after another, so a member could fork a
      child into the group and exit after the listing; the child is never
      listed. So a zombie-only scan before `SIGKILL` sends `SIGKILL` to the
      group at once and looks again. Once `SIGKILL` has reached the group,
      nothing in it can run to fork, and a zombie-only scan counts as gone. A
      group of zombies only is thus confirmed at once, not after 15 s. A
      `SIGKILL` that fails for any reason but `ESRCH` (such as `EPERM`) does
      not count as sent: then only the group seen gone confirms, and the
      teardown otherwise ends unconfirmed when its time is up. The exit-time
      `stopSync()` follows the same rule.
    - macOS answers a group signal differently. On macos-latest (Darwin 25),
      `kill(-pgid, sig)` for signal 0, `SIGTERM` and `SIGKILL` gives `EPERM`
      for a group of zombies only, and success for a group with a live member
      of ours. Once a group's last live member became a zombie, the same
      signal gave `EPERM` too. Linux gives success for a group of zombies
      only. XNU's `killpg1` explains it: it passes over zombies, counts only
      live members `cansignal()` allows, and with none returns `EPERM`
      (`ESRCH` only when the group itself is gone).
    - So on macOS `EPERM` from a group signal means: the group exists, and
      no live member this process may signal is in it. That is either every
      member a zombie, or every live member one it may not signal (another
      user's, as after `sudo`, or a security policy's). It is never read as
      gone. After it the members are scanned with `ps`, and a member that may
      not be signalled shows as live. On Linux `EPERM` stays a refusal.
    - On macOS the probe's answer is kept, not only the scan's. A probe
      (`kill(-pgid, 0)`) that succeeds found a live member, so the group is
      live whatever `ps` lists: the listing can miss a replacement. A group
      counts as zombies only after an `EPERM` probe and a non-empty scan of
      zombies only.
    - A `SIGKILL` that gets `EPERM` is kept apart from one that was delivered:
      it reached no one. It confirms only when another probe after it gets
      `EPERM` too and the scan shows zombies only. If that probe succeeds
      instead, a live member appeared that the `SIGKILL` never reached, so
      `SIGKILL` is sent again after the next pause, within the same deadline
      (on the exit-time path, after each sleep within its wait). It is never
      sent again at once, so it cannot spin.
    - A gap is left, on Linux and macOS alike. A group signal does not take
      the group in one step. XNU's `pgrp_iterate` collects the member PIDs,
      unlocks the group, then looks each one up again; Linux's `/proc` and
      macOS's `ps` read members one after another. So a member that forks
      and exits while it is signalled or listed can leave a child that
      neither reached nor showed, whether that member is this user's own
      (ordinary turnover) or one this process may not signal (another
      user's, as after `sudo`, or a security policy's). The probes and scans
      after `SIGKILL` narrow this. They cannot close it, and no group signal
      can end a member this process may not signal.
    - On Linux, `/proc/<pid>/stat` gives the leader thread's state. A process
      whose main thread has exited shows `Z` there while another of its
      threads still runs (seen under WSL: stat `Z`, tasks `Z` and `S`). So a
      `Z` or `X` member counts as ended only when every task in
      `/proc/<pid>/task` is `Z` or `X`. The task list is read once, so a
      worker could start a replacement and exit between that listing and its
      own read. So a final read of the leader's `stat` must also show `Z` or
      `X` with `num_threads` (field 20) at 1, as a zombie's does; otherwise
      the group is looked at again.
    - Only a process or thread that went while it was read (`ENOENT`,
      `ESRCH`) is passed over. Any other read error, or a task list that
      cannot be read or is empty, counts as live.
  - A process of the login's scope whose tree is not confirmed gone, finished
    or not, fails that scope, after the login is removed.
- **No output in test results.** What a process prints stays in memory for
  marker checks (`check`, which returns marker booleans and a status such as
  `exit 0` or `timed out`). It never goes into an error, a summary or an
  assertion message.
  - A credential a harness, provider or tool echoes therefore never reaches
    the test output. That includes the root Git reports, which a mismatch
    error never quotes.
  - Each smoke test asserts `exit 0` with its markers, so a harness that
    prints them and then hangs fails.
  - The OpenCode stop test reduces the session it reads to booleans.

**What the scratch home gets: an access-only login, never one that
refreshes.** The one login policy (`LOGIN_POLICY`) is that a disposable run
never gets a personal login that refreshes. A refreshed token would land in
the scratch copy, which is thrown away. Where the refresh token is
single-use, the real login would be spent with it.

So each harness's `select` reads its credential file, from where the
harness's own documentation or source says it keeps it. It writes into the
scratch home only the access-only form of the login, an API key alone, or
skips the harness with the reason.

- The login is written just before the harness starts, mode 0600 where the
  OS has modes.
- It is removed only after every process of the home is confirmed gone.
- Nothing else is read from the home: no settings, sessions or npm
  configuration.
- A credential file that cannot be read, or is gone by the time it is read,
  skips the harness. The reason gives only the file's documented location and
  the error's code, never the resolved path.

**Decision (owner, 2026-12-13):** a refresh-capable personal login is always
skipped. That covers Claude Code's claude.ai OAuth login and Codex's ChatGPT
login. There is no switch that hands a run one, even at the price of a
re-login. A skipped harness's reason says what would enable it: an API-key
login for Codex, and for Claude Code an access-only (API-key) credential file,
once one is established for the installed CLI.

| Harness | Read from | The scratch home gets | Source |
| --- | --- | --- | --- |
| Claude Code | (skipped: see below) | nothing | Claude Code docs, [Authentication, "Credential management"](https://code.claude.com/docs/en/authentication); [env-vars, `CLAUDE_CODE_OAUTH_REFRESH_TOKEN`](https://code.claude.com/docs/en/env-vars) |
| Codex | `~/.codex/auth.json`, or `$CODEX_HOME/auth.json` | `$CODEX_HOME/auth.json` holding `{"OPENAI_API_KEY": <key>}` alone, only when the file's login resolves to an API key | Codex docs, [Authentication](https://developers.openai.com/codex/auth); `rust-v0.148.0` `codex-rs/login/src/auth/storage.rs` (`AuthDotJson`) and `manager.rs` (`resolved_mode`, `refresh_token_reused`) |
| OpenCode 1.x | `~/.local/share/opencode/auth.json`, or `$XDG_DATA_HOME/opencode/auth.json`, on every OS | `$XDG_DATA_HOME/opencode/auth.json` holding only the `ollama-cloud` API-key entry, never another provider's or an OAuth entry | OpenCode v1.18.18 source: `packages/opencode/src/auth/index.ts` (`Auth.Info`) and `packages/core/src/global.ts` (xdg-basedir) |

All of these are doc- or source-derived. A copied `auth.json` in a fresh
`CODEX_HOME` worked in the paid runs of
`.capture/skill-directory/compare-codex-paths.mjs`. The API-key-only form
written here has not been run against a real Codex. The first owner run of
each is its first capture.

**What else is written, and where.** Only the settings the session needs,
into the scratch home:

- **Codex:** the scratch `CODEX_HOME/config.toml` does three things:
  - It trusts the scratch project
    (`[projects.'<project>'] trust_level = "trusted"`), so its repository
    hooks load.
  - It sets `cli_auth_credentials_store = "file"`, so Codex reads the
    scratch `auth.json` and never the OS credential store.
  - On Windows it also sets `[windows] sandbox = "unelevated"`.

  The prompt goes as an argument, so stdin is at its end from the start.
- **Copilot:** trusts the folder with `--trust-folder`. The test sets
  `COPILOT_OFFLINE=true`, so no GitHub authentication is attempted (GitHub's
  Copilot CLI docs, "Offline mode"; doc-derived).
- **Claude Code:** the test sets `DISABLE_AUTOUPDATER=1`. Its hooks go in the
  scratch project's `.claude/settings.json`.
- **OpenCode:** the test sets `PWD` to the project, and `OPENCODE_TEST_HOME`
  to the scratch home. OpenCode 1.x takes its home from that variable before
  the OS's (`packages/core/src/global.ts`, v1.18.18). Before the login is
  written, `prepareOpenCodeV1` checks three things:
  - `git init` succeeded and `git rev-parse --show-toplevel` names the
    project, so the `.opencode` walk stops there.
  - Every folder OpenCode 1.x reads configuration from or installs into is
    in the scratch home. These are `ConfigPaths.directories` in
    `packages/opencode/src/config/paths.ts` (v1.18.18): its config folder,
    each `.opencode` up to the worktree root, the home's `.opencode`, and
    `OPENCODE_CONFIG_DIR`, with its data, cache and state folders.
  - The `opencode` that will run (the same resolved file every later run
    uses) reports a 1.x version.

  The stop test runs `opencode serve --hostname 127.0.0.1 --port 0`. It talks
  only to the address that server reports (`opencode server listening on
  http://...`, `packages/opencode/src/cli/cmd/serve.ts`). That address is
  taken only from a complete, newline-terminated line, so a port cut between
  two writes is never read short. The server must still be running a moment
  after it reports. That is judged by the server process's own exit, not by
  the end of its teardown, which a descendant can delay. On Windows the job
  launcher reports that exit on a channel to which no process in the job
  inherits a write handle (`job-launch.ps1 -Notify`), before it empties the
  job:
  - its own stdout carries `exited <code>`;
  - the run's stdout and stderr both go to the launcher's stderr;
  - the run inherits exactly its stdin and stderr
    (`PROC_THREAD_ATTRIBUTE_HANDLE_LIST`), so it holds no handle to that
    stdout.

  A notification the launcher cannot write makes the run's teardown
  unconfirmed. The job is ended and checked whatever happens once the run
  has started. If the server exits or reports nothing first, nothing is
  posted.

Nothing is ever written to the real home: not `~/.codex/config.toml` (the
Codex smoke test used to append a trust entry there), and not `~/.claude`,
`~/.copilot` or OpenCode's folders. `scripts/smoke-home.test.mjs` pins this
with stand-in harnesses started through the smoke home's own `run`.

- One points every home and state variable of a fake account at a fake real
  home. It then writes into every location its environment names, and the
  fake home must come out byte-identical.
- One prints a sentinel secret on both streams. The secret must not appear in
  any summary or error. A stand-in `git` that reports the secret as its root
  must not reach an error either.
- One prints every marker and then hangs. Its status must be `timed out`, not
  `exit 0`.
- One leaves a grandchild that keeps rewriting the login. The grandchild must
  be gone, and the login must stay gone, when the run ends.
  - That holds when the grandchild holds the run's output open.
  - It holds on the run's timeout, and when the session returns while the
    run is still going.
  - It holds when the owning process exits mid-run, also with another exit
    listener that throws, or, on Linux and macOS, is sent `SIGTERM` or
    `SIGINT`.
- Fake job launchers pin how a Windows teardown is classified.

The same file also reads each smoke test's source. It must start nothing
itself, read no process's streams, assert `exit 0`, and not name the real
home.

**Which harnesses are skipped, and why.** It prints
`[smoke] <harness> skipped:` with the reason and what would enable it, and
starts nothing.

- **Claude Code**, on every platform. Its stored login is a claude.ai OAuth
  login that it refreshes. Claude Code's env-vars reference says of a
  claude.ai refresh token: "A refresh token works once, because the exchange
  replaces it."
  - No access-only form of `~/.claude/.credentials.json` is documented, so no
    login is taken from it. On macOS that login is in the Keychain besides.
  - It would run with an access-only (API-key) credential file, once one is
    established for the installed Claude Code. None is documented today, and
    none is guessed.
- **Codex**, unless its `auth.json` holds an API-key login.
  - A ChatGPT login is refreshed during use, a 401 included. Codex refuses a
    reused refresh token until a new sign-in (`refresh_token_reused`). A
    disposable copy could end the real login.
  - Without `cli_auth_credentials_store = "file"` (or `auto` where there is
    no OS credential store) there is no `auth.json` at all.
  - Sign Codex in with an API key to run it.
- **GitHub Copilot CLI**, unless Copilot's own BYOK variables are set.
  - It keeps its GitHub login in the OS keychain: Credential Manager,
    Keychain Access or Secret Service. Only without a keychain does it store
    the token as plaintext in `~/.copilot/config.json`, a file that also
    holds the CLI's settings, which the test does not copy. GitHub's
    [authentication
    docs](https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/authenticate-copilot-cli),
    "How Copilot CLI stores credentials", describe this.
  - The BYOK variables are `COPILOT_PROVIDER_BASE_URL` and `COPILOT_MODEL`,
    with `COPILOT_PROVIDER_API_KEY` if the provider needs one. Those
    `COPILOT_PROVIDER_*` and `COPILOT_MODEL` names are the only ones passed
    through. With them, the session uses that provider and no GitHub login,
    so nothing refreshes.
  - The test also sets `COPILOT_OFFLINE=true`. Still run it only under a
    user with no stored login (see "A stored GitHub login" under "How a
    launch is isolated").
- **OpenCode**, unless its `auth.json` holds an API-key login for
  `ollama-cloud`, the smoke model's provider. Connect it with
  `opencode auth login --provider ollama-cloud` and an API key. In 1.18.18
  the positional argument of `auth login` is a URL, and the provider goes in
  `--provider` (`packages/opencode/src/cli/cmd/providers.ts`). OpenCode 2.x keeps its
  logins in a SQLite database (`opencode.ai/docs/cli/providers`, "Storage").
  It is refused by the version check, and not covered by this smoke test.

**When the scratch home is removed.**

- After each test, pass or fail (`afterEach`), once its processes are gone.
- When the process exits, and on `SIGINT`, `SIGTERM` and `SIGHUP`.
  - The home's processes are ended first: on Windows by closing their job,
    elsewhere with `SIGKILL` to their group.
  - The exit listener is registered before all others. The home's job
    launchers work in the tool folder, so they must end before
    `releaseToolFolderAtExit` removes it.
  - The folder is removed with `removeHeldFolderSync`.
- A run killed outright, or a Vitest worker ended without an `exit` event,
  leaves its folder, login included, until the next smoke run.
  - On Windows its processes end with it: the job launcher dies with its
    parent, and the job's processes with the launcher.
  - The next smoke run removes every `hkn-smoke-home-*` folder in the private
    root whose `owner.json` names a process that is no longer alive. Nothing
    outside the private root is swept.
  - To remove one sooner, delete it once no smoke test is running.

**Limits.**

- **Process groups are weaker than a job.** On Linux and macOS, a descendant
  that starts a session of its own (`setsid`) leaves the group and is not
  ended with it. A test process killed with `SIGKILL` leaves its group
  running.
- **What a launch cannot redirect** (the section of that name above) applies
  here too: Codex on Windows reads the account's `.agents\skills`. The smoke
  home prints the same `[launch] limit:` lines for Codex and OpenCode before
  the session.

## Marketplace release gates

After `pnpm run bundle`, print the package baseline from existing capture metadata:

```sh
node scripts/verify-marketplaces.mjs codex --print-version
node scripts/verify-marketplaces.mjs claude --print-version
```

Install those exact harness versions, then run `node scripts/verify-marketplaces.mjs codex`
and the corresponding `claude` command. For a deliberate check against another installed
version, set `HOOKNOSTIC_PLAYBACK_VERSION` to that exact version; record it with the result.
The gate fails when the binary is missing, the version differs, or the package route is
unsupported. It must actually install the documented example into an isolated marketplace,
find the skill, receive an MCP greeting, and observe the hook denial from an unrelated
project directory. Codex also checks the existing installed-plugin block/rewrite scenarios.
The older project playback baseline stays unchanged.

These gates use loopback model playback and isolated configuration. They are local commands;
no Actions workflow or paid smoke session is launched. Normal `pnpm test` also relocates
all example outputs and calls the bundled MCP server without source dependencies.

## Codex Code Mode gate

Current Codex models run shell commands through Code Mode, where one `exec` tool
calls `tools.exec_command` from JavaScript. That dispatch is captured on a build
newer than `referenceVersion`, so the ordinary Codex playback lane skips its two
Code Mode drives. After `pnpm run bundle`, print the captured build from the
profile:

```sh
node scripts/verify-code-mode.mjs --print-version
```

Install that exact Codex version, then run `node scripts/verify-code-mode.mjs`.
It checks the installed version and drives a shell guard's deny and rewrite
through a nested `exec_command`. Below the baseline the drives fail instead of
skipping. The gate also fails unless the version check and both drives ran and
passed, by exact title, so a renamed drive cannot shrink it to nothing. CI runs
the same gate as its `code-mode` job on Windows, the platform the capture
covers, with the pinned playback Node version
([evidence](../.capture/codex-code-mode/README.md)).

## Actual npm package installation

After `pnpm run bundle`, set `HOOKNOSTIC_PACK=1` and run
`pnpm exec vitest run packages/cli/test/packed-consumer.test.ts`.
This packs all three packages with `pnpm pack`, installs those exact tarballs with npm
in a temporary consumer, checks shipped documentation and rewritten dependencies,
and exercises init/check/sync/verify plus a hookless package build. It may download
registry dependencies; it never publishes. The normal suite retains its offline
simulated-install coverage.

## Yarn Plug'n'Play consumers

After `pnpm run bundle`, set `HOOKNOSTIC_YARN_PNP=1` and run the suite. In a
POSIX shell:

```sh
HOOKNOSTIC_YARN_PNP=1 pnpm exec vitest run packages/cli/test/yarn-pnp-consumer.test.ts
```

In PowerShell:

```powershell
$env:HOOKNOSTIC_YARN_PNP='1'; pnpm exec vitest run packages/cli/test/yarn-pnp-consumer.test.ts; Remove-Item Env:HOOKNOSTIC_YARN_PNP
```

The PowerShell variable would otherwise stay set for the session, and a later
`pnpm test` there would run this suite too.

It needs corepack and network access, and Yarn is not in CI, so run it
locally for any change to how builds resolve or read packages, or to how
`sync` writes project files; release preparation runs it under the same
condition ([releases](releases.md#prepare-one-release-pr)). It packs the
SDK and CLI, installs six Yarn 4.18.1 `nodeLinker: pnp` consumers (no Zod,
Zod 3.24.4, 3.25.76 and 4.6.7, Zod 4.6.7 with the SDK repacked as 0.11.9,
and Zod 4.6.7 with an MCP component), and builds each through `yarn hooknostic`,
`node -r ./.pnp.cjs` from the project directory and plain `node`, both against
a CLI installed outside the project, and `yarn dlx`. The first five build
`examples/basic`. It compares the whole table of outcomes, counting HN504 and
HN301 and recording each HN109's and HN110's wording (Yarn's install or a
path) in each:
through Yarn's runtime the build uses the project's in-range Zod or the CLI's
own (with HN109 when the project's is out of range, which names the project's
Zod by Yarn's install, and the CLI's own too under `yarn hooknostic`, #256),
and the repacked SDK warns one HN110, which names Yarn's Plug'n'Play install rather than a path
(#225); plain `node` fails with one HN504
(#183), with no HN110; `yarn dlx` fails with HN504 unless the project's Zod is
in range, and never warns HN110. The `yarn dlx` row also guards #216, where
HN110's lookup of the project's SDK loaded the project's runtime beside dlx's
and failed every `yarn dlx` build. That row passes on Windows (Node 22 and 24)
and on Linux with Node 24; on Linux with Node 22 it is known to fail, every
cell with HN501 "controlled by multiple pnpapi instances".

The rows record the supported surface under Plug'n'Play
([ADR-0041](decisions/0041-yarn-pnp-runtime.md)): `yarn hooknostic` and
`node -r` are supported. The plain `node` row stands for `npx`, a globally
installed `hooknostic` run directly and `pnpm dlx`, which the suite does not
run. The `yarn dlx` row records best-effort behaviour, not a supported mode.

The MCP consumer builds `examples/local-project`'s stdio server for one Claude
project target, so its build bundles the MCP launcher, whose `cross-spawn` and
each of its dependencies sit in archives of their own in Yarn's global cache.
After each build the test starts the launcher, with the project as its working
directory, and records whether it answers an MCP `initialize` through the
server. Its cells match the Zod 4.6.7 consumer's, with no HN301, and the
launcher answers wherever the build succeeds; under plain `node` there is no
launcher, and since every cell starts from an empty `dist/`, none can answer
with a previous mode's. Before #224 its `yarn hooknostic` and `yarn dlx` cells
failed with one HN301 each: esbuild could not resolve `which`, `path-key` and
`shebang-command` from `cross-spawn`'s archive.
The Zod 4.6.7 consumer also synchronizes a repository-local integration: in a
`sync/` subdirectory, through `yarn hooknostic`, it runs `init --local`, which
writes a config and hooks of its own there (the build cells keep building
`examples/basic`'s), then `sync` twice and `verify`. Every step must exit 0,
the integration's state must be under `sync/.hooknostic/`, and no `sync.lock`
may remain there: Yarn's patched `FileHandle` has a `sync()` that throws
"Method not implemented.", which once failed every `sync` and left its lock
behind (#229).
Yarn, corepack and npm keep their state in the test's temporary directory,
where every install and `yarn dlx` run shares one Yarn global cache, and each
consumer gets an empty `yarn.lock` so Yarn never adopts an ancestor project.
Each cell records the real exit code (Hooknostic exits 2 for a failed build).
A Yarn, corepack or npm step that exits otherwise with a network error in its
output (`ECONNRESET`, `ETIMEDOUT`, a closed socket, an SSL or certificate
error and the like; not Yarn's own codes, since `YN0013` is the fetch step of
every install and `YN0001` any exception) stops the test at once with an
`ENVIRONMENT/NETWORK FAILURE` error and that step's output: rerun it, it is
not a missing HN504. Set `HOOKNOSTIC_YARN_PNP_VERBOSE=1` to print every
build's output and the Zod it bundled, each `sync` step's output, and each MCP
launcher's output; a launcher that does not answer, or a `sync` step that
fails, prints its output regardless. This output and the table of observed
outcomes go straight to stderr (#263): they show on a passing run, `--silent`
does not hide them, a `junit` report does not record them, and capturing them
in a file needs `2>&1`. The Yarn suite writes this progress through
`report()`; ESLint rejects direct `console` method use in the suite and helper,
so the #291 regression fails during lint.

The normal suite covers HN504 without Yarn, through a synthetic layout: a
hand-written `.pnp.data.json` and stored zip archives that esbuild resolves
and reads as it does Yarn's (`writeSyntheticPnpProject` in
`@hooknostic/testkit`).
