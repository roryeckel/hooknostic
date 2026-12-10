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
 * The build lock, <package>/.dist.lock, holds JSON naming its owner: pid,
 * host, scope and a random token. The lock is written to a temporary file and
 * hard-linked into place, so no process ever reads it empty or half written,
 * and the link fails if a lock exists.
 *
 * The scope says where that PID names one process. A hostname cannot: two
 * machines sharing a checkout can have the same one, and WSL reports the
 * Windows computer name as its own. So the scope holds a random machine token
 * that each machine keeps in its system temporary directory (WSL and Windows
 * have separate ones), and on Linux the boot ID and PID namespace, which tell
 * containers and boots apart. A process that cannot establish its scope has
 * none (null), and reclaims nothing.
 *
 * A lock is reclaimed only from an owner known to have exited: one whose
 * scope is exactly this process's, and whose PID no process has (ESRCH).
 * Everything else counts as live: a running PID, even one a new process has
 * reused; another machine, OS, container or boot; no scope; a file that does
 * not parse. Age counts for nothing, so a
 * suspended or slow owner keeps its lock. A contender waits for a live lock
 * up to five minutes (HOOKNOSTIC_DIST_LOCK_WAIT_SECONDS), then fails, naming
 * the file to remove if no build is running. A reused PID therefore costs a
 * clear error, never two writers.
 *
 * Two contenders that find the same dead lock must not remove each other's
 * new one. So a contender removes a dead lock only while holding
 * <package>/.dist.lock.break, created the same way, and only if the lock
 * still carries the dead owner's token. An owner removes its own lock
 * without the break: no one else removes a live owner's lock. If the lock is
 * gone or replaced when its owner releases it, the release fails, and so
 * does the build. The lock and the build's staging are released on exit,
 * SIGINT, SIGTERM and SIGHUP. A build killed outright leaves them to the
 * next build, which reclaims them.
 *
 * A reclaimer killed while it holds the break leaves the break behind:
 * - If it had already removed the dead lock, the next process to take the
 *   lock removes the break before doing anything else, because the break's
 *   owner has exited.
 * - If it had not, the dead lock and the break both remain. No contender can
 *   safely clear the break, since two might and then remove each other's.
 *   So each contender fails at once, naming the break to remove.
 */
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { constants, hostname, tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { performance } from "node:perf_hooks";

const LOCK = ".dist.lock";
const BREAK = ".dist.lock.break";
const MARKER = ".dist.publishing";
const MANIFEST = ".dist.manifest.json";
const STAGING_PREFIX = ".dist-staging-";
/** The temporary files tryCreate() and writeWhole() write: `<name>.<pid>-<12 hex>.tmp`. */
const TEMP = /^\.dist\..*\.(\d+)-[0-9a-f]{12}\.tmp$/;
const WAIT_STEP_MS = 100;
/** Seconds to wait for a lock held by a live process, or one that cannot be judged. */
export const WAIT_ENV = "HOOKNOSTIC_DIST_LOCK_WAIT_SECONDS";
const DEFAULT_WAIT_SECONDS = 5 * 60;
/**
 * Whether `code` may be a sharing violation, which passes: another process
 * has the file open, or its deletion is still pending. Windows reports that
 * as EBUSY, EPERM or EACCES. On POSIX, EPERM and EACCES mean permission is
 * denied, which waiting does not change, so there only EBUSY is retried.
 * Exported for tests.
 */
export function transient(code, platform = process.platform) {
  return code === "EBUSY" || (platform === "win32" && (code === "EPERM" || code === "EACCES"));
}
/** How long a transient error on a lock or break record is retried before it stands. */
const TRANSIENT_RETRY_MS = 1000;
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"];

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const tempName = (path) => `${path}.${process.pid}-${randomBytes(6).toString("hex")}.tmp`;

/** The file in the system temporary directory that holds this machine's identity. */
const MACHINE_FILE = "hooknostic-dist-lock-machine";

/**
 * This machine's identity: a random token kept in the system temporary
 * directory, created once and whole, by the same link as the lock. Two
 * machines have two temporary directories, and so do WSL and Windows on one
 * computer. Null if it can be neither read nor created.
 */
function machineToken() {
  const path = join(tmpdir(), MACHINE_FILE);
  try {
    for (let attempt = 0; attempt < 50; attempt += 1) {
      let text;
      try {
        text = readFileSync(path, "utf8");
      } catch (error) {
        if (error.code !== "ENOENT" && !transient(error.code)) return null;
      }
      if (text !== undefined) return /^[0-9a-f]{32}\n$/.test(text) ? text.trim() : null;
      // Absent: create it, or read back the one another process created first.
      if (tryCreate(path, `${randomBytes(16).toString("hex")}\n`).state === "busy") sleep(10);
    }
  } catch {
    // the temporary directory cannot be written
  }
  return null;
}

/**
 * Where a PID names one process: this machine (its token), and on Linux this
 * boot and PID namespace, which tell containers apart. The hostname and OS
 * come first for whoever reads the lock. Without all of it, the scope is null.
 */
function establishScope() {
  const machine = machineToken();
  if (!machine) return { scope: null, problem: `cannot read or create ${join(tmpdir(), MACHINE_FILE)}` };
  const parts = [hostname(), process.platform, `machine:${machine}`];
  if (process.platform === "linux") {
    try {
      const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
      parts.push(`boot:${boot}`, readlinkSync("/proc/self/ns/pid"));
    } catch {
      return { scope: null, problem: "cannot read this boot's ID and PID namespace from /proc" };
    }
  }
  return { scope: parts.join(" "), problem: undefined };
}

let identity;
/**
 * This process's lock scope, established once; null if it cannot be, and
 * then this process reclaims no lock automatically.
 */
export function lockScope() {
  identity ??= establishScope();
  return identity.scope;
}

/** Whether no process has `pid` here. Only ESRCH says so; EPERM means another user's process. */
function pidGone(pid) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error.code === "ESRCH";
  }
}

/**
 * Whether the process that wrote `owner` is known to have exited: its scope
 * is exactly this process's, and no process has its PID. Anything else may
 * still be running.
 */
function exited(owner) {
  const scope = lockScope();
  return scope !== null && owner.scope === scope && pidGone(owner.pid);
}

/** The longest wait allowed, whether set in the environment or passed in: a day. */
const MAX_WAIT_MS = 24 * 60 * 60 * 1000;

/** How long a contender waits for a live lock: HOOKNOSTIC_DIST_LOCK_WAIT_SECONDS, or five minutes. */
function defaultWaitLimitMs() {
  const raw = process.env[WAIT_ENV];
  if (raw === undefined || raw.trim() === "") return DEFAULT_WAIT_SECONDS * 1000;
  // Checked once converted: 1e308 seconds is a finite number, but not in
  // milliseconds. Zero would mean a single attempt, which no one sets on purpose.
  const ms = Number(raw) * 1000;
  if (!(Number.isFinite(ms) && ms > 0 && ms <= MAX_WAIT_MS)) {
    throw new Error(
      `${WAIT_ENV} must be a number of seconds above 0 and at most ${MAX_WAIT_MS / 1000} (a day), not ${JSON.stringify(raw)}`,
    );
  }
  return ms;
}

/**
 * Create `path` holding `content`, written whole before it appears: a
 * temporary file is hard-linked into place, which fails if `path` exists.
 * The link is the commit point. Once it succeeds, `path` is the caller's,
 * whatever becomes of the temporary file: removing that is best effort, so
 * a failure there can never hide a lock or break this process now owns.
 * Returns "created", "exists", or "busy" (a transient error) with its code
 * and the error; or "expired" when `mayLink()`, asked once the temporary
 * file is written and immediately before linking, says no. Any other failure
 * throws, keeping the code and path.
 */
function tryCreate(path, content, mayLink = () => true) {
  const temp = tempName(path);
  try {
    writeFileSync(temp, content, { flag: "wx" });
  } catch (error) {
    discard(temp);
    throw error;
  }
  // Writing can take long: the link is the change, so the deadline is asked here.
  if (!mayLink()) {
    discard(temp);
    return { state: "expired" };
  }
  let result;
  try {
    linkSync(temp, path);
    result = { state: "created" };
  } catch (error) {
    if (error.code === "EEXIST") result = { state: "exists" };
    // ENOENT: another build's leftover sweep took the temporary file.
    else if (transient(error.code) || error.code === "ENOENT") result = { state: "busy", code: error.code, error };
    else {
      discard(temp);
      const message = `cannot create ${path} by hard link (${error.code} on ${error.path}); the file system must allow hard links`;
      throw Object.assign(new Error(message, { cause: error }), { code: error.code, path: error.path });
    }
  }
  discard(temp);
  return result;
}

/**
 * Remove a temporary file, as best one can. One left behind does no harm:
 * a later build sweeps it once its writer has exited.
 */
function discard(temp) {
  try {
    rmSync(temp, { force: true });
  } catch (error) {
    console.error(`could not remove ${temp} (${error.code ?? error.message}); a later build removes it`);
  }
}

const isOwner = (value) =>
  typeof value === "object" &&
  value !== null &&
  Number.isInteger(value.pid) &&
  value.pid > 0 &&
  typeof value.host === "string" &&
  (typeof value.scope === "string" || value.scope === null) &&
  typeof value.token === "string";

/**
 * The real clock: monotonic milliseconds (no change to the wall clock moves
 * them), and a blocking sleep. An acquisition can be given another, as tests
 * do; every deadline and retry bound of that acquisition reads it.
 */
const REAL_TIME = { now: () => performance.now(), sleep };

/** A bound on retrying a busy file: the time `at`, on `time`'s clock. */
const boundAt = (time, at) => ({ time, at });
const realRetryBound = () => boundAt(REAL_TIME, REAL_TIME.now() + TRANSIENT_RETRY_MS);

/**
 * Run `operation`, retrying it with backoff while it fails transiently
 * (another process has the file open), until `until`, a bound. Then the
 * error stands. Any other error stands at once.
 */
function retryTransient(operation, until = realRetryBound()) {
  const { time, at } = until;
  for (let delay = 5; ; delay = Math.min(delay * 2, 100)) {
    try {
      return operation();
    } catch (error) {
      const left = at - time.now();
      if (!transient(error.code) || left <= 0) throw error;
      time.sleep(Math.min(delay, left));
      // A try after the bound would act past it: a removal after a deadline.
      if (time.now() >= at) throw error;
    }
  }
}

/** Remove a lock or break record if it is there; throws if it stays busy until `until`, or cannot be removed. */
function unlink(path, until) {
  retryTransient(() => rmSync(path, { force: true }), until);
}

/**
 * The process a lock or break file names: undefined if there is no file,
 * null if it is not a record. A file that stays busy until `until` throws:
 * busy is not absent.
 */
function readOwner(path, until) {
  let text;
  try {
    text = retryTransient(() => readFileSync(path, "utf8"), until);
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  }
  try {
    const owner = JSON.parse(text);
    return isOwner(owner) ? owner : null;
  } catch {
    return null;
  }
}

/**
 * A record that could not be read because it stayed busy: it proves
 * nothing, either way. Keeps the error, for whoever reports it.
 */
class Busy {
  constructor(error) {
    this.error = error;
  }
}
const isBusy = (owner) => owner instanceof Busy;
/** As readOwner, but a record that stays busy reads as a Busy. */
function peekOwner(path, until) {
  try {
    return readOwner(path, until);
  } catch (error) {
    if (transient(error.code)) return new Busy(error);
    throw error;
  }
}
/** Whether `owner` is a record that names a process (not absent, unreadable or busy). */
const named = (owner) => typeof owner === "object" && owner !== null && !isBusy(owner);

const ownerRecord = (token) =>
  JSON.stringify({ pid: process.pid, host: hostname(), scope: lockScope(), token, since: new Date().toISOString() });

/**
 * One acquisition's clock: a single deadline on `time` (the real, monotonic
 * clock unless the caller gives another), and the backoff between attempts.
 * Every path that tries again checks it.
 */
function waiting(waitLimitMs, retryMs, time) {
  const deadline = time.now() + waitLimitMs;
  let delay = 10;
  return {
    waitLimitMs,
    expired: () => time.now() >= deadline,
    /** How long a read may retry a busy file: its usual bound, but never past the deadline. */
    readUntil: () => boundAt(time, Math.min(deadline, time.now() + retryMs)),
    /** How long cleanup may retry a busy file: its usual bound, whatever the deadline. */
    cleanupUntil: () => boundAt(time, time.now() + retryMs),
    /** No retry: a last look, once the deadline has passed. */
    once: () => boundAt(time, time.now()),
    /** Sleep before the next attempt, backing off, and never past the deadline. */
    pause() {
      time.sleep(Math.max(0, Math.min(delay, deadline - time.now())));
      delay = Math.min(delay * 2, WAIT_STEP_MS);
    },
  };
}

/**
 * The error a contender gives up with on `path` after `waitedMs`, having
 * last seen `owner` there. `failure` is the filesystem error that stopped it,
 * if one did: a read that stayed busy, or a reclaim of an exited owner's lock
 * that did. Its code and path stay on the error, and it is the cause.
 */
function gaveUp(path, owner, waitedMs, code, failure = isBusy(owner) ? owner.error : undefined) {
  const tail = `(waited ${waitedMs / 1000} s; set ${WAIT_ENV} to wait longer); remove it if no build is running`;
  const detail = failure && `${failure.code} on ${failure.path ?? path}`;
  const lastError = detail ? `; last error: ${detail}` : "";
  let message;
  if (isBusy(owner)) message = `${path} could not be read: ${detail} ${tail}`;
  else if (owner && exited(owner)) {
    message = `${path} was left by process ${owner.pid}, which has exited, but could not be reclaimed${detail ? `: ${detail}` : " in time"} ${tail}`;
  } else if (owner) {
    const blind = lockScope() === null ? `; this process ${identity.problem}, so it reclaims no lock` : "";
    message = `${path} is held by process ${owner.pid} on ${owner.host} since ${owner.since}, which may still be running${blind}${lastError} ${tail}`;
  } else if (owner === null) message = `${path} cannot be read as a build lock${lastError} ${tail}`;
  else message = `cannot create ${path}${detail ? `: ${detail}` : code ? ` (${code})` : ""} ${tail}`;
  if (!failure) return new Error(message);
  return Object.assign(new Error(message, { cause: failure }), { code: failure.code, path: failure.path ?? path });
}

/**
 * Run `fn` holding <package>/.dist.lock.break, the right to remove `dead`'s
 * lock (the one carrying its token), and return what `fn` returns. Every
 * attempt at the break, the first included, is held to `clock`'s deadline:
 * taking the break starts a reclaim, which an expired acquisition must not
 * do. Returns
 * "changed" without running `fn` once that lock is gone or replaced, or once
 * the break that blocked it changes hands. Then the caller tries to take the
 * lock afresh (and, holding it, sweeps a dead break). Waits on `clock`, the
 * acquisition's. Fails at once only on a stuck break: one whose owner has
 * exited, that is still that owner's, over the same dead lock. That owner
 * died while reclaiming the lock, and no contender can safely clear the
 * break: two might, and then each would remove the other's.
 * `hooks.checkingBreak(owner)` runs just before the owner's liveness check.
 */
function withBreak(packageDir, lock, dead, clock, hooks, fn) {
  const path = join(packageDir, BREAK);
  const observed = dead.token;
  const content = ownerRecord(randomBytes(12).toString("hex"));
  // What the last look at the break saw, and the latest filesystem error in
  // it, for the error should the deadline pass.
  let seen;
  const timedOut = () =>
    seen ? gaveUp(path, seen.owner, clock.waitLimitMs, seen.code, seen.failure) : gaveUp(lock, dead, clock.waitLimitMs);
  for (;;) {
    if (clock.expired()) throw timedOut();
    // Asked again just before linking: taking the break starts the reclaim.
    const { state, code, error: linkError } = tryCreate(path, content, () => !clock.expired());
    if (state === "expired") throw timedOut();
    if (state === "created") break;
    // A break is stuck only if three things hold: its owner has exited, the
    // break is still that owner's, and the dead lock this contender came for
    // is still there. The order of the reads is what makes that sound:
    // 1. Read the break, then check that its owner has exited. Until that
    //    check, a live owner can still remove the lock and exit, so a lock
    //    read earlier would prove nothing.
    // 2. Only then read the lock. Once the break's owner is dead, only the
    //    break's holder may remove the lock, so a lock read now still
    //    carrying `observed` was not removed by that owner.
    // 3. Read the break again. The same token means the dead owner held it
    //    throughout, so no one has removed the lock since, nor can. Any other
    //    token, or none, means the owner let the break go: perhaps without
    //    removing this lock, having come for another. Then taking the lock
    //    afresh may succeed.
    // Whatever falls short of all three returns to taking the lock. A read
    // that stays busy proves nothing either way: wait and look again.
    const owner = peekOwner(path, clock.readUntil());
    if (named(owner)) hooks.checkingBreak?.(owner);
    const stopped = named(owner) && exited(owner);
    const current = peekOwner(lock, clock.readUntil());
    if (!isBusy(current) && current?.token !== observed) return "changed";
    let again;
    if (stopped && !isBusy(current)) {
      again = peekOwner(path, clock.readUntil());
      if (!isBusy(again)) {
        if (again?.token !== owner.token) return "changed";
        throw new Error(
          `${path} was left by process ${owner.pid}, which exited while it reclaimed ${lock}; remove it if no build is running`,
        );
      }
    }
    // The latest failure first: a busy re-read, then a busy first read, then the link.
    const failure = [again, current, owner].find(isBusy)?.error ?? linkError;
    seen = { owner, code, failure };
    // Backs off, then the deadline is checked before the next attempt.
    clock.pause();
    hooks.paused?.("break");
  }
  let result;
  try {
    result = fn();
  } catch (error) {
    // The reclaim's own error is the one to report. A break that cannot be
    // removed is this live process's, and counts as dead once it exits.
    quietly(() => unlink(path, clock.cleanupUntil()));
    throw error;
  }
  unlink(path, clock.cleanupUntil());
  return result;
}

/**
 * Remove a break whose owner has exited, as its owner would have. Called only
 * while holding the lock. Then no one is reclaiming (the lock's owner is
 * alive), and only the lock's owner removes a break that is not its own, so
 * nothing can replace this break between reading and removing it.
 */
function sweepBreak(packageDir, hooks, until) {
  const path = join(packageDir, BREAK);
  // A break that stays busy throws, rather than passing for absent: the
  // caller then gives the lock up and fails.
  const owner = readOwner(path, until);
  if (!named(owner) || !exited(owner)) return;
  hooks.sweeping?.(owner);
  unlink(path, until);
}

/**
 * Take `<packageDir>/.dist.lock`, reclaiming it from an owner known to have
 * exited, and waiting up to `waitLimitMs` for any other. Returns `{ path,
 * token, held(), release() }`. Once it holds the lock, it sweeps a dead
 * break; if that fails, it releases the lock and throws the sweep's error.
 * `hooks.abandoned(owner)`, `hooks.reclaiming(owner)`,
 * `hooks.reclaimed(owner)`, `hooks.checkingBreak(owner)`, `hooks.wait(owner)`,
 * `hooks.paused(where)` (after each backoff, in the "lock" or "break" loop)
 * and `hooks.sweeping(owner)` let tests interleave contenders and inject
 * failures. `transientRetryMs` bounds each retry of a busy file (a second;
 * tests shorten it): within the deadline while acquiring, on its own for
 * cleanup and release. `now` (monotonic milliseconds) and `sleep(ms)` are the
 * clock that the deadline, every retry and the release read: the real one
 * unless given another, as tests do to keep deadlines off wall time.
 */
export function acquireLock(
  packageDir,
  {
    waitLimitMs = defaultWaitLimitMs(),
    transientRetryMs = TRANSIENT_RETRY_MS,
    now = REAL_TIME.now,
    sleep: sleepFor = REAL_TIME.sleep,
    hooks = {},
  } = {},
) {
  if (typeof now !== "function" || typeof sleepFor !== "function") {
    throw new Error("now and sleep must be functions: a monotonic clock in milliseconds, and a sleep");
  }
  const time = { now, sleep: sleepFor };
  // Zero is allowed here: a single attempt.
  if (!(Number.isFinite(waitLimitMs) && waitLimitMs >= 0 && waitLimitMs <= MAX_WAIT_MS)) {
    throw new Error(
      `waitLimitMs must be a number of milliseconds from 0 to ${MAX_WAIT_MS} (a day), not ${String(waitLimitMs)}`,
    );
  }
  if (!(Number.isFinite(transientRetryMs) && transientRetryMs >= 0 && transientRetryMs <= 60_000)) {
    throw new Error(
      `transientRetryMs must be a number of milliseconds from 0 to 60000, not ${String(transientRetryMs)}`,
    );
  }
  const path = join(packageDir, LOCK);
  const token = randomBytes(12).toString("hex");
  const content = ownerRecord(token);
  const clock = waiting(waitLimitMs, transientRetryMs, time);
  // What the last attempt saw, for the error should the deadline pass.
  let last;
  const timedOut = () => {
    const moved = last.outcome === "reclaimed" || last.outcome === "changed";
    if (!moved) return gaveUp(path, last.owner, waitLimitMs, last.code, last.failure);
    // After a reclaim or a change, take a last look at what is there now. The
    // failure recorded stands, unless that look meets a newer one. The look
    // only informs the error: anything it meets is reported, not thrown in
    // its place.
    let seen;
    try {
      seen = peekOwner(path, clock.once());
    } catch (error) {
      seen = new Busy(error);
    }
    return gaveUp(path, seen, waitLimitMs, last.code, isBusy(seen) ? seen.error : last.failure);
  };
  for (;;) {
    // Every attempt after the first is held to the deadline, a reclaim's
    // included: a reclaim is progress, but dead locks could keep coming.
    // It is asked before the attempt and again just before linking.
    // The first attempt always runs, whatever the limit.
    const mayLink = () => !last || !clock.expired();
    if (!mayLink()) throw timedOut();
    const { state, code, error: linkError } = tryCreate(path, content, mayLink);
    if (state === "expired") throw timedOut();
    if (state === "created") break;
    // A lock that stays busy is judged like a live one: wait for it.
    const owner = peekOwner(path, clock.readUntil());
    let outcome;
    // The latest filesystem error this attempt met: the reclaim's, else the
    // lock's busy read, else its busy link.
    let failure;
    if (named(owner) && exited(owner)) {
      hooks.abandoned?.(owner);
      // Read again under the break: the token says whether the lock is still
      // the dead owner's. A process that has exited cannot come back, so a
      // matching token needs no second look at its PID. A busy read matches
      // nothing, so nothing is removed on it. Reading and removing the dead
      // lock are held to the acquisition's deadline; removing the break after
      // is not, so an expired acquisition still lets its break go.
      outcome = withBreak(packageDir, path, owner, clock, hooks, () => {
        hooks.reclaiming?.(owner);
        const current = peekOwner(path, clock.readUntil());
        if (isBusy(current)) {
          failure = current.error;
          return "busy";
        }
        if (current?.token !== owner.token) return "changed";
        // Removing the dead lock is the reclaim itself: never past the deadline.
        if (clock.expired()) return "expired";
        try {
          unlink(path, clock.readUntil());
        } catch (error) {
          if (!transient(error.code)) throw error;
          failure = error;
          return "busy";
        }
        hooks.reclaimed?.(owner);
        return "reclaimed";
      });
    } else if (named(owner)) hooks.wait?.(owner);
    failure ??= isBusy(owner) ? owner.error : linkError;
    last = { owner, code, outcome, failure };
    // A reclaim tries again at once; anything else backs off first.
    if (outcome !== "reclaimed") {
      clock.pause();
      hooks.paused?.("lock");
    }
  }
  try {
    sweepBreak(packageDir, hooks, clock.cleanupUntil());
  } catch (error) {
    // This acquisition fails, so keep no lock behind it: its process may
    // live on, and the lock would then count as live. The sweep's error is
    // the one to report.
    quietly(() => {
      if (readOwner(path, clock.cleanupUntil())?.token === token) unlink(path, clock.cleanupUntil());
    });
    throw error;
  }
  let released = false;
  const retryFor = () => boundAt(time, time.now() + transientRetryMs);
  return {
    path,
    token,
    held: () => readOwner(path, retryFor())?.token === token,
    /**
     * Remove the lock. Throws if it is no longer this process's, or if it
     * cannot be read or removed (busy past the retries, or another error);
     * then the release can be tried again.
     */
    release() {
      if (released) return;
      // No one removes a live owner's lock, so it should still be ours.
      if (readOwner(path, retryFor())?.token !== token) {
        throw new Error(
          `${path} was removed or replaced while this process held it, so another build may have written the same dist/; build again`,
        );
      }
      unlink(path, retryFor());
      released = true;
    },
  };
}

/** Run `cleanup` after a failure: its own error is printed, so the first one stands. */
function quietly(cleanup) {
  try {
    cleanup();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
  }
}

/** Run `fn` synchronously holding the package's build lock; a failed release fails the call. */
export function withLock(packageDir, fn, options = {}) {
  const lock = acquireLock(packageDir, options);
  let result;
  try {
    result = fn();
  } catch (error) {
    quietly(() => lock.release());
    throw error;
  }
  lock.release();
  return result;
}

/**
 * Under the lock, nothing else stages: remove what killed builds left, and
 * the temporary files of processes that have exited.
 */
function removeLeftovers(packageDir) {
  for (const name of readdirSync(packageDir)) {
    const path = join(packageDir, name);
    const temp = TEMP.exec(name);
    try {
      if (name.startsWith(STAGING_PREFIX)) rmSync(path, { recursive: true, force: true });
      else if (temp && pidGone(Number(temp[1]))) rmSync(path, { force: true });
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
 * directory go however the build ends, a signal included. A lock that is
 * no longer this build's when it ends fails the build.
 */
export async function buildDist(packageDir, build, { required = [], hooks = {}, ...lockOptions } = {}) {
  const lock = acquireLock(packageDir, { ...lockOptions, hooks });
  let staging;
  let cleaned = false;
  /** Remove the staging directory (left to the next build if it cannot be), then release the lock. */
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    if (staging) quietly(() => rmSync(staging, { recursive: true, force: true, maxRetries: 5 }));
    lock.release();
  };
  const onSignal = (signal) => {
    quietly(cleanup);
    process.exit(128 + (constants.signals[signal] ?? 0));
  };
  const onExit = () => {
    try {
      cleanup();
    } catch (error) {
      console.error(error.message);
      process.exitCode = 1;
    }
  };
  process.on("exit", onExit);
  for (const signal of SIGNALS) process.on(signal, onSignal);
  let built = false;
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
    if (!lock.held())
      throw new Error(`${lock.path} was removed or replaced while this build ran; nothing was published`);
    publish(staging, packageDir, { entries, hooks });
    built = true;
  } finally {
    process.off("exit", onExit);
    for (const signal of SIGNALS) process.off(signal, onSignal);
    // After a success, a failed release fails the build; after a failure,
    // the build's own error stands and the release's is printed.
    if (built) cleanup();
    else quietly(cleanup);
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
 * that opens the file now and then always leaves room for. On POSIX only
 * EBUSY is retried: there EPERM and EACCES mean permission is denied.
 */
function renameOver(from, to) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      renameSync(from, to);
      return;
    } catch (error) {
      if (!transient(error.code) || attempt >= 240) throw error;
      sleep(Math.min(20 + attempt * 20, 250));
    }
  }
}

/**
 * Write `path` whole: a temporary file beside it, renamed over it. A write or
 * rename that fails removes the temporary file and leaves `path` as it was.
 * `writeFile` writes the temporary file (`writeFileSync` unless a test gives
 * another).
 */
export function writeWhole(path, text, { writeFile = writeFileSync } = {}) {
  const temp = tempName(path);
  try {
    writeFile(temp, text);
    renameOver(temp, path);
  } catch (error) {
    quietly(() => rmSync(temp, { force: true }));
    throw error;
  }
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
  hooks.beforeManifest?.();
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
