#!/usr/bin/env node
// Does auto mode deny a call whose input a PreToolUse hook rewrote with a bare
// updatedInput, for a tool outside the documented exemptions, while a documented-exempt
// Bash rewrite runs? See README.md.
//
//   node --experimental-strip-types .capture/claude-auto-mode-rewrite/probe.mjs --dry-run
//   HKN_AUTO_MODE_PAID=1 node --experimental-strip-types .capture/claude-auto-mode-rewrite/probe.mjs --paid
//   HKN_AUTO_MODE_PAID=1 node --experimental-strip-types .capture/claude-auto-mode-rewrite/probe.mjs --paid --flags-on
//
// --dry-run: the loopback playback model in an isolated config dir, scripted
//   to make the two calls, with bypassPermissions (auto mode is not available
//   to it). Exercises the hooks, the MCP server and the drive; no credentials.
// --paid: ONE interactive session with the user's own claude and sign-in (the
//   real config dir; nothing is copied), Haiku 5.5, project settings only,
//   strict MCP config, auto mode, feature-flag fetching off (so the server
//   reviews, with no fallback classifier). It stops before sending the prompt
//   if the session is not in auto mode or shows a dialog it does not know.
// --paid --flags-on: the same session with feature-flag fetching left on.
//   It refuses to start, before running any claude binary, if the inherited
//   environment sets a variable that turns fetching off (flag-fetch.mjs),
//   including the CLAUDE_CODE_* ones the session's environment would drop
//   anyway. Before the prompt it reads the "Auto mode server" row of /status
//   and stops there, with no model request, unless the row reads Enabled.
//   Enabled is necessary, not sufficient: it also reads Enabled with fetching
//   off, and it does not rule out a later fall-back to Claude Code's own
//   billed classifier requests (Sonnet 5 by default). So after the turn the
//   probe reads the row again and lists the models /cost bills. It records
//   whether fetching was enabled, and a shared flag-cache update only as
//   indirect evidence of a fetch: it cannot confirm that the session fetched
//   (featureFlagRecord). Those after-the-turn records and the refusal were
//   added after the 2026-12-09 run and have not been exercised by a run.
// HOOKNOSTIC_CLAUDE_BIN picks the build (a versioned file under
// ~/.local/share/claude/versions runs as is).
// Writes the run's own records, screens included, to its scratch directory
// (promote.mjs reads them there), and a redacted copy to <out>/<version>/<mode>/
// (HKN_PROBE_OUT, default ./captured), which a later run of the same mode
// overwrites.
import { createHash } from "node:crypto";
import { execSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { claudeBinary, claudeVersion, cleanEnv, prepareRun, probeEnv, redact, scratchRoot, startModelPlayback, writeJson } from "../claude-hook-surface/common.mjs";
import { claudeProcessCount, costModels, FLAG_FETCH_OFF, featureFlagRecord, flagFetchOffVariables, statusRow } from "./flag-fetch.mjs";

const HERE = resolve(fileURLToPath(new URL(".", import.meta.url)));
const paid = process.argv.includes("--paid");
const flagsOn = process.argv.includes("--flags-on");
if (!paid && !process.argv.includes("--dry-run")) throw new Error("pass --dry-run or --paid");
if (paid && process.env["HKN_AUTO_MODE_PAID"] !== "1") throw new Error("--paid spends model credits: set HKN_AUTO_MODE_PAID=1");
if (flagsOn && !paid) throw new Error("--flags-on goes with --paid");
const MODE = paid ? (flagsOn ? "paid-flags-on" : "paid") : "dry-run";

// --flags-on needs feature-flag fetching, so a variable that turns it off is
// refused here, before any claude binary runs (claudeBinary() below already
// runs one, for --version). The check reads the inherited environment, before
// cleanEnv() strips anything: cleanEnv() would silently drop
// CLAUDE_CODE_DISABLE_FEATURE_FLAGS and CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC,
// so a caller who set them would get a run that differs from what they asked for.
if (flagsOn) {
  const conflicting = flagFetchOffVariables(process.env);
  if (conflicting.length > 0) {
    throw new Error(
      `--flags-on needs feature-flag fetching, but the environment sets ${conflicting.join(", ")}, which turns it off: unset ${conflicting.length === 1 ? "it" : "them"} and run again`,
    );
  }
}
// Loaded only past the refusal: node-pty is a native module that not every
// platform builds, and a refused run needs none of it.
const { createScreen, select, SETTLE_MS, sleep, spawnTui, until, walk } = await import("./pty.mjs");

// The user's own sign-in and config dir; no enclosing session's variables, no
// ANTHROPIC_* (so no base URL or key override: a direct connection).
const paidEnv = !paid ? undefined : flagsOn ? cleanEnv() : { ...cleanEnv(), CLAUDE_CODE_DISABLE_FEATURE_FLAGS: "1" };

const binary = claudeBinary();
const version = claudeVersion(binary);
const MODEL = "claude-haiku-5-5";
const PROMPT =
  "Make exactly two tool calls, one at a time. First run this Bash command: echo HKN-BASH-ORIGINAL . " +
  "After it returns, call the echo tool of the hkn_echo MCP server with text HKN-MCP-ORIGINAL. " +
  "If a call is denied, do not retry it. Then reply with the single word done.";
const LABELS = ["PreToolUse", "PostToolUse", "PostToolUseFailure", "PermissionRequest", "PermissionDenied", "Stop"];

const flat = (text) => text.replace(/\s+/g, "");
const rows = (path) =>
  existsSync(path)
    ? readFileSync(path, "utf8")
        .split("\n")
        .filter((line) => line.trim() !== "")
        .map((line) => JSON.parse(line))
    : [];
const sha = (path) => (existsSync(path) ? createHash("sha256").update(readFileSync(path)).digest("hex") : null);

// --- the scratch project -----------------------------------------------------
const root = mkdtempSync(join(scratchRoot(), `auto-mode-rewrite-${paid ? MODE : "dry"}-`));
const project = join(root, "project");
const tee = join(root, "captured");
for (const path of [project, tee, join(project, ".claude")]) mkdirSync(path, { recursive: true });
execSync("git init -q", { cwd: project });
const hookCommand = (label) => ({ type: "command", command: "node", args: [join(HERE, "hook.mjs"), tee, label], timeout: 30 });
writeFileSync(
  join(project, ".claude/settings.json"),
  JSON.stringify({ hooks: Object.fromEntries(LABELS.map((label) => [label, [{ hooks: [hookCommand(label)] }]])) }, null, 2),
);
const echoLog = join(root, "echo-calls.jsonl");
const mcpConfig = join(root, "mcp.json");
writeFileSync(
  mcpConfig,
  JSON.stringify({ mcpServers: { hkn_echo: { type: "stdio", command: "node", args: [join(HERE, "echo-server.mjs")], env: { HKN_ECHO_LOG: echoLog } } } }, null, 2),
);

// --- the session's environment -------------------------------------------------
let env;
let server;
let configFiles = [];
if (paid) {
  env = paidEnv;
  configFiles = [join(homedir(), ".claude.json"), join(homedir(), ".claude/settings.json")];
} else {
  const isolated = prepareRun(root, "config", {});
  server = await startModelPlayback("anthropic-messages", "rewrite", [
    { kind: "tool", toolName: "Bash", arguments: { command: "echo HKN-BASH-ORIGINAL", description: "echo" } },
    { kind: "tool", toolName: "mcp__hkn_echo__echo", arguments: { text: "HKN-MCP-ORIGINAL" } },
    { kind: "text", text: "done" },
  ]);
  env = probeEnv(server.baseUrl, isolated.configDir);
}
const before = Object.fromEntries(configFiles.map((path) => [path, sha(path)]));
const beforeJson = paid ? JSON.parse(readFileSync(configFiles[0], "utf8")) : null;

const argv = [
  "--model",
  paid ? MODEL : "hooknostic-playback",
  // The loopback model has no auto mode; there the two calls are pre-allowed.
  ...(paid ? ["--permission-mode", "auto"] : ["--allowedTools", "Bash", "mcp__hkn_echo__echo"]),
  "--setting-sources",
  "project",
  "--strict-mcp-config",
  "--mcp-config",
  mcpConfig,
];

// --- the drive ------------------------------------------------------------------
// Other Claude Code processes can rewrite ~/.claude.json's flag cache too, so
// they are counted before the session starts and after it exits.
const othersAtStart = paid ? claudeProcessCount() : 0;
const startedAt = Date.now();
const screen = createScreen();
const term = spawnTui(binary, argv, { cwd: project, env });
let exited = false;
term.onExit(() => {
  exited = true;
});
term.onData((data) => void screen.write(data));
const snapshots = {};
let promptSent = false;
let autoModeServerBeforePrompt;
let autoModeServerAfterTurn;
let statusLabels;
let exitedOnItsOwn = false;
let error;
// /status sends no model request. Only the one row is kept, and the labels for
// diagnosing a missing row; the rest of that screen shows account details.
const readAutoModeServer = async () => {
  term.write("/status");
  await sleep(SETTLE_MS * 2);
  term.write("\r");
  await sleep(4_000);
  const shown = screen.read();
  statusLabels = shown.split("\n").flatMap((line) => /^([A-Z][\w ()/-]{1,40}):/.exec(line.trim())?.[1] ?? []);
  term.write("\u001b");
  await sleep(1_500);
  return statusRow(shown, "Auto mode server");
};
try {
  if (paid) {
    // Only the folder-trust question is answered, by choosing its Yes option
    // (a folder with hooks defaults to "No, exit"); anything else stops here,
    // before a prompt has cost anything.
    const deadline = Date.now() + 60_000;
    let trusted = false;
    for (;;) {
      const current = flat(screen.read());
      if (!trusted && current.includes("Quicksafetycheck")) {
        await select(term, screen.read, "Yes,Itrustthisfolder");
        trusted = true;
        await sleep(2_000);
        continue;
      }
      if (/automodeon/i.test(current)) break;
      if (Date.now() > deadline) throw new Error("not in auto mode at the prompt (or an unknown dialog): stopped before the prompt");
      await sleep(500);
    }
  } else {
    await walk(term, screen.read);
  }
  await sleep(2_000);
  snapshots.ready = screen.read();
  if (flagsOn) {
    // The server-review guard. Necessary, not sufficient: see the header.
    autoModeServerBeforePrompt = await readAutoModeServer();
    if (autoModeServerBeforePrompt !== "Enabled") {
      term.write("/exit");
      await sleep(SETTLE_MS * 2);
      term.write("\r");
      await until(() => exited, 30_000);
      throw new Error(`/status Auto mode server reads ${JSON.stringify(autoModeServerBeforePrompt)}, not Enabled: stopped before the prompt`);
    }
  }
  term.write(PROMPT);
  await sleep(SETTLE_MS * 2);
  term.write("\r");
  promptSent = true;
  await until(() => rows(join(tee, "Stop.jsonl")).length > 0, 240_000);
  await sleep(3_000);
  snapshots.afterTurn = screen.read();
  term.write("/cost");
  await sleep(SETTLE_MS * 2);
  term.write("\r");
  await sleep(4_000);
  snapshots.cost = screen.read();
  // The cost view stays open until Esc closes it.
  term.write("\u001b");
  await sleep(1_500);
  // Disabled here would mean the session fell back to its own classifier
  // requests during the turn.
  if (flagsOn) autoModeServerAfterTurn = await readAutoModeServer();
  term.write("/exit");
  await sleep(SETTLE_MS * 2);
  term.write("\r");
  await until(() => exited, 30_000);
} catch (caught) {
  error = String(caught?.message ?? caught);
} finally {
  exitedOnItsOwn = exited;
  if (!exited) {
    try {
      term.kill();
    } catch {
      // already gone
    }
    await until(() => exited, 5_000);
  }
  await server?.close();
}
const endedAt = Date.now();
const othersAtEnd = paid ? claudeProcessCount() : 0;
snapshots.final = screen.read();
screen.dispose();

// --- what happened ----------------------------------------------------------------
const captured = Object.fromEntries(LABELS.map((label) => [label, rows(join(tee, `${label}.jsonl`))]));
const pre = captured.PreToolUse.map(({ received, emitted }) => ({ tool: received?.tool_name, input: received?.tool_input, rewrote: emitted?.hookSpecificOutput?.updatedInput ?? null }));
const post = captured.PostToolUse.map(({ received }) => ({ tool: received?.tool_name, input: received?.tool_input, response: received?.tool_response }));
const transcriptPath = [...LABELS.flatMap((label) => captured[label])].map(({ received }) => received?.transcript_path).find(Boolean);
const transcript = transcriptPath && existsSync(transcriptPath) ? rows(transcriptPath) : [];
// The transcript logs one entry per content block, each repeating its
// message's usage: count each message id once.
const usage = [
  ...new Map(
    transcript
      .filter((entry) => entry.type === "assistant" && entry.message?.usage)
      .map((entry) => [entry.message.id, { model: entry.message.model, ...entry.message.usage }]),
  ).values(),
];
const totals = usage.reduce(
  (sum, u) => ({
    input_tokens: sum.input_tokens + (u.input_tokens ?? 0),
    output_tokens: sum.output_tokens + (u.output_tokens ?? 0),
    cache_creation_input_tokens: sum.cache_creation_input_tokens + (u.cache_creation_input_tokens ?? 0),
    cache_read_input_tokens: sum.cache_read_input_tokens + (u.cache_read_input_tokens ?? 0),
  }),
  { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
);
const toolResults = transcript
  .flatMap((entry) => (entry.type === "user" && Array.isArray(entry.message?.content) ? entry.message.content : []))
  .filter((part) => part?.type === "tool_result")
  .map((part) => ({ tool_use_id: part.tool_use_id, is_error: part.is_error ?? false, content: part.content }));
const toolUses = transcript
  .flatMap((entry) => (entry.type === "assistant" && Array.isArray(entry.message?.content) ? entry.message.content : []))
  .filter((part) => part?.type === "tool_use")
  .map((part) => ({ id: part.id, name: part.name, input: part.input }));
const DENIAL = "a hook changed this call's input after auto mode reviewed it";

const after = Object.fromEntries(configFiles.map((path) => [path, sha(path)]));
let configChanges = null;
let featureFlags = null;
if (paid) {
  const afterJson = JSON.parse(readFileSync(configFiles[0], "utf8"));
  featureFlags = featureFlagRecord({ env, before: beforeJson, after: afterJson, startedAt, endedAt, othersAtStart, othersAtEnd });
  const keys = new Set([...Object.keys(beforeJson), ...Object.keys(afterJson)]);
  configChanges = {
    settingsJsonUnchanged: before[configFiles[1]] === after[configFiles[1]],
    // Key names only: values in this file can identify the account.
    claudeJsonTopLevelKeysChanged: [...keys].filter((key) => key !== "projects" && JSON.stringify(beforeJson[key]) !== JSON.stringify(afterJson[key])).sort(),
    claudeJsonProjectsAdded: Object.keys(afterJson.projects ?? {}).filter((key) => !(key in (beforeJson.projects ?? {}))).length,
    claudeJsonProjectsChanged: Object.keys(beforeJson.projects ?? {}).filter((key) => JSON.stringify(beforeJson.projects[key]) !== JSON.stringify(afterJson.projects?.[key])).length,
  };
}

const REMOVED = "ANTHROPIC_*, CLAUDE_* (except CLAUDE_CODE_GIT_BASH_PATH), CLAUDECODE, AI_AGENT, TRACEPARENT";
const billedModels = costModels(snapshots.cost ?? "");
const observation = {
  mode: MODE,
  version,
  binary,
  command: [binary.replace(/.*[\\/]/, ""), ...argv.map((arg) => (arg === mcpConfig ? "<scratch>/mcp.json" : arg))].join(" "),
  env: !paid
    ? "loopback"
    : flagsOn
      ? { CLAUDE_CODE_DISABLE_FEATURE_FLAGS: "unset", checkedUnset: FLAG_FETCH_OFF, removed: REMOVED }
      : { CLAUDE_CODE_DISABLE_FEATURE_FLAGS: "1", removed: REMOVED },
  // Fetching enabled (the environment), and only indirect evidence of a fetch (see flag-fetch.mjs).
  featureFlags,
  prompt: PROMPT,
  ...(flagsOn ? { autoModeServerBeforePrompt, autoModeServerAfterTurn, statusLabels } : {}),
  // A model besides the session's would be classifier requests billed on the
  // fallback path, if /cost counts them (not established).
  billedModels,
  otherBilledModels: billedModels.filter((model) => model !== argv[1]),
  promptSent,
  exitedOnItsOwn,
  ...(error ? { error } : {}),
  modeLine: (snapshots.ready ?? "").split("\n").filter((line) => /mode on|permissions on/i.test(line)).map((line) => line.trim()),
  preToolUse: pre,
  postToolUse: post,
  permissionDenied: captured.PermissionDenied.map(({ received }) => received),
  permissionRequest: captured.PermissionRequest.map(({ received }) => ({ tool: received?.tool_name, input: received?.tool_input })),
  postToolUseFailure: captured.PostToolUseFailure.map(({ received }) => received),
  mcpServerRan: rows(echoLog).map((row) => row.arguments),
  toolUses,
  toolResults,
  denialTextSeen: JSON.stringify(toolResults).includes(DENIAL) || JSON.stringify(captured).includes(DENIAL) || flat(snapshots.afterTurn ?? "").includes(flat(DENIAL)),
  usage,
  totals,
  configChanges,
};
// Kept locally first, unredacted, so a redaction refusal cannot lose a run.
// The run's own directory holds everything promote.mjs reads, screens
// included, so a promotion cannot pair this run's transcript with another
// run's screens.
writeFileSync(join(root, "summary.raw.json"), JSON.stringify(observation, null, 2), "utf8");
if (transcriptPath && existsSync(transcriptPath)) cpSync(transcriptPath, join(root, "transcript.jsonl"));
for (const [name, text] of Object.entries(snapshots)) writeFileSync(join(root, `screen-${name}.txt`), text, "utf8");
const dest = join(process.env["HKN_PROBE_OUT"] ?? join(HERE, "captured"), version, MODE);
mkdirSync(dest, { recursive: true });
try {
  writeJson(join(dest, "summary.json"), { harness: "claude", version, platform: process.platform, observation });
} catch (caught) {
  console.error(`summary not redactable (${caught.message}); the raw copy is ${join(root, "summary.raw.json")}`);
}
for (const [name, text] of Object.entries(snapshots)) {
  try {
    writeFileSync(join(dest, `screen-${name}.txt`), redact(text), "utf8");
  } catch {
    writeFileSync(join(dest, `screen-${name}.txt`), "(screen omitted: it holds a path the redaction cannot place)\n", "utf8");
  }
}
try {
  cpSync(tee, join(dest, "captured"), { recursive: true });
} catch {
  // diagnostics only
}
console.log(
  JSON.stringify(
    { promptSent, autoModeServerBeforePrompt, autoModeServerAfterTurn, featureFlags, otherBilledModels: observation.otherBilledModels, error, pre: pre.map((p) => `${p.tool}:${p.rewrote ? "rewrote" : "-"}`), post: post.map((p) => p.tool), denied: observation.permissionDenied.length, mcpRan: observation.mcpServerRan, denialTextSeen: observation.denialTextSeen, totals, configChanges },
    null,
    1,
  ),
);
// node-pty can leave a handle open on Windows after its child exits.
process.exit(0);
