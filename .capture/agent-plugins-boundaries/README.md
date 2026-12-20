# Agent Plugins 1.1: portable delivery and native translation boundaries

## Which tools and stops reach a portable handler on Copilot?

**Live probe, 2026-12-19.** Copilot CLI 1.0.128 and 1.0.129, Windows
and Linux x64 (Ubuntu under WSL2), Node 24.20.0. Headless `-p` with
`--plugin-dir`. The question is where an authored
[Agent Plugins 1.1.0 command](https://github.com/agentplugins/agent-plugins-spec/blob/v1.1.0/spec/1.1.0.md#73-hooks)
actually runs, what it sees, and what happens to its reply.

### Reproduce

Run `pnpm run bundle` at the workspace root. Use an empty absolute npm
prefix per build, and a scratch folder outside the checkout. For Linux:

```sh
npm install --prefix "$prefix" --ignore-scripts --no-save --package-lock=false @github/copilot-linux-x64@1.0.129
node --experimental-strip-types .capture/agent-plugins-boundaries/drive.mjs --prefix "$prefix" --scratch "$scratch"
```

Repeat with 1.0.128. On Windows use `@github/copilot-win32-x64`.
`--only patch` runs a single case; `--only cross` includes its resume.
The runner prints its new folder. Each case keeps the project, the CLI
outputs, one `captured/` record per invocation, and `<step>.json` with
the request bodies, process result and just that step's records. Keep
these raw files local. The isolated launch uses `COPILOT_OFFLINE=true`;
each invocation must leave new offline-mode evidence and pass the
account check. The Linux runs had only loopback up.

The packaged CLI exports a 1.1 source declaring two Node commands on
all five events. `cross`, `denyUnknown`, `denyChild`, `distinctIds`
and `sharedId` split the two commands across plugins, each
built separately. `rewrite` also builds a native plugin separately and
copies just its dispatcher and registration into the export, by hand.
That assembly tests the client, not a compiler route. The loopback
model scripts the arguments. `patch` uses the Copilot Responses server;
the other scripts use chat completions. [The verifier](verify.mjs)
checks the files on disk, the handler inputs and the model requests.
It does not require one command to run before the other.

### Observations

Both builds on both platforms agreed:

- `duplicate`: declaring the same command twice produced two invocations
  and two copies of each of its session and prompt markers. The other
  command ran once.
- `permission`: without blanket permission, only the call with a
  successful `allow` wrote its file. Neither abstention nor an `allow`
  printed before exit 1 released the call. `policy`: an explicit
  `--deny-tool shell` prevented that same allowed write.
- `rewrite`: both `PreToolUse` commands saw the rewritten command in
  `tool_input` and the `shell` profile. The new target appeared instead
  of the original. On the next call, one handler denied the rewritten
  destination despite the other's `allow`. Native denial also prevailed
  over portable `allow`. Both reasons reached the model. A nonzero
  denial did not prevent a permitted write; the nonzero post context
  was discarded while its sibling arrived.
- `patch`: a single `apply_patch` produced one pre/post pair per
  handler, with one call id. The `file.modify` profile described a
  write, edit, move and delete. The edit and the move shared the same
  source. All four effects were visible on disk.
- `read`: a missing file yielded `PostToolUse`, with both a native
  failure result and a `file.read` error. `glob` had no profile at
  either boundary. Completed calls retained their id, name and input.
- `subagent`: the `task` call lacked a profile. The child's `view`
  had `file.read`. Both post contexts reached the corresponding
  requesting agent. The same session id covered both agents. There
  was just one root stop, but a second `UserPromptSubmit` carried the
  internal delegation prompt, contrary to the recommendation in §7.3.5.
- `denyUnknown` and `denyChild`: the second plugin denied an unprofiled
  `glob` and a child's profiled read respectively. Neither call produced
  a post event. The child's denial reason reached its own next request
  and was absent from the parent's. The parent still received both
  plugins' post contexts for the completed delegation.
- `cross`: one plugin's denial beat another's `allow`. A denied call
  had no post event. Both plugins' stop reasons reached a **single**
  next request. `continuation_active` went false, true. A new external
  prompt on resume reset it to false, then true again, with no new
  `SessionStart`.
- `limit`: both handlers asked for ten continuations at most. Nine
  stops produced eight continuations carrying both current reasons;
  the ninth request to continue was not honored. This is an observed
  limit, not a portable constant. `failedStop`: two nonzero replies
  produced no continuation.
- `fault`: HTTP 400 produced exit 1 and no stop. `interrupt` (Linux
  only): SIGINT to the live client while its model request was pending
  produced exit 130 and no stop.

### Does the call id identify a unique pending call?

`distinctIds` and `sharedId` each use two model conversations. The root
invokes `task`; while it is pending the child invokes `view`. Each model
emits **one** call. The child's first request contains no parent call id.
In the control the responses supply `call_parent_1` and `call_child_1`.
Change only the second id to `call_parent_1`. Both plugins now see this
sequence in **one** `session_id`, on both builds and systems:

```text
PreToolUse   task   call_parent_1
PreToolUse   view   call_parent_1
PostToolUse  view   call_parent_1
PostToolUse  task   call_parent_1
```

The verifier uses the script's nesting, tool names, inputs and the two
model histories to distinguish the calls. Each response still received
its own post contexts from both plugins, without the other call's markers.
The control retained its two distinct ids. This shows a counterexample
to [§7.3.6 session-wide uniqueness](https://github.com/agentplugins/agent-plugins-spec/blob/v1.1.0/spec/1.1.0.md#736-pretooluse);
the ids were scripted and say nothing about collision frequency.

### Consequences

An optional profile cannot establish complete coverage for a guard
filtered by tool kind. A mixed mutation is one decision, and a completed
tool result can describe failure. The stop flag identifies continuation
work, not which hook requested it or how many turns remain. Two pending
calls can share `(session_id, tool_use_id)`. Preserving a received id
does not make it a reliable key for state shared between handlers.

These are observations about authored commands in this mode. They do
not establish SDK mappings, interactive or marketplace behavior for
these events, other tools, sandbox or organization policy, or a checked
route. The [installation and dispatch probe](../agent-plugins-copilot/README.md)
tests the generated dispatcher on each installation route.

## Will Codex install a standard 1.1 manifest?

**Live probe, 2026-12-20.** Codex CLI 0.179.0 and 0.180.0-alpha.8 on
Windows and Linux x64. Follow the [Codex setup below](#can-two-native-codex-plugins-implement-portable-prompt-denial),
adding `--sessions manifests`. No model invocation is needed.

The [control](codex-probe.mjs) registers one local marketplace and
attempts to install a directory containing only `plugin.json`. With
the Agent Plugins 1.1.0 schema, `plugin add` exited 1 with `missing or
invalid plugin.json`. Changing **only** the schema identifier to 1.0.0
and repeating the same command succeeded on both builds and platforms.
The scratch files `manifest-1.1.json` and `manifest-1.0.json` retain both
results. This isolates a discovery failure before hook execution. It
does not establish anything about native hook behavior.

## Can two native Codex plugins implement portable prompt denial?

**Live probe, 2026-12-19.** Codex CLI 0.179.0 and 0.180.0-alpha.8,
Windows and Linux x64. [The prompt rule](https://github.com/agentplugins/agent-plugins-spec/blob/v1.1.0/spec/1.1.0.md#735-userpromptsubmit)
forbids automatically delivering either the denied submission **or any
context from that occurrence** to the model, even on a later turn.
This tests a proposed translation using native hooks. It does not ask
Codex to install a 1.1 manifest.

### Reproduce

Use the same workspace and scratch setup, with a new prefix for each
build. On Linux:

```sh
npm install --prefix "$prefix" --ignore-scripts --no-save --package-lock=false @openai/codex@0.179.0
binary="$prefix/node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/bin/codex"
node --experimental-strip-types .capture/agent-plugins-boundaries/codex.mjs --prefix "$prefix" --scratch "$scratch" --binary "$binary"
```

On Windows the relative binary path is
`node_modules/@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc/bin/codex.exe`.
The runner uses fresh homes, a local marketplace, two native plugins and
the loopback Responses model. Hook trust is bypassed for these synthetic
packages in the scratch project. The playback helper disables account
skills in the temporary config; on Windows the profile itself can still
be read. The Linux runs had only loopback up.

### Observation and consequence

Each plugin installs one native `UserPromptSubmit` hook. Each writes a
random context marker, except on a prompt naming it as the blocker.
Then it returns `decision: "block"` and its sibling writes a marker
reserved for that denial. Neither denied-turn marker is in the prompts.
Both hooks ran on all five submissions in the same session:

| Step | Model requests | Denied-turn markers in developer messages |
| --- | ---: | --- |
| New session | 1 | None; both normal contexts arrived |
| A blocks | 0 | — |
| Resume with a new prompt | 1 | B's context from the preceding denial |
| B blocks | 0 | — |
| Resume with another prompt | 1 | A's and B's contexts from the denials |

All five `exec` processes exited 0. Neither denied prompt reached the
model. The verifier checks the marker in the actual request input, not
local history or CLI output. The hook environment included `PLUGIN_ROOT`
matching each installed directory and distinct `PLUGIN_DATA` paths;
the process directory was the project. No install update or MCP sharing
was exercised.

An independent native registration per plugin cannot implement this
portable guarantee on the tested route. Combining commands *inside*
each plugin still leaves the other plugin's context outside its control.
This is a counterexample to that translation, not a claim about every
possible integration or about Codex's own native contract.

## Can a native Codex plugin host SessionStart?

**Live probe, 2026-12-19.** On Codex CLI 0.179.0 and 0.180.0-alpha.8,
Windows and Linux x64, the native hook gets enough information to
distinguish startup from resume. The hook and a native stdio server in
the same installation do **not** get the same state bindings.

### Reproduce the session controls

Use the `prefix`, `binary` and `scratch` from the Codex prompt drive above.
Run both arms separately. Each uses a fresh Codex home, drops inherited
`PLUGIN_ROOT` and `PLUGIN_DATA`, and serves Responses on loopback.

```sh
node --experimental-strip-types .capture/agent-plugins-boundaries/codex.mjs --prefix "$prefix" --binary "$binary" --scratch "$scratch" --sessions hooks
node --experimental-strip-types .capture/agent-plugins-boundaries/codex.mjs --prefix "$prefix" --binary "$binary" --scratch "$scratch" --sessions mcp
```

Install `state@instance-a` and `state@instance-b` together. Both packages
are named `state`. Each `SessionStart` generates a fresh context token, so
replayed history cannot stand in for a new result. The second arm adds a
native `.mcp.json` stdio server per package with `cwd: "."`, no Hooknostic
launcher and a literal `${PLUGIN_DATA}` argument. The runner saves the
raw inputs and model requests in its printed run folder.

| Step | What the hooks saw | What reached the first model request |
| --- | --- | --- |
| New `exec` | `startup` with one common session id | Both tokens as developer messages |
| Resume by id | `resume` with that same id | Both fresh tokens |
| Reinstall A at 1.0.1, new `exec` with delegation | `startup` with a new id; both plugins saw `SubagentStart` and `SubagentStop`, no extra `SessionStart` | Both startup tokens |
| New `exec`, A writes valid context then exits 1 | Both saw `startup` | Only B's token; A's was absent from the entire input |

The model asks `spawn_agent` for a nested task. It calls `wait_agent`
with the returned id and verifies the child's answer via the tool result.
The native hooks in both plugins carry the same child id as that result.
See the [captured inputs](../../fixtures/codex/0.148/README.md).

### Installation state

- Native hook process directory and event `cwd`: the project.
  `PLUGIN_ROOT` matched each hook script's installed directory. Only A's
  root changed after reinstalling it from its updated marketplace source.
- The two hooks received different absolute `PLUGIN_DATA` paths under
  the isolated home. **Neither directory existed** when the first hooks
  ran. Each hook created its directory and wrote its own random marker.
  Both paths and marker contents survived resume and the update.
- The two stdio processes ran in the corresponding install roots but
  received neither reserved variable. Their argument stayed literal.
  [The current launcher](../../packages/core/src/mcp-launcher.ts) falls
  back to a directory keyed by plugin name when it has no inherited
  binding. That key alone cannot distinguish these installations.

A candidate bridge for [§7.3.4](https://github.com/agentplugins/agent-plugins-spec/blob/v1.1.0/spec/1.1.0.md#734-sessionstart)
would run only on root startup here, create the supplied directory before
launching a child and switch its working directory to the plugin root
while preserving the event's `cwd`. Packages with stdio servers still
need a common per-installation binding under [§9.1](https://github.com/agentplugins/agent-plugins-spec/blob/v1.1.0/spec/1.1.0.md#91-subprocess-environment).
These are native controls. They do not test portable child limits, the
interactive UI, other session sources or other marketplace routes.

### Translated packages

Can one native registration host a relocated package without running it
again on resume, losing successful siblings or sharing state by name?
Use the same scratch prefix, native binary and project isolation as in
the session controls above, from the repository root:

```sh
pnpm run bundle
node --experimental-strip-types .capture/agent-plugins-boundaries/codex.mjs --prefix "$prefix" --binary "$binary" --scratch "$scratch" --sessions bridge
node --experimental-strip-types .capture/agent-plugins-boundaries/codex.mjs --prefix "$prefix" --binary "$binary" --scratch "$scratch" --sessions sizes
```

Live probes, 2026-12-19, Codex CLI 0.179.0 and 0.180.0-alpha.8,
Windows and Linux x64, `codex exec` and local marketplaces. Linux used
a loopback-only network namespace. No interactive or remote installation
claim. On Windows a Git process occasionally held the test pipes after
Codex exited; the incomplete drive was rerun in a fresh directory. The
shared probe now disables Git HTTPS in its scratch gitconfig to keep the
unrelated catalog refresh out of these local marketplace checks.

`bridge` creates two same-name packages. Each starts with seven commands
and a TypeScript entry with two handlers. The production CLI exports
them, then builds a native package from the relocated export alone in
a directory with no SDK. The nested `portable/hooks.json` matched the
export, with eight commands. There was one outer registration per plugin.

- In each new session, fourteen script records shared the same three-field
  input. Each script read its own `plugin.json` from the nested root.
  Both reserved arguments matched the environment. Quotes, a shell
  metacharacter, an unknown placeholder and Unicode arrived literally.
- In each installation, both repeated successful commands, the one
  writing 300,000 stderr bytes and the ordered TypeScript pair contributed
  once to the first request. The tokens of the invalid double reply,
  nonzero exit, 30-second sleeper and combined output overflow were absent.
- Resume added no records. After updating A, only A changed roots. Its
  new version and B's old one ran, both reading their original, distinct
  state. The nested task completed; no extra start ran. `verifyBridge`
  checks `new.json`, `resume.json` and `updated.json` against those controls.
  The offline playback lane uses the same drive.

`sizes` builds a separate, versionless plugin with a 17 MiB output
limit. It submits one context per new session with random start, middle
and end markers and 4 KiB, 16 KiB, 1 MiB, 8 MiB or 16 MiB of padding.
At 4 KiB the first developer message containing the marker carried the
entire text. In all four larger cases it contained the start and end,
omitted the middle and named a file under the scratch home. `verifySize`
compared the file with the complete expected text. All 16 files matched
across platforms and builds. These samples establish the client's
presentation behavior, not a cutoff or a guarantee of model visibility.

### Mixed native and translated hooks

Can a new TypeScript dispatcher keep its normal Codex lifecycle and protect
prompts in the same installation? Use the same prerequisites as `bridge`:

```sh
node --experimental-strip-types .capture/agent-plugins-boundaries/codex.mjs --prefix "$prefix" --binary "$binary" --scratch "$scratch" --sessions mixed
```

Live probes, 2026-12-19, Codex CLI 0.179.0 and 0.180.0-alpha.8 on Windows
and Linux x64. Same launch and installation conditions as `bridge`. The
second build now also has an SDK and a new entry. A starts with two
`session.start` hooks, B with a `prompt.before` guard. The update adds a
prompt guard to A. `verifyCompanion` checks the native calls and effects;
`verifyBridge` checks the portable calls from the same turns.

- On startup A contributed one ordered pair of contexts, B one prompt
  context. Resume ran those same native hooks but no portable command.
  Each native call identified Codex and read the installed version from
  the same `portable/` directory as the corresponding child processes.
- After the update both guards saw the root prompt and the delegated
  task, with the same session id and a child agent id on the latter.
  Only the child's request contained the child markers. The parent
  completed its wait. No extra start ran.
- A denied a fresh prompt and B denied a resumed prompt. Both guards
  ran each time. Neither turn made a model request. The two bridges
  still launched their scripts on the fresh turn only.
- In release 1.0.2 the drive replaced A's native dispatcher with a
  process that exits 1. Both bridges still ran and B received the
  prompt. With `onHookError: "block"`, no model request was made.
  This tests a native prompt guard, not translation of `UserPromptSubmit`.

## Does a Codex project Stop see its own continuation?

**Live probe, 2026-12-20.** Codex CLI 0.175.0 and 0.177.4, Linux x64
with only loopback up. Use the [Codex setup above](#can-two-native-codex-plugins-implement-portable-prompt-denial)
for each build, adding `--sessions stop-flag`. This control uses a
project `.codex/hooks.json`, without a marketplace or a generated shim.

On both builds a single scripted text answer and an abstaining hook
produced one request and one `Stop` with `stop_hook_active: false`.
In a fresh session the same hook returned `decision: "block"` once,
with a random token in the reason. Only the second of two requests
carried that token. The two `Stop` inputs carried `false`, then `true`.
The hook's own counter bounds the run independently of the flag.
Compare `baseline.json` and `prevent.json` in the scratch directory.

## Can Codex combine Stop requests?

Native controls for [§7.3.8](https://github.com/agentplugins/agent-plugins-spec/blob/v1.1.0/spec/1.1.0.md#738-stop).
Use the same scratch prefix and binary as the session drives:

```sh
node --experimental-strip-types .capture/agent-plugins-boundaries/codex.mjs --prefix "$prefix" --binary "$binary" --scratch "$scratch" --sessions stop
```

**Live probe, 2026-12-19.** Codex CLI 0.179.0 and 0.180.0-alpha.8,
Windows and Linux x64, headless `exec` with two same-name installations
from separate local marketplaces. Linux had only loopback up. Both
plugins initially register only a native `Stop` command. Each reads a
scratch counter of its own, independent of the client's continuation
flag. [The verifier](codex-stop.mjs) checks each hook input and the
model requests themselves. With distinct reasons it checks the first
request to contain each token; with identical reasons it checks only
the new message, so history cannot satisfy the assertion.

- `many`: both plugins requested 12 consecutive continuations. There
  were 13 model requests. Each follow-up received **both** new reasons,
  including whitespace inside a pair of brackets. All 26 hook calls
  shared the session and turn ids. Each plugin saw `stop_hook_active`
  false, then true 12 times.
- `same`: both plugins returned `hooknostic: continue working` at every
  stop for 64 rounds. The model always answered `complete`. Each of the
  64 follow-ups carried two copies of the instruction. It was the
  **probe** that stopped requesting more work. A repeating handler
  cannot rely on Codex catching this loop. A higher limit is unmeasured.
- `resume`: a new external prompt on the same session reset the flag
  to false. A wrote a reason and exited 1. Only B's reason reached
  the next request. Both hooks then saw true. `failed`: both exited 1
  after writing their decisions; there was no second request.
- `empty`: the model returned empty text. `Stop` ran with
  `last_assistant_message: null`. Both reasons reached one follow-up,
  which answered `done`. The [two inputs](../../fixtures/codex/0.148/README.md)
  are captured from A on Windows. Requiring response text would skip a
  real boundary.
- `blank`: Codex rejected both nonempty whitespace-only reasons, including
  U+0085. `wrapped`: enclosing that content between bracket lines preserved
  it twice in one follow-up. `literal`: Codex escaped the angle brackets
  of `</hook_prompt>` as `&lt;/hook_prompt&gt;` in the model request.
  CRLF, tab, NUL, emoji and U+0085 survived inside the framing.
  `large`: both reasons with 60,000 bytes of padding reached the client.
  Each resulting preview named a file whose text matched the full reason.
- `fault`: an intentional HTTP 400 ended the process with exit 1 and no
  stop. `interrupt` (Linux only): the server sent SIGINT to the running
  client while its first request was pending. Codex reported `turn
  interrupted`, exited 1 and ran no stop.
- `nested`: after an update added native session, prompt and subagent
  registrations, the continuation delegated work and waited for the
  child's reply. Each plugin saw just the original and delegated prompt,
  a separate `SubagentStop` with the child's id and false flag, then a
  second root `Stop` with true. Neither the continuation reasons nor
  the child's completion triggered an extra root prompt or stop.

These are native `decision: "block"` controls. They do not establish
delivery of a portable `Stop` command or a continuation budget for one.

### Translated Stop

Can two installed exports independently run every `Stop` command but
request just one follow-up, including when only one installation asked
for it? Use the same prefixes and isolation as the session drives:

```sh
pnpm run bundle
node --experimental-strip-types .capture/agent-plugins-boundaries/codex.mjs --prefix "$prefix" --binary "$binary" --scratch "$scratch" --sessions stop-bridge
node --experimental-strip-types .capture/agent-plugins-boundaries/codex.mjs --prefix "$prefix" --binary "$binary" --scratch "$scratch" --sessions stop-mixed
```

**Live probes, 2026-12-19.** Codex CLI 0.179.0 and 0.180.0-alpha.8,
Windows and Linux x64, `exec` and local marketplaces. Linux used a
loopback-only network namespace. [The drive](codex-stop-bridge.mjs)
builds two same-name 1.1 packages with eight authored commands and an
exported TypeScript `turn.stop` group each, moves the exports and runs
the production compiler again. A starts with just `Stop`; B also has
`SessionStart`. Updating A adds `SessionStart` and changes the installed
root but preserves its private data. Both drives run in offline playback.

- `new`: an empty response triggered both sets of nine commands. Both
  occurrences of a repeated command, a whitespace-only reason and the
  exported group's reason from each installation appeared once in the
  same next request. Both groups then wrote a new token in their own data
  directory and requested continuation again. All 18 commands saw true.
  There was no third request. The headless client did not display the
  shim's stderr notice about the limit.
- `resume`: the same session received new input. Neither portable start
  ran. Both installations saw false and only B requested continuation.
  Both then saw true and ran again. The second request carried only B's
  new reasons; the verifier checks the new message separately from history.
- `failed`: each installation had commands which wrote replies and then
  exited 1, timed out or overflowed the combined byte budget, plus a double
  JSON reply. The others abstained. There was one model request.
- `updated`: the follow-up delegated work. The child completed and the
  parent waited. There was no portable stop for the child or during the
  wait. All commands saw true on the parent's second response. The
  [recorder](stop-command.mjs) checks the installed manifest; the
  verifier compares session, cwd, installation bindings and all wire fields
  on each call, including those inside the generated group.
- `stop-mixed` repeats these turns with the native dispatcher from the
  mixed start drive. Only actual submissions triggered native prompt
  hooks. The child's context stayed in its own request. A denied prompt
  after the update ran both starts but made no model request and produced
  no `Stop`. A [separate drive](#native-and-translated-stop-in-one-package)
  adds native `turn.stop`.

## Can Codex translate tool events?

Use the [Codex setup above](#can-two-native-codex-plugins-implement-portable-prompt-denial):

```sh
node --experimental-strip-types .capture/agent-plugins-boundaries/codex.mjs --prefix "$prefix" --binary "$binary" --scratch "$scratch" --sessions tools
```

**Live probes, 2026-12-19.** Codex CLI 0.179.0 and 0.180.0-alpha.8,
Windows and Linux x64, `exec` and `exec resume`. Linux had loopback
only. The [drive](codex-tools.mjs) installs a [recorder](codex-tools-hook.mjs)
from each of two local marketplaces. The loopback model scripts the
calls and ids. As in the playback lane, the fixed scratch commands run
with `approval_policy="never"` and `sandbox_mode="danger-full-access"`.
These runs test hook decisions, not discretionary approval or sandbox
behavior. Each run made 30 model requests and recorded 60 invocations.

- **Which command was checked?** In `rewrite-a` and `rewrite-b`, one
  plugin returned `allow` with `updatedInput`. Both plugins got one
  `PreToolUse` each for the **original** `Bash` command. Only the replacement
  created its marker. Both `PostToolUse` inputs described the replacement,
  and its output reached the model. Swapping the plugins did not give the
  observer a chance to deny the final input.
- **Did denial work?** In `deny` and both `contest` cases the model got
  the denying plugin's reason, neither marker existed and there was no
  `PostToolUse`. In the contests the other plugin had returned a rewrite.
- **Which failures reached the hooks?** A nonzero shell exit produced
  `PostToolUse` with the marker text. A successful `view_image` gave both
  hooks an array containing the PNG as `application/octet-stream`; the
  model got the same bytes as `image/png`. With an absent file the same
  tool still reached both pre hooks and returned a `function_call_output`
  error naming the path to the model, but neither post hook ran. Where a
  post hook ran, its fresh context token was present in the first request
  continuing from that result, in the right agent.
- **Is the id unique within the session?** `new` and `resume` executed
  different marker commands with the same model id. Both pre/post pairs
  kept that id in the same session. `distinct` and `shared` repeat the
  question across agents. The parent spawned a child and waited for it.
  The child's first request did not contain the parent call id. When the
  child model independently used it for `echo child`, the child's call and
  the parent's `spawn_agent` shared both `session_id` and `tool_use_id`.
  Distinct model ids stayed distinct. The
  [retained inputs](../../fixtures/codex/0.148/README.md) include both
  post hooks from `shared` and the successful image read.

Independent native registrations cannot meet
[§7.3.6](https://github.com/agentplugins/agent-plugins-spec/blob/v1.1.0/spec/1.1.0.md#736-pretooluse)
after a sibling rewrite or cover the completed failure required by
[§7.3.7](https://github.com/agentplugins/agent-plugins-spec/blob/v1.1.0/spec/1.1.0.md#737-posttooluse).
Passing through `tool_use_id` would also break session uniqueness. Even
a different id scheme would leave both event gaps. Neither event qualifies
for the bridge.

### Which agent issued the call?

```sh
node --experimental-strip-types .capture/agent-plugins-boundaries/codex.mjs --prefix "$prefix" --binary "$binary" --scratch "$scratch" --sessions tool-ids
```

**Live probes, 2026-12-19.** The same delegated task with distinct ids,
one project registration per event and no marketplace, on Linux x64
(loopback only) with 0.148.0, 0.175.0, 0.177.4, 0.179.0 and 0.180.0-alpha.8.
The last two also ran on Windows x64. Each run made five requests and
recorded eight invocations. The `agent_id` on the child's `Bash` pre
and post events matched `SubagentStart`, `SubagentStop`, the spawn
result and the wait target. The parent's spawn and wait calls carried no
`agent_id`. All eight events shared the root session id.

The native decoder already copies this optional field to
`correlation.agentId`. These controls back its rating in each profile.
They do not give the portable protocol an agent id or make the native
call id unique.

## Which Claude Code installations run hooks?

**Live probes, 2026-12-19.** Claude Code 2.1.238 and 2.1.353, Windows
and Linux x64 (Ubuntu under WSL2), Node 24.20.0, headless `-p`. Does
installing an export run its commands? Could a native registration per
plugin reach every enabled installation and give each its own data?

### Reproduce the installation controls

Run `pnpm run bundle` at the workspace root. Use an empty absolute npm
prefix per build and a scratch directory outside the checkout:

```sh
npm install --prefix "$prefix" --ignore-scripts --no-save --package-lock=false @anthropic-ai/claude-code-linux-x64@2.1.353
node --experimental-strip-types .capture/agent-plugins-boundaries/claude.mjs --prefix "$prefix" --scratch "$scratch"
```

Repeat with 2.1.238. On Windows use `@anthropic-ai/claude-code-win32-x64`.
The [runner](claude.mjs) prints a new run folder. It uses a fresh
`CLAUDE_CONFIG_DIR` and project, user-scope installs from two local
marketplaces and a loopback model scripted to answer with text. Linux
had only loopback up. Keep `operations.json`, `captured/`, the per-turn
records and `installations.json` local. The [verifier](claude-verify.mjs)
compares `plugin list --json` with the actual invocations and checks
fresh context markers in the request **messages**. Every turn made one
agent request. The verifier ignores requests without tools.

### Direct delivery

The production CLI built a hook-only 1.1 export with a packaged Node
command on `SessionStart`, `UserPromptSubmit` and `Stop`. The runner
moved the directory, checked its declarations and invoked the script
once with a constructed start. The [script](claude-hook.mjs) writes
a record before parsing stdin. This self-check is separate from the
Claude sessions.

Neither build produced a portable invocation record, whether the export
was the only test plugin or ran alongside native controls. This held
with `--plugin-dir` and after `plugin install portable@tests` succeeded
and the list showed it enabled. That establishes the missing execution,
not the stage at which the client lost it.

### Native registration and state

Each native plugin had its own script filename, the same three events in
`hooks/hooks.json` and a distinct per-invocation token. The native process
ran in the project. The `CLAUDE_PLUGIN_ROOT` and `CLAUDE_PLUGIN_DATA`
environment values matched the corresponding expanded arguments. The
root was the local source directory. The data directory existed before
the hook wrote its first marker.

- **Two source directories, one name.** In separate `--plugin-dir`
  sessions the two `harbor` plugins both used `plugins/data/harbor-inline`
  under the config directory. The second read the first's marker.
- **Two marketplaces, one name.** After installing `harbor@tests` and
  then `harbor@lab-tests`, the client listed both as enabled. Only
  `harbor@tests` recorded the three events, on startup and resume. The
  distinct `control@tests` ran beside it. Native `SessionStart` ran
  again on resume with `source: "resume"` and the same session id.
  Disabling just `harbor@tests` let `harbor@lab-tests` run all three
  hooks. Its data was distinct, and the updated plugin (1.0.0 → 1.1.0)
  read its original marker. This is the observed installation order;
  the probe does not infer a general precedence rule.
- **Two names, one data path.** On 2.1.238 `harbor-lab@tests` installed
  alongside `harbor@lab-tests`. Both ran and the former read the latter's
  marker in `plugins/data/harbor-lab-tests`. On 2.1.353 installation
  failed with an explicit shared-data diagnostic. The existing plugin
  and the control kept running. Each platform recorded 39 native
  invocations on 2.1.238 and 36 on 2.1.353.

A bridge inside a plugin cannot run handlers for an enabled installation
that receives no callback ([§7.3.3](https://github.com/agentplugins/agent-plugins-spec/blob/v1.1.0/spec/1.1.0.md#733-command-execution-and-results)).
Nor does a writable directory alone establish the
[per-installation state contract](https://github.com/agentplugins/agent-plugins-spec/blob/v1.1.0/spec/1.1.0.md#91-subprocess-environment).
The newer installer's refusal addresses the tested data-path conflict,
not the missing callbacks. These controls qualify no portable route.

## Translated Claude SessionStart

**Live probes, 2026-12-19.** Claude Code 2.1.353, Windows and Linux x64
(Ubuntu under WSL2), Node 24.20.0. Can two uniquely named marketplace
plugins each run a complete 1.1 export before the first root request?
Which native starts represent new sessions?

Use the [installation setup](#reproduce-the-installation-controls) above:

```sh
node --experimental-strip-types .capture/agent-plugins-boundaries/claude.mjs --prefix "$prefix" --scratch "$scratch" --bridge
node --experimental-strip-types .capture/agent-plugins-boundaries/claude.mjs --prefix "$prefix" --scratch "$scratch" --sizes
```

The [driver](claude-bridge.mjs) and offline playback share the same
[isolated launch](claude-probe.mjs) and scripted model. Each capture
uses its own config directory. Keep the raw requests and records local.
Linux had only loopback up.

### Native controls

Before translating, we installed `harbor@tests` and `control@tests` as in
the installation controls, both with the same relative recorder path.
Both ran. Starting with a fresh `claude -p` session, we passed its id
to `--resume` and then separately to `--resume … --fork-session`. On
both hosts native stdin had `source: "startup"` on the first turn,
`"resume"` with the original id, and `"fork"` with a new id and transcript.
The returned session id agreed with stdin each time. See the Windows
[resume](../../fixtures/claude/2.1/session-start-resume.input.json) and
[fork](../../fixtures/claude/2.1/session-start-fork.input.json) payloads.
Delegation through `Agent` did not add a start. A delayed context from
one plugin reached the initial request alongside the other's immediate
context, including after a 6.1 s delay under a 10 s native timeout.

### Generated packages

`--bridge` uses the [same standalone input](session-package.mjs) as
the Codex test, with distinct plugin names. The production CLI combines
seven authored commands and one generated group of two TypeScript hooks.
It then builds the relocated export in a second project without an entry
or SDK, with `hookBridge: { assumeUniquePluginName: true }`. The driver
copies each result into a local marketplace whose path contains a space.
Each outer `hooks/hooks.json` uses the same relative exec-form command.
The nested `portable/hooks.json` still matches the standalone export.

- Startup, fork and a new session after updating `harbor` each recorded
  14 authored invocations. Same-id resume recorded zero. The last session
  made three agent requests: root, delegated task, root with matching tool
  result. No additional start accompanied that task.
- Each invocation got only `hook_event_name`, `session_id` and project
  `cwd`. The child ran in its installed `portable/` directory. Both
  reserved arguments matched their environment values. A literal argument
  with quotes, spaces, shell punctuation, an unknown placeholder and an
  emoji arrived intact. Both installations read their own original data
  markers after the fork and update.
- The first root request contained the two successful duplicate commands'
  distinct tokens, the token from a command writing 300,000 stderr bytes
  and the two TypeScript contributions in order, once per installation.
  The fork also included old messages, so the verifier checks the new
  context. No token from a double JSON reply, exit 1, timeout after writing
  a reply or combined-output overflow reached any request.
- `--sizes` uses a separate one-command package with a 17 MiB limit.
  Claude included the entire value with 4 KiB of padding. At 16 KiB,
  1 MiB, 8 MiB and 16 MiB it included a preview and path. Each referenced
  file under the run folder matched the entire returned string byte for
  byte. These are samples, not an inferred threshold.

This qualifies only `SessionStart` under the [installation
assumption](../../docs/decisions/0057-agent-plugins-installation-assumption.md).
The tests cover headless `-p` with user-scope installs from a local
marketplace. They do not establish interactive behavior, copied installs,
other events or a separate native dispatcher.

## Does Claude wait for both prompt hooks?

**Live probes, 2026-12-20.** Claude Code 2.1.353, Windows and Linux x64
(Ubuntu under WSL2), Node 24.20.0. Use the [installation setup](#reproduce-the-installation-controls)
and the same loopback model, with only loopback up on Linux:

```sh
node --experimental-strip-types .capture/agent-plugins-boundaries/claude.mjs --prefix "$prefix" --scratch "$scratch" --prompts
```

The [driver](claude-prompts.mjs) installs `harbor@tests` and
`control@tests` at user scope. Each registers the same relative path
for a native `UserPromptSubmit` hook, with a ten-second timeout. Each
[recorder](claude-prompt-hook.mjs) writes a separate entry marker with
stdin and a random token. One waits two seconds. The other must see the
slow one's entry marker before replying. Each writes a completion marker
immediately before replying. The markers coordinate this experiment only.
The verifier reads completions after a final slow control so a detached
process still has time to write. Keep `prompts.json` and the markers local.

On each host, one `claude -p` session and twelve same-id resumes gave
26 entries and 22 completions. Both plugins received the same submitted
text, session id and project directory each time.

- Five allowed submissions each made one agent request with both new
  tokens. Eight denials made no model requests and returned the denying
  token to the caller. No denied prompt or either of its tokens reached
  a later request.
- Both hooks reached their completion marker on allow and when the slow
  one denied. When the fast one denied, the slow one **never reached its
  marker**. This held in both directions, with both JSON `decision: "block"`
  and exit 2 with the reason on stderr.

This tests independent native registrations, not direct portable hooks.
An interrupted command host cannot guarantee starting a second wave of
portable commands. [§7.3.3](https://github.com/agentplugins/agent-plugins-spec/blob/v1.1.0/spec/1.1.0.md#733-command-execution-and-results)
requires invoking every applicable handler across enabled plugins, even
when a sibling has already denied the request. Unique plugin names alone
therefore do not qualify this translation.

## Translated Claude Stop

**Live probes, 2026-12-20.** Claude Code 2.1.353, Windows and Linux x64
(Ubuntu under WSL2), Node 24.20.0. Use the [installation setup](#reproduce-the-installation-controls)
with a fresh user configuration and a loopback model. Linux had only
loopback up.

```sh
node --experimental-strip-types .capture/agent-plugins-boundaries/claude.mjs --prefix "$prefix" --scratch "$scratch" --stop
```

### Native Stop controls

We first installed two uniquely named native plugins, `harbor@tests` and
`control@tests`, in a local marketplace. Both recorded `Stop` stdin and
returned JSON `decision: "block"` with distinct random reasons only
when `stop_hook_active` was false. Their reasons reached one next agent
request, even with one reply delayed by two seconds. Both then saw
`true`. Either plugin alone could request the continuation. The other's
flag still changed. An external request on same-id resume reset it.

The loopback model sent two empty text responses and then `done`.
Claude made a second request before either stop hook ran. After the
second empty response the hooks ran without `last_assistant_message`.
Both reasons reached request three. Compare the captured Windows
[empty](../../fixtures/claude/2.1/stop-empty.input.json) and
[continued](../../fixtures/claude/2.1/stop-continued.input.json) inputs.
Both plugins received identical input at each boundary. Neither the
session id nor the prompt id changed between them.

Both plugins' identical bracketed reasons, including duplicate lines
and a whitespace-only contribution, reached the follow-up. With
1,048,000 bytes of padding in one reason, Claude sent a preview and a
path. The file contained the entire reason byte for byte on both hosts.
This is a sample of client context management, not a size guarantee.

### Installed exports

The [driver](claude-stop-bridge.mjs) and offline playback build the
[same portable inputs](stop-package.mjs) as the Codex `Stop` tests.
Each plugin has eight authored commands and one exported TypeScript
group. The production CLI builds the relocated exports without an entry
or SDK in the second project. Only `control` has `SessionStart` until
`harbor` updates. The native wrapper runs `Stop` in both. We checked
both installations, the package roots, child working directories,
per-installation saved state and exact portable inputs. Keep `stop.json`
and the per-turn records local.

- New session: 37 records, including one start and both groups of nine
  commands per plugin, once with each flag. After the two empty responses
  the third request carried both plugins' reasons.
- Resume: 36 records, no new start. Only `control` asked on the initial
  response. Both plugins saw `true` after the follow-up. On each
  continuation both TypeScript groups wrote markers and asked again;
  no additional request followed. The verifier checks the new feedback
  message, not the earlier reasons retained in the transcript.
- Failures only: 19 records, one model request. No contribution from
  double JSON, exit 1, combined-output overflow or a reply followed by
  a timeout. Neither silence nor failure requested a continuation.
- HTTP 400 on both hosts and SIGINT during a Linux model request: the
  start marker reached the model endpoint in each case. No stop ran.
- After updating `harbor`: 38 records, two starts. The follow-up called
  `Agent`. The verifier checks the child request and matching successful
  tool result. No extra stop ran for the child or while awaiting the tool;
  the next root stop still carried `true`.

These observations qualify `Stop` under the [same installation
condition](../../docs/decisions/0057-agent-plugins-installation-assumption.md)
as `SessionStart`, with [one follow-up per chain](../../docs/decisions/0056-agent-plugins-stop-bridge.md).

## Native hooks alongside Claude translation

**Live probes, 2026-12-20.** Claude Code 2.1.353 on Windows and Linux
x64 (Ubuntu under WSL2), Node 24.20.0, user-scope local marketplace,
`claude -p`. Use the [installation setup](#reproduce-the-installation-controls).
Linux had only loopback up.

```sh
node --experimental-strip-types .capture/agent-plugins-boundaries/claude.mjs --prefix "$prefix" --scratch "$scratch" --bridge --mixed
node --experimental-strip-types .capture/agent-plugins-boundaries/claude.mjs --prefix "$prefix" --scratch "$scratch" --stop --mixed
```

Can a second project add its own TypeScript hooks to a relocated export?
In the initial controls two plugins each registered two exec-form Node
commands in one `SessionStart` group. Both immediate native tokens and
both delayed portable tokens reached the first request. Removing one
native runtime blocked the prompt under `onFailure: "block"`. The
other runtime and both translated starts still ran.

The two drives and offline playback use the production compiler for
both builds. The second project gets its own SDK and the [same native
entry](native-entry.mjs) as the Codex control. `harbor` starts with two
ordered `session.start` hooks. `control` has a `prompt.before` guard.
Updating `harbor` adds its own prompt guard. Both plugins use the same
relative paths, `runtime/hooknostic.mjs` for the native dispatcher and
`runtime/bridge.mjs` for the command host. The [verifier](claude-mixed.mjs)
checks the native events, installed `portable/` roots, manifest versions
and actual model requests before replaying the portable checks above.

- With translated `SessionStart`, startup and fork each recorded 14
  authored starts plus two native calls. Resume recorded only the two
  native calls. After update, both guards saw the external submission
  and contributed context alongside the ordered native start context
  and the independent portable contexts. Delegation added no hook calls.
- With translated `Stop`, `harbor` initially had only portable `Stop`,
  `control` both portable events. The update added a portable start to
  `harbor`. All 126 stop invocations passed the same checks as without
  native hooks. Neither the combined continuation reasons nor the
  delegated task ran another prompt guard.
- On both drives, `control` denied a resumed prompt and `harbor` denied
  a fresh one. The submitter got the denying guard's token. Replacing
  just `harbor`'s native dispatcher with an exit-1 program produced an
  explicit `onFailure` block. No model requests or stops occurred in
  any of these cases. Every selected portable start ran on the new
  sessions. As in the [prompt controls](#does-claude-wait-for-both-prompt-hooks),
  a sibling native guard may be interrupted on denial.

This qualifies native `session.start` and `prompt.before` alongside the
two translated events under the existing installation assumption. It
does not qualify portable `UserPromptSubmit`.

## Native and translated Stop in one package

**Live probes, 2026-12-20.** Codex CLI 0.179.0 and 0.180.0-alpha.8
(`codex exec`), Claude Code 2.1.353 (`claude -p`), Windows and Linux
x64 (Ubuntu under WSL2), Node 24.20.0. Linux had only loopback up.
Use the [Codex](#reproduce-the-session-controls) or [Claude](#reproduce-the-installation-controls)
setup with a fresh home and the appropriate client prefix.

```sh
pnpm run bundle
node --experimental-strip-types .capture/agent-plugins-boundaries/codex.mjs --prefix "$prefix" --binary "$binary" --scratch "$scratch" --sessions companions
node --experimental-strip-types .capture/agent-plugins-boundaries/claude.mjs --prefix "$prefix" --scratch "$scratch" --companions
```

Does sharing the native `Stop` group with the command host change who
can request a continuation? Initial controls put separately compiled
dispatchers and bridges in the same native group. Both ran on each
root response. A native hook could ask again when the host could not.

The [production drive](companions.mjs) builds and installs three plugins
from one local marketplace (`user` scope on Claude). Each has a native
TypeScript entry with `session.start`, `prompt.before` and `turn.stop`.
One translates only `SessionStart`, one only `Stop` and one translates
both. Native decisions depend on the scripted response text, independently
of `stop_hook_active`. Both portable commands request continuation on
active responses, writing fresh tokens to their data directories so the
verifier can distinguish suppression from a command that never asked.

All six runs recorded 106 invocations each over 12 model requests:

- `portable`: only the two translated commands asked on the first response.
  All five stop handlers saw false, then true.
- `together`: the three native reasons and two portable reasons reached
  one follow-up. Neither the starts nor the prompts ran again.
- `again`: all five asked twice. Only the three new native reasons reached
  the third request. All five handlers saw true on the last response.
  The verifier checks the newest feedback separately from transcript
  history and Claude's additional copy in a user message.
- `native`: initially only native hooks asked. Both translated commands
  still saw true on the follow-up. Their reasons did not extend the chain.
- `reset`: an external submission resumed that session. Native starts
  ran, portable starts did not. The first stop had false again and the
  two portable reasons reached the follow-up.
- `failed`: native handlers threw under `onHookError: "block"` and
  portable commands exited 1. The client made only one request.

These checks qualify the three native events separately for each
translated event. [ADR-0056](../../docs/decisions/0056-agent-plugins-stop-bridge.md)
limits requests from the command host. A native handler that asks on
every response cannot rely on that limit to terminate its own loop.

## Can Claude translate tool events?

**Live probes, 2026-12-20.** Claude Code 2.1.238 and 2.1.353 on Windows
and Linux x64 (Ubuntu under WSL2), Node 24.20.0. Use the
[installation setup](#reproduce-the-installation-controls) for each
build. Linux had only loopback up.

```sh
node --experimental-strip-types .capture/agent-plugins-boundaries/claude.mjs --prefix "$prefix" --scratch "$scratch" --tools
```

The [driver](claude-tools.mjs) installs two uniquely named plugins in
one local marketplace at user scope. Both register the same
[recorder](claude-tools-hook.mjs) for `PreToolUse`, `PostToolUse`,
`PostToolUseFailure`, `SubagentStart` and `SubagentStop`. The loopback
model scripts the `Agent` and `Read` calls and chooses their ids.
Each run produced 62 native hook records in ten `claude -p` sessions
with 26 agent requests, excluding auxiliary requests. Keep `tools.json`
and the raw per-session records local.

- **Input.** Two text files have different random contents. In `inputA`
  and `inputB` one plugin returned `updatedInput` pointing at the second
  file. Each plugin received one pre hook for the original path. Both
  post hooks identified the second file and its contents, and the model
  received that text. Neither plugin could inspect the changed path
  before execution. In `original` the first file's text reached the
  model. In `deny` the model received the denial reason instead, with
  neither a success nor a failure hook.
- **Result.** In `outputA` and `outputB` both post hooks received the
  first file's original text. One returned `updatedToolOutput` with a
  third value. The model received that value instead. Swapping which
  plugin supplied the replacement did not let its sibling see it.
  Missing files did reach both `PostToolUseFailure` hooks on root and
  delegated reads. Their error text reached the model. Both post hooks'
  context tokens reached the first request continuing the relevant agent
  on success and on failure.
- **Correlation.** The parent waited for `Agent` while the child called
  `Read`. Its first request contained no parent call id. In `distinct`
  both calls retained their different model ids. In `shared` they had
  the same `session_id`, `prompt_id` and `tool_use_id`. Only the child
  call carried `agent_id`, matching `SubagentStart`, `SubagentStop`,
  the parent tool response and the model-visible hand-back. The child
  failure in `childError` also carried its agent's id. See the
  [retained inputs](../../fixtures/claude/2.1/README.md).

An independent pre hook misses the final input required by
[§7.3.6](https://github.com/agentplugins/agent-plugins-spec/blob/v1.1.0/spec/1.1.0.md#736-pretooluse).
An independent post hook cannot see a sibling's replacement for the
[completed result](https://github.com/agentplugins/agent-plugins-spec/blob/v1.1.0/spec/1.1.0.md#737-posttooluse).
Passing through the native id would also violate session uniqueness.
Neither event qualifies for translation. The optional native
`correlation.agentId` identifies the delegated agent; it does not turn
`correlation.toolCallId` into a session-unique key.
