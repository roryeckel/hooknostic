#!/usr/bin/env node
// Stop / SubagentStop systemMessage probe for Codex CLI, with no model spend:
// does a stop hook's systemMessage reach the USER, and does it stay out of
// every model request? The stop-time companion of .capture/codex-session-start.
//
//   HOOKNOSTIC_CODEX_BIN=<codex.exe> node --experimental-strip-types \
//     .capture/codex-stop-notice/drive.mjs [--surface exec|tui|subagent|tui-subagent|all] [variant...]
//   variant: notify | invalid   (default: both)
//
// A Stop hook (and a SubagentStop hook) in a trusted scratch project answers
// with the variant's body; every string carries a per-run nonce and the event.
// The model is the loopback playback server.
//
// exec: `codex exec`, with the default human-readable output and with --json.
// tui: the interactive TUI under node-pty, read through a headless xterm
// screen; two prompts, so the second request shows whether the first turn's
// notice joined the history.
// subagent: `codex exec` with a scripted spawn_agent call, to see whether the
// child's SubagentStop reaches the hook at all.
//
// CODEX_HOME is a fresh directory per run holding its own trust entry and
// `[windows] sandbox`, so nothing reads or writes ~/.codex. Writes
// .capture/codex-stop-notice/captured/<codex-version>/<variant>/ (git-ignored).
import { execFileSync, execSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire, register } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { stripVTControlCharacters } from "node:util";

const REPO = resolve(fileURLToPath(new URL("../..", import.meta.url)));
register(new URL("../../scripts/ts-resolve-hook.mjs", import.meta.url).href);
const { runProcess, startModelPlayback } = await import(
  pathToFileURL(join(REPO, "packages/cli/test/harness-playback.ts")).href
);
const requireFromCli = createRequire(join(REPO, "packages/cli/package.json"));
const pty = requireFromCli("node-pty");
const { Terminal } = requireFromCli("@xterm/headless");

const NONCE = randomBytes(4).toString("hex");
const NOTICE = `HKN-NOTICE-${NONCE}`;
const MODEL = "hooknostic-playback";
const COLS = 160;
const ROWS = 50;
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/** Inherited settings the probe must not hand Codex or its hooks (case-insensitive, as Windows matches names). */
const STRIP = [
  /^COPILOT_/i,
  /^ANTHROPIC_/i,
  /^CLAUDE/i,
  /^OPENAI_/i,
  /^OPENCODE(?:_|$)/i,
  /^PI_/i,
  /^CODEX_/i,
  /^AI_AGENT$/i,
  /^HARNESS_LLM_/i,
  /API_KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|ACCESS_KEY/i,
];
function probeEnvironment(extra) {
  const env = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (/^(?:HKN|HOOKNOSTIC)_/i.test(name) || !STRIP.some((pattern) => pattern.test(name))) env[name] = value;
  }
  return { ...env, ...extra };
}

function codexBinary() {
  if (process.env["HOOKNOSTIC_CODEX_BIN"]) return resolve(process.env["HOOKNOSTIC_CODEX_BIN"]);
  const found = execSync(process.platform === "win32" ? "where codex" : "which codex", { encoding: "utf8" })
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => (process.platform === "win32" ? /\.(?:exe|cmd)$/i.test(line) : line !== ""));
  if (!found) throw new Error("codex binary not found: set HOOKNOSTIC_CODEX_BIN");
  return found;
}
const BIN = codexBinary();
const VERSION = execFileSync(BIN, ["--version"], { encoding: "utf8", env: probeEnvironment({}) })
  .trim()
  .replace(/^codex-cli\s+/, "");
const HELP = execFileSync(BIN, ["--help"], { encoding: "utf8", env: probeEnvironment({}) });
const OUT = join(REPO, ".capture/codex-stop-notice/captured", VERSION);

/** The answering hook: `node notice-probe.mjs <event>`; reads the variant and nonce from its environment. */
const PROBE = `import { appendFileSync } from "node:fs";
const event = process.argv[2];
let raw = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) raw += chunk;
const received = raw ? JSON.parse(raw) : {};
const variant = process.env.HKN_NOTICE_VARIANT;
const body = {};
if (variant === "notify") body.systemMessage = process.env.HKN_NOTICE + "-" + event;
// Control: a field the additionalProperties:false schema rejects, so a
// "Completed" line on the notify variant can be read as "validated".
if (variant === "invalid") body.hknUnknownField = process.env.HKN_NOTICE + "-" + event;
appendFileSync(process.env.HKN_PROBE_LOG, JSON.stringify({ event, variant, received, emitted: body }) + "\\n");
process.stdout.write(JSON.stringify(body));
`;

const toml = (value) => `'${String(value).replaceAll("'", "''")}'`;

function prepare(label) {
  const root = mkdtempSync(join(tmpdir(), `hkn-codex-stop-notice-${label}-`));
  const project = join(root, "project");
  const home = join(root, "codex-home");
  mkdirSync(join(project, ".codex"), { recursive: true });
  mkdirSync(home, { recursive: true });
  writeFileSync(join(project, "README.md"), "# Stop notice probe\n");
  writeFileSync(join(root, "notice-probe.mjs"), PROBE, "utf8");
  const probe = join(root, "notice-probe.mjs").replaceAll("\\", "/");
  const entry = (event) => [{ hooks: [{ type: "command", command: `node "${probe}" ${event}`, timeout: 10 }] }];
  writeFileSync(
    join(project, ".codex", "hooks.json"),
    JSON.stringify({ hooks: { Stop: entry("Stop"), SubagentStop: entry("SubagentStop") } }, null, 2),
  );
  execFileSync("git", ["init", "-q"], { cwd: project });
  return { root, project, home, log: join(root, "notice-probe.jsonl") };
}

function writeConfig(scratch, baseUrl) {
  writeFileSync(
    join(scratch.home, "config.toml"),
    [
      `model = "${MODEL}"`,
      'model_provider = "hooknostic_playback"',
      'approval_policy = "never"',
      'sandbox_mode = "danger-full-access"',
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

const environment = (scratch, variant) =>
  probeEnvironment({ CODEX_HOME: scratch.home, HKN_NOTICE_VARIANT: variant, HKN_NOTICE: NOTICE, HKN_PROBE_LOG: scratch.log });

function probeLog(scratch) {
  if (!existsSync(scratch.log)) return [];
  return readFileSync(scratch.log, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

/** Which events' notices a text holds. */
const located = (text) => [...new Set([...text.matchAll(new RegExp(`${NOTICE}-(Stop|SubagentStop)`, "g"))].map((m) => m[1]))];
const compact = (text) => stripVTControlCharacters(text).replace(/\s+/g, "");

function inRequests(requests) {
  return requests.flatMap((body, index) => (JSON.stringify(body).includes(NOTICE) ? [{ request: index, events: located(JSON.stringify(body)) }] : []));
}

// ---------------------------------------------------------------------------
// exec and subagent surfaces
// ---------------------------------------------------------------------------

async function exec(scratch, variant, label, args) {
  const before = probeLog(scratch).length;
  const result = await runProcess(
    BIN,
    ["exec", ...args, "--dangerously-bypass-hook-trust", "--skip-git-repo-check", "--color", "never"],
    { cwd: scratch.project, timeoutMs: 120_000, env: environment(scratch, variant), input: "" },
  );
  const fired = probeLog(scratch).slice(before);
  return {
    label,
    exit: result.code,
    fired: fired.map((entry) => entry.event),
    notice: { stdout: located(result.stdout), stderr: located(result.stderr) },
    hookLines: `${result.stdout}\n${result.stderr}`.split(/\r?\n/).filter((line) => /hook|Stop/i.test(line)).slice(0, 20),
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

async function execSurface(variant) {
  const scratch = prepare(`exec-${variant}`);
  const playback = await startModelPlayback("openai-responses", "rewrite", [{ kind: "text", text: "ready" }]);
  writeConfig(scratch, playback.baseUrl);
  const runs = [];
  try {
    runs.push(await exec(scratch, variant, "plain", ["Reply with the single word ready."]));
    runs.push(await exec(scratch, variant, "json", ["--json", "Reply with the single word ready."]));
  } finally {
    await playback.close();
  }
  return { scratch, playback, runs };
}

async function subagentSurface(variant) {
  const scratch = prepare(`subagent-${variant}`);
  const playback = await startModelPlayback("openai-responses", "rewrite", [
    { kind: "tool", toolName: "spawn_agent" },
    { kind: "text", text: "ready" },
  ]);
  writeConfig(scratch, playback.baseUrl);
  const runs = [];
  try {
    runs.push(await exec(scratch, variant, "subagent", ["Spawn one subagent, then reply."]));
  } finally {
    await playback.close();
  }
  return { scratch, playback, runs };
}

// ---------------------------------------------------------------------------
// tui surface
// ---------------------------------------------------------------------------

function screenReader() {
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

async function waitFor(read, predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate(read())) return true;
    await sleep(250);
  }
  return false;
}

async function tuiSurface(variant, subagent = false) {
  const scratch = prepare(`tui${subagent ? "-subagent" : ""}-${variant}`);
  const playback = await startModelPlayback(
    "openai-responses",
    "rewrite",
    subagent ? [{ kind: "tool", toolName: "spawn_agent" }, { kind: "text", text: "ready" }] : [{ kind: "text", text: "ready" }],
  );
  writeConfig(scratch, playback.baseUrl);
  const argv = ["--dangerously-bypass-hook-trust", ...(HELP.includes("--no-daemon") ? ["--no-daemon"] : [])];
  const options = { name: "xterm-256color", cols: COLS, rows: ROWS, cwd: scratch.project, env: environment(scratch, variant) };
  const child = pty.spawn(BIN, argv, options);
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
  const snapshots = [];
  const idle = (view) => compact(view).includes("AskCodextodoanything") && !/esc to interrupt/i.test(view);
  const snapshot = (step) => {
    mkdirSync(join(OUT, variant), { recursive: true });
    writeFileSync(join(OUT, variant, `tui${subagent ? "-subagent" : ""}-${step}.viewport.txt`), screen.viewport(), "utf8");
    snapshots.push({
      step,
      fired: probeLog(scratch).map((entry) => entry.event),
      noticeOnScreen: located(compact(screen.all())),
      noticeInRaw: located(compact(raw)),
      requests: inRequests(playback.requests),
    });
  };
  const submit = async (text) => {
    await waitFor(() => screen.viewport(), idle, 60_000);
    await sleep(1_000);
    for (const char of text) {
      child.write(char);
      await sleep(15);
    }
    await waitFor(() => compact(screen.viewport()), (view) => view.includes(compact(text)), 10_000);
    const sent = playback.requests.length;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      child.write("\r");
      if (await waitFor(() => playback.requests.length, (n) => n > sent, 20_000)) break;
    }
    await waitFor(() => screen.viewport(), idle, 60_000);
    await sleep(3_000);
  };
  let error;
  try {
    await waitFor(() => screen.all(), (text) => /model:|directory:/i.test(text) && /(?:›|>)/.test(text), 60_000);
    await sleep(3_000);
    snapshot("startup");
    await submit(subagent ? "Spawn one subagent, then reply." : "Reply with the single word ready.");
    // A spawned child finishes after the parent's turn; give its SubagentStop time.
    if (subagent) await waitFor(() => probeLog(scratch).length, () => probeLog(scratch).some((entry) => entry.event === "SubagentStop"), 30_000);
    await sleep(subagent ? 3_000 : 0);
    snapshot("after-first-turn");
    await submit("Reply with the single word again.");
    snapshot("after-second-turn");
  } catch (caught) {
    error = String(caught?.stack ?? caught);
  } finally {
    if (!exited) {
      child.write("\u0003");
      await sleep(500);
      if (!exited) child.write("\u0003");
      await sleep(1500);
      if (!exited) child.kill();
    }
    await playback.close();
  }
  return {
    scratch,
    playback,
    runs: [{ label: "tui", argv, error, snapshots, screen: screen.all(), raw: stripVTControlCharacters(raw) }],
  };
}

// ---------------------------------------------------------------------------

function save(dest, surface, result) {
  mkdirSync(dest, { recursive: true });
  for (const run of result.runs) {
    const base = join(dest, `${surface}-${run.label}`);
    if (run.stdout !== undefined) writeFileSync(`${base}.stdout.txt`, run.stdout, "utf8");
    if (run.stderr !== undefined) writeFileSync(`${base}.stderr.txt`, run.stderr, "utf8");
    if (run.screen !== undefined) writeFileSync(`${base}.screen.txt`, run.screen, "utf8");
    if (run.raw !== undefined) writeFileSync(`${base}.raw.txt`, run.raw, "utf8");
  }
  writeFileSync(join(dest, `${surface}-requests.json`), JSON.stringify(result.playback.requests, null, 2) + "\n");
  writeFileSync(join(dest, `${surface}-probe-log.json`), JSON.stringify(probeLog(result.scratch), null, 2) + "\n");
  return {
    requestsWithNotice: inRequests(result.playback.requests),
    runs: result.runs.map(({ stdout, stderr, screen, raw, ...rest }) => rest),
  };
}

const argv = process.argv.slice(2);
const surfaceAt = argv.indexOf("--surface");
const surface = surfaceAt === -1 ? "all" : argv[surfaceAt + 1];
const variants = argv.filter((arg, index) => !arg.startsWith("--") && (surfaceAt === -1 || index !== surfaceAt + 1));
for (const variant of variants.length > 0 ? variants : ["notify", "invalid"]) {
  const dest = join(OUT, variant);
  rmSync(dest, { recursive: true, force: true });
  const summary = { variant, nonce: NONCE, codex: VERSION };
  if (surface === "exec" || surface === "all") summary.exec = save(dest, "exec", await execSurface(variant));
  if (surface === "subagent" || surface === "all") summary.subagent = save(dest, "subagent", await subagentSurface(variant));
  if (surface === "tui" || surface === "all") summary.tui = save(dest, "tui", await tuiSurface(variant));
  if (surface === "tui-subagent" || surface === "all") summary.tuiSubagent = save(dest, "tui-subagent", await tuiSurface(variant, true));
  writeFileSync(join(dest, "summary.json"), JSON.stringify(summary, null, 2) + "\n", "utf8");
  console.log(JSON.stringify(summary, null, 2));
}
// node-pty's ConPTY agent can keep the event loop alive after every child exits.
process.exit(0);
