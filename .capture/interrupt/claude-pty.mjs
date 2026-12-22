#!/usr/bin/env node
// What does Claude Code's hook surface see when a turn is interrupted?
//
// Starts the real TUI under node-pty against the loopback playback model,
// behind a proxy that can hold a model request open, and drives one case per
// prompt. Every hook event below runs the probe hook (lib.mjs), which logs its
// payload; the Interrupt hook also answers with a systemMessage nonce, to see
// whether its output reaches the screen or a model request.
//
//   process A (--allowedTools Bash):
//     normal        a turn that completes (control)
//     pending-esc   Esc while the turn's model request is pending
//     pending-ctrlc Ctrl+C while the turn's model request is pending
//     tool-esc      Esc while a Bash call (sleeps 45 s) is running
//     after         a turn after the interrupts: what the model is told
//   process B (--permission-mode manual, which prompts):
//     warm-up          a turn that completes
//     permission-esc   Esc on the Bash permission prompt
//     permission-hook  a PermissionRequest hook denies with interrupt: true
//
//   HOOKNOSTIC_CLAUDE_BIN=<claude.exe> node .capture/interrupt/claude-pty.mjs [--scratch <dir>]
//
// --scratch names the folder both processes run in, one after the other
// (.capture/README.md). Without it each process runs in a new folder of its
// own. The probe's records, the settings and each process's CLAUDE_CONFIG_DIR
// stay in the runner's own temporary folder, and the runner sets
// HKN_CAPTURE_DIR for the probe.
//
// Writes .capture/interrupt/captured/claude/<version>/ (git-ignored).
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire, register } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { launchedEnvironment } from "../../scripts/isolated-launch.mjs";
import { claudeLaunch, claudeQuery, loopbackSettings } from "../claude-launch.mjs";
import { NONCE, PROBE, SLOW_COMMAND, compact, plain, scratchOption, sleep, startHoldProxy, until } from "./lib.mjs";

const REPO = resolve(fileURLToPath(new URL("../..", import.meta.url)));
register(new URL("../../scripts/ts-resolve-hook.mjs", import.meta.url).href);
const { startModelPlayback, describeTools } = await import(
  pathToFileURL(join(REPO, "packages/cli/test/harness-playback.ts")).href
);
const pty = createRequire(join(REPO, "packages/cli/package.json"))("node-pty");

const NOTICE = `HKN-INTERRUPT-NOTICE-${NONCE}`;
const EVENTS = [
  "Interrupt",
  "Stop",
  "StopFailure",
  "SubagentStop",
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "PostToolUseFailure",
  "PermissionRequest",
  "PermissionDenied",
  "SessionEnd",
];
const SETTLE_MS = 600;

const SCRATCH = scratchOption(process.argv.slice(2));
const binary = process.env["HOOKNOSTIC_CLAUDE_BIN"];
if (!binary) throw new Error("set HOOKNOSTIC_CLAUDE_BIN to the claude executable");
// In a run folder and Claude launch of its own, with its config folder made (claudeQuery).
const version = claudeQuery(binary, ["--version"], { parent: tmpdir(), prefix: "hkn-interrupt-claude-version-" })
  .trim()
  .split(" ")[0];
const OUT = join(REPO, ".capture/interrupt/captured/claude", version);

/**
 * Where a start in the project may be: the run folder's own project, inside
 * the launch's scratch folder, or the folder the caller named with --scratch,
 * parsed apart from any start (scratchOption). Never the start's own folder.
 */
const WORK_ROOT = SCRATCH;

/**
 * A TUI process's environment: its own Claude launch (claudeLaunch), checked
 * for a start in the project, with the loopback model and the probe's record
 * folder over it. No credentials, and an enclosing Claude session's variables
 * gone in every spelling a Windows child reads; the Git Bash locator stays.
 */
function environment(launch, project, baseUrl, captureDir) {
  const settings = {
    ...loopbackSettings(baseUrl, "hooknostic-playback"),
    CLAUDE_CODE_DISABLE_TERMINAL_TITLE: "1",
    HKN_CAPTURE_DIR: captureDir,
  };
  return launchedEnvironment(launch, project, settings, process.env, WORK_ROOT);
}

function mainPromptVisible(screen) {
  const current = screen.slice(-2500);
  const marker = Math.max(current.lastIndexOf("❯"), current.lastIndexOf(">"));
  if (marker === -1) return false;
  return !/^(?:\d+\.?)?(?:Yes|No|Claudeaccount|AnthropicConsoleaccount|3rd-partyplatform)/.test(current.slice(marker + 1));
}

async function select(term, screen, wanted) {
  const selected = () => {
    const current = screen().slice(-2500);
    const marker = Math.max(current.lastIndexOf("❯"), current.lastIndexOf(">"));
    return marker !== -1 && current.slice(marker + 1).replace(/^[0-9]*\.?/, "").startsWith(wanted);
  };
  for (let attempt = 0; attempt < 6 && !selected(); attempt += 1) {
    term.write("\u001b[A");
    await sleep(SETTLE_MS);
  }
  if (!selected()) throw new Error(`could not select ${wanted}`);
  term.write("\r");
  await sleep(SETTLE_MS);
}

/** The first-run walk of session-start-pty.mjs (from harness-playback.test.ts walkFirstRunDialogs). */
async function walk(term, screen, timeoutMs = 90_000) {
  const handled = new Set();
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const current = screen();
    const once = (key) => !handled.has(key) && handled.add(key);
    if (!handled.has("theme") && current.includes("Choosethetextstyle") && once("theme")) term.write("\r");
    else if (!handled.has("api-key") && current.includes("DoyouwanttousethisAPIkey") && once("api-key"))
      await select(term, screen, "Yes");
    else if (current.includes("Selectloginmethod:")) throw new Error("reached login onboarding");
    else if (!handled.has("security") && current.includes("PressEnte") && once("security")) term.write("\r");
    else if (!handled.has("terminal-setup") && current.includes("terminalsetup?") && once("terminal-setup")) term.write("\r");
    else if (!handled.has("trust") && current.includes("Yes,Itrustthisfolder") && once("trust"))
      await select(term, screen, "Yes,Itrustthisfolder");
    else if (mainPromptVisible(current)) return true;
    await sleep(400);
  }
  return false;
}

function prepare(root, label) {
  const project = SCRATCH ?? join(root, label);
  mkdirSync(project, { recursive: true });
  const captureDir = join(root, `${label}-captured`);
  mkdirSync(captureDir, { recursive: true });
  const probe = join(root, "probe.mjs");
  writeFileSync(probe, PROBE, "utf8");
  const hooks = Object.fromEntries(
    EVENTS.map((event) => [event, [{ hooks: [{ type: "command", command: "node", args: [probe, event], timeout: 10 }] }]]),
  );
  const settingsPath = join(root, `${label}-settings.json`);
  writeFileSync(settingsPath, JSON.stringify({ hooks }, null, 2), "utf8");
  const configDir = join(root, `${label}-config`);
  // Each process its own launch folders in the run folder.
  const launch = claudeLaunch(root, configDir, { caseRoot: join(root, `${label}-launch`) });
  mkdirSync(configDir);
  writeFileSync(
    join(configDir, ".claude.json"),
    JSON.stringify({ hasCompletedOnboarding: true, customApiKeyResponses: { approved: ["hooknostic-playback"], rejected: [] } }),
  );
  return { project, captureDir, settingsPath, launch };
}

const readHooks = (captureDir) => {
  const path = join(captureDir, "hooks.jsonl");
  return existsSync(path)
    ? readFileSync(path, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : [];
};
const setControl = (captureDir, control) => writeFileSync(join(captureDir, "control.json"), JSON.stringify(control), "utf8");

/** One TUI process running `cases` in order; returns one record per case. */
async function runProcess(root, label, extraArgs, cases) {
  const { project, captureDir, settingsPath, launch } = prepare(root, label);
  setControl(captureDir, { Interrupt: { systemMessage: NOTICE } });
  // One scripted action, re-pointed per request: the case's first agent turn
  // gets the slow Bash call when its prompt asks for one, every other turn text.
  const action = { kind: "text", text: "ready" };
  const issued = new Set();
  const playback = await startModelPlayback("anthropic-messages", "rewrite", [action]);
  const proxy = await startHoldProxy(playback.baseUrl, {
    beforeForward(body) {
      action.kind = "text";
      delete action.toolName;
      delete action.arguments;
      const last = JSON.stringify(body.messages?.at(-1)?.content ?? "");
      const toolCase = [...last.matchAll(/HKN-TOOL-([a-z0-9-]+)/g)].at(-1)?.[1];
      if (toolCase !== undefined && Array.isArray(body.tools) && !issued.has(toolCase)) {
        issued.add(toolCase);
        const bash = describeTools(body).find((tool) => tool.name === "Bash");
        if (bash) Object.assign(action, { kind: "tool", toolName: "Bash", arguments: { command: SLOW_COMMAND, description: "Wait" } });
      }
    },
  });
  const argv = ["--settings", settingsPath, "--model", "hooknostic-playback", ...extraArgs];
  const options = { name: "xterm-256color", cols: 160, rows: 50, cwd: project, env: environment(launch, project, proxy.baseUrl, captureDir) };
  const term = pty.spawn(binary, argv, options);
  let raw = "";
  term.onData((data) => {
    raw += data;
  });
  const screen = () => compact(raw);
  const results = [];
  try {
    if (!(await walk(term, screen))) throw new Error("main input line never rendered");
    await sleep(3_000);
    for (const run of cases) {
      const record = { process: label, case: run.name, rawFrom: raw.length, hooksFrom: readHooks(captureDir).length, requestsFrom: playback.requests.length };
      try {
        if (run.control) setControl(captureDir, { Interrupt: { systemMessage: NOTICE }, ...run.control });
        term.write(run.prompt);
        await sleep(SETTLE_MS * 2);
        term.write("\r");
        await run.drive({ term, proxy, playback, screen, record, hooks: () => readHooks(captureDir).slice(record.hooksFrom) });
        await sleep(6_000);
      } catch (error) {
        record.error = String(error);
      }
      setControl(captureDir, { Interrupt: { systemMessage: NOTICE } });
      record.rawTo = raw.length;
      record.requestsTo = playback.requests.length;
      results.push(record);
    }
  } catch (error) {
    results.push({ process: label, error: String(error), screen: plain(raw).slice(-3000) });
  } finally {
    term.write("\u0003");
    await sleep(500);
    term.write("\u0003");
    await sleep(3_000);
    term.kill();
    await sleep(1_000);
  }
  // The SessionEnd from the exit lands after the last case.
  const all = readHooks(captureDir);
  const records = results.map((record) => {
    if (record.rawFrom === undefined) return record;
    const hooks = all.slice(record.hooksFrom, results[results.indexOf(record) + 1]?.hooksFrom ?? all.length);
    const shown = plain(raw.slice(record.rawFrom, record.rawTo));
    const requests = playback.requests.slice(record.requestsFrom, record.requestsTo);
    return {
      process: record.process,
      case: record.case,
      ...(record.error ? { error: record.error } : {}),
      held: proxy.held.find((entry) => entry.case === record.case) ?? null,
      keyAt: record.keyAt ?? null,
      hooks: hooks.map(({ t, event, received, replied }) => ({ t, event, received, replied })),
      noticeOnScreen: compact(shown).includes(NOTICE),
      noticeInRequests: JSON.stringify(requests).includes(NOTICE),
      requests: requests.length,
      screenTail: shown.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").slice(-1500),
      lastRequestMessages: requests.length > 0 ? requests.at(-1).messages?.slice(-4) : null,
    };
  });
  await proxy.close();
  await playback.close();
  return { records, raw, hooks: all, proxyLog: proxy.log };
}

const heldThenKey = (key) => async ({ term, proxy, record }) => {
  await until(() => proxy.held.some((entry) => entry.case === record.case), 60_000, `held request ${record.case}`);
  await sleep(2_000);
  record.keyAt = Date.now();
  term.write(key);
};

const processA = [
  {
    name: "normal",
    prompt: "Reply with the single word ready.",
    drive: async ({ hooks }) => until(() => hooks().some((entry) => entry.event === "Stop"), 60_000, "Stop"),
  },
  { name: "pending-esc", prompt: "HKN-HOLD-pending-esc Reply with the single word ready.", drive: heldThenKey("\u001b") },
  { name: "pending-ctrlc", prompt: "HKN-HOLD-pending-ctrlc Reply with the single word ready.", drive: heldThenKey("\u0003") },
  {
    name: "tool-esc",
    prompt: "HKN-TOOL-tool-esc Use the Bash tool once to wait.",
    drive: async ({ term, hooks, record }) => {
      await until(() => hooks().some((entry) => entry.event === "PreToolUse"), 60_000, "PreToolUse");
      await sleep(4_000);
      record.keyAt = Date.now();
      term.write("\u001b");
    },
  },
  {
    name: "after",
    prompt: "Reply with the single word ready.",
    drive: async ({ hooks }) => until(() => hooks().some((entry) => entry.event === "Stop"), 60_000, "Stop"),
  },
];

const processB = [
  // A fresh session's first turn: B's prompting-mode cases follow it.
  {
    name: "warm-up",
    prompt: "Reply with the single word ready.",
    drive: async ({ hooks }) => until(() => hooks().some((entry) => entry.event === "Stop"), 60_000, "Stop"),
  },
  {
    name: "permission-esc",
    prompt: "HKN-TOOL-permission-esc Use the Bash tool once to wait.",
    drive: async ({ term, screen, record }) => {
      await until(() => /Doyouwanttoproceed|Allow|Yes,and/i.test(screen().slice(-3000)), 60_000, "permission prompt");
      await sleep(2_000);
      record.keyAt = Date.now();
      term.write("\u001b");
    },
  },
  {
    name: "permission-hook",
    prompt: "HKN-TOOL-permission-hook Use the Bash tool once to wait.",
    control: {
      PermissionRequest: {
        hookSpecificOutput: {
          hookEventName: "PermissionRequest",
          decision: { behavior: "deny", message: "HKN permission hook denies", interrupt: true },
        },
      },
    },
    drive: async ({ hooks }) => until(() => hooks().some((entry) => entry.event === "PermissionRequest"), 60_000, "PermissionRequest"),
  },
];

const root = mkdtempSync(join(tmpdir(), "hkn-interrupt-claude-"));
const a = await runProcess(root, "A", ["--allowedTools", "Bash"], processA);
// Interactive sessions start in auto mode. Over the loopback, which cannot
// carry auto mode's server-side check, no permission prompt was shown and
// PermissionRequest did not fire (.capture/claude-permission-mode on 2.1.283).
// What auto mode prompts with that check available is not established
// (.capture/claude-hook-surface). manual selects the prompting mode, where the
// prompt these cases need rendered in every run captured.
const b = await runProcess(root, "B", ["--permission-mode", "manual"], processB);
rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });
writeFileSync(join(OUT, "screen-A.txt"), plain(a.raw), "utf8");
writeFileSync(join(OUT, "screen-B.txt"), plain(b.raw), "utf8");
writeFileSync(join(OUT, "hooks-A.json"), JSON.stringify(a.hooks, null, 2) + "\n", "utf8");
writeFileSync(join(OUT, "hooks-B.json"), JSON.stringify(b.hooks, null, 2) + "\n", "utf8");
writeFileSync(join(OUT, "proxy.json"), JSON.stringify({ A: a.proxyLog, B: b.proxyLog }, null, 2) + "\n", "utf8");
const summary = { claude: version, nonce: NONCE, notice: NOTICE, cases: [...a.records, ...b.records] };
writeFileSync(join(OUT, "summary.json"), JSON.stringify(summary, null, 2) + "\n", "utf8");
for (const record of summary.cases) {
  const events = (record.hooks ?? []).map((entry) => entry.event).join(",");
  console.log(
    `[${version} ${record.process}] ${record.case ?? "process"}${record.error ? ` ERROR ${record.error}` : ""}: hooks=${events || "none"}` +
      ` held=${record.held ? `${record.held.clientClosedAt ? record.held.clientClosedAt - record.held.heldAt : "open"}ms` : "-"}` +
      ` notice screen=${record.noticeOnScreen} requests=${record.noticeInRequests}`,
  );
}
console.log(`-> ${OUT}`);
