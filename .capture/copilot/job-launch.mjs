// Re-runs a capture runner inside a Windows Job Object from its creation
// (job-launch.ps1), so every process it starts, the PTY host, ConPTY's console
// host and the harness included, is in the job from birth, and ending the job
// ends exactly that tree. No process is ever assigned or killed by PID.
//
// A runner calls reexecInJob() before it starts anything: on Windows, outside
// the job, it runs the same command line again inside one, with JOB_MARKER set,
// and returns that run's exit code for the runner to exit with; inside the job,
// or elsewhere, it returns undefined and the runner goes on. So the command
// line the probe list gives stays the same.
import { spawn as childSpawn } from "node:child_process";
import { join } from "node:path";

import { toolEnvironment, toolFolder } from "../../scripts/isolated-launch.mjs";

/** Set in the run inside the job. */
export const JOB_MARKER = "HKN_CAPTURE_IN_JOB";
/** The exit code for a teardown that timed out, as approval-dialog.mjs's. */
export const JOB_TEARDOWN_EXIT = 3;
const LAUNCHER = join(import.meta.dirname, "job-launch.ps1");

/**
 * Runs `file args` in a new job through job-launch.ps1 and resolves to its exit
 * code. `env` is the inner run's whole environment. The launcher ends the job
 * when the run exits and confirms it empty within `teardownMs` (else 3). If the
 * launcher itself has not finished within `timeoutMs`, it is ended, which
 * closes the job's only handle and so ends the tree, and the result is 3,
 * labelled; the wait for it to go is bounded too.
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
  spawn = childSpawn,
  log = (line) => console.error(line),
  onOutput,
}) {
  const root = env.SystemRoot ?? env.SYSTEMROOT ?? process.env.SystemRoot ?? "C:\\Windows";
  const launcher = spawn(
    join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    [
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      LAUNCHER,
      ...(noTerminateForTest ? ["-NoTerminateForTest"] : []),
    ],
    {
      cwd: toolFolder(),
      // Only what Windows PowerShell needs; Add-Type compiles in TEMP.
      env: { ...toolEnvironment(), TEMP: toolFolder(), TMP: toolFolder() },
      // The run inside shares these; a test reads them through onOutput.
      stdio: onOutput === undefined ? ["pipe", "inherit", "inherit"] : ["pipe", "pipe", "pipe"],
      windowsHide: true,
    },
  );
  if (onOutput !== undefined) {
    launcher.stdout.setEncoding("utf8").on("data", onOutput);
    launcher.stderr.setEncoding("utf8").on("data", onOutput);
  }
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

/**
 * The re-run, for a runner's own command line. Undefined inside the job or off
 * Windows; otherwise the exit code of the same command line run in a job.
 */
export async function reexecInJob({ platform = process.platform, env = process.env, run = runInJob } = {}) {
  if (platform !== "win32" || env[JOB_MARKER] === "1") return undefined;
  return run({
    file: process.execPath,
    args: [...process.execArgv, process.argv[1], ...process.argv.slice(2)],
    // The same runner, given its own environment back, with the marker: the
    // harness's environment is still built from scratch inside it.
    env: { ...env, [JOB_MARKER]: "1" },
    cwd: process.cwd(),
  });
}
