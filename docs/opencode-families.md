# OpenCode version families

The `opencode` target selects its implementation from your configured version
range. New configurations recommend v2. An existing explicit v1 target keeps
the v1 implementation even if your installed CLI is v2.

Use `hooknostic inspect opencode --version <range>` to inspect a specific
family. V2 has several profiles, split at the builds that added a plugin
route. On a range that spans them, such as the recommended `>=2.0.17 <3`, a
capability they rate differently prints as the least capable level, with a
`by profile:` line (`byProfile` in `--json`) naming each profile's level. That
line shows which range to target to get the capability. Supported ranges and
exact capture baselines are generated in
[Harness support](harness-support.md). V2's npm package is `@opencode/cli`;
v1's is `opencode-ai`.

OpenCode 2 is the current upstream release. The 1.x line still ships
releases, but stays on 1.x: from 1.19.2 its update checks follow only
`opencode-ai`'s latest version, so a 1.x install is never offered a 2.x
build as a regular update, and moving to 2 is an explicit choice through
`/update` or `opencode upgrade --major`
([changelog](https://opencode.ai/changelog/v1.19.3)). From 1.19.6 the desktop
app also offers the upgrade to 2.0, which installs only when the user chooses
([release notes](https://github.com/anomalyco/opencode/releases/tag/v1.19.6)).
Upstream's migration guide says V1 plugin implementations do not run in V2
([migration guide](https://opencode.ai/docs/migrate-v1), doc-derived). A v1
target generates such plugins in two ways:

- A configuration with hooks (an `entry`) compiles a hook plugin for every
  target. It stops running, with every hook, when its user upgrades.
- Components can be registered through a generated plugin too. Package
  delivery always registers them that way (`hooknostic-agent-plugin.js`,
  exported as `HooknosticComponents`), skills included. Project delivery
  copies skills to `.agents/skills` as files, and generates
  `.opencode/plugins/hooknostic-components.js` only for MCP servers or skill
  invocation policies.

A configuration with components only therefore compiles no hook plugin, but
may still depend on a components plugin. Build a v2 target for users who
upgrade. The same guide says existing skills and other `.opencode/` files
should continue to work, and nothing here establishes the reverse direction.

Each family's metadata declares which builds belong to it: every 1.x build is
v1 and every 2.x build v2, validated or not. For each target a configuration
resolves, `hooknostic doctor` uses that to report an installed build of the
other family as such, with the range to target (`installedFamily` in
`--json`), including a 2.x build older than any validated v2 build. When the
installed build is outside that range too, it says to upgrade the build as
well as retarget. For a v1 target on a 2.x build it adds the migration
guide's statement, with its source, and names what it applies to in that
configuration: the compiled hook plugin when there are hooks, and a plugin
registering the target's components when the target receives components. For
a v2 target on a 1.x build it reports only the mismatch. Without a
configuration there is no target to retarget, and doctor gives no such
advice. The v1
plugin documentation moved to
[opencode.ai/v1/docs/plugins](https://opencode.ai/v1/docs/plugins/);
`opencode.ai/docs/plugins` now documents v2.

One output targets one family. To produce both, configure two named targets
with `adapter: "opencode"`, each using that family's supported range and a
distinct output directory. A range spanning both families is rejected with
HN203. Live `project.root` integration permits one family per repository,
because both activate the same native paths. After changing an existing project target, run `hooknostic sync` and
restart the affected OpenCode session so it loads the new artifact.

Both families report `tool.shell.dialect` from the shell OpenCode itself states
before a call, not from the tool name or the platform: OpenCode runs whatever
its `shell` setting, `SHELL` or `PATH` selects. It is `posix` for bash and zsh,
`powershell` for either PowerShell, `cmd` for cmd, and absent for any other
shell and until the harness has stated one
([Decision 0029](decisions/0029-shell-dialect.md)).

V2 currently verifies prompt observation/blocking, shell observation/blocking
and rewriting, model-visible tool output replacement, ordinary/title/generation/
compaction context injection, compaction lifecycle, ask-only permission denial,
successful/failed/interrupted execution completion, skills, local stdio MCP
and remote Streamable HTTP. Compaction is verified for compaction requested
through the API (manual), last on 2.4.6, where it runs as an execution of its
own; automatic compaction, which upstream runs in the background by default
from 2.3.1, was not driven, so the `context.compact.*` ratings rest on the
manual route and the automatic one is inconclusive. Context
coverage and output conversion are explicitly approximate; inspect shows the
details. The first server-created session can precede plugin setup; session-start
observation is approximate for this reason. Permission evaluation lacks tool
identity/input: use `raw` for its action/resources, or `tool.before` for tool
guards. Only pending ask decisions are intercepted. A `permission.request` block
fails only that call, as a `tool.error`: the turn goes on, succeeds, and can
still be prevented. A user's decline of the same prompt ends the turn as
interrupted instead, and from 2.4.5 also stops the step's other tool calls,
which then report neither `tool.after` nor `tool.error`
([capture](../.capture/opencode-v2/README.md)). Stop prevention and
notification are approximate: both are admitted with `session.synthetic` after a
succeeded execution of a top-level session, prevention with `resume` and a
notice without it, and both become user-role messages the model reads. A notice
starts no execution, and nothing shows it until the session next runs. Failed
and interrupted executions and subagent children post nothing, and there is no
`stop_hook_active` flag, so a hook that always prevents loops. Up to OpenCode
2.2.7 a subagent runs in the foreground by default; from 2.3.0 it always runs
in the background. With a background child one prompt can end in several
top-level stops: the parent can finish before its child, and the child's
result then starts another parent execution. That execution reports
`turn.stop` without `correlation.turnId`, receives any pending notice, and is
subject to prevention like any other. Prevention does not wait for a running
child. All of this was observed on 2.3.0. Before 2.3.0, a child given the
tool's opt-in `background` argument was probed on 2.0.17 and 2.2.6 for
`agent.stop` and the `run` cut-off: when it finished after its parent, its
result also started another parent execution, reporting `turn.stop` without
`correlation.turnId`. Notice and
prevention timing with such a child were not probed there.
[Capture](../.capture/opencode-v2-audit/README.md).

From OpenCode 2.0.29, a `tool.before` hook can return `requestApproval`
(approximate). Under `opencode run --auto` this is not a human approval gate:
OpenCode replies `once` to the request itself, with no one asked, as it does
for any ask. Under plain `opencode run` no one can be asked, so OpenCode
rejects the request and the call does not run. Only an interactive client (the
TUI, or one that answers through the API) puts the request to a person. The
target's range must start at 2.0.29 or later, such as
`>=2.0.29 <3`. A range that also covers older builds, such as the recommended
`>=2.0.17 <3`, leaves it unsupported, because 2.0.28 and earlier have no way to
ask. The shim asks through OpenCode's own permission prompt
(`ctx.permission.assert`) under its own action, `hooknostic-approval`, with the
tool's name as the resource and the hook's reason in the request's metadata.
It asks even where the session's rules allow everything, as a hook's ask
overrides an allow rule on Claude. The TUI shows "Permission required, Call
tool hooknostic-approval" under the pending call, with Allow once and Reject.
The hook's reason is not shown there; clients that read the request through
the API get it in `metadata.reason`.

- **Allow once:** the call goes on to the tool's own permission rules, as any
  call does. It ran where they allowed it, and was asked about again where
  they ask for the tool (below).
- **Reject:** the call does not run, and the execution ends interrupted, as
  when you reject a tool's own prompt.
- **Reject with a message:** only the call ends, and the model reads your
  message as the tool's error.
- **A deny rule** for `hooknostic-approval`, or for every action, denies the
  call without asking, and the model reads "Permission denied:
  hooknostic-approval".
- **Rules that already ask for the tool:** you are asked twice, first for the
  hook's request, then by the tool's own prompt.
- **Remembering:** nothing is; every request asks again.
- **When OpenCode did not ask**, the call is blocked. OpenCode's `assert`
  also resolves without asking where the final evaluation is allow, for
  example when another plugin's permission hook turned the shim's ask back
  into allow. So the call goes on only after OpenCode published
  `permission.asked` for that very request: matched by the request id the shim
  puts in its metadata, the same session and action, and the same tool call
  (the event's `source`: message id and call id). A call without those ids is
  blocked without asking. On 2.0.29 and 2.4.6 that event came before `assert`
  settled whenever OpenCode asked; the shim waits at most 2 s more for it.
  The request id correlates a request with its event. It is a random prefix
  per loaded plugin bundle and a counter, not a guarantee of uniqueness: two
  Hooknostic plugins' ids coinciding for the same call is negligible but
  possible.
- **When an earlier hook's rewrite could not be written**, the call is blocked
  too, since the original call would run. A rewrite the shim cannot write in
  place is refused before that, with HN401: only an object replacing an object
  input is written, and `replaceInput(null)`, a string or an array is refused.
  The user is then asked about the call as it stands, which is the call that
  runs.

No `permission.request` hook sees the request. Validated on 2.0.29 and 2.4.6.
[Capture](../.capture/opencode-v2-routes/README.md).

From OpenCode 2.2.0, a `prompt.before` hook can return `addContext`
(approximate). The target's range must start at 2.2.0 or later; 2.1.4 and
earlier have no way to do it. The shim puts the context as one of the
session's instruction entries, one per prompt per plugin, when the prompt is
posted. The entry's key names the plugin (a digest of the id OpenCode loads it
by) and the prompt, so two Hooknostic plugins that add context to one prompt
each keep their own entry. That rests on the captured behaviour that distinct
keys coexist, and on a shim test; no capture ran two plugins. The plugin's part
is a 48-bit prefix of a hash, so two plugins installed together sharing it is
negligible but possible; then the later plugin's context replaces the
earlier's for that prompt, as it always did before. An entry is
session state, which OpenCode announces at the session's next model request,
not a part of the prompt. Where it appears:

- **The session's first prompt:** in the system message, as
  `<context key="hooknostic-prompt-<plugin>-<prompt>">`.
- **A later prompt:** just before that prompt, as a user-role
  `<system-update>` around the same tag. `<`, `>` and `&` in your context are
  written as HTML entities there. This holds for a prompt that starts an
  execution, and for one steered into a running execution.
- **A prompt queued behind a running execution** (`delivery: "queue"`): its
  context is announced in that execution's next request, a step before the
  queued prompt arrives, so the model reads it in the earlier prompt's turn.
- **Later turns:** every entry stays in force for the rest of the session.
  After a compaction OpenCode puts every entry into the system message, so
  contexts accumulate instead of passing with the transcript. Removing an
  entry would not make context turn-local either: OpenCode announces a removal
  as "no longer applies. Disregard it." while the old block stays in the
  system message. So the shim removes none.

If OpenCode refuses the entry, the prompt goes ahead without the context, and
the refusal is reported as an internal error. Validated on 2.2.0 and 2.4.6.
[Capture](../.capture/opencode-v2-routes/README.md).

V2 reports a subagent's start as `agent.start` and its finish as `agent.stop`
(validated on 2.0.17, 2.2.6 and 2.3.0). Both are reported under the parent:
their `session.id` and `correlation.parentAgentId` are the parent, `agent.id`
and `correlation.agentId` the child, and `agent.type` the agent the child was
created with.

`agent.start` comes from the child's `session.created`, seen in the plugin's
own location, and is dispatched just before the child's own `session.start`.
It is observe-only and asynchronous. By then the child exists and its own
`prompt.before` has already run, and the dispatch is not ordered with the
parent's `tool.after`, which for a background child carries the launch
notice. To stop a subagent from starting, block `tool.before` for
`kind: "agent"`. A follow-up to an existing child (the subagent tool's
`sessionID`) creates no session and starts nothing.

When a recognized child succeeds or fails, its own `turn.stop` fires first,
under the child's session id, and `agent.stop` follows under the parent's,
with `lastMessage`, when a hook declares it, holding the child's last text. A
`turn.stop` hook therefore also runs for each child. The child's `turn.stop`
carries `correlation.agentId` (the child) and `correlation.parentAgentId` (the
parent), as on Copilot; a top-level `turn.stop` carries neither. On Claude, by
its hook documentation, a subagent's stop is a `SubagentStop` and not a
`Stop`. `agent.stop` is observe-only: the child's result has already gone
back to the parent, or been queued for it, so prevention and notices are
unsupported and nothing is posted. Each completion dispatches, so a follow-up
to the same child reports again with the same `agent.id`. An interrupted
child is not reported as `agent.stop`.

A child is recognized when the plugin saw its `session.created`. When it did
not, the child is still recognized once its next prompt reaches this plugin
instance: the prompt hook looks up its parent with `session.get`, without
holding the prompt. This covers a follow-up to a child after a plugin reload,
and a child created through the API before lazy plugin setup (2.2.6 and
later; 2.0.17's API dropped the `parentID`). Such a child reports `agent.stop`
and its agent ids, and takes no stop prevention or notices, but reports no
`agent.start`. The lookup runs for any session whose `session.created` this
instance did not see, not only for children: a top-level `serve` session
created before lazy setup, and every existing session's first prompt after a
reload, are looked up too. Only that session's own completion waits for it,
at most 2 s (a lookup took about 0.5 ms in the probes), so a top-level
session's `turn.stop` can wait as well. Other sessions are never held, and
plugin cleanup never waits on a lookup. A lookup that fails, times out or
finds no parent in this location leaves the session as it was. A child still
running when the plugin reloads is recognized through the old instance's
handover (below). Still not recognized: a child in another location. This was
not reproduced: subagent children took the parent's location in every
capture, and on 2.2.6 and 2.3.0 an API child created for another location was
put in the parent's.

**Plugin reloads.** A reload while an execution runs leaves two instances of the plugin: OpenCode
keeps the old one until that execution ends on 2.2.6 and 2.3.0, and for good
on 2.0.17. Both receive every event, with the same event id. Each start, stop
and compaction event is still reported once
([#236](https://github.com/roryeckel/hooknostic/issues/236)): by the newest
instance that knows the session, which runs the hooks as last loaded. Prompts
reach the new instance, so it has their turn ids. A prompt steered into an
execution the old instance is still running starts no execution of its own.
The old instance tracks every execution it sees start, whatever its hooks
declare, so the new instance takes over that execution: its text and the
turn id of the prompt that started it, where the old instance's hooks read
them (otherwise both are missing, never wrong). The steered prompt's id is
reported on no stop. A session or subagent started in that window reports
`session.start` and `agent.start` once, and a stop is reported, prevented
and notified once. All of this was observed on all three builds; before,
each instance reported it. Compaction is reported once by the same rule, a
reload that adds hooks reading the turn's fields gives a steered prompt's id
to no execution, and a text segment both instances buffered is kept once,
but those three are unit-tested only: no drive covers them.

"Newest" counts any newer instance with a subscribing hook (`session.start`,
`turn.stop`, `agent.start`, `agent.stop` or `context.compact.after`), whatever
its own hooks are. A reload that removes a hook therefore silences that hook
in the old instance too. A reload that removes every subscribing hook leaves
the new instance out of the count, and the old one keeps reporting with the
old hooks while it lives.

When OpenCode disposes the old instance, it hands the sessions it knew, with
their running executions, to the newest live instance of the same plugin in
the same location and plugin root (at most 256 sessions; those with a running
execution are kept first). On 2.3.0 that recovers a background child still
running across the reload: its `turn.stop`, with its last message and agent ids, its
`agent.stop`, and the parent's next `turn.stop`. On 2.2.6 it recovers the
parent's `turn.stop`. All of these were missed before. A child handed over
without its parent is still looked up at its next prompt.

Limits:

- **The order of disposal.** In every capture on 2.3.0 the old instance was
  disposed before the child's completion reached the new one, and never
  received that completion itself. If a build delivered the completion
  first, the old instance would still report it if it received it, once; it
  is missed only if the host stops delivering events to the old instance
  before calling its cleanup, and then the new instance skips it because it
  does not know the session yet. After such a flip, the next prompt's
  execution may report no turn id: missing, never wrong.
- **A second reload** while the newer instance still has a hook running, or
  an event queued or pending, can drop an event the older instance would
  have reported (a stop, or a `session.start`, `agent.start` or
  `context.compact.after`), because the older one yielded. The same holds
  when an older instance is disposed with an event it claimed still queued,
  and the newer instance learned the session only after that claim; before
  #236 the newer instance reported it. This limit is accepted and documented;
  [#238](https://github.com/roryeckel/hooknostic/issues/238) records the
  reasoning.
- **One server process and one Hooknostic release.** A server restart, or a
  reload that also changes the Hooknostic release, leaves each instance
  reporting as before, so a reload that upgrades from a release without
  this can still report twice while both instances live.
- **Memory.** Shared per plugin, location and plugin root for the server's
  lifetime: at most 1,024 recent event ids and 256 handed-over sessions. On
  2.0.17 each leaked old instance also stays registered, by the host's own
  leak.
- **The turn id** of a stop is missing (never wrong) when the instance that
  reports it neither took the prompt that started the execution nor got that
  execution from another instance: for example, a session it knows only from
  its `session.created`, whose prompt an older instance took.
- **A reload that adds the first subscribing hook.** An old instance with no
  subscribing hook (`session.start`, `turn.stop`, `agent.start`, `agent.stop`
  or `context.compact.after`) has no subscription and is in no group, so it
  tracks no execution and the new instance cannot learn that one runs. A
  prompt steered into such an execution keeps its id at the new instance,
  which can then report it on a later execution the prompt did not start: a
  wrong turn id. This was so before #236 too.

Before 2.3.0 a subagent runs in the foreground by default. With the tool's
opt-in `background` argument, a child still running when
`opencode run --standalone` exits is cut off and reports nothing: observed on
2.0.17, while 2.2.6 waited for the same child.
[Capture](../.capture/opencode-v2-audit/README.md). Legacy SSE
remains unsupported. SSE receives no fallback
GET after a failed POST in the captured baseline; from 2.4.0 a
`server/discover` POST precedes the failed `initialize`, and from 2.5.0 that
pair is attempted twice under default protocol selection. Still no GET
follows. Default MCP OAuth discovery, PKCE and refresh are verified against a
local issuer through project and packed delivery. Provider OAuth and custom
OAuth options remain unverified. Both families keep OAuth auto-detection on for
a remote server that declares headers; a direct project source turns it off per
server with `components.mcpOverrides` (`oauth: false`), which a package cannot
([capture](../.capture/mcp-header-auth/README.md)). Context
coverage includes OpenAI-compatible, Anthropic Messages and OpenAI Responses
over HTTP; WebSocket and other providers remain unverified. V1 retains its own
capability matrix.

V2 reads `.opencode/plugins` from every ancestor of the session directory and
keeps the outermost copy of a plugin id, so a checkout nested in another, such
as a linked worktree inside the main checkout, would otherwise run the outer
checkout's generated hooks and MCP servers. Project wiring therefore gives each
checkout's modules their own id and serves a session only from the copy that
owns the nearest `.hooknostic/integration.json`. The plugin event subscription
also delivers every location's sessions, so session-start, turn-stop and
compaction-after hooks dispatch only for sessions created in or prompted
through the plugin's own location.

A one-shot `opencode run` exits as soon as the session is idle, and neither
family's host waits for a turn-stop hook on its own. On v1 the generated plugin
returns `dispose`, which the captured build awaits before it exits. Whether
earlier supported v1 builds call and await it is unverified; they may still
cut off in-flight hooks at idle. When called, it waits for the hooks still
running, for up to their timeouts plus one 10 s host round trip, 15 s at most,
so `run` can take that much longer to return. On v2, hooks run in the
server process. Through the background service they finish there after `run`
returns. `run --standalone` terminates its private server without calling plugin
cleanup, so a hook still running then is cut off.
[Capture](../.capture/opencode-dispose/README.md).

Both families report a failed handler on `console.error` and, under the default
`onHookError: "continue"`, let the call through. On v2 that report was visible only under
`opencode run --standalone --print-logs` on the builds measured; the TUI and the
background service are unmeasured.
[Capture](../.capture/opencode-v2-plugin-stderr/README.md).

Both families also fail open on the shim's own internal errors, and report
each one on `console.error` as
`hooknostic internal [<native hook>]: <message>`. On v1 a throw is how a block
is delivered, so an internal error that escaped would deny the call; only
deliberate blocks are rethrown. The best-effort posts (prompts, toasts,
permission replies) stay silent no-ops when they fail. Whether the v1 TUI
shows the report is unmeasured.

On v2 the shim guards every callback, because the v2 host fails closed on any
error a plugin throws, in one of two ways. A throw from a
tool or permission callback denies the call, and the model sees the message
as the tool's error. A throw from a prompt, context, generate or compaction
callback fails the request instead: the run exits 1, the execution or
compaction fails, or the endpoint answers 500. So the shim catches every error
of its own, reports it, and lets the call proceed as if no hook had run. Like
the handler-error report, it was visible only under
`opencode run --standalone --print-logs`. A deny that cannot be applied leaves
the host's own permission evaluation in place. Only deliberate blocks still
throw. [Capture](../.capture/opencode-v2-plugin-throw/README.md).

The v2 shim makes one exception, since #355 and whatever `onHookError` says.
While a `tool.before` hook's `requestApproval` is due, letting the call proceed
would run it unapproved. So two internal errors there are reported and then block the call:
an earlier hook's rewrite that cannot be written, and an approval request that
cannot be built (see the approval list above).

Under `onHookError: "block"`, a `permission.request` handler that throws or
times out blocks on both families, though the block is rated approximate,
below the default minimum: v1 rejects the ask through the server API, and v2
writes a deny onto the evaluation. On v2 the hook's own observation is rated
approximate too, so a build admits it only at minimum `"approximate"` or under
`onBelowMinimum: "warn"`. On v1 the reply is best-effort, so without a
client, or when it fails, the ask stays with the user. A hook that does not
declare that block `required` still cannot see or return it below the minimum
(ADR-0039, 2026-12-15 amendment).

Typed tool failures support approximate `tool.error` observation: a missing-file
read is captured, while a plain exception from a custom tool bypasses the native
after callback. Text and object output replacements reach the model, with objects
serialized as JSON text. A native companion TUI probe delivers a server RPC toast
and cleans up on exit; a generated user-only notification remains follow-up
work. [Audit procedure and limits](../.capture/opencode-v2-audit/README.md).

Package output includes a v2 default plugin definition. Hooks-only,
components-only and combined packages use the same family-specific loader
contract. Runtime dependencies must be bundled or explicitly materialized;
the adapter does not install them. Package relocation is tested using a
packed tarball and a dependency-free MCP fixture.

V2 also verifies loading a scoped npm coordinate from a read-only loopback
registry serving that tarball. This exercises OpenCode's own resolution and
cache installation, including generated hooks, skills and local MCP.

A host that launches OpenCode with its own configuration layer can switch a
server off by name. Hooknostic leaves such an entry alone rather than replacing
it, on both families: v2 reads the normalised entry's `disabled` flag from the
MCP editor, v1 reads `enabled` from the config hook. The disabled server never
starts, and the other projected servers, copied skills and generated hooks are
unaffected. A same-named entry the host left enabled is still replaced, which
is the ADR-0015 default. [Capture](../.capture/opencode-disabled-mcp/README.md).

Tool classification covers captured file read/write/edit/glob/grep, webfetch,
websearch and subagent names; shell normalization includes `workdir`. OpenCode
repairs some model calls to its built-in shell. From 2.2.5 a model call to
`bash`, when no tool has that name, runs as the built-in `shell`; earlier
builds refuse it unrun. In every configuration probed (Windows, 2.2.5 to
2.4.6: project wiring, a packed hooks-only package, and a `kind: "shell"`
matcher, with one other project plugin loaded) the repair ran before the
generated hooks, which saw and guarded the call as `shell`. That was not
established for every plugin ordering. A plugin that registers its own `bash`
tool is not repaired: its calls run that tool, reach hooks as
`kind: "other"`, and a `kind: "shell"` hook does not guard them. A shell
call's `cwd` is renamed to `workdir` from 2.4.5, and dropped before that, when
the command runs in the session directory. In the same configurations
`tool.shell.cwd` named where the command ran, or was absent when that was the
session directory. A shell command that runs in the
background (the tool's `background` argument, or from 2.3.1 one that outlives
its `timeout`, which earlier builds killed) reports its launch notice to
`tool.after`; its output reaches the session later as a message no tool hook
sees, and starts another execution, which reports its own `turn.stop`.
[Capture](../.capture/opencode-v2/README.md). Websearch
coverage is limited to admission. A subagent runs in a separate session. Up to
2.2.7 it runs in the foreground by default, and `tool.after` carries its result.
From 2.3.0 it always runs in the background, as it did on 2.0.17 and 2.2.6
when given the tool's opt-in `background` argument: `tool.after` fires as the
child starts and carries a launch notice (`raw.event.result.output.status` is `running`), and the
child's result reaches the parent later as a user-role `<subagent>` message
(`<background-result kind="subagent">` from 2.4.0) that no tool hook reports.
In both cases the child's completion is reported as `agent.stop`, whose
`lastMessage` carries the child's last text. Code Mode MCP
calls emit both the outer `execute` and an inner native tool hook. From
2.3.1 each inner call has a `correlation.toolCallId` of its own (up to 2.3.0
all shared the outer call's), but a permission prompt an inner call raises
still carries the outer `execute` call's id, so it joins to that call's
`tool.before` and no inner one's. Do not infer the inner call from the
prompt's `action` (the inner tool's name): nothing tells two concurrent calls
of one tool apart. Both remain
`kind: "other"` because reliable MCP identity normalization is not implemented;
hooks matching `kind: "mcp"` do not cover those calls. Raw inputs and names
remain available. Native and injected skill calls and a local MCP call have
also delivered their content to recorded model requests.

### Guarding a known MCP tool

V2 registry metadata does not resolve the MCP identity gap: a custom tool can
share a connected server's namespace. Do not infer ownership by splitting its
name or joining namespace and server lists. For a native name established by
your hook capture, use the SDK's explicit matcher:

```ts
hook("tool.before", {
  id: "deny-known-native-tool",
  match: { nativeName: "hooknostic_hooknostic_echo" },
  capabilities: { block: "required" },
  run() {
    return block("This tool is disabled.");
  },
});
```

Import `hook` and `block` from `@hooknostic/sdk`. The name above belongs to the
capture fixture; replace it with the exact observed name in your installation.
It is harness-specific and deliberately does not claim MCP ownership.
Playback proves this matcher blocks the inner Code Mode call before the MCP
server receives `tools/call`, while an unrelated custom tool in the same
namespace still completes. [Probe and limitations](../.capture/opencode-v2-mcp/README.md).

## Validation

After bundling, run `packages/cli/test/harness-playback.test.ts` for v1 with
`HOOKNOSTIC_PLAYBACK=opencode-v1`, or
`packages/cli/test/opencode-v2-playback.test.ts` for v2 with
`HOOKNOSTIC_PLAYBACK=opencode-v2`. The installed binary must match the lane's
reference version unless an explicit playback-version override is supplied.
`HKN_OPENCODE_BINARY` can name a native v2 executable on Windows.

The scheduled watcher follows both npm coordinates and maintains separate
rolling records. The old automation selector `opencode` remains a v1 alias.
V2 drift capture supports the free playback transport; its paid transport
currently reports an explicit inconclusive outcome.
