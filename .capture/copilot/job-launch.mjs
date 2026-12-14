// Runs a capture runner's work inside a Windows Job Object from its creation
// (job-launch.ps1), so every process it starts, the PTY host, ConPTY's console
// host and the harness included, is in the job from birth, and ending the job
// ends exactly that tree. No process is ever assigned or killed by PID.
//
// The runner's own command line stays as it was: on Windows it calls
// runEntryInJob with a dedicated inner entry point, which only the helper
// starts, in a named job. That entry calls takeJobName and assertInOwnJob
// before it loads or starts anything else, and refuses unless it really is in
// that job, kill-on-close with no breakaway. There is no setting that skips
// containment.
import { spawn as childSpawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { join } from "node:path";

import { toolEnvironment, toolFolder } from "../../scripts/isolated-launch.mjs";

/** The exit code for a teardown that timed out, as approval-dialog.mjs's. */
export const JOB_TEARDOWN_EXIT = 3;
const LAUNCHER = join(import.meta.dirname, "job-launch.ps1");
const CHECK = join(import.meta.dirname, "job-check.ps1");

/** Windows PowerShell, from the system folder. */
function powershell(env) {
  const root = env.SystemRoot ?? env.SYSTEMROOT ?? process.env.SystemRoot ?? "C:\\Windows";
  return join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}

/** What Windows PowerShell needs, and nothing else; Add-Type compiles in TEMP. */
function helperEnvironment() {
  return { ...toolEnvironment(), TEMP: toolFolder(), TMP: toolFolder() };
}

/**
 * Runs `file args` in a new job through job-launch.ps1 and resolves to its exit
 * code. `env` is the inner run's whole environment. The launcher ends the job
 * when the run exits and confirms it empty within `teardownMs` (else 3). If the
 * launcher itself has not finished within `timeoutMs`, it is ended, which
 * closes the job's only handle and so ends the tree, and the result is 3,
 * labelled; the wait for it to go is bounded too.
 *
 * With `onNotify` (job-launch.ps1 -Notify), the run's stdout and stderr both
 * reach `onOutput` (through the launcher's stderr), and the launcher's own
 * stdout, which no process in the job holds a handle to, reaches `onNotify`:
 * "exited <code>" as soon as the run's process exits, before the job is
 * emptied. Without it the run's stdio, and every exit status and message,
 * are as before; the job is now ended, checked and closed whatever happens
 * once the run has started. A failing check still reports "job launch
 * failed" and 1 without it, and "TEARDOWN FAILED" and 3 with it
 * (`checkFailForTest` makes the check fail, for a test).
 */
export function runInJob({
  file,
  args,
  env,
  cwd,
  teardownMs = 15_000,
  timeoutMs = 30 * 60_000,
  goneMs = 10_000,
  noTerminateForTest = false,
  noKillOnCloseForTest = false,
  jobName,
  onNotify,
  notifyFailForTest = false,
  checkFailForTest = false,
  onLauncher,
  spawn = childSpawn,
  log = (line) => console.error(line),
  onOutput,
}) {
  const launcher = spawn(
    powershell(env),
    [
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      LAUNCHER,
      ...(jobName ? ["-JobName", jobName] : []),
      ...(noTerminateForTest ? ["-NoTerminateForTest"] : []),
      ...(noKillOnCloseForTest ? ["-NoKillOnCloseForTest"] : []),
      ...(onNotify ? ["-Notify"] : []),
      ...(notifyFailForTest ? ["-NotifyFailForTest"] : []),
      ...(checkFailForTest ? ["-CheckFailForTest"] : []),
    ],
    {
      cwd: toolFolder(),
      env: helperEnvironment(),
      // The run inside shares these; a test reads them through onOutput.
      stdio:
        onOutput === undefined && onNotify === undefined
          ? ["pipe", "inherit", "inherit"]
          : ["pipe", onNotify || onOutput ? "pipe" : "inherit", onOutput ? "pipe" : "inherit"],
      windowsHide: true,
    },
  );
  if (onNotify !== undefined) launcher.stdout.setEncoding("utf8").on("data", onNotify);
  else if (onOutput !== undefined) launcher.stdout.setEncoding("utf8").on("data", onOutput);
  if (onOutput !== undefined) launcher.stderr.setEncoding("utf8").on("data", onOutput);
  onLauncher?.(launcher);
  launcher.stdin.end(JSON.stringify({ file, args, cwd, env, teardownMs }));
  return new Promise((done) => {
    let finished = false;
    let timedOut = false;
    const finish = (code) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      done(code);
    };
    launcher.once("exit", (code) => finish(timedOut ? JOB_TEARDOWN_EXIT : (code ?? 1)));
    launcher.once("error", (error) => {
      log(`job launch failed: ${error.message}`);
      finish(1);
    });
    const timer = setTimeout(() => {
      timedOut = true;
      log(`TEARDOWN TIMED OUT: the job launcher had not finished after ${timeoutMs} ms; ending it, and with it the job`);
      launcher.kill();
      const gone = setTimeout(() => {
        log(`TEARDOWN TIMED OUT: the job launcher was still running ${goneMs} ms after it was ended`);
        finish(JOB_TEARDOWN_EXIT);
      }, goneMs);
      launcher.once("exit", () => clearTimeout(gone));
    }, timeoutMs);
  });
}

/** The form of a job name newJobName makes: the session's namespace and 128 random bits. */
const JOB_NAME = /^Local\\hooknostic-capture-job-[0-9a-f]{32}$/;

/**
 * A fresh, unguessable name for one run's job: 128 random bits. The launcher
 * refuses one that already names a job, so a clash cannot hand the run (or its
 * teardown) another job's members.
 */
export function newJobName() {
  return `Local\\hooknostic-capture-job-${randomBytes(16).toString("hex")}`;
}

/**
 * Runs `entry` (an inner entry point) with `args` in a new named job, and
 * resolves to its exit code. The entry receives `--job <name>` first.
 */
export function runEntryInJob({ entry, args, env = process.env, run = runInJob, jobName = newJobName() }) {
  return run({
    file: process.execPath,
    args: [...process.execArgv, entry, "--job", jobName, ...args],
    // The same runner's own environment: the harness's is still built from
    // scratch inside the run.
    env: { ...env },
    cwd: process.cwd(),
    jobName,
  });
}

/** The inner entry's `--job <name>` taken off its arguments; throws without it. */
export function takeJobName(argv) {
  if (argv[0] !== "--job" || typeof argv[1] !== "string" || !JOB_NAME.test(argv[1])) {
    throw new Error("this entry point is started only by job-launch.ps1, inside its job (--job <name> first)");
  }
  return { jobName: argv[1], rest: argv.slice(2) };
}

/**
 * Refuses unless this process is in the named job, kill-on-close and with no
 * breakaway allowed. The check runs in a child (job-check.ps1), which a
 * process is in a job only if its parent was: IsProcessInJob against the
 * named job is true for it (in libuv's own job, nested inside) exactly when
 * this process is in that job. The limits are read from the named job itself.
 * Not started detached: Windows PowerShell without a console exits 0 without
 * running.
 *
 * By name, not by an inherited job handle: a handle the run held would keep
 * the job open after the launcher died, so kill-on-close would not end the
 * tree, and Node cannot close a raw handle. libuv starts every child with
 * handle inheritance on, so it would also reach every descendant. The name is
 * 128 random bits, and the launcher refuses one that already names a job.
 */
export async function assertInOwnJob(jobName, { spawn = childSpawn, timeoutMs = 60_000 } = {}) {
  const env = helperEnvironment();
  const check = spawn(powershell(env), ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", CHECK, "-Name", jobName], {
    cwd: toolFolder(),
    env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  let out = "";
  check.stdout.setEncoding("utf8").on("data", (chunk) => (out += chunk));
  const code = await new Promise((done) => {
    const timer = setTimeout(() => done("timeout"), timeoutMs);
    // close, not exit: the answer is read in full only once stdout has closed.
    check.once("close", (exit) => {
      clearTimeout(timer);
      done(exit);
    });
    check.once("error", () => {
      clearTimeout(timer);
      done("error");
    });
  });
  if (code !== 0) {
    throw new Error(`refusing to run: not contained in job ${jobName} (${code}: ${out.trim() || "no answer"})`);
  }
  return JSON.parse(out.trim());
}