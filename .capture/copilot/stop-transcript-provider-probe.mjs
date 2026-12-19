#!/usr/bin/env node
// The stop-transcript probe against a real model: what the file a Copilot stop
// hook's payload names holds when the hook starts, where the model's reply
// streams over seconds. stop-transcript-probe.mjs is the loopback half, and
// stays the one that passes nothing on; this one drives the provider its
// caller names.
//
// usage (README, "Stop transcript", "With a real model"):
//   COPILOT_BINARY=<prefix>/node_modules/@github/copilot-<platform>/copilot[.exe] \
//   node .capture/copilot/stop-transcript-provider-probe.mjs --prefix <prefix> --scratch <dir> \
//     --pass COPILOT_PROVIDER_BASE_URL,COPILOT_PROVIDER_API_KEY,... [--repeat <n>] [case...]
//
// The provider is the environment's: Copilot gets only the variables `--pass`
// names (isolation.mjs), a BYOK endpoint's `COPILOT_PROVIDER_*` set, read from
// this process's environment, never from a command line. With none there is
// no model, so the probe refuses to start. The runner adds its own settings
// after them: no auto-update, tools allowed, and COPILOT_OFFLINE=true, so
// Copilot attempts no GitHub authentication whatever endpoint the model is on.
//
// A real model cannot be scripted. Each case's prompt asks for a marker line
// (stop-transcript-provider.mjs PROVIDER_CASES), and what the model said is
// read afterwards from two places the hook's reads do not depend on: what
// `-p` printed on stdout, and the message the stop's own hook.start links to
// in the session's final transcript. The stop hook is stop-transcript.mjs's,
// unchanged. While each Copilot process runs, the runner also watches the
// transcript, recording every moment the file grew and what was added, so a
// message written before it was whole would be seen.
//
// Safeguards, as stop-transcript-probe.mjs:
// - COPILOT_BINARY must be a native build installed with `npm install
//   --prefix <prefix>` (assertScratchInstall), checked before Copilot starts;
// - a fresh run folder under --scratch, each session in a Copilot launch of
//   its own folder with its own COPILOT_HOME;
// - every Copilot start, `--version` included, sets COPILOT_OFFLINE=true;
// - after each process, the session's process logs must show no sign-in and no
//   account or policy fetch and must report offline mode, or the probe stops
//   with exit 5 (ACCOUNT_CHECK_EXIT);
// - no passed value that is a credential (a name holding KEY, TOKEN, SECRET or
//   PASSWORD) may be in anything the session left: every file of the session's
//   folder and the session's own record are searched for it. A session where
//   one is found is not copied to captured/, its record is not written, and
//   the probe stops with exit 6, naming the kind of file, never the value.
//
// After each session's checks, the runtime Copilot unpacked into the session's
// own cache folder is removed; logs, session state and records stay. Records
// go to captured/stop-transcript-provider/<build>/<run>/.
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { assertNoCopilotAccount } from "../../scripts/copilot-account-check.mjs";
import { freshRunFolder } from "../../scripts/drive-capture-session-utils.mjs";
import { assertScratchInstall, npmGlobalModules, toolEnvironment, toolFolder } from "../../scripts/isolated-launch.mjs";
import { copilotEnvironment, copilotLaunch, copilotVersion, runInLaunch, takePass } from "./isolation.mjs";
import { takeScratch } from "./scratch-option.mjs";
import { linkedMessage, modelSteps, PROVIDER_CASES, printedMatches, readProviderStop, selectProviderCases, timelineFacts } from "./stop-transcript-provider.mjs";
import { ACCOUNT_CHECK_EXIT, eventOutline, offlineIndicators, readSnapshot, STOP_TRANSCRIPT_HOOK_SOURCE } from "./stop-transcript.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const USAGE =
  "usage: COPILOT_BINARY=<native build in prefix> stop-transcript-provider-probe.mjs --prefix <npm prefix> --scratch <dir> --pass NAME[,NAME...] [--repeat <n>] [case...]";
/** The probe's exit when a passed credential's value was found in what a session left. */
const SECRET_FOUND_EXIT = 6;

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
let PASS;
let names;
try {
  const first = takeScratch(process.argv.slice(2));
  const passed = takePass(first.rest);
  const second = takeValue(passed.rest, "--prefix");
  const third = takeValue(second.rest, "--repeat");
  scratch = first.scratch;
  PASS = passed.pass;
  prefix = second.value === undefined ? undefined : resolve(second.value);
  repeat = third.value === undefined ? 1 : Number(third.value);
  if (!Number.isInteger(repeat) || repeat < 1) throw new Error("--repeat needs a whole number, 1 or more");
  names = selectProviderCases(third.rest);
  if (PASS.length === 0) throw new Error("--pass must name the provider's variables: without them Copilot has no model");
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

/**
 * The passed values that are credentials, by their names, as bytes to search
 * for. Read here once; never printed, recorded or handed to anything but the
 * search.
 */
const SECRETS = PASS.filter((name) => /KEY|TOKEN|SECRET|PASSWORD/i.test(name))
  .map((name) => ({ name, value: process.env[name] ?? "" }))
  .filter((secret) => secret.value.length >= 8)
  .map((secret) => ({ name: secret.name, bytes: Buffer.from(secret.value, "utf8") }));
/** What the records may say of the provider: the model and the wire, never where it is. */
const PROVIDER = Object.fromEntries(
  ["COPILOT_PROVIDER_TYPE", "COPILOT_PROVIDER_WIRE_API", "COPILOT_PROVIDER_MODEL_ID", "COPILOT_PROVIDER_WIRE_MODEL", "COPILOT_MODEL"]
    .filter((name) => PASS.includes(name))
    .map((name) => [name, process.env[name] ?? null]),
);

// Before Copilot starts for the first time.
const BIN = resolve(binary);
assertScratchInstall(BIN, prefix, npmGlobalModules());
const run = freshRunFolder(scratch, "copilot-stop-transcript-provider");
console.log(`run folder: ${run}`);
const BUILD = copilotVersion(BIN, run, { extra: { ...OFFLINE } });
const VERSION = BUILD.match(/\d+\.\d+\.\d+/)?.[0] ?? "unknown";
const NONCE = randomBytes(3).toString("hex");
console.log(`${BUILD} (${BIN}) nonce ${NONCE}; passing ${PASS.join(", ")}`);

/** The environment of one Copilot start: the passed provider, then the runner's own settings, offline mode last. */
function copilotEnv(paths) {
  return copilotEnvironment(paths.launch, paths.project, {
    pass: PASS,
    extra: { COPILOT_AUTO_UPDATE: "false", COPILOT_ALLOW_ALL: "true", ...OFFLINE },
  });
}

/** A session's folder: a disposable git project with the stop hook's entry, its own COPILOT_HOME, and its launch. */
function prepareSession(label) {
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
  // The form Hooknostic generates: `exec` and `args`, no shell. It never blocks, and reads at once.
  const hooks = { agentStop: [{ type: "command", exec: "node", args: [hook, records, "agentStop", "none", "unused", "0"], timeoutSec: 30 }] };
  writeFileSync(join(project, ".github", "hooks", "probe.json"), JSON.stringify({ version: 1, hooks }, null, 2));
  const launch = copilotLaunch(root, { home });
  runInLaunch(launch, "git", ["init", "-q"], { cwd: project });
  runInLaunch(launch, "git", ["config", "core.autocrlf", "false"], { cwd: project });
  runInLaunch(launch, "git", ["add", "-A"], { cwd: project });
  runInLaunch(launch, "git", ["-c", "user.email=capture@example.invalid", "-c", "user.name=capture", "commit", "-qm", "probe"], { cwd: project });
  return { root, project, home, records, launch, hooks };
}

/** The session's transcript, once Copilot has made it: the one events.jsonl under its session-state. */
function transcriptOf(home) {
  const state = join(home, "session-state");
  if (!existsSync(state)) return undefined;
  const session = readdirSync(state).find((entry) => existsSync(join(state, entry, "events.jsonl")));
  return session === undefined ? undefined : join(state, session, "events.jsonl");
}

/**
 * Watches a session's transcript while a process runs: every 20 ms, where the
 * file's size has changed, the whole file is read and what was added is kept,
 * with the moment and whether the earlier bytes were still its beginning. What
 * the file held before the process started (a resumed session's) is not a
 * sample. `stop()` takes one last look and returns the samples.
 */
function watchTranscript(home) {
  let previous = Buffer.alloc(0);
  const before = transcriptOf(home);
  if (before !== undefined) previous = readFileSync(before);
  const samples = [];
  const look = () => {
    const file = transcriptOf(home);
    if (file === undefined) return;
    let buffer;
    try {
      if (statSync(file).size === previous.length) return;
      buffer = readFileSync(file);
    } catch {
      return;
    }
    if (buffer.length === previous.length) return;
    const appended = buffer.length > previous.length && buffer.subarray(0, previous.length).equals(previous);
    const text = (appended ? buffer.subarray(previous.length) : buffer).toString("utf8");
    samples.push({
      at: Date.now(),
      bytes: buffer.length,
      appended,
      endsWithNewline: text.endsWith("\n"),
      added: text
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => {
          try {
            return JSON.parse(line);
          } catch {
            return null;
          }
        }),
    });
    previous = buffer;
  };
  const timer = setInterval(look, 20);
  return {
    stop() {
      clearInterval(timer);
      look();
      return samples;
    },
  };
}

/** One Copilot process, bounded, its transcript watched while it runs: exit code (or "timeout"), output, duration, samples. */
function runCopilot(args, paths, timeoutMs = 300_000) {
  return new Promise((done) => {
    const startedAt = Date.now();
    const watch = watchTranscript(paths.home);
    const child = spawn(BIN, args, { cwd: paths.project, env: copilotEnv(paths), stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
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
    const finish = (code) => {
      clearTimeout(timer);
      done({ code, stdout, stderr, startedAt, ms: Date.now() - startedAt, samples: watch.stop() });
    };
    child.on("error", (error) => {
      stderr += error.message;
      finish("spawn-error");
    });
    child.on("close", (code) => finish(timedOut ? "timeout" : code));
  });
}

/** Every file under `dir`, as absolute paths; links are not followed. */
function filesUnder(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));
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

/** The runtime Copilot unpacks into a launch's own cache folder, by platform. */
function unpackedRuntimes(root) {
  return [join(root, "tmp", "home", "AppData", "Local", "copilot", "pkg"), join(root, "tmp", "xdg", "cache", "copilot", "pkg")].filter((path) => existsSync(path));
}

/**
 * Where a passed credential's value is, among `files` and `texts`: for each
 * hit the kind of file (its path below the session's folder, ids taken out),
 * never the value.
 */
function secretsFound(root, files, texts) {
  const found = [];
  for (const file of files) {
    let buffer;
    try {
      buffer = readFileSync(file);
    } catch {
      continue;
    }
    if (SECRETS.some((secret) => buffer.includes(secret.bytes))) found.push(file.slice(root.length + 1).replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, "<id>"));
  }
  for (const [kind, text] of Object.entries(texts)) {
    if (SECRETS.some((secret) => Buffer.from(text, "utf8").includes(secret.bytes))) found.push(kind);
  }
  return found;
}

const observations = [];
let discarded;
let leaked;
for (const name of names) {
  const spec = PROVIDER_CASES[name];
  for (let round = 1; round <= repeat && discarded === undefined && leaked === undefined; round += 1) {
    const label = repeat === 1 ? name : `${name}-${round}`;
    const paths = prepareSession(label);
    const markers = {};
    const mark = (step) => (markers[step] ??= `HKN-ST-${NONCE}-${label}-${step}`);
    const ctx = { mark, seed: join(paths.project, "seed.txt") };
    const processes = [];
    let sessionId;
    for (const part of spec.runs) {
      const prompt = part.prompt(ctx);
      // 1.0.129 refuses --trust-folder beside --resume; COPILOT_ALLOW_ALL trusts the folder for both.
      const session = part.resume ? [`--resume=${sessionId}`] : ["--trust-folder"];
      const result = await runCopilot([...session, "--allow-all-tools", "--disable-client-telemetry", "--no-auto-update", "-p", prompt], paths);
      // Before anything is read: this session's own process logs must show no
      // account and must report offline mode.
      let account;
      try {
        account = assertNoCopilotAccount(paths.home, `stop-transcript-provider ${label}`);
      } catch (error) {
        account = { failed: String(error.message) };
      }
      const offline = offlineIndicators(processLogs(paths.home));
      processes.push({ resume: part.resume === true, prompt, exit: result.code, startedAt: result.startedAt, ms: result.ms, stdout: result.stdout, stderr: result.stderr, account, offline, samples: result.samples });
      if (account.failed !== undefined || !offline.offlineMode) {
        discarded = { session: label, account, offline, tail: (result.stdout + result.stderr).slice(-1500) };
        break;
      }
      const file = transcriptOf(paths.home);
      if (sessionId === undefined && file !== undefined) sessionId = basename(dirname(file));
      if (sessionId === undefined) break;
    }

    const log = join(paths.records, "records.jsonl");
    const records = existsSync(log)
      ? readFileSync(log, "utf8")
          .split("\n")
          .filter((line) => line.trim() !== "")
          .map((line) => JSON.parse(line))
          .sort((a, b) => a.start.at - b.start.at)
      : [];
    const file = transcriptOf(paths.home);
    const final = file === undefined ? undefined : readSnapshot(readFileSync(file));
    const stops = records.map((record, index) => {
      const stop = readProviderStop(record, (kept) => readFileSync(join(paths.records, kept)));
      // The process this stop belongs to, by time, and what that process printed.
      const owner = processes.findLast((entry) => entry.startedAt <= record.start.at) ?? processes[0];
      // The reply by the events' own links in the final transcript, which no read of the hook's is part of.
      const linked = final === undefined ? { found: false, why: "no transcript" } : linkedMessage(final.events, stop.payload);
      const answer = stop.settled?.lastStep ?? null;
      const asked = markers[spec.asks[index]] ?? null;
      return {
        ...stop,
        asked,
        // Whether the model's reply held the marker line it was asked for.
        replyHoldsAskedMarker: asked === null || answer === null ? null : answer.includes(asked),
        ruleAnswer: answer,
        printed: printedMatches(owner?.stdout ?? "", answer),
        linkedInFinalTranscript: linked,
        ruleEqualsLinked: linked.found ? linked.text === answer : null,
      };
    });
    const observation = {
      case: name,
      label,
      round,
      build: VERSION,
      platform: process.platform,
      provider: PROVIDER,
      passed: PASS,
      hooks: paths.hooks,
      markers,
      sessionId: sessionId ?? null,
      folder: paths.root,
      discarded: discarded?.session === label,
      processes: processes.map((entry) => ({
        resume: entry.resume,
        prompt: entry.prompt,
        exit: entry.exit,
        ms: entry.ms,
        stdout: entry.stdout,
        stderr: entry.stderr.slice(-4000),
        account: entry.account,
        offline: entry.offline,
        watched: timelineFacts(entry.samples),
        writes: entry.samples.map((sample) => ({ afterStartMs: sample.at - entry.startedAt, at: sample.at, bytes: sample.bytes, appended: sample.appended, endsWithNewline: sample.endsWithNewline, types: sample.added.map((event) => event?.type ?? "<unparsed>") })),
      })),
      stops,
      steps: final === undefined ? [] : modelSteps(final.events),
      transcript:
        final === undefined
          ? null
          : { bytes: final.bytes, endsWithNewline: final.endsWithNewline, lines: final.lines, everyLineParses: final.everyLineParses, events: final.events.map((event) => eventOutline(event, 600)) },
    };
    // The unpacked runtime only: a copy of the install, removed before the
    // search, which has nothing of the session's in it.
    for (const runtime of unpackedRuntimes(paths.root)) rmSync(runtime, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    const text = `${JSON.stringify(observation, null, 2)}\n`;
    const found = SECRETS.length === 0 ? [] : secretsFound(paths.root, filesUnder(paths.root), { "the session's record": text });
    console.log(
      `[${label}] exits=${processes.map((entry) => entry.exit).join(",")} ms=${processes.map((entry) => entry.ms).join(",")} stops=${stops.length}` +
        ` logs=${processes.at(-1)?.offline.logs ?? 0} offline=${processes.every((entry) => entry.offline.offlineMode)}` +
        ` credential in what it left: ${SECRETS.length === 0 ? "none passed" : found.length === 0 ? "no" : `YES (${found.join(", ")})`}`,
    );
    for (const stop of stops) {
      console.log(
        `    ${stop.outcome} hook+${stop.processStartAfterStampMs}ms read+${stop.readAfterStampMs}ms readable+${stop.settledAfterStampMs}ms appendedAfter=${stop.appendedAfterSettled}` +
          ` answerChars=${stop.ruleAnswer?.length ?? null} marker=${stop.replyHoldsAskedMarker} printed=${JSON.stringify(stop.printed)} linked=${stop.ruleEqualsLinked}`,
      );
    }
    if (found.length > 0) {
      leaked = { session: label, where: found };
      break;
    }
    observations.push(observation);
    writeFileSync(join(run, `${label}.json`), text);
    if (discarded !== undefined) console.error(`ACCOUNT OR OFFLINE CHECK FAILED: ${JSON.stringify(discarded)}`);
  }
  if (discarded !== undefined || leaked !== undefined) break;
}

const summary = {
  build: BUILD,
  version: VERSION,
  binary: BIN,
  platform: process.platform,
  node: process.version,
  nonce: NONCE,
  offline: OFFLINE,
  provider: PROVIDER,
  passed: PASS,
  repeat,
  cases: names,
  discarded: discarded ?? null,
  credentialFound: leaked ?? null,
  sessions: observations.map((observation) => ({
    label: observation.label,
    case: observation.case,
    exits: observation.processes.map((entry) => entry.exit),
    processLogs: observation.processes.at(-1)?.offline.logs ?? 0,
    offline: observation.processes.every((entry) => entry.offline.offlineMode && entry.offline.noAuthenticatedHost && entry.offline.policySourceNone),
    stops: observation.stops.map((stop) => ({
      outcome: stop.outcome,
      readAfterStampMs: stop.readAfterStampMs,
      settledAfterStampMs: stop.settledAfterStampMs,
      ruleEqualsPrinted: stop.printed,
      ruleEqualsLinked: stop.ruleEqualsLinked,
    })),
  })),
};
writeFileSync(join(run, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`);

// The records only: each session's observation, and each stop's reads as the
// hook kept them. Copilot's homes and logs stay in the run folder.
const kept = join(HERE, "captured", "stop-transcript-provider", VERSION, basename(run));
mkdirSync(kept, { recursive: true });
cpSync(join(run, "summary.json"), join(kept, "summary.json"));
for (const observation of observations) {
  cpSync(join(run, `${observation.label}.json`), join(kept, `${observation.label}.json`));
  const records = join(observation.folder, "records");
  if (existsSync(records)) cpSync(records, join(kept, `${observation.label}.records`), { recursive: true });
}
console.log(`-> ${kept}`);
if (leaked !== undefined) {
  console.error(`A PASSED CREDENTIAL'S VALUE IS IN WHAT ${leaked.session} LEFT: ${leaked.where.join(", ")}. Its record was not written or copied.`);
  process.exit(SECRET_FOUND_EXIT);
}
if (discarded !== undefined) process.exit(ACCOUNT_CHECK_EXIT);
process.exit(observations.every((observation) => observation.processes.length > 0) ? 0 : 1);
