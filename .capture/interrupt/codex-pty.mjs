#!/usr/bin/env node
// What does Codex's hook surface see when a turn is interrupted?
//
// Starts the real TUI under node-pty against the loopback playback model, behind
// a proxy that can hold a model request open (lib.mjs), with the probe hook on
// every event below in project .codex/hooks.json. The Interrupt hook answers with
// a systemMessage nonce, to see whether it reaches the screen or a request.
//
//   normal         a turn that completes (control)
//   pending-esc    Esc while the turn's model request is pending
//   pending-ctrlc  Ctrl+C while the turn's model request is pending
//   tool-esc       Esc while a shell call (waits 45 s) is running
//   prompt-stop    a UserPromptSubmit hook answers continue:false (no user)
//   after          a turn after the interrupts: what the model is told
//
//   node .capture/interrupt/codex-pty.mjs --bin <codex.exe> [--scratch <dir>]
//
// --scratch names the folder Codex runs in (.capture/README.md); without it the
// runner makes a new one. CODEX_HOME, the probe and its records stay in the
// runner's own temporary folder, and the runner sets HKN_CAPTURE_DIR for the
// probe. Every start, the --version and --help reads and git init included,
// runs in a launch of that temporary folder (scripts/isolated-launch.mjs),
// checked before it starts.
//
// Writes .capture/interrupt/captured/codex/<version>/ (git-ignored).
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire, register } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { stripVTControlCharacters } from "node:util";

import { GIT_BASH_LOCATOR } from "../../scripts/environment-names.mjs";
import { caseLaunch, launchedEnvironment, reportProfileLimit } from "../../scripts/isolated-launch.mjs";
import { codexQuery } from "../codex-query.mjs";
import { NONCE, PROBE, SLOW_COMMAND, scratchOption, shellToolOf, sleep, startHoldProxy, until } from "./lib.mjs";

const REPO = resolve(fileURLToPath(new URL("../..", import.meta.url)));
register(new URL("../../scripts/ts-resolve-hook.mjs", import.meta.url).href);
const { describeTools, startModelPlayback } = await import(
  pathToFileURL(join(REPO, "packages/cli/test/harness-playback.ts")).href
);
const requireFromCli = createRequire(join(REPO, "packages/cli/package.json"));

const argv = process.argv.slice(2);
const option = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
const BIN = option("--bin") ? resolve(option("--bin")) : undefined;
const SCRATCH = scratchOption(argv);
if (BIN === undefined) {
  console.error("usage: codex-pty.mjs --bin <codex.exe>");
  process.exit(2);
}
/**
 * The launch of the run folder `root` (scripts/isolated-launch.mjs): a home,
 * application data, temp, git and XDG folders in `<root>/launch`, CODEX_HOME
 * = `home`, and no inherited credential, other harness's or enclosing
 * session's setting: a drive started from inside one must not look like a
 * child of it. Claude Code's Git Bash locator stays, as this runner always
 * kept it: host configuration, not session state.
 */
const codexLaunch = (root, home) =>
  caseLaunch({ scratch: root, caseRoot: join(root, "launch"), set: { CODEX_HOME: home }, keep: [GIT_BASH_LOCATOR] });
// The version and help reads, each in a run folder and launch of its own, with its CODEX_HOME made (codexQuery).
const query = (args) =>
  codexQuery(BIN, args, { parent: tmpdir(), prefix: "hkn-interrupt-codex-query-", launchOf: codexLaunch });
const VERSION = query(["--version"])
  .trim()
  .replace(/^codex-cli\s+/, "");
const HELP = query(["--help"]);
/**
 * Where a start in the project may be: the run folder's own project, inside
 * the launch's scratch folder, or the folder the caller named with --scratch,
 * parsed apart from any start (scratchOption). Never the start's own folder.
 */
const WORK_ROOT = SCRATCH;
const OUT = join(REPO, ".capture/interrupt/captured/codex", VERSION);
const NOTICE = `HKN-INTERRUPT-NOTICE-${NONCE}`;
const COLS = 160;
const ROWS = 50;
const EVENTS = ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "PermissionRequest", "Stop", "Interrupt", "SessionEnd"];
const toml = (value) => `'${String(value).replaceAll("'", "''")}'`;

function prepare() {
  const root = mkdtempSync(join(tmpdir(), "hkn-interrupt-codex-"));
  const project = SCRATCH ?? join(root, "project");
  const home = join(root, "codex-home");
  const captureDir = join(root, "captured");
  mkdirSync(join(project, ".codex"), { recursive: true });
  mkdirSync(captureDir, { recursive: true });
  mkdirSync(home, { recursive: true });
  if (!existsSync(join(project, "README.md"))) writeFileSync(join(project, "README.md"), "# interrupt probe\n");
  writeFileSync(join(root, "probe.mjs"), PROBE, "utf8");
  const probe = join(root, "probe.mjs").replaceAll("\\", "/");
  const hooks = Object.fromEntries(
    EVENTS.map((event) => [event, [{ hooks: [{ type: "command", command: `node "${probe}" ${event}`, timeout: event === "Interrupt" ? 3 : 30 }] }]]),
  );
  writeFileSync(join(project, ".codex", "hooks.json"), JSON.stringify({ hooks }, null, 2));
  const launch = codexLaunch(root, home);
  // The project is the run folder's, or the caller's --scratch folder (WORK_ROOT).
  execFileSync("git", ["init", "-q"], { cwd: project, env: launchedEnvironment(launch, project, {}, process.env, WORK_ROOT) });
  reportProfileLimit("codex", project);
  return { root, project, home, captureDir, launch };
}

function writeConfig(scratch, baseUrl) {
  writeFileSync(
    join(scratch.home, "config.toml"),
    [
      'model = "hooknostic-playback"',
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

/** The TUI's environment: the run's launch, for a start in the project, and the probe's record folder. */
function environment(scratch) {
  return launchedEnvironment(scratch.launch, scratch.project, { HKN_CAPTURE_DIR: scratch.captureDir }, process.env, WORK_ROOT);
}

function screenReader() {
  const { Terminal } = requireFromCli("@xterm/headless");
  const terminal = new Terminal({ cols: COLS, rows: ROWS, scrollback: 5000, allowProposedApi: true });
  return {
    write: (data) => new Promise((done) => terminal.write(data, done)),
    viewport() {
      const buffer = terminal.buffer.active;
      return Array.from({ length: terminal.rows }, (_, row) => buffer.getLine(buffer.viewportY + row)?.translateToString(true) ?? "").join("\n");
    },
  };
}

const readHooks = (scratch) => {
  const path = join(scratch.captureDir, "hooks.jsonl");
  return existsSync(path)
    ? readFileSync(path, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : [];
};
const setControl = (scratch, control) => writeFileSync(join(scratch.captureDir, "control.json"), JSON.stringify(control), "utf8");
const BASE_CONTROL = { Interrupt: { systemMessage: NOTICE } };

const scratch = prepare();
// One scripted action, re-pointed per request: a case's first agent turn gets
// the slow shell call when its prompt asks for one, every other turn text.
const action = { kind: "text", text: "ready" };
const issued = new Set();
const playback = await startModelPlayback("openai-responses", "rewrite", [action]);
const proxy = await startHoldProxy(playback.baseUrl, {
  beforeForward(body) {
    action.kind = "text";
    delete action.toolName;
    delete action.arguments;
    const users = (body.input ?? []).filter((item) => item?.role === "user");
    const last = JSON.stringify(users.at(-1)?.content ?? "");
    const toolCase = /HKN-TOOL-([a-z0-9-]+)/.exec(last)?.[1];
    if (toolCase !== undefined && Array.isArray(body.tools) && !issued.has(toolCase)) {
      issued.add(toolCase);
      const shell = shellToolOf(describeTools(body));
      if (shell) Object.assign(action, { kind: "tool", toolName: shell.name, arguments: { [shell.key]: SLOW_COMMAND } });
    }
  },
});
writeConfig(scratch, proxy.baseUrl);
setControl(scratch, BASE_CONTROL);

const pty = requireFromCli("node-pty");
const extra = HELP.includes("--no-daemon") ? ["--no-daemon"] : [];
const term = pty.spawn(BIN, ["--dangerously-bypass-hook-trust", ...extra], {
  name: "xterm-256color",
  cols: COLS,
  rows: ROWS,
  cwd: scratch.project,
  env: environment(scratch),
});
const screen = screenReader();
let raw = "";
let exited = false;
term.onData((data) => {
  raw += data;
  void screen.write(data);
});
term.onExit(() => {
  exited = true;
});
const view = () => stripVTControlCharacters(screen.viewport());

async function submit(text) {
  for (const char of text) {
    term.write(char);
    await sleep(10);
  }
  await sleep(500);
  term.write("\r");
}

const records = [];
async function runCase(name, prompt, drive, control) {
  const record = { case: name, hooksFrom: readHooks(scratch).length, requestsFrom: playback.requests.length, viewports: [] };
  try {
    if (control) setControl(scratch, { ...BASE_CONTROL, ...control });
    await submit(prompt);
    await drive(record);
    await sleep(6_000);
    record.viewports.push(view());
  } catch (error) {
    record.error = String(error);
    record.viewports.push(view());
  }
  setControl(scratch, BASE_CONTROL);
  record.requestsTo = playback.requests.length;
  records.push(record);
}

const hooksSince = (record) => readHooks(scratch).slice(record.hooksFrom);
const heldThenKey = (key) => async (record) => {
  await until(() => proxy.held.some((entry) => entry.case === record.case), 60_000, `held request ${record.case}`);
  await sleep(2_000);
  record.viewports.push(view());
  record.keyAt = Date.now();
  term.write(key);
};

let fatal;
try {
  // 0.175.0 draws no model:/directory: header; its idle input says so.
  await until(() => /Ask Codex to do anything|for shortcuts|model:|directory:/i.test(view()), 60_000, "the TUI");
  await sleep(4_000);
  await runCase("normal", "Reply with the single word ready.", (record) =>
    until(() => hooksSince(record).some((entry) => entry.event === "Stop"), 60_000, "Stop"),
  );
  await runCase("pending-esc", "HKN-HOLD-pending-esc Reply with the single word ready.", heldThenKey("\u001b"));
  await runCase("pending-ctrlc", "HKN-HOLD-pending-ctrlc Reply with the single word ready.", heldThenKey("\u0003"));
  await runCase("tool-esc", "HKN-TOOL-tool-esc Use the shell tool once to wait.", async (record) => {
    await until(() => hooksSince(record).some((entry) => entry.event === "PreToolUse"), 60_000, "PreToolUse");
    await sleep(4_000);
    record.viewports.push(view());
    record.keyAt = Date.now();
    term.write("\u001b");
  });
  await runCase(
    "prompt-stop",
    "Reply with the single word ready.",
    (record) => until(() => hooksSince(record).some((entry) => entry.event === "UserPromptSubmit"), 60_000, "UserPromptSubmit"),
    { UserPromptSubmit: { continue: false, stopReason: "HKN-PROMPT-STOP" } },
  );
  await runCase("after", "Reply with the single word ready.", (record) =>
    until(() => hooksSince(record).some((entry) => entry.event === "Stop"), 60_000, "Stop"),
  );
} catch (error) {
  fatal = String(error);
} finally {
  for (let attempt = 0; attempt < 2 && !exited; attempt += 1) {
    term.write("\u0003");
    await sleep(1_500);
  }
  if (!exited) term.kill();
  await sleep(2_000);
}

const all = readHooks(scratch);
const summary = {
  codex: VERSION,
  nonce: NONCE,
  notice: NOTICE,
  ...(fatal ? { fatal, viewport: view() } : {}),
  cases: records.map((record, index) => {
    const hooks = all.slice(record.hooksFrom, records[index + 1]?.hooksFrom ?? all.length);
    const requests = playback.requests.slice(record.requestsFrom, record.requestsTo);
    return {
      case: record.case,
      ...(record.error ? { error: record.error } : {}),
      held: proxy.held.find((entry) => entry.case === record.case) ?? null,
      keyAt: record.keyAt ?? null,
      hooks: hooks.map(({ t, event, received, replied }) => ({ t, event, received, replied })),
      noticeOnScreen: record.viewports.some((text) => text.includes(NOTICE)),
      noticeInRequests: JSON.stringify(requests).includes(NOTICE),
      requests: requests.length,
      lastRequestInput: requests.length > 0 ? (requests.at(-1).input ?? []).slice(-4) : null,
      viewports: record.viewports,
    };
  }),
};
rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });
writeFileSync(join(OUT, "summary.json"), JSON.stringify(summary, null, 2) + "\n", "utf8");
writeFileSync(join(OUT, "screen.txt"), stripVTControlCharacters(raw), "utf8");
writeFileSync(join(OUT, "hooks.json"), JSON.stringify(all, null, 2) + "\n", "utf8");
writeFileSync(join(OUT, "proxy.json"), JSON.stringify(proxy.log, null, 2) + "\n", "utf8");
await proxy.close();
await playback.close();
for (const entry of summary.cases) {
  console.log(
    `[codex ${VERSION}] ${entry.case}${entry.error ? ` ERROR ${entry.error}` : ""}: hooks=${entry.hooks.map((h) => h.event).join(",") || "none"}` +
      ` held=${entry.held ? (entry.held.clientClosedAt ? `${entry.held.clientClosedAt - entry.held.heldAt}ms` : "open") : "-"}` +
      ` notice screen=${entry.noticeOnScreen} requests=${entry.noticeInRequests}`,
  );
}
if (fatal) console.log(`FATAL ${fatal}`);
console.log(`-> ${OUT}`);
// node-pty's Windows agent can keep the loop alive after the child is gone.
process.exit(0);
