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
 * depth, so source maps' relative paths hold), holding the package's
 * .dist.lock, and publish() moves each file into dist/ with one rename. dist/
 * is never removed first. A reader sees each file whole, old or new; a second
 * build waits for the first; a crash leaves dist/ as it was.
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";

const LOCK = ".dist.lock";
const STAGING_PREFIX = ".dist-staging-";
const WAIT_STEP_MS = 200;
const WAIT_LIMIT_MS = 10 * 60 * 1000;

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to someone else.
    return error.code === "EPERM";
  }
}

const stagingOwner = (name) => Number(/^\.dist-staging-(\d+)-/.exec(name)?.[1]);

/**
 * Run `build(staging)` holding `<packageDir>/.dist.lock`, then publish the
 * staging directory into `<packageDir>/dist`. A lock held by a live process is
 * waited for; one left by a dead process, and any staging a dead process left,
 * is removed. The lock and this build's staging go however `build` ends.
 */
export async function buildDist(packageDir, build, { waitLimitMs = WAIT_LIMIT_MS } = {}) {
  const dist = join(packageDir, "dist");
  const lock = join(packageDir, LOCK);
  const started = Date.now();
  for (;;) {
    try {
      writeFileSync(lock, String(process.pid), { flag: "wx" });
      break;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      let holder;
      try {
        holder = Number(readFileSync(lock, "utf8").trim());
      } catch {
        continue; // released between the two calls
      }
      if (!alive(holder)) {
        rmSync(lock, { force: true });
        continue;
      }
      if (Date.now() - started > waitLimitMs) {
        throw new Error(`${dist} is being built by process ${holder} (${lock}); remove that file if the build is gone`);
      }
      sleep(WAIT_STEP_MS);
    }
  }
  try {
    for (const name of readdirSync(packageDir)) {
      if (name.startsWith(STAGING_PREFIX) && !alive(stagingOwner(name)))
        rmSync(join(packageDir, name), { recursive: true, force: true });
    }
    const staging = join(packageDir, `${STAGING_PREFIX}${process.pid}-${randomBytes(4).toString("hex")}`);
    mkdirSync(staging);
    try {
      await build(staging);
      publish(staging, dist);
    } finally {
      rmSync(staging, { recursive: true, force: true });
    }
  } finally {
    rmSync(lock, { force: true });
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

/** Wait while a live process holds the package's build lock (a build is publishing). */
export function awaitIdle(packageDir, { waitLimitMs = WAIT_LIMIT_MS } = {}) {
  const lock = join(packageDir, LOCK);
  const started = Date.now();
  for (;;) {
    let holder;
    try {
      holder = Number(readFileSync(lock, "utf8").trim());
    } catch {
      return;
    }
    if (!alive(holder)) return;
    if (Date.now() - started > waitLimitMs) throw new Error(`${packageDir} is still being built by process ${holder}`);
    sleep(WAIT_STEP_MS);
  }
}

/** Exit with the problems of a package's freshly published dist/, if any. */
export function assertDist(packageDir) {
  const problems = distProblems(join(packageDir, "dist"));
  if (problems.length === 0) return;
  for (const problem of problems) console.error(`dist check: ${problem}`);
  process.exit(1);
}
