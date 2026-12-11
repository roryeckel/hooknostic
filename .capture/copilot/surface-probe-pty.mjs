#!/usr/bin/env node
// Interactive (TUI) half of surface-probe.mjs, under node-pty with an
// @xterm/headless screen, against the same loopback model and isolation.
//
//   node --experimental-strip-types .capture/copilot/surface-probe-pty.mjs progress [exec|exec-crlf|exec-noprogress|shell]
//   node --experimental-strip-types .capture/copilot/surface-probe-pty.mjs session-end
//
// --scratch <dir> names where the sessions run, each in its own new folder
// (surface-probe.mjs).
//
// progress: sessionStart, preToolUse, subagentStop and agentStop hooks each
// print a kept and a temporary {"type":"progress"} line, hold their final
// answer back for a moment, then answer {}. The first prompt runs an explore
// subagent through `task`. Every marker is searched on sampled screens (a
// temporary line may be cleared before the final screen), in the raw terminal
// stream with escape sequences stripped, in every file under COPILOT_HOME and
// in every loopback model request.
// Writes .capture/copilot/captured/surface/<build>/pty-<mode>/ (git-ignored).
// The terminal is owned by a host process of its own (scripts/pty-host.mjs,
// started by startPtyHost in scripts/pty-process.mjs),
// started with the session's checked environment in its folder, so nothing it
// starts, node-pty's Windows teardown helper included, inherits this runner's.
import { startPtyHost } from "../../scripts/pty-process.mjs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { stripVTControlCharacters } from "node:util";

import {
  answering,
  BIN,
  brief,
  BUILD,
  copilotEnv,
  NONCE,
  prepareProject,
  PROBE_ARGS,
  PROGRESS_LABELS,
  progressLines,
  save,
  shellForm,
  SUBAGENT_SCRIPT,
  surfaces,
} from "./surface-probe.mjs";

const REPO = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const { startModelPlayback } = await import(pathToFileURL(join(REPO, "packages/cli/test/harness-playback.ts")).href);
const requireFromCli = createRequire(join(REPO, "packages/cli/package.json"));
const { Terminal } = requireFromCli("@xterm/headless");

const COLS = 160;
const ROWS = 50;
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

function screen() {
  const terminal = new Terminal({ cols: COLS, rows: ROWS, scrollback: 4000, allowProposedApi: true });
  return {
    write: (data) => new Promise((done) => terminal.write(data, done)),
    text() {
      const buffer = terminal.buffer.active;
      return stripVTControlCharacters(
        Array.from({ length: buffer.length }, (_, row) => buffer.getLine(row)?.translateToString(true) ?? "").join("\n"),
      );
    },
  };
}

async function waitFor(read, predicate, timeout, label) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (predicate(read())) return true;
    await sleep(200);
  }
  console.log(`timed out waiting for ${label}`);
  return false;
}

/** Each distinct sampled screen (blank lines dropped), in order, for review. */
export function distinctScreens(samples) {
  const out = [];
  let last;
  for (const sample of samples) {
    const text = sample.text
      .split("\n")
      .filter((line) => line.trim() !== "")
      .join("\n");
    if (text === last) continue;
    last = text;
    out.push(`===== +${sample.at - samples[0].at}ms\n${text}`);
  }
  return out.join("\n");
}

const promptReady = (text) => text.split("\n").some((line) => line.trim() === "❯") && !text.slice(-2000).includes("Loading:");

/**
 * One interactive session: wait for the input line, submit `prompt`, sample
 * the screen until the loopback model has served `requests` agent turns and
 * the screen is idle, then /exit.
 */
export async function ptySession(paths, { script, prompt, modelId = "claude-sonnet-4.5", minRequests = 1, settleMs = 6000, onScreen }) {
  const playback = await startModelPlayback("openai-chat", "rewrite", script);
  const terminal = screen();
  const chunks = [];
  const samples = [];
  let exited = false;
  const child = startPtyHost(BIN, ["--allow-all-tools", "--disable-client-telemetry", "--no-auto-update"], {
    name: "xterm-256color",
    cols: COLS,
    rows: ROWS,
    cwd: paths.project,
    env: copilotEnv(playback.baseUrl, paths.home, { modelId, extra: { TERM: "xterm-256color" } }),
  });
  child.onData((data) => {
    chunks.push(data);
    void terminal.write(data);
  });
  child.onExit(() => {
    exited = true;
  });
  let sampling = true;
  const sampler = (async () => {
    while (sampling) {
      samples.push({ at: Date.now(), text: terminal.text() });
      await sleep(120);
    }
  })();
  try {
    await waitFor(() => terminal.text(), promptReady, 120_000, "main prompt");
    await sleep(1500);
    child.write(prompt);
    await sleep(400);
    child.write("\r");
    await waitFor(() => playback.requests.length, (count) => count >= minRequests, 60_000, "model requests");
    if (onScreen !== undefined) await onScreen({ child, terminal, playback });
    await sleep(settleMs);
  } finally {
    sampling = false;
    await sampler;
    try {
      child.write("/exit\r");
    } catch {
      // The TUI may already be gone.
    }
    await sleep(3000);
    if (!exited) {
      try {
        child.kill();
      } catch {
        // ConPTY teardown is best effort.
      }
    }
    await playback.close();
  }
  return { ansi: chunks.join(""), samples, final: terminal.text(), requests: playback.requests, errors: playback.errors };
}

/**
 * `progress [exec|exec-crlf|shell]`: the generated form (`exec` + `args`, the
 * default, lines ending LF as Node writes them), the same with CRLF line ends,
 * or a shell-form control, where the same command runs through the entry's
 * `powershell`/`bash` string. sessionStart's final answer carries an
 * additionalContext marker, so a run also shows whether the answer after the
 * progress lines was still parsed.
 */
async function progress([form = "exec"] = []) {
  let hooks;
  const mode = form === "exec" ? "pty-progress" : `pty-progress-${form}`;
  const eol = form === "exec-crlf" ? "\r\n" : "\n";
  const paths = prepareProject(mode, {
    hooks: ({ root }) => {
      hooks = answering(
        root,
        Object.fromEntries(
          PROGRESS_LABELS.map((name) => [
            name,
            {
              // exec-noprogress: the control, the same final answer alone.
              lines:
                form === "exec-noprogress"
                  ? [name === "sessionStart" ? { additionalContext: `HKN-PCTX-${NONCE}` } : {}]
                  : progressLines(name, name === "sessionStart" ? { additionalContext: `HKN-PCTX-${NONCE}` } : {}),
              sleepMs: 2500,
              eol,
            },
          ]),
        ),
      );
      return Object.fromEntries(
        PROGRESS_LABELS.map((name) => {
          const entry = hooks.entry(name);
          return [name, [form.startsWith("exec") ? entry : shellForm(entry)]];
        }),
      );
    },
  });
  const run = await ptySession(paths, {
    script: SUBAGENT_SCRIPT,
    prompt: "Run the probe subagent, then stop.",
    minRequests: 3,
    settleMs: 8000,
  });
  const stream = stripVTControlCharacters(run.ansi);
  const found = {};
  for (const name of PROGRESS_LABELS) {
    for (const kind of ["keep", "temp"]) {
      const marker = `HKN-PROG-${NONCE}-${name}-${kind}`;
      const sightings = run.samples.filter((sample) => sample.text.includes(marker));
      found[`${name}-${kind}`] = {
        ...surfaces(marker, { home: paths.home, requests: run.requests }),
        screen: sightings.length > 0 ? [sightings[0].text.split("\n").find((line) => line.includes(marker)).trim()] : [],
        sampledFor: sightings.length,
        onFinalScreen: run.final.includes(marker),
        inStream: stream.includes(marker),
      };
    }
  }
  found["sessionStart-final-additionalContext"] = {
    ...surfaces(`HKN-PCTX-${NONCE}`, { home: paths.home, requests: run.requests }),
    screen: [],
    sampledFor: run.samples.filter((sample) => sample.text.includes(`HKN-PCTX-${NONCE}`)).length,
    onFinalScreen: false,
    inStream: stream.includes(`HKN-PCTX-${NONCE}`),
  };
  const fired = hooks.read().map((record) => record.label);
  save(mode, "final.txt", run.final);
  save(mode, "screens.txt", distinctScreens(run.samples));
  save(mode, "stream.ansi", run.ansi);
  save(mode, "requests.json", run.requests);
  save(mode, "summary.json", { build: BUILD, nonce: NONCE, fired, errors: run.errors, found });
  console.log(`[pty progress] fired=${fired.join(",")} errors=${run.errors.length} requests=${run.requests.length}`);
  for (const [key, where] of Object.entries(found)) {
    console.log(`  ${key}: ${brief(where)} sampled=${where.sampledFor} final=${where.onFinalScreen} stream=${where.inStream}${where.screen.length ? ` | ${where.screen[0]}` : ""}`);
  }
}

/**
 * `session-end`: does sessionEnd fire for a TUI session closed with /exit
 * before its first prompt (changelog 1.0.115 says no longer), and for one
 * closed after a prompt (the control)?
 */
async function sessionEnd() {
  const summary = {};
  for (const variant of ["no-prompt", "one-prompt"]) {
    let hooks;
    const paths = prepareProject(`pty-session-end-${variant}`, {
      hooks: ({ root }) => {
        hooks = answering(root, { sessionStart: { lines: [{}] }, sessionEnd: { lines: [{}] } });
        return { sessionStart: [hooks.entry("sessionStart")], sessionEnd: [hooks.entry("sessionEnd")] };
      },
    });
    const playback = await startModelPlayback("openai-chat", "rewrite", [{ kind: "text", text: "ready" }]);
    const terminal = screen();
    let exited = false;
    const child = startPtyHost(BIN, ["--allow-all-tools", "--disable-client-telemetry", "--no-auto-update"], {
      name: "xterm-256color",
      cols: COLS,
      rows: ROWS,
      cwd: paths.project,
      env: copilotEnv(playback.baseUrl, paths.home, { modelId: "claude-sonnet-4.5", extra: { TERM: "xterm-256color" } }),
    });
    child.onData((data) => void terminal.write(data));
    child.onExit(() => {
      exited = true;
    });
    try {
      await waitFor(() => terminal.text(), promptReady, 120_000, "main prompt");
      await sleep(1500);
      if (variant === "one-prompt") {
        child.write("Reply with the word ready.");
        await sleep(400);
        child.write("\r");
        await waitFor(() => playback.requests.length, (count) => count > 0, 60_000, "model request");
        await sleep(3000);
      }
      child.write("/exit");
      await sleep(400);
      child.write("\r");
      await waitFor(() => exited, (done) => done, 30_000, "exit");
      // sessionEnd may be dispatched as the process winds down.
      await sleep(3000);
    } finally {
      if (!exited) {
        try {
          child.kill();
        } catch {
          // ConPTY teardown is best effort.
        }
      }
      await playback.close();
    }
    const records = hooks.read();
    summary[variant] = {
      exited,
      requests: playback.requests.length,
      fired: records.map((record) => record.label),
      sessionEndReason: records.find((record) => record.label === "sessionEnd")?.received?.reason ?? null,
    };
    console.log(`[pty session-end ${variant}] exited=${exited} requests=${playback.requests.length} fired=${summary[variant].fired.join(",") || "none"} reason=${summary[variant].sessionEndReason}`);
  }
  save("pty-session-end", "summary.json", { build: BUILD, summary });
}

const MODES = { progress, "session-end": sessionEnd };

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [mode, ...rest] = PROBE_ARGS;
  console.log(`${BUILD} (${BIN}) nonce ${NONCE}`);
  if (!(mode in MODES)) {
    console.error(`unknown mode ${mode}; known: ${Object.keys(MODES).join(", ")}`);
    process.exit(2);
  }
  await MODES[mode](rest);
  process.exit(0);
}
