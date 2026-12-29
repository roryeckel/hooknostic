import type { CapabilityEntry, CapabilityProfile } from "@hooknostic/core";

// Optional event fields (ADR-0027). The turn fields rest on the 2.0.18
// capture in .capture/opencode-v2 (observe drive, event subscription).
const opencodeV2Fields: CapabilityProfile["fields"] = {
  "tool.before.correlation.toolCallId": {
    level: "exact",
    rationale:
      "the call id execute.before carries. Inside a Code Mode program each inner call carries its own id from 2.3.1; up to 2.3.0 every inner call carried the program's (the outer execute call's) id, so a program's calls shared one.",
  },
  "tool.after.correlation.toolCallId": {
    level: "exact",
    rationale: "the call id execute.after carries; for Code Mode inner calls as tool.before.correlation.toolCallId.",
  },
  "tool.error.correlation.toolCallId": {
    level: "exact",
    rationale: "the call id execute.after carries; for Code Mode inner calls as tool.before.correlation.toolCallId.",
  },
  "tool.error.error.message": { level: "exact" },
  "permission.request.correlation.toolCallId": {
    level: "exact",
    rationale:
      "the evaluation's source.id. For a call inside a Code Mode program that is the program's id: it joins to the outer execute call's tool.before.correlation.toolCallId, not to a unique inner call. From 2.3.1 it matches no inner call's id; up to 2.3.0 every inner call carried that id too, so it matched them all. The evaluation's action names the inner tool, but which inner call asked must not be inferred from it: nothing in the evaluation tells two concurrent calls of one tool apart.",
  },
  "agent.stop.agent.id": {
    level: "exact",
    rationale: "the child's session id, which its execution completion carries.",
  },
  "agent.stop.correlation.agentId": {
    level: "exact",
    rationale: "the child's session id, as agent.id.",
  },
  "agent.stop.agent.type": {
    level: "emulated",
    rationale:
      "the agent named by the child's session.created, remembered from the event subscription, or found by session.get when the plugin never saw it (see agent.stop.observe); the completion does not carry it.",
  },
  "agent.stop.correlation.parentAgentId": {
    level: "emulated",
    rationale:
      "the parent's session id, from the child's session.created parentID, remembered from the event subscription, or found by session.get when the plugin never saw it (see agent.stop.observe); also the event's session.id.",
  },
  "agent.stop.lastMessage": {
    level: "emulated",
    rationale:
      "assembled as turn.stop.lastMessage is, from the child's own session.text.ended events, and only when an agent.stop hook declares it. Absent when the child failed before it ended any text.",
  },
  "agent.start.agent.id": {
    level: "exact",
    rationale: "the child's session id, from its session.created.",
  },
  "agent.start.correlation.agentId": {
    level: "exact",
    rationale: "the child's session id, as agent.id.",
  },
  "agent.start.agent.type": {
    level: "exact",
    rationale: "the agent the child's session.created names.",
  },
  "agent.start.correlation.parentAgentId": {
    level: "exact",
    rationale: "the parentID the child's session.created carries; also the event's session.id.",
  },
  "turn.stop.correlation.agentId": {
    level: "exact",
    rationale:
      "on a subagent child's own turn.stop only: the child's session id, which the completion carries. Set for a child whose session.created the plugin saw in its own location, or whose parent session.get found when the child's prompt reached this plugin instance (see agent.stop.observe). Absent on a top-level session's turn.stop.",
  },
  "turn.stop.correlation.parentAgentId": {
    level: "emulated",
    rationale:
      "on a subagent child's own turn.stop only: the parent's session id, remembered from the child's session.created or found by session.get, for the same children as correlation.agentId. The completion does not carry it.",
  },
  "prompt.before.correlation.turnId": {
    level: "exact",
    rationale: "the prompt hook's messageID, the id of the user message it admits.",
  },
  "turn.stop.lastMessage": {
    level: "emulated",
    rationale:
      "execution completion carries only the session id. The shim buffers the session.text.ended events of each execution from the event subscription and joins, in ordinal order, the text of the last assistant message that produced any (one message per model step, as on Claude). Only sessions the plugin tracks, only while subscribed, and only when a turn.stop hook declares this field. A failed or interrupted execution reports whatever text had ended. After a plugin reload, an execution the old plugin instance still runs reaches the new instance with the text it collected: when a prompt is steered into it at the new instance, which takes a copy at that prompt, or when the old instance is disposed, which hands it to the newest live instance, merged at the session's next event; a segment both buffered is kept once. Text that ended after the old instance stopped reading events and before the new one knew the session is missing.",
  },
  "turn.stop.correlation.turnId": {
    level: "emulated",
    rationale:
      "the messageID of the prompt that started the execution, remembered from the prompt hook: the id prompt.before reports. Absent for an execution no prompt hook started, such as a stop-prevention continuation (session.synthetic), one a background shell command's result starts (see tool.after.observe), or one a background subagent's result starts in its idle parent (observed on 2.3.0, where every subagent runs in the background, and on 2.0.17 and 2.2.6 for a child given the tool's opt-in background argument; before 2.3.0 a subagent runs in the foreground by default), and when the instance that reports the stop neither took the prompt nor got the execution from the instance that did (after a plugin reload, a session the new instance knows only from its session.created, whose prompt the old instance took). An execution still running across a plugin reload keeps the id of the prompt that started it, whether the new instance takes it over at a steered prompt or from the handover; where the old instance's hooks read no turn id, it is missing. After a reload that adds the first subscribing hook, the old instance tracked no execution, and a prompt steered into one can lend its id to a later execution: wrong, as before #236 (see turn.stop.observe). A prompt admitted while an execution runs changes nothing and is handed to no later execution, which then reports none; that includes a prompt the new instance took while the old one still ran the execution, or after it handed that execution over. If a handed-over execution had in fact ended unheard (see turn.stop.observe on the order of disposal), the next prompt's execution reports no id: missing, never wrong.",
  },
};

/**
 * ADR-0045: the shell tool's fully qualified workdir, rated on the profiles
 * with a capture of one: 2.0.17 (the first) and 2.4.5 (the last). Not on
 * >=2.0.29 <2.2.0, where playback shows a command running in a requested
 * workdir but no hook input was kept that shows the key; not on
 * tool.error, where the call may not have run; not from a relative workdir or
 * none.
 */
const TOOL_CWD_RATIONALE =
  "the shell tool's workdir, when it is fully qualified in the path convention of the machine OpenCode runs on, which the event's own directory (session.cwd) shows: a drive-letter path on Windows, a root path on POSIX (the Linux playback lane's tools drive gives the shell tool one and checks the directory the command printed); a UNC workdir is left out, as no command was observed running in a share. Absent for a relative or ambiguous workdir, for a call without one, on file tools, where which directory OpenCode resolves against in nested checkouts is not established, and for a target range reaching 2.0.29 to 2.1.x: the command ran in a requested workdir there (playback on 2.0.32 on Windows, and on 2.0.32 and 2.1.4 on Linux, whose tools drive gives the shell tool an absolute workdir and checks the directory the command printed), but no hook payload of those runs was kept, so that execute.before and execute.after both carried the workdir key is not established. One drive-letter workdir containing a space was captured on 2.0.17 and the command printed it as its working directory (fixtures/opencode/2.0/tool-shell-workdir-before); on 2.4.5 a model's cwd reached the hook renamed to a drive-letter workdir and the command ran there (tool-shell-cwd-renamed-before). Only Windows drive-letter paths were captured. Re-derived from the input after a rewrite.";

const opencodeV2ToolCwdFields: CapabilityProfile["fields"] = {
  ...opencodeV2Fields,
  "tool.before.tool.cwd": { level: "exact", rationale: TOOL_CWD_RATIONALE },
  "tool.after.tool.cwd": {
    level: "exact",
    rationale: `as tool.before.tool.cwd, from the completed call's input (fixtures/opencode/2.0/tool-shell-workdir-after, whose output is that directory): ${TOOL_CWD_RATIONALE}`,
  },
};

// The matrix every v2 build shares. The 2.0.29 profile adds the cells that
// rest on a plugin route that build introduced (.capture/opencode-v2-routes).
/**
 * ADR-0049 decision 13: a request callback's model is that request's. OpenCode
 * resolves a model per request kind (title, generate, compaction, primary), so
 * a title or compaction request may report another model than the agent's.
 */
const REQUEST_MODEL_NOTE =
  "It is that request's model: OpenCode resolves a model per request kind (2.4.5 declarations), so a title, generate or " +
  "compaction request may report one other than the agent's, and the field is still right then. Every capture used the " +
  "one loopback model, so whether they differ is not established.";

/** A `model.id` and `model.provider` pair on one event, from `sources` (ADR-0049). */
function v2ModelPair(
  event: string,
  sources: readonly string[],
  where: string,
  record: string,
): CapabilityProfile["fields"] {
  const entry = (part: string) => ({
    level: "exact" as const,
    rationale: `The model's ${part} OpenCode states on ${where}, copied verbatim; variant stays in raw. Set only from ${sources.join(", ")}.`,
    evidence: [{ record }],
    sources: [...sources],
  });
  return { [`${event}.model.id`]: entry("id"), [`${event}.model.provider`]: entry("providerID") };
}

/**
 * `>=2.0.17 <2.0.29`: every request callback, the compaction callback as both
 * events the shim runs it as, and the compaction-ended bus event (emitted as
 * `event`), each retained on 2.0.17 (context also on 2.0.22).
 */
const opencodeV2EarlyModelFields: CapabilityProfile["fields"] = {
  ...v2ModelPair(
    "model.request.before",
    ["context", "title", "generate", "compaction"],
    `the context, title, generate and compaction callbacks (event.model). ${REQUEST_MODEL_NOTE}`,
    "opencode-v2-model-2.0.17",
  ),
  ...v2ModelPair(
    "context.compact.before",
    ["compaction"],
    `the compaction callback (event.model). ${REQUEST_MODEL_NOTE}`,
    "opencode-v2-model-2.0.17",
  ),
  ...v2ModelPair(
    "context.compact.after",
    ["event"],
    "the session.compaction.ended bus event (event.data.model), emitted as harness.nativeEvent event, like every bus event",
    "opencode-v2-model-2.0.17",
  ),
};

/**
 * `>=2.2.0 <3`: the context callback only, retained on 2.4.1, 2.4.6 and 2.6.7.
 * The title, generate and compaction callbacks stay unfilled until a payload
 * of each is retained in this range, so context.compact.before carries none.
 */
const opencodeV2LateModelFields: CapabilityProfile["fields"] = v2ModelPair(
  "model.request.before",
  ["context"],
  "the context callback (event.model). A model.request.before that the title, generate or compaction callback dispatches carries none on this range: no payload of them is retained here",
  "opencode-v2-model-2.4.6",
);

const opencodeV2Matrix: CapabilityProfile["matrix"] = {
  "session.start.observe": {
    level: "approximate",
    rationale:
      "Via the live session.created subscription, for sessions created in the plugin's own location. A server session created before lazy plugin setup is missed; plugin setup itself is not a session start. While a reloaded plugin's old instance still runs (until the running execution ends on 2.2.6 and 2.3.0; for good on 2.0.17), a session created meanwhile is reported once, by the newest instance (observed on all three; twice before).",
  },
  "session.start.notify": {
    level: "unsupported",
    rationale:
      "A server plugin has no user-only channel: ctx has no ui or attention at runtime, no built-in TUI renders an RPC event, and session.synthetic resume:false is not shown and reaches the model. Only a companion ./tui entry can show one, and Hooknostic generates none (.capture/opencode-notice).",
  },
  "prompt.before.observe": { level: "exact" },
  "prompt.before.block": {
    level: "exact",
    rationale: "Throwing from the prompt hook prevents admission; the probe recorded zero model requests.",
  },
  "tool.before.observe": { level: "exact" },
  "tool.before.block": {
    level: "exact",
    rationale: "Throwing from execute.before prevents the tool from executing.",
  },
  "tool.before.input.replace": {
    level: "exact",
    rationale:
      "Mutating event.input before execution changes the executed command. The replacement is written into that object in place, so only a plain object replacing a plain-object input can be: null, a string, a number or an array, or any replacement for an input that is not a plain object, is refused at dispatch as HN401 under onHookError, before any later hook sees it. Under continue the call goes on with the last input accepted; under block it is blocked. A write that cannot complete (an input that takes no new keys, has a key that cannot be removed, or was replaced in the slot by a hook) is checked before anything changes and reported as an internal error, with the input left whole.",
  },
  "tool.after.observe": {
    level: "exact",
    rationale:
      "Via execute.after, with the tool's own result. For a subagent call (kind agent) that is the child's final response when the child runs in the foreground, the default up to 2.2.7. For a background child it is the launch notice, with raw result.output.status running: every child from 2.3.0, and one given the tool's opt-in background argument on 2.0.17 and 2.2.6, the earlier builds where that argument was probed. The child's result then reaches the parent as a user-role `<subagent>` message (`<background-result kind=\"subagent\">` from 2.4.0) that no tool hook sees; agent.stop reports the child's completion, with its last message as lastMessage when declared. A shell call works the same way when it runs in the background: given the tool's background argument (probed on 2.0.17, 2.3.0, 2.3.1 and 2.4.6), or, from 2.3.1, when it outlives its timeout, which up to 2.3.0 killed it and reported the timeout instead. tool.after then carries the launch notice (raw result.output has the shellID), and the command's result reaches the session later as a synthetic `<shell ...>` message (`<background-result kind=\"shell\">` on 2.4.6) that no tool hook sees.",
  },
  "tool.error.observe": {
    level: "approximate",
    rationale:
      "Via execute.after status error, captured for a missing-file read and for a call a permission.request block denied. Plain custom exceptions bypassed this callback in the initial capture and were wrapped as Tool.Error in a later recapture, so error coverage varies across validated builds; shell nonzero exits are completed results. A call the user declines reaches no execute.after, so it dispatches no tool.error; from 2.4.5 the decline also interrupts the step's parallel calls, which then dispatch neither tool.after nor tool.error (through 2.4.4 they ran to the end and dispatched tool.after).",
  },
  "tool.after.output.replace": {
    level: "approximate",
    rationale:
      "Replaces model-visible result.content; non-string portable values are serialized, and structured result.output and metadata remain native. " +
      "It replaces only what execute.after carries. For a shell call moved to the background (given the tool's background argument, or, " +
      "from 2.3.1, outliving its timeout) and for a background subagent, that is the launch notice: any later result reaches the " +
      "session as a message no tool hook sees (see tool.after.observe), so this replacement cannot redact it. A background child's " +
      "final text was captured in such a message. The shell commands captured printed nothing, so a command's output there was not " +
      "observed, and on 2.0.17 run --standalone exited before a background command finished, with no result at all.",
  },
  "model.request.before.observe": {
    level: "approximate",
    rationale:
      "Captured context, title, generate and compaction callbacks cover the four audited request routes. Callback cadence is not guaranteed to match HTTP retries or other provider paths.",
  },
  "model.request.before.context.add": {
    level: "approximate",
    rationale:
      "Text system parts reach ordinary, title, generation and successful compaction requests on OpenAI-compatible, Anthropic Messages and OpenAI Responses HTTP paths. WebSocket and other provider paths are unverified.",
  },
  "turn.stop.observe": {
    level: "approximate",
    rationale:
      "Via execution succeeded, failed and interrupted events. These report execution completion, including manual compaction; they are asynchronous observations and cannot prevent completion. A user's declined permission ends the execution as interrupted, with reason shutdown up to 2.4.4 and user from 2.4.5, and dispatches turn.stop once; from 2.4.5 the decline also stops the step's parallel calls, which, like the declined call, reach no execute.after. A permission.request block does not end the execution (see permission.request.block). The subscription delivers every location's sessions, so only sessions created in or prompted through the plugin's location dispatch; a session first seen after a plugin reload is attributed at its next prompt, unless the plugin's previous instance in this server process handed it over when disposed (below). That prompt, like the first prompt of any session whose session.created the plugin did not see (a top-level serve session created before lazy setup included), starts a session.get lookup (see agent.stop.observe), and a completion arriving while it is pending waits for it in that session's own queue, at most 2 s (about 0.5 ms measured). The completion carries only the session id; lastMessage and correlation.turnId are assembled from earlier events, see the field ratings. Hooks run in the server process: through the background service a hook still running when `opencode run` exits completes there, but `run --standalone` terminates its private server without calling plugin cleanup, so such a hook is cut off. Up to 2.2.7 a subagent runs in the foreground by default; from 2.3.0 it always runs in the background, as one given the tool's opt-in background argument did on 2.0.17 and 2.2.6. With a background child one prompt can end in several top-level completions (observed on 2.3.0, and with an opt-in child on 2.0.17 and 2.2.6): the parent's execution can end before its child, and the child's result then starts another, which dispatches its own turn.stop. A background shell command's result does the same (see tool.after.observe; observed on 2.3.0, 2.3.1 and 2.4.6). A subagent child's own completion dispatches turn.stop under the child's session id, carrying the child as correlation.agentId and its parent as correlation.parentAgentId, and a succeeded or failed one then also dispatches agent.stop under the parent's (see agent.stop.observe, which says which children are recognized). After a plugin reload while an execution runs, OpenCode keeps the old plugin instance until that execution ends (2.2.6, 2.3.0) or for good (2.0.17), and both receive every event with the same event id. Each start, stop and compaction event then dispatches once, keyed by that id: from the newest instance that knows the session, which runs the hooks as last loaded; prompts reach the new instance, and one steered into an execution the old instance still runs makes the new instance take over that execution's text and prompt id (observed on all three builds; before, the new instance reported such a stop without them on 2.0.17 and 2.2.6, and a later stop of the session could carry the steered prompt's id, observed on 2.0.17 and 2.3.0). Every instance tracks the executions it sees start, whatever its hooks declare, so this holds when the reload added hooks that read the turn's fields: the text and prompt id are then missing, never wrong (unit-tested). An old instance with no subscribing hook tracks nothing, so a reload that adds the first subscribing hook can still leave a steered prompt's id to a later execution, as before #236. Any newer instance with a subscribing hook counts, whatever its own hooks; a newer instance with none is not counted, so the old one keeps dispatching with the old hooks. A disposed instance hands the sessions it knew, with their running executions, to the newest live instance of the same plugin, location and plugin root in the server process (at most 256; running executions are kept before others). Observed on 2.3.0: the old instance is disposed before a running child's completion reaches the new one, in every capture. In the worst case, a build that delivers the completion first: if the old instance still receives it, it dispatches it, and the claim keeps that to one dispatch; it is missed only when the host stops delivering events to the old instance before calling its cleanup, and then the new instance skips it because it does not know the session yet, not because of the claim. An accepted, documented limit (#238 records the reasoning): a second reload while the newer instance still has a hook running, or an event queued or pending, can drop an event that the older instance would have reported (a stop, or a session.start, agent.start or context.compact.after), since the older one yielded. Narrower: an older instance disposed with an event it claimed still queued drops it, and a newer instance that learned the session from a prompt only after that claim does not report it either, where before this it did. Not across a server restart or between two Hooknostic releases, where each instance dispatches as before.",
  },
  "turn.stop.prevent": {
    level: "approximate",
    rationale:
      "No native stop hook. After a succeeded execution, the reason is admitted with session.synthetic and resume, which starts a new execution carrying it as a user-role message; the first execution has already completed. Failed and interrupted executions and child sessions (session.created parentID) post nothing, so an interrupt is never overridden; that includes an execution a user's declined permission ends (observed 2.0.17 to 2.4.6). After a permission.request block the execution succeeds, so prevention applies. There is no stop_hook_active flag or block cap: a hook that always prevents loops. Requires a session that outlives the event. A child is recognized as agent.stop.observe says: one whose session.created the plugin did not see is recognized once its prompt reaches this plugin instance, and then posts nothing either, and so is a background child still running across a plugin reload, handed to the plugin's new instance (observed on 2.3.0). A stop is prevented at most once while a reloaded plugin's old instance still runs: the instance that dispatches it posts (observed on all three; twice before). Best-effort: a silent no-op without a session id or if the post fails. Prevention does not wait for a background subagent: the continuation can run and stop again before the child's result arrives and starts another execution (observed on 2.3.0, where every subagent runs in the background). Earlier builds run a subagent in the foreground by default. A child given their opt-in background argument, probed on 2.0.17 and 2.2.6 for agent.stop and the run cut-off, started another parent execution there too when it finished after its parent; prevention timing with such a child was not probed.",
  },
  "turn.stop.notify": {
    level: "approximate",
    rationale:
      "No user-only channel for server plugins; toast and attention are TUI-only. The message is admitted to the session inbox with session.synthetic resume:false and starts no execution, but neither the TUI nor the message API shows it until the session next runs, when it arrives as a user-role message the model reads. Posted under the same succeeded, top-level-session conditions as turn.stop.prevent. The next run can also be one a background subagent's result starts, so the notice can reach the model without another user prompt (observed on 2.3.0, where every subagent runs in the background). On 2.0.17 and 2.2.6 a child given the opt-in background argument that finished after its parent also started such a run, but whether a pending notice reached it was not probed. Best-effort.",
  },
  "agent.start.observe": {
    level: "approximate",
    rationale:
      "No subagent start callback. A child's session.created (with parentID), seen on the event subscription in the plugin's own location, dispatches agent.start under the parent's session id, just before the child's own session.start. Asynchronous and observe-only: the child already exists, and its own prompt.before has already been dispatched; the dispatch is not ordered with the parent's tool.after, which a background child's launch notice can precede or follow. To stop a subagent from starting, block tool.before for kind agent. A follow-up to an existing child (the subagent tool's sessionID) creates no session and dispatches none, nor does a child recognized only by session.get (see agent.stop.observe). On 2.0.17, after a plugin reload while an execution runs leaves the old instance alive, a child created later is seen by both instances, and its agent.start is dispatched once, by the newest (observed; twice before). Up to 2.2.7 a subagent runs in the foreground by default; from 2.3.0 it always runs in the background, as one given the tool's opt-in background argument did on 2.0.17 and 2.2.6.",
  },
  "agent.stop.observe": {
    level: "approximate",
    rationale:
      "No subagent stop callback. A child session's own execution succeeded or failed event, for a recognized child, dispatches agent.stop under the parent's session id, right after the child's own turn.stop, which still fires under the child's session id. A child is recognized when the plugin saw its session.created (with parentID) in its own location, or, when it did not (a child created before a plugin reload, or through the API before lazy plugin setup), once the child's next prompt reaches this plugin instance: the prompt hook then looks up its parent with session.get, bounded at 2 s, and a lookup that fails, times out or finds no parent in this location leaves the child unrecognized. A background child still running when the plugin reloads, whose prompt went through the old instance, is recognized through the old instance's handover (observed on 2.3.0, where the old instance was disposed before the child completed; see turn.stop.observe for the order this relies on); not across a server restart, nor between two Hooknostic releases, where the session.get lookup at its next prompt still applies, as it does to a child handed over without its parent. Not recognized: a child in another location, which was not reproduced (subagent children took the parent's location in every capture). On 2.0.17 the API dropped a new session's parentID. An interrupted child is not reported. Asynchronous: the child's result has already gone back to the parent or been queued for it. Each completion dispatches, so a follow-up to the same child (the subagent tool's sessionID) dispatches again with the same agent.id. Hooks run in the server process, so a background child still running when `opencode run --standalone` exits is cut off and dispatches nothing: observed on 2.0.17 with the opt-in background argument, while 2.2.6 waited for the same late child. On 2.0.17 a plugin reload while an execution runs leaves the old plugin instance alive; each completion still dispatches its turn.stop and agent.stop once (observed; twice before).",
  },
  "agent.stop.prevent": {
    level: "unsupported",
    rationale:
      "The child has already completed and its result has already gone back to the parent, or been queued for it, when the event arrives. A child takes no stop prevention, and a post to the parent would steer the parent instead, so the shim posts nothing for agent.stop.",
  },
  "agent.stop.notify": {
    level: "unsupported",
    rationale:
      "A server plugin has no user-only channel (see session.start.notify), and the shim posts nothing for agent.stop: a child takes no posts, and a post to the parent would reach its model.",
  },
  "context.compact.before.observe": {
    level: "exact",
    rationale:
      "Exact on the manual route, the one verified: via the compaction callback before summary generation, for compaction requested through the API (captured on 2.0.17 and again on 2.4.6, where the request is queued and runs as an execution of its own). Automatic compaction, which upstream's 2.3.1 release runs in the background by default (compaction.background), was not driven and is inconclusive: the free lane cannot fill a context deterministically, and no live capture of it exists.",
  },
  "context.compact.before.context.add": {
    level: "exact",
    rationale:
      "Exact on the manual route only: added system text reaches the summary request and compaction completes successfully (compaction requested through the API, 2.0.17 and 2.4.6). Automatic background compaction is inconclusive (see context.compact.before.observe).",
  },
  "context.compact.after.observe": {
    level: "emulated",
    rationale:
      "Via session.compaction.ended on the event subscription after a successful summary, for sessions of the plugin's location; failures are excluded. Verified for compaction requested through the API; automatic background compaction is inconclusive (see context.compact.before.observe). Once while a reloaded plugin's old instance still runs, by the same rule as turn.stop.observe (unit-tested; not captured during a reload).",
  },
  "permission.request.observe": {
    level: "approximate",
    rationale:
      "Only permission evaluations with effect ask are dispatched. This is before the approval UI; allow/deny policy decisions are excluded. The payload has action/resources and a call ID, but no tool name or input, so tool stays unknown/other and the native fields remain in raw.",
  },
  "permission.request.block": {
    level: "approximate",
    rationale:
      "Changing an ask evaluation to deny prevents execution without showing approval. Applies only to pending ask decisions, with the same missing tool identity as observation. The denied call fails as an ordinary tool error (Permission.BlockedError), which tool.error reports: the model continues, the execution succeeds, so turn.stop prevention and notices apply, and parallel calls in the same step run to the end (2.0.17, 2.4.4, 2.4.5 and 2.4.6). A user's decline of the same ask is different: it ends the execution as interrupted, and from 2.4.5 also stops the step's parallel calls (see turn.stop.observe).",
  },
};

// From 2.0.29: ctx.permission.assert (.capture/opencode-v2-routes). One rating,
// citing in each profile that profile's own records (ADR-0043), and naming only
// the builds that profile holds where a sentence rests on one: `observedOn`,
// and `tui`, what the TUI showed there.
const approvalCells = (
  evidence: NonNullable<CapabilityEntry["evidence"]>,
  { observedOn, tui }: { observedOn: string; tui: string },
): CapabilityProfile["matrix"] => ({
  "tool.before.requestApproval": {
    level: "approximate",
    evidence,
    rationale: `Not a human approval gate under opencode run --auto, which replies once to the request itself, with no one asked, as it does for any ask; under plain opencode run no one can be asked, so the request is rejected and the call does not run. Only an interactive client (the TUI, or one answering through the API) puts it to a person. Via ctx.permission.assert from execute.before, which 2.0.28 does not have. The shim asks under its own action, hooknostic-approval, with the tool's name as the resource and the reason in metadata, and its evaluate hook turns that request's allow into ask, so it asks even where the session's rules allow everything, as a hook's ask overrides an allow rule on Claude. assert also resolves, unasked, where the final evaluation is allow (a later permission hook can turn the shim's ask back), so neither its resolution nor any evaluation seen at ask is taken as approval: the call proceeds only after the host's own permission.asked for that request (matched by the request id in its metadata, the session, the action and the tool call its source names: message id and call id, which every captured execute.before carries; a call without them is blocked unasked) reached the plugin, which on ${observedOn} happened before assert settled whenever the host asked, and never when it did not. The shim waits at most 2 s more for it, then blocks the call. The call is also blocked when an earlier hook's rewrite of the call could not be written; a rewrite the shim cannot write in place (anything but an object replacing an object input: replaceInput(null), a string, an array, or anything for an array input) is refused at dispatch before that, as HN401, and the user is asked about the call as it stands. ${tui} Allowed, the call goes on to the tool's own permission rules, as any call does: it ran where they allowed it, and was asked about again where they ask for the tool. Rejected, it does not run, and the execution ends interrupted, as when the tool's own prompt is rejected. A rejection with a message ends only the call: the model reads the message as the tool's error. Where the session's rules deny the action (a deny rule for hooknostic-approval, or for every action), the call is denied without asking and the model reads Permission denied: hooknostic-approval. Where the rules already ask for the tool, the user is asked twice: the hook's request, then the tool's own. No answer is remembered, so every request asks. No permission.request hook sees it. Probed with top-level calls only: a call inside a Code Mode program carries its own call id from 2.3.1, while the host's own prompts for it carry the program's (.capture/opencode-v2, "Code Mode call ids and permission prompts"), and whether the host's evaluation and permission.asked for the shim's request name the call or the program is not established; where they name the program, neither matches the request, and the call is blocked, never run unapproved.`,
  },
});

export const opencodeV2CapabilityProfiles: CapabilityProfile[] = [
  {
    // Before ctx.permission.assert: 2.0.28 has none, so no tool.before.requestApproval
    // (.capture/opencode-v2-routes). A range spanning both profiles resolves to the
    // least capable of the two.
    range: ">=2.0.17 <2.0.29",
    source: {
      date: "2026-09-26",
      validatedOn: [
        {
          version: "2.0.17",
          date: "2026-09-26",
          method: "captured",
          artifact: "fixtures/opencode/2.0",
          what: "Windows private-server hook captures against a loopback model: session start, prompt, shell before/after, title/context and execution success.",
        },
        {
          version: "2.0.17",
          date: "2026-09-26",
          method: "live-probe",
          artifact: ".capture/opencode-v2",
          what: "Blocking prevents prompt admission and tool execution; command mutation writes the replacement marker; replacement tool content and system text reach recorded model requests. Private-server reload disposes and re-registers hooks; session IDs remain distinct.",
        },
        {
          version: "2.0.17",
          date: "2026-09-26",
          method: "captured",
          artifact: "fixtures/opencode/2.0",
          what: "File read/write/edit/glob/grep and webfetch hook boundaries, shell workdir, skill loading and Code Mode MCP execution. Websearch and subagent names captured before deliberate blocking; no execution claim. Code Mode emits both outer execute and inner MCP tool hooks; MCP identity is not normalized from the ambiguous tool name.",
        },
        {
          version: "2.0.17",
          date: "2026-09-26",
          method: "live-probe",
          artifact: ".capture/opencode-v2-mcp",
          what: "An MCP tool and a custom tool share the same connected-server namespace and registry shape, so namespace/name inference is declined. A generated portable nativeName guard blocks the inner MCP call: allowed control records one server tools/call, denied run records none; the custom tool completes in both runs.",
        },
        {
          version: "2.0.17",
          date: "2026-09-26",
          method: "live-probe",
          artifact: ".capture/opencode-v2-session",
          what: "Separate generation and successful compaction requests receive portable context; compaction before/after are observed. Ask-only permission denial prevents execution with an allow control. HTTP failure and interruption dispatch turn completion; reload preserves separate session context.",
        },
        {
          version: "2.0.17",
          date: "2026-09-26",
          method: "live-probe",
          artifact: ".capture/opencode-v2-audit",
          what: "Typed missing-file failures dispatch tool.error; plain custom exceptions bypass execute.after. Text and serialized object replacements reach the model while raw structured output survives. Anthropic Messages and OpenAI Responses HTTP separately exercise ordinary/title/generation/compaction context. A foreground subagent returns its result to the parent. Native companion TUI RPC renders a toast and disposes on exit; a generated user-only notification remains unsupported.",
        },
        {
          version: "2.0.17",
          date: "2026-09-26",
          method: "live-probe",
          artifact: ".capture/opencode-v2",
          what: "Persistent serve sessions (stop drive; fixtures/opencode/2.0/stop-audit): after a succeeded execution, synthetic with resume starts exactly one more execution whose request carries the stop reason as a user-role message; resume:false starts none, is not rendered by the real TUI meanwhile, and reaches the model with the next user prompt. A user interrupt, a model failure and a subagent child (session.created parentID) post nothing. synthetic does not run the prompt hook.",
        },
        {
          version: "2.0.17",
          date: "2026-09-26",
          method: "live-probe",
          artifact: ".capture/opencode-v2",
          what: "Nested drive: one server hosts a session in an outer checkout and one in a checkout nested inside it, each with generated project wiring. The subscription of the plugin instance for the nested location received the outer session's session.created and execution events; hook callbacks were location-scoped. With location filtering each session dispatched only its own copy's hooks.",
        },
        {
          version: "2.0.17",
          date: "2026-09-27",
          method: "captured",
          artifact: "fixtures/opencode/2.0",
          what: "A GPT-like model id swaps edit/write for patch, whose patchText carries a Codex-grammar patch that applied (tool-patch-before/after, .capture/opencode-v2 tools-patch)",
        },
        {
          version: "2.0.18",
          date: "2026-09-28",
          method: "captured",
          artifact: "fixtures/opencode/2.0",
          what: "Turn fields over the loopback model (observe drive, isolated state): the plugin's event subscription receives session.execution.started, session.step.*, session.text.started/delta/ended ({ sessionID, assistantMessageID, ordinal, text }) and then session.execution.succeeded ({ sessionID } only). Each model step has its own assistantMessageID; the prompt hook's messageID matches session.inbox.enqueued's inboxID (turn-fields/events.jsonl, execution-succeeded-with-turn).",
        },
        {
          version: "2.0.18",
          date: "2026-09-30",
          method: "live-probe",
          artifact: ".capture/opencode-dispose",
          what: "One-shot run over the loopback model, isolated state, Windows: plugins run in a server process, not the run process. With --standalone the private server was terminated when run exited 0.7 s after session.execution.succeeded; the plugin's cleanup was never called and a 3 s task started at succeeded never finished. Through the background service (its own port) run exited 41 ms after succeeded and the task finished in the service 3 s later.",
        },
        {
          version: "2.0.20",
          date: "2026-10-04",
          method: "live-probe",
          artifact: ".capture/shell-dialects",
          what: "Windows loopback shell interpreter probe: execute.before shell payload and executed Node process ancestry establish Windows powershell.exe for this isolated configuration.",
        },
        {
          version: "2.0.20",
          date: "2026-10-04",
          method: "live-probe",
          artifact: ".capture/shell-dialects",
          what: "macOS loopback shell interpreter probe: captured execute.before shell payload and executed Node process ancestry establish /bin/bash for this isolated GitHub runner configuration.",
        },
        {
          version: "2.0.20",
          date: "2026-10-10",
          method: "captured",
          artifact: "fixtures/opencode/2.0",
          what: "tool-before-shell-cmd and tool-before-shell-tcsh: execute.before payloads from sessions whose context hook stated the shell tool's shell, cmd on Windows and tcsh on Linux. Pins the stated shell as the source of tool.shell.dialect, and tcsh as a shell with none (ADR-0029).",
        },
        {
          version: "2.0.17",
          date: "2026-10-10",
          method: "live-probe",
          artifact: ".capture/shell-dialects",
          what: "Windows loopback shell interpreter probe on the reference build: the context hook's shell tool description stated powershell before the call, and powershell.exe ran.",
        },
        {
          version: "2.0.20",
          date: "2026-10-10",
          method: "live-probe",
          artifact: ".capture/shell-dialects",
          what: "Linux container shell interpreter probe: the shell tool ran bash, zsh and tcsh by SHELL, and bash where SHELL named fish or was unset; the context hook stated each by name before the call, and shell.created carried its path after.",
        },
        {
          version: "2.0.20",
          date: "2026-10-10",
          method: "live-probe",
          artifact: ".capture/shell-dialects",
          what: "Windows loopback shell interpreter probe: one shell tool ran powershell.exe, Git for Windows bash.exe, cmd.exe and pwsh.exe by host configuration under identical execute.before input, and the context hook stated each shell by name before the call.",
        },
        {
          version: "2.0.20",
          date: "2026-10-11",
          method: "live-probe",
          artifact: ".capture/shell-dialects",
          what: "macOS runner shell interpreter recapture: with SHELL naming bash, the shell tool ran bash and the context hook stated bash before the call, naming the platform macOS; shell.created carried /bin/bash. No other macOS configuration was captured.",
        },
        {
          version: "2.0.22",
          date: "2026-10-04",
          method: "captured",
          artifact: "fixtures/opencode/2.0/context-max-tokens.input.json",
          what: "Linux isolated harness-watch playback capture: the context callback carries numeric event.options.maxTokens (4096). The native envelope is preserved in raw; no token-limit effect or normalized field is claimed.",
        },
        {
          version: "2.0.17",
          date: "2026-10-30",
          method: "live-probe",
          artifact: ".capture/opencode-notice",
          what: "Windows loopback session-start notice probe, server-only project plugin (no ./tui entry), under the TUI, an attached TUI, run and serve: ctx has no ui or attention at runtime; an RPC events.emit reaches the event stream but no built-in TUI renders it; session.synthetic resume:false at session.created is not rendered and reaches the model with the next prompt. No route showed the user a notice the model did not see. On serve, plugin setup ran only after the first prompt.",
        },
        {
          version: "2.0.17",
          date: "2026-11-14",
          method: "live-probe",
          artifact: ".capture/opencode-v2-plugin-stderr",
          what: "Windows loopback handler-error probe, isolated state: the shim's console.error report of a throwing tool.before handler reached run's stderr only under run --standalone --print-logs. Under --standalone alone, or with --log-level debug, it reached neither stream nor opencode.log; the call failed open in every mode. The TUI and the background service were not measured.",
        },
        {
          version: "2.0.17",
          date: "2026-11-14",
          method: "live-probe",
          artifact: ".capture/opencode-v2-plugin-throw",
          what: "Windows loopback probe, isolated state, a plain Error from one plugin callback at a time: execute.before and permission evaluate (allowed, and ask, which then raised no pending permission) denied the call with the message as the model-visible tool error; execute.after replaced the ran tool's result with it; prompt failed run with exit 1 and no model request; context failed the execution (exit 1); generate answered 500; compaction failed. title was dropped and the session succeeded; an unhandled rejection from an event-subscription loop was only logged.",
        },
        {
          version: "2.0.17",
          date: "2026-11-16",
          method: "captured",
          artifact: "fixtures/opencode/2.0/subagent-stop.input.json",
          what: "Windows loopback subagent drive, isolated state, foreground child: the plugin's event subscription received the child's session.created (parentID, agent), its session.text.ended and its own session.execution.succeeded ({ sessionID } only), all before the parent's execution ended. The completion, with the remembered parent, agent and text, decodes as agent.stop under the parent (subagent-stop/events-2.0.17.jsonl).",
        },
        {
          version: "2.0.17",
          date: "2026-11-16",
          method: "live-probe",
          artifact: ".capture/opencode-v2-audit",
          what: "Child completions over the loopback model, Windows, isolated state. A child whose model request failed with HTTP 400 dispatched agent.stop with no lastMessage (subagent-fail). A follow-up to the same child by sessionID dispatched a second agent.stop with the same agent.id and the follow-up's text (subagent-followup). With the opt-in background argument (subagent-opt-in), a child that finished while run was still going dispatched agent.stop; with its reply 3 s late, run --standalone exited first, the child only started, and neither its turn.stop nor agent.stop dispatched.",
        },
        {
          version: "2.0.17",
          date: "2026-11-16",
          method: "captured",
          artifact: "fixtures/opencode/2.0/subagent-start.input.json",
          what: "From the same subagent drive as subagent-stop: the child's session.created (parentID, agent) decodes as agent.start under the parent, and its completion, with the remembered parent, as the child's own turn.stop carrying correlation.agentId and correlation.parentAgentId (turn-stop-subagent). Replayed, agent.start precedes the child's session.start.",
        },
        {
          version: "2.0.17",
          date: "2026-11-16",
          method: "live-probe",
          artifact: ".capture/opencode-v2-audit",
          what: "session.get over serve, Windows, isolated state (session-get probe): a function returning the stored record, with parentID and agent for a child, in a median 0.5 ms. The child's prompt hook ran before its session.created reached the subscription. After an idle reload the new instance saw a follow-up child's prompt and completion but not its creation, and the shim, looking the child up at its prompt, dispatched its turn.stop with agent ids and one agent.stop, and posted nothing for it under prevention. The API dropped a child's parentID. A reload while a child ran left the old instance alive: both dispatched later stops.",
        },
        {
          version: "2.0.17",
          date: "2026-11-16",
          method: "live-probe",
          artifact: ".capture/opencode-v2-audit",
          what: "Plugin reloads over serve, Windows, isolated state (#236; session-get probe and the subagent-reload-running playback drives). A reload while an execution ran left the old plugin instance alive for good. Both instances received every later event with the same event id, and neither received an event published before its own setup. Through the shim: a session created and prompted while both lived reported one session.start and one turn.stop, with its prompt's turn id (two of each before); a follow-up to a child that ran across the reload reported each completion's turn.stop and agent.stop once (three of each for two completions before); a new child created after the reload, which both instances saw created, reported one agent.start and one session.start (two before); stop prevention reached the session started meanwhile once (twice before), and never a child.",
        },
        {
          version: "2.0.17",
          date: "2026-11-17",
          method: "live-probe",
          artifact: ".capture/opencode-v2-audit",
          what: "subagent-reload-running-steer drive (#236 review): after a reload while a child ran, a prompt to the parent and one to the child, both steered into executions the old instance still ran, with stop prevention on. Through the shim the child's turn.stop and agent.stop carried its last message, the turn.stop the id of the prompt that started the execution, and no stop carried a steered prompt's id; before, the new instance reported the child's stop without either.",
        },
        {
          version: "2.0.17",
          date: "2026-11-17",
          method: "live-probe",
          artifact: ".capture/opencode-v2-audit",
          what: "The steer drive's traces before the fix, read again (#236, second review): besides the child's stop without text or turn id, the parent's prevention continuation carried the steered parent prompt's id, in 2 of 2 runs; on 2.2.6 no stop carried a steered id in 2 runs. With every instance now tracking the executions it sees start, the steer drive passed 10 of 10 runs on 2.0.17, 2.2.6 and 2.3.0.",
        },
        {
          version: "2.0.17",
          date: "2026-11-20",
          method: "live-probe",
          artifact: ".capture/opencode-v2",
          what: "ripgrep pre-seed (#264), tools drive on Windows, Linux (WSL) and a macOS arm64 runner: unseeded, glob/grep logged downloading ripgrep at INFO and cached it as $XDG_CACHE_HOME/opencode/bin/rg (rg.exe on Windows); with the pinned build seeded there, nothing was downloaded, the seeded binary ran and both tools completed.",
        },
        {
          version: "2.0.17",
          date: "2026-12-08",
          method: "captured",
          artifact: "fixtures/opencode/2.0/tool-bash-before.input.json",
          what: 'Windows loopback alias drive, isolated state (.capture/opencode-v2, "bash and cwd repair"): a scripted model call to `bash`, which no build advertises, reached execute.before as `bash`, so tool.before reported kind other with no shell view; the host then refused it (`No tool named "bash"`) and nothing ran. A shell call\'s `cwd` reached the hook dropped (tool-shell-cwd-dropped-before) and the command ran in the session directory, which tool.shell.cwd, absent, does not contradict. 2.2.4 the same (alias/events-2.2.4.jsonl).',
        },
        {
          version: "2.0.17",
          date: "2026-12-08",
          method: "captured",
          artifact: "fixtures/opencode/2.0/decline/decline-2.0.17.json",
          what: 'Windows loopback decline drives over serve, isolated state (.capture/opencode-v2, "Permission decline and siblings"), with stop prevention and notices on. A permission.request block failed the asking call with a tool error (tool.error), the execution succeeded, prevention posted and its continuation ran, and a parallel allowed call ran to the end. A user rejecting the same ask through the API ended the execution interrupted with reason shutdown: turn.stop once, nothing posted, no execute.after for the declined call, and the parallel call ran to the end (decline-reply-2.0.17.json). 2.4.4 the same.',
        },
        {
          version: "2.0.28",
          date: "2026-12-08",
          method: "live-probe",
          artifact: ".capture/opencode-v2-routes",
          what: "Windows loopback route probe, isolated state: ctx.permission.assert is not a function on 2.0.28, as on 2.0.17, and it is one on 2.0.29. So no tool.before.requestApproval below 2.0.29.",
        },
        {
          version: "2.0.17",
          date: "2026-12-09",
          method: "live-probe",
          artifact: "packages/cli/test/opencode-v2-playback.test.ts",
          what: "Windows loopback playback, isolated state: an execute.before hook answered the shell call with replaceInput(null). Before the shim refused such a rewrite it skipped it, and the original command ran unreported, under onHookError block too. Refused at dispatch as HN401: under continue the original command ran and the HN401 line reached run's stderr with --print-logs; under block the command did not run.",
        },
        {
          id: "opencode-v2-model-2.0.17",
          version: "2.0.17",
          date: "2026-10-04",
          method: "captured",
          artifact: "fixtures/opencode/2.0/model-2.0.17",
          what: 'The retained context, title, generate and compaction callbacks and the session.compaction.ended bus event of 2.0.17 (Windows, 2026-09-26), and the context callback of 2.0.22 (Linux, 2026-10-04), each carry the model as {id, providerID} (generate, compaction and the bus event add variant); decoded for this range, id is model.id and providerID model.provider (ADR-0049). Every request used the one loopback model ("hooknostic-playback", provider "playback").',
        },
      ],
    },
    fields: { ...opencodeV2ToolCwdFields, ...opencodeV2EarlyModelFields },
    matrix: opencodeV2Matrix,
  },
  {
    range: ">=2.0.29 <2.2.0",
    source: {
      date: "2026-12-08",
      validatedOn: [
        {
          version: "2.0.32",
          date: "2026-10-17",
          method: "live-probe",
          artifact: ".capture/opencode-v2-audit",
          what: "An isolated OAuth playback listed tools after refresh while the first model turn still received an unknown-tool result; the next captured model request carried a native catalog update advertising the tool (oauth-catalog-readiness.json). The scripted model permits two retries after that observed update and still requires a protected tools/call with the refreshed bearer.",
        },
        {
          version: "2.0.32",
          date: "2026-10-17",
          method: "captured",
          artifact: "fixtures/opencode/2.0/tool-custom-error.input.json",
          what: "Windows loopback recapture: a plain custom Error is wrapped as Tool.Error and delivered through execute.after (tool-custom-error); project and relocated-package tools/call HTTP requests preserve the declared endpoint and headers without appending codemode=false (remote/playback-recapture.json).",
        },
        {
          id: "opencode-v2-routes-assert-2.0.29",
          version: "2.0.29",
          date: "2026-12-08",
          method: "live-probe",
          artifact: ".capture/opencode-v2-routes",
          what: "Windows loopback route probe over serve, isolated state, a probe plugin calling ctx.permission.assert from execute.before: where the session's rules allowed its action it resolved without asking, and it asked once an evaluate hook turned that allow into ask. Allow once let the call run; Reject made assert reject with Permission.DeclinedError, which rethrown stopped the call and ended the execution interrupted (reason shutdown); Reject with a message made it reject with a Tool.Error the model read as a permission.rejected tool error, and the execution went on. A deny rule for the action rejected it without asking, and no evaluate hook saw it. An Always reply was not remembered for a request without save patterns. Where the rules asked for every action, a request under the tool's own action asked before the tool's own prompt asked again. opencode run --auto approved the forced request; run without --auto rejected it with a Tool.Error.",
        },
        {
          id: "opencode-v2-approval-evaluate-2.0.29",
          version: "2.0.29",
          date: "2026-12-08",
          method: "captured",
          artifact: "fixtures/opencode/2.0/approval/evaluate-2.0.29.json",
          what: "Windows loopback serve drive (drive.mjs approval), isolated state: the generated hook's requestApproval reached ctx.permission.assert as the shim's own request (action hooknostic-approval, resource shell, the reason in metadata). A permission hook received it with effect allow, the shim's hook made it ask, and permission.asked followed (approval/asked-2.0.29.json). Allow once ran the call; Reject did not, and the execution ended interrupted; Reject with a message did not, and the model read the message; a deny rule for the action denied the call without asking.",
        },
        {
          version: "2.1.4",
          date: "2026-12-08",
          method: "live-probe",
          artifact: ".capture/opencode-v2-routes",
          what: "Windows loopback route probe, isolated state: ctx.session.instructions is undefined on 2.1.4, and an entry put fails with a TypeError; 2.2.0 has it. So no prompt.before.context.add below 2.2.0.",
        },
        {
          id: "opencode-v2-routes-asked-order-2.0.29",
          version: "2.0.29",
          date: "2026-12-09",
          method: "live-probe",
          artifact: ".capture/opencode-v2-routes",
          what: "The route probe with one counter across its assertion and its event subscription (route-assert, route-assert-run): wherever the host asked (Allow once, Reject, Reject with a message, Always, rules asking for every action, run --auto), permission.asked, carrying the request's metadata, session and action, reached the subscription before assert settled; where it did not ask (an allow rule, a deny rule) no permission.asked came. permission.replied followed the settling, without metadata.",
        },
        {
          id: "opencode-v2-approval-asked-2.0.29",
          version: "2.0.29",
          date: "2026-12-09",
          method: "captured",
          artifact: "fixtures/opencode/2.0/approval/asked-2.0.29.json",
          what: "The approval drive recaptured with the shim confirming each request by its permission.asked (request id in metadata): Allow once ran the call once; Reject, Reject with a message and a deny rule as before; each asked event carried its own request id.",
        },
      ],
    },
    // No tool.cwd (ADR-0045): playback shows a command running in a requested
    // workdir on 2.0.32 and 2.1.4, but no hook input of those runs was kept.
    fields: opencodeV2Fields,
    matrix: {
      ...opencodeV2Matrix,
      ...approvalCells(
        [
          { record: "opencode-v2-routes-assert-2.0.29" },
          { record: "opencode-v2-approval-evaluate-2.0.29" },
          { record: "opencode-v2-routes-asked-order-2.0.29" },
          { record: "opencode-v2-approval-asked-2.0.29" },
        ],
        { observedOn: "2.0.29", tui: "What the TUI shows was not observed on these builds." },
      ),
    },
  },
  {
    // From ctx.session.instructions: 2.1.4 has none, so no prompt.before.context.add
    // below 2.2.0 (.capture/opencode-v2-routes).
    range: ">=2.2.0 <3",
    source: {
      date: "2026-12-08",
      validatedOn: [
        // scheduled-playback:begin
        {
          version: "2.6.6",
          date: "2026-12-21",
          method: "live-probe",
          artifact: ".capture/harness-playback",
          what: "scheduled model-free playback vs a newer build: artifact discovery, rewrite/block markers, and lifecycle events verified",
        },
        // scheduled-playback:end
        {
          version: "2.2.0",
          date: "2026-10-30",
          method: "live-probe",
          artifact: ".capture/opencode-notice",
          what: "The 2.0.17 session-start notice probe repeated with the same results: a server-only plugin has no user-only route. The companion ./tui RPC route (.capture/opencode-v2 notifications) still renders a server-emitted notice and makes no model request; attention.notify still returns attention_disabled under scratch defaults.",
        },
        {
          version: "2.2.7",
          date: "2026-11-14",
          method: "live-probe",
          artifact: ".capture/opencode-v2-plugin-stderr",
          what: "The 2.0.17 handler-error probe repeated with the same results: the report is visible only under run --standalone --print-logs.",
        },
        {
          version: "2.2.7",
          date: "2026-11-14",
          method: "live-probe",
          artifact: ".capture/opencode-v2-plugin-throw",
          what: "The 2.0.17 plugin-throw probe repeated with the same results on every domain.",
        },
        {
          version: "2.3.0",
          date: "2026-11-16",
          method: "captured",
          artifact: "fixtures/opencode/2.0/tool-subagent-background-after.input.json",
          what: "Windows loopback subagent drive, isolated state: every subagent runs in the background. execute.after fires as the child starts, with result.output.status running and a launch notice as content, so tool.after reports the notice. The child's result reaches the parent later as a user-role `<subagent>` message, from a synthetic session.inbox.enqueued item with metadata.source subagent (subagent-background/inbox-subagent-completed.json). 2.2.7 still ran the child in the foreground.",
        },
        {
          version: "2.3.0",
          date: "2026-11-16",
          method: "live-probe",
          artifact: ".capture/opencode-v2-audit",
          what: "Background children over the loopback model, Windows, isolated state. With the child's reply 3 s late (subagent-late drive), the parent's execution ended first, run --standalone waited for the child, and its `<subagent>` message started a second parent execution that no prompt hook started: three turn.stop dispatches, the last without turnId. On the serve stop drive with the child 6 s late, prevention did not wait for it, the child's result started a third parent execution, and the earlier notice reached the model in that execution's request. 2.2.7 ran both drives' children in the foreground.",
        },
        {
          version: "2.3.0",
          date: "2026-11-16",
          method: "captured",
          artifact: "fixtures/opencode/2.0/subagent-stop/events-2.3.0.jsonl",
          what: "The same subagent drive with a background child: its session.created (parentID, agent), text and own session.execution.succeeded reached the subscription as on 2.0.17, and its result reached the parent as a subagent inbox item. Replayed, the child's completion dispatches its own turn.stop and then agent.stop under the parent.",
        },
        {
          version: "2.2.6",
          date: "2026-11-16",
          method: "live-probe",
          artifact: ".capture/opencode-v2-audit",
          what: "The 2.0.17 opt-in background probe with the child's reply 3 s late: run --standalone waited for the child, which dispatched its turn.stop and agent.stop, and its result started a second parent execution.",
        },
        {
          version: "2.2.6",
          date: "2026-11-16",
          method: "live-probe",
          artifact: ".capture/opencode-v2-audit",
          what: "The 2.0.17 session.get probe and shim drives repeated: the follow-up after an idle reload was recovered, as was a child created through the API with parentID before lazy setup. A reload while a child ran: the old instance handled its completion, then was disposed. An API child for another location was put in the parent's.",
        },
        {
          version: "2.3.0",
          date: "2026-11-16",
          method: "live-probe",
          artifact: ".capture/opencode-v2-audit",
          what: "The 2.2.6 results repeated, except a reload while a background child ran: the old instance was disposed before the child completed, and the new one saw only the completion, so neither the child's turn.stop nor its agent.stop was reported.",
        },
        {
          version: "2.2.6",
          date: "2026-11-16",
          method: "live-probe",
          artifact: ".capture/opencode-v2-audit",
          what: "The 2.0.17 reload drives repeated: the old instance was kept until the running execution ended (about 3.9 s after the new one's setup), then disposed. The session prompted meanwhile reported each start and stop once (twice before). The parent's turn.stop after the reload, missed before, was reported once with its turn id, and took stop prevention.",
        },
        {
          version: "2.3.0",
          date: "2026-11-16",
          method: "live-probe",
          artifact: ".capture/opencode-v2-audit",
          what: "The 2.0.17 reload drives repeated. The old instance was disposed before the running background child's completion reached the new instance, 12 to 27 ms before it in 8 of 8 probe runs (and in 35 of 35 during planning), and the old instance never received that completion. The shim handed the child, its parent and the running execution to the new instance at disposal, which reported the child's turn.stop, with its last message and agent ids, its agent.stop, and the parent's follow-on turn.stop, all missed before.",
        },
        {
          version: "2.2.6",
          date: "2026-11-17",
          method: "live-probe",
          artifact: ".capture/opencode-v2-audit",
          what: "The 2.0.17 steer drive repeated, with the same results before and after.",
        },
        {
          version: "2.3.0",
          date: "2026-11-17",
          method: "live-probe",
          artifact: ".capture/opencode-v2-audit",
          what: "The 2.0.17 steer drive repeated, the parent's prevention continuation answering 1.5 s late so the steered parent execution ended while the old instance lived. Through the shim no stop carried a steered prompt's id; before, a later parent stop carried the steered parent prompt's id (3 of 3 runs). The child's stop had its text and turn id before and after, through the handover.",
        },
        {
          version: "2.3.2",
          date: "2026-11-20",
          method: "live-probe",
          artifact: ".capture/opencode-v2",
          what: "ripgrep pre-seed (#264), tools drive on Linux (WSL): unseeded, the harness logged downloading ripgrep at INFO and cached it as $XDG_CACHE_HOME/opencode/bin/rg; seeded there, it logged no download and glob/grep completed. This build logs no process spawns, so which rg ran is not recorded.",
        },
        {
          version: "2.4.0",
          date: "2026-11-23",
          method: "captured",
          artifact: "fixtures/opencode/2.0/subagent-background/inbox-background-result.json",
          what: "Windows loopback subagent drive, isolated state (#303): the background child's result reaches the parent as a user-role `<background-result kind=\"subagent\" ...>` message instead of `<subagent ...>`, from the same synthetic session.inbox.enqueued item with metadata.source subagent. Launch notice, tool.after, agent.stop and the parent's extra execution are unchanged. 2.3.2 still sent `<subagent ...>`; 2.4.1 sends the new wrapper. No decoder or shim reads the wrapper.",
        },
        {
          version: "2.4.0",
          date: "2026-11-23",
          method: "captured",
          artifact: "fixtures/opencode/2.0/remote/observations-server-discover.json",
          what: "Windows loopback remote MCP drive (#303): each remote server now receives a POST server/discover (mcp-protocol-version 2026-07-28) before initialize. The constructed Streamable HTTP peer answered it with an empty result; OpenCode then initialized, listed and called the tool with the declared headers. The legacy SSE endpoint answered both POSTs 405 and got no fallback GET, as before; 2.3.2 sent initialize alone. 2.4.1 behaved the same.",
        },
        {
          version: "2.4.1",
          date: "2026-11-23",
          method: "captured",
          artifact: "fixtures/opencode/2.0/tool-before-watch-linux.input.json",
          what: "Linux isolated harness-watch playback capture (run 45213265898, #303), compared with the 2.0.17 fixtures; which build changed each field is not established. Shell execute.before adds top-level codemode and info; the advertised shell input keys (command, workdir) are unchanged, so tool.shell decodes as before. Shell execute.after's result.output drops exit, truncated and status and adds exitCode and wallTimeSeconds; result.metadata still carries status, truncated and exit, and tool.after reads result.content, which is unchanged. The context callback's messages drop metadata and its tools add generate_image and generate_video (tool-after-watch-linux, context-watch-linux). Raw forms are preserved; no capability changes.",
        },
        {
          version: "2.4.6",
          date: "2026-12-08",
          method: "live-probe",
          artifact: ".capture/opencode-v2",
          what: "MCP 2026-07-28 discovery re-probe, Windows loopback remote and project-remote drives. With server/discover answered by JSON-RPC error -32601 in a 200 response (tolerated by OpenCode; the Streamable HTTP binding prescribes a 400, see the next record), OpenCode fell back to initialize, negotiated 2024-11-05 and listed and called the tool, as it did after the earlier empty result. With a valid DiscoverResult (HKN_REMOTE_MCP_ERA=modern) it sent no initialize, no notifications/initialized and no GET: tools/list and tools/call carried MCP-Protocol-Version 2026-07-28, Mcp-Method, Mcp-Name on the call, and _meta protocol version, client info and capabilities. Either way the call returned hooknostic-remote-output and the capture plugin's execute.before and execute.after saw it; in project-remote the compiled tool.before and tool.after hooks traced it (bare remote installs the capture plugin alone and builds no compiled hooks). The legacy SSE endpoint still failed with no fallback GET.",
        },
        {
          version: "2.4.6",
          date: "2026-12-09",
          method: "live-probe",
          artifact: ".capture/opencode-v2",
          what: "MCP discovery re-probe against spec-following peers, Windows loopback remote, project-remote and project-oauth drives. The legacy Streamable HTTP peer answered the server/discover probe (MCP-Protocol-Version 2026-07-28) with the plain 400 the 2025-11-25 binding requires for an unsupported version, the answer the 2026-07-28 binding falls back on; OpenCode fell back to initialize at 2025-11-25 and listed and called the tool, as it had after a 200. Unauthorized, the OAuth peer's probe got 401 and OpenCode sent initialize before running OAuth; authorized, the probe got 400 and it fell back. A 2026-07-28 peer validating MCP-Protocol-Version, Mcp-Method, Mcp-Name (strict Base64), and _meta with object client capabilities accepted every OpenCode request, and the tool was called without initialize. Each call returned its peer's marker (hooknostic-remote-output; hooknostic-oauth-output in project-oauth), and the capture plugin saw it in every run. Compiled tool.before and tool.after hooks traced it in project-remote and project-oauth; bare remote installs the capture plugin alone and builds none.",
        },
        {
          version: "2.2.5",
          date: "2026-12-08",
          method: "captured",
          artifact: "fixtures/opencode/2.0/tool-bash-repaired-after.input.json",
          what: "The alias drive, project wiring: OpenCode's built-in input repair now runs a model's `bash` call, with no tool of that name, as the built-in `shell`, ahead of the generated plugin's execute.before (and the capture plugin's, the only other plugin loaded). The generated hook saw `shell` (kind shell), its rewrite ran and its block held, and execute.after's content gained the harness's note that the call ran as shell. 2.2.4 still refused the call. Other plugin orderings were not probed.",
        },
        {
          version: "2.4.5",
          date: "2026-12-08",
          method: "captured",
          artifact: "fixtures/opencode/2.0/tool-shell-cwd-renamed-before.input.json",
          what: "The alias drive: a model's shell call with `cwd` reaches execute.before renamed to `workdir`, so tool.shell.cwd names the directory the command ran in. 2.4.4 still dropped it before the hook, and the command ran in the session directory (alias/events-2.4.4.jsonl). Either way no hook sees the raw `cwd`.",
        },
        {
          version: "2.4.6",
          date: "2026-12-08",
          method: "live-probe",
          artifact: ".capture/opencode-v2",
          what: 'The alias drive through project wiring, a `kind: "shell"` matcher and a packed hooks-only package (alias, alias-match, package-hooks-alias): in each, the hooks saw a model\'s `bash` call as `shell`, the rewrite ran, the block held, and a `cwd` call arrived as `workdir` and ran there (alias/events-2.4.6.jsonl). With a plugin\'s own `bash` tool registered (alias-plugin-bash), the repair left the call alone: the hooks saw `bash`, kind other, so a `kind: "shell"` hook would not guard it, and that tool ran.',
        },
        {
          version: "2.4.5",
          date: "2026-12-08",
          method: "captured",
          artifact: "fixtures/opencode/2.0/execution-interrupted-decline.input.json",
          what: "The decline drives: a user's rejected ask now ends the execution interrupted with reason user, and stops a parallel allowed call before it completes (session.tool.failed `Tool execution interrupted`); neither call reaches execute.after, so neither tool.after nor tool.error dispatches. turn.stop still dispatches once and nothing is posted. A permission.request block is unchanged (decline-2.4.5.json). 2.4.4 still reported shutdown and let the parallel call finish.",
        },
        {
          version: "2.4.6",
          date: "2026-12-08",
          method: "captured",
          artifact: "fixtures/opencode/2.0/tool-shell-denied-after.input.json",
          what: "The decline drives repeated with the 2.4.5 results. The call a permission.request block denies completes execute.after with status error, a Tool.Error wrapping Permission.BlockedError carrying the hook's message, which tool.error reports; on 2.0.17 the same error's message read `Unable to execute command: …`.",
        },
        {
          version: "2.3.0",
          date: "2026-12-08",
          method: "captured",
          artifact: "fixtures/opencode/2.0/codemode/codemode-2.3.0.json",
          what: 'Windows loopback codemode-ask drive over serve, isolated state (.capture/opencode-v2, "Code Mode call ids and permission prompts"): one Code Mode program calling an MCP tool and a custom tool together, every permission asking, answered once through the API. The outer execute call and both inner calls carried one id at execute.before/after, and the MCP call\'s permission evaluation carried it as source.id. 2.0.17 the same.',
        },
        {
          version: "2.3.1",
          date: "2026-12-08",
          method: "captured",
          artifact: "fixtures/opencode/2.0/permission-ask-codemode.input.json",
          what: "The codemode-ask drive: each inner call now carries an id of its own at execute.before and execute.after (tool-mcp-inner-own-id-before), but the MCP call's permission evaluation still carries the outer execute call's id as source.id, so permission.request.correlation.toolCallId matches the outer call's tool.before and no inner call's. 2.3.0 still shared one id. 2.4.6 the same as 2.3.1.",
        },
        {
          version: "2.3.0",
          date: "2026-12-08",
          method: "captured",
          artifact: "fixtures/opencode/2.0/tool-shell-timeout-after.input.json",
          what: 'Windows loopback shell-background drive, isolated state (.capture/opencode-v2, "Shell timeouts and background commands"): a shell command that outlived its 1 s timeout argument was killed (exit 143), and execute.after completed with a timeout notice; the command never finished. A command given the tool\'s background argument completed execute.after at once with a launch notice, and its result later reached the inbox as a synthetic `<shell ...>` message that started another execution, which dispatched turn.stop without a turn id. 2.0.17 also killed the first command (`Command exceeded timeout of 1000 ms`) and gave the second the launch notice, but its run --standalone exited before that command finished, and no result arrived.',
        },
        {
          version: "2.3.1",
          date: "2026-12-08",
          method: "captured",
          artifact: "fixtures/opencode/2.0/tool-shell-timeout-background-after.input.json",
          what: "The shell-background drive: a command that outlives its timeout now moves to the background. execute.after completes with a launch notice (result.output carries the shellID and a null exitCode), so tool.after reports the notice, not the command's output; the command finishes later and its result, a synthetic inbox message, starts another execution, as the background argument's does. 2.3.0 killed the command. On 2.4.6 the same, the message now wrapped as `<background-result kind=\"shell\" ...>`.",
        },
        {
          version: "2.4.6",
          date: "2026-12-08",
          method: "live-probe",
          artifact: ".capture/opencode-v2",
          what: "lifecycle drive: manual compaction through the API is queued as a compaction inbox item and runs as its own execution; the compaction callback ran before summary generation, the summary request carried its context.compact.before marker, and session.compaction.ended followed. tools drive: glob and grep ran ripgrep 16.0.0, which the executable embeds and writes to $XDG_CACHE_HOME/opencode/bin/ripgrep/<version>-<hash>/; the drive's pre-seed at bin/rg.exe, which this build never looks up, went unused, and no download was logged.",
        },
        {
          id: "opencode-v2-prompt-context-concurrent-2.2.0",
          version: "2.2.0",
          date: "2026-12-09",
          method: "captured",
          artifact: "fixtures/opencode/2.0/instructions/prompt-context-2.2.0.json",
          what: "The prompt-context drive with two more sessions, a second prompt posted while the first prompt's 4 s shell call ran: both prompt hooks ran when the prompts were posted, and the entries were announced at the execution's next request, after the tool result. A steered prompt joined that request, its announcement just before it; a queued one (delivery queue) arrived in the request after, so its context came a step early, in the first prompt's turn.",
        },
        {
          id: "opencode-v2-prompt-context-concurrent-2.4.6",
          version: "2.4.6",
          date: "2026-12-09",
          method: "captured",
          artifact: "fixtures/opencode/2.0/instructions/prompt-context-2.4.6.json",
          what: "The 2.2.0 concurrent-prompt sessions repeated with the same results.",
        },
        {
          version: "2.4.6",
          date: "2026-12-08",
          method: "captured",
          artifact: "fixtures/opencode/2.0/context-watch-linux-246.input.json",
          what: "Linux isolated harness-watch dry run 48231874915: the lane passed and drift was reported in the context callback only. Against the 2.4.1 context-watch-linux snapshot its tools lack generate_image and generate_video, which no decoder reads; which build dropped them is not established. The shell tool still states its shell (Commands run on Linux using bash.), which the shim reads as the posix dialect. Raw forms are preserved; no capability changes.",
        },
        {
          version: "2.6.6",
          date: "2026-12-22",
          method: "captured",
          artifact: "fixtures/opencode/2.0/tool-after-watch-linux-266.input.json",
          what: 'Linux isolated harness-watch run 50933090359 (artifact drift-verdict-opencode-v2): playback passed and drift was reported in the shell execute.after shape only. Against the 2.4.1 tool-after-watch-linux snapshot, result.output adds truncated (boolean), and the empty command\'s result.content text is "(no output, exit code 0)" instead of "(no output)". No decoder or shim reads the added field; tool.after passes result.content through as before. Raw forms are preserved; no capability change.',
        },
        {
          version: "2.6.7",
          date: "2026-12-28",
          method: "captured",
          artifact: "fixtures/opencode/2.0/context-watch-linux-267.input.json",
          what: "Linux isolated harness-watch run 52316105847 (artifact drift-verdict-opencode-v2): playback passed and drift was reported in the context callback only. Against context-watch-linux-246, the read tool's limit schema replaces minimum: 0 with exclusiveMinimum: 0. No decoder or shim reads the advertised tool schemas, and the shell tool still states its shell (Commands run on Linux using bash.), which the shim reads as the posix dialect. Raw forms are preserved; no capability change.",
        },
        {
          id: "opencode-v2-approval-evaluate-2.4.6",
          version: "2.4.6",
          date: "2026-12-08",
          method: "captured",
          artifact: "fixtures/opencode/2.0/approval/evaluate-2.4.6.json",
          what: "The 2.0.29 approval drive repeated with the same results, except that the rejected execution ended interrupted with reason user.",
        },
        {
          id: "opencode-v2-routes-asked-order-2.4.6",
          version: "2.4.6",
          date: "2026-12-09",
          method: "live-probe",
          artifact: ".capture/opencode-v2-routes",
          what: "The 2.0.29 permission.asked ordering probe repeated with the same results.",
        },
        {
          id: "opencode-v2-approval-asked-2.4.6",
          version: "2.4.6",
          date: "2026-12-09",
          method: "captured",
          artifact: "fixtures/opencode/2.0/approval/asked-2.4.6.json",
          what: "The 2.0.29 approval recapture repeated with the same results, the rejected execution ending interrupted with reason user.",
        },
        {
          id: "opencode-v2-routes-assert-tui-2.4.6",
          version: "2.4.6",
          date: "2026-12-08",
          method: "live-probe",
          artifact: ".capture/opencode-v2-routes",
          what: "The 2.0.29 route probe repeated with the same results, except reason user for the rejected execution. In the real TUI under a pseudo-terminal, screen rebuilt with @xterm/headless (route-approval-tui), the forced request showed the host's dialog under the pending shell call: Permission required, Call tool hooknostic-approval, Tool: hooknostic-approval, with Allow once and Reject; the reason in metadata was not shown. Escape rejected it, the call did not run, and the execution ended interrupted.",
        },
        {
          id: "opencode-v2-routes-instructions-2.2.0",
          version: "2.2.0",
          date: "2026-12-08",
          method: "live-probe",
          artifact: ".capture/opencode-v2-routes",
          what: "Windows loopback route probe over serve, isolated state, a probe plugin putting session instruction entries: one put before the session's first model request (at session.created, or in the first prompt hook) was rendered in the system message as <context key=...>value</context> and kept in every later request. One put later (in a later prompt hook, or in execute.after) was announced at the next step as a user-role <system-update> around the same tag, with <, > and & in the value written as HTML entities, and the system message was not changed. Updating a key announced that it changed and supersedes the previous value. After a compaction every entry was rendered in the system message.",
        },
        {
          id: "opencode-v2-prompt-context-updated-2.2.0",
          version: "2.2.0",
          date: "2026-12-08",
          method: "captured",
          artifact: "fixtures/opencode/2.0/instructions/updated-2.2.0.json",
          what: "Windows loopback serve drive (drive.mjs prompt-context), isolated state: the generated hook's prompt.before addContext was put as an entry keyed hooknostic-prompt- and the prompt's message id, and raised session.instructions.updated with that key and its rendered text. The first prompt's context reached that turn's first request in the system message, the second's just before the prompt as a system update, and after a compaction both were in the system message while the third's was announced before its prompt (instructions/prompt-context-2.2.0.json).",
        },
        {
          id: "opencode-v2-prompt-context-updated-2.4.6",
          version: "2.4.6",
          date: "2026-12-08",
          method: "captured",
          artifact: "fixtures/opencode/2.0/instructions/updated-2.4.6.json",
          what: "The 2.2.0 prompt-context drive repeated with the same results.",
        },
        {
          id: "opencode-v2-routes-instructions-2.4.6",
          version: "2.4.6",
          date: "2026-12-08",
          method: "live-probe",
          artifact: ".capture/opencode-v2-routes",
          what: "The 2.2.0 instruction-entry probe repeated with the same results. A put whose key does not match ^[a-z0-9][a-z0-9._-]*$ (capitals, a colon) is rejected, so a message id with capitals cannot be a key as it is; a put at session.created followed at once by a prompt still reached the first request's system message.",
        },
        {
          version: "2.4.6",
          date: "2026-12-09",
          method: "live-probe",
          artifact: "packages/cli/test/opencode-v2-playback.test.ts",
          what: "The 2.0.17 replaceInput(null) playback repeated, with the same results before and after the shim refused the rewrite.",
        },
        {
          version: "2.5.0",
          date: "2026-12-09",
          method: "captured",
          artifact: "fixtures/opencode/2.0/remote/observations-sse-retry.json",
          what: "Windows loopback remote MCP drives, after harness-watch dry run 48244350624 failed the SSE playback assertion. Under default protocol selection the legacy SSE endpoint gets two connection attempts, each a server/discover POST and an initialize POST answered 405, and still no fallback GET; with protocol legacy it gets one initialize, as before. Six runs agreed. 2.4.6, the build before, made one attempt (discover, initialize) and 2.0.17 one initialize. The Streamable HTTP server is initialized twice and probed once. The release notes mention remote MCP connection pooling; that it causes this is not established. No decoder, shim or capability change.",
        },
        {
          id: "opencode-v2-model-2.4.6",
          version: "2.4.6",
          date: "2026-12-14",
          method: "captured",
          artifact: "fixtures/opencode/2.0/model-2.2",
          what: 'The retained context callbacks of 2.4.1 and 2.4.6 (Linux, harness-watch) carry the model as {id, providerID} ("hooknostic-playback", "playback"); decoded for this range they carry it as model.id and model.provider (ADR-0049). No title, generate or compaction callback, and no session.compaction.ended event, was retained on a build of this range, so those stay unfilled here.',
        },
      ],
    },
    fields: { ...opencodeV2ToolCwdFields, ...opencodeV2LateModelFields },
    matrix: {
      ...opencodeV2Matrix,
      ...approvalCells(
        [
          { record: "opencode-v2-routes-assert-tui-2.4.6" },
          { record: "opencode-v2-approval-evaluate-2.4.6" },
          { record: "opencode-v2-routes-asked-order-2.4.6" },
          { record: "opencode-v2-approval-asked-2.4.6" },
        ],
        {
          observedOn: "2.4.6",
          tui: "The TUI shows the host's own dialog under the pending call (Permission required, Call tool hooknostic-approval) with Allow once and Reject, and not the reason (observed on 2.4.6).",
        },
      ),
      "prompt.before.context.add": {
        level: "approximate",
        evidence: [
          { record: "opencode-v2-routes-instructions-2.2.0" },
          { record: "opencode-v2-prompt-context-updated-2.2.0" },
          { record: "opencode-v2-prompt-context-concurrent-2.2.0" },
          { record: "opencode-v2-routes-instructions-2.4.6" },
          { record: "opencode-v2-prompt-context-updated-2.4.6" },
          { record: "opencode-v2-prompt-context-concurrent-2.4.6" },
        ],
        rationale:
          "Via an instruction entry (ctx.session.instructions, which 2.1.4 does not have), one per prompt per plugin, keyed hooknostic-prompt-, 12 hex digits naming the plugin (a digest of the id OpenCode loads it by), -, and the prompt's message id. The captures here were made when the key was hooknostic-prompt- and the message id alone; that two plugins' entries for one prompt coexist rests on the captured behaviour that distinct keys coexist and on a shim test, not on a two-plugin capture. The plugin's part is a 48-bit prefix of a hash, so two plugins installed together sharing it is negligible but possible; then the later plugin's context replaces the earlier's for that prompt. The prompt hook puts it when the prompt is posted, and the entry is session state, announced at the session's next model request. So the context reaches the prompt's first request when the prompt starts an execution, or is steered into a running one, where it is announced just before the steered prompt. A prompt queued behind a running execution (delivery queue) has its context announced in that execution's next request, a step before the queued prompt arrives, so the model reads it in the earlier prompt's turn (2.2.0 and 2.4.6). The session's first prompt's context is rendered in the system message, as <context key=...>; a later one's is announced as a user-role <system-update> around the same tag, with <, > and & in the context written as HTML entities. Each entry stays in force for the rest of the session: later requests keep it, and after a compaction the host renders every entry into the system message, so contexts accumulate instead of passing with the transcript. Removing an entry would not make context turn-local either: OpenCode announces a removal as no longer applying, to be disregarded, while the old block stays in the system message, so the shim removes none.",
      },
    },
  },
];
