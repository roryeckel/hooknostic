/**
 * Writes a package's dist/ without ever exposing a partial one.
 *
 * Several processes can build or read the same checkout's dist/ at once: two
 * sessions' `pnpm test` in one worktree, or a build while another suite runs.
 * The bundle scripts used to delete dist/ and write each output in place. A
 * concurrent bundle then deleted files under the first (ENOENT, EPERM), and
 * two license-notice passes interleaved their read-then-rewrite of one chunk:
 * a chunk of only notices, or notices, then NUL bytes up to the 512 KiB
 * writeFile boundary, then code. Readers in another process saw dist/ missing
 * or half written, and a bundle killed partway left dist/ half deleted.
 *
 * Now a build writes into a staging directory beside dist/ (at the same
 * depth, so source maps' relative paths hold), holding the package's build
 * lock, and publish() moves each file into dist/ with one rename. dist/ is
 * never removed first. A reader sees each file whole, old or new; a second
 * build waits for the first; a crash leaves dist/ as it was.
 *
 * The build lock, <package>/.dist.lock, sits beside dist/ (inside it, npm
 * would ship it). It holds JSON naming its holder: pid, host and a random
 * token. It is written to a temporary file and hard-linked into place, so no
 * process ever reads it empty or half written, and the link fails if a lock
 * exists. While held, a worker thread refreshes its modification time every
 * two seconds, even while the build blocks its main thread (tsc runs
 * synchronously). A lock counts as abandoned when its process has exited on
 * this host, or when it has gone a minute unrefreshed (an abandoned lock
 * whose PID a new process has taken). Only a contender holding the brief
 * <package>/.dist.lock.break may remove the lock, and only after reading it
 * again there: two contenders that judged the same lock abandoned cannot
 * remove one another's. A holder releases its own lock the same way, so a
 * release never removes a lock someone else has taken since. A lock or break
 * this cannot read or judge is never removed automatically; the error names
 * the file to remove. The lock and the build's staging are released on exit,
 * SIGINT, SIGTERM and SIGHUP; a process killed outright leaves them to the
 * next build, which takes them over.
 */
import { randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  fstatSync,
  linkSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { constants, hostname } from "node:os";
import { dirname, join, relative } from "node:path";
import { Worker } from "node:worker_threads";

const LOCK = ".dist.lock";
const BREAK = ".dist.lock.break";
const STAGING_PREFIX = ".dist-staging-";
/** The temporary files tryCreate() links from: `<name>.<12 hex>.tmp`. */
const TEMP = /^\.dist\..*\.[0-9a-f]{12}\.tmp$/;
const WAIT_STEP_MS = 100;
const WAIT_LIMIT_MS = 10 * 60 * 1000;
const HEARTBEAT_MS = 2 * 1000;
const STALE_MS = 60 * 1000;
/** The break is held for an instant; one older than this was left by a process that stopped. */
const BREAK_STALE_MS = 10 * 1000;
/** Windows reports a file whose deletion is still pending, or one another process holds, this way. */
const TRANSIENT = new Set(["EPERM", "EACCES", "EBUSY"]);
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"];

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to someone else.
    return error.code === "EPERM";
  }
}

/**
 * Create `path` holding `content`, written whole before it appears: a
 * temporary file is hard-linked into place, which fails if `path` exists.
 * Returns "created", "exists", or "busy" (a transient Windows error) with its code.
 */
function tryCreate(path, content) {
  const temp = `${path}.${randomBytes(6).toString("hex")}.tmp`;
  writeFileSync(temp, content, { flag: "wx" });
  try {
    linkSync(temp, path);
    return { state: "created" };
  } catch (error) {
    if (error.code === "EEXIST") return { state: "exists" };
    if (TRANSIENT.has(error.code)) return { state: "busy", code: error.code };
    throw new Error(`cannot create ${path} by hard link (${error.code}); the file system must support hard links`);
  } finally {
    rmSync(temp, { force: true });
  }
}

const isHolder = (value) =>
  typeof value === "object" &&
  value !== null &&
  Number.isInteger(value.pid) &&
  value.pid > 0 &&
  typeof value.host === "string" &&
  typeof value.token === "string";

/** The lock's holder and when it was last refreshed; undefined if there is no lock, null if it is not one. */
function readHolder(lock) {
  let fd;
  try {
    fd = openSync(lock, "r");
  } catch (error) {
    if (error.code === "ENOENT" || TRANSIENT.has(error.code)) return undefined;
    throw error;
  }
  try {
    const { mtimeMs } = fstatSync(fd);
    const holder = JSON.parse(readFileSync(fd, "utf8"));
    return isHolder(holder) ? { ...holder, mtimeMs } : null;
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

/** Why the lock's holder is gone, or undefined while it may still be building. */
function abandonment(holder, staleMs) {
  if (holder.host === hostname() && !alive(holder.pid)) return `process ${holder.pid} has exited`;
  const silent = Date.now() - holder.mtimeMs;
  if (silent > staleMs) return `it has not been refreshed for ${Math.round(silent / 1000)} s`;
  return undefined;
}

/** Run `fn` holding <package>/.dist.lock.break, the right to remove the build lock. */
function withBreak(packageDir, fn) {
  const path = join(packageDir, BREAK);
  const content = JSON.stringify({ pid: process.pid, host: hostname(), since: new Date().toISOString() });
  const started = Date.now();
  for (;;) {
    const { state, code } = tryCreate(path, content);
    if (state === "created") break;
    let age = 0;
    try {
      age = Date.now() - statSync(path).mtimeMs;
    } catch {
      // released meanwhile
    }
    if (age > BREAK_STALE_MS || Date.now() - started > BREAK_STALE_MS) {
      throw new Error(
        `${path} was left by a process that stopped while it cleared or released the build lock${code ? ` (${code})` : ""}; remove it if no build is running`,
      );
    }
    sleep(10);
  }
  try {
    return fn();
  } finally {
    rmSync(path, { force: true });
  }
}

/** Refreshes the lock's modification time while it holds this holder's token; off the main thread. */
const HEARTBEAT = `
const { workerData: { lock, token, every } } = require("node:worker_threads");
const { readFileSync, utimesSync } = require("node:fs");
setInterval(() => {
  try {
    if (JSON.parse(readFileSync(lock, "utf8")).token !== token) return;
    const now = new Date();
    utimesSync(lock, now, now);
  } catch {
    // released, or taken over: nothing to refresh
  }
}, every);
`;

/**
 * Take `<packageDir>/.dist.lock`, waiting up to `waitLimitMs` for a live
 * holder and clearing an abandoned one. Returns `{ path, token, held(),
 * release() }`. `heartbeat: false` suits a holder that releases within a
 * synchronous call, well inside `staleMs`. `hooks.abandoned(holder)` and
 * `hooks.wait(holder)` let tests interleave contenders.
 */
export function acquireLock(
  packageDir,
  { waitLimitMs = WAIT_LIMIT_MS, staleMs = STALE_MS, heartbeatMs = HEARTBEAT_MS, heartbeat = true, hooks = {} } = {},
) {
  const path = join(packageDir, LOCK);
  const token = randomBytes(12).toString("hex");
  const content = JSON.stringify({ pid: process.pid, host: hostname(), token, since: new Date().toISOString() });
  const started = Date.now();
  for (;;) {
    const { state, code } = tryCreate(path, content);
    if (state === "created") break;
    const holder = readHolder(path);
    if (holder === null) throw new Error(`${path} is not a lock a bundle wrote; remove it if no build is running`);
    if (holder && abandonment(holder, staleMs)) {
      hooks.abandoned?.(holder);
      withBreak(packageDir, () => {
        const current = readHolder(path);
        if (current?.token === holder.token && abandonment(current, staleMs)) rmSync(path);
      });
      continue;
    }
    if (holder) hooks.wait?.(holder);
    if (Date.now() - started > waitLimitMs) {
      throw new Error(
        holder
          ? `${path} is held by process ${holder.pid} on ${holder.host} since ${holder.since}; remove it if no build is running`
          : `cannot create ${path}${code ? ` (${code})` : ""}; remove it if no build is running`,
      );
    }
    sleep(WAIT_STEP_MS);
  }
  let worker;
  if (heartbeat) {
    try {
      // No inherited execArgv: under --input-type=module the source would be read as ESM.
      worker = new Worker(HEARTBEAT, {
        eval: true,
        execArgv: [],
        workerData: { lock: path, token, every: heartbeatMs },
      });
      worker.unref();
    } catch (error) {
      rmSync(path, { force: true });
      throw error;
    }
  }
  let released = false;
  return {
    path,
    token,
    held: () => readHolder(path)?.token === token,
    release() {
      if (released) return;
      released = true;
      void worker?.terminate();
      try {
        withBreak(packageDir, () => {
          if (readHolder(path)?.token === token) rmSync(path);
        });
      } catch (error) {
        // Left for the next build, which finds it abandoned once this process
        // has exited or its heartbeat has stopped for a minute.
        console.error(`could not release ${path}: ${error.message}`);
      }
    },
  };
}

/** Run `fn` synchronously holding the package's build lock. */
export function withLock(packageDir, fn, options = {}) {
  const lock = acquireLock(packageDir, { heartbeat: false, ...options });
  try {
    return fn();
  } finally {
    lock.release();
  }
}

/** Under the lock, nothing else stages: remove what killed builds left. */
function removeLeftovers(packageDir) {
  for (const name of readdirSync(packageDir)) {
    const path = join(packageDir, name);
    try {
      if (name.startsWith(STAGING_PREFIX)) rmSync(path, { recursive: true, force: true });
      else if (TEMP.test(name) && Date.now() - statSync(path).mtimeMs > STALE_MS) rmSync(path, { force: true });
    } catch {
      // gone already
    }
  }
}

/**
 * Run `build(staging)` holding the package's build lock, then publish the
 * staging directory into `<packageDir>/dist`. The lock and the staging
 * directory go however the build ends, a signal included.
 */
export async function buildDist(packageDir, build, options = {}) {
  const lock = acquireLock(packageDir, options);
  let staging;
  const cleanup = () => {
    if (staging) rmSync(staging, { recursive: true, force: true });
    lock.release();
  };
  const onSignal = (signal) => {
    cleanup();
    process.exit(128 + (constants.signals[signal] ?? 0));
  };
  process.on("exit", cleanup);
  for (const signal of SIGNALS) process.on(signal, onSignal);
  try {
    removeLeftovers(packageDir);
    staging = join(packageDir, `${STAGING_PREFIX}${process.pid}-${randomBytes(4).toString("hex")}`);
    mkdirSync(staging);
    await build(staging);
    if (!lock.held()) throw new Error(`${lock.path} was taken over while this build ran; nothing was published`);
    publish(staging, join(packageDir, "dist"));
  } finally {
    cleanup();
    process.off("exit", cleanup);
    for (const signal of SIGNALS) process.off(signal, onSignal);
  }
}

function files(dir, root = dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...files(path, root));
    else out.push(relative(root, path));
  }
  return out;
}

/**
 * Rename over `to`. On Windows a rename cannot replace a file while any
 * process has it open (a test importing it, a virus scanner), and fails with
 * EPERM, EBUSY or EACCES; it is retried for about a minute, which a reader
 * that opens the file now and then always leaves room for.
 */
function renameOver(from, to) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      renameSync(from, to);
      return;
    } catch (error) {
      if (!["EPERM", "EBUSY", "EACCES"].includes(error.code) || attempt >= 240) throw error;
      sleep(Math.min(20 + attempt * 20, 250));
    }
  }
}

/**
 * Move every file of `staging` into `dist` by rename, replacing what is there,
 * then remove what the new build no longer has. Exported for tests.
 */
export function publish(staging, dist) {
  const next = new Set(files(staging));
  for (const file of next) {
    mkdirSync(dirname(join(dist, file)), { recursive: true });
    renameOver(join(staging, file), join(dist, file));
  }
  for (const file of files(dist)) if (!next.has(file)) rmSync(join(dist, file), { force: true });
  removeEmptyDirectories(dist);
}

function removeEmptyDirectories(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const path = join(dir, entry.name);
    removeEmptyDirectories(path);
    if (readdirSync(path).length === 0) rmSync(path, { recursive: true, force: true });
  }
}

/**
 * What is wrong with a dist/ directory's JavaScript: an empty file, or one
 * holding a NUL byte (a torn write). A missing dist/ is not a problem here.
 */
export function distProblems(dist) {
  if (!existsSync(dist)) return [];
  const problems = [];
  for (const file of files(dist)) {
    if (!/\.(m?js|cjs)$/.test(file)) continue;
    const path = join(dist, file);
    if (statSync(path).size === 0) {
      problems.push(`${path} is empty`);
      continue;
    }
    const nul = readFileSync(path).indexOf(0);
    if (nul >= 0) problems.push(`${path} holds a NUL byte at offset ${nul}`);
  }
  return problems;
}

/** Exit with the problems of a package's freshly published dist/, if any. */
export function assertDist(packageDir) {
  const problems = distProblems(join(packageDir, "dist"));
  if (problems.length === 0) return;
  for (const problem of problems) console.error(`dist check: ${problem}`);
  process.exit(1);
}
