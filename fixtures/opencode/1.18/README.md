# OpenCode 1.18 fixtures

OpenCode plugins receive native **callback invocations** in-process, not JSON
on stdin. Fixtures therefore use the adapter's invocation envelope:

```json
{ "hook": "<callback name>", "directory": "<project dir>", "input": { … }, "output": { … } }
```

`input`/`output` shapes are taken verbatim from the published
`@opencode-ai/plugin@1.18.19` `Hooks` type definitions (dist/index.d.ts,
inspected 2026-08-20) and validated against opencode 1.18.18 by the live smoke
test. `*.canonical.json` omits `raw` (tests splice `raw: input-envelope` back
in). `*.output.json` files hold the expected `planOpenCodeApplication` result
(throw/mutation plan), since native application is object mutation rather than
a serialized response.

The canonicals are decoded for the recommended range, so the captured
`chat.message` ones (`chat-message`, 1.18.33, and
`chat-message-without-message-id`, 1.18.32) carry `input.model`'s `modelID`
and `providerID` as `model.id` and `model.provider` (ADR-0049).
`system-transform`'s `input.model` is type-derived, so `model.request.before`
is not rated and its canonical carries none.

**One redaction.** The capturing machine's Windows account name is replaced with
`user` throughout — in the envelope's `directory` and in the `cwd` derived from
it. Nothing else was altered: these stay Windows paths with their real drive
letter, backslash escaping, and structure, because that shape is itself evidence
about what the harness sends.

**`system-transform.*` is constructed, not captured.** The paragraph above does not
describe it, so state the difference plainly. Its probe
(`.capture/opencode-context-channel`, opencode 1.18.30) tees a *summary* of each
invocation — callback name, call index, session id, `Object.keys(output)`, and
`output.system` length before and after — rather than the whole envelope, so no
verbatim record of this callback exists to promote into a fixture.

| Field | Provenance |
| --- | --- |
| `hook` | observed (live-probe, 1.18.30) |
| `input.sessionID` | observed present; **declared optional** in the typings |
| `output` having exactly the one key `system` | observed (`Object.keys(output)`) |
| `output.system` being a non-empty `string[]` the harness owns | observed (length 1 before the push, 2 after) |
| `directory` | **constructed** — the conventional fixture path, not a redacted real one |
| `input.model` | **constructed** — type-derived from the `Model` parameter; its contents were never recorded |
| `output.system[0]` text | **constructed** stand-in for the real base prompt, which was never recorded |
| `model-request-before-context.output.json` | **constructed** — an expected `planOpenCodeApplication` result, as every `*.output.json` here is |

So this fixture pins the decode and apply contract, which is what it is for. It is not
evidence about the harness: the live-probe record in
`packages/adapter-opencode/src/profile.ts` and the capture README carry that.

Ground truth notes (1.18.x):

- Local plugins load from `.opencode/plugin/` or `.opencode/plugins/`
  (any `*.ts`/`*.js`; default or named `Plugin`-typed export).
- `permission.ask(input: Permission, output: { status: "ask"|"deny"|"allow" })`
  is typed in the SDK but **never fires** on 1.18.x: the active Permission
  module publishes a `permission.asked` bus event instead of triggering the
  plugin hook (captured live on 1.18.25, `.capture/opencode-permission`;
  upstream anomalyco/opencode #7006, closed on 2026-10-01 with "The 1.x
  `permission.ask` hook still doesn't fire"). The `permission-ask.type-derived.json`
   fixture is
  therefore **type-derived** (callback envelope from the published Hooks type
  definitions), not captured; `permission-asked` is captured. Denial works
  via `client.postSessionIdPermissionsPermissionId { response: "reject" }`
  (captured live: API answers true, the command does not run, the turn
  halts) — the `permission-asked-deny.output.json` plan records it.
- `tool.execute.before` blocks by **throwing**; rewrites via `output.args`.
- `tool.execute.after` replaces output via `output.output` (string).
- `experimental.session.compacting` exposes `output.context: string[]` and
  `output.prompt` (full prompt replacement).
- Session lifecycle arrives via the generic `event` bus callback
  (`session.created` / `session.deleted` / `session.idle` /
  `session.compacted`); there are no subagent or tool-failure callbacks.

**`tool-{read,write,edit,apply-patch}-before.*` are captured.** Taken from a
real **opencode 1.18.31** session on Windows (2026-09-27) through the tee plugin
(`.capture/opencode-capture`) against the loopback playback model
(`.capture/file-tools`): `input` and `output` are the harness's own, the argument
*values* are scripted, and `directory` is filled by the tee plugin (see below).
They pin the file tools' path key (`filePath`), and that
a GPT-like model id (`gpt-5-playback`) swaps `edit`/`write` for `apply_patch`,
whose `patchText` holds a Codex-grammar patch. Before this capture the adapter
split `apply_patch` as an MCP tool named `patch` on server `apply`.

**`chat-message`, `session-created`, `session-idle`, `tool-before` and
`tool-after` are captured**, replacing the type-derived envelopes described at
the top of this file. Taken from a real **opencode 1.18.33** session on Linux
(2026-09-29) in the harness-watch drift lane
(https://github.com/roryeckel/hooknostic/actions/runs/36504071099, playback
transport) and promoted with `.capture/harness-drift/promote-opencode-v1.mjs`:
`input` and `output` are the harness's own, the prompt and the bash command are
scripted, and the paths are the container's `/drift/opencode-v1` (no account
name to redact). What the live shape established against the typings:
`chat.message` input carries `model` rather than `agent`/`messageID`; bus
events carry `event.id`; the bash tool's schema offers no `description` arg;
`tool.execute.after` metadata carries `output`/`exit`/`truncated`. The
behaviour fixtures derived from the old envelopes (`tool-before-block`,
`tool-before-rewrite`, `tool-after-replace`, `session-idle-notify*`,
`session-idle-prevent`) keep the type-derived shape: they pin the decode and
apply contract, not harness shape.

**The envelope's `directory` is reconstructed in both captured sets above.**
The tee plugin (`.capture/opencode-capture/hooknostic-capture.js`) fills it from
its own `process.cwd()`, not from the harness, while the adapter shim uses the
plugin context's `directory`. When both sets were captured, the tee also
accepted an `HKN_CAPTURE_CWD` override, which has since been retired; the check
below holds either way. For every session promoted
here the tee value was checked against the harness's own record, the
`plugin-load.jsonl` row's `input.directory`, and they were identical, so the
derived `cwd` is correct. The field is still not a harness-reported value.

**Turn fields are captured (1.18.32).** `session-idle-with-messages` and
`chat-message-without-message-id` come from a real **opencode 1.18.32** session
on Windows (2026-09-28) over the loopback model (`.capture/opencode-turn-fields`).
The idle envelope is the bus callback's own; `session-idle-with-messages.enrichment.json`
holds what the shim hands the decoder beside it, the `data` of the
`client.session.messages` answer it reads at `session.idle` when a hook declares a
turn field (ADR-0027). It never enters `event.raw`. The capture showed `chat.message` input without `messageID`, so the
prompt's turn id is `output.message.id`, the id every assistant message of the
turn names as `parentID`. The 1.18.33 `chat-message` capture above agrees (its input carries no
`messageID`), and its canonical carries `turnId` from `output.message.id`.

**The stated shell is captured (1.18.34).** `tool-before-shell-cmd` and
`tool-before-shell-tcsh` come from real **opencode 1.18.34** sessions over the
loopback model (2026-10-10, `.capture/shell-dialects`): Windows with
`opencode.json` `shell: "cmd"`, and a Linux container with `SHELL` naming tcsh. The
`input` files are the `tool.execute.before` envelopes, argument values scripted.
Each `enrichment.json` holds what the shim hands the decoder beside the envelope
(ADR-0029): the shell name this adapter's parser read out of the `bash` tool's
description, as the `tool.definition` hook delivered it earlier in the same
session. That callback's input was `{ "toolID": "bash" }` and its output had the
keys `description` and `parameters`; the description is not kept here, and its
stating line is recorded per case in `.capture/shell-dialects/observations*.json`.
The name never enters `event.raw`. The interpreter that ran matched it in both
sessions (live-probe, same record). `cmd` is a shell this adapter maps to a
dialect; `tcsh` is one it does not, so that canonical carries none.
