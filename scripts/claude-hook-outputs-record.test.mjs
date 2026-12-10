// How .capture/claude-hook-outputs/promote.mjs updates a committed
// observations file (record.mjs): whole or not at all, and one promotion of a
// file at a time. No harness starts.
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { updateRecord } from "../.capture/claude-hook-outputs/record.mjs";

const RECORD = new URL("../.capture/claude-hook-outputs/record.mjs", import.meta.url).href;
const dirs = [];
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), "hkn-record-"));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("updateRecord", () => {
  it("leaves the committed file as it was when the write is interrupted", () => {
    // Review finding: promote.mjs wrote the file in place, so an interruption
    // could leave it truncated.
    const dir = temp();
    const path = join(dir, "observations-9.9.9.json");
    const before = `${JSON.stringify({ probes: { kept: true } }, null, 2)}\n`;
    writeFileSync(path, before);
    const interrupted = (file, text) => {
      writeFileSync(file, text.slice(0, 7));
      throw new Error("interrupted mid-write");
    };
    expect(() =>
      updateRecord(path, (current) => `${JSON.stringify({ ...current, added: true }, null, 2)}\n`, {
        writeFile: interrupted,
      }),
    ).toThrow("interrupted mid-write");
    expect(readFileSync(path, "utf8")).toBe(before);
    // Nothing half-written is left beside it either.
    expect(readdirSync(dir).filter((name) => name.startsWith("observations-"))).toEqual(["observations-9.9.9.json"]);
  });

  it("lands both of two promotions of the same file that run at once", async () => {
    // Review finding: two promotions could read the same file, and the later
    // write dropped the earlier one's entries.
    const dir = temp();
    const path = join(dir, "observations-9.9.9.json");
    writeFileSync(path, `${JSON.stringify({ probes: {} })}\n`);
    const child = join(dir, "promote-one.mjs");
    // Each reads the file, holds its update for 400 ms, then writes: unless
    // they are serialized, both read the same file and one entry is lost.
    writeFileSync(
      child,
      `const [record, path, key, startAt] = process.argv.slice(2);
const { updateRecord } = await import(record);
while (Date.now() < Number(startAt)) {}
updateRecord(path, (current) => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400);
  return JSON.stringify({ ...current, probes: { ...current.probes, [key]: true } }) + "\\n";
});
`,
    );
    const startAt = Date.now() + 1_500;
    const run = (key) =>
      new Promise((resolve) => {
        const proc = spawn(process.execPath, [child, RECORD, path, key, String(startAt)], {
          stdio: ["ignore", "ignore", "pipe"],
        });
        let stderr = "";
        proc.stderr.on("data", (chunk) => (stderr += chunk));
        proc.on("close", (code) => resolve({ code, stderr }));
      });
    const results = await Promise.all([run("first"), run("second")]);
    for (const result of results) expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(readFileSync(path, "utf8")).probes).toEqual({ first: true, second: true });
    expect(existsSync(path)).toBe(true);
  }, 30_000);
});
