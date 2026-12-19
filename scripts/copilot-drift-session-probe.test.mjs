// .capture/copilot/drift-session-probe.mjs takes its folder as `--scratch
// <dir>` (.capture/README.md), read by the Copilot runners' shared parser
// (scratch-option.mjs), and gives anything else the usage message before it
// loads or starts anything.
//
// No Copilot runs here. The refused command lines exit before the probe loads
// the driver, and each start has two guards in case a change lets one through:
// its PATH holds only Node's own folder, so no `copilot` resolves, and VITEST is
// set, so the driver's launch refuses any binary that is not a registered
// stand-in (scripts/harness-launch.mjs). The accepted command line is never
// started.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { takeScratch } from "../.capture/copilot/scratch-option.mjs";

const PROBE = fileURLToPath(new URL("../.capture/copilot/drift-session-probe.mjs", import.meta.url));
const USAGE = "usage: drift-session-probe.mjs --scratch <dir>";

const made = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function scratch() {
  const dir = mkdtempSync(join(tmpdir(), "hkn-drift-probe-args-"));
  made.push(dir);
  return dir;
}

describe("takeScratch", () => {
  it("takes --scratch from any position, resolved against the working folder", () => {
    expect(takeScratch(["--scratch", "runs"])).toEqual({ scratch: resolve("runs"), rest: [] });
    expect(takeScratch(["mode", "--scratch", "runs", "x"])).toEqual({ scratch: resolve("runs"), rest: ["mode", "x"] });
  });

  it("leaves arguments alone without the option, and refuses it without a folder", () => {
    expect(takeScratch(["/drift/drift-session"])).toEqual({ scratch: undefined, rest: ["/drift/drift-session"] });
    expect(() => takeScratch(["--scratch"])).toThrow("--scratch needs a folder");
    expect(() => takeScratch(["--scratch", "--other"])).toThrow("--scratch needs a folder");
  });
});

describe("drift-session-probe.mjs's command line", () => {
  /** Starts the probe with `args` under the two guards; returns its exit and stderr. */
  function start(args, cwd) {
    const result = spawnSync(process.execPath, ["--experimental-strip-types", PROBE, ...args], {
      cwd,
      env: {
        PATH: dirname(process.execPath),
        ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
        VITEST: "true",
      },
      encoding: "utf8",
      timeout: 60_000,
    });
    return { status: result.status, stderr: result.stderr };
  }

  it.each([
    ["no argument", () => []],
    ["a bare folder, the old spelling", (dir) => [dir]],
    ["--scratch with no folder", () => ["--scratch"]],
    ["--scratch and a stray argument", (dir) => ["--scratch", dir, "extra"]],
  ])("refuses %s with the usage message, before making a run folder", (_, args) => {
    const dir = scratch();
    const { status, stderr } = start(args(dir), dir);
    expect(status).toBe(2);
    expect(stderr).toContain(USAGE);
    // freshRunFolder would have made <dir>/copilot-XXXXXX for a run.
    expect(readdirSync(dir)).toEqual([]);
  });

  it("reads its folder with the shared parser, not by position", async () => {
    const source = await import("node:fs").then(({ readFileSync }) => readFileSync(PROBE, "utf8"));
    expect(source).toContain('import { takeScratch } from "./scratch-option.mjs";');
    expect(source).toContain("takeScratch(process.argv.slice(2))");
    expect(source).not.toMatch(/process\.argv\[2\]/);
    expect(existsSync(fileURLToPath(new URL("../.capture/copilot/scratch-option.mjs", import.meta.url)))).toBe(true);
  });
});
