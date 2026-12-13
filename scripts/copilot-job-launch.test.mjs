// .capture/copilot/job-launch.mjs and job-launch.ps1 against real Node
// stand-in trees on Windows: a run is in a Job Object from its creation, with
// every descendant (libuv children, their children, and detached ones, as the
// PTY host is started), and ending the job ends them all. No Copilot runs, and
// nothing here kills by PID: every stand-in is ended by its job, and a test
// only looks whether a pid is still running.
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers";

import { afterEach, describe, expect, it } from "vitest";

import { clearProbeRoot } from "../.capture/copilot/approval-dialog.mjs";
import { JOB_MARKER, reexecInJob, runInJob } from "../.capture/copilot/job-launch.mjs";

const windows = process.platform === "win32";
const made = [];
afterEach(() => {
  // A folder a killed tree held stays held for a moment after it ends, and
  // rmSync does not retry that on Node 24.
  for (const dir of made.splice(0)) clearProbeRoot(dir);
});
function scratch() {
  const dir = mkdtempSync(join(tmpdir(), "hkn-job-launch-"));
  made.push(dir);
  return dir;
}

/** The inner run: starts a tree of sleepers, writes its own pid and theirs, then exits `exit` (or never, with "stay"). */
const TREE = `
const { spawn } = require("node:child_process");
const { writeFileSync } = require("node:fs");
const [out, exit] = process.argv.slice(2);
const sleeper = "setInterval(() => {}, 1000)";
const parentOf = (detached) => "const { spawn } = require('node:child_process'); const c = spawn(process.execPath, ['-e', " + JSON.stringify(sleeper) + "], { stdio: 'ignore' }); process.stdout.write(String(c.pid)); setInterval(() => {}, 1000)";
const pids = [process.pid];
let waiting = 2;
for (const detached of [false, true]) {
  const c = spawn(process.execPath, ["-e", parentOf(detached)], { detached, stdio: ["ignore", "pipe", "ignore"] });
  pids.push(c.pid);
  c.stdout.on("data", (d) => {
    pids.push(Number(String(d)));
    if (--waiting === 0) {
      writeFileSync(out, JSON.stringify(pids));
      if (exit !== "stay") process.exit(Number(exit));
    }
  });
}
`;

/** Whether `pid` is still running: only ESRCH means gone (EPERM is a process we may not signal). */
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== "ESRCH";
  }
};
async function settle(pids, ms = 10_000) {
  const deadline = Date.now() + ms;
  while (pids.some(alive) && Date.now() < deadline) await new Promise((wake) => setTimeout(wake, 100));
  return pids.filter(alive);
}

function tree(dir, exit, options = {}) {
  const out = join(dir, "pids.json");
  const script = join(dir, "tree.cjs");
  writeFileSync(script, TREE);
  let output = "";
  const run = runInJob({
    file: process.execPath,
    args: [script, out, String(exit)],
    env: { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH },
    cwd: dir,
    onOutput: (chunk) => (output += chunk),
    ...options,
  });
  return { run, out, output: () => output };
}

describe.skipIf(!windows)("a run in a Job Object from its creation (Windows)", { timeout: 120_000 }, () => {
  it("ends every descendant, libuv's, their children and detached ones, and passes the exit code on", async () => {
    const dir = scratch();
    const t = tree(dir, 7);
    expect(await t.run).toBe(7);
    const pids = JSON.parse(readFileSync(t.out, "utf8"));
    expect(pids).toHaveLength(5);
    expect(await settle(pids)).toEqual([]);
  });

  it("gives the run exactly the arguments and environment it was given", async () => {
    const dir = scratch();
    const script = join(dir, "echo.cjs");
    const out = join(dir, "echo.json");
    writeFileSync(
      script,
      `require("node:fs").writeFileSync(process.argv[2], JSON.stringify({ argv: process.argv.slice(3), env: process.env, cwd: process.cwd() }));`,
    );
    const args = [out, "plain", "with space", 'quote"inside', "trailing\\", 'back\\\\"slash', "", "ü"];
    const env = { SystemRoot: process.env.SystemRoot, [JOB_MARKER]: "1", Odd: "a=b ü" };
    expect(await runInJob({ file: process.execPath, args: [script, ...args], env, cwd: dir, onOutput: () => {} })).toBe(
      0,
    );
    const seen = JSON.parse(readFileSync(out, "utf8"));
    expect(seen.argv).toEqual(args.slice(1));
    expect(seen.cwd.toLowerCase()).toBe(dir.toLowerCase());
    // Nothing of the launcher's own PowerShell environment.
    expect(Object.keys(seen.env).sort()).toEqual(Object.keys(env).sort());
    expect(seen.env.Odd).toBe("a=b ü");
  });

  it("fails nonzero and labelled when the job is not empty within the bound, and still ends the tree", async () => {
    const dir = scratch();
    const t = tree(dir, 0, { noTerminateForTest: true, teardownMs: 500 });
    expect(await t.run).toBe(3);
    expect(t.output()).toMatch(/TEARDOWN TIMED OUT: the job still held [1-9]\d* process\(es\)/);
    expect(await settle(JSON.parse(readFileSync(t.out, "utf8")))).toEqual([]);
  });

  it("bounds the launcher itself: past the timeout it is ended, the tree with it, and the run fails labelled", async () => {
    const dir = scratch();
    const logged = [];
    const t = tree(dir, "stay", { timeoutMs: 8_000, log: (line) => logged.push(line) });
    expect(await t.run).toBe(3);
    expect(logged.join("\n")).toMatch(/TEARDOWN TIMED OUT: the job launcher had not finished after 8000 ms/);
    expect(await settle(JSON.parse(readFileSync(t.out, "utf8")))).toEqual([]);
  });
});

describe("re-running a runner in a job", () => {
  it("does nothing off Windows or inside the job", async () => {
    const run = () => {
      throw new Error("ran");
    };
    expect(await reexecInJob({ platform: "linux", env: {}, run })).toBeUndefined();
    expect(await reexecInJob({ platform: "win32", env: { [JOB_MARKER]: "1" }, run })).toBeUndefined();
  });

  it("runs the same command line in a job, with the marker, and returns its exit code", async () => {
    let seen;
    const code = await reexecInJob({
      platform: "win32",
      env: { KEEP: "x" },
      run: async (spec) => {
        seen = spec;
        return 5;
      },
    });
    expect(code).toBe(5);
    expect(seen.file).toBe(process.execPath);
    expect(seen.args).toEqual([...process.execArgv, process.argv[1], ...process.argv.slice(2)]);
    expect(seen.env).toEqual({ KEEP: "x", [JOB_MARKER]: "1" });
  });
});
