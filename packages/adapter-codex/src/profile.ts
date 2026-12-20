// Types only from the workspace: scripts/record-playback-validation.mjs loads
// this module from a checkout where only @hooknostic/agent-plugin is built, so
// it must not load another workspace package at run time. semver is a plain
// dependency, the parser core's rangeCoversVersion uses.
import semver from "semver";

import type { CapabilityEvidence, CapabilityProfile, ValidationRecord } from "@hooknostic/core";
import type { HookEventName } from "@hooknostic/sdk";

/**
 * Whether `version` satisfies `range`, prereleases included: core's
 * rangeCoversVersion, without loading core.
 */
export function coversVersion(range: string, version: string): boolean {
  return semver.satisfies(version, range, { includePrerelease: true });
}

/** Whether a record is the scheduled-playback region's rolling record (ADR-0009): it has no id. */
function isRollingRecord(record: ValidationRecord): boolean {
  return record.artifact === ".capture/harness-playback" && record.id === undefined;
}

/**
 * The profiles with the rolling playback record moved to the profile whose
 * range covers the build it records. Its marker region sits in one profile's
 * records, where scripts/record-playback-validation.mjs rewrites it in place,
 * but a watch may record any build of any profile: 0.175.0 has a profile of
 * its own, and `inspect` for that range must show the record. A record no
 * range covers stays where it is (the recorder refuses one).
 */
export function placeRollingRecord(profiles: readonly CapabilityProfile[]): CapabilityProfile[] {
  // Each rolling record's home: the first profile covering its build, else the one holding it.
  const home = new Map<ValidationRecord, CapabilityProfile>();
  for (const holder of profiles) {
    for (const record of holder.source.validatedOn.filter(isRollingRecord)) {
      home.set(record, profiles.find((candidate) => coversVersion(candidate.range, record.version)) ?? holder);
    }
  }
  return profiles.map((profile) => {
    const own = profile.source.validatedOn.filter((record) => !isRollingRecord(record) || home.get(record) === profile);
    const adopted = [...home]
      .filter(([record, target]) => target === profile && !profile.source.validatedOn.includes(record))
      .map(([record]) => record);
    return own.length === profile.source.validatedOn.length && adopted.length === 0
      ? profile
      : { ...profile, source: { ...profile.source, validatedOn: [...own, ...adopted] } };
  });
}

/**
 * The builds whose PreModelRequest runs before the sampling and
 * auto-compaction requests observed (a memory-consolidation agent's requests
 * run no project or plugin hooks): 0.171.0 is the first (0.170.0 sent that
 * request with no hook around it; .capture/codex-model-request). The earlier
 * builds with the event (0.164.0 to 0.170.x) stay in the legacy profile, where
 * model.request.before is absent.
 */
export const CODEX_MODEL_REQUEST_RANGE = ">=0.171 <1";
/** Every build before {@link CODEX_MODEL_REQUEST_RANGE} that the adapter covers. */
export const CODEX_LEGACY_RANGE = ">=0.140 <0.171";
/**
 * The builds whose tool events carry `tool.cwd` (ADR-0045): 0.175.0, and each
 * later build that qualified under the standing rule of ADR-0045's 2026-12-14
 * amendment (a full route re-read at its release tag, and a loopback capture
 * matching 0.175.0's): 0.177.4. `tool_target_is_remote` marks a remote call,
 * and the owner's exception to ADR-0043 lets each build's source read of that
 * marker stand. One singleton per qualifying build, never an interval: a build
 * between two of them (0.176.x, 0.177.0 to 0.177.3) was not checked, and the
 * rule rates nothing by interpolation. Each singleton is written as two
 * bounds, which meet its neighbours' (how the repository's range tooling
 * rejoins split profiles), and which no prerelease satisfies: a target that
 * names one, such as 0.175.1-beta.1, is resolved with prereleases included,
 * and an upper bound of 0.175.1 would admit it.
 */
export const CODEX_TOOL_CWD_RANGE = ">=0.175.0 <=0.175.0 || >=0.177.4 <=0.177.4";
/**
 * The builds of {@link CODEX_MODEL_REQUEST_RANGE} other than
 * {@link CODEX_TOOL_CWD_RANGE}: the gaps on either side of each of its builds.
 */
export const CODEX_MODEL_REQUEST_NO_TOOL_CWD_RANGE = ">=0.171 <0.175.0 || >0.175.0 <0.177.4 || >0.177.4 <1";

/**
 * Shared by every context cell. Source-read, not live-probed: the spill is in
 * codex-rs hooks/src/output_spill.rs at every tag from 0.148.0 to 0.174.0.
 */
const CONTEXT_SPILL =
  "Context longer than about 2,500 tokens by Codex's own estimate (bytes / 4, so about 10,000 bytes) does not reach the model " +
  "whole: Codex writes it to a file under the OS temp directory (hook_outputs/<thread id>/) and sends a head-and-tail preview " +
  "ending with that file's path. A hook's additionalContextLimit moves the threshold; Hooknostic does not emit one, and its " +
  "default contextCharLimit (16,000 characters) is above it. Read from upstream source (codex-rs output_spill.rs, 0.148.0 " +
  "through 0.174.0), not observed here.";

/**
 * PreCompact `continue: false`, observed by effect on every build probed (the
 * reference build included).
 */
const COMPACT_BEFORE_BLOCK: NonNullable<CapabilityProfile["matrix"]["context.compact.before.block"]> = {
  level: "approximate",
  rationale:
    "PreCompact {continue: false} skips the compaction -- the compaction request is never sent and PostCompact never runs -- but it also interrupts the turn: no further model request, no Stop, and codex exec exits 1. Observed on auto-compaction over the loopback model on 0.148.0, 0.164.0, 0.165.0, 0.170.0, 0.171.0 and 0.175.0 (.capture/codex-model-request); a manual /compact was not driven.",
};

/**
 * The `tool.cwd` rating on {@link CODEX_TOOL_CWD_RANGE} (ADR-0045). The local
 * value is captured; that an unmarked Bash event is local is source-read, by
 * the exception to ADR-0043 the owner approved for 0.175.0 and extended, by
 * the 2026-12-14 standing rule, to each build that qualifies under it.
 */
const TOOL_CWD =
  "On 0.175.0 and 0.177.4 only. Set from stdin's cwd on Bash (exec_command) PreToolUse and PostToolUse, unless the payload " +
  "carries tool_target_is_remote: true or review_only: true; and on an intercepted apply_patch's PreToolUse and PostToolUse " +
  "only when the payload carries both parent_tool_use_id and tool_target_is_remote: false, and not review_only: true. Absent " +
  "on every other tool (a direct apply_patch and MCP calls among them, whose cwd is the hook host's directory), on " +
  "PermissionRequest (approvals carry no locality marker), and after any input rewrite (no rewritten call is captured). The " +
  "local value is captured on each rated build, with the call's marker landing in it each time: the call's workdir, the " +
  "environment's directory for a call without a workdir, and the workdir on a background command's PostToolUse through " +
  "write_stdin (on 0.175.0 also an empty workdir; .capture/codex-tool-cwd, observations.json and its README's 2026-12-10 " +
  "and 2026-12-14 sections). An intercepted patch's relative paths landed under it. That an unmarked Bash event is local is " +
  "SOURCE-READ at rust-v0.175.0 and rust-v0.177.4, not captured or live-probed: every route that fires these events " +
  "resolves one environment first, and a call whose target resolves to a remote one carries tool_target_is_remote: true. " +
  "No remote executor was driven. ADR-0045 accepts that as a named exception to ADR-0043, for each build that qualifies " +
  "under its 2026-12-14 standing rule (a full route re-read at the build's tag and a matching loopback capture); builds " +
  "between qualifying ones, such as 0.176.x, are not rated. ASSUMES no codex app-server client registers a dynamic tool " +
  "whose flattened name is Bash (a namespace and name such as Ba + sh join to it): such a tool fires the same unmarked " +
  "Bash events with the hook host's directory, so tool.cwd would name that directory, and nothing in the event shows it. " +
  "codex exec, the CLI and the TUI register none (ADR-0045, 2026-12-15 amendment).";

/** The upstream read behind {@link TOOL_CWD}'s remote marker, as a note: there is no ValidationMethod for source. */
const TOOL_CWD_SOURCE_READ =
  "codex-rs core/src/hook_runtime.rs (tool_target_is_remote), tools/registry.rs, tools/router.rs, tools/parallel.rs, " +
  "tools/code_mode/mod.rs, guardian/recorded_tool_call.rs, tools/context.rs and tools/handlers/mod.rs at rust-v0.175.0 " +
  "(source-read 2026-12-09, ADR-0045): every route that fires a Bash PreToolUse or PostToolUse resolves one environment " +
  "first, and a call whose target resolves to a remote one carries tool_target_is_remote: true; not captured or live-probed";

/**
 * The full route re-read that qualified 0.177.4 under ADR-0045's standing
 * rule and its 2026-12-15 assumption, as a note: there is no ValidationMethod
 * for source.
 */
const TOOL_CWD_SOURCE_READ_0177 =
  "Full route re-read at rust-v0.177.4 (source-read 2026-12-14, ADR-0045 2026-12-14 amendment, routes R1 to R8; " +
  ".capture/codex-tool-cwd README, 2026-12-14 re-read sections): the same callers of run_pre_tool_use_hooks and " +
  "run_post_tool_use_hooks, each route resolving one environment before its hook, tool_target_is_remote and the dropping of " +
  "a remote call's directory unchanged, and cwd set per route as on 0.175.0. A dynamic tool a client registers under the " +
  "flattened name Bash also fires unmarked Bash events with the hook host's directory, as at rust-v0.175.0; it stays " +
  "outside the qualifying routes under the assumption the owner accepted (ADR-0045, 2026-12-15 amendment); not captured or " +
  "live-probed";

const CODEX_NOTES: string[] = [
  "https://learn.chatgpt.com/docs/hooks (fetched 2026-08-20)",
  // Source-read 2026-12-08; there is no ValidationMethod for source, so
  // these stay notes rather than validatedOn records.
  "openai/codex#64000 (rust-v0.174.0, not in 0.173.0): SessionEnd skipped for a child thread that inherits the root session id",
  "openai/codex#54619 (rust-v0.164.0, not in 0.163.0): plugin hook approval bound to plugin contents (trusted_content_hash)",
  "codex-rs hooks/src/output_spill.rs (rust-v0.148.0 through rust-v0.174.0): additionalContext over ~2,500 tokens spilled to a temp file",
  "openai/codex#40511 (rust-v0.150.0, not in 0.149.0): a vendor-only Interrupt hook event for interrupted turns, not generated or decoded here",
];

const TOOL_CALL_ID = {
  level: "exact",
  rationale:
    "The native tool_use_id, not a session-unique key. On 0.179.0 and 0.180.0-alpha.8 a parent and child that " +
    "returned the same call id both kept it, as did separate calls across resume (.capture/agent-plugins-boundaries).",
} as const;

// The decoder already copies agent_id when present. Each profile cites its
// own delegated calls; no inference from a parent call id or a tool name.
function childTools(...versions: string[]) {
  const records = versions.map((version) => ({
    id: `codex-child-tools-${version}`,
    version,
    date: "2026-12-19",
    method: "live-probe" as const,
    artifact: ".capture/agent-plugins-boundaries",
    what: "Linux x64, exec with project hooks: the child's Bash PreToolUse and PostToolUse carried the agent_id from SubagentStart and SubagentStop. The parent's spawn and wait calls carried none. Both agents shared the session_id.",
  }));
  const agentId = {
    level: "exact" as const,
    rationale: "Native agent_id on the delegated call. Absent on the root agent's calls.",
    evidence: records.map(({ id }) => ({ record: id })),
  };
  return {
    records,
    fields: { "tool.before.correlation.agentId": agentId, "tool.after.correlation.agentId": agentId },
  };
}

const legacyChildTools = childTools("0.148.0");
const laterChildTools = childTools("0.179.0", "0.180.0-alpha.8");
const toolCwdChildTools = childTools("0.175.0", "0.177.4");

function stopFlagProbe(version: string) {
  return {
    version,
    date: "2026-12-20",
    method: "live-probe" as const,
    artifact: "packages/cli/test/harness-playback.test.ts",
    what: "Offline Linux x64, exec, stop-prevent: only the third model request carried the hook's reason. Stop reported stop_hook_active false then true, decoded as continuationActive.",
  };
}

// A separate project control for the two pinned builds, independent of
// which builds the reference and scheduled lanes happen to exercise.
const projectStopControls = ["0.175.0", "0.177.4"].map((version) => ({
  id: `codex-project-stop-${version}`,
  version,
  date: "2026-12-20",
  method: "live-probe" as const,
  artifact: ".capture/agent-plugins-boundaries",
  what: "Offline Linux x64, exec, --sessions stop-flag: a native project Stop block added one request over the abstaining control. Only the extra request carried the reason token. The two Stop inputs carried stop_hook_active false then true.",
}));
const projectStopEvidence = projectStopControls.map(({ id }) => ({ record: id }));

// Cite the retained Stop input in each profile. The stop-prevent drive
// checks both values, including the response that follows the block.
function continuationFlag(
  record: string,
  controls: readonly CapabilityEvidence[] = [{ scenario: "stop-prevent" }],
): CapabilityProfile["fields"] {
  return {
    "turn.stop.continuationActive": {
      level: "exact",
      rationale: "Native Stop's boolean stop_hook_active, including continuations requested by other hooks.",
      evidence: [{ record }, ...controls],
    },
  };
}

// Optional event fields (ADR-0027): exactly what the fixtures in
// fixtures/codex/0.148 carry, captured or schema-derived as its README
// records per fixture. turn_id is absent from SessionStart and SessionEnd,
// and the PermissionRequest payload (captured since 2026-12-08) has no
// tool_use_id.
const CODEX_FIELDS: CapabilityProfile["fields"] = {
  "session.start.how": { level: "exact" },
  "session.end.reason": { level: "exact" },
  "prompt.before.correlation.turnId": { level: "exact" },
  "tool.before.correlation.turnId": { level: "exact" },
  "tool.before.correlation.toolCallId": TOOL_CALL_ID,
  "tool.after.correlation.turnId": { level: "exact" },
  "tool.after.correlation.toolCallId": TOOL_CALL_ID,
  "permission.request.correlation.turnId": { level: "exact" },
  "context.compact.before.trigger": { level: "exact" },
  "context.compact.before.correlation.turnId": { level: "exact" },
  "context.compact.after.correlation.turnId": { level: "exact" },
  "agent.start.agent.id": { level: "exact" },
  "agent.start.agent.type": { level: "exact" },
  "agent.start.correlation.turnId": { level: "exact" },
  "agent.start.correlation.agentId": { level: "exact" },
  "agent.stop.agent.id": { level: "exact" },
  "agent.stop.agent.type": { level: "exact" },
  "agent.stop.lastMessage": { level: "exact" },
  "agent.stop.correlation.turnId": { level: "exact" },
  "agent.stop.correlation.agentId": { level: "exact" },
  "turn.stop.lastMessage": { level: "exact" },
  "turn.stop.correlation.turnId": { level: "exact" },
};

const CODEX_MATRIX: CapabilityProfile["matrix"] = {
  "session.start.observe": { level: "exact" },
  "session.start.context.add": { level: "exact", rationale: CONTEXT_SPILL },
  "session.start.notify": {
    level: "approximate",
    rationale:
      "systemMessage on SessionStart renders in the interactive TUI for every source and reached no model request, but codex exec, plain or --json, shows it nowhere. The TUI dispatches SessionStart with the first submitted prompt, so the notice appears then, not when the session opens (.capture/codex-session-start).",
  },

  "session.end.observe": {
    level: "exact",
    rationale:
      "Before 0.174.0 a hosted child thread that inherits the root's session id without a subagent session source could " +
      "fire SessionEnd when it shut down, while the root session was still running; 0.174.0 skips SessionEnd for any thread " +
      "whose id differs from the session id (upstream openai/codex#64000). Read from the upstream change, not reproduced here.",
  },

  "prompt.before.observe": { level: "exact" },
  "prompt.before.block": { level: "exact" },
  "prompt.before.context.add": { level: "exact", rationale: CONTEXT_SPILL },

  // model.request.before is absent here: before 0.164.0 Codex has no hook at
  // the model request, and 0.164.0 to 0.170.x run PreModelRequest around
  // sampling requests but not the compaction request. The profile for
  // CODEX_MODEL_REQUEST_RANGE rates it. Capability analysis rejects a hook on
  // it first (HN202) for a target reaching back before that range.

  "tool.before.observe": {
    level: "exact",
    rationale:
      "tool-path coverage, not a security boundary: hosted tools (e.g. web_search) bypass hooks and write_stdin does not re-trigger PreToolUse. " +
      "Under Code Mode (tool_mode code_mode_only, which the gpt-5.6 catalog models carry) the model's exec script never reaches a hook; " +
      "each tool call the script makes does, one by one (observed on 0.156.1, .capture/codex-code-mode). An apply_patch heredoc run " +
      "through the shell, which Codex intercepts and applies itself, reached PreToolUse only as that shell call on 0.174.0, and " +
      "also as apply_patch on 0.175.0 (.capture/codex-tool-cwd).",
  },
  "tool.before.block": {
    level: "exact",
    rationale:
      "Code Mode does not route around it: a nested tools.exec_command reaches PreToolUse as Bash/{command}, is selected by the " +
      "generated shell matcher, and a deny stops it (payload captured, dispatch and deny verified live on 0.156.1, " +
      ".capture/codex-code-mode). The exec " +
      "script has no filesystem, process, or network API of its own (codex-rs source), so its side effects all pass through such calls.",
  },
  // The wire schema lists "ask", but the output parser rejects it
  // (upstream unsupported_permission_decision_fails_open). apply.ts keeps
  // the encoding as defensive wire, as with updatedMCPToolOutput; the
  // tool-before-approval playback drive is the inverted watch.
  "tool.before.requestApproval": {
    level: "unsupported",
    rationale:
      'the hook engine rejects permissionDecision "ask": the hook run is marked failed ("PreToolUse hook returned ' +
      'unsupported permissionDecision:ask"), no approval prompt appears, and the tool call runs as if the hook had ' +
      "not answered. Observed by effect on 0.148.0, 0.174.0 and 0.175.0, in codex exec and the interactive TUI " +
      "(.capture/codex-hook-ask), and pinned by upstream codex-rs unsupported_permission_decision_fails_open. Use " +
      "block where a call must not run unreviewed.",
  },
  "tool.before.input.replace": {
    level: "exact",
    rationale:
      'vendor protocol requires permissionDecision "allow" alongside updatedInput, so a rewrite also resolves the permission decision. ' +
      "In two native marketplace plugins on 0.179.0 and 0.180.0-alpha.8, both pre hooks saw the original command. " +
      "Only the post hooks saw the rewrite (.capture/agent-plugins-boundaries).",
  },
  "tool.before.context.add": { level: "exact", rationale: CONTEXT_SPILL },

  "tool.after.observe": {
    level: "exact",
    rationale:
      "An apply_patch heredoc run through the shell, which Codex intercepts and applies itself, dispatched no PostToolUse on " +
      "0.174.0; 0.175.0 dispatches it as apply_patch, not as the shell call (.capture/codex-tool-cwd). " +
      "On 0.179.0 and 0.180.0-alpha.8, a nonzero shell exit reached PostToolUse but a missing image returned " +
      "an error to the model without PostToolUse (.capture/agent-plugins-boundaries).",
  },
  // The output parser strictly rejects updatedMCPToolOutput from a
  // PostToolUse hook (fails open, run status Failed; captured live on
  // 0.151.0 and pinned by upstream's own
  // unsupported_updated_mcp_tool_output_fails_open test). The
  // updatedMCPToolOutput encoding stays in apply.ts as defensive wire
  // correctness, but no hook can deliver an output replacement here.
  // The output parser strictly rejects updatedMCPToolOutput from a
  // PostToolUse hook (fails open, run status Failed; captured live on
  // 0.151.0 and pinned by upstream's own
  // unsupported_updated_mcp_tool_output_fails_open test). The
  // updatedMCPToolOutput encoding stays in apply.ts as defensive wire
  // correctness, but no hook can deliver an output replacement here; the
  // mcp-stdio playback drive is the inverted watch. The MCP connector
  // path (not hooks) is the only output-replacement surface upstream.
  "tool.after.output.replace": {
    level: "unsupported",
    rationale:
      "the hook engine strictly rejects updatedMCPToolOutput from a PostToolUse hook " +
      '(fails open: run logs "PostToolUse hook returned unsupported updatedMCPToolOutput", ' +
      "status Failed; captured live on 0.151.0, .capture/codex-tools, and pinned by upstream " +
      "codex-rs unsupported_updated_mcp_tool_output_fails_open). Only additionalContext is " +
      "honoured on this event; the MCP connector path is the only output-replacement surface.",
  },
  "tool.after.blockContinuation": { level: "exact" },
  "tool.after.context.add": { level: "exact", rationale: CONTEXT_SPILL },

  // No PostToolUseFailure equivalent in 0.148.0 → tool.error unsupported.

  "permission.request.observe": { level: "exact" },
  "permission.request.block": {
    level: "exact",
    rationale: 'hookSpecificOutput.decision.behavior "deny" with message.',
  },
  // PermissionRequest output wire has no additionalContext channel.

  "context.compact.before.observe": { level: "exact" },
  // The pre-compact output wire has no decision field; `continue: false`
  // skips the compaction and interrupts the turn with it. This used to read
  // "halts the turn rather than the compaction", which the probe disproved
  // on 0.148.0 itself.
  "context.compact.before.block": COMPACT_BEFORE_BLOCK,

  "context.compact.after.observe": { level: "exact" },

  "agent.start.observe": { level: "exact" },

  "agent.stop.observe": { level: "exact" },
  "agent.stop.prevent": { level: "exact" },

  "turn.stop.observe": { level: "exact" },
  "turn.stop.prevent": { level: "exact", evidence: [{ scenario: "stop-prevent" }] },

  // The legacy profile's evidence, from 0.148.0; the model-request profile
  // restates both cells from 0.171.0 and 0.175.0.
  "turn.stop.notify": {
    level: "approximate",
    rationale:
      "A Stop systemMessage renders in the interactive TUI under the turn's reply ('• Stop (completed) says: <message>') and " +
      "reaches no model request, the next turn's included, but codex exec, plain or --json, shows it nowhere (0.148.0, " +
      ".capture/codex-stop-notice). 0.148.0 is the one build of this range probed; 0.171.0 renders it too, and the builds " +
      "between were not driven.",
  },
  // Stated explicitly rather than left absent. Absent would resolve to the
  // same level, but `hooknostic inspect` can only print a rationale that
  // belongs to an entry -- and "we checked, and it does not work" is worth
  // more to a user than silence.
  "agent.stop.notify": {
    level: "unsupported",
    rationale:
      "A SubagentStop systemMessage rendered in neither the interactive TUI nor codex exec on 0.148.0, though the hook ran and " +
      "a Stop systemMessage rendered in the same TUI session (.capture/codex-stop-notice).",
  },
};

/**
 * `model.id` ratings (ADR-0049) for one profile: stdin's top-level `model`,
 * from the hook named for each event, citing the record of that profile's
 * retained payloads. Codex states no provider, so `model.provider` is never
 * rated. An event left out has no retained in-range payload with the value.
 */
function codexModelFields(
  sources: Partial<Record<HookEventName, string>>,
  records: readonly string[],
  retained: string,
  range?: string,
): CapabilityProfile["fields"] {
  return Object.fromEntries(
    Object.entries(sources).map(([event, source]) => [
      `${event}.model.id`,
      {
        level: "exact" as const,
        rationale:
          `Stdin's top-level model on ${source}, copied verbatim: the model name Codex reports (the configured one in every ` +
          `capture; whether an alias is resolved is not established). Codex states no provider. Retained on ${retained}. ` +
          "It is set only on the events and builds rated here; elsewhere, including SessionEnd, it stays absent (ADR-0049).",
        evidence: records.map((record) => ({ record })),
        sources: [source],
        ...(range === undefined ? {} : { range }),
      },
    ]),
  );
}

/**
 * 0.175.0 within {@link CODEX_TOOL_CWD_RANGE}: the build whose session, prompt,
 * stop and model-request payloads were retained (ADR-0049's 0.175.0 row). Model
 * eligibility is the ADR's own table, independent of which builds share the
 * tool.cwd profile.
 */
export const CODEX_MODEL_0175_RANGE = ">=0.175.0 <=0.175.0";

/** {@link CODEX_LEGACY_RANGE}: retained 0.148.0 payloads (ADR-0049, decision 6). */
const CODEX_LEGACY_MODEL = codexModelFields(
  {
    "session.start": "SessionStart",
    "prompt.before": "UserPromptSubmit",
    "tool.before": "PreToolUse",
    "tool.after": "PostToolUse",
    "permission.request": "PermissionRequest",
    "context.compact.before": "PreCompact",
    "context.compact.after": "PostCompact",
    "turn.stop": "Stop",
  },
  ["codex-model-0.148.0"],
  "0.148.0 (fixtures/codex/0.148/model-0.148)",
);

/**
 * {@link CODEX_MODEL_REQUEST_NO_TOOL_CWD_RANGE}: retained 0.174.0 payloads. Its
 * session, prompt, stop and model-request events carry the key on 0.174.0 by
 * key lists only, which back no rating.
 */
const CODEX_LATER_MODEL = codexModelFields(
  { "tool.before": "PreToolUse", "tool.after": "PostToolUse", "permission.request": "PermissionRequest" },
  ["codex-model-0.174.0"],
  "0.174.0 (fixtures/codex/0.148/model-0.174)",
);

/**
 * {@link CODEX_TOOL_CWD_RANGE} (0.175.0 and 0.177.4), rated by ADR-0049's table
 * build by build, not by the tool.cwd union:
 *
 * - tool events on both builds: both rows rate them, and both builds' payloads
 *   were retained;
 * - session, prompt, stop and model-request on 0.175.0 only, whose payloads were
 *   retained; 0.177.4 retained none;
 * - permission.request on neither. 0.175.0 sent the key, but no payload was
 *   retained. 0.177.4 falls under the "from 0.171 except 0.175.0" row, but
 *   decision 6 needs a value retained inside the rated range, and no 0.177.4
 *   PermissionRequest was retained (ADR-0049, 2026-12-15 amendment). One that
 *   carries model would qualify it.
 */
const CODEX_TOOL_CWD_MODEL: CapabilityProfile["fields"] = {
  ...codexModelFields(
    {
      "session.start": "SessionStart",
      "prompt.before": "UserPromptSubmit",
      "turn.stop": "Stop",
      "model.request.before": "PreModelRequest",
    },
    ["codex-model-0.175.0"],
    "0.175.0 (fixtures/codex/0.175/model); not on 0.177.4, which retained no such payload",
    CODEX_MODEL_0175_RANGE,
  ),
  ...codexModelFields(
    { "tool.before": "PreToolUse", "tool.after": "PostToolUse" },
    ["codex-model-tool-0.175.0", "codex-model-tool-0.177.4"],
    "0.175.0 (fixtures/codex/0.175) and 0.177.4 (fixtures/codex/0.177)",
  ),
};

/** The optional event fields every build of {@link CODEX_MODEL_REQUEST_RANGE} produces. */
const CODEX_MODEL_REQUEST_FIELDS: CapabilityProfile["fields"] = {
  ...CODEX_FIELDS,
  "model.request.before.correlation.turnId": { level: "exact" },
};

/** The capabilities of every build of {@link CODEX_MODEL_REQUEST_RANGE}. */
const CODEX_MODEL_REQUEST_MATRIX: CapabilityProfile["matrix"] = {
  ...CODEX_MATRIX,
  "model.request.before.observe": {
    level: "approximate",
    rationale:
      "PreModelRequest ran before every model request attempt driven, sampling and auto-compaction alike, so a turn with a tool " +
      "call fires it at least twice and a retried request once per attempt (with one request_id); a matcher is ignored (0.171.0 " +
      "and 0.175.0, .capture/codex-model-request; a subagent's requests were not driven). Not every request Codex sends: a " +
      "memory-consolidation agent's requests run only managed and executor-scoped hooks, never user, project, session-flag or " +
      "plugin ones, so no Hooknostic hook sees them (codex-rs hooks/src/registry.rs:167-170 and hooks/src/engine/mod.rs:177-194 " +
      "at rust-v0.171.0, 209-226 at rust-v0.175.0; source-read, not driven).",
  },
  "model.request.before.context.add": {
    level: "unsupported",
    rationale:
      "PreModelRequest output is diagnostic: additionalContext, a decision block, continue:false, a systemMessage or exit 2 changed " +
      "neither the request nor the model's context (0.171.0 and 0.175.0, .capture/codex-model-request). session.start.context.add " +
      "and prompt.before.context.add are Codex's model-context channels.",
  },
  "turn.stop.notify": {
    level: "approximate",
    rationale:
      "A Stop systemMessage renders in the interactive TUI under the turn's reply ('↳ Hook · <message>') and reaches no model " +
      "request, but codex exec, plain or --json, shows it nowhere (0.171.0 and 0.175.0, .capture/codex-stop-notice).",
  },
  "agent.stop.notify": {
    level: "unsupported",
    rationale:
      "A SubagentStop systemMessage rendered in neither the interactive TUI nor codex exec on 0.171.0 and 0.175.0, though the hook " +
      "ran and a Stop systemMessage rendered in the same TUI session (.capture/codex-stop-notice).",
  },
};

export const manifestControls = ["0.179.0", "0.180.0-alpha.8"].map((version) => ({
  id: `codex-plugin-manifest-${version}`,
  version,
  date: "2026-12-20",
  method: "live-probe" as const,
  artifact: ".capture/agent-plugins-boundaries",
  what: "Windows and Linux x64, local marketplace: plugin add rejected a bare Agent Plugins 1.1.0 plugin.json as missing or invalid. Changing only the schema to 1.0.0 let the same package install.",
}));

/** Negative controls for independent native marketplace registrations. */
export const promptBridgeControls = ["0.179.0", "0.180.0-alpha.8"].map((version) => ({
  id: `codex-plugin-prompt-resume-${version}`,
  version,
  date: "2026-12-19",
  method: "live-probe" as const,
  artifact: ".capture/agent-plugins-boundaries",
  what: "Windows and Linux x64, exec and resume, two native marketplace plugins: either UserPromptSubmit block prevented the request, but the sibling's additionalContext from the denied submission reached the next request as a developer message. Independent native plugin registrations cannot provide Agent Plugins 1.1 prompt discard across plugins.",
}));

export const toolBridgeControls = ["0.179.0", "0.180.0-alpha.8"].map((version) => ({
  id: `codex-plugin-tool-controls-${version}`,
  version,
  date: "2026-12-19",
  method: "live-probe" as const,
  artifact: ".capture/agent-plugins-boundaries",
  what: "Windows and Linux x64, exec and local marketplaces: both PreToolUse hooks saw the original command when either plugin rewrote it. Only the replacement marker was written. A sibling denial prevented execution. A missing image returned an error without PostToolUse. Reused model call ids survived delegation and resume. Independent native plugins cannot provide Agent Plugins 1.1 tool boundaries.",
}));

/** Only these live installations qualify for Agent Plugins translation. */
export const sessionBridgeEvidence = ["0.179.0", "0.180.0-alpha.8"].map((version) => ({
  id: `codex-session-bridge-${version}`,
  version,
  date: "2026-12-19",
  method: "live-probe" as const,
  artifact: ".capture/agent-plugins-boundaries",
  what: "Windows and Linux x64, exec and resume: one native registration per installed plugin hosted a relocated 1.1 SessionStart package. Successful commands and the exported TypeScript group contributed context before the first request, failed commands independently contributed nothing. No repeated start on resume or delegation. Distinct data persisted through update. Large context reached Codex's ordinary preview and full-output file.",
}));

/** Independent of the bridge-only proof. Do not extend with that list. */
const sessionPromptControls = ["0.179.0", "0.180.0-alpha.8"].map((version) => ({
  id: `codex-session-companion-${version}`,
  version,
  date: "2026-12-19",
  method: "live-probe" as const,
  artifact: ".capture/agent-plugins-boundaries",
  what: "Windows and Linux x64, exec and local marketplaces: native session.start and prompt.before ran alongside translated SessionStart. Resume ran native starts only. Delegated prompts received their own context without another start. Denials and a failing native guard process under onHookError: block prevented model requests.",
}));

/** The Stop drives install both Stop alone and Stop with SessionStart. */
export const stopBridgeEvidence = ["0.179.0", "0.180.0-alpha.8"].map((version) => ({
  id: `codex-stop-bridge-${version}`,
  version,
  date: "2026-12-19",
  method: "live-probe" as const,
  artifact: ".capture/agent-plugins-boundaries",
  what: "Windows and Linux x64, exec and local marketplaces: two installed 1.1 exports supplied their successful Stop reasons to one follow-up. All commands ran again with continuation_active true, including in an installation that abstained. No third request. A new submission reset the flag, delegation preserved it, failed commands alone caused no continuation.",
}));

const stopPromptControls = ["0.179.0", "0.180.0-alpha.8"].map((version) => ({
  id: `codex-stop-companion-${version}`,
  version,
  date: "2026-12-19",
  method: "live-probe" as const,
  artifact: ".capture/agent-plugins-boundaries",
  what: "Windows and Linux x64, exec and local marketplaces: native session.start and prompt.before ran alongside translated Stop, with and without translated SessionStart. Continuations did not repeat prompt hooks. Delegation got independent native context, native denial prevented both the model request and Stop.",
}));

// Only the drives with all three native events qualify this dispatcher.
export const sessionCompanionEvidence = ["0.179.0", "0.180.0-alpha.8"].map((version) => ({
  id: `codex-session-with-native-stop-${version}`,
  version,
  date: "2026-12-20",
  method: "live-probe" as const,
  artifact: ".capture/agent-plugins-boundaries",
  what: "Windows and Linux x64, exec and local marketplace: native session.start, prompt.before and turn.stop ran alongside translated SessionStart, with and without translated Stop. Resume repeated only native starts. A native continuation did not replay the prompt or starts.",
}));

export const stopCompanionEvidence = ["0.179.0", "0.180.0-alpha.8"].map((version) => ({
  id: `codex-stop-with-native-stop-${version}`,
  version,
  date: "2026-12-20",
  method: "live-probe" as const,
  artifact: ".capture/agent-plugins-boundaries",
  what: "Windows and Linux x64, exec and local marketplace: native session.start, prompt.before and turn.stop ran alongside translated Stop, with and without translated SessionStart. All five reasons reached one follow-up. Only native hooks could request another. A new submission reset the flag. Failures alone requested nothing.",
}));

/**
 * Codex CLI capability data. Where docs and the binary disagreed, the binary
 * won (e.g. `permissionDecision` uses "ask", not an escalate variant) -- and
 * where the binary's schema and its behaviour disagreed, behaviour won: the
 * schema accepts "ask", the engine rejects it (.capture/codex-hook-ask). Version
 * facts live in `source.validatedOn`, not prose.
 *
 * `plugin_hooks` was read as removed from the 0.148.0 binary. It is not gone on
 * 0.153.2 -- an installed plugin's hook runs (`.capture/codex-plugin-hooks`) --
 * so do not restate that; the reason hooks still cannot ship in a projected
 * package is manifest precedence, recorded on the projector.
 *
 * The rolling playback record is placed in the profile covering its build
 * ({@link placeRollingRecord}).
 */
export const codexCapabilityProfiles: CapabilityProfile[] = placeRollingRecord([
  {
    range: CODEX_LEGACY_RANGE,
    source: {
      date: "2026-08-29",
      validatedOn: [
        {
          version: "0.153.2",
          date: "2026-09-08",
          method: "live-probe",
          artifact: ".capture/codex-plugin-hooks",
          what: 'Hook EFFECTS survive the installed-plugin delivery boundary, not just hook invocation: driven through the offline playback lane, a tool.before deny stopped the tool running and a tool.before input rewrite reached the spawned command. The capability matrix resolves by version and ignores mode, so this is what lets mode: "plugin" advertise the same write channels the local .codex/hooks.json route evidences.',
        },
        {
          version: "0.148.0",
          date: "2026-08-20",
          method: "captured",
          artifact: "fixtures/codex/0.148",
          what: "hook payload fixtures via a trusted teeing project, captured on Windows",
        },
        {
          version: "0.148.0",
          date: "2026-08-20",
          method: "schema-derived",
          artifact: "fixtures/codex/0.148",
          what: "wire JSON Schemas embedded in the binary (*.command.input/output)",
        },
        {
          id: "codex-output-stop-0.148.0",
          version: "0.148.0",
          date: "2026-08-29",
          method: "live-probe",
          artifact: ".capture/codex-output",
          what:
            "Stop output semantics in codex exec: systemMessage validates and is shown nowhere. Only codex exec was driven; the " +
            "interactive TUI renders it (.capture/codex-stop-notice, the 2026-12-09 record).",
        },
        {
          id: "codex-session-start-0.148.0",
          version: "0.148.0",
          date: "2026-10-30",
          method: "live-probe",
          artifact: ".capture/codex-session-start",
          what:
            "SessionStart output over the loopback model: systemMessage validates, renders in the interactive TUI for startup, " +
            "compact, clear, resume and fork (fork arrives as source startup), and reached no model request; codex exec, plain or " +
            "--json, shows it nowhere. additionalContext reached the model as a developer message and the TUI also showed it. " +
            "The TUI dispatches SessionStart with the first submitted prompt, not when it opens.",
        },
        {
          id: "codex-session-start-0.166.0",
          version: "0.166.0",
          date: "2026-10-30",
          method: "live-probe",
          artifact: ".capture/codex-session-start",
          what:
            "SessionStart output re-probed: as 0.148.0 except that fork arrives as source fork and the TUI no longer shows " +
            "additionalContext. systemMessage renders in the TUI for every source and reached no model request; codex exec, plain " +
            "or --json, shows it nowhere.",
        },
        {
          version: "0.151.0",
          date: "2026-08-30",
          method: "router-log",
          artifact: ".capture/codex-tools",
          what:
            "exec_command router args (cmd/workdir); NOTE the hook boundary translates " +
            "these calls to Bash/command payloads and drops workdir",
        },
        {
          version: "0.151.0",
          date: "2026-08-30",
          method: "live-probe",
          artifact: ".capture/codex-tools",
          what: "updatedInput write channel verified honoured (rewritten command reached spawn)",
        },
        {
          version: "0.151.0",
          date: "2026-09-02",
          method: "live-probe",
          artifact: ".capture/codex-tools",
          what:
            "PostToolUse updatedMCPToolOutput is REJECTED by the hook engine (fails open with " +
            '"PostToolUse hook returned unsupported updatedMCPToolOutput", run status Failed; ' +
            "matches upstream codex-rs hooks/src/events/post_tool_use.rs " +
            "unsupported_updated_mcp_tool_output_fails_open). tool.after.output.replace is " +
            "therefore unsupported on the hook channel; the output parser also shows the MCP " +
            "connector path (not hooks) is the only output-replacement surface.",
        },
        {
          version: "0.153.2",
          date: "2026-09-14",
          method: "live-probe",
          artifact: ".capture/codex-hook-matcher",
          what:
            "Project PreToolUse matcher is honoured for a shell call on Windows and compared against the " +
            "hook-boundary tool name (Bash, not exec_command); exact word lists and anchored regexes match, " +
            "a bare prefix does not. Non-shell tools, other tool events, MCP names, and POSIX are uncaptured.",
        },
        {
          version: "0.153.2",
          date: "2026-09-14",
          method: "live-probe",
          artifact: ".capture/codex-hook-matcher",
          what:
            "The same PreToolUse matcher probe on Linux x64 (WSL2) produced an identical dispatch table: " +
            "matched against the hook-boundary name Bash, word lists and anchored regexes match, a bare prefix does not. macOS is uncaptured.",
        },
        {
          version: "0.156.1",
          date: "2026-09-27",
          method: "captured",
          artifact: ".capture/codex-code-mode",
          what:
            "Code Mode hook payloads on Windows (loopback model; tool_mode code_mode_only -- the gpt-5.6-luna catalog value -- and " +
            "code_mode): a nested tools.exec_command reaches PreToolUse and PostToolUse as Bash/{command} with tool_use_id " +
            "exec-<uuid> -- the direct call's payload shape, also with the live call's workdir/shell/yield arguments.",
        },
        {
          version: "0.156.1",
          date: "2026-09-27",
          method: "live-probe",
          artifact: ".capture/codex-code-mode",
          what:
            "Code Mode dispatch on Windows, the same drives: the model's outer exec custom tool call reached neither a catch-all " +
            "PreToolUse/PostToolUse group nor one matching exec -- an observed absence, which codex-rs source agrees with " +
            "(freeform payloads carry no hook payload) -- while the generated Bash|exec_command|shell matcher selected each nested call.",
        },
        {
          version: "0.156.1",
          date: "2026-09-27",
          method: "live-probe",
          artifact: ".capture/codex-code-mode",
          what:
            "Hook EFFECTS inside Code Mode, through the offline playback lane with a code_mode_only catalog (the model was offered exec " +
            'and no direct exec_command): a generated match: { kind: "shell" } guard, native matcher included, denied a nested ' +
            "tools.exec_command so its marker never appeared, and its input rewrite reached the spawned command.",
        },
        {
          version: "0.156.1",
          date: "2026-09-27",
          method: "live-probe",
          artifact: ".capture/codex-worktree-hooks",
          what:
            "In a linked git worktree Codex never loads the worktree's own .codex/hooks.json -- not with the worktree explicitly " +
            "trusted, not nested inside the root checkout -- and runs the root checkout's .codex/hooks.json instead, or no hooks at " +
            "all when that has none. A Codex artifact generated into a linked worktree is inert there.",
        },
        {
          version: "0.156.1",
          date: "2026-09-27",
          method: "captured",
          artifact: "fixtures/codex/0.148",
          what: "apply_patch (add, update with move, delete, multi-file) and view_image PreToolUse payloads over the loopback model (.capture/file-tools): apply_patch reaches hooks as tool_input.command holding the raw patch text, view_image as tool_input.path",
        },
        {
          version: "0.156.1",
          date: "2026-11-13",
          method: "live-probe",
          artifact: ".capture/codex-hook-failure",
          what:
            "A hooks.json timeout covers the hook's process start, and a PreToolUse that times out is non-blocking: on a CPU-contended " +
            "Windows host, Code Mode deny drives with a 2s native timeout failed open in 2 of 15 (hook timed out after 2s, command ran) " +
            "while the hook's own code took at most 264ms; with 11s, 0 of 15. codex exec prints only 'hook: <Event> Failed', with no cause.",
        },
        {
          version: "0.156.1",
          date: "2026-10-04",
          method: "live-probe",
          artifact: ".capture/shell-dialects",
          what: "Windows loopback shell interpreter probe: identical commands ran through bundled pwsh.exe and cmd.exe, while all PreToolUse payloads used Bash/command and omitted the per-call shell selector.",
        },
        {
          version: "0.156.1",
          date: "2026-10-04",
          method: "live-probe",
          artifact: ".capture/shell-dialects",
          what: "macOS loopback shell interpreter probe: identical commands ran through /bin/bash and /bin/zsh, while all PreToolUse payloads used Bash/command and omitted the per-call shell selector.",
        },
        {
          version: "0.156.1",
          date: "2026-10-10",
          method: "live-probe",
          artifact: ".capture/shell-dialects",
          what: "Linux container shell interpreter probe: identical Bash/command payloads ran bash, zsh, dash and PowerShell 7 by per-call selector, and the default did not follow SHELL (unset, or naming zsh, fish or tcsh), so no shell dialect is established (ADR-0029). The transcript file held the pending call's selector when PreToolUse ran; that is not a hook payload.",
        },
        {
          version: "0.156.1",
          date: "2026-10-10",
          method: "live-probe",
          artifact: ".capture/shell-dialects",
          what: "Windows loopback shell interpreter recapture: the default and the powershell.exe selector ran Windows powershell.exe and the cmd.exe selector ran cmd.exe, under identical PreToolUse input.",
        },
        {
          version: "0.156.1",
          date: "2026-10-11",
          method: "live-probe",
          artifact: ".capture/shell-dialects",
          what: "macOS runner shell interpreter recapture: the default and the /bin/bash selector ran bash and the /bin/zsh selector ran zsh, under identical PreToolUse input. When PreToolUse ran, the transcript file held the pending call's selector and a stated default of bash.",
        },
        {
          version: "0.148.0",
          date: "2026-12-08",
          method: "live-probe",
          artifact: ".capture/codex-hook-ask",
          what:
            'PreToolUse permissionDecision "ask" on Windows over the loopback model: the scripted shell call ran unprompted in ' +
            "codex exec (approval never) and in the interactive TUI (approval on-request, where an escalation control drew " +
            'Codex\'s own prompt); exec logged "hook: PreToolUse Failed" and the TUI "PreToolUse hook returned unsupported ' +
            'permissionDecision:ask". A deny control blocked the same call. tool.before.requestApproval is unsupported.',
        },
        {
          version: "0.165.0",
          date: "2026-12-08",
          method: "live-probe",
          artifact: ".capture/codex-tool-cwd",
          what:
            "An exec_command call with workdir set to a project subdirectory ran there, while its PreToolUse and PostToolUse " +
            "payloads reported cwd as the session's directory, as on 0.148.0; tool_input carried no workdir.",
        },
        {
          version: "0.166.0",
          date: "2026-12-08",
          method: "live-probe",
          artifact: ".capture/codex-tool-cwd",
          what:
            "The same call's PreToolUse and PostToolUse cwd named the call's workdir, not the session's directory (SessionStart, " +
            "UserPromptSubmit and Stop still did); no key was added, so session.cwd on a tool event is the call's directory from here.",
        },
        {
          version: "0.148.0",
          date: "2026-12-08",
          method: "captured",
          artifact: "fixtures/codex/0.148",
          what:
            "permission-request, captured in the interactive TUI when an escalation request drew Codex's own approval prompt " +
            "(.capture/codex-hook-ask, native control): tool_input carries the justification as description beside command, " +
            "there is no tool_use_id, and cwd is the session's directory. Replaces the schema-derived payload.",
        },
        // Its "answered {}" does not hold: the control gave PreCompact no
        // answer (.capture/codex-model-request/observations.json). Records are
        // append-only (ADR-0043), so the record after it names the words as
        // superseded instead.
        {
          version: "0.148.0",
          date: "2026-12-09",
          method: "live-probe",
          artifact: ".capture/codex-model-request",
          what:
            "PreCompact on auto-compaction over the loopback model (one response reporting usage above model_auto_compact_token_limit): " +
            "{continue: false} kept the compaction request from being sent and PostCompact from running, interrupted the turn before any " +
            "further request or Stop, and codex exec exited 1; answered {}, the compaction ran. The same on 0.164.0, 0.165.0 and 0.170.0.",
        },
        {
          version: "0.148.0",
          date: "2026-12-09",
          method: "live-probe",
          artifact: ".capture/codex-model-request/observations.json",
          what:
            'Supersedes "answered {}" in the PreCompact record of .capture/codex-model-request above: the same runs, compiled on ' +
            "2026-12-15, show that the control gave PreCompact " +
            "no answer, so the hook printed nothing and exited 0, and the compaction ran (a compacted record, then PostCompact and Stop). " +
            "The {continue: false} runs have no compacted record, end in a turn aborted as interrupted, and record no hook after " +
            "PreCompact. The same on 0.164.0, 0.165.0 and 0.170.0.",
        },
        {
          version: "0.164.0",
          date: "2026-12-08",
          method: "live-probe",
          artifact: ".capture/codex-model-request",
          what:
            "PreModelRequest/PostModelRequest over the loopback model: one pair around each sampling attempt, a failed attempt and its " +
            "retry each getting one; a matcher was ignored; Pre answering block, continue:false, additionalContext or systemMessage, or " +
            "exiting 2, changed no request, nor did Post answering block (the one Post directive driven). The auto-compaction request ran " +
            "with no pair around it, as on 0.165.0, 0.166.0, 0.169.0 and 0.170.0, and the payload had no kind, attempt_number, " +
            "request_id or thread_id; so model.request.before stays absent here.",
        },
        {
          version: "0.148.0",
          date: "2026-12-09",
          method: "live-probe",
          artifact: ".capture/codex-stop-notice",
          what:
            "Stop systemMessage over the loopback model: rendered in the interactive TUI after the turn's reply ('• Stop (completed) " +
            "says: <message>'), reached no later model request, and codex exec, plain or --json, showed it nowhere. A spawned " +
            "subagent's SubagentStop ran (under --dangerously-bypass-hook-trust) but its systemMessage rendered on neither surface.",
        },
        {
          version: "0.148.0",
          date: "2026-12-08",
          method: "live-probe",
          artifact: ".capture/hook-on-failure/tolerance.json",
          what: 'A handler carrying onFailure "block" on a build without the feature: it still loaded and its deny applied, the file\'s other entries ran, and a failing hook failed open.',
        },
        {
          version: "0.148.0",
          date: "2026-12-09",
          method: "live-probe",
          artifact: ".capture/codex-reply-acceptance",
          what: 'Hook reply acceptance over the loopback model, codex exec: a PreToolUse deny, or a UserPromptSubmit, PostToolUse or Stop decision:block, whose reason was empty or whitespace was marked Failed and dropped, so the call ran, the prompt reached the model or the stop went ahead (a deny\'s additionalContext was lost with it); the same replies with "hooknostic: blocked by a hook" blocked. permissionDecision allow with updatedInput null was Failed and ran the original call; an array, string or {cmd} updatedInput was accepted and then refused by the tool router.',
        },
        {
          version: "0.148.0",
          date: "2026-12-09",
          method: "live-probe",
          artifact: ".capture/codex-reply-acceptance",
          what: "Reply acceptance under Unicode: a PreToolUse deny or UserPromptSubmit block whose reason was U+0085 alone was Failed and dropped (the call ran, the prompt reached the model), as an empty reason is, while a U+FEFF reason blocked; Codex trims by Rust's White_Space rule. additionalContext carrying an unpaired surrogate escape was Failed and never reached the model; the same text with a whole pair was accepted. With an unpaired surrogate in a deny's reason the reply was Failed and the call ran; in an updatedInput command it was Failed and the original call ran. A deny reason or context with U+FFFD in its place was accepted: the call was blocked with the reason intact, and the context reached the model.",
        },
        {
          id: "codex-model-0.148.0",
          version: "0.148.0",
          date: "2026-12-09",
          method: "captured",
          artifact: "fixtures/codex/0.148/model-0.148",
          what:
            "The retained 0.148.0 payloads of SessionStart, UserPromptSubmit, PreToolUse, PostToolUse and Stop (2026-08-20, " +
            "headless), PermissionRequest (2026-12-08, TUI) and the auto PreCompact and PostCompact (2026-12-09) each carry a " +
            'top-level model string, the configured name ("gpt-5.3-codex-spark", or "hooknostic-playback" over the loopback ' +
            "model), and no provider; decoded for this range they carry it as model.id (ADR-0049).",
        },
        ...legacyChildTools.records,
        stopFlagProbe("0.148.0"),
      ],
      notes: CODEX_NOTES,
    },
    fields: {
      ...CODEX_FIELDS,
      ...CODEX_LEGACY_MODEL,
      ...legacyChildTools.fields,
      ...continuationFlag("codex-model-0.148.0"),
    },
    matrix: {
      ...CODEX_MATRIX,
      // The shared cells, citing this profile's records (ADR-0043).
      "session.start.notify": {
        ...CODEX_MATRIX["session.start.notify"]!,
        evidence: [{ record: "codex-session-start-0.148.0" }, { record: "codex-session-start-0.166.0" }],
      },
      "turn.stop.prevent": {
        level: "exact",
        evidence: [{ record: "codex-output-stop-0.148.0" }, { scenario: "stop-prevent" }],
      },
    },
  },
  {
    range: CODEX_MODEL_REQUEST_NO_TOOL_CWD_RANGE,
    source: {
      date: "2026-12-09",
      validatedOn: [
        {
          version: "0.174.0",
          date: "2026-12-08",
          method: "live-probe",
          artifact: ".capture/codex-hook-ask",
          what:
            'The same "ask" probe on 0.174.0, exec and TUI: identical outcome -- no prompt, the call ran, the hook run failed with ' +
            '"PreToolUse hook returned unsupported permissionDecision:ask"; the escalation control prompted and the deny control blocked.',
        },
        {
          version: "0.174.0",
          date: "2026-12-08",
          method: "captured",
          artifact: "fixtures/codex/0.148",
          what:
            "pre-tool-workdir and post-tool-workdir: tool-event cwd is the call's workdir (...\\project\\sub) while the session's events " +
            "report ...\\project; a PermissionRequest for such a call also reported the workdir (.capture/codex-tool-cwd).",
        },
        {
          version: "0.174.0",
          date: "2026-12-08",
          method: "live-probe",
          artifact: ".capture/codex-tool-cwd",
          what:
            "An exec_command carrying an apply_patch heredoc, which Codex intercepts and applies itself, reached PreToolUse only as the " +
            "outer Bash call (the heredoc in tool_input.command) and dispatched no PostToolUse at all; the patch was applied.",
        },
        {
          version: "0.174.0",
          date: "2026-12-09",
          method: "live-probe",
          artifact: ".capture/codex-hook-ask/exec-approval.json",
          what:
            "codex exec ran under a configured approval_policy (session header approval: on-request, set by -c, config.toml or " +
            "the lane's later -c), as 0.175.0 did. 0.148.0, 0.172.0 and 0.173.0 reported approval: never for every variant: up to " +
            "rust-v0.173.0 exec passes approval_policy Never as a config override that beats -c and config.toml. The ask watch's " +
            "policy assertion applies from this build.",
        },
        {
          version: "0.174.0",
          date: "2026-12-08",
          method: "captured",
          artifact: "fixtures/codex/0.148",
          what:
            "permission-request-workdir: the same PermissionRequest keys, with cwd the call's workdir rather than the session's " +
            "directory (.capture/codex-tool-cwd); 0.175.0 sent the same keys and cwd.",
        },
        {
          version: "0.171.0",
          date: "2026-12-09",
          method: "live-probe",
          artifact: ".capture/codex-model-request",
          what:
            "The first build whose PreModelRequest also precedes the auto-compaction request (0.170.0 sent it unhooked) and whose " +
            "payload carries kind, attempt_number, request_id and thread_id; as on 0.175.0, a matcher was ignored, Pre answering block, " +
            "continue:false, additionalContext or systemMessage, or exiting 2, changed neither the requests nor the context, nor did " +
            "Post answering block (the one Post directive driven), and PreCompact {continue: false} skipped the compaction and " +
            "interrupted the turn.",
        },
        {
          version: "0.171.0",
          date: "2026-12-09",
          method: "live-probe",
          artifact: ".capture/codex-stop-notice",
          what:
            "Stop systemMessage over the loopback model: rendered in the interactive TUI after the turn's reply ('↳ Hook · <message>'), " +
            "reached no later model request, and codex exec, plain or --json, showed it nowhere. A spawned subagent's SubagentStop ran " +
            "(under --dangerously-bypass-hook-trust) but its systemMessage rendered on neither surface. The same on 0.175.0.",
        },
        {
          version: "0.173.0",
          date: "2026-12-08",
          method: "live-probe",
          artifact: ".capture/hook-on-failure",
          what: 'Native onFailure "block" over the loopback model, codex exec: a hook exiting 1 blocked the PreToolUse call and the UserPromptSubmit prompt (no model request); unset and "continue" let the call run. A SessionEnd handler set to block was dropped with a warning while the rest of the file ran. PermissionRequest did not fire in exec.',
        },
        {
          version: "0.172.0",
          date: "2026-12-08",
          method: "live-probe",
          artifact: ".capture/hook-on-failure/tolerance.json",
          what: "The onFailure tolerance probe on the last build before the feature: as 0.148.0, the key was ignored and the entry ran.",
        },
        {
          version: "0.173.0",
          date: "2026-12-10",
          method: "live-probe",
          artifact: ".capture/hook-on-failure",
          what: 'PreCompact on an auto-compaction over the loopback model (.capture/codex-model-request, precompact-*): a hook that exited 1, or outlived its 3 s timeout, under onFailure "block" skipped the compaction ("hook: PreCompact Blocked", "turn interrupted"): no compaction request, no PostCompact, no further request or Stop, and codex exec exited 1. Unset or "continue", the same failure let the compaction run ("hook: PreCompact Failed", "context compacted"), as did a hook that succeeded under "block".',
        },
        // scheduled-playback: at most one rolling live-probe record, rewritten
        // in place by scripts/record-playback-validation.mjs (harness-watch
        // workflow). Git history is the audit trail; see ADR-0009 and
        // .capture/harness-playback/README.md. Keep field order stable.
        // scheduled-playback:begin
        {
          version: "0.174.0",
          date: "2026-12-07",
          method: "live-probe",
          artifact: ".capture/harness-playback",
          what: "scheduled model-free playback vs a newer build: artifact discovery, rewrite/block markers, and lifecycle events verified",
        },
        // scheduled-playback:end
        {
          id: "codex-model-0.174.0",
          version: "0.174.0",
          date: "2026-12-08",
          method: "captured",
          artifact: "fixtures/codex/0.148/model-0.174",
          what:
            "The retained 0.174.0 PreToolUse, PostToolUse and PermissionRequest payloads (the workdir drive over the loopback " +
            'model) each carry a top-level model string ("hooknostic-playback") and no provider; decoded for this range they ' +
            "carry it as model.id (ADR-0049). The key lists of .capture/codex-tool-cwd also record model on this build's " +
            "SessionStart, UserPromptSubmit and Stop, without values, which back no rating.",
        },
        ...promptBridgeControls,
        {
          id: "codex-plugin-session-inputs",
          version: "0.179.0",
          date: "2026-12-19",
          method: "captured",
          artifact: "fixtures/codex/0.148",
          what: "Native marketplace plugin on Windows: SessionStart on startup and resume with the same session_id, plus SubagentStart and SubagentStop with the root session_id and a distinct agent_id in a new session.",
        },
        ...["0.179.0", "0.180.0-alpha.8"].map((version) => ({
          id: `codex-plugin-session-state-${version}`,
          version,
          date: "2026-12-19",
          method: "live-probe" as const,
          artifact: ".capture/agent-plugins-boundaries",
          what: "Windows and Linux x64, exec and resume: two same-name installations from distinct local marketplaces each contributed SessionStart context on startup and resume, not a second start for the delegated task. One hook's nonzero exit lost only its own context. Hooks received distinct PLUGIN_DATA paths, initially absent; markers in the hook-created directories survived updating one package. Native stdio servers received neither reserved variable and saw literal ${PLUGIN_DATA} in argv.",
        })),
        ...sessionBridgeEvidence,
        ...manifestControls,
        ...sessionPromptControls,
        ...stopBridgeEvidence,
        ...stopPromptControls,
        ...sessionCompanionEvidence,
        ...stopCompanionEvidence,
        {
          id: "codex-plugin-stop-inputs",
          version: "0.179.0",
          date: "2026-12-19",
          method: "captured",
          artifact: "fixtures/codex/0.148",
          what: "Native marketplace Stop on Windows: an empty response carried last_assistant_message: null. The continued response kept both ids, changed stop_hook_active from false to true and carried the new text.",
        },
        ...["0.179.0", "0.180.0-alpha.8"].map((version) => ({
          id: `codex-plugin-stop-controls-${version}`,
          version,
          date: "2026-12-19",
          method: "live-probe" as const,
          artifact: ".capture/agent-plugins-boundaries",
          what: "Windows and Linux x64, exec and local marketplaces: both plugins' Stop reasons reached one next request for 12 rounds of distinct reasons and 64 rounds of identical ones, bounded by the probe. A new user request reset stop_hook_active; delegation preserved it on the parent. Nonzero replies and bare whitespace reasons caused no continuation. No Stop on HTTP 400 or on Linux SIGINT during a request.",
        })),
        {
          id: "codex-plugin-tool-inputs",
          version: "0.179.0",
          date: "2026-12-19",
          method: "captured",
          artifact: "fixtures/codex/0.148",
          what: "Windows marketplace: spawn_agent and the child's Bash call shared session_id and tool_use_id but had different turn ids. Only the child carried agent_id, both before and after the call. A successful view_image supplied an array in tool_response.",
        },
        ...toolBridgeControls,
        ...laterChildTools.records,
        stopFlagProbe("0.179.0"),
        stopFlagProbe("0.180.0-alpha.8"),
      ],
      notes: [
        ...CODEX_NOTES,
        "https://github.com/openai/codex/pull/55144 (PreModelRequest/PostModelRequest; read 2026-12-08)",
      ],
    },
    fields: {
      ...CODEX_MODEL_REQUEST_FIELDS,
      ...CODEX_LATER_MODEL,
      ...laterChildTools.fields,
      ...continuationFlag("codex-plugin-stop-inputs"),
    },
    matrix: CODEX_MODEL_REQUEST_MATRIX,
  },
  {
    range: CODEX_TOOL_CWD_RANGE,
    source: {
      date: "2026-12-14",
      validatedOn: [
        {
          version: "0.175.0",
          date: "2026-12-08",
          method: "captured",
          artifact: "fixtures/codex/0.148",
          what:
            "pre-tool-apply-patch-intercepted, post-tool-apply-patch-intercepted: the same intercepted patch now also dispatches " +
            "PreToolUse and PostToolUse as apply_patch with parent_tool_use_id (the outer call's id), workspace_cwd (the session's " +
            "directory) and tool_target_is_remote false, while cwd is the patch's directory; no Bash PostToolUse. A plain workdir call " +
            "carries none of these fields.",
        },
        {
          version: "0.175.0",
          date: "2026-12-08",
          method: "live-probe",
          artifact: ".capture/codex-hook-ask",
          what:
            'The "ask" probe on 0.175.0, exec and TUI: unchanged -- no prompt, the call ran, the hook run failed with "PreToolUse ' +
            'hook returned unsupported permissionDecision:ask"; the escalation control prompted and the deny control blocked.',
        },
        {
          version: "0.175.0",
          date: "2026-12-08",
          method: "captured",
          artifact: "fixtures/codex/0.171",
          what:
            "PreModelRequest and PostModelRequest payloads over the loopback model (.capture/codex-model-request): one pair around each " +
            "request attempt, sampling and auto-compaction alike (kind sampling / foreground_compaction), a failed attempt's retry with " +
            "the same request_id and attempt_number 2; fixtures pre-model-request-*, post-model-request.",
        },
        {
          version: "0.175.0",
          date: "2026-12-08",
          method: "live-probe",
          artifact: ".capture/codex-model-request",
          what:
            "The model-request probe as on 0.171.0. A PreModelRequest handler with onFailure: block is refused at load ('onFailure:block " +
            "requires a synchronous hook that supports blocking'), from 0.173.0; 0.172.0 still ran it. async: true handlers run. " +
            "PostModelRequest was not driven with onFailure: block; the same load check names it beside PreModelRequest and SessionEnd " +
            "(codex-rs hooks/src/engine/discovery.rs:657-663 at rust-v0.173.0, source-read).",
        },
        {
          version: "0.175.0",
          date: "2026-12-08",
          method: "live-probe",
          artifact: ".capture/hook-on-failure",
          what: 'The same onFailure probe with every failure mode: a timeout, exit 1, exit 2, invalid JSON and a missing executable each blocked the PreToolUse call ("hook: PreToolUse Blocked"; the model got "PreToolUse hook failed. This hook is configured to block continuation on failure."), and PermissionRequest rejected the call. Under block a failing PostToolUse withheld the result, a failing SessionStart ended the turn, and a Stop hook that always failed kept the turn going without end (373 model requests in 120 s).',
        },
        {
          version: "0.175.0",
          date: "2026-12-09",
          method: "live-probe",
          artifact: ".capture/codex-reply-acceptance",
          what: "The same reply-acceptance probe: identical outcomes. A PermissionRequest deny with an empty message was accepted and rejected the call with Codex's default message.",
        },
        {
          version: "0.175.0",
          date: "2026-12-09",
          method: "live-probe",
          artifact: ".capture/codex-reply-acceptance",
          what: "The same Unicode reply-acceptance cases: identical outcomes.",
        },
        {
          version: "0.175.0",
          date: "2026-12-10",
          method: "live-probe",
          artifact: ".capture/hook-on-failure",
          what: "The same PreCompact onFailure probe: identical outcomes in every arm.",
        },
        {
          id: "codex-tool-cwd-workdir-0.175.0",
          version: "0.175.0",
          date: "2026-12-08",
          method: "live-probe",
          artifact: ".capture/codex-tool-cwd/observations.json",
          what:
            "An exec_command call with workdir set to the project's sub/ directory, over the loopback model: its Bash PreToolUse and " +
            "PostToolUse cwd named sub/ while SessionStart, UserPromptSubmit and Stop named the project, the call's marker landed in " +
            "sub/, and neither event carried tool_target_is_remote or review_only (observations.json, 0.175.0 exec-none).",
        },
        {
          id: "codex-tool-cwd-no-workdir-0.175.0",
          version: "0.175.0",
          date: "2026-12-10",
          method: "live-probe",
          artifact: ".capture/codex-tool-cwd/workdir-omit-0.175.0.json",
          what:
            'The same call with no workdir, and with workdir "": Bash PreToolUse and PostToolUse cwd named the project, the selected ' +
            "environment's directory, and the marker landed there; neither event carried a marker field (workdir-omit-0.175.0.json, " +
            "workdir-empty-0.175.0.json).",
        },
        {
          id: "codex-tool-cwd-background-0.175.0",
          version: "0.175.0",
          date: "2026-12-10",
          method: "live-probe",
          artifact: ".capture/codex-tool-cwd/background-0.175.0.json",
          what:
            "A background exec_command (workdir sub/) whose completion a write_stdin poll observed: the call returned a running session " +
            "and fired no PostToolUse; one Bash PostToolUse came on completion, naming the original call (its tool_use_id and " +
            "tool_input) with cwd sub/, where the marker landed, and no marker field.",
        },
        {
          id: "codex-tool-cwd-intercepted-0.175.0",
          version: "0.175.0",
          date: "2026-12-08",
          method: "live-probe",
          artifact: ".capture/codex-tool-cwd",
          what:
            "An apply_patch heredoc in an exec_command with workdir sub/, which Codex intercepts and applies itself: its apply_patch " +
            "PreToolUse and PostToolUse carried parent_tool_use_id (the outer call's id) and tool_target_is_remote false, with cwd " +
            "sub/, and the patch's relative path landed under sub/.",
        },
        {
          version: "0.175.0",
          date: "2026-12-08",
          method: "captured",
          artifact: "fixtures/codex/0.175",
          what:
            "pre-tool-apply-patch-intercepted and post-tool-apply-patch-intercepted, the same payloads as fixtures/codex/0.148's, " +
            "decoded for this build: tool.cwd is their cwd. post-tool-bash-projected beside them is projected, not captured, as " +
            "its README says.",
        },
        {
          version: "0.175.0",
          date: "2026-12-09",
          method: "captured",
          artifact: "fixtures/codex/0.175",
          what:
            "pre-tool-bash: an unmarked local Bash PreToolUse with no workdir, its cwd the project, byte for byte from the " +
            "interactive interrupt capture (.capture/interrupt/observations-codex-0.175.0.json, tool-esc); decoded for this " +
            "build, tool.cwd is that cwd.",
        },
        // Recorded 2026-12-14 in the profile for every other model-request
        // build, before 0.177.4 qualified; moved here unchanged when this
        // range took 0.177.4 in (ADR-0045, 2026-12-14 and 2026-12-15 amendments).
        // Its last sentence no longer holds. Records are append-only
        // (ADR-0043), so the fixtures/codex/0.177 record below names it as
        // superseded instead.
        {
          version: "0.177.4",
          date: "2026-12-14",
          method: "live-probe",
          artifact: ".capture/codex-tool-cwd/observations.json",
          what:
            "The 0.175.0 tool-cwd runs repeated over the loopback model (exec, workdir sub/, no workdir, an intercepted apply_patch " +
            "heredoc, a background command polled by write_stdin): the same keys and directories as 0.175.0. Bash PreToolUse and " +
            "PostToolUse cwd named the call's directory and carried no marker field; the intercepted apply_patch pair carried " +
            "parent_tool_use_id, workspace_cwd (the project) and tool_target_is_remote false with cwd sub/; each marker landed in the " +
            "reported cwd. tool.cwd stays unrated here: ADR-0045's exception names 0.175.0 alone (README, 2026-12-14 section).",
        },
        {
          id: "codex-tool-cwd-workdir-0.177.4",
          version: "0.177.4",
          date: "2026-12-14",
          method: "live-probe",
          artifact: ".capture/codex-tool-cwd/workdir-sub-0.177.4.json",
          what:
            "An exec_command call with workdir set to the project's sub/ directory, over the loopback model: its Bash PreToolUse and " +
            "PostToolUse cwd named sub/ while SessionStart, UserPromptSubmit and Stop named the project, the call's marker landed in " +
            "sub/, and neither event carried a marker field.",
        },
        {
          id: "codex-tool-cwd-no-workdir-0.177.4",
          version: "0.177.4",
          date: "2026-12-14",
          method: "live-probe",
          artifact: ".capture/codex-tool-cwd/workdir-omit-0.177.4.json",
          what:
            "The same call with no workdir: Bash PreToolUse and PostToolUse cwd named the project, the selected environment's " +
            "directory, and the marker landed there; neither event carried a marker field. An empty workdir was not driven on this build.",
        },
        {
          id: "codex-tool-cwd-background-0.177.4",
          version: "0.177.4",
          date: "2026-12-14",
          method: "live-probe",
          artifact: ".capture/codex-tool-cwd/background-0.177.4.json",
          what:
            "A background exec_command (workdir sub/) whose completion a write_stdin poll observed: the call returned a running session " +
            "and fired no PostToolUse; one Bash PostToolUse came on completion, naming the original call with cwd sub/, where the " +
            "marker landed, and no marker field.",
        },
        {
          id: "codex-tool-cwd-intercepted-0.177.4",
          version: "0.177.4",
          date: "2026-12-14",
          method: "live-probe",
          artifact: ".capture/codex-tool-cwd/intercepted-patch-0.177.4.json",
          what:
            "An apply_patch heredoc in an exec_command with workdir sub/, which Codex intercepts and applies itself: its apply_patch " +
            "PreToolUse and PostToolUse carried parent_tool_use_id (the outer call's id), workspace_cwd (the project) and " +
            "tool_target_is_remote false, with cwd sub/, and the patch's relative path landed under sub/.",
        },
        {
          version: "0.177.4",
          date: "2026-12-14",
          method: "captured",
          artifact: "fixtures/codex/0.177",
          what:
            'Supersedes the last sentence of the first 0.177.4 record (.capture/codex-tool-cwd/observations.json), "tool.cwd stays ' +
            "unrated here\", written before ADR-0045's 2026-12-15 amendment qualified this build and kept as written: this range " +
            "rates tool.cwd on 0.177.4. Seven payloads from those four runs, verbatim apart from the account name: each Bash " +
            "PreToolUse and PostToolUse pair from one session (with and without a workdir), the background command's PostToolUse, " +
            "and the intercepted apply_patch pair; decoded for this build, tool.cwd is each payload's cwd.",
        },
        {
          id: "codex-model-tool-0.175.0",
          version: "0.175.0",
          date: "2026-12-09",
          method: "captured",
          artifact: "fixtures/codex/0.175",
          what:
            "The captured 0.175.0 PreToolUse (pre-tool-bash, pre-tool-apply-patch-intercepted) and PostToolUse " +
            '(post-tool-apply-patch-intercepted) payloads carry a top-level model string ("hooknostic-playback") and no ' +
            "provider; decoded for this build they carry it as model.id (ADR-0049). post-tool-bash-projected's model is " +
            "another session's, as its README says, and is not this evidence.",
        },
        {
          id: "codex-model-0.175.0",
          version: "0.175.0",
          date: "2026-12-09",
          method: "captured",
          artifact: "fixtures/codex/0.175/model",
          what:
            "The retained 0.175.0 SessionStart, UserPromptSubmit and Stop payloads (.capture/interrupt, the normal case, " +
            "interactive TUI) and PreModelRequest payloads (fixtures/codex/0.171, .capture/codex-model-request) each carry a " +
            'top-level model string ("hooknostic-playback") and no provider; decoded for this build they carry it as model.id ' +
            "(ADR-0049).",
        },
        {
          id: "codex-model-tool-0.177.4",
          version: "0.177.4",
          date: "2026-12-14",
          method: "captured",
          artifact: "fixtures/codex/0.177",
          what:
            "The seven captured 0.177.4 PreToolUse and PostToolUse payloads each carry a top-level model string " +
            '("hooknostic-playback") and no provider; decoded for this range they carry it as model.id (ADR-0049). No ' +
            "0.177.4 SessionStart, UserPromptSubmit, Stop or PreModelRequest payload was retained, so those events carry " +
            "no model on 0.177.4.",
        },
        ...toolCwdChildTools.records,
        ...projectStopControls,
        stopFlagProbe("0.175.0"),
        stopFlagProbe("0.177.4"),
      ],
      notes: [
        ...CODEX_NOTES,
        "https://github.com/openai/codex/pull/55144 (PreModelRequest/PostModelRequest; read 2026-12-08)",
        TOOL_CWD_SOURCE_READ,
        TOOL_CWD_SOURCE_READ_0177,
      ],
    },
    fields: {
      ...CODEX_MODEL_REQUEST_FIELDS,
      ...CODEX_TOOL_CWD_MODEL,
      ...toolCwdChildTools.fields,
      ...continuationFlag("codex-model-0.175.0", projectStopEvidence),
      "tool.before.tool.cwd": {
        level: "exact",
        rationale: TOOL_CWD,
        evidence: [
          { record: "codex-tool-cwd-workdir-0.175.0" },
          { record: "codex-tool-cwd-no-workdir-0.175.0" },
          { record: "codex-tool-cwd-intercepted-0.175.0" },
          { record: "codex-tool-cwd-workdir-0.177.4" },
          { record: "codex-tool-cwd-no-workdir-0.177.4" },
          { record: "codex-tool-cwd-intercepted-0.177.4" },
        ],
      },
      "tool.after.tool.cwd": {
        level: "exact",
        rationale: TOOL_CWD,
        evidence: [
          { record: "codex-tool-cwd-workdir-0.175.0" },
          { record: "codex-tool-cwd-no-workdir-0.175.0" },
          { record: "codex-tool-cwd-background-0.175.0" },
          { record: "codex-tool-cwd-intercepted-0.175.0" },
          { record: "codex-tool-cwd-workdir-0.177.4" },
          { record: "codex-tool-cwd-no-workdir-0.177.4" },
          { record: "codex-tool-cwd-background-0.177.4" },
          { record: "codex-tool-cwd-intercepted-0.177.4" },
        ],
      },
    },
    matrix: {
      ...CODEX_MODEL_REQUEST_MATRIX,
      "turn.stop.prevent": { level: "exact", evidence: projectStopEvidence },
    },
  },
]);
