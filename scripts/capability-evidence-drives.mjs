// What each playback drive asserts, per lane: the half of the capability
// evidence audit (scripts/audit-capability-evidence.mjs, ADR-0043) that cannot
// be read from data. The scenario registry says which cells a scenario
// *covers*; whether its drive fails when a cell's behaviour is absent can only
// be read from the drive itself. These entries are that reading, one per
// drive, each citing what it checks.
//
// Kinds:
// - "effect": the drive fails if the cell's behaviour is absent (for an
//   observe cell, if the event is never dispatched).
// - "partial": the drive checks something the rating needs, but not the
//   behaviour itself. A `note` says what is missing.
// - "inverted": the drive fails if a channel rated unsupported starts working
//   (ADR-0010 §4).
//
// These entries are declared, not checked. Their tests catch a renamed or
// removed scenario or test, not a changed or deleted assertion: removing an
// `expect` from a drive leaves every entry here as it was. The audit labels
// what it reads from this table "declared" for that reason. Before ADR-0043's
// gate can rest on drives, the assertions have to be declared where they run
// (ADR-0043, decision 3).
//
// Whether a lane runs a drive at all is not recorded here. The audit reads it
// from the registry (`inconclusiveByHarness`) and evaluates the drive's own
// skip predicate in packages/cli/test/harness-playback.test.ts, at the
// reference build as that suite's cellLevel() does. A test outside the
// scenario drives states its lane and, where it skips other builds, the builds
// it runs for. scripts/audit-capability-evidence.test.mjs pins every entry to
// a registry scenario or a test its suite still has.

/** The suite that drives the registry's scenarios. */
export const SCENARIO_SUITE = "packages/cli/test/harness-playback.test.ts";

/**
 * The lanes that suite drives scenarios on. `HOOKNOSTIC_PLAYBACK=opencode-v2`
 * selects no adapter there; the v2 family has its own suite, below.
 */
export const SCENARIO_LANES = ["claude", "codex", "copilot", "opencode-v1", "pi"];

const effect = (...cells) => cells.map((cell) => ({ cell, kind: "effect" }));
const partial = (note, ...cells) => cells.map((cell) => ({ cell, kind: "partial", note }));
const inverted = (...cells) => cells.map((cell) => ({ cell, kind: "inverted" }));

/** Why stop-prevent decides turn.stop.prevent nowhere, per what each lane requires. */
const STOP_PREVENT_TWO =
  "accepts two model requests, which the script's tool call and completion produce with no prevention; " +
  "it neither requires the prevention reason in a later request nor runs a no-prevention control";
const STOP_PREVENT_THREE =
  "requires a third model request, but not that it carries the prevention reason, and runs no no-prevention control";

/**
 * Copilot's stop-prevent drive: the generated hook's third request, then
 * copilotSubagentStopBlockWatch, the gap turn.stop.prevent's approximate
 * rating documents, checked against a session that never blocks.
 */
const COPILOT_STOP_PREVENT =
  `${STOP_PREVENT_THREE}. It then checks the gap the approximate rating documents: a native block on a ` +
  "subagent's agentStop, which also decodes to turn.stop, adds no turn and reaches no request against a " +
  "session that never blocks, and both the subagent's and the top-level agentStop fire";

/**
 * The prevention controls of Copilot's stop-notify watch. Each is a native
 * exec entry answering the generated hook's encoding ({decision: "block",
 * reason} on exit 0), checked against the watch session, whose identical block
 * is lost after progress lines. The generated hook's preventStop is not what
 * runs.
 */
const copilotStopControl = (event) =>
  `the reply-only control: a native ${event} entry in the generated exec form answering {decision: "block", reason} ` +
  "must force exactly one more turn than the watch session, whose same block follows progress lines and is lost, " +
  "and its reason must reach a model request; the generated hook's own preventStop is not what runs";

/**
 * Per registry scenario: what its drive asserts on every lane (`default`),
 * with `lanes` replacing it where the drive branches by harness. `fields`
 * lists optional event fields (ADR-0027) the drive asserts where they are
 * rated.
 */
export const SCENARIO_ASSERTIONS = {
  "lifecycle-observe": {
    // The trace must hold these five events, and the rewritten marker the file.
    default: effect(
      "session.start.observe",
      "prompt.before.observe",
      "tool.before.observe",
      "tool.after.observe",
      "turn.stop.observe",
      "tool.before.input.replace",
    ),
    // session.end only where the artifact is a command shim (shimExecution).
    lanes: Object.fromEntries(
      ["claude", "codex", "copilot"].map((lane) => [
        lane,
        effect(
          "session.start.observe",
          "prompt.before.observe",
          "tool.before.observe",
          "tool.after.observe",
          "turn.stop.observe",
          "tool.before.input.replace",
          "session.end.observe",
        ),
      ]),
    ),
    fields: ["prompt.before.correlation.turnId", "turn.stop.lastMessage", "turn.stop.correlation.turnId"],
  },
  // The blocked command's marker must not exist.
  "tool-before-block": { default: effect("tool.before.block", "tool.before.observe") },
  // The marker must hold the rewritten command's output.
  "tool-before-rewrite": { default: effect("tool.before.input.replace", "tool.before.observe") },
  "shell-tool-variants": { default: effect("tool.before.observe", "tool.after.observe") },
  // tool.error in the trace, and its injected context in a model request.
  "tool-error": {
    default: effect("tool.error.observe", "tool.error.context.add"),
    lanes: {
      // Observation only: an executed failure dispatches tool.error, and a call
      // pi rejects in schema validation dispatches neither tool.before nor
      // tool.error. No context is injected or checked.
      pi: effect("tool.error.observe"),
    },
  },
  "session-start-context-add": { default: effect("session.start.context.add") },
  "prompt-before-context-add": { default: effect("prompt.before.context.add") },
  // The marker in every model request: the hook must have run for each.
  "model-request-before-context-add": {
    default: effect("model.request.before.context.add", "model.request.before.observe"),
  },
  // prompt.before in the trace, and no agent model request.
  "prompt-before-block": { default: effect("prompt.before.block", "prompt.before.observe") },
  "tool-before-context-add": { default: effect("tool.before.context.add") },
  "tool-after-context-add": { default: effect("tool.after.context.add") },
  // The block reason must reach a model request.
  "tool-after-block-continuation": { default: effect("tool.after.blockContinuation", "tool.after.observe") },
  "tool-after-output-replace": {
    // The replaced output must reach the next model request.
    default: effect("tool.after.output.replace", "tool.after.observe"),
    // Codex: the original output must reach the model, the replacement nowhere.
    lanes: { codex: [...inverted("tool.after.output.replace"), ...effect("tool.after.observe")] },
  },
  // Counts model requests (harness-playback.test.ts, "stop prevention did not
  // produce an extra model turn"). Partial on every lane until the drive
  // requires the prevention reason in a later request, or runs a control. No
  // subagent runs, so agent.stop.prevent, which the scenario also covers, is
  // never exercised.
  "stop-prevent": {
    default: [...partial(STOP_PREVENT_TWO, "turn.stop.prevent"), ...effect("turn.stop.observe")],
    lanes: {
      "opencode-v1": [...partial(STOP_PREVENT_THREE, "turn.stop.prevent"), ...effect("turn.stop.observe")],
      copilot: [...partial(COPILOT_STOP_PREVENT, "turn.stop.prevent"), ...effect("turn.stop.observe")],
    },
  },
  // The notice must reach no model request and no headless output. That it is
  // shown to the user rests on each harness's .capture probe (ADR-0036).
  "session-start-notify": {
    default: [
      ...partial("checks only that the notice reaches no model request or headless output", "session.start.notify"),
      ...effect("session.start.observe"),
    ],
  },
  "stop-notify": {
    // Elsewhere the drive checks only that turn.stop fired. No subagent runs,
    // so agent.stop.notify, which the scenario also covers, is never exercised.
    default: effect("turn.stop.observe"),
    lanes: {
      // The marker in the stream-json output.
      claude: effect("turn.stop.notify", "turn.stop.observe"),
      // A user-role message in the serve transcript, without a turn of its own.
      "opencode-v1": effect("turn.stop.notify", "turn.stop.observe"),
      // Codex rates it approximate: shown in the interactive TUI only, which
      // codex exec cannot drive. The drive checks the rest of that rating.
      codex: [
        ...partial(
          "checks that the generated Stop hook answers with the notice, and that neither codex exec's output nor any " +
            "model request, this turn's or a resumed turn's, carries it; that the TUI shows it rests on " +
            ".capture/codex-stop-notice",
          "turn.stop.notify",
        ),
        ...effect("turn.stop.observe"),
      ],
      // copilotStopNoticeWatch, a watch and a control session per event
      // (agentStop, and subagentStop around an explore subagent): no native
      // progress line or systemMessage, and no dropped notify marker, may reach
      // headless output or a model request (inverted); the trace must hold both
      // turn.stop and agent.stop; and each control's block must take effect.
      copilot: [
        ...inverted("turn.stop.notify", "agent.stop.notify"),
        ...effect("turn.stop.observe", "agent.stop.observe"),
        ...partial(copilotStopControl("agentStop"), "turn.stop.prevent"),
        ...partial(copilotStopControl("subagentStop"), "agent.stop.prevent"),
      ],
    },
  },
  // permission.request in the trace, and the denied command's marker absent.
  // permission.request.context.add, which the scenario also covers, is
  // asserted on no lane.
  "permission-request": { default: effect("permission.request.observe", "permission.request.block") },
  // context.compact.before in the trace; nothing about blocking, context or
  // the after event. Every lane but Codex declares it inconclusive.
  "context-compact": {
    default: effect("context.compact.before.observe"),
    lanes: {
      // codexCompactionDrive: one session compacts, with before then after in
      // the trace, one compaction request and the turn's stop; another blocks
      // it, and Codex sends no compaction request, runs no PostCompact and
      // ends the turn with no stop. Codex rates no context.compact.before.context.add.
      codex: effect(
        "context.compact.before.observe",
        "context.compact.before.block",
        "context.compact.after.observe",
        "turn.stop.observe",
      ),
    },
  },
  // The native prompt must appear, and approving it must run the command.
  "tool-before-approval": { default: effect("tool.before.requestApproval", "tool.before.observe") },
  "agent-subagent": { default: effect("agent.start.observe", "agent.stop.observe") },
};

/**
 * Tests of the scenario suite outside its scenario drives, by title as
 * written: the lane each runs on, the builds it runs for (`versions`, where it
 * skips others), and what it asserts.
 */
export const SCENARIO_SUITE_TESTS = [
  {
    // Runs only when the lane drives a build in CODEX_MODEL_REQUEST_RANGE,
    // against an artifact built for it. One dispatch per request, sampling and
    // compaction alike, in order; a native PreModelRequest sibling's
    // additionalContext must reach no request. The turn-id field is asserted
    // where the build's profile rates it.
    test: "dispatches model.request.before before every Codex model request, compaction included",
    lane: "codex",
    versions: ">=0.171 <1",
    asserts: [...effect("model.request.before.observe"), ...inverted("model.request.before.context.add")],
    fields: ["model.request.before.correlation.turnId"],
  },
];

/** The OpenCode v2 suite: its own drives, not keyed by scenario id. */
export const OPENCODE_V2_SUITE = "packages/cli/test/opencode-v2-playback.test.ts";

/**
 * Per test of that suite (by title as written): what it asserts. All run on the
 * opencode-v2 lane only.
 */
export const OPENCODE_V2_ASSERTIONS = [
  {
    // it.each over rewrite, block, context, output and block-prompt.
    test: "%s reaches its observable effect",
    asserts: effect(
      "tool.before.input.replace",
      "tool.before.block",
      "model.request.before.context.add",
      "model.request.before.observe",
      "tool.after.output.replace",
      "prompt.before.block",
      "prompt.before.observe",
      "tool.before.observe",
      "tool.after.observe",
      "turn.stop.observe",
    ),
  },
  {
    // Every model request, compaction's included, carries the context marker;
    // one context.compact.before and one .after in the trace.
    test: "%s disposes and reloads registrations across separate sessions",
    asserts: effect(
      "model.request.before.context.add",
      "context.compact.before.observe",
      "context.compact.before.context.add",
      "context.compact.after.observe",
      "prompt.before.observe",
    ),
  },
  {
    // "sessions-deny" answers each ask with the hook's deny; the execution
    // counts differ accordingly.
    test: "%s observes ask-only permissions and all execution outcomes",
    asserts: effect(
      "permission.request.observe",
      "permission.request.block",
      "turn.stop.observe",
      "session.start.observe",
    ),
  },
  {
    // One extra execution carrying the reason; the notice reaches the model
    // only with the next prompt; the child's completion is one agent.stop.
    test: "prevents and notifies only after a succeeded top-level execution",
    asserts: effect(
      "turn.stop.prevent",
      "turn.stop.notify",
      "turn.stop.observe",
      "prompt.before.observe",
      "agent.stop.observe",
    ),
    fields: ["prompt.before.correlation.turnId", "turn.stop.lastMessage", "turn.stop.correlation.turnId"],
  },
  {
    test: "reports a finished subagent as one agent.stop under its parent, after the child's own turn.stop",
    asserts: effect("agent.start.observe", "agent.stop.observe"),
  },
  {
    test: "observes typed tool failures and replaces rich output in recorded requests",
    asserts: effect("tool.error.observe", "tool.after.output.replace"),
  },
  {
    test: "guards the exact MCP name without blocking a custom tool in the same namespace",
    asserts: effect("tool.before.block", "tool.before.observe"),
  },
  {
    // it.each over decline and decline-reply. decline: the hook's
    // permission.request block fails the call (tool.error, the command never
    // ran), a parallel call reports tool.after, and the succeeded execution
    // takes the prevention post and a second execution. decline-reply: one
    // interrupted execution, one turn.stop, nothing posted. That the notice
    // or the prevention's reason reaches the model is not checked here, and no
    // control runs without the prevention.
    test: "%s: a denied ask fails only its call, a declined one stops the execution, and only success takes posts",
    asserts: [
      ...effect("permission.request.block", "tool.error.observe", "tool.after.observe", "turn.stop.observe"),
      ...partial(
        "checks only that the reason is enqueued and a second execution succeeds, not the continuation's request, and has no control without the prevention",
        "turn.stop.prevent",
      ),
      ...partial("checks only that the notice is posted, not that it reaches the model", "turn.stop.notify"),
    ],
  },
  {
    // tool.after carries exactly the content the model got; the prompt's
    // execution stops with the prompt's id, and from the first build that
    // waits for a background result each follow-on execution stops with none.
    test: "reports a backgrounded shell command's launch notice, not its output",
    asserts: effect("tool.after.observe", "turn.stop.observe", "prompt.before.observe"),
    fields: ["prompt.before.correlation.turnId", "turn.stop.correlation.turnId"],
  },
  {
    // One non-empty id per hook and tool: the program's on tool.before,
    // tool.after and permission.request, and each inner call's on both tool
    // events (its own from 2.3.1, the program's before).
    test: "keeps a Code Mode prompt on the program's call id, whatever ids its inner calls carry",
    asserts: effect("tool.before.observe", "tool.after.observe", "permission.request.observe"),
    fields: [
      "tool.before.correlation.toolCallId",
      "tool.after.correlation.toolCallId",
      "permission.request.correlation.toolCallId",
    ],
  },
  {
    // it.each over alias, alias-match and package-hooks-alias. On every build
    // the hooks must see each call as the drive expects. The rewrite marker
    // and the hook's block are checked only from 2.2.5, where the repair runs
    // the call; before it the host refuses the call, and the drive checks that
    // nothing ran.
    test: "%s: a model's bash call runs only as a shell call the hooks saw, and a cwd call where tool.shell.cwd says",
    asserts: [
      ...effect("tool.before.observe"),
      ...partial(
        "asserted only on builds from 2.2.5, where the repair runs the call; at the reference build the host refuses it",
        "tool.before.input.replace",
        "tool.before.block",
      ),
    ],
  },
  {
    // From the 2.0.29 approval capture's build (below it the cell is unclaimed,
    // and the test checks only that): the shim's own request is asked under
    // allow-everything rules each time; Allow once runs the call, Reject and
    // Reject with a message do not (the model reads the message), and a deny
    // rule for the action denies it unasked; four tool.before dispatches.
    test: "asks the user to approve a call a tool.before hook holds, and runs it only when allowed",
    asserts: effect("tool.before.requestApproval", "tool.before.observe"),
  },
  {
    // From the 2.2.0 instruction-entry capture's build (below it the cell is
    // unclaimed, and the test checks only that): the hook's context in the
    // system message for the session's first prompt, announced just before a
    // later or steered prompt, every entry in the system message after a
    // compaction, and a queued prompt's announced a request early.
    test: "puts each prompt's context where that turn's first request reads it",
    asserts: effect("prompt.before.context.add", "prompt.before.observe"),
  },
];
