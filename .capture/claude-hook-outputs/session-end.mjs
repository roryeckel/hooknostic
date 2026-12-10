#!/usr/bin/env node
// Item: does a SessionEnd hook as hooknostic generates it finish inside Claude
// Code's SessionEnd budget when it is package-delivered (a plugin), and what
// happens when it does not? See README.md.
//
//   HOOKNOSTIC_CLAUDE_BIN=<claude> node --experimental-strip-types .capture/claude-hook-outputs/session-end.mjs [--scratch <dir>] [variant...]
//
// Each variant builds a one-hook plugin with the real CLI (`hooknostic build`,
// the SDK linked from this workspace), package-delivered and loaded with
// --plugin-dir, or project-delivered into .claude/settings.json. Its
// session.end hook records when its process started, when run() began and,
// after sleeping HKN_SESSIONEND_SLEEP_MS, when it finished. The session ends
// headless (one -p prompt) or interactively (/exit in the TUI). A cold-start
// baseline runs the generated runtime directly on the captured SessionEnd
// fixture, outside Claude.
// Writes <out>/session-end/<version>/<variant>/summary.json (with an
// `observation` the promote script keeps).
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { claudeBinary, claudeVersion, cleanEnv, outDir, prepareRun, probeEnv, REPO, runnerArgs, runProcess, scratchRoot, startModelPlayback, withValues, writeJson } from "./common.mjs";
import { createScreen, SETTLE_MS, sleep, spawnTui, until, walk } from "./pty.mjs";

const { claudeHarness } = await import("../../packages/adapter-claude/src/harness.ts");

// The children before Claude Code (discovery, --version, git init, the CLI
// build) run in the inherited environment minus credentials and session
// variables, not an isolated home: this runner does not isolate one (README.md).
const childEnv = cleanEnv();
const binary = claudeBinary(childEnv);
const version = claudeVersion(binary, childEnv);
const HOOK_BUDGET_MS = 15_000;

const VARIANTS = {
  // The generated hook doing no work: start-up alone against the budget.
  "package-headless-0": { delivery: "package", surface: "headless", sleepMs: 0, repeat: 3 },
  "package-exit-0": { delivery: "package", surface: "exit", sleepMs: 0, repeat: 3 },
  // Work the hook's own 15 s budget allows, past the documented 1.5 s.
  "package-headless-3000": { delivery: "package", surface: "headless", sleepMs: 3_000 },
  "package-exit-3000": { delivery: "package", surface: "exit", sleepMs: 3_000 },
  // Near the documented budget.
  "package-exit-1000": { delivery: "package", surface: "exit", sleepMs: 1_000 },
  // The documented override.
  "package-exit-3000-env": { delivery: "package", surface: "exit", sleepMs: 3_000, env: { CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS: "8000" } },
  // A settings-file hook, whose own timeout the reference says raises the budget.
  "project-exit-3000": { delivery: "project", surface: "exit", sleepMs: 3_000 },
};
const { cases: variants, scratch } = runnerArgs(Object.keys(VARIANTS));

const HOOKS = `import { appendFileSync } from "node:fs";
import { definePlugin, hook } from "@hooknostic/sdk";

const marker = process.env["HKN_SESSIONEND_MARKER"];
const sleepMs = Number(process.env["HKN_SESSIONEND_SLEEP_MS"] ?? "0");
const record = (entry) => {
  if (marker) appendFileSync(marker, JSON.stringify({ ...entry, at: Date.now(), pid: process.pid }) + "\\n");
};

export default definePlugin({
  name: "session-end-budget",
  version: "0.0.0",
  hooks: [
    hook("session.end", {
      id: "record",
      timeoutMs: ${HOOK_BUDGET_MS},
      async run(event) {
        record({
          phase: "run",
          reason: event.reason,
          processStartAt: Math.round(performance.timeOrigin),
          sinceProcessStartMs: Math.round(performance.now()),
        });
        // A heartbeat while it works: the last one bounds when a cut came.
        const beat = setInterval(() => record({ phase: "alive" }), 100);
        if (sleepMs > 0) await new Promise((resolve) => setTimeout(resolve, sleepMs));
        clearInterval(beat);
        record({ phase: "done" });
      },
    }),
  ],
});
`;

/** Write the plugin source into `dir`, linking @hooknostic/sdk to this workspace's package. */
function writeSource(dir, target) {
  mkdirSync(join(dir, "node_modules/@hooknostic"), { recursive: true });
  const link = join(dir, "node_modules/@hooknostic/sdk");
  if (!existsSync(link)) symlinkSync(join(REPO, "packages/sdk"), link, "junction");
  writeFileSync(join(dir, "hooks.ts"), HOOKS, "utf8");
  const config = {
    ...(target.delivery === "project" ? { project: { root: "." } } : {}),
    entry: "./hooks.ts",
    targets: { claude: { version: claudeHarness.recommendedRange, delivery: target.delivery, output: target.output } },
  };
  writeFileSync(join(dir, "hooknostic.config.mjs"), `export default ${JSON.stringify(config, null, 2)};\n`, "utf8");
  // A package is built; a project is synced, which builds and wires
  // .claude/settings.json (and refuses files an earlier build left unowned).
  const command = target.delivery === "project" ? "sync" : "build";
  execFileSync(process.execPath, [join(REPO, "packages/cli/bin/hooknostic.mjs"), command, "--config", join(dir, "hooknostic.config.mjs")], { cwd: dir, env: childEnv, stdio: "pipe" });
}

const markers = (path) =>
  existsSync(path)
    ? readFileSync(path, "utf8")
        .split("\n")
        .filter((line) => line.trim() !== "")
        .map((line) => JSON.parse(line))
    : [];

async function headless(r, argv, env) {
  const server = await startModelPlayback("anthropic-messages", "rewrite", [{ kind: "text", text: "ready" }]);
  const startedAt = Date.now();
  try {
    const result = await runProcess(binary, ["-p", "Reply with the single word ready.", "--model", "hooknostic-playback", ...argv], {
      cwd: r.project,
      env: probeEnv(server.baseUrl, r.configDir, env),
      timeoutMs: 120_000,
    }).catch((error) => ({ code: "timeout", stdout: "", stderr: String(error.message) }));
    return { startedAt, endedAt: Date.now(), exit: result.code, stderr: result.stderr.slice(-600) };
  } finally {
    await server.close();
  }
}

async function exitInteractively(r, argv, env) {
  const server = await startModelPlayback("anthropic-messages", "rewrite", [{ kind: "text", text: "ready" }]);
  const screen = createScreen();
  const term = spawnTui(binary, ["--model", "hooknostic-playback", ...argv], { cwd: r.project, env: probeEnv(server.baseUrl, r.configDir, env) });
  let endedAt;
  let exit;
  term.onExit(({ exitCode }) => {
    endedAt = Date.now();
    exit = exitCode;
  });
  term.onData((data) => void screen.write(data));
  let startedAt;
  let error;
  try {
    await walk(term, screen.read);
    await sleep(2_000);
    term.write("/exit");
    await sleep(SETTLE_MS * 2);
    startedAt = Date.now();
    term.write("\r");
    if (!(await until(() => endedAt !== undefined, 90_000))) error = "the session did not exit within 90 s";
  } catch (caught) {
    error = String(caught?.message ?? caught);
  } finally {
    if (endedAt === undefined) {
      try {
        term.kill();
      } catch {
        // already gone
      }
    }
    await server.close();
  }
  const tail = screen.read().split("\n").filter((line) => line.trim() !== "").slice(-6).join("\n");
  screen.dispose();
  return { startedAt, endedAt, exit, screenTail: tail, ...(error ? { error } : {}) };
}

/** The generated runtime alone, on the captured SessionEnd payload: node start-up plus dispatch. */
function coldStart(runtime, dir) {
  const input = readFileSync(join(REPO, "fixtures/claude/2.1/session-end.input.json"), "utf8");
  return Array.from({ length: 5 }, (_, index) => {
    const marker = join(dir, `cold-${index}.jsonl`);
    const startedAt = Date.now();
    execFileSync(process.execPath, [runtime], { input, env: withValues(cleanEnv(), { HKN_SESSIONEND_MARKER: marker, HKN_SESSIONEND_SLEEP_MS: "0" }), stdio: ["pipe", "pipe", "pipe"] });
    const endedAt = Date.now();
    const run = markers(marker).find((entry) => entry.phase === "run");
    return { wallMs: endedAt - startedAt, runEnteredAfterMs: run?.sinceProcessStartMs ?? null };
  });
}

for (const variant of variants) {
  const spec = VARIANTS[variant];
  const runs = [];
  let generated;
  let baseline;
  for (let attempt = 0; attempt < (spec.repeat ?? 1); attempt += 1) {
    const r = prepareRun(scratchRoot(scratch), `session-end-${variant}`, {}, {}, {}, { env: childEnv });
    let runtime;
    const argv = [];
    if (spec.delivery === "package") {
      const source = mkdtempSync(join(r.dir, "plugin-"));
      writeSource(source, { delivery: "package", output: "./dist/claude" });
      const pluginDir = join(source, "dist/claude");
      runtime = join(pluginDir, "runtime/hooknostic.mjs");
      generated ??= JSON.parse(readFileSync(join(pluginDir, "hooks/hooks.json"), "utf8")).hooks;
      argv.push("--plugin-dir", pluginDir);
    } else {
      writeSource(r.project, { delivery: "project", output: ".hooknostic/artifacts/claude" });
      runtime = join(r.project, ".hooknostic/artifacts/claude/runtime/hooknostic.mjs");
      generated ??= JSON.parse(readFileSync(join(r.project, ".claude/settings.json"), "utf8")).hooks;
    }
    baseline ??= coldStart(runtime, r.dir);
    const marker = join(r.dir, "session-end.jsonl");
    const env = { HKN_SESSIONEND_MARKER: marker, HKN_SESSIONEND_SLEEP_MS: String(spec.sleepMs), ...(spec.env ?? {}) };
    const session = spec.surface === "headless" ? await headless(r, argv, env) : await exitInteractively(r, argv, env);
    // A hook Claude stopped waiting for may still be running: give it its
    // sleep and some more before reading what it wrote.
    await sleep(spec.sleepMs + 4_000);
    const entries = markers(marker);
    const run = entries.find((entry) => entry.phase === "run");
    const done = entries.find((entry) => entry.phase === "done");
    const lastAlive = entries.filter((entry) => entry.phase === "alive").at(-1);
    runs.push({
      exit: session.exit,
      ...(session.error ? { error: session.error } : {}),
      sessionEndMs: session.startedAt === undefined || session.endedAt === undefined ? null : session.endedAt - session.startedAt,
      hookStarted: run !== undefined,
      reason: run?.reason ?? null,
      runEnteredAfterMs: run?.sinceProcessStartMs ?? null,
      hookFinished: done !== undefined,
      // Relative to the hook process's own start, so clock skew between the
      // probe and the hook does not enter.
      finishedAfterProcessStartMs: done === undefined || run === undefined ? null : done.at - run.processStartAt,
      // For a hook that never finished: its last heartbeat (every 100 ms).
      lastAliveAfterProcessStartMs: done !== undefined || lastAlive === undefined || run === undefined ? null : lastAlive.at - run.processStartAt,
      claudeExitedAfterProcessStartMs: run === undefined || session.endedAt === undefined ? null : session.endedAt - run.processStartAt,
      finishedAfterClaudeExitMs: done === undefined || session.endedAt === undefined ? null : done.at - session.endedAt,
      ...(session.screenTail !== undefined ? { screenTail: session.screenTail } : {}),
      ...(session.stderr ? { stderr: session.stderr } : {}),
    });
  }
  const observation = {
    delivery: spec.delivery,
    surface: spec.surface === "headless" ? "headless -p" : "interactive pty, /exit",
    hookSleepMs: spec.sleepMs,
    hookBudgetMs: HOOK_BUDGET_MS,
    env: spec.env ?? {},
    generatedSessionEnd: generated?.SessionEnd ?? null,
    coldStart: baseline,
    runs,
  };
  writeJson(join(outDir("session-end", version, variant), "summary.json"), { harness: "claude", version, platform: process.platform, variant, observation });
  const brief = runs
    .map((run) => `${run.hookStarted ? "started" : "-"}/${run.hookFinished ? "finished" : "cut"} end=${run.sessionEndMs}ms exitAfter=${run.claudeExitedAfterProcessStartMs} doneAfter=${run.finishedAfterProcessStartMs} lastAlive=${run.lastAliveAfterProcessStartMs}${run.error ? ` error=${run.error}` : ""}`)
    .join("; ");
  console.log(`[${version} ${variant}] timeout=${generated?.SessionEnd?.[0]?.hooks?.[0]?.timeout} cold=${baseline.map((b) => b.wallMs).join(",")} ${brief}`);
}
// node-pty can leave a handle open on Windows after its child exits.
process.exit(0);
