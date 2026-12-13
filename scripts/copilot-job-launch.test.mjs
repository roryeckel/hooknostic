// .capture/copilot/job-launch.mjs and job-launch.ps1 against real Node
// stand-in trees on Windows: a run is in a Job Object from its creation, with
// every descendant (libuv children, their children, and detached ones, as the
// PTY host is started), and ending the job ends them all. No Copilot runs, and
// nothing here kills by PID: every stand-in is ended by its job, and a test
// only looks whether a pid is still running.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { setTimeout } from "node:timers";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { clearProbeRoot } from "../.capture/copilot/approval-dialog.mjs";
import { assertInOwnJob, newJobName, runEntryInJob, runInJob, takeJobName } from "../.capture/copilot/job-launch.mjs";

const CAPTURE = fileURLToPath(new URL("../.capture/copilot/", import.meta.url));

const windows = process.platform === "win32";

// This file's own TEMP and TMP, removed when it ends: every tool folder
// (toolFolder's hkn-tool-*), scratch folder and stand-in's temp folder it
// makes is inside, so a passing run leaves nothing behind, even for a process
// a test killed before it could remove its own.
const fileTemp = mkdtempSync(join(tmpdir(), "hkn-job-launch-file-"));
beforeAll(() => {
  vi.stubEnv("TEMP", fileTemp);
  vi.stubEnv("TMP", fileTemp);
});
afterAll(() => {
  vi.unstubAllEnvs();
  clearProbeRoot(fileTemp);
});

/** A stand-in's environment: only what Node needs, its TEMP in the test's folder. */
const childEnv = (dir) => ({ SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, TEMP: dir, TMP: dir });

const made = [];
afterEach(() => {
  // A folder a killed tree held stays held for a moment after it ends, and
  // rmSync does not retry that on Node 24.
  for (const dir of made.splice(0)) clearProbeRoot(dir);
});
function scratch() {
  const dir = mkdtempSync(join(fileTemp, "hkn-job-launch-"));
  made.push(dir);
  return dir;
}

/**
 * The inner run: starts a tree of sleepers, writes its own pid and theirs
 * (atomically, once all are known), then exits `exit` (or never, with "stay").
 */
const TREE = `
const { spawn } = require("node:child_process");
const { renameSync, writeFileSync } = require("node:fs");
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
      // Whole or absent: a test polls for the file, then reads it.
      writeFileSync(out + ".part", JSON.stringify(pids));
      renameSync(out + ".part", out);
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
    env: childEnv(dir),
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
    const env = { SystemRoot: process.env.SystemRoot, KEEP: "x", Odd: "a=b ü" };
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
    // The bound covers the launcher's own start (PowerShell compiling its
    // helper) and the tree's, so it leaves a slow runner room for both: the
    // tree must be whole before the bound ends it, or "the tree with it"
    // proves nothing.
    const t = tree(dir, "stay", { timeoutMs: 30_000, log: (line) => logged.push(line) });
    let ended = false;
    const code = t.run.finally(() => (ended = true));
    while (!existsSync(t.out) && !ended) await new Promise((wake) => setTimeout(wake, 100));
    expect(existsSync(t.out), "the tree was not whole before the launcher's bound ended it").toBe(true);
    const pids = JSON.parse(readFileSync(t.out, "utf8"));
    expect(pids).toHaveLength(5);
    expect(await code).toBe(3);
    expect(logged.join("\n")).toMatch(/TEARDOWN TIMED OUT: the job launcher had not finished after 30000 ms/);
    expect(await settle(pids)).toEqual([]);
  });
});

describe("the launcher's creation of the run", () => {
  const source = readFileSync(join(CAPTURE, "job-launch.ps1"), "utf8");

  it("creates the run already in the job, atomically, and never suspended or assigned afterwards", () => {
    expect(source).toContain("new IntPtr(0x2000D)"); // PROC_THREAD_ATTRIBUTE_JOB_LIST
    expect(source).toMatch(/CreateProcessW\(file, cmd, IntPtr\.Zero, IntPtr\.Zero, true, 0x80000 \| 0x400,/);
    expect(source).not.toMatch(/AssignProcessToJobObject|ResumeThread|0x4 \| 0x400/);
  });
});

describe("the inner entry point", () => {
  it("takes --job first, and nothing else", () => {
    const name = newJobName();
    expect(takeJobName(["--job", name, "no", "--loopback"])).toEqual({ jobName: name, rest: ["no", "--loopback"] });
    expect(() => takeJobName(["no", "--loopback"])).toThrow(/started only by job-launch\.ps1/);
    expect(() => takeJobName(["--job", "Global\\other", "no"])).toThrow(/started only by job-launch\.ps1/);
  });

  it("runs a dedicated entry in a named job, with the runner's own environment and no marker", async () => {
    let seen;
    const code = await runEntryInJob({
      entry: "C:\\x\\inner.mjs",
      args: ["no", "--loopback"],
      env: { KEEP: "x" },
      jobName: "Local\\hooknostic-capture-job-test",
      run: async (spec) => {
        seen = spec;
        return 5;
      },
    });
    expect(code).toBe(5);
    expect(seen.args).toEqual([
      ...process.execArgv,
      "C:\\x\\inner.mjs",
      "--job",
      "Local\\hooknostic-capture-job-test",
      "no",
      "--loopback",
    ]);
    expect(seen.env).toEqual({ KEEP: "x" });
    expect(seen.jobName).toBe("Local\\hooknostic-capture-job-test");
  });

  it.skipIf(!windows)(
    "refuses to run, before it loads the probe, when started any other way, a former marker included",
    { timeout: 120_000 },
    () => {
      const dir = scratch();
      const env = {
        SystemRoot: process.env.SystemRoot,
        PATH: dirname(process.execPath),
        TEMP: dir,
        TMP: dir,
        COPILOT_BINARY: join(dir, "no-such-copilot.exe"),
        HKN_CAPTURE_IN_JOB: "1",
      };
      for (const args of [["no"], ["--job", newJobName(), "no"]]) {
        const result = spawnSync(process.execPath, [join(CAPTURE, "interactive-approval-inner.mjs"), ...args], {
          cwd: dir,
          env,
          encoding: "utf8",
          timeout: 90_000,
        });
        expect(result.status, result.stderr).toBe(2);
        expect(result.stderr).toMatch(/started only by job-launch\.ps1|refusing to run: not contained in job/);
      }
      // The probe would have made its folder in TEMP first thing.
      expect(readdirSync(dir)).toEqual([]);
    },
  );
});

describe("job names", () => {
  it("are 128 random bits, and the inner entry accepts only that form", () => {
    const names = Array.from({ length: 50 }, () => newJobName());
    for (const name of names) expect(name).toMatch(/^Local\\hooknostic-capture-job-[0-9a-f]{32}$/);
    expect(new Set(names).size).toBe(50);
    expect(() => takeJobName(["--job", "Local\\hooknostic-capture-job-0f8fad5b-d9cb-469f-a165-70867728950e"])).toThrow(
      /started only by job-launch\.ps1/,
    );
  });
});

describe.skipIf(!windows)("a job name already in use (Windows)", { timeout: 180_000 }, () => {
  it("refuses to run the probe's entry in another live job of the same name, and leaves that job alone", async () => {
    const dir = scratch();
    const name = newJobName();
    // A live job holding the name: a tree that stays, until its launcher ends.
    let holder;
    const t = tree(dir, "stay", { jobName: name, onLauncher: (spawned) => (holder = spawned) });
    const deadline = Date.now() + 60_000;
    while (!existsSync(t.out) && Date.now() < deadline) await new Promise((wake) => setTimeout(wake, 100));
    expect(existsSync(t.out), "the holding tree was not whole within 60 s").toBe(true);
    const held = JSON.parse(readFileSync(t.out, "utf8"));
    // The probe's entry, under the same name: it would write `ran` if started.
    const entry = join(dir, "entry.mjs");
    const ran = join(dir, "ran");
    writeFileSync(entry, `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(ran)}, "ran");`);
    let output = "";
    const code = await runEntryInJob({
      entry,
      args: [],
      env: childEnv(dir),
      jobName: name,
      run: (spec) => runInJob({ ...spec, onOutput: (chunk) => (output += chunk) }),
    });
    expect(code).not.toBe(0);
    expect(output).toMatch(/a job named .* already exists: refusing to use it; nothing was started/);
    expect(existsSync(ran)).toBe(false);
    // The other job's members were not touched.
    expect(held.filter(alive)).toEqual(held);
    holder.kill();
    await t.run;
    expect(await settle(held)).toEqual([]);
  });
});

describe.skipIf(!windows)("checking the job from inside (Windows)", { timeout: 180_000 }, () => {
  /** An inner run that reports what assertInOwnJob says for its first argument into `out`, then exits. */
  function checker(dir) {
    const script = join(dir, "check.mjs");
    const out = join(dir, "check.json");
    writeFileSync(
      script,
      `import { writeFileSync } from "node:fs";
const { assertInOwnJob } = await import(${JSON.stringify(pathToFileURL(join(CAPTURE, "job-launch.mjs")).href)});
try { writeFileSync(${JSON.stringify(out)}, JSON.stringify({ ok: true, result: await assertInOwnJob(process.argv[2]) })); }
catch (error) { writeFileSync(${JSON.stringify(out)}, JSON.stringify({ ok: false, message: error.message })); }`,
    );
    return { script, out };
  }

  it("passes in its own job, and refuses a name that is not its job", async () => {
    const dir = scratch();
    const own = newJobName();
    const { script, out } = checker(dir);
    const env = childEnv(dir);
    expect(
      await runInJob({ file: process.execPath, args: [script, own], env, cwd: dir, jobName: own, onOutput: () => {} }),
    ).toBe(0);
    expect(JSON.parse(readFileSync(out, "utf8"))).toEqual({
      ok: true,
      result: { ok: true, inJob: true, killOnClose: true, breakaway: false },
    });
    const other = newJobName();
    expect(
      await runInJob({
        file: process.execPath,
        args: [script, newJobName()],
        env,
        cwd: dir,
        jobName: other,
        onOutput: () => {},
      }),
    ).toBe(0);
    expect(JSON.parse(readFileSync(out, "utf8"))).toMatchObject({
      ok: false,
      message: expect.stringMatching(/no job named/),
    });
  });

  it("refuses its own job when that job is not kill-on-close", async () => {
    const dir = scratch();
    const own = newJobName();
    const { script, out } = checker(dir);
    const env = childEnv(dir);
    // The run itself exits at once; terminating the job ends whatever is left.
    expect(
      await runInJob({
        file: process.execPath,
        args: [script, own],
        env,
        cwd: dir,
        jobName: own,
        noKillOnCloseForTest: true,
        onOutput: () => {},
      }),
    ).toBe(0);
    expect(JSON.parse(readFileSync(out, "utf8"))).toMatchObject({
      ok: false,
      message: expect.stringMatching(/"inJob":true,"killOnClose":false/),
    });
  });

  it("refuses outside any job of its own, even with a real job's name", async () => {
    await expect(assertInOwnJob(newJobName())).rejects.toThrow(/refusing to run: not contained/);
  });
});

describe.skipIf(!windows)("abrupt death (Windows)", { timeout: 180_000 }, () => {
  /**
   * Processes this test started, as the system lists them (a look, not a
   * kill): any whose command line names its folder or its job (the launcher's
   * names the job), PowerShell included. Only the scan itself is left out.
   */
  function processesNaming(markers) {
    const like = markers.map((marker) => `$_.CommandLine -like '*${marker}*'`).join(" -or ");
    const result = spawnSync(
      join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      [
        "-NoProfile",
        "-Command",
        `$me = $PID; Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $me -and (${like}) } | ForEach-Object { $_.ProcessId.ToString() + ' ' + $_.Name }`,
      ],
      { encoding: "utf8" },
    );
    return result.stdout.split(/\r?\n/).filter(Boolean);
  }
  async function noneLeft(dir, jobName) {
    const markers = [basename(dir), jobName.split("-").at(-1)];
    const deadline = Date.now() + 15_000;
    let left = processesNaming(markers);
    while (left.length > 0 && Date.now() < deadline) {
      await new Promise((wake) => setTimeout(wake, 300));
      left = processesNaming(markers);
    }
    return left;
  }
  async function waitFor(path) {
    const deadline = Date.now() + 60_000;
    while (!existsSync(path)) {
      if (Date.now() > deadline) throw new Error(`no ${path}`);
      await new Promise((wake) => setTimeout(wake, 100));
    }
  }

  /** An outer probe stand-in: a Node process that runs the tree in a job, and waits. */
  function outer(dir, jobName) {
    const script = join(dir, "tree.cjs");
    writeFileSync(script, TREE);
    const pids = join(dir, "pids.json");
    const driver = join(dir, "outer.mjs");
    writeFileSync(
      driver,
      `const { runInJob } = await import(${JSON.stringify(pathToFileURL(join(CAPTURE, "job-launch.mjs")).href)});
process.exit(await runInJob({ file: process.execPath, args: [${JSON.stringify(script)}, ${JSON.stringify(pids)}, "stay"], env: { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, TEMP: process.env.TEMP, TMP: process.env.TMP }, cwd: ${JSON.stringify(dir)}, jobName: ${JSON.stringify(jobName)}, onOutput: () => {} }));`,
    );
    const child = spawn(process.execPath, [driver], {
      cwd: dir,
      stdio: "ignore",
      env: childEnv(dir),
    });
    return { child, pids };
  }

  it.each([
    ["while the helper is still starting", false],
    ["with the run's whole tree running", true],
  ])("leaves nothing when the outer probe dies %s", async (_, running) => {
    const dir = scratch();
    const jobName = newJobName();
    const { child, pids } = outer(dir, jobName);
    if (running) await waitFor(pids);
    else await new Promise((wake) => setTimeout(wake, 150));
    child.kill();
    // The launcher, its run and the run's tree, all of them.
    expect(await noneLeft(dir, jobName)).toEqual([]);
    if (existsSync(pids)) expect(await settle(JSON.parse(readFileSync(pids, "utf8")))).toEqual([]);
  });

  it.each([
    ["before it creates the run", false],
    ["with the run's whole tree running", true],
  ])("leaves nothing when the helper dies %s", async (_, running) => {
    const dir = scratch();
    const script = join(dir, "tree.cjs");
    writeFileSync(script, TREE);
    const pids = join(dir, "pids.json");
    let launcher;
    const jobName = newJobName();
    const run = runInJob({
      file: process.execPath,
      args: [script, pids, "stay"],
      env: childEnv(dir),
      cwd: dir,
      jobName,
      onOutput: () => {},
      onLauncher: (spawned) => (launcher = spawned),
    });
    if (running) await waitFor(pids);
    launcher.kill();
    expect(await run).not.toBe(0);
    // The launcher's own exit, then everything it started.
    expect(launcher.exitCode !== null || launcher.signalCode !== null).toBe(true);
    expect(await noneLeft(dir, jobName)).toEqual([]);
    if (existsSync(pids)) expect(await settle(JSON.parse(readFileSync(pids, "utf8")))).toEqual([]);
  });
});
