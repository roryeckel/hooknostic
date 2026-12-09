#!/usr/bin/env node
// Item: what does a PreToolUse (and PermissionRequest) hook see for a shell
// command Claude starts with the Monitor tool, and which of its answers take
// effect? See README.md.
//
//   HOOKNOSTIC_CLAUDE_BIN=<claude> node --experimental-strip-types .capture/claude-hook-surface/monitor.mjs [case...]
//
// A discovery run records the Monitor tool's live schema from the first model
// request. Every case then scripts one Monitor call whose command writes a
// marker file containing `hooknostic-original`; a rewrite replaces that word
// with `hooknostic-rewritten`, so the marker names the command that ran. The
// hooks use the matcher hooknostic generates for `match: { kind: "shell" }`
// (`Bash|PowerShell`) or no matcher (every tool, as a hook without a match).
// Writes <out>/monitor/<version>/<case>/ (summary.json, the tee records, the
// redacted stream-json transcript) and <out>/monitor/<version>/discovery.json.
import { cpSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  claudeBinary,
  claudeVersion,
  describeTools,
  outDir,
  prepareRun,
  probeEnv,
  readLabel,
  readMarker,
  redact,
  runProcess,
  scratchRoot,
  startModelPlayback,
  writeJson,
} from "./common.mjs";

const binary = claudeBinary();
const version = claudeVersion(binary);
const MARKER = "hkn-monitor-marker.txt";
const SHELL_MATCHER = "Bash|PowerShell";
// The matcher hooknostic generates for `kind: "shell"` once Monitor is classified as shell.
const MONITOR_MATCHER = "Bash|Monitor|PowerShell";
const COMMAND = `node -e "require('node:fs').writeFileSync('${MARKER}','hooknostic-original')"`;
const REWRITE = { from: "hooknostic-original", to: "hooknostic-rewritten" };
const BYPASS = ["--dangerously-skip-permissions"];
const MANUAL = ["--permission-mode", "manual"];

async function session(name, hooks, answers, script, modeArgs) {
  const r = prepareRun(scratchRoot(), `monitor-${name}`, hooks, answers);
  const server = await startModelPlayback("anthropic-messages", "rewrite", script);
  let result;
  try {
    result = await runProcess(
      binary,
      [
        "-p",
        "Watch the marker command once with the Monitor tool.",
        "--model",
        "hooknostic-playback",
        "--output-format",
        "stream-json",
        "--verbose",
        "--max-turns",
        "6",
        ...modeArgs,
      ],
      { cwd: r.project, env: probeEnv(server.baseUrl, r.configDir), timeoutMs: 240_000 },
    ).catch((error) => ({ code: "timeout", stdout: String(error.message), stderr: "" }));
  } finally {
    await server.close();
  }
  return { r, server, result };
}

// --- discovery -------------------------------------------------------------
// The first request may list Monitor only as a deferred tool behind ToolSearch
// (2.1.337 does); a search by name loads its schema into the next request, the
// way the playback driver reaches deferred MCP tools (.capture/harness-playback).
const discovery = await session(
  "discovery",
  {},
  {},
  [{ kind: "tool", toolName: "ToolSearch", arguments: { query: "select:Monitor", max_results: 5 } }, { kind: "text", text: "discovery complete" }],
  BYPASS,
);
const agentRequests = discovery.server.requests.filter((request) => describeTools(request).length > 0);
const agentRequest = agentRequests.find((request) => (request.tools ?? []).some((tool) => tool?.name === "Monitor")) ?? agentRequests[0];
const monitorTool = (agentRequest?.tools ?? []).find((tool) => tool?.name === "Monitor");
const firstText = JSON.stringify(agentRequests[0] ?? {});
const discoveryDir = outDir("monitor", version);
writeJson(join(discoveryDir, "discovery.json"), {
  harness: "claude",
  version,
  platform: process.platform,
  firstRequestTools: agentRequests[0] === undefined ? [] : describeTools(agentRequests[0]),
  monitorNamedInFirstRequest: /\bMonitor\b/.test(firstText),
  monitorAdvertisedIn: agentRequests.flatMap((request, index) => ((request.tools ?? []).some((tool) => tool?.name === "Monitor") ? [index] : [])),
  playbackErrors: discovery.server.errors,
  monitor:
    monitorTool === undefined
      ? null
      : { ...monitorTool, description: String(monitorTool.description ?? "").slice(0, 4000) },
});
if (monitorTool === undefined) {
  console.log(`[${version}] Monitor was not advertised; tools: ${describeTools(agentRequest ?? {}).map((t) => t.name).join(", ")}`);
  process.exit(0);
}
const properties = Object.keys(monitorTool.input_schema?.properties ?? {});
const required = monitorTool.input_schema?.required ?? [];
console.log(`[${version}] Monitor properties: ${properties.join(", ")} (required: ${required.join(", ")})`);
const commandKey = ["command", "cmd", "script"].find((key) => properties.includes(key));
if (commandKey === undefined) throw new Error(`Monitor declares no command key: ${properties.join(", ")}`);
const monitorArguments = {
  [commandKey]: COMMAND,
  ...(properties.includes("description") ? { description: "Playback marker watch" } : {}),
  ...(properties.includes("timeout_ms") ? { timeout_ms: 60_000 } : {}),
};
const SCRIPT = [{ kind: "tool", toolName: "Monitor", arguments: monitorArguments }, { kind: "text" }, { kind: "text" }];

// --- cases ------------------------------------------------------------------
const observeHooks = {
  PreToolUse: [
    { label: "PreToolUse-shell-matcher", matcher: SHELL_MATCHER },
    { label: "PreToolUse-no-matcher" },
  ],
  PostToolUse: [
    { label: "PostToolUse-shell-matcher", matcher: SHELL_MATCHER },
    { label: "PostToolUse-no-matcher" },
  ],
  PostToolUseFailure: [{ label: "PostToolUseFailure-no-matcher" }],
};
const permissionHooks = {
  PreToolUse: [{ label: "PreToolUse-no-matcher" }],
  PermissionRequest: [
    { label: "PermissionRequest-shell-matcher", matcher: SHELL_MATCHER },
    { label: "PermissionRequest-no-matcher" },
  ],
};
const pre = (decision) => ({ hookSpecificOutput: { hookEventName: "PreToolUse", ...decision } });
const CASES = {
  // Payload capture: both matchers on PreToolUse and PostToolUse, nobody answers.
  observe: { hooks: observeHooks, answers: {}, mode: BYPASS },
  // The generated shell matcher denies (hooknostic's block encoding).
  "deny-shell-matcher": {
    hooks: { PreToolUse: [{ label: "PreToolUse-shell-matcher", matcher: SHELL_MATCHER }] },
    answers: { "PreToolUse-shell-matcher": pre({ permissionDecision: "deny", permissionDecisionReason: "monitor denied by probe" }) },
    mode: BYPASS,
  },
  // The generated shell matcher rewrites with a bare updatedInput (hooknostic's rewrite encoding).
  "rewrite-shell-matcher": {
    hooks: { PreToolUse: [{ label: "PreToolUse-shell-matcher", matcher: SHELL_MATCHER }] },
    answers: { "PreToolUse-shell-matcher": { $rewrite: REWRITE, hookSpecificOutput: { hookEventName: "PreToolUse" } } },
    mode: BYPASS,
  },
  // The same rewrite with an explicit allow.
  "rewrite-allow-shell-matcher": {
    hooks: { PreToolUse: [{ label: "PreToolUse-shell-matcher", matcher: SHELL_MATCHER }] },
    answers: {
      "PreToolUse-shell-matcher": {
        $rewrite: REWRITE,
        hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" },
      },
    },
    mode: BYPASS,
  },
  // A hook with no matcher rewrites the Monitor call's own input. It answers
  // Monitor only, so the ToolSearch call that loads Monitor's schema is left alone.
  "rewrite-no-matcher": {
    hooks: { PreToolUse: [{ label: "PreToolUse-no-matcher" }] },
    answers: {
      "PreToolUse-no-matcher": { $onlyTool: "Monitor", $rewrite: REWRITE, hookSpecificOutput: { hookEventName: "PreToolUse" } },
    },
    mode: BYPASS,
  },
  // A hook with no matcher denies the Monitor call (and only it).
  "deny-no-matcher": {
    hooks: { PreToolUse: [{ label: "PreToolUse-no-matcher" }] },
    answers: {
      "PreToolUse-no-matcher": {
        $onlyTool: "Monitor",
        ...pre({ permissionDecision: "deny", permissionDecisionReason: "monitor denied by probe" }),
      },
    },
    mode: BYPASS,
  },
  // Prompting mode: which PermissionRequest hooks run for the Monitor command.
  "permission-observe": { hooks: permissionHooks, answers: {}, mode: MANUAL },
  // A shell-matcher PermissionRequest allow: does the command run?
  "permission-allow-shell-matcher": {
    hooks: permissionHooks,
    answers: {
      "PermissionRequest-shell-matcher": {
        hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } },
      },
    },
    mode: MANUAL,
  },
  // A shell-matcher PermissionRequest deny (hooknostic's permission.request.block encoding).
  "permission-deny-shell-matcher": {
    hooks: { PermissionRequest: [{ label: "PermissionRequest-shell-matcher", matcher: SHELL_MATCHER }] },
    answers: {
      "PermissionRequest-shell-matcher": {
        hookSpecificOutput: {
          hookEventName: "PermissionRequest",
          decision: { behavior: "deny", message: "monitor permission denied by probe" },
        },
      },
    },
    mode: MANUAL,
  },
  // The matcher with Monitor named: how many dispatches, and which tool name?
  "observe-monitor-matcher": {
    hooks: {
      PreToolUse: [{ label: "PreToolUse-monitor-matcher", matcher: MONITOR_MATCHER }],
      PostToolUse: [{ label: "PostToolUse-monitor-matcher", matcher: MONITOR_MATCHER }],
    },
    answers: {},
    mode: BYPASS,
  },
  "rewrite-monitor-matcher": {
    hooks: { PreToolUse: [{ label: "PreToolUse-monitor-matcher", matcher: MONITOR_MATCHER }] },
    answers: { "PreToolUse-monitor-matcher": { $rewrite: REWRITE, hookSpecificOutput: { hookEventName: "PreToolUse" } } },
    mode: BYPASS,
  },
  "deny-monitor-matcher": {
    hooks: { PreToolUse: [{ label: "PreToolUse-monitor-matcher", matcher: MONITOR_MATCHER }] },
    answers: {
      "PreToolUse-monitor-matcher": pre({ permissionDecision: "deny", permissionDecisionReason: "monitor denied by probe" }),
    },
    mode: BYPASS,
  },
  "permission-observe-monitor-matcher": {
    hooks: { PermissionRequest: [{ label: "PermissionRequest-monitor-matcher", matcher: MONITOR_MATCHER }] },
    answers: {},
    mode: MANUAL,
  },
  "permission-deny-monitor-matcher": {
    hooks: { PermissionRequest: [{ label: "PermissionRequest-monitor-matcher", matcher: MONITOR_MATCHER }] },
    answers: {
      "PermissionRequest-monitor-matcher": {
        hookSpecificOutput: {
          hookEventName: "PermissionRequest",
          decision: { behavior: "deny", message: "monitor permission denied by probe" },
        },
      },
    },
    mode: MANUAL,
  },
  // A plain Bash call under the Monitor-naming matcher, so the change cannot cost Bash anything.
  "bash-rewrite-monitor-matcher": {
    hooks: { PreToolUse: [{ label: "PreToolUse-monitor-matcher", matcher: MONITOR_MATCHER }] },
    answers: { "PreToolUse-monitor-matcher": { $rewrite: REWRITE, hookSpecificOutput: { hookEventName: "PreToolUse" } } },
    mode: BYPASS,
    script: [{ kind: "tool", toolName: "Bash", arguments: { command: COMMAND, description: "Playback probe command" } }, { kind: "text" }],
  },
};
const selected = process.argv.slice(2).filter((arg) => arg in CASES);
const cases = selected.length > 0 ? selected : Object.keys(CASES);

const brief = (record) => ({
  hook_event_name: record.received?.hook_event_name,
  permission_mode: record.received?.permission_mode,
  tool_name: record.received?.tool_name,
  tool_input: record.received?.tool_input,
  tool_use_id: record.received?.tool_use_id,
  keys: Object.keys(record.received ?? {}),
  emitted: record.emitted,
});

for (const name of cases) {
  const spec = CASES[name];
  const { r, server, result } = await session(name, spec.hooks, spec.answers, spec.script ?? SCRIPT, spec.mode);
  const labels = Object.values(spec.hooks)
    .flat()
    .map((entry) => entry.label);
  const hooks = Object.fromEntries(labels.map((label) => [label, readLabel(r.captured, label).map(brief)]));
  const summary = {
    harness: "claude",
    version,
    platform: process.platform,
    case: name,
    mode: spec.mode,
    monitorArguments,
    exit: result.code,
    marker: readMarker(r.project, MARKER),
    hooks,
    modelRequests: server.requests.length,
    agentTurns: server.turnCount,
    playbackErrors: server.errors,
    toolResults: server.requests
      .flatMap((request) => (Array.isArray(request?.messages) ? request.messages : []))
      .flatMap((message) => (Array.isArray(message?.content) ? message.content : []))
      .filter((part) => part?.type === "tool_result")
      .map((part) => redact(JSON.stringify(part.content)).slice(0, 500)),
  };
  const dest = outDir("monitor", version, name);
  writeJson(join(dest, "summary.json"), summary);
  writeFileSync(join(dest, "stream.jsonl"), redact(result.stdout), "utf8");
  if (result.stderr) writeFileSync(join(dest, "stderr.txt"), redact(result.stderr), "utf8");
  cpSync(r.captured, join(dest, "captured"), { recursive: true });
  const fired = Object.entries(hooks)
    .map(([label, records]) => `${label}=${records.map((record) => record.tool_name).join("/") || 0}`)
    .join(" ");
  console.log(`[${version} ${name}] exit=${result.code} marker=${summary.marker} ${fired}`);
}
