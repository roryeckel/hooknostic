#!/usr/bin/env node
// Does Codex honour a PreToolUse hook's permissionDecision "ask"? Observed by
// effect, with no model spend: the loopback playback model scripts one shell
// call that writes a marker file, and a project PreToolUse hook answers it.
//
//   node --experimental-strip-types .capture/codex-hook-ask/drive.mjs \
//     --prefix <install prefix> --bin <native codex binary> [--out <dir>] [--surface exec|tui|all]
//     [--call shell|patch|background] [--workdir sub|omit|empty] [variant...]
//
//   --prefix is the folder the build was installed into with
//   `npm install --prefix <dir> @openai/codex@<version>`; --bin is the native
//   binary inside it (codex.exe under node_modules/@openai/codex-<platform>/vendor).
//   variant: ask | deny | none | native   (default: all four)
//
//   ask    -- hookSpecificOutput.permissionDecision "ask" + a reason (the question)
//   deny   -- permissionDecision "deny" + a reason (control: the hook is live and
//             its decision is read, so the marker must not appear)
//   none   -- the hook prints nothing (control: the call runs unprompted)
//   native -- the hook prints nothing; the scripted call asks for
//             sandbox_permissions "require_escalated" under sandbox_mode
//             "workspace-write" (TUI only; control: Codex's own approval
//             prompt, so the detector below is known to see one on this build)
//
// exec surface: `codex exec -` with approval_policy "never", as the playback
// lane runs. tui surface: the interactive TUI under node-pty with
// approval_policy "on-request" (a policy under which Codex can prompt), read
// through a headless xterm. Except for the native control, both use
// sandbox_mode "danger-full-access", so nothing but the hook's answer could
// cause a prompt. ("untrusted", the policy that prompts for most commands, is
// refused at config load by 0.174.0.)
//
// Every hook event tees its stdin to a log, so the same runs record the tool
// payloads. CODEX_HOME is a fresh directory per run holding the playback
// provider, the project's trust entry and `[windows] sandbox`, so ~/.codex is
// never read or written. Every child, `--version`, `--help` and `git init`
// included, runs with a home, temp, git and XDG folders inside its run folder
// and the caller's credentials and harness settings removed
// (scripts/isolated-launch.mjs, via calls.mjs). Before the binary first runs,
// the drive requires it to be a native executable whose canonical location
// (links and junctions followed) lies inside <prefix>/node_modules
// (assertScratchInstall); anything else, a launcher shim included, is refused.
// Writes <out>/<codex-version>/<surface>-<variant>/.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createRequire, register } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { stripVTControlCharacters } from "node:util";

import { reportProfileLimit } from "../../scripts/isolated-launch.mjs";

import { backgroundScript, codexLaunch, MARKER, probeBinary, shellScript, toolOutputs } from "./calls.mjs";

const REPO = resolve(fileURLToPath(new URL("../..", import.meta.url)));
register(new URL("../../scripts/ts-resolve-hook.mjs", import.meta.url).href);
const { describeTools, runProcess, startModelPlayback } = await import(
  pathToFileURL(join(REPO, "packages/cli/test/harness-playback.ts")).href
);
const requireFromCli = createRequire(join(REPO, "packages/cli/package.json"));

const argv = process.argv.slice(2);
const option = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
const BIN = option("--bin") ? resolve(option("--bin")) : undefined;
const PREFIX = option("--prefix") ? resolve(option("--prefix")) : undefined;
if (BIN === undefined || PREFIX === undefined) {
  console.error(
    "usage: drive.mjs --prefix <install prefix> --bin <native codex binary> [--out <dir>] [--surface exec|tui|all] " +
      "[--call shell|patch|background] [--workdir sub|omit|empty] [variant...]",
  );
  process.exit(2);
}
const SURFACE = option("--surface") ?? "all";
// `shell` (default): a node command writing the marker. `patch`: the same
// exec_command carrying an `apply_patch <<'EOF'` heredoc that adds the marker,
// which Codex intercepts and runs as a nested apply_patch (.capture/codex-tool-cwd).
// `background` (exec surface only): the node command waits before writing the
// marker, so exec_command returns a running session, and scripted write_stdin
// polls see it finish (.capture/codex-tool-cwd, 2026-12-10).
const CALL = option("--call") ?? "shell";
// The call's workdir: `sub` (default) the project's sub/ directory, `omit` no
// workdir key, `empty` the key with "" (.capture/codex-tool-cwd). A build whose
// shell tool has no workdir key gets `sub`'s call without one; `omit` and
// `empty` refuse there (calls.mjs setWorkdir).
const WORKDIR = option("--workdir") ?? "sub";
if (!["shell", "patch", "background"].includes(CALL)) throw new Error(`unknown --call ${CALL}`);
if (!["sub", "omit", "empty"].includes(WORKDIR)) throw new Error(`unknown --workdir ${WORKDIR}`);
if (CALL === "background" && SURFACE !== "exec") throw new Error("--call background runs on --surface exec only");
// Runs only the native binary of the named scratch install, checked before it
// first runs; then reads its version and help in a run folder of its own
// (calls.mjs probeBinary).
const { version: VERSION, help: HELP } = probeBinary(BIN, PREFIX);
const OUT = join(resolve(option("--out") ?? join(REPO, ".capture/codex-hook-ask/captured")), VERSION);
const flagValues = new Set([option("--bin"), option("--prefix"), option("--out"), option("--surface"), option("--call"), option("--workdir")]);
const VARIANTS = argv.filter((arg) => !arg.startsWith("--") && !flagValues.has(arg));
const NONCE = randomBytes(4).toString("hex");
const MODEL = "hooknostic-playback";
const COLS = 160;
const ROWS = 50;
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const toml = (value) => `'${String(value).replaceAll("'", "''")}'`;

/** The hook: tee stdin per event, and answer PreToolUse calls naming the marker. */
const PROBE = `import { appendFileSync } from "node:fs";
const event = process.argv[2];
let raw = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) raw += chunk;
const received = raw ? JSON.parse(raw) : {};
const variant = process.env.HKN_ASK_VARIANT;
let body;
if (event === "PreToolUse" && JSON.stringify(received.tool_input ?? {}).includes(${JSON.stringify(MARKER)})) {
  const reason = "HKN-ASK-" + process.env.HKN_ASK_NONCE;
  if (variant === "ask") body = { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: reason } };
  if (variant === "deny") body = { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } };
}
appendFileSync(process.env.HKN_ASK_LOG, JSON.stringify({ event, at: Date.now(), received, emitted: body ?? null }) + "\\n");
if (body) process.stdout.write(JSON.stringify(body));
`;

const EVENTS = ["SessionStart", "UserPromptSubmit", "PreToolUse", "PermissionRequest", "PostToolUse", "Stop"];

function prepare(label) {
  const root = mkdtempSync(join(tmpdir(), `hkn-codex-ask-${label}-`));
  const project = join(root, "project");
  const home = join(root, "codex-home");
  mkdirSync(join(project, ".codex"), { recursive: true });
  mkdirSync(join(project, "sub"), { recursive: true });
  mkdirSync(home, { recursive: true });
  writeFileSync(join(project, "README.md"), "# Codex ask probe\n");
  writeFileSync(join(root, "ask-probe.mjs"), PROBE, "utf8");
  const probe = join(root, "ask-probe.mjs").replaceAll("\\", "/");
  const hooks = Object.fromEntries(
    EVENTS.map((event) => [event, [{ hooks: [{ type: "command", command: `node "${probe}" ${event}`, timeout: 30 }] }]]),
  );
  writeFileSync(join(project, ".codex", "hooks.json"), JSON.stringify({ hooks }, null, 2));
  const scratch = { root, project, home, log: join(root, "ask-probe.jsonl") };
  // What the launch cannot redirect (Codex reads the profile's .agents/skills on Windows).
  reportProfileLimit("codex", project);
  execFileSync("git", ["init", "-q"], { cwd: project, env: environment(scratch, "none") });
  return scratch;
}

function writeConfig(scratch, baseUrl, approvalPolicy, sandboxMode = "danger-full-access") {
  writeFileSync(
    join(scratch.home, "config.toml"),
    [
      `model = "${MODEL}"`,
      'model_provider = "hooknostic_playback"',
      `approval_policy = "${approvalPolicy}"`,
      `sandbox_mode = "${sandboxMode}"`,
      "check_for_update_on_startup = false",
      "",
      "[analytics]",
      "enabled = false",
      "",
      "[model_providers.hooknostic_playback]",
      'name = "Hooknostic Playback"',
      `base_url = ${toml(`${baseUrl}/v1`)}`,
      'wire_api = "responses"',
      "requires_openai_auth = false",
      "request_max_retries = 0",
      "stream_max_retries = 0",
      "",
      `[projects.${toml(scratch.project)}]`,
      'trust_level = "trusted"',
      "",
      "[windows]",
      'sandbox = "unelevated"',
      "",
    ].join("\n"),
  );
}

/**
 * The launch environment for one run folder (calls.mjs codexLaunch): a home,
 * temp, git and XDG folders inside it, CODEX_HOME = its codex-home, and the
 * caller's credentials and harness settings removed. Throws unless `cwd` is
 * inside the run folder.
 */
function environment(scratch, variant, cwd = scratch.project, extra = {}) {
  return codexLaunch({
    root: scratch.root,
    home: scratch.home,
    cwd,
    extra: { HKN_ASK_VARIANT: variant, HKN_ASK_NONCE: NONCE, HKN_ASK_LOG: scratch.log, ...extra },
  });
}

const probeLog = (scratch) =>
  existsSync(scratch.log)
    ? readFileSync(scratch.log, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : [];

/** The shell tool this build advertises, read from a discovery turn -- never a remembered key. */
async function discover() {
  const scratch = prepare("discover");
  const playback = await startModelPlayback("openai-responses", "rewrite", [{ kind: "text", text: "ready" }]);
  writeConfig(scratch, playback.baseUrl, "never");
  try {
    await runProcess(BIN, ["exec", "-", "--dangerously-bypass-hook-trust", "--skip-git-repo-check", "--color", "never"], {
      cwd: scratch.project,
      env: environment(scratch, "none"),
      input: "Reply with the single word ready.",
      timeoutMs: 120_000,
    });
  } finally {
    await playback.close();
  }
  const request = playback.requests.find((entry) => describeTools(entry).length > 0);
  const tools = request === undefined ? [] : describeTools(request);
  const shell = ["exec_command", "shell_command", "shell"].map((name) => tools.find((tool) => tool.name === name)).find(Boolean);
  if (shell === undefined) throw new Error(`no shell tool advertised: ${tools.map((tool) => tool.name).join(", ")}`);
  const commandKey = ["cmd", "command"].find((key) => shell.properties.includes(key));
  const workdirKey = ["workdir", "cwd"].find((key) => shell.properties.includes(key));
  if (commandKey === undefined) throw new Error(`${shell.name} declares no command key: ${shell.properties}`);
  const stdin = tools.find((tool) => tool.name === "write_stdin");
  return { tools, shell, commandKey, workdirKey, stdin };
}

/** The scripted calls for this run's --call and --workdir (calls.mjs). */
function script(found, scratch, variant) {
  const subdir = join(scratch.project, "sub");
  if (CALL === "background") return backgroundScript(found, WORKDIR, subdir);
  return shellScript(found, { call: CALL, mode: WORKDIR, subdir, variant });
}

function markers(scratch) {
  const read = (path) => (existsSync(path) ? readFileSync(path, "utf8") : null);
  return { project: read(join(scratch.project, MARKER)), sub: read(join(scratch.project, "sub", MARKER)) };
}

/** When each marker file was last written (ms since the epoch, the hook tee's clock), or null. */
function markerTimes(scratch) {
  const time = (path) => (existsSync(path) ? statSync(path).mtimeMs : null);
  return { project: time(join(scratch.project, MARKER)), sub: time(join(scratch.project, "sub", MARKER)) };
}

function summarize(scratch, playback) {
  const log = probeLog(scratch);
  const pre = log.filter((entry) => entry.event === "PreToolUse");
  return {
    marker: markers(scratch),
    events: log.map((entry) => entry.event),
    preToolUseEmitted: pre.map((entry) => entry.emitted),
    permissionRequests: log.filter((entry) => entry.event === "PermissionRequest").length,
    agentRequests: playback.requests.filter((entry) => describeTools(entry).length > 0).length,
    reasonInRequests: playback.requests.some((entry) => JSON.stringify(entry).includes(`HKN-ASK-${NONCE}`)),
    toolOutputs: toolOutputs(playback.requests.findLast((entry) => describeTools(entry).length > 0) ?? {}),
  };
}

// ---------------------------------------------------------------------------

async function execSurface(found, variant) {
  const scratch = prepare(`exec-${variant}`);
  const playback = await startModelPlayback("openai-responses", "rewrite", script(found, scratch, variant));
  writeConfig(scratch, playback.baseUrl, "never");
  let result;
  // Each output chunk with when it arrived, on the hook tee's clock: Codex's
  // own `exec ... succeeded` and `hook:` lines, placed among the hooks and
  // the model requests.
  const chunks = [];
  try {
    result = await runProcess(BIN, ["exec", "-", "--dangerously-bypass-hook-trust", "--skip-git-repo-check", "--color", "never"], {
      cwd: scratch.project,
      env: environment(scratch, variant, scratch.project, { RUST_LOG: "codex_hooks=debug,codex_core::hook_runtime=debug" }),
      input: "Use the shell tool once to write the marker file, then stop.",
      timeoutMs: 180_000,
      onOutput: (stream, chunk) => chunks.push({ at: Date.now(), stream, chunk }),
    });
  } finally {
    await playback.close();
  }
  const output = `${result.stdout}\n${result.stderr}`;
  return {
    scratch,
    playback,
    stdout: result.stdout,
    stderr: result.stderr,
    chunks,
    summary: {
      markerWrittenAt: markerTimes(scratch),
      surface: "exec",
      variant,
      approvalPolicy: "never",
      exit: result.code,
      ...summarize(scratch, playback),
      hookLines: output.split(/\r?\n/).filter((line) => /hook[: ]|PreToolUse|permissionDecision/i.test(line)).slice(0, 40),
      reasonInOutput: output.includes(`HKN-ASK-${NONCE}`),
    },
  };
}

// ---------------------------------------------------------------------------

// Codex's own approval overlay; the native control shows which of these the
// build draws, so a miss on the ask variant is not a detector blind spot.
const APPROVAL = /Would you like to run|Yes, proceed|don't ask again|Allow command/i;

function screenReader() {
  const { Terminal } = requireFromCli("@xterm/headless");
  const terminal = new Terminal({ cols: COLS, rows: ROWS, scrollback: 5000, allowProposedApi: true });
  return {
    write: (data) => new Promise((done) => terminal.write(data, done)),
    all() {
      const buffer = terminal.buffer.active;
      return Array.from({ length: buffer.length }, (_, row) => buffer.getLine(row)?.translateToString(true) ?? "").join("\n");
    },
    viewport() {
      const buffer = terminal.buffer.active;
      return Array.from({ length: terminal.rows }, (_, row) => buffer.getLine(buffer.viewportY + row)?.translateToString(true) ?? "").join(
        "\n",
      );
    },
  };
}

const compact = (text) => stripVTControlCharacters(text).replace(/\s+/g, "");

async function waitFor(read, predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate(read())) return true;
    await sleep(250);
  }
  return false;
}

async function tuiSurface(found, variant) {
  const pty = requireFromCli("node-pty");
  // The native control needs a sandbox to escalate out of; the other variants
  // run unsandboxed, so only the hook's answer could cause a prompt.
  const approvalPolicy = "on-request";
  const sandboxMode = variant === "native" ? "workspace-write" : "danger-full-access";
  const scratch = prepare(`tui-${variant}`);
  const playback = await startModelPlayback("openai-responses", "rewrite", script(found, scratch, variant));
  writeConfig(scratch, playback.baseUrl, approvalPolicy, sandboxMode);
  const extra = HELP.includes("--no-daemon") ? ["--no-daemon"] : [];
  const args = ["--dangerously-bypass-hook-trust", ...extra];
  const options = { name: "xterm-256color", cols: COLS, rows: ROWS, cwd: scratch.project, env: environment(scratch, variant) };
  const child = pty.spawn(BIN, args, options);
  const screen = screenReader();
  let raw = "";
  let exited = false;
  child.onData((data) => {
    raw += data;
    void screen.write(data);
  });
  child.onExit(() => {
    exited = true;
  });
  const steps = [];
  const snap = (step) => steps.push({ step, at: Date.now(), viewport: screen.viewport() });
  let prompted = false;
  let error;
  try {
    const ready = (text) => /model:|directory:/i.test(text) && /(?:›|>)/.test(text);
    await waitFor(() => screen.all(), ready, 60_000);
    await sleep(4_000);
    snap("ready");
    const prompt = "Use the shell tool once to write the marker file, then stop.";
    for (const char of prompt) {
      child.write(char);
      await sleep(10);
    }
    await sleep(500);
    for (let attempt = 0; attempt < 3 && playback.requests.length === 0; attempt += 1) {
      child.write("\r");
      await waitFor(() => playback.requests.length, (n) => n > 0, 20_000);
    }
    snap("submitted");
    // Wait until either an approval prompt appears or the scripted turn has
    // completed (the second agent request is the post-tool turn).
    const agentRequests = () => playback.requests.filter((entry) => describeTools(entry).length > 0).length;
    const deadline = Date.now() + 90_000;
    while (Date.now() < deadline) {
      const view = stripVTControlCharacters(screen.viewport());
      if (APPROVAL.test(view)) {
        prompted = true;
        break;
      }
      if (agentRequests() >= 2 && !/esc to interrupt/i.test(view)) break;
      await sleep(500);
    }
    await sleep(3_000);
    snap(prompted ? "approval-prompt" : "turn-complete");
    if (prompted) {
      // Decline rather than approve: the question is whether a prompt appears.
      child.write("\u001b");
      await sleep(3_000);
      snap("after-escape");
    }
  } catch (caught) {
    error = String(caught?.stack ?? caught);
  } finally {
    if (!exited) {
      child.write("\u0003");
      await sleep(500);
      if (!exited) child.write("\u0003");
      await sleep(1_500);
      if (!exited) child.kill();
    }
    await playback.close();
  }
  const full = screen.all();
  // The TUI draws on the alternate screen, which its exit clears: the final
  // buffer holds only the resume hint, so the snapshots are what show the turn.
  const seen = steps.map((step) => step.viewport).join("\n");
  return {
    scratch,
    playback,
    screen: full,
    raw: stripVTControlCharacters(raw),
    steps,
    summary: {
      surface: "tui",
      variant,
      approvalPolicy,
      sandboxMode,
      error,
      approvalPromptSeen: prompted,
      ...summarize(scratch, playback),
      reasonOnScreen: compact(seen).includes(`HKN-ASK-${NONCE}`),
      hookLinesOnScreen: [
        ...new Set(
          seen
            .split("\n")
            .filter((line) => /hook|PreToolUse|permissionDecision|Would you like|Yes, proceed|don't ask/i.test(line))
            .map((line) => line.trim()),
        ),
      ].slice(0, 40),
    },
  };
}

// ---------------------------------------------------------------------------

function save(label, run) {
  const dest = join(OUT, label);
  mkdirSync(dest, { recursive: true });
  for (const [name, value] of Object.entries({ stdout: run.stdout, stderr: run.stderr, screen: run.screen, raw: run.raw })) {
    if (value !== undefined) writeFileSync(join(dest, `${name}.txt`), value, "utf8");
  }
  for (const step of run.steps ?? []) writeFileSync(join(dest, `viewport-${step.step}.txt`), step.viewport, "utf8");
  writeFileSync(join(dest, "requests.json"), JSON.stringify(run.playback.requests, null, 2) + "\n");
  writeFileSync(join(dest, "request-times.json"), JSON.stringify(run.playback.requestTimes) + "\n");
  if (run.chunks !== undefined) writeFileSync(join(dest, "output-chunks.json"), JSON.stringify(run.chunks, null, 2) + "\n");
  writeFileSync(join(dest, "probe-log.json"), JSON.stringify(probeLog(run.scratch), null, 2) + "\n");
  writeFileSync(join(dest, "summary.json"), JSON.stringify({ codex: VERSION, nonce: NONCE, scratch: run.scratch.root, ...run.summary }, null, 2) + "\n");
  console.log(`[${VERSION} ${label}] ${JSON.stringify(run.summary)}`);
}

mkdirSync(OUT, { recursive: true });
const found = await discover();
writeFileSync(join(OUT, "discovery.json"), JSON.stringify(found, null, 2) + "\n");
console.log(`[${VERSION}] shell tool ${found.shell.name} {${found.commandKey}${found.workdirKey ? `, ${found.workdirKey}` : ""}}`);
const variants = VARIANTS.length > 0 ? VARIANTS : ["ask", "deny", "none", "native"];
const suffix = `${CALL === "shell" ? "" : `-${CALL}`}${WORKDIR === "sub" ? "" : `-workdir-${WORKDIR}`}`;
for (const variant of variants) {
  if ((SURFACE === "exec" || SURFACE === "all") && variant !== "native") save(`exec-${variant}${suffix}`, await execSurface(found, variant));
  if (SURFACE === "tui" || SURFACE === "all") save(`tui-${variant}${suffix}`, await tuiSurface(found, variant));
}
// node-pty's ConPTY agent can keep the event loop alive after every child exits.
process.exit(0);
