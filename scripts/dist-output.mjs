/**
 * Builds a package's dist/ so that concurrent builds in one checkout cannot
 * tear it, and a reader can tell a whole published build from a mixed one.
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
 * lock. Its output is checked there (stagedProblems), and only then does
 * publish() move each file into dist/ with one rename, under a
 * .dist.publishing mark, and record the result in .dist.manifest.json. dist/
 * is never removed first. A second build waits for the first. A reader sees
 * each file whole, old or new. A build that fails before publishing leaves
 * dist/ as it was. A publish that stops partway leaves dist/ mixing two
 * builds, and the mark says so until the next publish. A reader that loads
 * dist/ while a build of changed sources publishes can still get files from
 * both: the files move one at a time. The bundle scripts are the only writers
 * this covers; running a package's emit config directly (tsc -p) writes dist/
 * with none of it, and the next check reports what then differs from the
 * manifest.
 *
 * Every file this keeps sits beside dist/ (inside it, npm would ship it).
 *
 * The build lock, <package>/.dist.lock, holds JSON naming its holder: pid, host and a random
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
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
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
import { dirname, join, relative, sep } from "node:path";
import { Worker } from "node:worker_threads";

const LOCK = ".dist.lock";
const BREAK = ".dist.lock.break";
const MARKER = ".dist.publishing";
const MANIFEST = ".dist.manifest.json";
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
 * Run `build(staging)` holding the package's build lock, check what it
 * staged, then publish it into `<packageDir>/dist`. The entry points that
 * package.json declares under dist/, and the `required` files, must have
 * been built; they are published last. A build that fails, or stages
 * something unfit, leaves dist/ as it was. The lock and the staging
 * directory go however the build ends, a signal included.
 */
export async function buildDist(packageDir, build, { required = [], hooks = {}, ...lockOptions } = {}) {
  const lock = acquireLock(packageDir, { ...lockOptions, hooks });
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
    const entries = [...new Set([...declaredEntries(packageDir), ...required])];
    const problems = stagedProblems(staging, entries);
    if (problems.length > 0) {
      throw new Error(`the build's output is unusable, so dist/ is left as it was:\n${problems.join("\n")}`);
    }
    if (!lock.held()) throw new Error(`${lock.path} was taken over while this build ran; nothing was published`);
    publish(staging, packageDir, { entries, hooks });
  } finally {
    cleanup();
    process.off("exit", cleanup);
    for (const signal of SIGNALS) process.off(signal, onSignal);
  }
}

/** Every file under `dir`, as sorted `/`-separated paths relative to it. */
function files(dir, root = dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...files(path, root));
    else out.push(relative(root, path).split(sep).join("/"));
  }
  return out.sort();
}

const digest = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");

/** The files under dist/ that package.json names as entry points (main, types, exports). */
function declaredEntries(packageDir) {
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8"));
  } catch {
    return [];
  }
  const targets = [];
  const collect = (value) => {
    if (typeof value === "string") targets.push(value);
    else if (value && typeof value === "object") Object.values(value).forEach(collect);
  };
  collect([manifest.main, manifest.types, manifest.exports]);
  return targets.filter((target) => target.startsWith("./dist/")).map((target) => target.slice("./dist/".length));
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

/** Write `path` whole: a temporary file renamed over it. */
function writeWhole(path, text) {
  const temp = `${path}.${randomBytes(6).toString("hex")}.tmp`;
  writeFileSync(temp, text);
  renameOver(temp, path);
}

/**
 * Publish `staging` as `<packageDir>/dist`, a generation at a time:
 * 1. mark the package with .dist.publishing;
 * 2. rename each staged file over its dist/ counterpart, the `entries` last
 *    and in their order, so a reader loading an entry point finds the files
 *    it imports already in place;
 * 3. remove what the new build no longer has;
 * 4. record every file's SHA-256 in .dist.manifest.json and check dist/
 *    against it;
 * 5. remove the mark.
 * A publish that stops partway leaves the mark: dist/ then mixes two builds,
 * and distProblems() says so until the next publish. `hooks.beforeRename(file,
 * index)` lets tests stop it there. Exported for tests.
 */
export function publish(staging, packageDir, { entries = [], hooks = {} } = {}) {
  const dist = join(packageDir, "dist");
  const next = files(staging);
  const manifest = { files: Object.fromEntries(next.map((file) => [file, digest(join(staging, file))])) };
  const last = entries.filter((file) => next.includes(file));
  const order = [...next.filter((file) => !last.includes(file)), ...last];
  writeFileSync(
    join(packageDir, MARKER),
    `${JSON.stringify({ pid: process.pid, host: hostname(), since: new Date().toISOString() })}\n`,
  );
  order.forEach((file, index) => {
    hooks.beforeRename?.(file, index);
    const target = join(dist, file);
    mkdirSync(dirname(target), { recursive: true });
    renameOver(join(staging, file), target);
  });
  if (existsSync(dist)) {
    for (const file of files(dist)) if (!Object.hasOwn(manifest.files, file)) rmSync(join(dist, file), { force: true });
    removeEmptyDirectories(dist);
  }
  writeWhole(join(packageDir, MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`);
  const problems = generationProblems(packageDir, manifest);
  if (problems.length > 0) {
    throw new Error(`${dist} does not match the build just published:\n${problems.join("\n")}`);
  }
  rmSync(join(packageDir, MARKER));
}

/** How dist/ differs from the generation `manifest` records. */
function generationProblems(packageDir, manifest) {
  const dist = join(packageDir, "dist");
  const present = new Set(existsSync(dist) ? files(dist) : []);
  const problems = [];
  for (const [file, hash] of Object.entries(manifest.files)) {
    const path = join(dist, file);
    if (!present.has(file)) problems.push(`${path} is missing`);
    else if (digest(path) !== hash) problems.push(`${path} differs from the build that published dist/`);
  }
  for (const file of present) {
    if (!Object.hasOwn(manifest.files, file))
      problems.push(`${join(dist, file)} is not part of the build that published dist/`);
  }
  return problems;
}

/** The recorded generation; undefined if there is none, null if it cannot be read. */
function readManifest(packageDir) {
  let text;
  try {
    text = readFileSync(join(packageDir, MANIFEST), "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
  try {
    const manifest = JSON.parse(text);
    const valid =
      typeof manifest?.files === "object" &&
      manifest.files !== null &&
      Object.values(manifest.files).every((hash) => typeof hash === "string");
    return valid ? manifest : null;
  } catch {
    return null;
  }
}

function removeEmptyDirectories(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const path = join(dir, entry.name);
    removeEmptyDirectories(path);
    if (readdirSync(path).length === 0) rmSync(path, { recursive: true, force: true });
  }
}

const SCRIPT = /\.[cm]?js$/;

/** What follows a script's hashbang and leading comments. */
function codeAfterComments(text) {
  let rest = text.replace(/^#![^\n]*/, "");
  for (;;) {
    rest = rest.trimStart();
    let end;
    if (rest.startsWith("/*")) end = rest.indexOf("*/", 2) + 2;
    else if (rest.startsWith("//")) end = rest.indexOf("\n") + 1;
    else return rest;
    if (end < 2) return ""; // the comment runs to the end
    rest = rest.slice(end);
  }
}

/**
 * The marks of a torn or truncated write in `dir`'s files: an empty file, a
 * NUL byte, or a script with nothing but comments (the license notices alone,
 * left when two builds rewrote one chunk). dist/ holds only text.
 */
function contentProblems(dir) {
  const problems = [];
  for (const file of files(dir)) {
    const path = join(dir, file);
    const bytes = readFileSync(path);
    const nul = bytes.indexOf(0);
    if (bytes.length === 0) problems.push(`${path} is empty`);
    else if (nul >= 0) problems.push(`${path} holds a NUL byte at offset ${nul}`);
    else if (SCRIPT.test(file) && codeAfterComments(bytes.toString("utf8")) === "") {
      problems.push(`${path} holds nothing but comments`);
    }
  }
  return problems;
}

/** Parses each script given on stdin, without linking or running it; prints the failures. */
const PARSE = `
const { readFileSync } = require("node:fs");
const { compileFunction, SourceTextModule } = require("node:vm");
const problems = [];
for (const path of JSON.parse(readFileSync(0, "utf8"))) {
  const source = readFileSync(path, "utf8");
  try {
    if (path.endsWith(".cjs")) compileFunction(source, ["exports", "require", "module", "__filename", "__dirname"]);
    else new SourceTextModule(source, { identifier: path });
  } catch (error) {
    problems.push(path + " does not parse: " + error.message);
  }
}
process.stdout.write(JSON.stringify(problems));
`;

/** The scripts under `dir` that do not parse (a truncated write), checked in one child process. */
function syntaxProblems(dir) {
  const scripts = files(dir)
    .filter((file) => SCRIPT.test(file))
    .map((file) => join(dir, file));
  if (scripts.length === 0) return [];
  const result = spawnSync(process.execPath, ["--experimental-vm-modules", "--no-warnings", "-e", PARSE], {
    input: JSON.stringify(scripts),
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.status !== 0) {
    return [`could not parse the scripts in ${dir}: ${result.error?.message ?? result.stderr.trim()}`];
  }
  return JSON.parse(result.stdout);
}

/**
 * What makes a staged build unfit to publish: a missing entry point, a torn
 * write, or a script that does not parse. Exported for tests.
 */
export function stagedProblems(staging, entries = []) {
  const problems = entries
    .filter((file) => !existsSync(join(staging, file)))
    .map((file) => `${join(staging, file)} was not built`);
  problems.push(...contentProblems(staging));
  if (problems.length === 0) problems.push(...syntaxProblems(staging));
  return problems;
}

/**
 * Whether the script at `path` still declares the `names` esbuild reported
 * exporting: a chunk that lost its code to a torn write declares none.
 */
export function exportProblems(path, names) {
  const declared = new Set();
  for (const [, list] of readFileSync(path, "utf8").matchAll(/\bexport\s*\{([^}]*)\}/g)) {
    for (const item of list.split(",")) {
      const name = item
        .trim()
        .split(/\s+as\s+/)
        .pop();
      if (name) declared.add(name);
    }
  }
  const missing = names.filter((name) => !declared.has(name));
  return missing.length > 0 ? [`${path} does not export ${missing.join(", ")}`] : [];
}

/**
 * What is wrong with a package's published dist/, read while holding its
 * build lock: a publish that did not finish; or, against the recorded
 * generation, a file missing, changed or added since; or, with no record (a
 * dist/ built some other way), the marks of a torn write. A missing dist/
 * with no record is left to the tests that need it.
 */
export function distProblems(packageDir) {
  const dist = join(packageDir, "dist");
  const marker = join(packageDir, MARKER);
  if (existsSync(marker)) {
    let by = "";
    try {
      const { pid, host } = JSON.parse(readFileSync(marker, "utf8"));
      by = ` by process ${pid} on ${host}`;
    } catch {
      // the mark alone says enough
    }
    return [`${dist} mixes two builds: a publish${by} did not finish (${marker})`];
  }
  const manifest = readManifest(packageDir);
  if (manifest === null) return [`${join(packageDir, MANIFEST)} cannot be read`];
  if (manifest) return generationProblems(packageDir, manifest);
  return existsSync(dist) ? contentProblems(dist) : [];
}
