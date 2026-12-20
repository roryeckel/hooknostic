import type { AgentPluginProjectionProfile } from "@hooknostic/agent-plugin";
import type { CapabilityEntry, CapabilityEvidence, CapabilityProfile } from "@hooknostic/core";

import { COPILOT_SKILL_POLICY_VALIDATION } from "./skill-policy.js";

const CAPTURE = ".capture/copilot/README.md";
const FIXTURES = "fixtures/copilot/1.0";
const PLAYBACK = "packages/cli/test/harness-playback.test.ts";

/**
 * Why the hooks reference's progress lines are no notify channel for
 * Hooknostic, shared by the three *.notify cells (1.0.123, surface-probe.mjs
 * progress and surface-probe-pty.mjs progress; the stop-notify playback watch).
 */
const PROGRESS_NOTICE =
  'On 1.0.123 on Windows a {"type":"progress"} stdout line from a powershell-form entry is shown to the user, in the TUI timeline and in -p output, and never sent to the model. From the exec entry Hooknostic generates it is not stripped: it is shown nowhere, and the answer after it is lost where an answer was observable, on sessionStart (additionalContext), and on agentStop and subagentStop (decision block, on 1.0.101 too, Windows and Linux) (.capture/copilot/README.md).';

/** The two playback controls exercise a request by this hook and by a sibling. */
function stopFlagProbe(version: string): AgentPluginProjectionProfile["source"]["validatedOn"][number] {
  return {
    version,
    date: "2026-12-20",
    method: "live-probe",
    artifact: PLAYBACK,
    what: "Offline Linux x64, -p: the root agentStop flag changed from false to true after a block from the generated hook or a separate native entry. On a continued child, agentStop still reported false while subagentStop reported true.",
  };
}

/** The stop-prevent drive's subagent agentStop block, as it ran on each build. */
function subagentStopBlock(version: string): AgentPluginProjectionProfile["source"]["validatedOn"][number] {
  return {
    version,
    date: "2026-12-09",
    method: "live-probe",
    artifact: PLAYBACK,
    what: "agentStop around an explore subagent over the loopback model, headless on Windows and in a Debian container: agentStop fired for the subagent (its payload carrying agentId, agentType and parentAgentId) and then for the top-level turn. A native hook answering decision block to the subagent's agentStop only added no turn against a baseline session that never blocked, and its reason reached no model request; blocking the top-level agentStop instead forced a turn carrying it.",
  };
}

/** surface-probe.mjs tools case call-ids, as it ran on each build; cited as copilot-tool-call-ids-<version>. */
function toolCallIdProbe(
  version: string,
  what: string,
  date = "2026-12-09",
): AgentPluginProjectionProfile["source"]["validatedOn"][number] {
  return {
    id: `copilot-tool-call-ids-${version}`,
    version,
    date,
    method: "live-probe",
    artifact: CAPTURE,
    what: `Tool call ids over the loopback model (surface-probe.mjs tools call-ids): two view calls in one turn, the model giving each its own call id, with camelCase and PascalCase tool hooks. ${what}`,
  };
}

/**
 * The 2026-12-11 runs on Windows: Copilot found a stored GitHub login outside
 * its scratch homes (.capture/copilot/README.md, "Account isolation").
 */
const SIGNED_IN =
  "Copilot was signed in to the account through a stored login, and fetched its managed-settings policy (empty). Every model request went to the local playback model; no Copilot model credit was spent.";

/**
 * The 2026-12-13 runs on Windows, as a separate local user with no stored
 * GitHub login (.capture/copilot/README.md, "Runs without a stored login").
 */
const NO_LOGIN =
  "Run as a separate local Windows user with no stored GitHub login: every Copilot process log kept from the run showed no sign-in and no account or policy fetch. Every model request went to the local playback model; no Copilot model credit was spent.";

/**
 * The 2026-12-15 runs on Windows, in Copilot's offline mode
 * (.capture/copilot/README.md, "Rewriting apply_patch").
 */
const OFFLINE =
  "Run with COPILOT_OFFLINE=true: every session's Copilot process log reported offline mode, no authenticated GitHub host and a policy with no source, and showed no sign-in and no account or policy fetch. Every model request went to the local playback model; no Copilot model credit was spent.";

/**
 * surface-probe.mjs patch-rewrite, as it ran on each build, cited as
 * copilot-patch-rewrite-<version>. `nullReply` is what modifiedArgs null did
 * there, the one answer the builds differ on.
 */
function patchRewriteProbe(
  version: string,
  nullReply: string,
): AgentPluginProjectionProfile["source"]["validatedOn"][number] {
  return {
    id: `copilot-patch-rewrite-${version}`,
    version,
    date: "2026-12-15",
    method: "live-probe",
    artifact: CAPTURE,
    what: `preToolUse modifiedArgs by effect over the loopback model (surface-probe.mjs patch-rewrite, Windows, gpt-5.4 on the Responses wire), judged by the files on disk, with the hook answering as the adapter encodes a rewrite: apply_patch's patch text replaced by another patch string applied the replacement and not the original, and the permission request and postToolUse named the replacement; a powershell call's arguments replaced by an object ran the replacement (the control), and so did a string holding the arguments' JSON text. An object (the patch under input or patch), an array, a number or a boolean in place of the patch was JSON-encoded into it and failed to parse, and the bare command string, an array, a number or a boolean in place of the shell call's arguments failed the call: neither the original nor the replacement ran, and postToolUseFailure fired. ${nullReply} ${OFFLINE}`,
  };
}

/**
 * What the adapter's reader rests on, as every stop of every build showed it
 * on both platforms: the stop's hook.start states the payload's session,
 * links to the final message through its turn end, and has a hook.end no hook
 * of the stop can read.
 */
const STOP_LINKS =
  "In every stop the hook.start's data.input stated the payload's sessionId, its parentId was the id of an assistant.turn_end of the same agent, and that event's parentId was the id of that agent's final assistant.message, of the same turnId. Each hook.start had one hook.end, of the same data.hookInvocationId, written after every entry of the stop had run: no read a hook made held its own stop's, and every earlier stop of the same agent in a read had its hook.end there.";

/**
 * The offline sentences of a run against a real model: COPILOT_OFFLINE as in
 * {@link OFFLINE}, with the model on an endpoint of the owner's own.
 */
const OFFLINE_REAL_MODEL =
  "Run with COPILOT_OFFLINE=true: every session's Copilot process log reported offline mode, no authenticated GitHub host and a policy with no source, and showed no sign-in and no account or policy fetch. No GitHub account or Copilot model was used.";

/**
 * stop-transcript-provider-probe.mjs, as it ran on each build (2026-12-18),
 * cited as copilot-stop-transcript-provider-<version>, and on Linux as
 * copilot-stop-transcript-provider-linux-<version>: the stop transcript with
 * a real model, whose reply streams. `cases` is what was driven; `stream`,
 * how long the slowest model step of each session streamed; `read`, `early`
 * and `readable` are as for {@link stopTranscriptProbe}, over every stop.
 *
 * The runner sampled the file every 20 ms beside the hook's own reads. So
 * the record says each message was first seen whole, which is what a sample
 * can show; whether Copilot made one physical write of it is not observed.
 */
function stopTranscriptProviderProbe(
  version: string,
  host: "windows" | "linux",
  run: { cases: string; stream: string; read: string; early: string; readable: string },
): AgentPluginProjectionProfile["source"]["validatedOn"][number] {
  const where = host === "windows" ? "Windows" : "Linux, in a node:24.24.0-bookworm container with the network on";
  return {
    id: `copilot-stop-transcript-provider-${host === "linux" ? "linux-" : ""}${version}`,
    version,
    date: "2026-12-18",
    method: "live-probe",
    artifact: CAPTURE,
    what: `Stop transcript against a real model (stop-transcript-provider-probe.mjs, ${where}; halogen-qwen3.8-flash-next through an OpenAI-compatible endpoint, on the completions wire, streaming; headless -p; ${run.cases}). The slowest model step of each session streamed for ${run.stream}; the file did not change while a step streamed, and each step's assistant.message was first seen whole, after its stream ended, by a runner that read the file every 20 ms (which shows no read found a message in part, not that it was one write). A hook that read the file at once, ${run.read} ms after the payload's timestamp, found it without the turn's final assistant.message in ${run.early} stops; the stop's own hook.start and the events before it were readable at ${run.readable} ms, and nothing was appended after it. On that read the rule's answer was the reply -p printed (all of its output, or the end of it after a tool call's lines) and the message the hook.start's parentId leads to through an assistant.turn_end, in every stop; reasoning was in reasoningText, with content a string. For each case the event order was that of the loopback run of this build, and the events the rule reads and the payload had no key those runs lacked. ${OFFLINE_REAL_MODEL}`,
  };
}

/** The five cases stop-transcript-provider-probe.mjs drives. */
const FIVE_REAL_MODEL_CASES =
  "a short reply, a long one, a tool call then a reply, a preamble beside a tool call then a reply, and a second prompt in a resumed session";

/** What an empty reply did on the builds up to 1.0.111 (stop-transcript-probe.mjs). */
const EMPTY_REPLY_STOPS_ONCE = "An empty reply fired agentStop once.";
/** And from 1.0.123. */
const EMPTY_REPLY_STOPS_TWICE =
  "An empty reply fired agentStop; after a tool call Copilot then asked the model again with a user.message of its own and fired agentStop a second time, the rule giving absent at both.";

/**
 * stop-transcript-probe.mjs, as it ran on each build (2026-12-18), cited as
 * copilot-stop-transcript-<version>. What differs by build, each over the
 * stops made with the model answering after 1.5 s and no hook delay: `read`,
 * when the immediate reads that came too early were made; `early`, how many
 * of that timing's stops they were, with `held` saying what the rest found;
 * and `readable`, when those same stops' own events were readable. The stops
 * made with the model answering at once
 * are not in these ranges (.capture/copilot/README.md says where they differ).
 * `empty` is what an empty reply did. Times are from the payload's timestamp.
 */
function stopTranscriptProbe(
  version: string,
  times: { read: string; early: string; held?: string; readable: string },
  empty: string,
): AgentPluginProjectionProfile["source"]["validatedOn"][number] {
  return {
    id: `copilot-stop-transcript-${version}`,
    version,
    date: "2026-12-18",
    method: "live-probe",
    artifact: CAPTURE,
    what: `Stop transcript over the loopback model (stop-transcript-probe.mjs, Windows; claude-sonnet-4.5 on completions and gpt-5.4 on Responses; headless -p and the TUI): the file agentStop's transcriptPath names (Stop's transcript_path, the same file) is written about 100 ms behind. With the model answering after 1.5 s, a hook that read it at once, ${times.read} ms after the payload's timestamp, found it without the turn's final assistant.message in ${times.early} stops${times.held === undefined ? "" : ` (${times.held})`}, and in those stops the stop's own hook.start (hookType agentStop, data.input.timestamp the payload's) and the events before it were readable ${times.readable} ms after the timestamp. With the model answering at once it found no file at a session's first stop (12 of 12), and a hook delayed 400 ms read the stop's events at once in 15 of 15. On the read that held that hook.start, the last assistant.message with text in the same agent's last finished model step (assistant.turn_start to assistant.turn_end; a subagent's events carry a top-level agentId) was the turn's final reply in every stop: after a preamble and a tool call, on a resumed session's second prompt, after a blocked stop's continuation, for an explore subagent and its parent, on the Responses wire, and for a Stop entry. It was absent where the last step's content was empty, where the last text anywhere in the file was an earlier prompt's reply, the blocked reply or the subagent's. ${STOP_LINKS} ${empty} A failed model request (HTTP 400 or 500) fired no agentStop. ${OFFLINE}`,
  };
}

/**
 * stop-transcript-probe.mjs on Linux, as it ran on each build (2026-12-18),
 * cited as copilot-stop-transcript-linux-<version>. `read`, `early`, `held`
 * and `readable` are as for {@link stopTranscriptProbe}: the stops made with
 * the model answering after 1.5 s and no hook delay. `note` is what else that
 * build's Linux runs showed, with its own scope stated in it.
 */
function stopTranscriptLinuxProbe(
  version: string,
  times: { read: string; early: string; held?: string; readable: string },
  note?: string,
): AgentPluginProjectionProfile["source"]["validatedOn"][number] {
  return {
    id: `copilot-stop-transcript-linux-${version}`,
    version,
    date: "2026-12-18",
    method: "live-probe",
    artifact: CAPTURE,
    what: `Stop transcript on Linux over the loopback model (stop-transcript-probe.mjs in a node:24.24.0-bookworm container under --network none; the same cases as on Windows, headless -p and the TUI): the file is written about 100 ms behind there too. With the model answering after 1.5 s, a hook that read it at once, ${times.read} ms after the payload's timestamp, found it without the turn's final assistant.message in ${times.early} stops${times.held === undefined ? "" : ` (${times.held})`}, and in those stops the stop's own hook.start and the events before it were readable at ${times.readable} ms. A hook delayed 400 ms read them at once in 15 of 15. On the read that held that hook.start the rule gave the turn's final reply in every stop, and absent where the last step's content was empty; event shapes and payload keys matched the Windows runs of this build; a failed model request fired no agentStop. ${STOP_LINKS} ${note === undefined ? "" : `${note} `}${OFFLINE}`,
  };
}

/**
 * When the hook process started on Linux, on a build whose every headless
 * first stop started it late. The scope is wider than the record's ranges:
 * every stop whose hook did not delay, at either model latency.
 */
function lateFirstStops(first: string, others: string): string {
  return `Over every stop whose hook did not delay, with the model answering after 1.5 s or at once, the first stop of every headless process started its hook ${first}; later stops of a process, subagent stops and TUI stops started it at ${others}.`;
}

/**
 * The Linux runs of 1.0.101 and 1.0.105 run again: the two builds' eight TUI
 * sessions, alone on a quiet host. The capture states the repeat for both
 * builds together.
 */
const TUI_REPEATED_ALONE =
  "run again alone on a quiet host, those sessions and the other build's (1.0.101 and 1.0.105, twelve stops) were readable at 104 to 109 ms.";

/** interactive-approval-probe.mjs allow|esc --loopback without a sign-in, on each build of the 1.0.106 to 1.0.110 profile. */
function cleanApprovalProbe(version: string): AgentPluginProjectionProfile["source"]["validatedOn"][number] {
  return {
    id: `copilot-interactive-approval-clean-${version}`,
    version,
    date: "2026-12-13",
    method: "live-probe",
    artifact: CAPTURE,
    what: `Interactive preToolUse approval over the loopback model (interactive-approval-probe.mjs allow and esc, --loopback, Windows), the 2026-12-11 run repeated without a sign-in: permissionDecision ask surfaced the Hook permission request dialog; Yes was recorded approved, ran the command and the agent made one more request; Esc was recorded denied-interactively-by-user, the command did not run, and the agent made one more request (on 1.0.123 Esc cancels and ends the turn). The no mode, run in its own Job Object, was inconclusive: after Down and Enter the dialog was unchanged, the cursor on "2. No (Esc to stop)" and no reason field, so No is not established on this build. ${NO_LOGIN}`,
  };
}

/**
 * stop-prevent-probe.mjs, cited as copilot-stop-prevent-<version>: on each
 * build of the 1.0.106 to 1.0.110 profile (2026-12-13), and on 1.0.111 and
 * 1.0.123 (2026-12-14), each with the same result.
 */
function stopPreventProbe(
  version: string,
  date = "2026-12-13",
): AgentPluginProjectionProfile["source"]["validatedOn"][number] {
  return {
    id: `copilot-stop-prevent-${version}`,
    version,
    date,
    method: "live-probe",
    artifact: CAPTURE,
    what: `Stop prevention by effect over the loopback model (stop-prevent-probe.mjs, Windows): five headless sessions, each with a native agentStop hook recording its input and answer. Blocking the top-level agentStop once made exactly one agent request more than a baseline that never blocked, and only that request carried the reason. Blocking only the subagent's agentStop (its payload carrying agentId, agentType and parentAgentId) made exactly the baseline's agent requests, none carrying the reason. Blocking every top-level stop drew nine agentStop calls and nine blocks, and eight continuations: each of the first eight blocks was answered by one continuation carrying that block's own numbered reason, the ninth by none, and the turn ended, with stop_hook_active true on every call after the first and no playback error. The verdict found no problem. ${NO_LOGIN}`,
  };
}

/** interactive-approval-probe.mjs --loopback, as it ran on each build of the 1.0.106 to 1.0.110 profile. */
function loopbackApprovalProbe(version: string): AgentPluginProjectionProfile["source"]["validatedOn"][number] {
  return {
    id: `copilot-interactive-approval-${version}`,
    version,
    date: "2026-12-11",
    method: "live-probe",
    artifact: CAPTURE,
    what: `Interactive preToolUse approval over the loopback model (interactive-approval-probe.mjs allow|esc --loopback, Windows): permissionDecision ask surfaced the Hook permission request dialog; Yes was recorded approved, ran the command and the agent made one more request; Esc was recorded denied-interactively-by-user, the command did not run, and the agent made one more request carrying the denial (on 1.0.123 Esc cancels and ends the turn). The no mode did not complete, twice: after No and Enter the dialog stayed open, so No alone is not established on this build. ${SIGNED_IN}`,
  };
}

/** The stop-notify playback watch, as it ran on each build. */
function stopNoticeWatch(version: string): AgentPluginProjectionProfile["source"]["validatedOn"][number] {
  return {
    version,
    date: "2026-12-08",
    method: "live-probe",
    artifact: PLAYBACK,
    what: 'Stop-notify watch over the loopback model, headless on Windows and in a Debian container: agentStop entries, and subagentStop entries around an explore subagent, in the generated exec form, one printing two {"type":"progress"} lines then decision block and one answering systemMessage, showed neither in -p stdout or stderr or a model request, and that block forced no turn; the same block alone forced another turn carrying its reason to the model. agentStop also fired when the subagent finished, and a block there did not keep it going.',
  };
}

/**
 * The builds before userPromptSubmitted additionalContext reached the model
 * beside other hooks' (1.0.111): prompt context is emulated through
 * modifiedPrompt there. Two profiles cover it, split at the tool call id.
 */
export const COPILOT_LEGACY_RANGE = ">=1.0.101 <1.0.111";
/**
 * From 1.0.106: preToolUse and postToolUse carry the model's tool call id
 * (toolCallId, or tool_use_id in the PascalCase format); 1.0.105 does not
 * (.capture/copilot/README.md, "Tool call ids").
 */
export const COPILOT_TOOL_CALL_ID_RANGE = ">=1.0.106 <2";
/** The legacy builds before the tool call id. */
export const COPILOT_NO_TOOL_CALL_ID_RANGE = ">=1.0.101 <1.0.106";
/** The legacy builds with the tool call id. */
export const COPILOT_LEGACY_TOOL_CALL_ID_RANGE = ">=1.0.106 <1.0.111";
/** From 1.0.111: native prompt context (captured on 1.0.111 and 1.0.123). */
export const COPILOT_RANGE = ">=1.0.111 <2";
/**
 * Where userPromptSubmitted additionalContext is the prompt.before context
 * channel: the range of the profile that rates prompt.before.context.add
 * exact. The encoding follows that resolved rating, not this range.
 */
export const COPILOT_PROMPT_CONTEXT_RANGE = COPILOT_RANGE;

const buildsWithBothDrives = ["1.0.128", "1.0.129"];

function nativeReentryProbe(version: string) {
  const overlay = buildsWithBothDrives.includes(version);
  const scope = overlay
    ? "Windows and Linux x64 via --plugin-dir and local and git marketplaces"
    : "Linux x64 via --plugin-dir";
  return {
    id: `copilot-native-reentry-${version}`,
    version,
    date: "2026-12-20",
    method: "live-probe" as const,
    artifact: ".capture/agent-plugins-copilot",
    what:
      `${scope}, -p with one native plugin: userPromptSubmitted ran again on its own agentStop reason. Context reached the continuation. A block prevented it without leaking the instruction or context on resume. Submitting the same text externally produced identical input except for timestamp.` +
      (overlay
        ? " Adding portable SessionStart and UserPromptSubmit commands by hand did not change this; neither ran on the continuation."
        : ""),
  };
}

// A native-only control per profile. Earlier builds need no 1.1 support to
// demonstrate what their userPromptSubmitted payload carries.
function nativePromptProbe(version: string, reentryBuilds = [version]) {
  const record = {
    id: `copilot-delegated-prompt-${version}`,
    version,
    date: "2026-12-20",
    method: "live-probe" as const,
    artifact: ".capture/agent-plugins-copilot",
    what: "Linux x64, -p with one native plugin via --plugin-dir: userPromptSubmitted carried agentId and parentAgentId for a delegated explore task. Submitting the same text at the root carried neither. Both received the ordered context additions. A guard prevented the child request while the parent continued, and blocked the external replay before any model request.",
  };
  const entry: CapabilityEntry = {
    level: "exact",
    rationale:
      "The reported IDs on a delegated userPromptSubmitted: agentId matched the child's sessionId, parentAgentId the parent's sessionId. Neither was present on the root submission. Absence does not establish user origin.",
    evidence: [{ record: record.id }],
  };
  return {
    record,
    reentry: reentryBuilds.map(nativeReentryProbe),
    fields: { "prompt.before.correlation.agentId": entry, "prompt.before.correlation.parentAgentId": entry },
  };
}

const legacyPrompt = nativePromptProbe("1.0.101");
const legacyWithIdsPrompt = nativePromptProbe("1.0.106");
const currentPrompt = nativePromptProbe("1.0.129", buildsWithBothDrives);

/**
 * Facts from the builds of {@link COPILOT_LEGACY_RANGE}. One home for the
 * capture record, so a projection cannot claim a session the adapter profile
 * does not name.
 */
const copilotLegacyValidationRecords: AgentPluginProjectionProfile["source"]["validatedOn"] = [
  {
    version: "1.0.101",
    date: "2026-10-20",
    method: "captured",
    artifact: FIXTURES,
    what: "camelCase and VS Code compatible (PascalCase) hook payloads for every advertised event, captured on Windows over the model provider, including tool argument shapes and the permissionRequest payload.",
  },
  {
    version: "1.0.101",
    date: "2026-10-21",
    method: "captured",
    artifact: FIXTURES,
    what: "Interactive /compact produced preCompact with trigger manual and transcriptPath; the capture is fixtures/copilot/1.0/pre-compact.input.json.",
  },
  {
    id: "copilot-effect-channels-1.0.101",
    version: "1.0.101",
    date: "2026-10-20",
    method: "live-probe",
    artifact: CAPTURE,
    what: "Effect channels verified by effect: preToolUse deny/ask/modifiedArgs/additionalContext, postToolUse modifiedResult/additionalContext, postToolUseFailure additionalContext, permissionRequest allow/deny, agentStop block with its eight-block guard, and sessionStart context injection.",
  },
  {
    id: "copilot-interactive-approval-1.0.101",
    version: "1.0.101",
    date: "2026-10-20",
    method: "live-probe",
    artifact: CAPTURE,
    what: "Interactive preToolUse approval: a hook returning permissionDecision ask surfaced the native Hook permission request; Yes ran the command, while No/Esc denied it. The session log recorded approved and denied-interactively-by-user, and the marker file appeared only on approval.",
  },
  {
    version: "1.0.101",
    date: "2026-10-20",
    method: "live-probe",
    artifact: CAPTURE,
    what: "Session routing: repository hooks need folder trust and load from the session's cwd, userPromptSubmitted exit 2 and additionalContext are dropped, a resume payload reports source resume, and preToolUse command hooks are fail-closed on non-zero exit.",
  },
  {
    version: "1.0.101",
    date: "2026-10-20",
    method: "live-probe",
    artifact: CAPTURE,
    what: "Shell interpreters observed by effect: the Windows powershell tool ran Windows PowerShell 5.1 and the only shell tool advertised there, while the Linux bash tool ran /usr/bin/bash.",
  },
  {
    version: "1.0.101",
    date: "2026-10-21",
    method: "live-probe",
    artifact: ".capture/shell-dialects",
    what: "macOS arm64 shell interpreter: Copilot's bash tool ran /bin/bash, so the posix pin holds on macOS as well as Linux. The run is recorded in .capture/shell-dialects/observations-macos-copilot.json.",
  },
  {
    version: "1.0.101",
    date: "2026-10-20",
    method: "live-probe",
    artifact: CAPTURE,
    what: "Agent Plugins 1.0 plugin facts: skills and mcp.json load through --plugin-dir, ${PLUGIN_ROOT} and ${PLUGIN_DATA} expand in command, args, env and cwd, ambient variables also expand there and in remote headers, com.github.copilot hooks fire, and a local marketplace install is loaded live without copying or installing dependencies.",
  },
  {
    version: "1.0.101",
    date: "2026-10-20",
    method: "live-probe",
    artifact: CAPTURE,
    what: "Skill text: a loaded skill's context carries its Base directory but the body shows ${SKILL_DIR}, ${PLUGIN_ROOT}, ${PLUGIN_DATA} and $CLAUDE_SESSION_ID as written.",
  },
  {
    version: "1.0.101",
    date: "2026-10-21",
    method: "live-probe",
    artifact: CAPTURE,
    what: "Unclaimed channels probed by effect: userPromptSubmitted {decision: block} kept the prompt from the model and modifiedPrompt replaced its model-facing text; postToolUse {decision: block} replaced the result and stopped a sequential run, dropping additionalContext beside it; continue:false, systemMessage on both stop events, permissionRequest additionalContext, and preCompact block (JSON or exit 2) and additionalContext were all ignored.",
  },
  {
    version: "1.0.101",
    date: "2026-10-21",
    method: "live-probe",
    artifact: CAPTURE,
    what: "Hook loader and MCP expansion: a malformed entry rejects a plugin hooks.json whole but only itself in .github/hooks; ${NAME}, ${NAME:-fallback} and bare $NAME expand in stdio command, args, env and cwd and in remote url and header values, header names never; a plugin stdio cwd outside the specification forms runs in the plugin root.",
  },
  {
    version: "1.0.101",
    date: "2026-10-21",
    method: "live-probe",
    artifact: CAPTURE,
    what: "GITHUB_WORKSPACE on Linux: project .github/mcp.json is still read from the session directory, but a stdio server without cwd is spawned in GITHUB_WORKSPACE and its relative args resolve there; an explicit relative cwd resolves against the session project.",
  },
  {
    version: "1.0.101",
    date: "2026-10-21",
    method: "live-probe",
    artifact: CAPTURE,
    what: "Installed plugins on Linux: a git-URL install and plugin@marketplace from a git-hosted marketplace copy the package under installed-plugins and run no dependency install; the copied hook fires and its stdio server starts, and hooks see PLUGIN_ROOT but not PLUGIN_DATA on every route.",
  },
  {
    version: "1.0.101",
    date: "2026-10-21",
    method: "captured",
    artifact: FIXTURES,
    what: "notification payloads on Linux for shell_completed and agent_idle, stating hook_event_name Notification; declined, with fixtures/copilot/1.0/declined.json recording why.",
  },
  {
    version: "1.0.101",
    date: "2026-10-21",
    method: "live-probe",
    artifact: CAPTURE,
    what: "Claude Code project hooks on Linux: Copilot runs .claude/settings.json and .claude/settings.local.json hooks, runs a command as a shell string and ignores args, so Hooknostic's Claude entry failed and preToolUse failed closed; one entry with exec beside command or a non-numeric timeoutSec dropped the file's whole hooks field, siblings included (claude-settings-probe.sh).",
  },
  {
    version: "1.0.101",
    date: "2026-10-21",
    method: "captured",
    artifact: FIXTURES,
    what: "permissionRequest names an MCP tool <server>/<tool> (probe/probe_echo) where its preToolUse names it probe-probe_echo; the capture is fixtures/copilot/1.0/permission-request-mcp.input.json.",
  },
  {
    version: "1.0.101",
    date: "2026-10-21",
    method: "live-probe",
    artifact: CAPTURE,
    what: "Foreign components on Linux: a skill in both .agents/skills and .claude/skills is listed once from .agents/skills, distinct names merge, and a root .mcp.json, even empty or unparseable, is the only workspace MCP file read, so .github/mcp.json is ignored beside it (foreign-components-probe.sh).",
  },
  {
    version: "1.0.101",
    date: "2026-10-21",
    method: "live-probe",
    artifact: CAPTURE,
    what: 'A root .mcp.json shared with Claude: .github/copilot/settings.json disabledMcpServers kept named servers from starting while repo-level deniedMcpServers was ignored, Claude\'s disabledMcpjsonServers was ignored, and a cwd "." entry started in the project with GITHUB_WORKSPACE set elsewhere (foreign-components-probe.sh).',
  },
  COPILOT_SKILL_POLICY_VALIDATION,
  {
    version: "1.0.102",
    date: "2026-10-30",
    method: "live-probe",
    artifact: CAPTURE,
    what: 'sessionStart output over the loopback model, headless and in the TUI, camelCase and PascalCase: systemMessage was dropped at parse (absent from hook.end, every output stream, the screen and every model request) for sources new, resume and a TUI /clear; additionalContext reached the model as its own user message; a type:"prompt" entry ran only in the TUI, as an auto-submitted user turn the model answered. The same held on 1.0.101.',
  },
  {
    version: "1.0.102",
    date: "2026-12-13",
    method: "live-probe",
    artifact: ".capture/mcp-header-auth",
    what: "copilot mcp list contacted no server, so one print-mode session was run over a loopback model, with isolated state: a user-level http MCP server whose declared Authorization header a loopback peer rejected with 401 got requests for OAuth protected-resource metadata, the header sent along, and its tool was not offered to the model. A server declaring an x-api-key header, or none, was treated the same. The session printed only the model's reply, so no MCP status was read.",
  },
  stopNoticeWatch("1.0.101"),
  subagentStopBlock("1.0.101"),
  stopFlagProbe("1.0.101"),
  legacyPrompt.record,
  ...legacyPrompt.reentry,
  toolCallIdProbe(
    "1.0.105",
    "No preToolUse or postToolUse payload carried a tool call id, in either format, as on 1.0.101; the next build, 1.0.106, does.",
  ),
  patchRewriteProbe(
    "1.0.101",
    "modifiedArgs null failed the call too, for the patch and the shell call alike. 1.0.101 is the adapter's floor, and it already advertised apply_patch.",
  ),
  // The stop transcript on this profile's floor and its last build.
  stopTranscriptProbe(
    "1.0.101",
    { read: "64 to 98", early: "59 of 59", readable: "102 to 119" },
    EMPTY_REPLY_STOPS_ONCE,
  ),
  stopTranscriptProbe(
    "1.0.105",
    {
      read: "64 to 82",
      early: "58 of 59",
      held: "the other, a TUI stop read at 113 ms, held it",
      readable: "102 to 130",
    },
    EMPTY_REPLY_STOPS_ONCE,
  ),
  {
    version: "1.0.101",
    date: "2026-12-18",
    method: "captured",
    artifact: FIXTURES,
    what: "turn-stop-transcript, turn-stop-transcript-early and turn-stop-transcript-empty: agentStop payloads with the session event log each names, as the stop hook read it over the loopback model (stop-transcript-probe.mjs, cases preamble-tool-text and empty-final), the text of Copilot's system message elided from the log. The first two are one stop after a preamble and a tool call: the first read that held the stop's own hook.start, whose last model step holds the final reply, and the read made as the hook started, which ends at that step's assistant.turn_start and holds only the preamble. The third is a stop whose last step's content is empty, after a step with text.",
  },
  // The same probe on Linux, on the same two builds.
  stopTranscriptLinuxProbe(
    "1.0.101",
    { read: "19 to 91", early: "59 of 59", readable: "101 to 171" },
    `Three TUI stops, run beside two other builds, were readable only at 150 to 171 ms, the rest by 111 ms; ${TUI_REPEATED_ALONE}`,
  ),
  stopTranscriptLinuxProbe(
    "1.0.105",
    { read: "19 to 81", early: "59 of 59", readable: "102 to 164" },
    `One TUI stop, run beside two other builds, was readable only at 164 ms, the rest by 109 ms; ${TUI_REPEATED_ALONE}`,
  ),
  // And against a real model, whose reply streams, on this profile's floor.
  stopTranscriptProviderProbe("1.0.101", "windows", {
    cases: FIVE_REAL_MODEL_CASES + ", once each",
    stream: "6 to 38 s",
    read: "66 to 77",
    early: "6 of 6",
    readable: "105 to 114",
  }),
];

/** Records from the builds of {@link COPILOT_LEGACY_TOOL_CALL_ID_RANGE}. */
const copilotLegacyToolCallIdValidationRecords: AgentPluginProjectionProfile["source"]["validatedOn"] = [
  toolCallIdProbe(
    "1.0.106",
    "The first build whose tool events carry it: each preToolUse and postToolUse carried its own call's id, toolCallId in camelCase and tool_use_id in PascalCase, the same before and after the call; the reads drew no permissionRequest. 1.0.105 carried none.",
  ),
  toolCallIdProbe(
    "1.0.108",
    `As on 1.0.106: each call's pre and post events carried that call's own id, in both formats; the reads drew no permissionRequest. Re-run to give the 2026-12-09 bisect's 1.0.108 step a record of its own. ${SIGNED_IN}`,
    "2026-12-11",
  ),
  loopbackApprovalProbe("1.0.106"),
  toolCallIdProbe(
    "1.0.110",
    "As on 1.0.106: each call's pre and post events carried that call's own id, in both formats.",
  ),
  {
    version: "1.0.110",
    date: "2026-12-09",
    method: "captured",
    artifact: FIXTURES,
    what: "tool-before-view and tool-after-view: the first of two view calls in one turn, its preToolUse and postToolUse both carrying toolCallId call_hkn_first, the id the model gave that call (surface-probe.mjs tools call-ids).",
  },
  loopbackApprovalProbe("1.0.110"),
  // The 2026-12-13 runs without a sign-in (NO_LOGIN). The 2026-12-11 records
  // above (copilot-tool-call-ids-1.0.108, copilot-interactive-approval-1.0.106
  // and -1.0.110), from runs Copilot was signed in for, stay as written:
  // records are append-only (ADR-0043). These observed the same and are cited
  // beside them.
  {
    id: "copilot-tool-call-ids-clean-1.0.108",
    version: "1.0.108",
    date: "2026-12-13",
    method: "live-probe",
    artifact: CAPTURE,
    what: `Tool call ids over the loopback model (surface-probe.mjs tools call-ids), the 2026-12-11 run repeated without a sign-in: two view calls in one turn, the model giving each its own call id, with camelCase and PascalCase tool hooks. Each call's preToolUse and postToolUse carried that call's own id, toolCallId and tool_use_id alike; the reads drew no permissionRequest, and Copilot exited 0. ${NO_LOGIN}`,
  },
  cleanApprovalProbe("1.0.106"),
  cleanApprovalProbe("1.0.110"),
  stopPreventProbe("1.0.106"),
  stopPreventProbe("1.0.110"),
  stopFlagProbe("1.0.106"),
  legacyWithIdsPrompt.record,
  ...legacyWithIdsPrompt.reentry,
  {
    id: "copilot-permission-request-ids-1.0.110",
    version: "1.0.110",
    date: "2026-12-13",
    method: "live-probe",
    artifact: CAPTURE,
    what: `Permission requests over the loopback model (surface-probe.mjs tools create-claude, Windows: claude-sonnet-4.5, completions, a scripted create): permissionRequest and PermissionRequest each fired once, reporting the create as edit with {file_path, diff}, and neither carried a tool call id (toolCallId or tool_use_id, or any other call id); the same call's preToolUse and postToolUse carried the model's id in both spellings. Copilot exited 0. ${NO_LOGIN}`,
  },
  patchRewriteProbe(
    "1.0.110",
    "modifiedArgs null was read as no rewrite: the original patch, and the original shell call, ran.",
  ),
  // The stop transcript on this profile's floor and its last build.
  stopTranscriptProbe(
    "1.0.106",
    { read: "62 to 92", early: "59 of 59", readable: "103 to 128" },
    EMPTY_REPLY_STOPS_ONCE,
  ),
  stopTranscriptProbe(
    "1.0.110",
    {
      read: "62 to 89",
      early: "58 of 59",
      held: "the other, a TUI stop read at 167 ms, held it",
      readable: "101 to 115",
    },
    EMPTY_REPLY_STOPS_ONCE,
  ),
  // The same probe on Linux, on the same two builds.
  stopTranscriptLinuxProbe("1.0.106", { read: "19 to 29", early: "59 of 59", readable: "102 to 111" }),
  stopTranscriptLinuxProbe("1.0.110", { read: "20 to 32", early: "59 of 59", readable: "101 to 112" }),
  // And against a real model, whose reply streams, on this profile's last build.
  stopTranscriptProviderProbe("1.0.110", "windows", {
    cases: FIVE_REAL_MODEL_CASES + ", once each",
    stream: "7 to 56 s",
    read: "64 to 70",
    early: "6 of 6",
    readable: "103 to 107",
  }),
];

// A direct read of a standard package is independent of the 1.0 projector
// and the native hook matrix. Each observation covers just that build.
const delegationControls = buildsWithBothDrives.map((version) => ({
  id: `copilot-portable-delegation-${version}`,
  version,
  date: "2026-12-20",
  method: "live-probe" as const,
  artifact: ".capture/agent-plugins-copilot",
  what: "Agent Plugins 1.1, Windows and Linux x64, -p via --plugin-dir and local and git marketplaces: internal task delegation and an identical external submission on resume produced equal UserPromptSubmit inputs. Either portable guard or the TypeScript chain could prevent the child request, or block the external submission. Only native userPromptSubmitted identified the child and parent.",
}));

const directoryNameControls = buildsWithBothDrives.map((version) => ({
  id: `copilot-directory-names-${version}`,
  version,
  date: "2026-12-20",
  method: "live-probe" as const,
  artifact: ".capture/agent-plugins-copilot",
  what: "Agent Plugins 1.1, Windows and Linux x64, headless -p: for two --plugin-dir arguments with the same plugin.json name, Copilot warned and skipped the second directory. Reversing the order reversed which guard ran. Distinct names let both run. Both same-name guards ran with separate data paths across two local or two git marketplaces, or one marketplace and one directory.",
}));

const sessionAndPromptEvidence = buildsWithBothDrives.map((version) => ({
  id: `copilot-portable-hooks-${version}`,
  version,
  date: "2026-12-19",
  method: "live-probe" as const,
  artifact: ".capture/agent-plugins-copilot",
  what: "Agent Plugins 1.1.0, Windows and Linux x64, -p, --plugin-dir and local and git marketplaces: the relocated, re-exported package delivered SessionStart once per new session and UserPromptSubmit on every submission. Contexts from two plugins reached the model, either denial prevented the request and its context on resume, nonzero output was discarded, and per-plugin data survived updates.",
}));

export const mixedHookEvidence = buildsWithBothDrives.map((version) => ({
  id: `copilot-mixed-hooks-${version}`,
  version,
  date: "2026-12-19",
  method: "live-probe" as const,
  artifact: ".capture/agent-plugins-copilot",
  what: "Agent Plugins 1.1.0 with generated native hooks, Windows and Linux x64, -p, --plugin-dir and local and git marketplaces: native sessionStart ran on new sessions and resume, portable SessionStart only on new sessions. Each prompt handler ran once. Denials from the native chain, a local portable command and a second plugin each prevented the request and its context on resume. Context, abstention, nonzero exit and update controls passed.",
}));

// Only the repeat of the full installation drive with Stop enabled
// establishes all three events. The earlier two-event records stay intact.
export const portableHookEvidence = buildsWithBothDrives.map((version) => ({
  id: `copilot-portable-stop-${version}`,
  version,
  date: "2026-12-19",
  method: "live-probe" as const,
  artifact: ".capture/agent-plugins-copilot",
  what: "Agent Plugins 1.1, Windows and Linux x64, headless -p via --plugin-dir and local and git marketplaces: the re-exported SessionStart and UserPromptSubmit context, denial, resume and update checks passed with Stop. Three reasons across two plugins reached one continuation; nonzero replies were discarded. The flag reset on a new submission. Only the native prompt hook ran again for the reasons in a separate mixed probe.",
}));

export const generatedToolEvidence = buildsWithBothDrives.map((version) => ({
  id: `copilot-portable-tools-${version}`,
  version,
  date: "2026-12-19",
  method: "live-probe" as const,
  artifact: ".capture/agent-plugins-copilot",
  what: "Agent Plugins 1.1, Windows and Linux x64, headless -p via --plugin-dir and local and git marketplaces: generated PreToolUse denial beat a sibling allow and covered unprofiled root and child searches. PostToolUse contexts reached the requesting agent, including after a failed read; nonzero output was discarded. The SessionStart, UserPromptSubmit, Stop, resume and update controls passed in the same run.",
}));

const siblingStopControls = buildsWithBothDrives.map((version) => ({
  id: `copilot-sibling-stop-${version}`,
  version,
  date: "2026-12-20",
  method: "live-probe" as const,
  artifact: ".capture/agent-plugins-copilot",
  what: "Windows and Linux x64, -p via --plugin-dir and local and git marketplaces: after excluding its own Stop, a native prompt hook still saw another plugin's portable continuation. Context reached the follow-up. A block prevented it without leaking the reason or context on resume. Repeating the reason as user input produced the same native payload apart from timestamp. Only external submissions triggered portable UserPromptSubmit.",
}));

export const mixedStopEvidence = buildsWithBothDrives.map((version) => ({
  id: `copilot-mixed-stop-${version}`,
  version,
  date: "2026-12-20",
  method: "live-probe" as const,
  artifact: ".capture/agent-plugins-copilot",
  what: "Agent Plugins 1.1, Windows and Linux x64, headless -p via --plugin-dir and local and git marketplaces: native session.start, turn.stop or both beside portable SessionStart, UserPromptSubmit and Stop. Two portable reasons and one native reason reached one follow-up. Both stop channels saw the aggregate flag. Denial, failure, resume, context and update controls passed.",
}));

export const nativeStopEvidence = buildsWithBothDrives.map((version) => ({
  id: `copilot-native-stop-${version}`,
  version,
  date: "2026-12-20",
  method: "live-probe" as const,
  artifact: ".capture/agent-plugins-copilot",
  what: "Agent Plugins 1.1, Windows and Linux x64, headless -p via --plugin-dir and local and git marketplaces: native turn.stop with or without session.start beside portable SessionStart and UserPromptSubmit, without portable Stop or native prompts. Only the native reason reached each requested follow-up, including on resume and after update. Portable prompts ran once per submission. Denial, failure, context and state controls passed.",
}));

export const nativePairEvidence = buildsWithBothDrives.map((version) => ({
  id: `copilot-native-pair-${version}`,
  version,
  date: "2026-12-20",
  method: "live-probe" as const,
  artifact: ".capture/agent-plugins-copilot",
  what: "Agent Plugins 1.1, Windows and Linux x64, headless -p via --plugin-dir and local and git marketplaces: native prompt.before and turn.stop with or without session.start beside portable SessionStart and UserPromptSubmit. The native guard could block its own plugin's follow-up and the identical external prompt. Portable prompt commands ran only on submissions. Denial, failure, resume, context and update controls passed.",
}));

export const discoveryControls = [
  {
    id: "copilot-portable-hooks-absent",
    version: "1.0.127",
    date: "2026-12-19",
    method: "live-probe" as const,
    artifact: ".capture/agent-plugins-copilot",
    what: "On Windows and Linux x64, -p with --plugin-dir ran none of the re-exported Agent Plugins 1.1.0 SessionStart or UserPromptSubmit commands. The prompt the guard would deny reached the model.",
  },
];

/** Records from the builds of {@link COPILOT_RANGE}; the newer profile cites them. */
const copilotCurrentValidationRecords: AgentPluginProjectionProfile["source"]["validatedOn"] = [
  ...discoveryControls,
  ...sessionAndPromptEvidence,
  ...mixedHookEvidence,
  // Separate, narrower probes. No direct package route is derived from these records.
  ...["1.0.128", "1.0.129"].map((version) => ({
    id: `copilot-portable-boundaries-${version}`,
    version,
    date: "2026-12-19",
    method: "live-probe" as const,
    artifact: ".capture/agent-plugins-boundaries",
    what: "Agent Plugins 1.1, Windows and Linux x64, -p with --plugin-dir: PreToolUse saw native rewrites; denials and explicit policy beat allow. One patch combined four operations, glob and task lacked profiles, a failed read reached PostToolUse. Delegation triggered another UserPromptSubmit. Both stop reasons reached one continuation, up to eight continuations; API failure and Linux SIGINT issued no Stop. Exploratory only.",
  })),
  ...portableHookEvidence,
  ...buildsWithBothDrives.map((version) => ({
    id: `copilot-portable-call-ids-${version}`,
    version,
    date: "2026-12-19",
    method: "live-probe" as const,
    artifact: ".capture/agent-plugins-boundaries",
    what: "Agent Plugins 1.1, Windows and Linux x64, -p with --plugin-dir: when independent parent and child responses supplied the same id, two pending calls shared session_id and tool_use_id in both plugins. Distinct ids survived the control. A child's denial and post contexts reached that child's next request.",
  })),
  ...generatedToolEvidence,
  ...siblingStopControls,
  ...mixedStopEvidence,
  ...nativeStopEvidence,
  ...nativePairEvidence,
  ...buildsWithBothDrives.map((version) => ({
    id: `copilot-portable-handler-errors-${version}`,
    version,
    date: "2026-12-20",
    method: "live-probe" as const,
    artifact: ".capture/agent-plugins-copilot",
    what: "Agent Plugins 1.1, Windows and Linux x64, headless -p via --plugin-dir: with onHookError block, generated UserPromptSubmit and PreToolUse commands denied on a handler throw or timeout. Under either policy a module-load error exited 1 without a decision and the prompt or file read went through.",
  })),
  ...directoryNameControls,
  currentPrompt.record,
  ...currentPrompt.reentry,
  ...delegationControls,
  {
    version: "1.0.128",
    date: "2026-12-20",
    method: "captured",
    artifact: FIXTURES,
    what: "Windows x64 local marketplace: prompt-before-delegated and the paired Agent Plugins prompt-delegated fixture record one explore task. Only userPromptSubmitted carried the child and parent IDs.",
  },
  {
    version: "1.0.111",
    date: "2026-12-08",
    method: "live-probe",
    artifact: CAPTURE,
    what: "userPromptSubmitted additionalContext over the loopback model reached the model appended to the user message as a system reminder, and two hooks' contexts both arrived in order; modifiedPrompt still replaced the prompt text; the PascalCase top-level field worked. On 1.0.110 one hook's context arrived but only the last of two.",
  },
  {
    version: "1.0.123",
    date: "2026-12-08",
    method: "live-probe",
    artifact: CAPTURE,
    what: "userPromptSubmitted output as on 1.0.111: additionalContext from one or two hooks reached the model as a system reminder after the prompt, beside or without modifiedPrompt, which still applied; PascalCase hookSpecificOutput.additionalContext did not reach it.",
  },
  {
    version: "1.0.123",
    date: "2026-12-08",
    method: "captured",
    artifact: FIXTURES,
    what: "Tool sets per model id over the loopback model: GPT-5 ids get rg instead of grep and lose create/edit, and on the Responses wire a freeform apply_patch edits files. apply_patch's hook input is the bare patch string (PascalCase name Edit), rg's is grep's (PascalCase Grep), and permissionRequest reports every file write, create included, as edit with {file_path, diff}; fixtures tool-before-apply-patch, tool-before-rg and permission-request-create.",
  },
  {
    version: "1.0.123",
    date: "2026-12-08",
    method: "live-probe",
    artifact: CAPTURE,
    what: 'Hook progress lines over the loopback model, headless and in the TUI, camelCase and PascalCase, on sessionStart, preToolUse, subagentStop and agentStop: from a powershell-form entry each {"type":"progress"} line was shown (TUI timeline, -p stdout) and reached no model request or session log, and the final answer after it still applied; from an exec entry, LF or CRLF, the lines were shown nowhere, and sessionStart\'s final answer, the one that carried an observable marker (additionalContext; the others answered {}), was dropped while the same answer alone applied.',
  },
  stopNoticeWatch("1.0.123"),
  subagentStopBlock("1.0.123"),
  stopFlagProbe("1.0.128"),
  stopFlagProbe("1.0.129"),
  toolCallIdProbe(
    "1.0.123",
    "As on 1.0.106: each call's pre and post events carried that call's own id, in both formats.",
  ),
  {
    version: "1.0.123",
    date: "2026-12-09",
    method: "captured",
    artifact: FIXTURES,
    what: "tool-after-rg and tool-after-pascal-rg: postToolUse carries toolCallId and PostToolUse tool_use_id, the same id as the same session's preToolUse (tool-before-rg, tool-before-pascal-rg); the two captured permissionRequest payloads carry none (permission-request-apply-patch, permission-request-create).",
  },
  {
    version: "1.0.123",
    date: "2026-12-09",
    method: "captured",
    artifact: FIXTURES,
    what: "tool-before-watch-linux and tool-after-watch-linux, and their PascalCase pair: the harness-watch drift lane's own session in a Debian container under --network none (drift-session-probe.mjs), whose bash call's preToolUse and postToolUse carried toolCallId, and PreToolUse and PostToolUse tool_use_id, the model's call id on both. The lane's comparison drifted on the new toolCallId against the 1.0.101 bash fixtures and was clean with these beside them.",
  },
  {
    version: "1.0.123",
    date: "2026-12-08",
    method: "live-probe",
    artifact: CAPTURE,
    what: "subagentStop guard over the loopback model: a repository subagentStop hook answering decision block for its first forty calls forced forty consecutive subagent turns and was called a forty-first time, stop_hook_active true from the second call; no eight-block guard applied. A custom agent's frontmatter Stop hook did not run for that agent as a -p subagent.",
  },
  {
    version: "1.0.123",
    date: "2026-12-08",
    method: "live-probe",
    artifact: CAPTURE,
    what: "Interactive preToolUse approval over the loopback model (interactive-approval-probe.mjs --loopback): permissionDecision ask surfaced the Hook permission request dialog; Yes was recorded approved, ran the command and the agent continued; No was denied-interactively-by-user, the command did not run and the agent made one more request with the denial; Esc recorded an abort (user_initiated) and a cancelled permission, the command did not run, and no further model request followed.",
  },
  {
    version: "1.0.123",
    date: "2026-12-08",
    method: "live-probe",
    artifact: CAPTURE,
    what: 'Claude Code project hooks on Windows over the loopback model (claude-settings-probe.mjs): as on 1.0.101, shell-string entries in .claude/settings.json and settings.local.json ran, the generated command+args form did not, and exec beside command, a non-numeric timeoutSec or the generated guarded entry dropped the whole hooks field, siblings included; without the guard a PreToolUse entry failed a shell call closed ("repo settings" hook errored), with it the call ran.',
  },
  {
    version: "1.0.123",
    date: "2026-12-08",
    method: "live-probe",
    artifact: CAPTURE,
    what: "A --plugin-dir hook in the generated form (exec node, ${PLUGIN_ROOT}/runtime/<script>) on Windows: its environment carried COPILOT_PLUGIN_ROOT, PLUGIN_ROOT, CLAUDE_PLUGIN_ROOT, COPILOT_PLUGIN_DATA and CLAUDE_PLUGIN_DATA (the plugin-data directory), COPILOT_PROJECT_DIR, COPILOT_HOOK_DIR and COPILOT_HOOK_DEPTH, but no bare PLUGIN_DATA, and it ran in the plugin root. Unsandboxed it could write anywhere; with --sandbox it could write the data directory, the project and the temp directory, and got EPERM in the plugin root and outside them.",
  },
  {
    version: "1.0.123",
    date: "2026-12-08",
    method: "live-probe",
    artifact: CAPTURE,
    what: "Lifecycle and trust over the loopback model: without --trust-folder or COPILOT_ALLOW_ALL=true a --plugin-dir sessionStart hook ran and a repository one did not, trusted both ran; a TUI session closed with /exit before its first prompt fired neither sessionStart nor sessionEnd, one closed after a prompt fired both (reason user_exit); subagentStop modifiedResponse replaced the text the parent's next request carried as the task result.",
  },
  {
    version: "1.0.123",
    date: "2026-12-13",
    method: "live-probe",
    artifact: ".capture/mcp-header-auth",
    what: "The 1.0.102 remote MCP procedure on 1.0.123, with the same result: a server whose declared Authorization header a loopback peer rejected with 401 got requests for OAuth protected-resource metadata, as one declaring an x-api-key header or none did, and its tool was not offered to the model.",
  },
  // The stop probe on this profile's floor and its newest validated build, as a
  // separate local Windows user with no stored GitHub login (NO_LOGIN).
  stopPreventProbe("1.0.111", "2026-12-14"),
  stopPreventProbe("1.0.123", "2026-12-14"),
  // The newest build the adapter validates (the scheduled-playback record).
  patchRewriteProbe(
    "1.0.126",
    "modifiedArgs null was read as no rewrite: the original patch, and the original shell call, ran.",
  ),
  // The stop transcript on this profile's floor and three later builds.
  stopTranscriptProbe(
    "1.0.111",
    { read: "65 to 83", early: "59 of 59", readable: "101 to 111" },
    EMPTY_REPLY_STOPS_ONCE,
  ),
  stopTranscriptProbe(
    "1.0.123",
    { read: "66 to 95", early: "62 of 62", readable: "101 to 109" },
    EMPTY_REPLY_STOPS_TWICE,
  ),
  stopTranscriptProbe(
    "1.0.126",
    {
      read: "64 to 92",
      early: "59 of 62",
      held: "the other three, TUI stops read at 113 to 118 ms, held it",
      readable: "101 to 108",
    },
    EMPTY_REPLY_STOPS_TWICE,
  ),
  stopTranscriptProbe(
    "1.0.129",
    { read: "47 to 95", early: "70 of 70", readable: "101 to 112" },
    EMPTY_REPLY_STOPS_TWICE,
  ),
  {
    version: "1.0.129",
    date: "2026-12-18",
    method: "captured",
    artifact: FIXTURES,
    what: "turn-stop-pascal-transcript and turn-stop-subagent-transcript: stop payloads with the session event log each names, as the stop hook read it over the loopback model (stop-transcript-probe.mjs, cases pascal-preamble-tool-text and subagent), the text of Copilot's system message elided from the log. The first is a PascalCase Stop payload, its path under transcript_path and its timestamp an ISO string of the instant the stop's hook.start states in milliseconds. The second is an explore subagent's agentStop, whose transcriptPath names its parent session's file: the subagent's events there carry its agentId, and its last model step holds its reply.",
  },
  // The same probe on Linux, on the same four builds. From 1.0.123 the first
  // stop of a headless process starts its hook late there; the cause is not
  // established (.capture/copilot/README.md, "On Linux").
  stopTranscriptLinuxProbe("1.0.111", {
    read: "20 to 28",
    early: "58 of 59",
    held: "the other, read at 112 ms, held it",
    readable: "100 to 111",
  }),
  stopTranscriptLinuxProbe(
    "1.0.123",
    {
      read: "21 to 97",
      early: "58 of 62",
      held: "the other four, read at 109 to 124 ms, held it",
      readable: "101 to 110",
    },
    `${lateFirstStops("34 to 132 ms after the timestamp in 57 of 57", "5 to 7 ms")} With the model answering at once, 5 of 15 first reads, made at 102 to 149 ms, held the stop's events.`,
  ),
  stopTranscriptLinuxProbe(
    "1.0.126",
    {
      read: "20 to 92",
      early: "58 of 62",
      held: "the other four, read at 106 to 126 ms, held it",
      readable: "101 to 110",
    },
    `${lateFirstStops("35 to 109 ms after the timestamp in 57 of 57", "5 to 8 ms")} With the model answering at once, 3 of 15 first reads, made at 108 to 120 ms, held the stop's events.`,
  ),
  stopTranscriptLinuxProbe(
    "1.0.129",
    {
      read: "20 to 94",
      early: "60 of 62",
      held: "the other two, read at 109 and 112 ms, held it",
      readable: "101 to 109",
    },
    "Over every stop whose hook did not delay, with the model answering after 1.5 s or at once, the first stop of a headless process started its hook 30 ms or more after the timestamp in 22 of 57. With the model answering at once, 2 of 15 first reads, made at 111 and 122 ms, held the stop's events.",
  ),
  // And against a real model, whose reply streams, on the newest build probed:
  // on Windows, then two of the cases on Linux.
  stopTranscriptProviderProbe("1.0.129", "windows", {
    cases: FIVE_REAL_MODEL_CASES + ", three times each",
    stream: "7 to 47 s",
    read: "65 to 73",
    early: "18 of 18",
    readable: "102 to 107",
  }),
  stopTranscriptProviderProbe("1.0.129", "linux", {
    cases: "a long reply, and a preamble beside a tool call then a reply, once each",
    stream: "8 to 17 s",
    read: "24 and 25",
    early: "2 of 2",
    readable: "104",
  }),
];

/**
 * Every Copilot fact a profile may cite, legacy and current builds alike. The
 * Agent Plugin and project projections cite the whole list; each capability
 * profile cites the records from its own builds.
 */
export const copilotValidationRecords: AgentPluginProjectionProfile["source"]["validatedOn"] = [
  ...copilotLegacyValidationRecords,
  ...copilotLegacyToolCallIdValidationRecords,
  ...copilotCurrentValidationRecords,
];

const COPILOT_NOTES = [
  "https://docs.github.com/en/copilot/reference/hooks-reference (fetched 2026-10-20, again 2026-12-08)",
  "https://docs.github.com/en/copilot/concepts/agents/copilot-cli/about-cli-plugins (fetched 2026-10-20)",
];

const COPILOT_FIELDS: NonNullable<CapabilityProfile["fields"]> = {
  "session.start.how": { level: "exact" },
  "session.end.reason": { level: "exact" },
  "context.compact.before.trigger": { level: "exact" },

  "tool.before.correlation.agentId": { level: "exact" },
  "tool.before.correlation.parentAgentId": { level: "exact" },

  "tool.error.error.message": { level: "exact" },

  "agent.start.agent.id": { level: "exact" },
  "agent.start.agent.type": { level: "exact" },
  "agent.start.correlation.agentId": { level: "exact" },
  "agent.start.correlation.parentAgentId": { level: "exact" },

  "agent.stop.agent.id": { level: "exact" },
  "agent.stop.agent.type": { level: "exact" },
  "agent.stop.lastMessage": { level: "exact" },
  "agent.stop.correlation.agentId": { level: "exact" },
  "agent.stop.correlation.parentAgentId": { level: "exact" },

  "turn.stop.continuationActive": {
    level: "exact",
    rationale:
      "The root agentStop's boolean stop_hook_active. Absent on a subagent's agentStop, where the flag stayed false even on a continued response.",
    evidence: [{ scenario: "stop-prevent" }],
  },
  "turn.stop.correlation.agentId": { level: "exact" },
  "turn.stop.correlation.parentAgentId": { level: "exact" },
};

/**
 * turn.stop.lastMessage, on every build: no stop payload carries the turn's
 * text, so the shim reads it from the session event log the payload names
 * (transcript.ts, transcript-read.ts). The rationale states the reader's
 * numbers as text: harness-watch loads this module on its own, without the
 * reader beside it, so it imports none of it, and adapter.test.ts holds the
 * text to the reader's constants. The measured looks are the capture
 * README's ("The dispatcher's looks"), which is not a validation record: it
 * measures the shim's wait, not a harness fact.
 */
const STOP_LAST_MESSAGE: CapabilityEntry = {
  level: "emulated",
  rationale:
    "No stop payload carries the turn's text. The shim reads it from the session event log the payload names (transcriptPath, or transcript_path in the PascalCase format), a JSONL file whose format no document states. " +
    "Copilot writes that file about 100 ms behind the hook, on Windows and on Linux, with the loopback model and with a real model whose reply streamed: read as the hook starts, it usually ends before the turn's final message, or does not exist yet. The few first reads that already held it were made 102 ms or more after the payload's timestamp; the records give each build's counts. On Linux the hook starts sooner, so a read made at once is earlier still. " +
    "So the shim reads it again every 20 ms, and starts no wait once 1 s has passed since its first read, until it holds the hook.start event that records this very stop: hookType agentStop, its input's timestamp and sessionId the payload's, and its agent id the payload's agentId (none for the top-level agent), which tells a subagent's stop from its parent's in the one file. A hook.start whose hook has already ended, a later hook.end of the same invocation, is an earlier stop's and is not taken. Every line after that hook.start is parsed to tell, and the read is not taken either while one of them is not a whole JSON object or the file ends inside a line: a line half written may be that hook.end. Nor is it taken where the agent has gone on after that hook.start, with a user.message, an assistant.turn_start, an assistant.message or an assistant.turn_end of its own: that stop is over, though no hook.end says so. " +
    "The message is the one that hook.start links to, and nothing else in the file: its parentId names an assistant.turn_end of the same agent, and that event's parentId names an assistant.message of the same agent, whose content is the message. The two linked events must state one turnId, and from that message to the hook.start nothing newer of the agent may lie (a user.message, an assistant.turn_start, another assistant.message or assistant.turn_end): a link that leads back past one would name an earlier prompt's text, and is not followed. That is the turn's final reply after a preamble and tool calls, on a later prompt of the session, and after a blocked stop's continuation. " +
    "A subagent's agentStop yields the subagent's own reply, read from its parent session's file, where the subagent's events carry its agentId. " +
    "The field is absent where that message has no text, even when an earlier step of the turn had text; where a link is missing or leads to another kind of event or to another agent's; where the linked events do not state one turnId, or something newer of the agent lies between them and the hook.start; where the file is missing, cannot be read or is not UTF-8, or changed under the read (cut shorter, or rewritten at the same size); where it does not hold the stop in that time; where a linked event lies before the last 1 MiB of the file, the most one read takes; and where judging one read would take more than 2,048 parsed lines, which no captured read came near (three at most). " +
    "The file is read only when a turn.stop hook that applies to the target declares the field: in a plugin with no such hook the field is absent, and no stop waits for the file. The build decides it, from the hooks it compiles: its shim waits only where the build saw such a hook, and then only under the agentStop entry and for a loaded plugin that declares the field too. " +
    "The build budgets the wait: where such a hook declares the field, the agentStop entry's timeoutSec adds that 1 s to the hooks' budgets and runtime.processAllowanceMs. The 1 s bounds the waits, not the hook: a look under way when it passes is finished, and is the last if it read the file; one that found the file unchanged and read nothing is followed by one last look, which reads it. A late timer is not cut short, and a stalled filesystem call is not bounded. What Copilot does to an agentStop hook that outlives its timeoutSec is not captured. " +
    "Measured through the generated hook on a quiet host, it held the stop on its first to third look on Windows and its fourth or fifth on Linux, after at most 82 ms. " +
    "If a later build changes the log: one without that hook.start costs each stop of a declaring plugin the wait and the field; one whose links do not match is declined, the field absent; one that keeps the links and changes what they mean could go undetected. The scheduled playback asserts one ordinary final reply against the real binary in its lifecycle drive, so it would catch the first two there, and not in every case above. " +
    "Not established: macOS, the captures being on Windows and Linux; a model on GitHub's own provider, of which there is one report (five stops on 1.0.129 held the final message at an immediate read), which a real model on an OpenAI-compatible endpoint did not reproduce on that build (18 of 18 immediate reads were early); a real model on the Responses wire, in the TUI, with a subagent or after a blocked stop, and any other model or endpoint; a host under load; an interrupted turn; parallel or background subagents; a custom agent; a stop after compaction; a session longer than two prompts; and builds after 1.0.129, beyond what the scheduled playback verifies.",
};

/**
 * `fields` with turn.stop.lastMessage, citing the stop-transcript probes, on
 * Windows and then on Linux, on `builds`, the builds of the profile the fields
 * are for (ADR-0043); then the probes against a real model on that profile's
 * builds, `realModel` (record ids).
 */
function stopTranscriptFields(
  fields: NonNullable<CapabilityProfile["fields"]>,
  builds: readonly string[],
  realModel: readonly string[],
): NonNullable<CapabilityProfile["fields"]> {
  return {
    ...fields,
    "turn.stop.lastMessage": {
      ...STOP_LAST_MESSAGE,
      evidence: [
        ...builds.map((version) => ({ record: `copilot-stop-transcript-${version}` })),
        ...builds.map((version) => ({ record: `copilot-stop-transcript-linux-${version}` })),
        ...realModel.map((record) => ({ record })),
      ],
    },
  };
}

/**
 * The tool call id, from 1.0.106. Exact as correlation: the id the model gave
 * the call, the same on its preToolUse and postToolUse and each call's own.
 */
const TOOL_CALL_ID: CapabilityEntry = {
  level: "exact",
  rationale:
    "The model's own tool call id, which Copilot passes through as toolCallId (tool_use_id in the PascalCase format) on preToolUse and postToolUse: the same before and after one call, and each call's own when a turn makes two (1.0.106, 1.0.108, 1.0.110 and 1.0.123 over the loopback model; 1.0.105 sent none). It is unique only as far as the model provider makes its call ids unique. No permissionRequest observed carried one: not the captured 1.0.123 writes, nor the two (camelCase and PascalCase) a create drew on 1.0.110; the two-read probes drew none, so permission.request stays unrated.",
};

/**
 * The fields of a profile from {@link COPILOT_TOOL_CALL_ID_RANGE}, each tool
 * call id citing the two-call probes on that profile's builds (ADR-0043), and
 * any later reruns of them (`reruns`, record ids).
 */
function toolCallIdFields(
  builds: readonly string[],
  reruns: readonly string[] = [],
): NonNullable<CapabilityProfile["fields"]> {
  const entry: CapabilityEntry = {
    ...TOOL_CALL_ID,
    evidence: [
      ...builds.map((version) => ({ record: `copilot-tool-call-ids-${version}` })),
      ...reruns.map((record) => ({ record })),
    ],
  };
  return {
    ...COPILOT_FIELDS,
    "tool.before.correlation.toolCallId": entry,
    "tool.after.correlation.toolCallId": entry,
  };
}

const legacyPromptContext: CapabilityEntry = {
  level: "emulated",
  rationale:
    "additionalContext on userPromptSubmitted was dropped on 1.0.101, but modifiedPrompt reaches the model while the session timeline keeps the typed prompt (captured, though the hook reference says config-file output is dropped). The context is appended to the prompt text, so the model reads it as part of the user message rather than as separate context. A target range reaching into these builds uses this emulation, which 1.0.111 and 1.0.123 still honour.",
};

/** Each profile cites the prompt control that exercised its own context channel. */
function copilotMatrix(
  probe: ReturnType<typeof nativePromptProbe>,
  promptContext: CapabilityEntry = legacyPromptContext,
): CapabilityProfile["matrix"] {
  const reentry = probe.reentry.map(({ id }) => ({ record: id }));
  const evidence = [{ record: probe.record.id }, ...reentry];
  return {
    "session.start.observe": { level: "exact" },
    "session.start.context.add": { level: "exact" },
    "session.start.notify": {
      level: "unsupported",
      rationale: `No user-only channel a generated hook can use at session start: a sessionStart systemMessage is dropped at parse, headless and in the TUI, additionalContext reaches the model, and a type:"prompt" entry is an auto-submitted user turn the model answers. ${PROGRESS_NOTICE}`,
    },

    "session.end.observe": {
      level: "exact",
      rationale:
        "Fires as a session closes, with its reason. A TUI session closed before its first prompt fires neither sessionStart nor sessionEnd (1.0.123, as the 1.0.115 changelog says), so the two stay paired; one closed after a prompt fired both, reason user_exit.",
    },

    "context.compact.before.observe": {
      level: "exact",
      rationale:
        'Notification only: an interactive /compact still completed after preCompact returned {decision: "block"} or exited 2, and additionalContext there did not reach the model (all captured). No postCompact payload or post-compaction sessionStart fired, so context.compact.after has no channel.',
    },

    "prompt.before.observe": {
      level: "exact",
      evidence,
      rationale:
        "Fires before userPromptTransformed and the first model request. Internal task delegation also fires userPromptSubmitted with the child and parent IDs. Blocking that prompt can prevent the child request while the parent continues. In -p, even a plugin's own preventStop reason reaches its native prompt hook. No field distinguishes that instruction from a user submission.",
    },
    "prompt.before.block": {
      level: "exact",
      evidence,
      rationale:
        '{decision: "block", reason} on exit 0 prevented the receiving agent from processing the prompt and showed the reason. A delegated task can be blocked while the parent continues. In -p a guard can also block its own plugin\'s requested continuation. Exit 2 alone did not stop the turn, so the adapter never relies on it.',
    },
    "prompt.before.context.add": { ...promptContext, evidence },

    "tool.before.observe": { level: "exact" },
    "tool.before.block": { level: "exact" },
    "tool.before.requestApproval": {
      level: "exact",
      rationale:
        'permissionDecision "ask" surfaces the native "Hook permission request" dialog in an interactive session. Yes runs the call; No denies it and the agent continues with the denial; Esc cancels it and ends the turn (1.0.123, as the 1.0.115 changelog says; 1.0.101 captured Yes and No/Esc; on 1.0.106 and 1.0.110 Yes ran it and Esc denied it with the agent continuing). A headless -p session has no user and denies with "unable to ask user for confirmation".',
    },
    "tool.before.input.replace": {
      level: "exact",
      rationale:
        "Lowered to preToolUse modifiedArgs, which replaces the call's input at execution. A rewrite is sent only in the form of the input it replaces: patch text (a string) for apply_patch, whose input is the bare patch, and an object for a call whose input is an object of arguments. Observed by effect: a shell call's object rewrite ran on 1.0.101 (the effect-channel probe), and on 1.0.101, 1.0.110 and 1.0.126 a string rewrite of apply_patch applied the replacement patch and an object rewrite of a powershell call ran the replacement (surface-probe.mjs patch-rewrite). The other forms lost the rewrite there: Copilot JSON-encoded an object, array, number or boolean into the patch, which failed to parse, and failed a powershell call given an array, a number, a boolean or the bare command string, so neither the original nor the replacement ran; null was read as no rewrite on 1.0.110 and 1.0.126, so the original ran, and failed the call on 1.0.101. A string holding the arguments' JSON text ran in place of the powershell arguments, but is outside the contract: later hooks would hold a string where the call takes an object. Every rewrite outside the contract is refused at dispatch as HN401 under onHookError, before any later hook sees it: under continue the call goes on as it stands, under block it is blocked. Only powershell was driven for an object input; other tools that take an object of arguments, MCP tools included, are held to the same contract.",
    },
    "tool.before.context.add": {
      level: "exact",
      rationale:
        "additionalContext on preToolUse is consumed and reaches the model, though the hook reference does not list it; verified by an injected token the model quoted.",
    },

    "tool.after.observe": { level: "exact" },
    "tool.after.output.replace": {
      level: "exact",
      rationale:
        "Lowered to the native modifiedResult success result. The native field is text (textResultForLlm), so a non-string portable replacement is JSON-encoded.",
    },
    "tool.after.blockContinuation": {
      level: "approximate",
      rationale:
        '{decision: "block", reason} replaces the result the model sees with "Tool result blocked: <reason>" (captured); the tool already ran and the turn continues, so stopping depends on the model honouring the reason. In the captured sequential run it made no further call. An additionalContext beside the block is dropped, so context from the same dispatch is joined to the reason.',
    },
    "tool.after.context.add": { level: "exact" },

    "tool.error.observe": { level: "exact" },
    "tool.error.context.add": {
      level: "exact",
      rationale:
        "Lowered to the documented JSON additionalContext field on exit 0. A captured exit-2 form with plain stdout was dropped by 1.0.101, so the adapter never relies on it.",
    },

    "permission.request.observe": {
      level: "exact",
      rationale:
        "Fires before the permission service even in a -p session with --allow-all-tools; read and hook permission kinds short-circuit before it.",
    },
    "permission.request.block": { level: "exact" },
    // additionalContext beside behavior "allow" did not reach the model
    // (captured) -> permission.request.context.add unsupported.

    "agent.start.observe": { level: "exact" },

    "agent.stop.observe": { level: "exact" },
    "agent.stop.prevent": {
      level: "approximate",
      rationale:
        'decision "block" forces another subagent turn (verified). A session-scoped subagentStop hook blocked more than forty consecutive completions on 1.0.101 and forty in a row on 1.0.123, with stop_hook_active true from the second call: the eight-block guard the hook reference documents for a custom agent\'s own scoped Stop hooks does not bound the hook Hooknostic generates. The canonical event carries no stop_hook_active field, so a handler that always prevents can loop indefinitely.',
    },

    "turn.stop.observe": { level: "exact" },
    "turn.stop.prevent": {
      level: "approximate",
      evidence: [{ scenario: "stop-prevent" }, ...reentry],
      rationale:
        'On the top-level turn\'s agentStop, decision "block" with a reason requests another turn. In -p the reason goes through userPromptSubmitted, where even the same plugin can block it. Copilot also fires agentStop ' +
        "when a subagent finishes, with the subagent's " +
        "agentId, agentType and parentAgentId, and the decoder maps it to turn.stop with correlation.agentId and parentAgentId " +
        "set. A block there is ignored: no turn is added and the reason reaches no model request (1.0.101 and 1.0.123, Windows " +
        "and Linux, the stop-prevent playback drive). Check correlation.agentId before preventing, and use agent.stop.prevent " +
        "to keep a subagent going.",
    },
    "turn.stop.notify": {
      level: "unsupported",
      rationale: `systemMessage on agentStop, and decision "allow" with a reason, showed the user nothing. ${PROGRESS_NOTICE}`,
    },
    "agent.stop.notify": {
      level: "unsupported",
      rationale: `systemMessage on subagentStop, and decision "allow" with a reason, showed the user nothing. ${PROGRESS_NOTICE}`,
    },
  };
}

/**
 * `matrix` with `sentence` added to turn.stop.prevent's rationale: the
 * top-level guard as observed on that profile's own builds. The shared
 * rationale states none, since not every profile's evidence observed one.
 */
function withStopGuard(matrix: CapabilityProfile["matrix"], sentence: string): CapabilityProfile["matrix"] {
  const entry = matrix["turn.stop.prevent"];
  if (entry === undefined) throw new Error("copilot profile: turn.stop.prevent is not rated");
  return { ...matrix, "turn.stop.prevent": { ...entry, rationale: `${entry.rationale} ${sentence}` } };
}

/**
 * `matrix` with `evidence` cited on each of `cells` (ADR-0043): both lines
 * share copilotMatrix, and a record is cited only by the profile whose builds
 * it names.
 */
function citing(
  matrix: CapabilityProfile["matrix"],
  evidence: readonly CapabilityEvidence[],
  cells: readonly (keyof CapabilityProfile["matrix"])[],
): CapabilityProfile["matrix"] {
  const cited = { ...matrix };
  for (const cell of cells) {
    const entry = cited[cell];
    if (entry === undefined) throw new Error(`copilot profile: ${cell} is not rated, so it cannot cite evidence`);
    cited[cell] = { ...entry, evidence: [...(entry.evidence ?? []), ...evidence] };
  }
  return cited;
}

/**
 * The matrix of {@link COPILOT_LEGACY_TOOL_CALL_ID_RANGE}. Approval cites the
 * Yes and Esc runs on 1.0.106 and 1.0.110 and states that No is not
 * established there; turn.stop.prevent cites the stop probe on both builds,
 * and states the guard count it verified there.
 */
function legacyToolCallIdMatrix(): CapabilityProfile["matrix"] {
  const cited = citing(
    citing(
      citing(
        copilotMatrix(legacyWithIdsPrompt),
        [
          { record: "copilot-interactive-approval-1.0.106" },
          { record: "copilot-interactive-approval-1.0.110" },
          { record: "copilot-interactive-approval-clean-1.0.106" },
          { record: "copilot-interactive-approval-clean-1.0.110" },
        ],
        ["tool.before.requestApproval"],
      ),
      [{ record: "copilot-stop-prevent-1.0.106" }, { record: "copilot-stop-prevent-1.0.110" }],
      ["turn.stop.prevent"],
    ),
    [{ record: "copilot-patch-rewrite-1.0.110" }],
    ["tool.before.input.replace"],
  );
  const matrix = withStopGuard(
    cited,
    "On 1.0.106 and 1.0.110 a run of top-level blocks drew nine blocks and eight continuations, then the turn ended, with stop_hook_active on every call after the first (stop-prevent-probe.mjs).",
  );
  const approval = matrix["tool.before.requestApproval"]!;
  return {
    ...matrix,
    "tool.before.requestApproval": {
      ...approval,
      rationale: `${approval.rationale} No is not established on 1.0.106 or 1.0.110: Enter on No left the dialog unchanged on both builds.`,
    },
  };
}

/**
 * The matrix of {@link COPILOT_RANGE}: native prompt context, and
 * turn.stop.prevent citing the stop probe on the range's floor and its newest
 * validated build, with the guard count it verified there.
 */
function currentMatrix(): CapabilityProfile["matrix"] {
  const matrix = withStopGuard(
    citing(
      citing(
        copilotMatrix(currentPrompt, {
          level: "exact",
          rationale:
            "Lowered to userPromptSubmitted additionalContext, which reaches the model appended to the user message as a system reminder after the prompt, every hook's in order (captured on 1.0.111 and 1.0.123; 1.0.110 delivered only the last of two hooks' contexts). The PascalCase hookSpecificOutput.additionalContext does not reach it; the adapter emits the top-level field.",
        }),
        [{ record: "copilot-stop-prevent-1.0.111" }, { record: "copilot-stop-prevent-1.0.123" }],
        ["turn.stop.prevent"],
      ),
      [{ record: "copilot-patch-rewrite-1.0.126" }],
      ["tool.before.input.replace"],
    ),
    "On 1.0.111 and 1.0.123 a run of top-level blocks drew nine blocks and eight continuations, then the turn ended, with stop_hook_active on every call after the first (stop-prevent-probe.mjs).",
  );
  const prompt = matrix["prompt.before.observe"]!;
  prompt.rationale += ` On ${siblingStopControls.map((record) => record.version).join(" and ")} in -p, the guard can also block another plugin's Agent Plugins Stop reason.`;
  return citing(
    matrix,
    [...siblingStopControls, ...delegationControls].map(({ id }) => ({ record: id })),
    ["prompt.before.observe", "prompt.before.block", "prompt.before.context.add"],
  );
}

/**
 * GitHub Copilot CLI capability data.
 *
 * The hook surface is the documented camelCase format, with the VS Code
 * compatible payload shape decoded as well. Non-exact levels carry a
 * rationale; captured effect evidence lives in .capture/copilot/README.md.
 * The line splits at 1.0.111, the build captured delivering
 * userPromptSubmitted additionalContext beside other hooks'. A target range
 * spanning both resolves to the legacy (emulated) prompt context, and the
 * generated shim lowers to match. The legacy builds split again at 1.0.106,
 * the first whose tool events carry the model's tool call id: a range reaching
 * back before it resolves the field absent. There the decoder (in the shim, or
 * runtime.decode given that target range) does not set it, and `hooknostic
 * dispatch` refuses it in a portable event. The scheduled-playback record rolls on the
 * current profile, which holds the builds harness-watch verifies.
 */
export const copilotCapabilityProfiles: CapabilityProfile[] = [
  {
    range: COPILOT_NO_TOOL_CALL_ID_RANGE,
    source: {
      date: "2026-10-20",
      validatedOn: copilotLegacyValidationRecords,
      notes: COPILOT_NOTES,
    },
    fields: stopTranscriptFields(
      { ...COPILOT_FIELDS, ...legacyPrompt.fields },
      ["1.0.101", "1.0.105"],
      ["copilot-stop-transcript-provider-1.0.101"],
    ),
    matrix: withStopGuard(
      citing(
        citing(
          citing(
            copilotMatrix(legacyPrompt),
            [{ record: "copilot-interactive-approval-1.0.101" }],
            ["tool.before.requestApproval"],
          ),
          [{ record: "copilot-effect-channels-1.0.101" }],
          ["turn.stop.prevent"],
        ),
        [{ record: "copilot-effect-channels-1.0.101" }, { record: "copilot-patch-rewrite-1.0.101" }],
        ["tool.before.input.replace"],
      ),
      "On 1.0.101 the harness stopped after eight consecutive blocks and set stop_hook_active (the effect-channel probe).",
    ),
  },
  {
    range: COPILOT_LEGACY_TOOL_CALL_ID_RANGE,
    source: {
      date: "2026-12-09",
      validatedOn: copilotLegacyToolCallIdValidationRecords,
      notes: COPILOT_NOTES,
    },
    fields: stopTranscriptFields(
      {
        ...toolCallIdFields(["1.0.106", "1.0.108", "1.0.110"], ["copilot-tool-call-ids-clean-1.0.108"]),
        ...legacyWithIdsPrompt.fields,
      },
      ["1.0.106", "1.0.110"],
      ["copilot-stop-transcript-provider-1.0.110"],
    ),
    matrix: legacyToolCallIdMatrix(),
  },
  {
    range: COPILOT_RANGE,
    source: {
      date: "2026-12-08",
      validatedOn: [
        ...copilotCurrentValidationRecords,
        // scheduled-playback: at most one rolling live-probe record, rewritten
        // in place by scripts/record-playback-validation.mjs (harness-watch
        // workflow). Git history is the audit trail; see ADR-0009 and
        // .capture/harness-playback/README.md. Keep field order stable.
        // scheduled-playback:begin
        {
          version: "1.0.126",
          date: "2026-12-14",
          method: "live-probe",
          artifact: ".capture/harness-playback",
          what: "scheduled model-free playback vs a newer build: artifact discovery, rewrite/block markers, and lifecycle events verified",
        },
        // scheduled-playback:end
      ],
      notes: COPILOT_NOTES,
    },
    fields: stopTranscriptFields(
      { ...toolCallIdFields(["1.0.123"]), ...currentPrompt.fields },
      ["1.0.111", "1.0.123", "1.0.126", "1.0.129"],
      ["copilot-stop-transcript-provider-1.0.129", "copilot-stop-transcript-provider-linux-1.0.129"],
    ),
    matrix: currentMatrix(),
  },
];
