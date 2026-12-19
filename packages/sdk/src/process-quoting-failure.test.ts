/**
 * runProcess never throws, even when the quoting the SDK's build inlined from
 * cross-spawn fails: it cannot be loaded, it lacks a function, or it throws.
 * Each is a refusal with nothing started. The module is replaced for one
 * import of process.ts at a time.
 */
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

const dirs: string[] = [];
afterEach(() => {
  vi.doUnmock("./vendor/cross-spawn/escape.js");
  vi.resetModules();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function runWith(vendor: () => object) {
  vi.resetModules();
  vi.doMock("./vendor/cross-spawn/escape.js", vendor);
  const { runProcess } = await import("./process.js");
  const dir = mkdtempSync(join(tmpdir(), "hooknostic-quoting-"));
  dirs.push(dir);
  writeFileSync(join(dir, "mark.cmd"), `@echo ran>"%~dp0ran"\r\n`);
  const result = await runProcess(join(dir, "mark.cmd"), ["one", "two"]);
  return { result, ran: existsSync(join(dir, "ran")) };
}

describe.runIf(process.platform === "win32")("runProcess when the built-in quoting fails", () => {
  for (const [what, vendor, said] of [
    [
      "cannot be loaded",
      () => {
        throw new Error("the module could not be loaded");
      },
      // vitest reports a factory that throws in words of its own.
      "error when mocking a module",
    ],
    [
      "has lost a function",
      // Present but not a function, as a renamed export reads.
      () => ({ batchCommand: (path: string) => `"${path}"`, batchArgument: undefined }),
      "batchArgument is not a function",
    ],
    [
      "throws while quoting an argument",
      () => ({
        batchCommand: (path: string) => `"${path}"`,
        batchArgument: () => {
          throw new TypeError("quoting failed");
        },
      }),
      "quoting failed",
    ],
    [
      "throws something that is not an Error while quoting the path",
      () => ({
        batchCommand: () => {
          throw Object.create(null) as object;
        },
        batchArgument: (argument: string) => `"${argument}"`,
      }),
      "an unprintable error",
    ],
  ] as const) {
    it(`refuses, starting nothing, when it ${what}`, async () => {
      const { result, ran } = await runWith(vendor);
      expect(result.ok).toBe(false);
      expect(result.exitCode).toBeNull();
      expect(result.failure?.kind).toBe("spawn");
      expect(result.failure?.message).toMatch(/its (path|arguments) could not be quoted for cmd\.exe/);
      expect(result.failure?.message).toContain(said);
      expect(ran).toBe(false);
    });
  }
});
