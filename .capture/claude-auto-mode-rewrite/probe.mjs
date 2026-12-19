#!/usr/bin/env node
// Does auto mode deny a call whose input a PreToolUse hook rewrote with a bare
// updatedInput, for a tool outside the documented exemptions, while a
// documented-exempt Bash rewrite runs? See README.md.
//
//   node --experimental-strip-types .capture/claude-auto-mode-rewrite/probe.mjs \
//     [--scratch <dir>] --dry-run --claude <absolute path> --claude-version <x.y.z>
//   HKN_CLAUDE_OAUTH_TOKEN=<from `claude setup-token`> node --experimental-strip-types \
//     .capture/claude-auto-mode-rewrite/probe.mjs [--scratch <dir>] --paid --spend-model-credits \
//     [--flags-on] --claude <absolute path> --claude-version <x.y.z>
//
// --dry-run: the loopback playback model, scripted to make the two calls, with
//   both tools pre-allowed (auto mode is not available to it). Exercises the
//   hooks, the MCP server and the drive; no credentials, no spend.
// --paid --spend-model-credits: ONE interactive session against the real API
//   (Haiku 5.5, project settings only, strict MCP config, auto mode). Its only
//   login is HKN_CLAUDE_OAUTH_TOKEN, handed to Claude Code's own launch alone
//   as CLAUDE_CODE_OAUTH_TOKEN, over the pty host's IPC channel (privateEnv):
//   the host's environment, and whatever else the host or node-pty starts,
//   never holds it. Its home, temp folder and CLAUDE_CONFIG_DIR are scratch
//   folders, so it reads nothing else from the real account. Without
//   --flags-on it sets CLAUDE_CODE_DISABLE_FEATURE_FLAGS=1 (so the server
//   reviews, with no fallback classifier); with it, fetching stays enabled.
//
// Before anything else loads, preflight.mjs refuses: under CI or a test
// runner; inside an agent session (AGENT_MARKERS); when stdin or stdout is
// not a terminal; --paid without --spend-model-credits or without the token;
// --flags-on with any variable that turns flag fetching off; a scratch folder
// in the checkout, the real ~/.claude or holding the real home; a binary not
// named by absolute path or a version not given. The binary's --version must
// then report the pinned version, or the run stops before its project exists.
//
// Every child starts through the launcher of .capture/claude-hook-outputs
// (launch.mjs): `--version` and `git init` with credentials, credential
// selectors, Git, XDG, Node and proxy variables gone, NODE_V8_COVERAGE="",
// DISABLE_AUTOUPDATER=1, a scratch home and a scratch working folder. The
// session's terminal is opened by the shared pty host (scripts/pty-host.mjs,
// with its macOS spawn-helper check), in the session's own checked
// environment and the scratch project.
//
// Before the prompt, a --flags-on run reads the "Auto mode server" row of
// /status and stops, with no model request, unless it reads Enabled. Enabled
// is necessary, not sufficient: it also reads Enabled with fetching off, and
// it does not rule out a later fall-back to Claude Code's own billed
// classifier requests. So after the turn the probe reads the row again and
// lists the models /cost bills.
//
// The real home's Claude files (~/.claude's top level, ~/.claude.json) and the
// native install (~/.local/bin's launcher, ~/.local/share/claude/versions) are
// listed before and after, with the pinned binary's hash, and what changed is
// recorded, writer unknown.
//
// Writes the run's records, screens included, to its own folder in the
// scratch folder; promote.mjs reads them there. Every record the runner owns
// is redacted at its first write: its own (the token replaced exactly), the
// hook's and the MCP server's (by the token's digest; redact-secret.mjs).
// Claude Code's own files under the scratch CLAUDE_CONFIG_DIR, its
// transcript included, are not the runner's and are not redacted: the
// scratch folder holds a credential until it is deleted.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { namesHolding, paidEnvironment, preflight, readToken, SESSION_TOKEN_NAME, TOKEN_VARIABLE } from "./preflight.mjs";

const plan = preflight({
  argv: process.argv.slice(2),
  env: process.env,
  terminal: { stdin: process.stdin.isTTY === true, stdout: process.stdout.isTTY === true },
});

// Loaded only past the refusals: the launcher, the pty host, the playback
// harness and the terminal reader. A refused run loads and starts none of them.
const { compareListings, createLauncher, listRealHome } = await import("../claude-hook-outputs/launch.mjs");
const { assertPathInside, LOOPBACK_API_KEY } = await import("../claude-hook-outputs/environment.mjs");
const { startModelPlayback } = await import("../claude-hook-outputs/common.mjs");
const { createScreen, SETTLE_MS, sleep, until, walk } = await import("../claude-hook-outputs/pty.mjs");
const { createLogicalScreen, writeScreenCaptures } = await import("./screen-capture.mjs");
const { startPtyHost } = await import("../../scripts/pty-process.mjs");
const { costModels, featureFlagRecord, FLAG_FETCH_OFF, statusRow } = await import("./flag-fetch.mjs");
const { digestArgs, exactRedactor, readDigestArgs } = await import("./redact-secret.mjs");
const { verifyBinary } = await import("./binary.mjs");

const HERE = resolve(fileURLToPath(new URL(".", import.meta.url)));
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
const token = plan.paid ? readToken(process.env) : undefined;
/** The runner's own redaction, applied to everything it writes, at the first write. */
const scrub = exactRedactor(token);
/** What the hook and the MCP server are told to redact: the token's digest and length, never the token. */
const redactArgs = token === undefined ? [] : digestArgs(token);

// --- the folders and the launcher ------------------------------------------------
mkdirSync(plan.scratch, { recursive: true });
const launcher = createLauncher(plan.scratch);
// preflight refused the token's value under any other name; the environment
// every child starts from is checked again here, before the first child.
if (token !== undefined && namesHolding(launcher.env, token).length > 0) {
  throw new Error(`the children's environment holds the token's value under ${namesHolding(launcher.env, token).join(", ")}: stopped before any child`);
}
const version = verifyBinary(launcher, plan.claude, plan.claudeVersion);

const root = mkdtempSync(join(plan.scratch, `auto-mode-rewrite-${plan.mode}-`));
assertPathInside(root, "the run's folder", plan.scratch);
const project = join(root, "project");
const tee = join(root, "captured");
const configDir = join(root, "claude-config");
for (const path of [project, tee, join(project, ".claude"), configDir]) mkdirSync(path, { recursive: true });
launcher.exec("git", ["init", "-q", "--initial-branch=master"], { cwd: project, env: launcher.env });
const hookCommand = (label) => ({ type: "command", command: "node", args: [join(HERE, "hook.mjs"), tee, label, ...redactArgs], timeout: 30 });
writeFileSync(
  join(project, ".claude/settings.json"),
  JSON.stringify({ hooks: Object.fromEntries(LABELS.map((label) => [label, [{ hooks: [hookCommand(label)] }]])) }, null, 2),
);
const echoLog = join(root, "echo-calls.jsonl");
const mcpConfig = join(root, "mcp.json");
writeFileSync(
  mcpConfig,
  JSON.stringify({ mcpServers: { hkn_echo: { type: "stdio", command: "node", args: [join(HERE, "echo-server.mjs"), ...redactArgs], env: { HKN_ECHO_LOG: echoLog } } } }, null, 2),
);
// The session's config starts with onboarding done and no flag cache. A paid
// session's login is the token; a dry run's is the loopback key, approved.
writeFileSync(
  join(configDir, ".claude.json"),
  JSON.stringify(plan.paid ? { hasCompletedOnboarding: true } : { hasCompletedOnboarding: true, customApiKeyResponses: { approved: [LOOPBACK_API_KEY], rejected: [] } }),
);

// --- the session's environment -------------------------------------------------
// `env` is what the pty host and everything it starts get: no credential.
// A paid run's token is in `privateEnv`, which the host merges into Claude
// Code's own launch alone (scripts/pty-host.mjs).
let env;
let privateEnv;
let server;
if (plan.paid) {
  ({ env, privateEnv } = paidEnvironment(launcher.env, { token, configDir, flagsOn: plan.flagsOn, scratch: plan.scratch }));
} else {
  server = await startModelPlayback("anthropic-messages", "rewrite", [
    { kind: "tool", toolName: "Bash", arguments: { command: "echo HKN-BASH-ORIGINAL", description: "echo" } },
    { kind: "tool", toolName: "mcp__hkn_echo__echo", arguments: { text: "HKN-MCP-ORIGINAL" } },
    { kind: "text", text: "done" },
  ]);
  env = launcher.claudeEnv(server.baseUrl, configDir);
}

const argv = [
  "--model",
  plan.paid ? MODEL : "hooknostic-playback",
  // The loopback model has no auto mode; there the two calls are pre-allowed.
  ...(plan.paid ? ["--permission-mode", "auto"] : ["--allowedTools", "Bash", "mcp__hkn_echo__echo"]),
  "--setting-sources",
  "project",
  "--strict-mcp-config",
  "--mcp-config",
  mcpConfig,
];

// --- the real home, before ---------------------------------------------------------
const realHome = homedir();
/** listRealHome, plus the native install: the PATH launcher and each installed version. */
function listRealInstall() {
  const listing = listRealHome(realHome);
  const add = (path) => {
    try {
      const stat = lstatSync(path);
      listing.set(path, { size: stat.size, mtimeMs: stat.mtimeMs });
    } catch {
      listing.set(path, null);
    }
  };
  for (const name of ["claude", "claude.exe"]) add(join(realHome, ".local", "bin", name));
  const versions = join(realHome, ".local", "share", "claude", "versions");
  add(versions);
  let names = [];
  try {
    names = readdirSync(versions);
  } catch {
    // no version store
  }
  for (const name of names) add(join(versions, name));
  return listing;
}
const realBefore = listRealInstall();
const binaryBefore = sha(plan.claude);
const configBefore = JSON.parse(readFileSync(join(configDir, ".claude.json"), "utf8"));

// --- the drive ------------------------------------------------------------------
const startedAt = Date.now();
const screen = createScreen();
// What is written to disk is read from this one, soft wraps joined (screen-capture.mjs).
const logical = createLogicalScreen();
assertPathInside(project, "the session's working folder", plan.scratch);
const term = plan.paid
  ? startPtyHost(plan.claude, argv, { env: launcher.check(env), privateEnv, cwd: project })
  : launcher.spawnPty(plan.claude, argv, { env, cwd: project });
let exited = false;
term.onExit(() => {
  exited = true;
});
term.onData((data) => {
  void screen.write(data);
  void logical.write(data);
});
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
  // Logical lines: a wrapped value in a row is read, and redacted, whole.
  const shown = logical.readLogical();
  statusLabels = shown.split("\n").flatMap((line) => /^([A-Z][\w ()/-]{1,40}):/.exec(line.trim())?.[1] ?? []);
  term.write("\u001b");
  await sleep(1_500);
  return statusRow(shown, "Auto mode server");
};
try {
  // The first-run dialogs of a fresh config (folder trust included); the login
  // screen, or any dialog the walk does not know, stops the run here, before a
  // prompt has cost anything.
  await walk(term, screen.read);
  if (plan.paid) {
    const deadline = Date.now() + 30_000;
    while (!/automodeon/i.test(flat(screen.read()))) {
      if (Date.now() > deadline) throw new Error("not in auto mode at the prompt: stopped before the prompt");
      await sleep(500);
    }
  }
  await sleep(2_000);
  snapshots.ready = logical.readLogical();
  if (plan.flagsOn) {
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
  snapshots.afterTurn = logical.readLogical();
  term.write("/cost");
  await sleep(SETTLE_MS * 2);
  term.write("\r");
  await sleep(4_000);
  snapshots.cost = logical.readLogical();
  // The cost view stays open until Esc closes it.
  term.write("\u001b");
  await sleep(1_500);
  // Disabled here would mean the session fell back to its own classifier
  // requests during the turn.
  if (plan.flagsOn) autoModeServerAfterTurn = await readAutoModeServer();
  term.write("/exit");
  await sleep(SETTLE_MS * 2);
  term.write("\r");
  await until(() => exited, 30_000);
} catch (caught) {
  error = String(caught?.message ?? caught);
} finally {
  exitedOnItsOwn = exited;
  if (!exited) {
    term.kill();
    await until(() => exited, 10_000);
  }
  await server?.close();
}
const endedAt = Date.now();
snapshots.final = logical.readLogical();
screen.dispose();
logical.dispose();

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

const configPath = join(configDir, ".claude.json");
const configAfter = existsSync(configPath) ? JSON.parse(readFileSync(configPath, "utf8")) : null;
const realHomeChanges = compareListings(realBefore, listRealInstall());
const REMOVED =
  "credentials and their selectors, CLAUDECODE, AI_AGENT, TRACEPARENT, CLAUDE_* (but CLAUDE_CODE_GIT_BASH_PATH), GIT_*, XDG_*, NODE_* preloads and paths, proxies (the launcher of .capture/claude-hook-outputs)";
const billedModels = costModels(snapshots.cost ?? "");
const observation = {
  mode: plan.mode,
  version,
  // The token's digest and length (never the token), so promotion redacts the
  // run's entry once more (promote-run.mjs).
  redaction: token === undefined ? null : readDigestArgs(redactArgs).target,
  binary: plan.claude,
  command: [basename(plan.claude), ...argv.map((arg) => (arg === mcpConfig ? "<scratch>/mcp.json" : arg))].join(" "),
  env: !plan.paid
    ? "loopback"
    : {
        login: `${SESSION_TOKEN_NAME} from ${TOKEN_VARIABLE} (value never written)`,
        CLAUDE_CODE_DISABLE_FEATURE_FLAGS: plan.flagsOn ? "unset" : "1",
        ...(plan.flagsOn ? { checkedUnset: FLAG_FETCH_OFF } : {}),
        home: "scratch (HOME, USERPROFILE, APPDATA, LOCALAPPDATA, TEMP, TMP, TMPDIR)",
        configDir: "scratch, seeded { hasCompletedOnboarding: true }, no flag cache",
        set: "DISABLE_AUTOUPDATER=1, GIT_CONFIG_NOSYSTEM=1, NODE_V8_COVERAGE=\"\"",
        removed: REMOVED,
      },
  featureFlags: plan.paid ? featureFlagRecord({ env, before: configBefore, after: configAfter, startedAt, endedAt }) : null,
  prompt: PROMPT,
  ...(plan.flagsOn ? { autoModeServerBeforePrompt, autoModeServerAfterTurn, statusLabels } : {}),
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
  // The real account's Claude files and native install: what changed between
  // the listings before and after the session (path, size, modification time),
  // writer unknown: another Claude Code session on the host may have written it.
  realHomeChanges,
  pinnedBinaryUnchanged: sha(plan.claude) === binaryBefore,
};
// The run's own folder holds everything promote.mjs reads, screens included,
// so a promotion cannot pair this run's transcript with another run's screens.
writeFileSync(join(root, "summary.raw.json"), scrub(JSON.stringify(observation, null, 2)), "utf8");
if (transcriptPath && existsSync(transcriptPath)) writeFileSync(join(root, "transcript.jsonl"), scrub(readFileSync(transcriptPath, "utf8")), "utf8");
writeScreenCaptures(root, snapshots, scrub);
console.log(
  scrub(
    JSON.stringify(
      {
        run: root,
        promptSent,
        autoModeServerBeforePrompt,
        autoModeServerAfterTurn,
        featureFlags: observation.featureFlags,
        otherBilledModels: observation.otherBilledModels,
        error,
        pre: pre.map((p) => `${p.tool}:${p.rewrote ? "rewrote" : "-"}`),
        post: post.map((p) => p.tool),
        denied: observation.permissionDenied.length,
        mcpRan: observation.mcpServerRan,
        denialTextSeen: observation.denialTextSeen,
        totals,
        realHomeChanges: realHomeChanges.length,
        pinnedBinaryUnchanged: observation.pinnedBinaryUnchanged,
      },
      null,
      1,
    ),
  ),
);
// The pty host may keep a handle open briefly after its terminal exits.
process.exit(0);
