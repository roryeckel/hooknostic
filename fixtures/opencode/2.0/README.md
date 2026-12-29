# OpenCode v2 hook boundary

Captured on Windows, 2026-09-26, using `@opencode/cli` 2.0.17 and
`.capture/opencode-v2/drive.mjs observe`. The CLI used a private server,
fresh scratch state, and the repository's loopback scripted model.

| Fixtures | Provenance | Observation |
| --- | --- | --- |
| tool-before, tool-after | captured | `shell` command input and structured completion result |
| prompt | captured | Prompt admission callback |
| context, title | captured | Distinct ordinary-agent and title request callbacks |
| session-created, execution-succeeded | captured | Public event subscription envelopes |
| tool-write/read/edit/glob/grep-before/after | captured | Successful file operations from the `tools` drive |
| tool-patch-before/after | captured | A GPT-like model id (`HKN_MODEL_ID=gpt-5-playback`, `tools-patch` drive, 2026-09-27) replaces edit/write with `patch`; its `patchText` holds a Codex-grammar patch that applied |
| tool-shell-workdir-before/after | captured | Explicit working directory containing a space; command output confirms cwd |
| tool-webfetch-before/after | captured | Fetch from the loopback fixture endpoint |
| tool-websearch/subagent-before | captured | Admission boundary only; capture hook deliberately blocks execution |
| tool-skill-before/after | captured | Native skill loaded by directory ID, preserving its authored name |
| tool-execute-before/after, tool-mcp-inner-before/after | captured | Code Mode emits outer `execute` and inner MCP tool hooks; fixture output reaches the model |
| tool-custom-namespace-before/after | captured | A custom tool uses the same namespace as a connected MCP server and remains `kind: other` |
| mcp-identity/*.json | captured | Public registry snapshots during an inner MCP call; executable functions omitted by JSON serialization |

Input records are verbatim JSON snapshots of the live callback objects,
wrapped with callback name and plugin directory by the tee. Canonical files
are decoder output minus `raw`. The capturing account segment is redacted to
`user`; Windows path syntax and scratch names are preserved.

Behavioral probes and limitations are recorded in `.capture/opencode-v2`.
Follow-up OAuth, native TUI and stop evidence is documented below; a user-only
notification remains unsupported.

| Additional case | Provenance | Observed boundary |
| --- | --- | --- |
| generate, compaction | captured | Separate mutable system-part callbacks; generated markers reach successful requests |
| compaction-ended | captured | Successful summary completion, after template validation |
| permission-ask | captured | Ask evaluation; action/resources and call ID, no tool input/name |
| execution-failed/interrupted | captured | Deliberate HTTP 400 and rejected approval, respectively |
| session-audit/permissions.json | captured + constructed labels/counts | Allow, accept, reject and configured-deny controls |
| remote/observations.json | captured + constructed scenario labels | HTTP execution/headers and absent legacy SSE fallback |
| session-created-child | captured | Subagent child creation carrying the parent as `parentID`, and the child's `agent`; both are what `agent.start` and `agent.stop` report for the child (see Subagent completion below, whose `subagent-start` decodes the same event from a later drive) |
| execution-interrupted-user | captured | User interrupt of a pending request (`reason: "user"`) |
| stop-audit/outcomes.json | captured counts + constructed labels | Execution counts per session for the `stop` drive |

These additions use the same version/date on Windows. Procedures and limits:
`.capture/opencode-v2-session` and `.capture/opencode-v2-remote`.

The tool expansion was captured with `drive.mjs tools`, also on Windows with
the same version/date. `promote-tools.mjs <scratch-root>` promotes only reviewed
tool snapshots and regenerates their canonical forms. Model replies are
constructed; hook snapshots are captured. Skill calls exercise only the
scratch native/injected skills. The MCP result is model-visible. Both outer
`execute` and inner `hooknostic_hooknostic_echo` envelopes are captured; neither
contains an MCP discriminator, so both currently retain `kind: other`.

The namespace ambiguity and exact-native-name guard were probed separately
with `drive.mjs mcp-allow` / `mcp-block`, at the same version/date. See
`.capture/opencode-v2-mcp` for the positive execution control, denied MCP
request, and custom-tool control. Registry evidence is kept in a subdirectory
because these reads are not portable hook envelopes.

## Remaining-capability audit

Same version/date and Windows platform; procedure: `.capture/opencode-v2-audit`.

| Case | Provenance | Observation |
| --- | --- | --- |
| tool-read-error | captured | Typed missing-file error, input and call ID |
| tool-rich-after | captured | Custom tool result with content, structured output and metadata |
| tool-subagent-after | captured | Completed foreground child; result returned to parent model request. Holds for 2.0.17 through 2.2.7; see the background capture below for 2.3.0. The child's own completion is `agent.stop`; see Subagent completion below |
| audits/providers.json | constructed summary of captured callbacks/requests | Anthropic Messages and Responses HTTP context across four routes, including successful compaction |
| audits/oauth-project.json, audits/oauth-package.json | captured HTTP rows + constructed labels and output check | Discovery, dynamic registration, PKCE, refresh after rejected expiry and authenticated execution |
| audits/notifications.json | captured plugin records | Server RPC received by companion TUI, attention disabled under defaults, cleanup on exit; terminal rendering separately asserted in playback |

OAuth tokens and authorization material are synthetic fixture values, not account
credentials. Provider/request summaries are not standalone hook payloads. Their
complete source recordings remain in the scratch roots printed by the driver.

**Turn fields (2.0.18, Windows, 2026-09-28).** `drive.mjs observe` against
`@opencode/cli` 2.0.18, with every state directory isolated as the driver
always does. The plugin's event subscription received
`session.text.ended { sessionID, assistantMessageID, ordinal, text }` before
`session.execution.succeeded { sessionID }`, and each model step had its own
`assistantMessageID` (ADR-0027).

| Fixture | Provenance | Observed boundary |
| --- | --- | --- |
| turn-fields/events.jsonl | captured | One session in capture order: the prompt hook, then its inbox, execution, step and text events from the subscription. Deltas and unrelated events omitted |
| execution-succeeded-with-turn | captured events, constructed enrichment | The captured completion envelope; `.enrichment.json` holds the `execution` the shim hands the decoder beside it (never in `raw`): the prompt hook's `sessionID`/`messageID` and the captured `session.text.ended` data. Canonical `harness.version` is the test's reference build |

## Additional context option (Linux, 2.0.22, 2026-10-04)

| Fixture | Provenance | Observed boundary |
| --- | --- | --- |
| context-max-tokens | captured | The `context` callback contains numeric `event.options.maxTokens`, observed as `4096` in both context callbacks of the session |

Promoted during the owner-requested review in [issue #82](https://github.com/roryeckel/hooknostic/issues/82)
from [harness-watch run 37241402964](https://github.com/roryeckel/hooknostic/actions/runs/37241402964),
artifact `drift-verdict-opencode-v2`, `captured-opencode-v2/events.jsonl`.
The Linux runner drove `@opencode/cli` 2.0.22 inside `node:24.21.0-bookworm`,
with isolated state and the scripted loopback model (`dry_run=true`,
`force_llm=false`). The model replies and shell argument values were scripted;
the callback envelope is native harness output.

The input is the first complete `context` JSON snapshot, selected without
projecting or deleting fields. Its container paths contain no capturing account,
so no redaction was needed. The original JSONL file's SHA-256 is
`33fe769a9861e588c1d432ca5f8c6d0acf06f2339a737a1264b3c7add6d83f4e`.
The canonical file comes from `decodeOpenCodeV2` minus `raw`; as in the existing
fixture replay suite, its injected `harness.version` is the adapter's reference
build, not the capture version above.

The older `context` fixture remains intact. Both observed shapes are accepted;
wrong types and unseen options still report drift. The complete saved session
changed from advisory drift to clean after adding this variant. This establishes
the field's presence in this configuration, not when it was introduced or its
behavior under mutation. No capability, range, reference version, or rolling
playback record changes.

**The stated shell is captured (2.0.20).** `tool-before-shell-cmd` and
`tool-before-shell-tcsh` come from `@opencode/cli` 2.0.20 sessions over the
loopback model (2026-10-10, `.capture/shell-dialects`): Windows with
`opencode.json` `shell: "cmd"`, and a Linux container with `SHELL` naming tcsh. The
`input` files are the `execute.before` envelopes, argument values scripted. Each
`enrichment.json` holds what the shim hands the decoder beside the envelope
(ADR-0029): the shell name this adapter's parser read out of
`tools.shell.description` in the last `context` callback before the call, in the
same session. The existing `context` fixture shows that description's shape; the
stating sentence of each case is recorded in
`.capture/shell-dialects/observations*.json`. The name never enters `event.raw`.
The interpreter that ran matched it in both sessions (live-probe, same record).
`cmd` is a shell this adapter maps to a dialect; `tcsh` is one it does not, so
that canonical carries none. As elsewhere in this directory, the canonical
`harness.version` is the adapter's reference build, not the capture version.

## Playback recapture (Windows, 2.0.32, 2026-10-17)

The existing results, project-remote and package-remote loopback drives were
run with the installed native executable and isolated state. No paid model or
real credential was used. The capturing account's home-directory segment is
redacted to user, as in the earlier fixtures.

| Case | Provenance | Observation |
| --- | --- | --- |
| tool-custom-error | captured | The custom tool's plain JavaScript Error is wrapped as Tool.Error and delivered through execute.after, preserving input, message and call ID |
| remote/playback-recapture.json | captured HTTP rows + constructed scenario labels | Actual project and relocated-package tools/call requests preserve /http and the expanded/literal header; neither appends codemode=false |

The canonical harness version still comes from the reference metadata, as in
other replay fixtures. Earlier exception omissions and query-bearing requests
remain historical observations. Procedure and limits: .capture/opencode-v2-audit.

## Background subagents (Windows, 2.3.0, 2026-11-16)

From 2.3.0 every subagent runs in the background. Captured with
`drive.mjs subagent` against the installed native executable, with isolated
state and the loopback model; no paid model or real credential was used. The
model replies and the subagent arguments were scripted; the envelopes are the
harness's own. Promoted with
`promote-audits.mjs subagent-background <subagent-root>`, which redacts the
capturing account's home-directory segment to `user`, as above.

| Case | Provenance | Observation |
| --- | --- | --- |
| tool-subagent-background-after | captured | `execute.after` for `subagent` fires as the child starts: `status: completed`, `result.output.status: running`, and a launch notice as `result.content`, which is what `tool.after` reports. No child result |
| subagent-background/inbox-subagent-completed.json | captured | The parent's `session.inbox.enqueued` event carrying the child's result: a `synthetic` item whose `payload.text` is the `<subagent ... state="completed">` message the parent receives as a user-role message, with `metadata.source: subagent` and the child's `childID` |

The inbox event is an unmapped bus event, so it is kept in a subdirectory and
not named `*.input.json`, as with `turn-fields`. As elsewhere in this directory,
the canonical `harness.version` is the adapter's reference build. 2.2.7 still
returned a foreground child's result as the tool result, so `tool-subagent-after`
stays the evidence for the earlier builds. Procedure and limits:
`.capture/opencode-v2-audit`.

## Subagent completion (Windows, 2.0.17 and 2.3.0, 2026-11-16)

A child's own completion becomes `agent.stop` under its parent (#231).
Captured with `drive.mjs subagent` against the native executables of 2.0.17
(foreground child) and 2.3.0 (background child), with isolated state and the
loopback model; no paid model or real credential was used. The model replies
and the subagent arguments were scripted; the envelopes are the harness's own.
Promoted with
`promote-audits.mjs subagent-stop <2.0.17-subagent-root> <2.3.0-subagent-root>`,
which redacts the capturing account's home-directory segment to `user`, as
above. #232 promoted the same two roots again, adding `subagent-start` and
`turn-stop-subagent` from the same 2.0.17 drive as `subagent-stop`; the
existing files came out unchanged.

| Case | Provenance | Observation |
| --- | --- | --- |
| subagent-stop | captured event, constructed enrichment | The 2.0.17 child's own `session.execution.succeeded`, which carries only the child's `sessionID`. `.enrichment.json` holds what the shim hands the decoder beside it (never in `raw`): `child`, the `parentID` and `agent` from the child's `session.created`, and the child's captured `session.text.ended` data. Decodes as `agent.stop` under the parent |
| subagent-start | captured event, constructed enrichment | The same 2.0.17 child's `session.created`, carrying `parentID` and `agent`. `.enrichment.json` holds `child`, which the shim builds from this same event. Decodes as `agent.start` under the parent, with the child as `agent.id` and `correlation.agentId` and the parent as `correlation.parentAgentId` (#232) |
| turn-stop-subagent | captured event, constructed enrichment | The same completion as `subagent-stop`, as the child's own `turn.stop`. `.enrichment.json` holds `subagent` (the parent and agent from the child's `session.created`) and the child's text. Decodes as `turn.stop` under the child, with the child as `correlation.agentId` and the parent as `correlation.parentAgentId` (#232) |
| subagent-stop/events-2.0.17.jsonl | captured | One drive in capture order: the prompt hooks, and every `session.*` event the plugin's subscription received, for parent and child. The child ran in the foreground |
| subagent-stop/events-2.3.0.jsonl | captured | The same on 2.3.0. The child ran in the background, and its result reached the parent as a `subagent` inbox item while the parent's execution was still running |

In both drives the parent's `session.created` preceded plugin setup and is
absent; the parent is the plugin's own through its prompt hook. The child's
`session.created`, execution and text events reached the same subscription.
The sequences are unmapped bus events, kept in a subdirectory and not named
`*.input.json`, as with `turn-fields`. As elsewhere in this directory, the
canonical `harness.version` is the adapter's reference build. Procedure and
limits: `.capture/opencode-v2-audit`.

## 2.4.0 and 2.4.1 (#303)

| Case | Provenance | Observation |
| --- | --- | --- |
| subagent-background/inbox-background-result.json | captured | 2.4.0, Windows, `drive.mjs subagent`: the parent's `session.inbox.enqueued` item carrying the background child's result, now wrapped as `<background-result kind="subagent" ...>`. Same `metadata.source: subagent` and `childID` as the 2.3.0 item. Promoted with `promote-audits.mjs background-result` |
| remote/observations-server-discover.json | captured + constructed scenario label | 2.4.0, Windows, `drive.mjs remote`: a `server/discover` POST precedes `initialize` on each remote server; the legacy SSE endpoint gets two 405 POSTs and no GET. The peer's replies are constructed (`remote-mcp.mjs`); it answered discovery with an empty result then, and now answers the plain 400 the Streamable HTTP binding requires for the probe's unsupported `MCP-Protocol-Version`; 2.4.6 fell back to `initialize` after a 200 and after the 400 alike (`.capture/opencode-v2/README.md`, "MCP 2026-07-28 discovery (2.4.6)"). Promoted with `promote-remote.mjs --as` |
| context-watch-linux, tool-before-watch-linux, tool-after-watch-linux | captured | 2.4.1, Linux, harness-watch run 45213265898, artifact `drift-verdict-opencode-v2`, `captured-opencode-v2/events.jsonl` (SHA-256 `e5a9ce66503cde97dc25cdabf294eb7b06b9bef6faf6035af26e3052a543d93d`): the first snapshot of each new context, shell `execute.before` and shell `execute.after` shape. Promoted with `promote-audits.mjs watch-variants` |

The 2.4.0 drives used a native scratch install on 2026-11-23, isolated state
and the loopback model; model replies and tool arguments were scripted. The
watch capture's container paths contain no capturing account; the Windows
files are redacted as above. As elsewhere in this directory, the canonical
`harness.version` is the adapter's reference build. The older fixtures remain
intact: both shapes of each variant are accepted, and the saved 2.4.1 drift
session compares clean with these added. Procedure and limits:
`.capture/opencode-v2`, "2.4.0 and 2.4.1".

## bash and cwd repair (Windows, 2026-12-08)

Captured with `drive.mjs alias` against native scratch installs, isolated
state and the loopback model; the model's calls and their argument values
were scripted, the envelopes are the harness's own. Promoted with
`promote-audits.mjs alias <version>=<root> ...`, which redacts the capturing
account's home-directory segment to `user`, as above. The scratch roots lived
in a per-session scratch directory under the account's temporary directory,
whose path the fixtures keep. Procedure: `.capture/opencode-v2`, "bash and cwd
repair".

| Case | Provenance | Observation |
| --- | --- | --- |
| tool-bash-before | captured | 2.0.17: the model's `bash` call reaches `execute.before` unrepaired, so it decodes as `kind: other` with no shell view. The host then refused it; nothing ran (2.2.4 the same) |
| tool-bash-repaired-after | captured | 2.2.5: the same call, repaired to `shell` before the generated hook (project wiring; the capture plugin was the only other plugin), completed. Its input carries the playback hook's in-place rewrite, and `result.content` the harness's note that it ran as `shell` |
| tool-shell-cwd-dropped-before | captured | 2.0.17: a shell call the model sent with `cwd` reaches the hook without it; the command ran in the session directory (likewise through 2.4.4) |
| tool-shell-cwd-renamed-before | captured | 2.4.5: the same call reaches the hook with `cwd` renamed to `workdir`, and ran there |
| alias/events-&lt;version&gt;.jsonl | captured | 2.0.17, 2.2.4, 2.2.5, 2.4.4, 2.4.5 and 2.4.6: each drive's `execute.before`/`after` rows and `session.tool.*` events, in capture order. The bus events keep what the model sent (`bash`, `cwd`) |

The sequences are unmapped bus events beside the hooks, kept in a
subdirectory and not named `*.input.json`. As elsewhere in this directory, the
canonical `harness.version` is the adapter's reference build.

## Permission decline and siblings (Windows, 2026-12-08)

Captured with `drive.mjs decline` and `decline-reply` over `serve`, against
native scratch installs of 2.0.17, 2.4.4, 2.4.5 and 2.4.6, isolated state and
the loopback model; the model's calls, the session permission rules and the
user's reject were scripted. Promoted with
`promote-audits.mjs decline <version>=<root> ...`, which redacts as above.
Procedure: `.capture/opencode-v2`, "Permission decline and siblings".

| Case | Provenance | Observation |
| --- | --- | --- |
| decline/decline-&lt;version&gt;.json | captured, reduced, + constructed labels | Per scenario (`single`, `siblings`): the execution terminals, `evaluate` payloads and tool hooks whole; bus tool and inbox events reduced to type, call id, error and inbox text; the generated hooks' trace; marker files. The hook's `permission.request` block denies the ask |
| decline/decline-reply-&lt;version&gt;.json | captured, reduced, + constructed labels | The same with the user rejecting the ask through the API |
| execution-interrupted-decline | captured | 2.4.5: the declined execution's `session.execution.interrupted`, now with `reason: "user"` (`shutdown` through 2.4.4) |
| tool-shell-denied-after | captured | 2.4.6: `execute.after` for the call the hook's block denied, a Tool.Error wrapping `Permission.BlockedError` with the hook's message |

## Code Mode call ids and permission prompts (Windows, 2026-12-08)

Captured with `drive.mjs codemode-ask` over `serve`, against native scratch
installs of 2.0.17, 2.3.0, 2.3.1 and 2.4.6, isolated state and the loopback
model; the Code Mode program, the session permission rule and the `once`
replies were scripted. Promoted with
`promote-audits.mjs codemode <version>=<root> ...`, which redacts as above.
Procedure: `.capture/opencode-v2`, "Code Mode call ids and permission prompts".

| Case | Provenance | Observation |
| --- | --- | --- |
| codemode/codemode-&lt;version&gt;.json | captured, reduced, + constructed labels | The `evaluate` payloads, pending permissions, tool hooks (call id, tool, status), the generated hooks' trace with `correlation.toolCallId`, and the execution terminals |
| permission-ask-codemode | captured | 2.3.1: the inner MCP call's permission evaluation, whose `source.id` is the outer `execute` call's id |
| tool-mcp-inner-own-id-before | captured | 2.3.1: the same inner call's `execute.before`, with an id of its own (2.0.17's `tool-mcp-inner-before` carries the outer id) |

## Shell timeouts and background commands (Windows, 2026-12-08)

Captured with `drive.mjs shell-background` against native scratch installs of
2.3.0, 2.3.1 and 2.4.6, isolated state and the loopback model; the commands
and their `timeout` and `background` arguments were scripted. Promoted with
`promote-audits.mjs shell-background <version>=<root> ...`, which redacts as
above. Procedure: `.capture/opencode-v2`, "Shell timeouts and background
commands".

| Case | Provenance | Observation |
| --- | --- | --- |
| tool-shell-timeout-after | captured | 2.3.0: `execute.after` for a command that outlived its 1 s timeout: killed, with a timeout notice as its content |
| tool-shell-timeout-background-after | captured | 2.3.1: the same call moved to the background instead: a launch notice as its content, `result.output` with the `shellID` and a null `exitCode` |
| shell-background/inbox-&lt;version&gt;.json | captured | Each build's synthetic `session.inbox.enqueued` item carrying a background command's result: `<shell …>` on 2.3.0 and 2.3.1, `<background-result kind="shell" …>` on 2.4.6 |

## Approval from a tool.before hook (2.0.29 and 2.4.6)

| Case | Provenance | Observation |
| --- | --- | --- |
| approval/evaluate-2.0.29.json, approval/evaluate-2.4.6.json | captured | Windows, `drive.mjs approval`, isolated state: the evaluation a permission hook received for the shim's own approval request (action `hooknostic-approval`, resource `shell`, `metadata.hooknostic` and `metadata.reason`, `source` naming the call), with effect `allow` under the session's allow-everything rules. The shim's hook turns that into `ask`. Promoted with `promote-audits.mjs approval` |
| approval/asked-2.0.29.json, approval/asked-2.4.6.json | captured | The same drives: the `permission.asked` bus event the request raised, carrying the same action, resource, metadata and source |

Not decode cases: the shim reads the evaluation and decodes neither, so they
sit in a subdirectory without the `*.input.json` name. The loopback model's
replies and the playback hook's reason are constructed. Windows paths are
redacted as above. Procedure and limits: `.capture/opencode-v2`, "Approval
from a tool.before hook", and `.capture/opencode-v2-routes`.

## Prompt context as an instruction entry (2.2.0 and 2.4.6)

| Case | Provenance | Observation |
| --- | --- | --- |
| instructions/updated-2.2.0.json, instructions/updated-2.4.6.json | captured | Windows, `drive.mjs prompt-context`, isolated state: the `session.instructions.updated` bus event the second prompt's context entry raised. Its `delta` names the entry `api/hooknostic-prompt-<message id with capitals as . and lower case>`, and `text` is the rendered `<context key=...>` block. Promoted with `promote-audits.mjs prompt-context` |
| instructions/prompt-context-2.2.0.json, instructions/prompt-context-2.4.6.json | extracted from captured requests | The same drives: for each turn (two prompts, a compaction, a third prompt), the prompt's message id and, for every message of that turn's first agent request, its role and its `<context>` and `<system-update>` fragments. The rest of each request, including the system prompt with its local paths, is left out. `concurrent` holds two more sessions, whose second prompt was posted, steered or queued, while the first prompt's 4 s shell call ran: each prompt hook call and execution event in order, and every agent request's roles, user prompt texts and fragments |

The playback hook's context text and the loopback model's replies are
constructed. Windows paths are redacted as above. Procedure and limits:
`.capture/opencode-v2`, "Prompt context as an instruction entry", and
`.capture/opencode-v2-routes`.

## 2.4.6 harness-watch drift

| Case | Provenance | Observation |
| --- | --- | --- |
| context-watch-linux-246 | captured | 2.4.6, Linux, harness-watch dry run 48231874915, artifact `drift-verdict-opencode-v2`, `captured-opencode-v2/events.jsonl` (SHA-256 `e06d43e3309e4ff5181f3aa25bc4e1066b2d2b1aeeb5a9ee7d364f66ead1cd83`): the first `context` snapshot, the run's only new shape. Against context-watch-linux it lacks the `generate_image` and `generate_video` tools; nothing else differs. The shell tool still states `Commands run on Linux using bash.` Promoted with `promote-audits.mjs watch-variants` |

The run's shell `execute.before` and `execute.after` matched committed shapes,
so only the context variant was promoted. The container paths contain no
capturing account. As elsewhere in this directory, the canonical
`harness.version` is the adapter's reference build. Procedure and limits:
`.capture/opencode-v2`, "2.4.6 harness-watch drift".

## 2.5.0

| Case | Provenance | Observation |
| --- | --- | --- |
| remote/observations-sse-retry.json | captured + constructed scenario labels | 2.5.0, Windows, `drive.mjs remote` and `drive.mjs remote-legacy`. Under default protocol selection, the legacy SSE endpoint gets two connection attempts, each a `server/discover` POST then an `initialize` POST, every one answered 405, and no GET. With `protocol: "legacy"` it gets one `initialize` POST and no GET, as before. The peer's replies are constructed (`remote-mcp.mjs`). Promoted with `promote-remote.mjs --as` |

The drives used a native scratch install on 2026-12-09, isolated state and the
loopback model; model replies and tool arguments were scripted. The Windows
files are redacted as above. Procedure and limits: `.capture/opencode-v2`,
"2.5.0".

## 2.6.6 harness-watch drift

| Case | Provenance | Observation |
| --- | --- | --- |
| tool-after-watch-linux-266 | captured | 2.6.6, Linux, harness-watch run 50933090359, artifact `drift-verdict-opencode-v2`, `captured-opencode-v2/events.jsonl` (SHA-256 `9818a0228ea9160e1665ac73a00961cff2550fef67e891da38e9bc1b1cd32b08`): the first shell `execute.after` snapshot whose shape differs from every committed fixture. Against tool-after-watch-linux it adds `result.output.truncated` (boolean), and the empty command's `result.content` text is `(no output, exit code 0)` instead of `(no output)`. Nothing else differs. Promoted with `promote-audits.mjs watch-variants` |

The run's other compared variants matched committed shapes, so only the shell
`execute.after` variant was promoted. The container paths contain no capturing
account. As elsewhere in this directory, the canonical `harness.version` is the
adapter's reference build. Procedure and limits: `.capture/opencode-v2`,
"2.6.6 harness-watch drift".

## 2.6.7 harness-watch drift

| Case | Provenance | Observation |
| --- | --- | --- |
| context-watch-linux-267 | captured | 2.6.7, Linux, harness-watch run 52316105847, artifact `drift-verdict-opencode-v2`, member `captured-opencode-v2-1798468742-3043-13367/events.jsonl` (SHA-256 `3d90cbde203d9b97688965a28f32163092c85c40b1815811cb6e899f26b203d2`): the first `context` snapshot whose shape differs from every committed fixture. Against context-watch-linux-246, `tools.read.input.properties.limit` replaces `minimum: 0` with `exclusiveMinimum: 0`. No other comparator-visible shape differences; the raw capture also carries changed tool descriptions and system instructions (including a `core/temp-dir` entry), which the shape comparator does not compare. Promoted with `promote-audits.mjs watch-variants` |

The run's other compared variants matched committed shapes, so only the context
variant was promoted. The container paths contain no capturing account. As
elsewhere in this directory, the canonical `harness.version` is the adapter's
reference build. Procedure and limits: `.capture/opencode-v2`, "2.6.7
harness-watch drift".
