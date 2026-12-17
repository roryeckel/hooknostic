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
  toolCallIdProbe(
    "1.0.105",
    "No preToolUse or postToolUse payload carried a tool call id, in either format, as on 1.0.101; the next build, 1.0.106, does.",
  ),
  patchRewriteProbe(
    "1.0.101",
    "modifiedArgs null failed the call too, for the patch and the shell call alike. 1.0.101 is the adapter's floor, and it already advertised apply_patch.",
  ),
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
];

/** Records from the builds of {@link COPILOT_RANGE}; the newer profile cites them. */
const copilotCurrentValidationRecords: AgentPluginProjectionProfile["source"]["validatedOn"] = [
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

const COPILOT_FIELDS: CapabilityProfile["fields"] = {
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

  "turn.stop.correlation.agentId": { level: "exact" },
  "turn.stop.correlation.parentAgentId": { level: "exact" },
};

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

/**
 * The capability matrix both profiles rate. Only prompt.before.context.add
 * differs between the version lines, so it is the one parameter.
 */
function copilotMatrix(promptContext: CapabilityEntry): CapabilityProfile["matrix"] {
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
      rationale: "Fires once per submitted prompt, before userPromptTransformed and the first model request.",
    },
    "prompt.before.block": {
      level: "exact",
      rationale:
        '{decision: "block", reason} on exit 0 kept the prompt from the model: no user message or model turn followed, and the reason was shown. Exit 2 alone did not stop the turn, so the adapter never relies on it.',
    },
    "prompt.before.context.add": promptContext,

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
      rationale:
        'On the top-level turn\'s agentStop, decision "block" with a reason forces another turn. Copilot also fires agentStop ' +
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
        copilotMatrix({
          level: "emulated",
          rationale:
            "additionalContext on userPromptSubmitted was dropped on 1.0.101, but modifiedPrompt reaches the model while the session timeline keeps the typed prompt (captured, though the hook reference says config-file output is dropped). The context is appended to the prompt text, so the model reads it as part of the user message rather than as separate context. A target range reaching into these builds uses this emulation, which 1.0.111 and 1.0.123 still honour.",
        }),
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
  return withStopGuard(
    citing(
      citing(
        copilotMatrix({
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
    fields: COPILOT_FIELDS,
    matrix: withStopGuard(
      citing(
        citing(
          citing(
            copilotMatrix({
              level: "emulated",
              rationale:
                "additionalContext on userPromptSubmitted was dropped on 1.0.101, but modifiedPrompt reaches the model while the session timeline keeps the typed prompt (captured, though the hook reference says config-file output is dropped). The context is appended to the prompt text, so the model reads it as part of the user message rather than as separate context. A target range reaching into these builds uses this emulation, which 1.0.111 and 1.0.123 still honour.",
            }),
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
    fields: toolCallIdFields(["1.0.106", "1.0.108", "1.0.110"], ["copilot-tool-call-ids-clean-1.0.108"]),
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
    fields: toolCallIdFields(["1.0.123"]),
    matrix: currentMatrix(),
  },
];
