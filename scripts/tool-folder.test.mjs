// toolFolder()'s per-process folder, and its release after each test file
// (scripts/vitest-tool-folder.mjs): a Vitest worker is ended without an
// `exit` event, so without the release every worker that started a tool left
// an hkn-tool-* folder behind.
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { releaseToolFolder, toolFolder } from "./isolated-launch.mjs";

describe("the tool folder", () => {
  it("is one folder per process until released, then a new one", () => {
    const first = toolFolder();
    expect(toolFolder()).toBe(first);
    expect(existsSync(first)).toBe(true);
    releaseToolFolder();
    expect(existsSync(first)).toBe(false);
    const second = toolFolder();
    expect(second).not.toBe(first);
    expect(existsSync(second)).toBe(true);
    releaseToolFolder();
    releaseToolFolder(); // nothing left to release
    expect(existsSync(second)).toBe(false);
  });

  it("is released after every test file", () => {
    const config = readFileSync(fileURLToPath(new URL("../vitest.config.ts", import.meta.url)), "utf8");
    expect(config).toContain('setupFiles: ["./scripts/vitest-tool-folder.mjs"]');
    const setup = readFileSync(fileURLToPath(new URL("./vitest-tool-folder.mjs", import.meta.url)), "utf8");
    expect(setup).toContain("afterAll(() => releaseToolFolder());");
  });
});
