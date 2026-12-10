// scripts/caller-outputs.mjs: a runner adds files where its caller pointed it,
// and never deletes, empties or replaces one already there.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { afterAll, describe, expect, it } from "vitest";

import { assertAbsent, claimEmptyFolder, writeNewFile } from "./caller-outputs.mjs";

const repo = join(import.meta.dirname, "..");
const temp = [];
afterAll(() => {
  for (const dir of temp) rmSync(dir, { recursive: true, force: true });
});
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "hooknostic-caller-outputs-"));
  temp.push(dir);
  return dir;
};

describe("caller outputs", () => {
  it("claims a new or empty folder, and refuses one that holds anything, keeping it", () => {
    const root = tempDir();
    expect(claimEmptyFolder(join(root, "new", "case"))).toBe(join(root, "new", "case"));
    mkdirSync(join(root, "empty"));
    expect(claimEmptyFolder(join(root, "empty"))).toBe(join(root, "empty"));
    mkdirSync(join(root, "earlier"));
    writeFileSync(join(root, "earlier", "summary.json"), "an earlier run's\n");
    expect(() => claimEmptyFolder(join(root, "earlier"))).toThrow(/is not empty/);
    expect(readFileSync(join(root, "earlier", "summary.json"), "utf8")).toBe("an earlier run's\n");
  });

  it("writes a new file, and refuses to replace one, keeping it", () => {
    const root = tempDir();
    writeNewFile(join(root, "out", "observations.json"), "this run's\n");
    expect(readFileSync(join(root, "out", "observations.json"), "utf8")).toBe("this run's\n");
    expect(() => writeNewFile(join(root, "out", "observations.json"), "another\n")).toThrow(/already exists/);
    expect(readFileSync(join(root, "out", "observations.json"), "utf8")).toBe("this run's\n");
    expect(() => assertAbsent(join(root, "out", "observations.json"))).toThrow(/already exists/);
    expect(() => assertAbsent(join(root, "out", "other.json"))).not.toThrow();
  });

  // A reader takes the probes' output as it is: promote.mjs promotes the very
  // folder the probes filled, which a writer's claim would refuse.
  it("claude-hook-surface's promote.mjs reads a populated HKN_PROBE_OUT", () => {
    const root = tempDir();
    const run = join(root, "out", "mcp", "0.0.0-synthetic", "run1");
    mkdirSync(run, { recursive: true });
    writeFileSync(
      join(run, "summary.json"),
      JSON.stringify({ args: ["--synthetic"], exit: 0, PreToolUse: [], PostToolUse: [], PermissionRequest: [] }),
    );
    writeFileSync(join(run, "stream.jsonl"), "{}\n");
    const into = join(root, "into");
    mkdirSync(into);
    const result = spawnSync(
      process.execPath,
      ["--experimental-strip-types", join(repo, ".capture", "claude-hook-surface", "promote.mjs"), "--into", into],
      { cwd: root, encoding: "utf8", env: { ...process.env, HKN_PROBE_OUT: join(root, "out") }, timeout: 60_000 },
    );
    expect(result.status, result.stderr).toBe(0);
    const record = JSON.parse(readFileSync(join(into, "observations-0.0.0-synthetic.json"), "utf8"));
    expect(record.probes.mcp.run1).toEqual({
      args: ["--synthetic"],
      exit: 0,
      PreToolUse: [],
      PostToolUse: [],
      PermissionRequest: [],
    });
    // Read, not touched.
    expect(readdirSync(run).sort()).toEqual(["stream.jsonl", "summary.json"]);
  }, 90_000);

  it("claude-hook-surface refuses an HKN_PROBE_OUT case folder an earlier run filled", () => {
    const root = tempDir();
    const earlier = join(root, "out", "mcp", "2.0.0", "case");
    mkdirSync(earlier, { recursive: true });
    writeFileSync(join(earlier, "stream.jsonl"), "an earlier run's\n");
    const common = pathToFileURL(join(repo, ".capture", "claude-hook-surface", "common.mjs")).href;
    const result = spawnSync(
      process.execPath,
      [
        "--experimental-strip-types",
        "--input-type=module",
        "-e",
        `const { outDir } = await import(${JSON.stringify(common)});
try { outDir("mcp", "2.0.0", "case"); console.log("claimed"); } catch (error) { console.log(error.message); }
console.log(outDir("mcp", "2.0.0", "other") === ${JSON.stringify(join(root, "out", "mcp", "2.0.0", "other"))});`,
      ],
      { cwd: root, encoding: "utf8", env: { ...process.env, HKN_PROBE_OUT: join(root, "out") }, timeout: 60_000 },
    );
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("is not empty");
    expect(result.stdout).toContain("true");
    expect(readdirSync(earlier)).toEqual(["stream.jsonl"]);
    expect(readFileSync(join(earlier, "stream.jsonl"), "utf8")).toBe("an earlier run's\n");
  }, 90_000);
});
