// A capture runner's owned process trees (.capture/opencode-permission/process-tree.mjs)
// are stopped however the runner ends. A fixture runner starts a child that
// starts a grandchild, as `opencode serve` under a Windows shell does, then
// fails or is interrupted; the grandchild must be gone afterwards.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";

import { afterAll, describe, expect, it } from "vitest";

const helper = pathToFileURL(
  join(import.meta.dirname, "..", ".capture", "opencode-permission", "process-tree.mjs"),
).href;
const temp = [];
const stray = [];
afterAll(() => {
  for (const pid of stray) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
  for (const dir of temp) rmSync(dir, { recursive: true, force: true });
});

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Runs a fixture runner that owns a two-level tree, ends it by `ending`, and returns the grandchild's pid. */
async function runFixture(ending) {
  const dir = mkdtempSync(join(tmpdir(), "hooknostic-process-tree-"));
  temp.push(dir);
  const pidFile = join(dir, "grandchild.pid");
  // The runner's shape: a `shell: true` child, cmd.exe or sh, running the
  // process that matters. On Windows Node kills its own direct children when it
  // exits, but lets theirs break away, so only this shape can outlive it there.
  const grandchild = join(dir, "grandchild.cjs");
  writeFileSync(
    grandchild,
    `require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);\n`,
  );
  const command = `"${process.execPath}" "${grandchild}"`;
  const fixture = join(dir, "runner.mjs");
  writeFileSync(
    fixture,
    [
      `import { existsSync } from "node:fs";`,
      `import { reapOnExit, spawnOwned } from ${JSON.stringify(helper)};`,
      `reapOnExit();`,
      `spawnOwned(${JSON.stringify(command)}, [], { shell: true, stdio: "ignore" });`,
      `while (!existsSync(${JSON.stringify(pidFile)})) await new Promise((r) => setTimeout(r, 50));`,
      `console.log("ready");`,
      ending === "throw" ? `throw new Error("the runner failed");` : `setInterval(() => {}, 1000);`,
    ].join("\n"),
  );
  // A temporary folder of the runner's own, to see what it leaves there.
  const runnerTemp = join(dir, "temp");
  mkdirSync(runnerTemp);
  const env = { ...process.env, TEMP: runnerTemp, TMP: runnerTemp, TMPDIR: runnerTemp };
  const runner = spawn(process.execPath, [fixture], { env, stdio: ["ignore", "pipe", "pipe"] });
  await new Promise((ready) => runner.stdout.on("data", (data) => String(data).includes("ready") && ready()));
  const pid = Number(readFileSync(pidFile, "utf8"));
  stray.push(pid);
  if (ending !== "throw") runner.kill(ending);
  await new Promise((done) => runner.on("exit", done));
  for (let i = 0; i < 50 && alive(pid); i += 1) await sleep(100);
  expect(existsSync(pidFile)).toBe(true);
  return { pid, left: readdirSync(runnerTemp) };
}

describe("a capture runner's owned process tree", () => {
  // Nor does the runner leave anything in its temporary folder: on Windows the
  // reaping makes its tool folder (hkn-tool-*) during the `exit` event, too
  // late for the removal toolFolder() registers then.
  it("is stopped when the runner fails, and the runner's temporary folder is left empty", async () => {
    const { pid, left } = await runFixture("throw");
    expect(alive(pid), "the grandchild outlived its runner").toBe(false);
    expect(left).toEqual([]);
  }, 30_000);

  // Windows delivers no signal a test can send; there, a console's Ctrl+C reaches
  // the same SIGINT handler.
  it.skipIf(process.platform === "win32").each(["SIGINT", "SIGTERM"])(
    "is stopped when the runner is interrupted by %s",
    async (signal) => {
      const { pid, left } = await runFixture(signal);
      expect(alive(pid), "the grandchild outlived its runner").toBe(false);
      expect(left).toEqual([]);
    },
    30_000,
  );
});
