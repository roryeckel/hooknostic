// How a run of OpenCode v2's drive knows a file it writes is still the one it
// created (.capture/opencode-v2/run-files.mjs). It keeps each file's
// descriptor open for the run and writes through it; before each write it
// checks that the descriptor's file still has a link and is the one at the
// path (device and inode). Holding the descriptor keeps its inode allocated,
// so another file cannot take that number while the run lives.
import { mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { sameFile, startRun, writeOutput } from "../.capture/opencode-v2/run-files.mjs";
import { standInTemp } from "./stand-in-run.mjs";

const root = standInTemp("v2-run-files-");
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("a run file's identity", () => {
  // Simulated on every host: an inode number that matches after the run's
  // file was unlinked. On a real host the held descriptor keeps the number
  // from being reused; the link count says the file is gone either way.
  it("refuses a file at the path whose inode number matches, once the run's own file has no link", () => {
    const held = { dev: 7n, ino: 42n, nlink: 1n };
    expect(sameFile(held, { dev: 7n, ino: 42n })).toBe(true);
    expect(sameFile({ ...held, nlink: 0n }, { dev: 7n, ino: 42n })).toBe(false);
    expect(sameFile(held, { dev: 7n, ino: 43n })).toBe(false);
    expect(sameFile(held, { dev: 8n, ino: 42n })).toBe(false);
    expect(sameFile(held, undefined)).toBe(false);
  });

  // Real, on this host: unlinked and recreated between two writes.
  it("refuses to write a file another unlinked and recreated between two writes, and keeps theirs", () => {
    const caseRoot = join(root, "case");
    mkdirSync(caseRoot);
    const run = startRun(caseRoot, "observe", { verifyAtExit: false });
    try {
      writeOutput(caseRoot, "model.json", "the run's first\n");
      unlinkSync(join(caseRoot, "model.json"));
      writeFileSync(join(caseRoot, "model.json"), "the caller's\n");
      expect(() => writeOutput(caseRoot, "model.json", "the run's second\n")).toThrow(
        /Refusing to write model\.json .*no longer the file this run created/,
      );
      expect(readFileSync(join(caseRoot, "model.json"), "utf8")).toBe("the caller's\n");
    } finally {
      run.close();
    }
  });
});
