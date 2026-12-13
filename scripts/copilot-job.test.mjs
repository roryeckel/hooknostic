// .capture/copilot/copilot-job.mjs and copilot-job.ps1 against real Node
// stand-in processes on Windows: the job takes exactly the process it was
// asked for, refuses a reused PID or another program, refuses a tree that
// started children before the assignment, ends the whole tree and confirms it
// empty, and ends it when its helper goes. No Copilot runs here.
import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { createInterface } from "node:readline";
import { setTimeout } from "node:timers";

import { afterEach, describe, expect, it } from "vitest";

import { openJob } from "../.capture/copilot/copilot-job.mjs";

const windows = process.platform === "win32";
const NODE = realpathSync.native(process.execPath);

/**
 * A stand-in tree: a Node parent that, on "go" (or at once with `early`),
 * starts a child, which starts a grandchild; it prints each pid as a line.
 */
const PARENT = `
const { spawn } = require("node:child_process");
const sleeper = "setInterval(() => {}, 1000)";
const grand = "const g = require('node:child_process').spawn(process.execPath, ['-e', " + JSON.stringify(sleeper) + "], { stdio: 'ignore' }); console.log(g.pid); setInterval(() => {}, 1000)";
const start = () => {
  const c = spawn(process.execPath, ["-e", grand], { stdio: ["ignore", "pipe", "ignore"] });
  console.log(c.pid);
  c.stdout.on("data", (d) => process.stdout.write(d));
};
if (process.argv[1] === "early") start();
process.stdin.on("data", () => start());
setInterval(() => {}, 1000);
`;

const started = [];
afterEach(() => {
  for (const pid of started.splice(0)) {
    try {
      process.kill(pid);
    } catch {
      // Already gone, as the job should have left it.
    }
  }
});

function standIn(early = false) {
  const sinceMs = Date.now() - 20;
  const parent = spawn(process.execPath, ["-e", PARENT, early ? "early" : "late"], {
    stdio: ["pipe", "pipe", "ignore"],
  });
  started.push(parent.pid);
  const pids = [];
  const waiters = [];
  createInterface({ input: parent.stdout }).on("line", (line) => {
    const pid = Number(line.trim());
    if (!Number.isInteger(pid)) return;
    pids.push(pid);
    started.push(pid);
    for (const wake of waiters.splice(0)) wake();
  });
  const count = async (n) => {
    const deadline = Date.now() + 15_000;
    while (pids.length < n) {
      if (Date.now() > deadline) throw new Error(`the stand-in printed ${pids.length} pids`);
      await new Promise((wake) => {
        waiters.push(wake);
        setTimeout(wake, 200);
      });
    }
    return pids;
  };
  return { parent, sinceMs, count };
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe.skipIf(!windows)("a Copilot Job Object (Windows)", { timeout: 120_000 }, () => {
  it("ends the whole tree started after the assignment, and confirms the job empty", async () => {
    const job = await openJob();
    try {
      const tree = standIn();
      const assigned = await job.assign(tree.parent.pid, { sinceMs: tree.sinceMs, image: NODE });
      expect(assigned).toMatchObject({ ok: true, op: "assigned", active: 1 });
      tree.parent.stdin.write("go\n");
      const [child, grandchild] = await tree.count(2);
      expect((await job.active()).active).toBe(3);
      expect(await job.terminate(10_000)).toEqual({ ok: true, op: "terminated", active: 0 });
      for (const pid of [tree.parent.pid, child, grandchild]) expect(alive(pid), `pid ${pid}`).toBe(false);
    } finally {
      await job.close();
    }
  });

  it("refuses a process created before the spawn (a reused PID), and one running another program", async () => {
    const job = await openJob();
    try {
      const tree = standIn();
      const early = await job.assign(tree.parent.pid, { sinceMs: Date.now() + 60_000, image: NODE });
      expect(early).toMatchObject({ ok: false });
      expect(early.reason).toMatch(/before the spawn/);
      const other = await job.assign(tree.parent.pid, { sinceMs: tree.sinceMs, image: "C:\\Windows\\notepad.exe" });
      expect(other.reason).toMatch(/runs .*node\.exe, not C:\\Windows\\notepad\.exe/i);
      expect((await job.active()).active).toBe(0);
    } finally {
      await job.close();
    }
  });

  it("refuses a tree that started children before the assignment", async () => {
    const job = await openJob();
    try {
      const tree = standIn(true);
      await tree.count(2);
      const assigned = await job.assign(tree.parent.pid, { sinceMs: tree.sinceMs, image: NODE });
      expect(assigned.ok).toBe(false);
      expect(assigned.reason).toMatch(/outside the job/);
    } finally {
      await job.close();
    }
  });

  it("ends what is in the job when its helper closes (kill-on-close)", async () => {
    const job = await openJob();
    const tree = standIn();
    expect((await job.assign(tree.parent.pid, { sinceMs: tree.sinceMs, image: NODE })).ok).toBe(true);
    tree.parent.stdin.write("go\n");
    const pids = [tree.parent.pid, ...(await tree.count(2))];
    await job.close();
    const deadline = Date.now() + 10_000;
    while (pids.some(alive) && Date.now() < deadline) await new Promise((wake) => setTimeout(wake, 100));
    expect(pids.filter(alive)).toEqual([]);
  });
});

describe("off Windows", () => {
  it("opens no job", async () => {
    expect(await openJob({ platform: "linux" })).toBeUndefined();
  });
});
