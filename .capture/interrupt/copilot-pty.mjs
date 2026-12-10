#!/usr/bin/env node
// What does GitHub Copilot CLI's hook surface see when a turn is interrupted?
// Its hooks reference names no interrupt event: agentStop documents only
// stopReason "end_turn", sessionEnd has a session-level reason "abort", and
// errorOccurred reports errors with an errorContext. This drives the real TUI
// under node-pty, BYOK against the loopback playback model behind the holding
// proxy (lib.mjs), with the probe hook on every event in .github/hooks.
//
//   process A (--allow-all-tools):
//     normal        a turn that completes (control)
//     pending-ctrlc Ctrl+C while the turn's model request is pending
//     tool-ctrlc    Ctrl+C while a shell call (waits 45 s) is running
//   process B (tools ask for approval):
//     approval-esc  Esc on the shell call's approval prompt
//
//   node .capture/interrupt/copilot-pty.mjs --bin <copilot.exe> [--scratch <dir>]
//
// --scratch names the folder both processes run in, one after the other
// (.capture/README.md). Without it each process runs in a new folder of its
// own. Each process's COPILOT_HOME, the probe and its records stay in the
// runner's own temporary folders, and the runner sets HKN_CAPTURE_DIR for the
// probe.
//
// Writes .capture/interrupt/captured/copilot/<version>/ (git-ignored).
// The terminal is owned by a host process of its own (scripts/pty-host.mjs,
// started by startPtyHost in scripts/pty-process.mjs),
// started with the session's checked environment in its folder, so nothing it
// starts, node-pty's Windows teardown helper included, inherits this runner's.
import { startPtyHost } from "../../scripts/pty-process.mjs";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire, register } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { stripVTControlCharacters } from "node:util";

import { deleteClaudeNames } from "../../scripts/environment-names.mjs";
import { NONCE, PROBE, SLOW_COMMAND, scratchOption, shellToolOf, sleep, startHoldProxy, until, withOverrides } from "./lib.mjs";

const REPO = resolve(fileURLToPath(new URL("../..", import.meta.url)));
register(new URL("../../scripts/ts-resolve-hook.mjs", import.meta.url).href);
const { describeTools, startModelPlayback } = await import(
  pathToFileURL(join(REPO, "packages/cli/test/harness-playback.ts")).href
);
const { withoutCredentials } = await import(pathToFileURL(join(REPO, "scripts/drive-capture-session.mjs")).href);
const { copilotCaptureEnv, copilotVersion, runHelper } = await import(
  pathToFileURL(join(REPO, ".capture/copilot/isolation.mjs")).href
);
const requireFromCli = createRequire(join(REPO, "packages/cli/package.json"));

const argv = process.argv.slice(2);
const option = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
const BIN = option("--bin") ? resolve(option("--bin")) : undefined;
const SCRATCH = scratchOption(argv);
if (BIN === undefined) {
  console.error("usage: copilot-pty.mjs --bin <copilot.exe>");
  process.exit(2);
}
// "GitHub Copilot CLI 1.0.123." ends the version with a full stop, and a
// directory name ending in "." needs an extended path to remove on Windows.
// Under a session's isolation, in a scratch folder of its own (isolation.mjs).
const VERSION = /\d+\.\d+\.\d+/.exec(copilotVersion(BIN, tmpdir()))?.[0] ?? "unknown";
const OUT = join(REPO, ".capture/interrupt/captured/copilot", VERSION);
const COLS = 160;
const ROWS = 50;
const EVENTS = [
  "sessionStart",
  "sessionEnd",
  "userPromptSubmitted",
  "preToolUse",
  "postToolUse",
  "postToolUseFailure",
  "permissionRequest",
  "agentStop",
  "errorOccurred",
  "notification",
];

function prepare(label) {
  const root = mkdtempSync(join(tmpdir(), `hkn-interrupt-copilot-${label}-`));
  const project = SCRATCH ?? join(root, "project");
  const home = join(root, "copilot-home");
  const captureDir = join(root, "captured");
  mkdirSync(join(project, ".github", "hooks"), { recursive: true });
  mkdirSync(captureDir, { recursive: true });
  mkdirSync(home, { recursive: true });
  if (!existsSync(join(project, "README.md"))) writeFileSync(join(project, "README.md"), "# interrupt probe\n");
  writeFileSync(join(root, "probe.mjs"), PROBE, "utf8");
  const probe = join(root, "probe.mjs");
  // camelCase payloads carry no event name, so each entry passes its own.
  const hooks = Object.fromEntries(EVENTS.map((event) => [event, [{ type: "command", exec: "node", args: [probe, event], timeoutSec: 10 }]]));
  writeFileSync(join(project, ".github", "hooks", "probe.json"), JSON.stringify({ version: 1, hooks }, null, 2));
  runHelper("git", ["init", "-q"], { scratch: root, cwd: project });
  return { root, project, home, captureDir };
}

function environment(scratch, baseUrl) {
  // No credentials, no GitHub token, and no enclosing agent session's
  // variables, in every spelling a Windows child reads; then the case's own
  // settings, and through copilotCaptureEnv (isolation.mjs) a scratch account
  // home in the case's root, no inherited XDG_* directory, and a check that no
  // home or state location leaves the root.
  const env = deleteClaudeNames(withoutCredentials(), [/^CODEX_/, /^COPILOT_/, /^GH_/, /^GITHUB_/, "AI_AGENT"]);
  const base = withOverrides(env, {
    COPILOT_HOME: scratch.home,
    COPILOT_PROVIDER_BASE_URL: `${baseUrl}/v1`,
    COPILOT_PROVIDER_TYPE: "openai",
    COPILOT_PROVIDER_WIRE_API: "completions",
    COPILOT_PROVIDER_API_KEY: "hooknostic-playback",
    COPILOT_MODEL: "hooknostic-playback",
    COPILOT_PROVIDER_MODEL_ID: "gpt-5.4",
    COPILOT_PROVIDER_WIRE_MODEL: "hooknostic-playback",
    COPILOT_PROVIDER_MAX_PROMPT_TOKENS: "128000",
    COPILOT_PROVIDER_MAX_OUTPUT_TOKENS: "8192",
    HKN_CAPTURE_DIR: scratch.captureDir,
  });
  return copilotCaptureEnv({ scratch: scratch.root, home: scratch.home, base });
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

async function runProcess(label, extraArgs, cases) {
  const scratch = prepare(label);
  const action = { kind: "text", text: "ready" };
  const issued = new Set();
  const playback = await startModelPlayback("openai-chat", "rewrite", [action]);
  const proxy = await startHoldProxy(playback.baseUrl, {
    beforeForward(body) {
      action.kind = "text";
      delete action.toolName;
      delete action.arguments;
      const users = (body.messages ?? []).filter((item) => item?.role === "user");
      const last = JSON.stringify(users.at(-1)?.content ?? "");
      const toolCase = [...last.matchAll(/HKN-TOOL-([a-z0-9-]+)/g)].at(-1)?.[1];
      if (toolCase !== undefined && Array.isArray(body.tools) && !issued.has(toolCase)) {
        issued.add(toolCase);
        const shell = shellToolOf(describeTools(body));
        if (shell) Object.assign(action, { kind: "tool", toolName: shell.name, arguments: { [shell.key]: SLOW_COMMAND, ...(shell.description ? { description: "Wait" } : {}) } });
      }
    },
  });
  // --trust-folder is prompt-mode only; the TUI asks instead (walked below).
  const term = startPtyHost(BIN, ["--disable-client-telemetry", "--no-auto-update", ...extraArgs], {
    name: "xterm-256color",
    cols: COLS,
    rows: ROWS,
    cwd: scratch.project,
    env: environment(scratch, proxy.baseUrl),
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
  const submit = async (text) => {
    for (const char of text) {
      term.write(char);
      await sleep(10);
    }
    await sleep(500);
    term.write("\r");
  };
  const records = [];
  const startup = {};
  let fatal;
  try {
    // Ready once the screen has stopped changing for a few seconds after drawing,
    // answering the folder-trust question on the way: move the selection to the
    // option that trusts the folder, then confirm it.
    let last = "";
    let stableSince = Date.now();
    const answered = new Set();
    await until(async () => {
      const now = view();
      const flat = now.replace(/\s+/g, " ");
      if (!answered.has("trust") && /trust the files|Do you trust|trust this folder/i.test(flat)) {
        answered.add("trust");
        const selected = () => /[›>❯]\s*\d*\.?\s*Yes/i.test(view().replace(/\s+/g, " "));
        for (let attempt = 0; attempt < 4 && !selected(); attempt += 1) {
          term.write("\u001b[A");
          await sleep(600);
        }
        startup.trustDialog = view();
        term.write("\r");
        await sleep(1_500);
      }
      if (now !== last) {
        last = now;
        stableSince = Date.now();
      }
      return now.trim().length > 0 && Date.now() - stableSince > 4_000;
    }, 90_000, "a settled TUI");
    startup.ready = view();
    for (const run of cases) {
      const record = { process: label, case: run.name, hooksFrom: readHooks(scratch).length, requestsFrom: playback.requests.length, viewports: [view()] };
      try {
        await submit(run.prompt);
        await run.drive({ term, view, proxy, record, hooks: () => readHooks(scratch).slice(record.hooksFrom) });
        await sleep(6_000);
      } catch (error) {
        record.error = String(error);
      }
      record.viewports.push(view());
      record.requestsTo = playback.requests.length;
      records.push(record);
    }
  } catch (error) {
    fatal = String(error);
  } finally {
    for (let attempt = 0; attempt < 3 && !exited; attempt += 1) {
      term.write("\u0003");
      await sleep(1_500);
    }
    if (!exited) term.kill();
    await sleep(2_000);
  }
  const all = readHooks(scratch);
  const result = {
    process: label,
    startup,
    ...(fatal ? { fatal, viewport: view() } : {}),
    cases: records.map((record, index) => ({
      case: record.case,
      ...(record.error ? { error: record.error } : {}),
      held: proxy.held.find((entry) => entry.case === record.case) ?? null,
      keyAt: record.keyAt ?? null,
      hooks: all
        .slice(record.hooksFrom, records[index + 1]?.hooksFrom ?? all.length)
        .map(({ t, event, received, replied }) => ({ t, event, received, replied })),
      requests: playback.requests.length === 0 ? 0 : (record.requestsTo ?? 0) - record.requestsFrom,
      viewports: record.viewports,
    })),
  };
  await proxy.close();
  await playback.close();
  return { result, raw: stripVTControlCharacters(raw), hooks: all };
}

const heldThenKey = (key) => async ({ term, proxy, record, view }) => {
  await until(() => proxy.held.some((entry) => entry.case === record.case), 60_000, `held request ${record.case}`);
  await sleep(2_000);
  record.viewports.push(view());
  record.keyAt = Date.now();
  term.write(key);
};
const waitStop = async ({ hooks }) => until(() => hooks().some((entry) => entry.event === "agentStop"), 60_000, "agentStop");

// 1.0.123 interrupts a working turn with Ctrl+C ("Working · ctrl+c interrupt");
// Esc did nothing there (first run, 2026-12-09). Esc acts on the approval prompt.
const a = await runProcess("A", ["--allow-all-tools"], [
  { name: "normal", prompt: "Reply with the single word ready.", drive: waitStop },
  { name: "pending-ctrlc", prompt: "HKN-HOLD-pending-ctrlc Reply with the single word ready.", drive: heldThenKey("\u0003") },
  {
    name: "tool-ctrlc",
    prompt: "HKN-TOOL-tool-ctrlc Use the shell tool once to wait.",
    drive: async ({ term, hooks, record, view }) => {
      await until(() => hooks().some((entry) => entry.event === "preToolUse"), 60_000, "preToolUse");
      await sleep(4_000);
      record.viewports.push(view());
      record.keyAt = Date.now();
      term.write("\u0003");
    },
  },
  { name: "after", prompt: "Reply with the single word ready.", drive: waitStop },
]);
const b = await runProcess("B", [], [
  { name: "warm-up", prompt: "Reply with the single word ready.", drive: waitStop },
  {
    name: "approval-esc",
    prompt: "HKN-TOOL-approval-esc Use the shell tool once to wait.",
    drive: async ({ term, hooks, record, view }) => {
      await until(() => hooks().some((entry) => entry.event === "preToolUse"), 60_000, "preToolUse");
      await sleep(4_000);
      record.viewports.push(view());
      record.keyAt = Date.now();
      term.write("\u001b");
    },
  },
]);

rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });
writeFileSync(join(OUT, "summary.json"), JSON.stringify({ copilot: VERSION, nonce: NONCE, processes: [a.result, b.result] }, null, 2) + "\n");
writeFileSync(join(OUT, "screen-A.txt"), a.raw, "utf8");
writeFileSync(join(OUT, "screen-B.txt"), b.raw, "utf8");
for (const processResult of [a.result, b.result]) {
  if (processResult.fatal) console.log(`[copilot ${VERSION} ${processResult.process}] FATAL ${processResult.fatal}`);
  for (const entry of processResult.cases) {
    console.log(
      `[copilot ${VERSION} ${processResult.process}] ${entry.case}${entry.error ? ` ERROR ${entry.error}` : ""}: hooks=${entry.hooks.map((h) => h.event).join(",") || "none"}` +
        ` held=${entry.held ? (entry.held.clientClosedAt ? `${entry.held.clientClosedAt - entry.held.heldAt}ms` : "open") : "-"}`,
    );
  }
}
console.log(`-> ${OUT}`);
process.exit(0);
