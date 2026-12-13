// Contains a harness's process tree in a Windows Job Object (copilot-job.ps1),
// so teardown ends exactly that tree and can confirm it is empty, with no
// taskkill by PID: a PID can be reused, and a terminal's exit does not prove
// its program's descendants exited. The job is kill-on-close and only the
// helper holds it, so if this process dies the tree dies with it.
//
// Windows only; elsewhere openJob returns undefined.
import { spawn as childSpawn } from "node:child_process";
import { join } from "node:path";
import { createInterface } from "node:readline";

import { toolEnvironment, toolFolder } from "../../scripts/isolated-launch.mjs";

const HELPER = join(import.meta.dirname, "copilot-job.ps1");

/**
 * Starts the job helper. Resolves to { assign, terminate, active, close }, or
 * undefined off Windows. Each call sends one request and waits, bounded, for
 * its answer.
 */
export async function openJob({ platform = process.platform, spawn = childSpawn, answerMs = 60_000 } = {}) {
  if (platform !== "win32") return undefined;
  const env = toolEnvironment();
  const root = env.SystemRoot ?? env.SYSTEMROOT ?? "C:\\Windows";
  const helper = spawn(
    join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", HELPER],
    { cwd: toolFolder(), env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true },
  );
  let stderr = "";
  helper.stderr.setEncoding("utf8").on("data", (chunk) => (stderr += chunk));
  const lines = createInterface({ input: helper.stdout });
  const waiting = [];
  const queued = [];
  lines.on("line", (line) => {
    const next = waiting.shift();
    if (next) next(line);
    else queued.push(line);
  });
  const read = () =>
    new Promise((done, fail) => {
      const timer = setTimeout(() => fail(new Error(`the job helper did not answer in ${answerMs} ms\n${stderr}`)), answerMs);
      const take = (line) => {
        clearTimeout(timer);
        try {
          done(JSON.parse(line));
        } catch {
          fail(new Error(`the job helper answered ${line}`));
        }
      };
      if (queued.length > 0) take(queued.shift());
      else waiting.push(take);
    });
  const ask = async (request) => {
    helper.stdin.write(`${JSON.stringify(request)}\n`);
    return read();
  };
  const ready = await read();
  if (ready.ok !== true) throw new Error(`the job helper did not start: ${JSON.stringify(ready)}\n${stderr}`);
  return {
    /** Puts the process in the job, refusing one not created since `sinceMs` or not running `image`. */
    assign: (pid, { sinceMs, image }) => ask({ op: "assign", pid, sinceMs, image }),
    /** Ends every process in the job; `{ ok, active }`, ok only once none is left. */
    terminate: (timeoutMs) => ask({ op: "terminate", timeoutMs }),
    active: () => ask({ op: "active" }),
    /** Closes the helper's stdin; the helper closes the job, ending anything still in it. */
    close: () =>
      new Promise((done) => {
        if (helper.exitCode !== null) return done();
        helper.once("exit", () => done());
        helper.stdin.end();
      }),
  };
}
