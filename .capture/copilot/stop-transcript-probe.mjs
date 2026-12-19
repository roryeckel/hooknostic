#!/usr/bin/env node
// What the file a Copilot stop hook's payload names (`transcriptPath`) holds
// when the hook starts, over the loopback model only.
//
// usage (README, "Stop transcript (stop-transcript-probe.mjs)"):
//   COPILOT_BINARY=<prefix>/node_modules/@github/copilot-<platform>/copilot[.exe] \
//   node .capture/copilot/stop-transcript-probe.mjs --prefix <prefix> --scratch <dir> [--repeat <n>] [--latency <ms>] [--hook-delay <ms>] [case or group...]
//
// Each case (stop-transcript.mjs CASES) is one session of one or two headless
// `-p` processes, the second resuming the first's session, against a scripted
// loopback model (stop-transcript-model.mjs). The `tui` cases, run only when
// named, drive one interactive process in a terminal instead (a pty host of
// its own, scripts/pty-process.mjs), typing each prompt in turn.
//
// A session's native stop hook, in the generated form (`exec: "node"` with
// `args`), reads its payload, at once reads the file the payload names and
// keeps those exact bytes, samples the file's size for 1.5 s, keeping the file
// at each change, and reads it again (STOP_TRANSCRIPT_HOOK_SOURCE). Every step
// of a script says a marker of its own, so what a read holds is judged against
// what the model said.
//
// - `--repeat <n>` runs each case that many times.
// - `--latency <ms>` holds each model step's answer back that long. The
//   loopback model answers at once, which no real model does, and Copilot
//   writes its transcript in batches: with no latency a session's first stop
//   comes before the file exists.
// - `--hook-delay <ms>` holds the hook's first read back, to stand for a hook
//   program that takes longer to start than this one.
//
// Safeguards, as stop-prevent-probe.mjs and surface-probe.mjs's patch-rewrite:
// - COPILOT_BINARY must be a native build installed with `npm install
//   --prefix <prefix>`, never the account's global install
//   (assertScratchInstall), checked before Copilot starts for `--version`;
// - the sessions run in a fresh folder under --scratch (freshRunFolder), each
//   in a Copilot launch of its own folder (isolation.mjs: its own home,
//   application data, temp, git and XDG folders beside the project, and its
//   own COPILOT_HOME), the model being the loopback server;
// - every Copilot start, `--version` included, sets COPILOT_OFFLINE=true, so
//   Copilot attempts no GitHub authentication even where the machine holds a
//   stored login (README, "Account isolation");
// - after each process, the session's process logs must show no sign-in and
//   no account or policy fetch (assertNoCopilotAccount) and must report
//   offline mode; otherwise the session is recorded as discarded and the probe
//   stops there with exit 5 (ACCOUNT_CHECK_EXIT).
//
// Writes each session's observation and the run's summary.json to the run
// folder, and copies them to captured/stop-transcript/<build>/<run>/, with
// each stop's payload and snapshot bytes; the session folders, Copilot's homes
// and logs included, stay in the run folder. Exits 0 when every session ran
// and passed its account check; what the snapshots held is the summary's to
// say, not the exit code's.
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";

import { assertNoCopilotAccount } from "../../scripts/copilot-account-check.mjs";
import { freshRunFolder } from "../../scripts/drive-capture-session-utils.mjs";
import { assertScratchInstall, npmGlobalModules, toolEnvironment, toolFolder } from "../../scripts/isolated-launch.mjs";
import { startPtyHost } from "../../scripts/pty-process.mjs";
import { copilotEnvironment, copilotLaunch, copilotVersion, runInLaunch } from "./isolation.mjs";
import { takeScratch } from "./scratch-option.mjs";
import { startScriptedModel, trimmedRequest } from "./stop-transcript-model.mjs";
import {
  ACCOUNT_CHECK_EXIT,
  CASES,
  epochMs,
  eventOutline,
  messageText,
  offlineIndicators,
  readSnapshot,
  selectCases,
  STOP_TRANSCRIPT_HOOK_SOURCE,
  stopRules,
} from "./stop-transcript.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const USAGE =
  "usage: COPILOT_BINARY=<native build in prefix> stop-transcript-probe.mjs --prefix <npm prefix> --scratch <dir> [--repeat <n>] [--latency <ms>] [--hook-delay <ms>] [case or group...]";

/** `flag <value>` taken out of `argv`: the value, and the other arguments in order. */
function takeValue(argv, flag) {
  const at = argv.indexOf(flag);
  if (at === -1) return { value: undefined, rest: argv };
  if (argv[at + 1] === undefined || argv[at + 1].startsWith("--")) throw new Error(`${flag} needs a value`);
  return { value: argv[at + 1], rest: [...argv.slice(0, at), ...argv.slice(at + 2)] };
}

let scratch;
let prefix;
let repeat;
let latency;
let hookDelay;
let names;
try {
  const first = takeScratch(process.argv.slice(2));
  const second = takeValue(first.rest, "--prefix");
  const third = takeValue(second.rest, "--repeat");
  scratch = first.scratch;
  prefix = second.value === undefined ? undefined : resolve(second.value);
  repeat = third.value === undefined ? 1 : Number(third.value);
  if (!Number.isInteger(repeat) || repeat < 1) throw new Error("--repeat needs a whole number, 1 or more");
  const fourth = takeValue(third.rest, "--latency");
  latency = fourth.value === undefined ? 0 : Number(fourth.value);
  if (!Number.isInteger(latency) || latency < 0) throw new Error("--latency needs a whole number of milliseconds");
  const fifth = takeValue(fourth.rest, "--hook-delay");
  hookDelay = fifth.value === undefined ? 0 : Number(fifth.value);
  if (!Number.isInteger(hookDelay) || hookDelay < 0) throw new Error("--hook-delay needs a whole number of milliseconds");
  names = selectCases(fifth.rest);
} catch (error) {
  console.error(`${error.message}\n${USAGE}`);
  process.exit(2);
}
const binary = process.env.COPILOT_BINARY;
if (prefix === undefined || scratch === undefined || binary === undefined) {
  console.error(USAGE);
  process.exit(2);
}

/** What every Copilot start here adds: offline mode, so no GitHub authentication is attempted. */
const OFFLINE = Object.freeze({ COPILOT_OFFLINE: "true" });

// Before Copilot starts for the first time.
const BIN = resolve(binary);
assertScratchInstall(BIN, prefix, npmGlobalModules());
const run = freshRunFolder(scratch, "copilot-stop-transcript");
console.log(`run folder: ${run}`);
const BUILD = copilotVersion(BIN, run, { extra: { ...OFFLINE } });
const VERSION = BUILD.match(/\d+\.\d+\.\d+/)?.[0] ?? "unknown";
const NONCE = randomBytes(3).toString("hex");
console.log(`${BUILD} (${BIN}) nonce ${NONCE}`);

/** BYOK settings for the loopback model, as surface-probe.mjs's copilotEnv, plus offline mode. */
function copilotEnv(baseUrl, paths, { modelId, wire }, extra = {}) {
  return copilotEnvironment(paths.launch, paths.project, {
    extra: {
      COPILOT_AUTO_UPDATE: "false",
      COPILOT_ALLOW_ALL: "true",
      COPILOT_PROVIDER_BASE_URL: `${baseUrl}/v1`,
      COPILOT_PROVIDER_TYPE: "openai",
      COPILOT_PROVIDER_WIRE_API: wire,
      COPILOT_PROVIDER_API_KEY: "hooknostic-playback",
      COPILOT_PROVIDER_MODEL_ID: modelId,
      COPILOT_PROVIDER_WIRE_MODEL: "hooknostic-playback",
      COPILOT_PROVIDER_MAX_PROMPT_TOKENS: "128000",
      COPILOT_PROVIDER_MAX_OUTPUT_TOKENS: "8192",
      ...extra,
      ...OFFLINE,
    },
  });
}

/** A session's folder: a disposable git project with the stop hook's entries, its own COPILOT_HOME, and its launch. */
function prepareSession(label, spec) {
  const root = join(run, label);
  const project = join(root, "project");
  const home = join(root, "copilot-home");
  const records = join(root, "records");
  mkdirSync(join(project, ".github", "hooks"), { recursive: true });
  mkdirSync(records, { recursive: true });
  writeFileSync(join(project, "README.md"), "# copilot stop transcript probe\n");
  writeFileSync(join(project, "seed.txt"), "alpha\nbeta\n");
  const hook = join(root, "stop-transcript-hook.mjs");
  writeFileSync(hook, STOP_TRANSCRIPT_HOOK_SOURCE, "utf8");
  const reason = `HKN-ST-${NONCE}-${label}-block-reason: continue working, then stop.`;
  // The form Hooknostic generates: `exec` and `args`, no shell.
  const entry = (name, mode) => ({ type: "command", exec: "node", args: [hook, records, name, mode, reason, String(hookDelay)], timeoutSec: 30 });
  const which = spec.hooks ?? "camel";
  const hooks = {
    ...(which === "pascal" ? {} : { agentStop: [entry("agentStop", spec.mode ?? "none")] }),
    ...(which === "camel" ? {} : { Stop: [entry("Stop", "none")] }),
  };
  writeFileSync(join(project, ".github", "hooks", "probe.json"), JSON.stringify({ version: 1, hooks }, null, 2));
  const launch = copilotLaunch(root, { home });
  runInLaunch(launch, "git", ["init", "-q"], { cwd: project });
  runInLaunch(launch, "git", ["config", "core.autocrlf", "false"], { cwd: project });
  runInLaunch(launch, "git", ["add", "-A"], { cwd: project });
  runInLaunch(launch, "git", ["-c", "user.email=capture@example.invalid", "-c", "user.name=capture", "commit", "-qm", "probe"], { cwd: project });
  return { root, project, home, records, launch, reason, hooks };
}

/**
 * One Copilot process, bounded, started in the session's project with the
 * environment built for that folder as it starts: its exit code (or
 * "timeout"), output, and how long it ran.
 */
function runCopilot(args, { paths, baseUrl, spec, timeoutMs = 240_000 }) {
  return new Promise((done) => {
    const startedAt = Date.now();
    const child = spawn(BIN, args, { cwd: paths.project, env: copilotEnv(baseUrl, paths, spec), stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    child.stdout.setEncoding("utf8").on("data", (chunk) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr += chunk));
    const timer = setTimeout(() => {
      timedOut = true;
      // The whole tree: Copilot's tools and hooks would outlive child.kill().
      if (process.platform === "win32" && child.pid !== undefined && child.exitCode === null) {
        spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { cwd: toolFolder(), env: toolEnvironment(), stdio: "ignore", windowsHide: true });
      } else child.kill("SIGKILL");
    }, timeoutMs);
    child.on("error", (error) => {
      clearTimeout(timer);
      done({ code: "spawn-error", stdout, stderr: `${stderr}${error.message}`, ms: Date.now() - startedAt });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      done({ code: timedOut ? "timeout" : code, stdout, stderr, ms: Date.now() - startedAt });
    });
  });
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/**
 * What a TUI start sets beside the loopback settings: the terminal's type,
 * and none of the host terminal's identity (TERM_PROGRAM, VSCODE_*, WT_*).
 * With it, 1.0.129 opens a "Set up terminal for multi-line input" dialog for
 * the terminal it detects, which takes the typed prompt's keys.
 */
function terminalSettings(env = process.env) {
  const host = Object.keys(env).filter((name) => /^(?:TERM_PROGRAM|VSCODE_|WT_)/i.test(name));
  return { ...Object.fromEntries(host.map((name) => [name, null])), TERM: "xterm-256color" };
}

/**
 * One interactive Copilot process in a terminal: wait for the input line,
 * type each of `prompts` and Enter, each once the stop hook of the one before
 * has written its record (`stops()` counts them; `requests()` counts the
 * model's requests, to tell a prompt that was submitted), then `/exit`. The
 * terminal belongs to a host process of its own (scripts/pty-host.mjs,
 * started by startPtyHost in scripts/pty-process.mjs), started in the
 * session's project with the environment built for that folder as it starts.
 * Returns what runCopilot does, the final screen as its output; a run that
 * never showed its input line, or never drew a stop, says so as its exit.
 */
async function runCopilotTui(args, { paths, baseUrl, spec, prompts, stops, requests }) {
  const { Terminal } = createRequire(join(HERE, "..", "..", "packages", "cli", "package.json"))("@xterm/headless");
  const terminal = new Terminal({ cols: 160, rows: 50, scrollback: 4000, allowProposedApi: true });
  const screen = () => {
    const buffer = terminal.buffer.active;
    return stripVTControlCharacters(Array.from({ length: buffer.length }, (_, row) => buffer.getLine(row)?.translateToString(true) ?? "").join("\n"));
  };
  const until = async (test, ms) => {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      if (test()) return true;
      await sleep(200);
    }
    return test();
  };
  const startedAt = Date.now();
  let exit;
  const child = startPtyHost(BIN, args, { name: "xterm-256color", cols: 160, rows: 50, cwd: paths.project, env: copilotEnv(baseUrl, paths, spec, terminalSettings()) });
  child.onData((data) => terminal.write(data));
  child.onExit((value) => {
    exit = value;
  });
  // The input line, as surface-probe-pty.mjs reads it.
  const promptReady = () => screen().split("\n").some((row) => row.trim() === "\u276f") && !screen().slice(-2000).includes("Loading:");
  let problem;
  // The screen as it stood before /exit: what a run that went wrong showed.
  let shown = "";
  try {
    if (!(await until(promptReady, 120_000))) problem = "the input line never showed";
    for (const [index, prompt] of prompts.entries()) {
      if (problem !== undefined) break;
      await sleep(1500);
      // Typed until the screen shows it: a TUI still drawing drops keys.
      let typed = false;
      for (let attempt = 0; attempt < 4 && !typed; attempt += 1) {
        child.write(prompt);
        typed = await until(() => screen().includes(prompt), 5_000);
      }
      if (!typed) {
        problem = `prompt ${index + 1} never showed on the screen`;
        break;
      }
      const before = requests();
      child.write("\r");
      // Enter again only while no model request has followed.
      if (!(await until(() => requests() > before, 8_000))) child.write("\r");
      if (!(await until(() => stops() > index, 90_000))) problem = `no stop hook record after prompt ${index + 1}`;
    }
    await sleep(1500);
  } finally {
    shown = screen();
    try {
      child.write("/exit\r");
    } catch {
      // The TUI may already be gone.
    }
    if (!(await until(() => exit !== undefined, 10_000))) {
      try {
        child.kill();
      } catch {
        // ConPTY teardown is best effort.
      }
      await until(() => exit !== undefined, 5_000);
    }
  }
  return { code: problem ?? exit?.exitCode ?? "killed", stdout: shown.split("\n").filter((row) => row.trim() !== "").join("\n"), stderr: "", ms: Date.now() - startedAt };
}

/** Every file under `dir`, relative to it. */
function filesUnder(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name).slice(dir.length + 1));
}

/** The session's process logs, as text. */
function processLogs(home) {
  const dir = join(home, "logs");
  return existsSync(dir)
    ? readdirSync(dir)
        .filter((name) => /^process-.*\.log$/.test(name))
        .map((name) => readFileSync(join(dir, name), "utf8"))
    : [];
}

/**
 * One stop, read: the payload, every read the hook kept, and what each rule
 * yields on each. `expected` is the marker the stop's turn ended on (null:
 * its last model step said nothing; undefined: the case states none).
 * `markers` is every marker text of the session, so a rule's result is named
 * by the step that said it.
 *
 * `outcome` says when the snapshot first held this stop's own hook.start,
 * and with it everything the turn wrote before the hook ran:
 * `found-at-start`, `not-yet-flushed` (it landed in a later read, within
 * 1.5 s), `file-missing` (the first read found no file) or `never-flushed`.
 */
function readStop(record, paths, expected, markers) {
  let payload;
  try {
    payload = JSON.parse(record.stdin);
  } catch {
    payload = undefined;
  }
  const named = (value) =>
    value === null || value === undefined ? value : (Object.entries(markers).find(([, marker]) => marker === value)?.[0] ?? `other: ${String(value).slice(0, 120)}`);
  const snapshot = (reading) => {
    if (!reading.exists) return { exists: false, error: reading.error };
    if (reading.file === undefined) return { exists: true, bytes: reading.bytes, sameAsStart: true };
    const read = readSnapshot(readFileSync(join(paths.records, reading.file)));
    const rules = stopRules(read.events, payload);
    return {
      exists: true,
      file: reading.file,
      bytes: read.bytes,
      endsWithNewline: read.endsWithNewline,
      lines: read.lines,
      everyLineParses: read.everyLineParses,
      partialLastLine: read.partialLastLine,
      types: read.events.map((event) => event?.type ?? "<unparsed>"),
      texts: read.events.flatMap((event, index) => (messageText(event) === undefined ? [] : [{ line: index, text: named(messageText(event)), agentId: event.agentId ?? null }])),
      rules: {
        settled: rules.settled,
        hookStartLine: rules.hookStartLine,
        naive: named(rules.naive),
        sinceUserMessage: named(rules.sinceUserMessage),
        lastStep: named(rules.lastStep),
        lastStepWhy: rules.lastStepWhy,
        thisTurn: named(rules.thisTurn),
        chain: rules.chain,
      },
    };
  };
  const start = snapshot(record.start);
  const changes = (record.changes ?? []).map((change) => ({ ms: change.ms, ...snapshot(change) }));
  const later = snapshot(record.later);
  // The first read that held this stop's own hook.start, and when.
  const reads = [{ ms: 0, ...start }, ...changes, { ms: record.later.at - record.start.at, ...(later.sameAsStart === true ? start : later) }];
  const settledRead = reads.find((read) => read.exists && read.rules?.settled === true);
  const stamp = epochMs(payload?.timestamp);
  const readAfterStampMs = stamp === undefined ? null : record.start.at - stamp;
  let outcome;
  if (!start.exists) outcome = "file-missing";
  else if (start.rules.settled) outcome = "found-at-start";
  else if (settledRead !== undefined) outcome = "not-yet-flushed";
  else outcome = "never-flushed";
  const settled = settledRead?.rules ?? null;
  return {
    id: record.id,
    label: record.label,
    subagent: record.subagent,
    blocked: record.blocked,
    answer: record.answer,
    pathKey: record.pathKey,
    payload,
    // From the payload's timestamp to the hook process's start, its first read, and the read that held the hook.start.
    processStartAfterStampMs: stamp === undefined ? null : record.processStartedAt - stamp,
    readAfterStampMs,
    settledAfterReadMs: settledRead?.ms ?? null,
    settledAfterStampMs: settledRead === undefined || readAfterStampMs === null ? null : readAfterStampMs + settledRead.ms,
    expected,
    outcome,
    // What a read with no wait yields, and what the settled read yields.
    atStart: start.exists ? { naive: start.rules.naive, sinceUserMessage: start.rules.sinceUserMessage, lastStep: start.rules.lastStep } : null,
    settled: settled === null ? null : { naive: settled.naive, sinceUserMessage: settled.sinceUserMessage, lastStep: settled.lastStep, lastStepWhy: settled.lastStepWhy, thisTurn: settled.thisTurn, chain: settled.chain },
    lastStepCorrect: expected === undefined || settled === null ? null : settled.lastStep === expected,
    start,
    sizes: record.sizes,
    changes,
    later,
  };
}

const observations = [];
let discarded;
for (const name of names) {
  const spec = CASES[name];
  for (let round = 1; round <= repeat && discarded === undefined; round += 1) {
    const label = repeat === 1 ? name : `${name}-${round}`;
    const paths = prepareSession(label, spec);
    const markers = {};
    const mark = (step) => (markers[step] ??= `HKN-ST-${NONCE}-${label}-${step}`);
    const ctx = { project: paths.project, mark };
    const model = await startScriptedModel({ steps: [], latencyMs: latency });
    const processes = [];
    let sessionId;
    try {
      for (const [index, part] of spec.runs.entries()) {
        model.script(part.steps(ctx), part.overrun ?? spec.overrun ?? { text: "HKN-OVERRUN" });
        const served = model.served.length;
        const prompts = ["Do the scripted step, then stop.", "Do the next scripted step, then stop."];
        const common = ["--allow-all-tools", "--disable-client-telemetry", "--no-auto-update"];
        let result;
        if (spec.tui) {
          const stopLog = join(paths.records, "records.jsonl");
          result = await runCopilotTui(common, {
            paths,
            baseUrl: model.baseUrl,
            spec,
            prompts: prompts.slice(0, part.prompts),
            stops: () => (existsSync(stopLog) ? readFileSync(stopLog, "utf8").split("\n").filter((row) => row.trim() !== "").length : 0),
            requests: () => model.served.length,
          });
        } else {
          // 1.0.129 refuses --trust-folder beside --resume; COPILOT_ALLOW_ALL
          // trusts the folder for both (README, "Hook wire facts").
          const session = part.resume ? [`--resume=${sessionId}`] : ["--trust-folder"];
          result = await runCopilot([...session, ...common, "-p", prompts[index]], { paths, baseUrl: model.baseUrl, spec });
        }
        // Before anything is read: this session's own process logs must show
        // no account and must report offline mode.
        let account;
        try {
          account = assertNoCopilotAccount(paths.home, `stop-transcript ${label}`);
        } catch (error) {
          account = { failed: String(error.message) };
        }
        const offline = offlineIndicators(processLogs(paths.home));
        processes.push({
          resume: part.resume === true,
          exit: result.code,
          ms: result.ms,
          requests: model.served.slice(served).map((request) => ({ at: request.at, path: request.path, agent: request.agent, step: request.step, status: request.status })),
          account,
          offline,
          tail: (result.stdout + result.stderr).slice(spec.tui ? -6000 : -1500),
        });
        if (account.failed !== undefined || !offline.offlineMode) {
          discarded = { session: label, account, offline };
          break;
        }
        // The session to resume: the one folder that holds a transcript.
        const state = join(paths.home, "session-state");
        const sessions = existsSync(state) ? readdirSync(state).filter((entry) => existsSync(join(state, entry, "events.jsonl"))) : [];
        if (sessionId === undefined) sessionId = sessions[0];
        if (sessionId === undefined) break;
      }
    } finally {
      await model.close();
    }

    const log = join(paths.records, "records.jsonl");
    const records = existsSync(log)
      ? readFileSync(log, "utf8")
          .split("\n")
          .filter((line) => line.trim() !== "")
          .map((line) => JSON.parse(line))
          .sort((a, b) => a.start.at - b.start.at)
      : [];
    // Each stop's expectation, in the order the case lists them, counted per
    // entry (agentStop and Stop each see every stop).
    const seen = {};
    const stops = records.map((record) => {
      const kind = record.subagent ? "subagent" : "top";
      const key = `${record.label}:${kind}`;
      const position = seen[key] ?? 0;
      seen[key] = position + 1;
      const list = spec.expect?.[kind];
      return readStop(record, paths, list === undefined ? undefined : list[position], markers);
    });
    // The transcripts as the session left them, once every process had exited.
    const transcripts = filesUnder(join(paths.home, "session-state"))
      .filter((file) => basename(file) === "events.jsonl")
      .map((file) => {
        const read = readSnapshot(readFileSync(join(paths.home, "session-state", file)));
        return {
          file,
          bytes: read.bytes,
          endsWithNewline: read.endsWithNewline,
          lines: read.lines,
          everyLineParses: read.everyLineParses,
          events: read.events.map((event) => eventOutline(event)),
        };
      });
    const observation = {
      case: name,
      label,
      round,
      build: VERSION,
      latencyMs: latency,
      hookDelayMs: hookDelay,
      modelId: spec.modelId,
      wire: spec.wire,
      surface: spec.tui ? "tui" : "headless",
      hooks: paths.hooks,
      mode: spec.mode ?? "none",
      markers,
      reason: paths.reason,
      sessionId: sessionId ?? null,
      folder: paths.root,
      discarded: discarded?.session === label,
      processes,
      stops,
      sessionStateFiles: filesUnder(join(paths.home, "session-state")).map((file) => ({ file, bytes: statSync(join(paths.home, "session-state", file)).size })),
      transcripts,
      requests: model.served.map((request) => ({ at: request.at, path: request.path, agent: request.agent, step: request.step, status: request.status, body: trimmedRequest(request.body) })),
    };
    observations.push(observation);
    writeFileSync(join(run, `${label}.json`), `${JSON.stringify(observation, null, 2)}\n`);
    console.log(
      `[${label}] exits=${processes.map((entry) => entry.exit).join(",")} stops=${stops.length}` +
        ` logs=${processes.at(-1)?.offline.logs ?? 0} offline=${processes.every((entry) => entry.offline.offlineMode)}`,
    );
    for (const stop of stops) {
      console.log(
        `    ${stop.label}${stop.subagent ? "/sub" : ""}: ${stop.outcome} read+${stop.readAfterStampMs}ms settled+${stop.settledAfterStampMs}ms` +
          ` expected=${JSON.stringify(stop.expected)} lastStep=${JSON.stringify(stop.settled?.lastStep ?? null)} thisTurn=${JSON.stringify(stop.settled?.thisTurn ?? null)}` +
          ` naive=${JSON.stringify(stop.settled?.naive ?? null)} | at start: naive=${JSON.stringify(stop.atStart?.naive ?? null)} lastStep=${JSON.stringify(stop.atStart?.lastStep ?? null)}`,
      );
    }
    if (discarded !== undefined) console.error(`ACCOUNT OR OFFLINE CHECK FAILED: ${JSON.stringify(discarded)}`);
  }
  if (discarded !== undefined) break;
}

const summary = {
  build: BUILD,
  version: VERSION,
  binary: BIN,
  platform: process.platform,
  node: process.version,
  nonce: NONCE,
  offline: OFFLINE,
  repeat,
  latencyMs: latency,
  hookDelayMs: hookDelay,
  cases: names,
  discarded: discarded ?? null,
  sessions: observations.map((observation) => ({
    label: observation.label,
    case: observation.case,
    exits: observation.processes.map((entry) => entry.exit),
    processLogs: observation.processes.at(-1)?.offline.logs ?? 0,
    offline: observation.processes.every((entry) => entry.offline.offlineMode && entry.offline.noAuthenticatedHost && entry.offline.policySourceNone),
    stops: observation.stops.map((stop) => ({
      label: stop.label,
      subagent: stop.subagent,
      blocked: stop.blocked,
      pathKey: stop.pathKey,
      expected: stop.expected,
      outcome: stop.outcome,
      readAfterStampMs: stop.readAfterStampMs,
      settledAfterStampMs: stop.settledAfterStampMs,
      atStart: stop.atStart,
      settled: stop.settled,
      lastStepCorrect: stop.lastStepCorrect,
    })),
  })),
};
writeFileSync(join(run, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`);

// The records only: each session's observation, and each stop's snapshot
// bytes as the hook kept them. Copilot's homes and logs stay in the run folder.
const kept = join(HERE, "captured", "stop-transcript", VERSION, basename(run));
mkdirSync(kept, { recursive: true });
cpSync(join(run, "summary.json"), join(kept, "summary.json"));
for (const observation of observations) {
  cpSync(join(run, `${observation.label}.json`), join(kept, `${observation.label}.json`));
  const records = join(observation.folder, "records");
  if (existsSync(records)) cpSync(records, join(kept, `${observation.label}.records`), { recursive: true });
}
console.log(`-> ${kept}`);
if (discarded !== undefined) process.exit(ACCOUNT_CHECK_EXIT);
process.exit(observations.every((observation) => observation.processes.length > 0) ? 0 : 1);
