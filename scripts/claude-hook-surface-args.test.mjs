// The claude-hook-surface runners' arguments (.capture/claude-hook-surface/args.mjs):
// `--scratch` and its operand are consumed before case selection, so a scratch
// folder's name is never read as a case, and a stray argument stops a runner
// before it starts anything. No harness runs here: the runners get a stand-in
// Claude that only records that it was started.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, describe, expect, it } from "vitest";

import { parseRunnerArgs } from "../.capture/claude-hook-surface/args.mjs";

const repo = fileURLToPath(new URL("..", import.meta.url));
const temp = [];
afterAll(() => {
  for (const dir of temp) rmSync(dir, { recursive: true, force: true });
});
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "hooknostic-hook-surface-args-"));
  temp.push(dir);
  return dir;
};

describe("claude-hook-surface runner arguments", () => {
  const names = ["observe", "deny-shell-matcher"];

  it("take a scratch folder named like a case as the folder, not the case", () => {
    expect(parseRunnerArgs(["--scratch", "observe", "deny-shell-matcher"], names, "/work")).toEqual({
      scratch: resolve("/work", "observe"),
      cases: ["deny-shell-matcher"],
    });
    expect(parseRunnerArgs(["--scratch=observe"], names, "/work")).toEqual({
      scratch: resolve("/work", "observe"),
      cases: names,
    });
    expect(parseRunnerArgs([], names, "/work")).toEqual({ scratch: undefined, cases: names });
  });

  it("refuse a missing operand, a second scratch folder and an unknown case", () => {
    expect(() => parseRunnerArgs(["--scratch"], names)).toThrow("--scratch needs a folder");
    expect(() => parseRunnerArgs(["--scratch", "--scratch", "x"], names)).toThrow("--scratch needs a folder");
    expect(() => parseRunnerArgs(["--scratch", "a", "--scratch=b"], names)).toThrow("given twice");
    expect(() => parseRunnerArgs(["constructor"], names)).toThrow("unknown argument constructor");
  });

  it.each(["monitor", "permission-headless", "permission-context-pty"])(
    "%s reads its arguments before it starts Claude",
    (runner) => {
      const dir = tempDir();
      const log = join(dir, "started.log");
      const standIn = join(dir, process.platform === "win32" ? "claude.cmd" : "claude");
      writeFileSync(
        standIn,
        process.platform === "win32"
          ? `@echo started>>"${log}"\r\n@exit /b 1\r\n`
          : `#!/bin/sh\necho started >> '${log}'\nexit 1\n`,
      );
      if (process.platform !== "win32") chmodSync(standIn, 0o755);
      const result = spawnSync(
        process.execPath,
        [
          "--experimental-strip-types",
          join(repo, ".capture", "claude-hook-surface", `${runner}.mjs`),
          "--scratch",
          join(dir, "runs"),
          "not-a-case",
        ],
        {
          cwd: dir,
          encoding: "utf8",
          timeout: 60_000,
          env: {
            ...process.env,
            HOOKNOSTIC_CLAUDE_BIN: standIn,
            HKN_PROBE_OUT: join(dir, "out"),
            HKN_PROBE_SCRATCH: join(dir, "elsewhere"),
          },
        },
      );
      expect(existsSync(log), "the runner started Claude before reading its arguments").toBe(false);
      expect(result.status, result.stdout + result.stderr).not.toBe(0);
      expect(result.stderr).toContain("unknown argument not-a-case");
    },
    90_000,
  );
});
