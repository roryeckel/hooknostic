// The registry of harness stand-ins for one test run. vitest.config.ts starts a
// run: it removes any inherited HKN_STAND_IN_RUN, creates a fresh per-run
// folder holding an empty registry and the main process's pid, and names that
// folder in HKN_STAND_IN_RUN for every worker and every child they start. A
// stand-in is a launcher the helper (scripts/harness-stand-ins.mjs) wrote inside
// that folder and registered by its real path; nothing else is one, whatever
// its name or content. scripts/harness-launch.mjs accepts a launch under the
// test runner only for a registered file of a live run.
//
// The run is its process instance, asked again at every check. On Windows a
// thread of the run's process listens on a named pipe with a random name, and
// answers each connection with the run's pid and a random nonce, all three
// recorded in the run folder once its own server has bound the name
// (ownerPipe). A check connects, through a thread of the checking process (no
// process is started), and accepts only that pid and nonce, within a short
// timeout (ownerAnswers): no pipe, another answer, or none in time is no live
// run. Elsewhere it is the pid and the start time the OS reports for it
// (probeStartTime), recorded together: a process that now holds a recycled pid
// has another start time, so it is not the run. A host that can tell neither
// is reported when the run starts, and every stand-in launch is then refused
// with the reason.
//
// A messy environment refuses rather than accepts: a stale HKN_STAND_IN_RUN from
// the developer's shell is replaced when the run starts; a child given no run,
// or one whose folder or registry is missing, has no stand-ins; and a leftover
// folder from a crashed run is refused, since its process instance is gone.
// A run removes its own folder when it ends normally, and nothing else: this
// code never removes another folder, whatever it is called or records. A
// killed run's folder stays where it was made, in the test temp folder
// (vitest.config.ts: the real os.tmpdir() of the run), refused by the identity
// check; removing such folders is the developer's to do (docs/testing.md).
//
// Plain JavaScript with no side effects on import.
import { Buffer } from "node:buffer";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { Worker } from "node:worker_threads";

import { toolEnvironment, toolFolder } from "./isolated-launch.mjs";
import { removeHeldFolderSync } from "./remove-held-folder.mjs";

/** The variable naming the current run's folder. */
export const STAND_IN_RUN = "HKN_STAND_IN_RUN";
/**
 * The registry: one stand-in per line, its real path, then optionally a tab
 * and the JSON array of arguments a launch puts before its own (registerStandIn).
 */
const REGISTRY = "stand-ins.txt";
/** The process that started the run, so a leftover folder can be told from a live one. */
const OWNER = "run.json";

const sameName = (left, right, platform) =>
  platform === "win32" ? left.toUpperCase() === right.toUpperCase() : left === right;
const fold = (path, platform) => (platform === "win32" ? path.toLowerCase() : path);
const valueOf = (env, name, platform) =>
  Object.entries(env).find(([key, value]) => sameName(key, name, platform) && value !== undefined)?.[1];

const PREFIX = "hooknostic-stand-in-run-";

const powershell = () =>
  // By its own path: a test may give this process a PATH of stand-ins only.
  join(
    process.env.SystemRoot ?? process.env.windir ?? "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
/** What `ps -o lstart=` prints under LC_ALL=C, e.g. "Thu Dec 10 09:04:05 2026". */
const LSTART = /^[A-Z][a-z]{2} [A-Z][a-z]{2} +\d{1,2} \d{2}:\d{2}:\d{2} \d{4}$/;
const firstLine = (error) => String(error?.message ?? error).split(/\r?\n/)[0];

/**
 * Asks the OS when process `pid` started, under `platform`'s method, with no
 * cache: a pid can be recycled between two asks. Answers `{ started }` (an
 * opaque string), `{ gone: true }` (no process holds the pid), or
 * `{ unavailable }` (the method could not tell, and what was tried), which is
 * never taken as live or as dead.
 *
 * - Windows: System.Diagnostics.Process.StartTime in UTC ticks, through
 *   Windows PowerShell at its absolute path under SystemRoot: one process, a
 *   few hundred milliseconds.
 * - Linux (any host with /proc/self/stat): the start field of
 *   /proc/<pid>/stat, a file read.
 * - Other POSIX: `/bin/ps -o lstart= -p <pid>` under LC_ALL=C, one short
 *   process.
 */
export function probeStartTime(pid, platform = process.platform) {
  if (!Number.isInteger(pid) || pid <= 0) return { gone: true };
  if (platform === "win32") {
    const shell = powershell();
    if (!existsSync(shell)) return { unavailable: `no Windows PowerShell at ${shell}` };
    let out;
    try {
      out = execFileSync(
        shell,
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `try { [System.Diagnostics.Process]::GetProcessById(${pid}).StartTime.ToUniversalTime().Ticks } ` +
            "catch [System.ArgumentException] { 'gone' } catch [System.InvalidOperationException] { 'gone' }",
        ],
        // A lookup tool's environment and folder; it starts nothing.
        {
          cwd: toolFolder(),
          env: toolEnvironment(),
          encoding: "utf8",
          windowsHide: true,
          timeout: 20_000,
          stdio: ["ignore", "pipe", "pipe"],
        },
      ).trim();
    } catch (error) {
      return { unavailable: `${shell} could not read the start time of process ${pid} (${firstLine(error)})` };
    }
    if (out === "gone") return { gone: true };
    if (/^\d+$/.test(out)) return { started: out };
    return { unavailable: `${shell} answered ${JSON.stringify(out)} for the start time of process ${pid}` };
  }
  if (existsSync("/proc/self/stat")) {
    let stat;
    try {
      stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    } catch (error) {
      if (error.code === "ENOENT") return { gone: true };
      return { unavailable: `/proc/${pid}/stat is unreadable (${error.code ?? firstLine(error)})` };
    }
    // Field 22, after the parenthesised command name, which may hold spaces.
    const field = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
    if (/^\d+$/.test(field ?? "")) return { started: field };
    return { unavailable: `/proc/${pid}/stat has no start-time field` };
  }
  if (!existsSync("/bin/ps")) return { unavailable: "no /proc/self/stat, and no /bin/ps" };
  const result = spawnSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], {
    cwd: toolFolder(),
    encoding: "utf8",
    env: { ...toolEnvironment(), LC_ALL: "C" },
    timeout: 20_000,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.error) return { unavailable: `no /proc/self/stat, and /bin/ps failed (${firstLine(result.error)})` };
  const out = (result.stdout ?? "").trim();
  // ps -p of a pid no process holds prints nothing and exits 1.
  if (out === "" && result.status === 1) return { gone: true };
  if (LSTART.test(out)) return { started: out };
  return {
    unavailable: `no /proc/self/stat, and /bin/ps -o lstart= answered ${JSON.stringify(out)} (exit ${result.status})`,
  };
}

/** The start time of process `pid` (probeStartTime), or undefined when gone or unknown. */
export function processStartTime(pid, platform = process.platform) {
  return probeStartTime(pid, platform).started;
}

/**
 * This process's own start time, on this host: the one answer that cannot
 * change, so the only one kept.
 */
let own;
const ownStartTime = () => (own ??= probeStartTime(process.pid, process.platform));

/** The Windows named-pipe path of a run's owner pipe, by its recorded name. */
const PIPE_NAME = /^hooknostic-stand-in-run-[0-9a-f-]{36}$/;
const NONCE = /^[0-9a-f]{64}$/;
const pipePath = (name) => `\\\\.\\pipe\\${name}`;
/**
 * The pipe's own bound: how long a lookup thread waits on its connection for
 * the owner's answer, and the owner for its own pipe to be bound. The owner
 * answers from a thread of its own, so a busy main thread does not delay it;
 * no answer in this time is no live run, with the reason.
 */
const PIPE_TIMEOUT_MS = 10_000;
/**
 * The calling thread's allowance on top of PIPE_TIMEOUT_MS, for the lookup
 * thread to start and hand back its answer: past both, the lookup thread
 * itself is taken as failed, and replaced at the next check.
 */
const THREAD_ALLOWANCE_MS = 2_000;
/**
 * How each thread starts: none of the parent's execArgv, and an empty
 * environment, since the thread code reads no variable. An environment of
 * its own is also what keeps NODE_OPTIONS, in any spelling, and with it any
 * preload, out of the thread (execArgv alone does not), and what NODE_DEBUG=worker
 * prints of a thread's options is then nothing of the parent's. The run's
 * identity goes to the owner thread by message, never in these options.
 */
const THREAD_OPTIONS = Object.freeze({ eval: true, execArgv: [], env: {} });
/** Starts a thread; a test passes its own (`kind` is "owner" or "lookup"). */
const newThread = (kind, code, options) => new Worker(code, options);
/** Ends `thread` without waiting, whatever its state. */
const endThread = (thread) => {
  thread?.terminate().catch(() => {});
};

/** A shared buffer a thread answers in: [state, length] and the answer's UTF-8 bytes. */
const answerBuffer = () => new SharedArrayBuffer(8 + 8192);
/**
 * Waits on `shared` (answerBuffer) for at most `timeoutMs`: the answer's state
 * (0 none, 1 or 2 as the thread set it) and its text.
 */
function awaitAnswer(shared, timeoutMs) {
  const header = new Int32Array(shared, 0, 2);
  const deadline = Date.now() + timeoutMs;
  while (Atomics.load(header, 0) === 0) {
    const left = deadline - Date.now();
    if (left <= 0) break;
    Atomics.wait(header, 0, 0, left);
  }
  const state = Atomics.load(header, 0);
  const text = state === 0 ? "" : Buffer.from(new Uint8Array(shared, 8, Atomics.load(header, 1))).toString("utf8");
  return { state, text };
}

// Thread code, plain CommonJS, started with THREAD_OPTIONS. Any error in it
// is answered in the shared buffer, as state 2, rather than left to throw.
// `answer(shared, state, text)` fills an answerBuffer.
const ANSWER = `
const answer = (shared, state, text) => {
  const header = new Int32Array(shared, 0, 2);
  const bytes = new Uint8Array(shared, 8);
  const data = Buffer.from(text, "utf8").subarray(0, bytes.length);
  bytes.set(data);
  Atomics.store(header, 1, data.length);
  Atomics.store(header, 0, state);
  Atomics.notify(header, 0);
};
const reason = (error) => String(error?.code ?? error?.message ?? error);`;

/**
 * The owner's thread: given the run's identity by its first message, listens
 * on the pipe and answers each connection with that identity.
 */
const OWNER_THREAD = `${ANSWER}
const { parentPort, workerData } = require("node:worker_threads");
const { path, shared } = workerData;
parentPort.once("message", (identity) => {
  try {
    const server = require("node:net").createServer((socket) => {
      socket.on("error", () => {});
      socket.end(identity);
    });
    server.on("error", (error) => {
      answer(shared, 2, reason(error));
      server.close();
    });
    server.listen(path, () => answer(shared, 1, ""));
  } catch (error) {
    answer(shared, 2, reason(error));
  }
});`;

/** A checker's thread: asks one pipe per message, answering in the buffer the message carries. */
const ASK_THREAD = `${ANSWER}
const { parentPort } = require("node:worker_threads");
const net = require("node:net");
parentPort.on("message", ({ path, timeoutMs, shared }) => {
  let done = false;
  let text = "";
  let socket;
  let timer;
  const finish = (state, said) => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    socket?.destroy();
    answer(shared, state, said);
  };
  try {
    // 1: what the owner said; 2: why nothing was said ("ENOENT": no such pipe).
    timer = setTimeout(() => finish(2, "no answer within " + timeoutMs + " ms"), timeoutMs);
    socket = net.connect(path);
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      text += chunk;
      // An identity is one line.
      if (text.includes("\\n")) finish(1, text.slice(0, text.indexOf("\\n")));
      else if (text.length > 4096) finish(2, "an answer longer than any identity");
    });
    socket.on("end", () => finish(1, text));
    socket.on("error", (error) => finish(2, reason(error)));
  } catch (error) {
    finish(2, reason(error));
  }
});`;

let asker;
/**
 * Asks the owner pipe `name` for its identity, synchronously, through a thread
 * of this process (no process is started): `{ said }`, the answer;
 * `{ gone: true }`, no such pipe; or `{ unavailable }`, why not. The lookup
 * thread waits `timeoutMs` (PIPE_TIMEOUT_MS) for the owner on the pipe; this
 * thread waits for the lookup thread that long plus THREAD_ALLOWANCE_MS. A
 * lookup thread that cannot be started, or does not answer, is reported, never
 * thrown, and replaced at the next check. A test's `makeThread` gets a thread
 * of its own for this one lookup, ended after it.
 */
function askOwnerPipe(name, { makeThread, timeoutMs = PIPE_TIMEOUT_MS } = {}) {
  const own = makeThread !== undefined;
  let thread = own ? undefined : asker;
  if (thread === undefined) {
    try {
      thread = (makeThread ?? newThread)("lookup", ASK_THREAD, THREAD_OPTIONS);
    } catch (error) {
      return { unavailable: `this process's lookup thread could not be started (${firstLine(error)})` };
    }
    const started = thread;
    // Its errors, at its start or later, are this listener's: never uncaught.
    started.on("error", () => {
      if (asker === started) asker = undefined;
    });
    started.unref();
    if (!own) asker = started;
  }
  const shared = answerBuffer();
  let result;
  // Whether the lookup thread itself failed: then it is not asked again.
  let failed = false;
  try {
    thread.postMessage({ path: pipePath(name), timeoutMs, shared });
    const { state, text } = awaitAnswer(shared, timeoutMs + THREAD_ALLOWANCE_MS);
    if (state === 1) result = { said: text };
    else if (state === 2 && text === "ENOENT") result = { gone: true };
    else if (state === 2) result = { unavailable: `asking ${pipePath(name)} failed (${text})` };
    else {
      failed = true;
      result = { unavailable: `asking ${pipePath(name)} got no answer from this process's lookup thread` };
    }
  } catch (error) {
    failed = true;
    result = { unavailable: `asking ${pipePath(name)} failed (${firstLine(error)})` };
  }
  if (own || failed) {
    endThread(thread);
    if (asker === thread) asker = undefined;
  }
  return result;
}

/**
 * On Windows, a named pipe a thread of this process listens on for as long as
 * the process lives, answering each connection with this run's identity (this
 * pid and a fresh nonce, given to the thread by message). Returns
 * `{ pipe, nonce }` only once this process's own server has bound it and has
 * answered with that identity. Otherwise `{ unavailable }`, why not (a name
 * another process holds is refused at the bind: EADDRINUSE), never a throw,
 * and the owner thread, if it started, is ended.
 */
function ownerPipe(name = `${PREFIX}${randomUUID()}`, { makeThread, timeoutMs = PIPE_TIMEOUT_MS } = {}) {
  const nonce = randomBytes(32).toString("hex");
  const identity = `${JSON.stringify({ pid: process.pid, nonce })}\n`;
  const shared = answerBuffer();
  let thread;
  const refuse = (why) => {
    endThread(thread);
    return { unavailable: why };
  };
  try {
    thread = (makeThread ?? newThread)("owner", OWNER_THREAD, {
      ...THREAD_OPTIONS,
      workerData: { path: pipePath(name), shared },
    });
  } catch (error) {
    return refuse(`could not start the thread that listens on ${pipePath(name)} (${firstLine(error)})`);
  }
  // Its errors, at its start or later, are this listener's: never uncaught.
  thread.on("error", () => {});
  thread.unref();
  try {
    thread.postMessage(identity);
  } catch (error) {
    return refuse(`could not hand the run's identity to the thread for ${pipePath(name)} (${firstLine(error)})`);
  }
  const { state, text } = awaitAnswer(shared, timeoutMs);
  if (state !== 1) {
    return refuse(`could not bind ${pipePath(name)} (${state === 2 ? text : `no answer within ${timeoutMs} ms`})`);
  }
  // Bound by this process's server: and what answers on it is this run.
  const check = ownerAnswers(name, { pid: process.pid, nonce }, { makeThread, timeoutMs });
  if (check !== undefined) return refuse(`${pipePath(name)} was bound, but ${check}`);
  return { pipe: name, nonce };
}

/**
 * Why the owner pipe `name` does not answer as the run recorded (`pid` and
 * `nonce`), or undefined when it does: "has ended" when no such pipe exists or
 * another identity answers on it.
 */
function ownerAnswers(name, { pid, nonce }, threads = {}) {
  const asked = askOwnerPipe(name, threads);
  if (asked.gone) return "it has ended (no process listens on its owner pipe)";
  if (asked.unavailable !== undefined) return `its owner pipe could not be asked: ${asked.unavailable}`;
  let said;
  try {
    said = JSON.parse(asked.said);
  } catch {
    said = undefined;
  }
  if (said?.pid !== pid || said?.nonce !== nonce) {
    return "it has ended (another process answers on its owner pipe)";
  }
  return undefined;
}

/**
 * Starts a run in `env` (vitest.config.ts passes process.env): removes every
 * inherited spelling of STAND_IN_RUN; creates a fresh folder in `base` with an
 * empty registry and this process's identity (its pid, and on Windows the name
 * of its owner pipe, elsewhere its start time); names it in `env`; and removes
 * that folder, and only it, when this process exits. Returns it.
 *
 * The identity comes from this host, whatever `platform` (which sets only the
 * rules for variable names). If the host cannot give one, the run says so
 * once, here, on stderr, with what was tried, and records the reason: every
 * stand-in of the run is then refused with it. For a test: `probe` replaces
 * the host's method with a start-time probe for this process, `pipeName`
 * names the Windows owner pipe instead of a random name, `makeThread` starts
 * the owner and lookup threads (newThread), and `pipeTimeoutMs` replaces
 * PIPE_TIMEOUT_MS.
 */
export function startStandInRun(
  env = process.env,
  { base = tmpdir(), platform = process.platform, probe, pipeName, makeThread, pipeTimeoutMs } = {},
) {
  for (const name of Object.keys(env)) if (sameName(name, STAND_IN_RUN, platform)) delete env[name];
  const folder = realpathSync.native(mkdtempSync(join(base, PREFIX)));
  writeFileSync(join(folder, REGISTRY), "");
  let owner;
  if (probe === undefined && process.platform === "win32") {
    let self;
    try {
      self = ownerPipe(pipeName, { makeThread, timeoutMs: pipeTimeoutMs });
    } catch (error) {
      // ownerPipe reports rather than throws: this is only a last guard, so a
      // run always gets its owner record and its cleanup.
      self = { unavailable: firstLine(error) };
    }
    owner =
      self.pipe !== undefined
        ? { pid: process.pid, pipe: self.pipe, nonce: self.nonce }
        : { pid: process.pid, unavailable: `the run's owner pipe cannot be read on this host: ${self.unavailable}` };
  } else {
    const self = probe ? probe(process.pid) : ownStartTime();
    owner =
      self.started !== undefined
        ? { pid: process.pid, started: self.started }
        : {
            pid: process.pid,
            unavailable: `process start times cannot be read on this host: ${self.unavailable ?? "the probe found no such process"}`,
          };
  }
  writeFileSync(join(folder, OWNER), JSON.stringify(owner));
  if (owner.unavailable !== undefined) {
    process.stderr.write(
      `hooknostic: ${owner.unavailable}. Every stand-in launch in this run (${folder}) will be refused.\n`,
    );
  }
  env[STAND_IN_RUN] = folder;
  process.on("exit", () => {
    try {
      // Held open (Windows can, briefly): retried, waiting, for about five
      // seconds (removeHeldFolderSync).
      removeHeldFolderSync(folder, { attempts: 25 });
    } catch (error) {
      // Still held: it stays, as a killed run's would, and is named.
      process.stderr.write(`hooknostic: ${error.message}; this run's stand-in folder is left there\n`);
    }
  });
  return folder;
}

/**
 * The live run `env` names, as `{ folder }` by real location, or `{ problem }`
 * saying why there is none: none named; its folder, registry or owner record
 * missing; its host unable to identify the run's process; or its recorded
 * process instance (its owner pipe's answer, or its pid and start time) gone,
 * or not shown to be there. An owner pipe record is refused on a `host` other
 * than Windows (this one's, unless a test names another).
 */
export function liveStandInRun(env = process.env, { platform = process.platform, host = process.platform } = {}) {
  const named = valueOf(env, STAND_IN_RUN, platform);
  if (named === undefined || named === "")
    return { problem: `${STAND_IN_RUN} is not set: vitest.config.ts starts one` };
  let folder;
  let owner;
  try {
    folder = realpathSync.native(named);
    if (!statSync(join(folder, REGISTRY)).isFile()) throw new Error("no registry");
    owner = JSON.parse(readFileSync(join(folder, OWNER), "utf8"));
  } catch {
    return { problem: `${named} is not a run folder with a registry and an owner record` };
  }
  if (typeof owner?.unavailable === "string") {
    return { problem: owner.unavailable };
  }
  if (owner?.pipe !== undefined) {
    // A Windows identity: elsewhere \\.\pipe\... is only a relative path.
    if (host !== "win32") {
      return { problem: `${join(folder, OWNER)} records an owner pipe, which identifies a run only on Windows` };
    }
    if (
      typeof owner.pipe !== "string" ||
      !PIPE_NAME.test(owner.pipe) ||
      !Number.isInteger(owner.pid) ||
      typeof owner.nonce !== "string" ||
      !NONCE.test(owner.nonce)
    ) {
      return { problem: `${join(folder, OWNER)} records no well-formed owner pipe identity` };
    }
    // The same process instance: on its pipe, it answers with the pid and nonce recorded.
    const why = ownerAnswers(owner.pipe, owner);
    if (why === undefined) return { folder };
    if (why.startsWith("it has ended")) {
      return { problem: `the process that started ${folder} has ended (${why.slice("it has ended (".length, -1)})` };
    }
    return { problem: `the process that started ${folder} cannot be identified: ${why}` };
  }
  if (!Number.isInteger(owner?.pid) || typeof owner?.started !== "string") {
    return { problem: `${join(folder, OWNER)} records no process instance` };
  }
  // The same process instance: a process holds the pid and reports the start recorded.
  const now = probeStartTime(owner.pid);
  if (now.unavailable !== undefined) {
    return { problem: `process start times cannot be read on this host: ${now.unavailable}` };
  }
  if (now.started !== owner.started) return { problem: `the process that started ${folder} has ended` };
  return { folder };
}

/** The live run's folder (liveStandInRun), or undefined. */
export function standInRun(env = process.env, { platform = process.platform } = {}) {
  return liveStandInRun(env, { platform }).folder;
}

const inside = (path, folder, platform) => {
  const rest = relative(fold(folder, platform), fold(path, platform));
  return rest !== "" && !rest.startsWith("..") && !isAbsolute(rest);
};

/** A new folder for a test's stand-ins (and anything beside them), inside the live run. */
export function standInTemp(prefix, env = process.env) {
  const { folder: run, problem } = liveStandInRun(env);
  if (run === undefined) throw new Error(`No live stand-in run (${STAND_IN_RUN}): ${problem}.`);
  mkdirSync(run, { recursive: true });
  return realpathSync.native(mkdtempSync(join(run, prefix)));
}

/**
 * What a registered stand-in is, beyond its path: its device and inode, its
 * size, and the SHA-256 of its bytes, all from one open of the file (the
 * descriptor's fstat and the bytes read through it), so they describe one
 * file. A launch reads the file again to check it (a few milliseconds for a
 * script; about 60 ms for a copy of node.exe). `bytes` keeps what was read.
 */
export function fileIdentity(path, { bytes = false } = {}) {
  const fd = openSync(path, "r");
  try {
    const { dev, ino, size, mode } = fstatSync(fd, { bigint: true });
    const content = readFileSync(fd);
    return {
      dev: String(dev),
      ino: String(ino),
      size: String(size),
      sha256: createHash("sha256").update(content).digest("hex"),
      ...(bytes ? { bytes: content, mode: Number(mode & 0o777n) } : {}),
    };
  } finally {
    closeSync(fd);
  }
}

/** Whether two identities (fileIdentity) are of the same file and bytes. */
export function sameIdentity(left, right) {
  return (
    left !== undefined &&
    right !== undefined &&
    ["dev", "ino", "size", "sha256"].every((key) => left[key] === right[key])
  );
}

/**
 * The registry line for `file`, by its real path: its identity
 * (fileIdentity) and its `prefix`, arguments every launch of it puts before
 * its own. A test that builds a registry by hand writes these.
 */
export function registryLine(file, { prefix = [], identity } = {}) {
  if (!Array.isArray(prefix) || prefix.some((word) => typeof word !== "string")) {
    throw new Error(`A stand-in's prefix is a list of arguments: ${JSON.stringify(prefix)}`);
  }
  const real = realpathSync.native(file);
  const { dev, ino, size, sha256 } = identity ?? fileIdentity(real);
  return `${real}\t${JSON.stringify({ prefix, dev, ino, size, sha256 })}\n`;
}

/**
 * Registers `file`, a launcher a test just wrote, as a stand-in of the live
 * run: by its real path, which must lie inside the run's folder, and its
 * identity then (fileIdentity), so that another file later put at that path
 * is not it. `prefix`, arguments every launch of it puts before its own, lets
 * a native executable stand in by itself: a copy of Node with a script as its
 * prefix (harness-launch.mjs's launchHarness). Only a registered stand-in, still
 * the file that was registered, has one.
 */
export function registerStandIn(file, env = process.env, { platform = process.platform, prefix = [], identity } = {}) {
  const { folder: run, problem } = liveStandInRun(env, { platform });
  if (run === undefined) throw new Error(`No live stand-in run (${STAND_IN_RUN}): ${problem}.`);
  const real = realpathSync.native(file);
  if (!inside(real, run, platform)) throw new Error(`A stand-in must lie inside the run's folder ${run}: ${real}`);
  appendFileSync(join(run, REGISTRY), registryLine(real, { prefix, identity }));
  return real;
}

/** The live run's registry, as { path, prefix, identity } entries inside its folder. A line with no identity has none. */
function registryEntries(env, platform) {
  const run = standInRun(env, { platform });
  if (run === undefined) return [];
  return readFileSync(join(run, REGISTRY), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const tab = line.indexOf("\t");
      if (tab === -1) return { path: line, prefix: [], identity: undefined };
      const recorded = JSON.parse(line.slice(tab + 1));
      const { prefix = [], ...identity } = Array.isArray(recorded) ? { prefix: recorded } : recorded;
      return { path: line.slice(0, tab), prefix, identity: identity.sha256 === undefined ? undefined : identity };
    })
    .filter(({ path }) => inside(path, run, platform));
}

/** Every file the live run registered, by real path. */
export function registeredStandIns(env = process.env, { platform = process.platform } = {}) {
  return registryEntries(env, platform).map(({ path }) => path);
}

/** Whether `path` is where it says: no link at it, and its real location is the path itself. */
export function inPlace(path, platform = process.platform) {
  try {
    return !lstatSync(path).isSymbolicLink() && fold(realpathSync.native(path), platform) === fold(path, platform);
  } catch {
    return false;
  }
}

const identityOrNone = (path) => {
  try {
    return fileIdentity(path);
  } catch {
    return undefined;
  }
};

/**
 * `file`'s entry in the live run's registry (the latest): the path the
 * launch would start, its prefix, its recorded identity, and whether the
 * file there now is the one registered (`same`); or undefined if the run
 * registered neither the path as given nor its real location.
 *
 * The path as given is looked up first, before anything resolves it. If it is
 * registered, it must be that file, in place: no link at it or above it (its
 * real location is the path itself) and its identity, read now, the one
 * recorded. A link there, already or since, leads elsewhere, and `same` is
 * false: refused, never followed to its target. Only a path not registered
 * under its given name is resolved, and its real location looked up (a stand-in
 * reached through a system link above it, as macOS's /var is), which must then
 * be in place and match in the same way.
 */
export function standInEntry(file, env = process.env, platform = process.platform) {
  const entries = registryEntries(env, platform);
  const find = (path) => entries.findLast((entry) => fold(entry.path, platform) === fold(path, platform));
  const given = resolve(file);
  let path = given;
  let entry = find(given);
  if (entry === undefined) {
    try {
      path = realpathSync.native(file);
    } catch {
      return undefined;
    }
    entry = find(path);
    if (entry === undefined) return undefined;
  }
  const same = inPlace(path, platform) && sameIdentity(entry.identity, identityOrNone(path));
  // In place, its real location is the same file: returned in its canonical spelling.
  return { real: same ? realpathSync.native(path) : path, prefix: entry.prefix, identity: entry.identity, same };
}

/**
 * The real path of `file` if the live run registered it there, inside the
 * run's folder, and it is still the file that was registered; otherwise
 * undefined.
 */
export function registeredStandIn(file, env = process.env, { platform = process.platform } = {}) {
  const entry = standInEntry(file, env, platform);
  return entry?.same ? entry.real : undefined;
}

/** The folders that hold the live run's registered stand-ins. */
export function registeredFolders(env = process.env, { platform = process.platform } = {}) {
  return [...new Set(registeredStandIns(env, { platform }).map((path) => dirname(path)))];
}
