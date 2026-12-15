import type { CapabilityEvidence, CapabilityProfile } from "@hooknostic/core";

/** The 0.84 line: no native MCP channel. */
export const PI_LEGACY_RANGE = ">=0.84 <1";
/**
 * The 1.x line, whose evidence (1.3.0) establishes native MCP and the MCP
 * identity tool_result states. Every profile and declaration for that line
 * uses this range, so widening it moves them together.
 */
export const PI_RANGE = ">=1 <2";

/** The 0.84.4 feature probes; profiles for `>=0.84 <1` cite them. */
export const piLegacyFeatureValidation = {
  version: "0.84.4",
  date: "2026-10-14",
  method: "live-probe" as const,
  artifact: ".capture/pi/FEATURES.md",
  what: "Isolated loopback probes: actual interpreters on Windows and Linux, file-tool hook payloads, project and installed-package skill text and invocation gates, and the settled session branch's final assistant message.",
};

const piLegacyCompletionEdgesValidation = {
  version: piLegacyFeatureValidation.version,
  date: "2026-10-14",
  method: "live-probe" as const,
  artifact: ".capture/pi/FEATURES.md",
  what: "Credential-free RPC probes on Windows reused one session across HTTP errors, in-flight cancellation, a successful retry, retry cancellation and subsequent successful turns, then reopened it from disk. Settled branch tips carried current success ids or unsuccessful messages; generated-extension playback verifies final fields and avoids stale responses.",
};

/**
 * The 0.84.4 stop-prevention capture (`.capture/pi/README.md`, "Stop
 * prevention on 0.84.4"): what the `>=0.84 <1` rating of turn.stop.prevent
 * rests on.
 */
export const piLegacyStopPreventValidation = {
  id: "pi-stop-prevent-0.84.4",
  version: piLegacyFeatureValidation.version,
  date: "2026-12-09",
  method: "live-probe" as const,
  artifact: ".capture/pi/stop-prevent-evidence",
  what: "probe-sessions stop-prevent-* on Windows, five runs per surface, prompt intact: the generated extension's turn.stop hook prevented the stop of a run that finished normally. Over RPC and in the interactive TUI, pi started another agent run, and its model request carried the hook's reason as a user-role message. In print mode, pi took the posted message and fired that run's agent_start, then printed the first reply and exited 0 with one model request.",
};

/** The reference build's feature probes (`.capture/pi/feature-evidence/1.3.0`). */
export const piFeatureValidation = {
  version: "1.3.0",
  date: "2026-10-19",
  method: "live-probe" as const,
  artifact: ".capture/pi/FEATURES.md",
  what: "The isolated loopback feature probes repeated on Windows and Linux: Git Bash or a shellPath-selected PowerShell and Windows PowerShell on Windows; bash, dash, zsh, fish, and tcsh on Linux; read/write/edit/grep/find/ls payloads; project, .agents, ancestor, and package skill gates; and the settled branch's final message all matched 0.84.4, apart from tool_result's added structuredContent.",
};

/**
 * The schema-derived reading of the 1.x builds before the reference one: the
 * MCP identity and output-replacement facts the 1.3.0 captures established
 * hold in each installed package's source, so `>=1 <2` rests on more than the
 * reference build for them.
 */
const piEarlierMcpSourceValidations = ["1.0.0", "1.1.0", "1.2.0"].map((version) => ({
  version,
  date: "2026-10-20",
  method: "schema-derived" as const,
  artifact: ".capture/pi-mcp/README.md",
  what: `installed @earendil-works/pi-coding-agent and pi-agent-core ${version} dist, read as in 1.3.0: every MCP server tool result carries details {server, tool}; the tool is registered by the built-in mcp extension, so pi.getAllTools() reports builtin:mcp for it; the extension runner and the agent loop drop structuredContent a content replacement does not supply, nested codemode calls included; and codemode resolves an output-schema tool to structuredContent only while the result has one`,
}));

const piCompletionEdgesValidation = {
  version: piFeatureValidation.version,
  date: "2026-10-19",
  method: "live-probe" as const,
  artifact: ".capture/pi/FEATURES.md",
  what: "The nine-run RPC completion probe repeated on Windows: every branch tip kept its stopReason, the successful retry still settled once, and the reopened session appended its reply. agent_settled now also carries aborted, true only after in-flight cancellation.",
};

/**
 * probe-abort-prevent: a turn.stop hook preventing the first stop, against runs
 * that did not complete and stops that went stale while the hook ran. One
 * redacted summary per build and phase (before, reviewed, after). `stale` says
 * what that line did with a prompt, a command or new_session during the hook.
 * Its `control` case saw the continuation by effect: a second model request,
 * after the posted custom message (ADR-0043).
 */
function piAbortPreventValidation(version: string, stale: string) {
  return {
    id: `pi-abort-prevent-${version}`,
    version,
    date: "2026-12-09",
    method: "live-probe" as const,
    artifact: ".capture/pi/abort-prevent-evidence",
    what: `probe-abort-prevent on Windows, with a turn.stop hook preventing the first stop. Before the fix, every abort (RPC, TUI Esc, during a tool), failed request, cancelled or exhausted retry, and queued shell result after an abort or failure got another run; after it none did, turn.stop was still dispatched once, and a completed run still continued. ${stale}`,
  };
}

/**
 * probe-settle-delivery: how plain pi hands agent_settled to extensions, and
 * whether an extension can withdraw a continuation pi holds behind a prompt.
 */
function piSettleDeliveryValidation(version: string, what: string) {
  return {
    id: `pi-settle-delivery-${version}`,
    version,
    date: "2026-12-09",
    method: "live-probe" as const,
    artifact: ".capture/pi/settle-delivery-evidence",
    what: `probe-settle-delivery on Windows, plain pi against the loopback model: ${what}`,
  };
}
// The capability matrix both profiles rate, with rationales citing the build
// and fixture directory each profile's evidence comes from. `overrides`
// replaces a cell whose rationale differs on that line.
function piMatrix(
  version: string,
  fixtureDir: string,
  overrides: CapabilityProfile["matrix"] = {},
): CapabilityProfile["matrix"] {
  return {
    "session.start.observe": {
      level: "exact",
    },
    "prompt.before.observe": {
      level: "exact",
    },
    "prompt.before.context.add": {
      level: "exact",
      rationale: `before_agent_start result {message} injects a custom message that rides along into the turn (verified by effect on ${version})`,
    },
    "model.request.before.observe": {
      level: "exact",
      rationale:
        "the context event fires before each LLM call with the message array the call will use -- the same per-call semantics as model.request.before (a single user turn produces several)",
    },
    "model.request.before.context.add": {
      level: "exact",
      rationale: `context result {messages} replaces the message array (AgentMessage[], which carries no system role): injected context rides as a custom message the model sees verbatim (verified by effect on ${version}; a system-role entry would be dropped by pi's message conversion)`,
    },
    "tool.before.observe": {
      level: "exact",
    },
    "tool.before.block": {
      level: "exact",
      rationale: `tool_call result {block: true, reason} blocks execution and surfaces the reason to the model (verified by effect on ${version})`,
    },
    "tool.before.input.replace": {
      level: "exact",
      rationale: `tool_call event.input is mutated in place and the harness executes the mutated input without re-validation (verified by effect on ${version})`,
    },
    "tool.after.observe": {
      level: "exact",
    },
    "tool.after.output.replace": {
      level: "approximate",
      rationale: `tool_result result {content} replaces text output the model sees (verified by effect on ${version}); non-string portable outputs are JSON-serialized into one text part, changing their type and semantics`,
    },
    "tool.error.observe": {
      level: "emulated",
      rationale: `pi has no dedicated tool-error event. tool.error reports the failure of a tool that executed, which pi surfaces through tool_result with isError: true (captured, fixtures/pi/${fixtureDir}/tool-result-error). An invocation attempt pi rejects before execution is not reported: a call whose arguments fail schema validation, or that names an unknown tool, fires tool_execution_start and tool_execution_end but neither tool_call nor tool_result; a call a tool_call handler blocks, or the call whose tool_call aborts the run, also fires tool_call, and still no tool_result (live-probe on ${version}, .capture/pi/README.md)`,
    },
    "context.compact.before.observe": {
      level: "exact",
    },
    "context.compact.before.block": {
      level: "exact",
      rationale: `session_before_compact result {cancel: true} suppresses compaction (verified by effect on ${version})`,
    },
    "context.compact.after.observe": {
      level: "exact",
    },
    "turn.stop.observe": {
      level: "emulated",
      rationale:
        "pi has no idle event; agent_settled fires after an agent run fully settles (no retry, compaction, or queued continuation remains), the closest semantic match to a turn boundary",
    },
    // Each line states its own evidence for this cell in an override.
    "turn.stop.prevent": {
      level: "emulated",
      rationale:
        "no stop-prevention channel exists; prevent is delivered by sendMessage({triggerTurn: true}) from agent_settled, which is meant to start another agent turn",
    },
    "session.end.observe": {
      level: "emulated",
      rationale:
        "session_shutdown fires before the extension runtime is torn down on quit, reload, or session replacement -- the closest pi channel to a session end, and per-reload rather than strictly per-session",
    },
    // agent.start/agent.stop are deliberately unrated: pi's agent_start/
    // agent_end are per-prompt loop events, not subagent lifecycles, and the
    // portable events are subagent-scoped (Claude maps them to
    // SubagentStart/SubagentStop). No pi channel maps to them.
    ...overrides,
  };
}

/**
 * `matrix` with `evidence` cited on each of `cells` (ADR-0043): both
 * lines share piMatrix, and each cites its own build's probes.
 */
function citing(
  matrix: CapabilityProfile["matrix"],
  evidence: readonly CapabilityEvidence[],
  cells: readonly (keyof CapabilityProfile["matrix"])[],
): CapabilityProfile["matrix"] {
  const cited = { ...matrix };
  for (const cell of cells) {
    const entry = cited[cell];
    if (entry === undefined) throw new Error(`pi profile: ${cell} is not rated, so it cannot cite evidence`);
    cited[cell] = { ...entry, evidence: [...(entry.evidence ?? []), ...evidence] };
  }
  return cited;
}

// These fields are already decoded verbatim in the captured session-start,
// session-shutdown, session-before-compact, and tool-* fixtures (ADR-0027).
const piFields: CapabilityProfile["fields"] = {
  "turn.stop.lastMessage": {
    level: "exact",
    rationale:
      "The shim reads the final successful assistant message from the settled context's sessionManager.getBranch(); native event.raw remains unchanged.",
  },
  "turn.stop.correlation.turnId": {
    level: "exact",
    rationale:
      "The native session entry id of the final successful assistant message; no prompt-side id is claimed because that entry does not yet exist before_agent_start.",
  },
  "session.start.how": { level: "exact" },
  "session.end.reason": { level: "exact" },
  "context.compact.before.trigger": { level: "exact" },
  "tool.before.correlation.toolCallId": { level: "exact" },
  "tool.after.correlation.toolCallId": { level: "exact" },
  "tool.error.correlation.toolCallId": { level: "exact" },
};

/**
 * pi capability data. pi extensions are persistent in-process modules (like
 * OpenCode plugins), so the generated shim never exposes module lifetime as
 * portable state (ADR-0002). Every rated cell traces to `.capture/pi/README.md`
 * (captured / verified-by-effect on the profile's builds) or to the installed
 * package's published type definitions (schema-derived); absent cells are
 * unsupported, by omission.
 *
 * pi has no permission-ask mechanism on either line, so that capability is
 * deliberately unrated rather than approximated. MCP servers are a projection
 * component, not a hook capability: 1.x's native MCP client is rated in
 * project.ts and project-agent-plugin.ts (`.capture/pi-mcp`), and its tools
 * classify as `mcp` (toolmap.ts). The scheduled-playback record rolls in the
 * `>=1 <2` line's records, and lands in the profile covering its build
 * ({@link splitAtModel}).
 */
const piLines: CapabilityProfile[] = [
  {
    range: PI_LEGACY_RANGE,
    source: {
      date: "2026-09-27",
      validatedOn: [
        piLegacyFeatureValidation,
        piLegacyCompletionEdgesValidation,
        piAbortPreventValidation(
          piLegacyFeatureValidation.version,
          "A prompt, tree navigation or new_session while the stop hook waited ran at once, and no continuation followed. With an earlier extension holding both stops while a second prompt ran, the failed first run was continued at 5e47d9ef and not once each stop was attributed to its run (held-settles).",
        ),
        piSettleDeliveryValidation(
          piLegacyFeatureValidation.version,
          "with an earlier extension holding settles while a second prompt ran, a later extension was handed them late and out of order: the second run's first (late-settle), or the first run's after the second run's reply (held-both); a run another extension started with sendMessage({triggerTurn: true}) fired no before_agent_start, as a retry does, and its settle came before the held one (held-triggered); a continuation posted from a held settle ran after the second prompt's run, and no before_agent_start fired for it",
        ),
        {
          version: "0.84.4",
          date: "2026-09-27",
          method: "captured",
          artifact: "fixtures/pi/0.84",
          what: "Windows --tools powershell loopback session captured the native {command} tool_call and tool_result payloads; shell normalization now uses that observed key",
        },
        {
          version: "0.84.4",
          date: "2026-09-27",
          method: "captured",
          artifact: "fixtures/pi/0.84",
          what: "before-agent-start-isolated: before_agent_start captured in a fresh project and agent home against the loopback model: no user skills, context files, or third-party tool snippets; retained alongside the original populated fixture",
        },
        {
          version: "0.84.4",
          date: "2026-09-27",
          method: "captured",
          artifact: "fixtures/pi/0.84",
          what: "live extension event payloads incl. in-place tool_call input mutation and tool_result replacement",
        },
        {
          id: "pi-effect-probes-0.84.4",
          version: "0.84.4",
          date: "2026-09-27",
          method: "live-probe",
          artifact: ".capture/pi/README.md",
          what: "original effect probes verified tool_call block, input rewrite, tool_result replace, system-prompt injection, compaction cancel, turn injection, and context replacement; the driver's shell-split prompts invalidate its input-event cadence conclusion",
        },
        {
          version: "0.84.4",
          date: "2026-09-27",
          method: "live-probe",
          artifact: ".capture/pi/README.md",
          what: "isolated single-prompt loopback runs: one full-text input event per print-mode prompt; {action:handled} on that event suppressed before_agent_start, agent_start, and all model requests in both input probes; other modes remain unverified",
        },
        {
          version: "0.84.4",
          date: "2026-09-27",
          method: "schema-derived",
          artifact: ".capture/pi/README.md",
          what: "installed @earendil-works/pi-coding-agent 0.84.4 type definitions and loader/compaction source: event surface, tool input shapes, extension discovery rules",
        },
        {
          version: "0.84.4",
          date: "2026-09-27",
          method: "live-probe",
          artifact: ".capture/pi/README.md",
          what: "Halogen Qwen 3.8 Flash Next drove a real bash exchange in an isolated Pi session; both streaming requests succeeded, the command marker was observed in tool_result, and captured lifecycle/tool shapes matched the committed fixtures. This direct provider probe does not validate the scheduled llm transport or unexercised effects.",
        },
        {
          version: "0.84.4",
          date: "2026-12-08",
          method: "live-probe",
          artifact: ".capture/pi/README.md",
          what: "Windows loopback tool-failure probe: a call failing schema validation or naming an unknown tool fired tool_execution_start and tool_execution_end (isError) but neither tool_call nor tool_result; a blocked call, and the first call of a batch aborted from its tool_call, fired tool_execution_start, tool_call and tool_execution_end (isError) but no tool_result, and the batch's second call fired no event; truncated JSON arguments were repaired and the command ran through tool_call and tool_result",
        },
        piLegacyStopPreventValidation,
      ],
      notes: [
        "https://pi.dev/ (fetched 2026-09-27); installed package dist type definitions are the schema-derived source",
      ],
    },
    fields: piFields,
    // Playback runs no 0.84 build, so these rest on the 0.84.4 probes alone
    // (.capture/pi/README.md, "Captured facts": each "verified by effect").
    matrix: citing(
      piMatrix("0.84.4", "0.84", {
        // The scoped 0.84.4 capture ADR-0043 called for (stop-prevent) rates
        // this cell: the original effect probe counted two agent_start events
        // from a launcher that split the prompt, and print mode fires a second
        // agent_start for a run that never sends a request. The abort-prevent
        // and settle-delivery probes observed the guards and the attribution
        // limits on the same build.
        "turn.stop.prevent": {
          level: "approximate",
          rationale:
            "no stop-prevention channel exists; prevent is delivered by sendMessage({triggerTurn: true}) from agent_settled. Over RPC and in the interactive TUI, pi then starts another agent run, and its model request carries the reason as a user-role message (stop-prevent-rpc, stop-prevent-tui; verified by effect on 0.84.4, .capture/pi/stop-prevent-evidence). Approximate for two reasons. Print mode (-p) does not continue: pi takes the message and starts the run, then prints the first reply and exits before that run's model request, so there the prevention has no effect (stop-prevent-print; verified by effect on 0.84.4). And pi 0.84.4 cannot always say which run a stop ends. While an earlier extension holds a run's stop, the next prompt's run starts at once, and the held stop arrives late: after that run's reply (held-both), or after that run's own stop, in reverse order (late-settle). A run another extension starts with sendMessage({triggerTurn: true}) fires no before_agent_start, as a retry does, and its stop arrives before the held one (held-triggered), so the shim cannot tell it from a retry of the held run (verified by effect on 0.84.4, .capture/pi/settle-delivery-evidence). What the shim can tell, it guards. On a run that did not complete, whose last assistant message (from the run's own message_end events) stopped on aborted or error, as after an RPC abort (rpc-abort), Esc in the TUI (tui-esc), an abort during a tool (rpc-abort-tool), a failed request (rpc-error), or a cancelled or exhausted retry (rpc-retry-abort, rpc-retry-exhausted), with or without a queued shell result (queued-bash-abort, queued-bash-error), and on a stop whose run the shim cannot tell, as when two runs were open (held-settles), preventStop is refused in dispatch with an HN401 before it ends the dispatch, so the hooks after it still run, and nothing is posted. Nor is a prevention posted when a prompt (stale-prompt), tree navigation (stale-tree) or new_session (stale-session) arrived while the stop hooks ran (verified by effect on 0.84.4, .capture/pi/abort-prevent-evidence).",
          evidence: [
            { record: piLegacyStopPreventValidation.id },
            { record: `pi-abort-prevent-${piLegacyFeatureValidation.version}` },
            { record: `pi-settle-delivery-${piLegacyFeatureValidation.version}` },
          ],
        },
      }),
      [{ record: "pi-effect-probes-0.84.4" }],
      [
        "prompt.before.context.add",
        "model.request.before.context.add",
        "tool.before.block",
        "tool.before.input.replace",
        "tool.after.output.replace",
        "context.compact.before.block",
      ],
    ),
  },
  {
    range: PI_RANGE,
    source: {
      date: "2026-10-19",
      validatedOn: [
        piFeatureValidation,
        piCompletionEdgesValidation,
        ...[piFeatureValidation.version, "1.8.0"].map((version) =>
          piAbortPreventValidation(
            version,
            "A prompt or extension command sent while the stop hook waited ran after it and before the posted continuation, which the shim cannot see; new_session ran during it, and no continuation followed. With an earlier extension holding both stops, pi held the second prompt, and the failed first run was not continued (held-settles).",
          ),
        ),
        ...(
          [
            [piFeatureValidation.version, "error"],
            ["1.8.0", "aborted"],
          ] as const
        ).map(([version, stopReason]) =>
          piSettleDeliveryValidation(
            version,
            `a prompt sent while an extension held agent_settled waited for it, so settles reached a later extension in order, and a run another extension started fired before_agent_start (custom) after the held settle; a continuation posted from the held settle ran after that prompt's run, also after a failed one; a throw from its before_agent_start was reported and ignored, and ctx.abort() there or at agent_start skipped its model request but recorded an ${stopReason} assistant message and left the hidden continuation in the next prompt's request`,
          ),
        ),
        // scheduled-playback:begin
        {
          version: "1.10.0",
          date: "2026-12-14",
          method: "live-probe",
          artifact: ".capture/harness-playback",
          what: "scheduled model-free playback vs a newer build: artifact discovery, rewrite/block markers, and lifecycle events verified",
        },
        // scheduled-playback:end
        {
          version: "1.3.0",
          date: "2026-10-19",
          method: "captured",
          artifact: "fixtures/pi/1.3",
          what: "Loopback sessions from .capture/pi/probe-sessions.mjs on Windows captured lifecycle, bash, PowerShell, exit-7 error, isolated and populated before_agent_start, RPC compaction, and cancelled compaction payloads; against 0.84.4 they add messageType, systemPromptOptions sections, structuredContent, and agent_settled.aborted, and remove nothing the adapter decodes",
        },
        {
          id: "pi-custom-continuation-1.3.0",
          version: "1.3.0",
          date: "2026-10-19",
          method: "captured",
          artifact: "fixtures/pi/1.3",
          what: "before-agent-start-custom: a sendMessage({triggerTurn: true}) continuation from agent_settled fires a second before_agent_start with messageType custom, its message, and no prompt (0.84.4 fired none); prompt.before declines that run",
        },
        {
          id: "pi-compact-cancel-1.3.0",
          version: "1.3.0",
          date: "2026-10-19",
          method: "live-probe",
          artifact: ".capture/pi/README.md",
          what: "compact-cancel: {cancel: true} from session_before_compact produced session_compact_failed with aborted: true, no session_compact, and no summarization request",
        },
        {
          version: "1.3.0",
          date: "2026-10-19",
          method: "live-probe",
          artifact: ".capture/harness-playback/",
          what: "HOOKNOSTIC_PLAYBACK=pi on Windows and the scheduled Linux run: tool block, shell rewrite, output replacement, prompt and per-request context, stop prevention, completion fields across errors, cancellation, retry and resume, and project and package skills with their hook all verified by effect",
        },
        {
          version: "1.3.0",
          date: "2026-10-19",
          method: "schema-derived",
          artifact: ".capture/pi/README.md",
          what: "installed @earendil-works/pi-coding-agent 1.3.0 type definitions and CHANGELOG from 0.85.0: no event the adapter maps was renamed or removed, tool input shapes are unchanged, no permission event exists, and native MCP arrived in 0.99.0",
        },
        {
          version: "1.3.0",
          date: "2026-10-20",
          method: "live-probe",
          artifact: ".capture/pi-mcp/README.md",
          what: "Linux loopback probes: a tool_result handler's {content} kept an MCP tool's original output, structured content included, out of the next model request on a direct call and out of the value a codemode script returned, where a control without it carried the original; pi.getAllTools() reported builtin:mcp for native server tools, direct and nested, and the registering file for another extension's mcp__ tool, which also replaced a native tool under its name",
        },
        {
          version: "1.3.0",
          date: "2026-10-20",
          method: "live-probe",
          artifact: ".capture/harness-playback/",
          what: "HOOKNOSTIC_PLAYBACK=pi on Linux: the generated extension gave the fixture server's codemode-nested call tool.mcp on tool.after from pi.getAllTools() and none on tool.before, and its MCP-only output replacement reached the model in place of the fixture's output",
        },
        ...piEarlierMcpSourceValidations,
        {
          id: "pi-session-start-notice-1.3.0",
          version: "1.3.0",
          date: "2026-10-30",
          method: "live-probe",
          artifact: ".capture/pi/README.md",
          what: "Session-start notices over the loopback model on Windows: ctx.ui.notify, setStatus, setWidget and setTitle from session_start reached no model request for any reason. RPC emitted each as an extension_ui_request for startup, new, resume and fork. The TUI rendered status, widget and title for every reason and a warning notify for all but a --continue launch; Pi's own status line replaced an info notify after reload, resume and fork. Print mode (hasUI false) showed none. A displayed pi.sendMessage reached every next request. --continue and --fork launches reported reason startup",
        },
        {
          id: "pi-session-start-notice-1.4.0",
          version: "1.4.0",
          date: "2026-10-30",
          method: "live-probe",
          artifact: ".capture/pi/README.md",
          what: "Session-start notice probe repeated on 1.4.0 with the same result as 1.3.0 for every surface and reason",
        },
        {
          version: "1.3.0",
          date: "2026-12-08",
          method: "live-probe",
          artifact: ".capture/pi/README.md",
          what: "Windows loopback probes: a bash call that exited 7 fired tool_call and tool_result; a call failing schema validation, with unparseable arguments, or naming an unknown tool fired tool_execution_start and tool_execution_end (isError) but neither tool_call nor tool_result; a call another tool_call handler blocked, and the first call of a batch aborted from its tool_call, fired tool_execution_start, tool_call and tool_execution_end (isError) but no tool_result; the aborted batch's second call fired no event. Closing the TUI's pseudoconsole exited pi with code 1 and no session_shutdown",
        },
        {
          version: "1.3.0",
          date: "2026-12-08",
          method: "live-probe",
          artifact: ".capture/pi-mcp/README.md",
          what: "Windows loopback probe: an MCP call sending a numeric string for an integer and a single string for an array failed validation (tags: must be array), directly and from codemode, so it reached neither tool_call nor tool_result and the server received no call",
        },
        {
          version: "1.5.2",
          date: "2026-12-08",
          method: "live-probe",
          artifact: ".capture/pi/README.md",
          what: "Session-start notice probe on Windows: RPC new_session, switch_session, fork and clone each still fired session_start twice (ten starts for six steps), as on 1.3.0",
        },
        {
          version: "1.6.0",
          date: "2026-12-08",
          method: "live-probe",
          artifact: ".capture/pi/README.md",
          what: "Session-start notice probe on Windows: RPC fired session_start once per session replacement, and a sendMessage from the startup handler reached stdout (#10470). Closing the TUI's pseudoconsole exited pi with code 1 and no session_shutdown",
        },
        {
          version: "1.6.1",
          date: "2026-12-08",
          method: "live-probe",
          artifact: ".capture/pi/README.md",
          what: "Closing the TUI's pseudoconsole on Windows fired session_shutdown with reason quit, and pi exited 0",
        },
        {
          version: "1.8.0",
          date: "2026-12-08",
          method: "live-probe",
          artifact: ".capture/pi/README.md",
          what: "Windows loopback probes: tool failures behaved as on 1.3.0 except that the aborted batch's second call also fired tool_execution_start and tool_execution_end (Operation aborted, #9986), so the batch gave two start/end pairs, one tool_call, and no tool_result; RPC fired session_start once per replacement and print and TUI matched 1.3.0; closing the TUI's pseudoconsole fired session_shutdown with reason quit and pi exited 0",
        },
        {
          version: "1.8.0",
          date: "2026-12-08",
          method: "live-probe",
          artifact: ".capture/pi-mcp/README.md",
          what: 'Windows loopback probes: an MCP call sending {count: "42", tags: "one"} reached tool_call with the coerced input {count: 42, tags: ["one"]}, directly and as a codemode nested call; the next model request kept the direct call\'s original argument text, and for codemode the original script with the uncoerced literal; setting count in place to "seven", which the integer schema rejects, from tool_call delivered "seven" to the server, so the mutated input was not validated again; the extension-direct and codemode-nested tool_call and tool_result payloads matched fixtures/pi/1.3 apart from ctx.cwd',
        },
        {
          version: "1.8.0",
          date: "2026-12-08",
          method: "live-probe",
          artifact: ".capture/pi/FEATURES.md",
          what: "The Windows default bash, and bash with SHELL naming Windows PowerShell, still ran Git Bash with the same process ancestry as 1.3.0",
        },
        {
          version: "1.10.0",
          date: "2026-12-14",
          method: "captured",
          artifact: "fixtures/pi/1.3",
          what: "before-agent-start-isolated-1.10, before-agent-start-1.10 and before-agent-start-custom-1.10: Windows loopback sessions from .capture/pi/probe-sessions.mjs; every before_agent_start adds systemPromptOptions.model {id, name, provider}, and is otherwise the 1.3.0 shape: a submitted prompt still has messageType user and prompt, a custom-message continuation still has messageType custom, its message, and no prompt; the scheduled Linux drift capture (harness-watch run 49413878041) matched the isolated one",
        },
        {
          version: "1.10.0",
          date: "2026-12-14",
          method: "schema-derived",
          artifact: "fixtures/pi/1.3/README.md",
          what: "installed 1.10.0 dist/core/system-prompt.d.ts adds the optional BuildSystemPromptOptions.model (SystemPromptModel {id, name, provider}), and dist/core/extensions/types.d.ts declares the before_agent_start union exactly as 1.3.0 does",
        },
      ],
      notes: [
        "Installed package CHANGELOG.md and dist/core/extensions/types.d.ts (read 2026-10-19) are the schema-derived source; 1.2.0 made before_agent_start a messageType union",
        "pi coerces tool arguments against the tool's JSON Schema before tool_call, MCP tools included, so tool.input is the coerced value rather than the model's text, and a call 1.3.0 rejected in validation now reaches the hooks (live-probe comparing 1.3.0 with 1.8.0, .capture/pi-mcp/README.md). That the change arrived in 1.5.0, for plain JSON Schema tools (numeric strings to numbers, a single value to an array), is changelog-derived",
      ],
    },
    fields: piFields,
    matrix: citing(
      piMatrix("1.3.0", "1.3", {
        "session.start.notify": {
          level: "approximate",
          rationale:
            "ctx.ui.notify at warning level from session_start reached no model request and shows in the TUI and as an RPC extension_ui_request. Print mode has no UI and shows nothing, and a --continue launch paints no notify. Info level is not used: Pi's own status line replaced it after reload, resume and fork (.capture/pi/README.md).",
          evidence: [{ record: "pi-session-start-notice-1.3.0" }, { record: "pi-session-start-notice-1.4.0" }],
        },
        "tool.after.output.replace": {
          level: "approximate",
          rationale:
            "tool_result result {content} replaces text output the model sees (verified by effect on 1.3.0), and pi drops the structuredContent it does not also supply, so a codemode script that would receive an MCP tool's structured result gets the replacement text instead (verified by effect on 1.3.0, .capture/pi-mcp; schema-derived for 1.0.0 to 1.2.0); non-string portable outputs are JSON-serialized into one text part, changing their type and semantics",
        },
        "prompt.before.observe": {
          level: "exact",
          rationale:
            "before_agent_start with messageType user carries the submitted prompt; a run started by a custom message has no user prompt and is declined",
        },
        "model.request.before.context.add": {
          level: "exact",
          rationale:
            "context result {messages} replaces the message array, from which pi withholds system messages since 0.87: injected context rides as a custom message the model sees verbatim (verified by effect on 1.3.0)",
        },
        "turn.stop.prevent": {
          level: "approximate",
          rationale:
            "no stop-prevention channel exists; prevent is delivered by sendMessage({triggerTurn: true}) from agent_settled, which starts another agent run (verified by effect on 1.3.0); since 1.2 that run fires a custom-message before_agent_start, which prompt.before declines. Approximate because the continuation can run after another run: pi 1.x holds a prompt or extension command sent while agent_settled handlers run, and the continuation posted from them, and runs both afterwards in arrival order, so the continuation follows that prompt's run even when it was cancelled or failed. Nothing can withdraw it then: before_agent_start cannot cancel a run and a throw there is ignored, and ctx.abort() replaces the run with an aborted one whose hidden message still reaches the model in the next turn (verified by effect on 1.3.0 and 1.8.0). Otherwise the shim guards it. On a run that did not complete, flagged agent_settled.aborted or whose last assistant message (from the run's own message_end events) stopped on aborted or error (failed, exhausted and cancelled retries settle with aborted false), or on a stop whose run the shim cannot tell (none open, or more than one open when it arrives), preventStop is refused in dispatch with an HN401 before it ends the dispatch, so the hooks after it still run, and nothing is posted; the branch is not read for this, since a shell result queued during the run follows that message. Nor is a prevention posted when, once the stop hooks return, a newer run started, pi is busy, the session changed (new_session during the hooks), or the settled leaf left the branch (verified by effect on 1.3.0 and 1.8.0)",
          // The captured second before_agent_start, carrying the posted message:
          // the stop-prevent drive accepts two requests here, so it cannot show it.
          // The abort-prevent and settle-delivery probes observed the guards
          // and the held continuation that make it approximate.
          evidence: [
            { record: "pi-custom-continuation-1.3.0" },
            ...[piFeatureValidation.version, "1.8.0"].flatMap((version) => [
              { record: `pi-abort-prevent-${version}` },
              { record: `pi-settle-delivery-${version}` },
            ]),
          ],
        },
        "tool.error.observe": {
          level: "emulated",
          rationale:
            "pi has no dedicated tool-error event. tool.error reports the failure of a tool that executed, which pi surfaces through tool_result with isError: true (captured, fixtures/pi/1.3/tool-result-error). An invocation attempt pi rejects before execution is not reported: a call whose arguments fail schema validation or are not valid JSON, or that names an unknown tool, fires tool_execution_start and tool_execution_end but neither tool_call nor tool_result; a call a tool_call handler blocks, or the call whose tool_call aborts the run, also fires tool_call, and still no tool_result; a later call of that aborted batch fires tool_execution_start and tool_execution_end on 1.8.0 and no event on 1.3.0 (live-probe on 1.3.0 and 1.8.0, .capture/pi/README.md)",
        },
        "session.end.observe": {
          level: "emulated",
          rationale:
            "session_shutdown fires before the extension runtime is torn down on quit, reload, or session replacement -- the closest pi channel to a session end, and per-reload rather than strictly per-session. On Windows, closing the terminal emitted it with reason quit on 1.6.1 and 1.8.0; 1.3.0 and 1.6.0 exited without it (live-probe, .capture/pi/README.md)",
        },
      }),
      // Compaction is inconclusive in playback; the RPC probe cancelled it.
      [{ record: "pi-compact-cancel-1.3.0" }],
      ["context.compact.before.block"],
    ),
  },
];

/**
 * The first pi build whose before_agent_start is captured carrying the model
 * (ADR-0049): 1.10.0. Its changelog adds the field in 1.9.1, but also says
 * 1.10.0 fixed it reporting the last reload's model after a switch, so 1.9.x
 * is not rated (decision 5), and no 1.9.x build is captured.
 */
export const PI_MODEL_FLOOR = "1.10.0";
/** The 1.x builds before {@link PI_MODEL_FLOOR}. */
export const PI_BEFORE_MODEL_RANGE = `>=1 <${PI_MODEL_FLOOR}`;
/** The 1.x builds from {@link PI_MODEL_FLOOR}: the only profile that rates `model`. */
export const PI_MODEL_RANGE = `>=${PI_MODEL_FLOOR} <2`;

/** Whether `version` (x.y.z) is before {@link PI_MODEL_FLOOR}. Records name plain builds. */
function beforeModelFloor(version: string): boolean {
  const [a, b] = [version, PI_MODEL_FLOOR].map((v) => v.split(/[.-]/).slice(0, 3).map(Number)) as [number[], number[]];
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i]! < b[i]!;
  return false;
}

/** A matrix with each cell's record evidence dropped: those records name builds of the other profile. */
function withoutRecordEvidence(matrix: CapabilityProfile["matrix"]): CapabilityProfile["matrix"] {
  return Object.fromEntries(
    Object.entries(matrix).map(([id, entry]) => {
      const evidence = entry.evidence?.filter((reference) => "scenario" in reference);
      const { evidence: _all, ...rest } = entry;
      return [id, evidence === undefined || evidence.length === 0 ? rest : { ...rest, evidence }];
    }),
  );
}

/** `prompt.before.model.*` on 1.10 (ADR-0049, decision 6): before_agent_start's own systemPromptOptions.model. */
const piModelField = (part: "id" | "provider") => ({
  level: "exact" as const,
  rationale:
    `before_agent_start's systemPromptOptions.model.${part}, copied verbatim; its display name stays in raw, and nothing ` +
    "is read from the extension context. The 1.10.0 changelog says that build fixed the event reporting the last reload's " +
    "model after a switch; no switch was captured. A custom-message run is declined, so it carries none.",
  evidence: [{ record: "pi-model-1.10.0" }],
  sources: ["before_agent_start"],
});

/**
 * The profiles: the `>=1 <2` line split at {@link PI_MODEL_FLOOR} (ADR-0049).
 * Both halves rate the same capabilities and fields, the later one also
 * `model`. Each record goes to the half covering its build, the rolling one
 * included, and the later half's cells cite no record of the earlier one's.
 */
function splitAtModel(profiles: readonly CapabilityProfile[]): CapabilityProfile[] {
  return profiles.flatMap((profile) => {
    if (profile.range !== PI_RANGE) return [profile];
    const records = profile.source.validatedOn;
    return [
      {
        ...profile,
        range: PI_BEFORE_MODEL_RANGE,
        source: { ...profile.source, validatedOn: records.filter((record) => beforeModelFloor(record.version)) },
      },
      {
        ...profile,
        range: PI_MODEL_RANGE,
        source: {
          ...profile.source,
          date: "2026-12-15",
          validatedOn: [
            ...records.filter((record) => !beforeModelFloor(record.version)),
            {
              id: "pi-model-1.10.0",
              version: PI_MODEL_FLOOR,
              date: "2026-12-14",
              method: "captured" as const,
              artifact: "fixtures/pi/1.3/model",
              what: 'before-agent-start-1.10 and before-agent-start-isolated-1.10 (Windows loopback sessions; the Linux drift capture matched the isolated one): systemPromptOptions.model is {id, name, provider}, each "hooknostic-playback"; decoded for this range, id is model.id and provider model.provider, and name stays in raw (ADR-0049).',
            },
          ],
        },
        fields: {
          ...profile.fields,
          "prompt.before.model.id": piModelField("id"),
          "prompt.before.model.provider": piModelField("provider"),
        },
        matrix: withoutRecordEvidence(profile.matrix),
      },
    ];
  });
}

export const piCapabilityProfiles: CapabilityProfile[] = splitAtModel(piLines);
