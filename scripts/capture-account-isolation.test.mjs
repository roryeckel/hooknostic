// No capture runner starts a harness against the account's own home: every
// Copilot capture process goes through .capture/copilot/isolation.mjs
// (copilotCaptureEnv, the builder the playback lane and drift driver share), and
// the Codex account-skills control runs under a disposable profile, or not at
// all where Codex would read the real one.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const root = mkdtempSync(join(tmpdir(), "hooknostic-capture-isolation-"));

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

/**
 * Every runner that starts a Copilot process, and how many raw `...process.env`
 * spreads each may keep: none.
 */
const COPILOT_RUNNERS = {
  ".capture/copilot/surface-probe.mjs": 0,
  ".capture/copilot/surface-probe-pty.mjs": 0,
  ".capture/copilot/claude-settings-probe.mjs": 0,
  ".capture/copilot/session-start-notify.mjs": 0,
  ".capture/copilot/session-start-notify-pty.mjs": 0,
  ".capture/copilot/probe.mjs": 0,
  ".capture/copilot/transport-probe.mjs": 0,
  ".capture/copilot/project-transport-probe.mjs": 0,
  ".capture/copilot/interactive-skill-probe.mjs": 0,
  ".capture/copilot/interactive-compact-probe.mjs": 0,
  ".capture/copilot/interactive-approval-probe.mjs": 0,
  ".capture/copilot/installed-plugin-probe.mjs": 0,
  ".capture/interrupt/copilot-pty.mjs": 0,
  ".capture/reply-surrogates/drive.mjs": 0,
};

describe("the Copilot capture runners", () => {
  it.each(Object.entries(COPILOT_RUNNERS))(
    "%s builds every Copilot environment through isolation.mjs",
    (file, spreads) => {
      const source = readFileSync(join(ROOT, file), "utf8");
      // Through the shared builder, directly or by the probe module's copilotEnv.
      expect(source, file).toMatch(/copilotCaptureEnv|copilotEnv\(|headless\(/);
      expect(source.match(/\.\.\.process\.env\b/g) ?? [], file).toHaveLength(spreads);
      // Nor this process's whole environment handed over as is, or as a fallback.
      expect(source, file).not.toMatch(/env:\s*process\.env\s*[,}]|:\s*process\.env\s*\)/);
      // Git setup and the binary lookup's npm run as helpers, under a checked
      // environment (isolation.mjs runHelper); the surrogate driver's one raw
      // Git call is on its Claude Code branch.
      const helpers = source.match(/exec(?:File)?Sync\("(?:git|npm)"/g) ?? [];
      expect(helpers, file).toHaveLength(file === ".capture/reply-surrogates/drive.mjs" ? 1 : 0);
      // No raw --version: it too runs under a session's isolation. The surrogate
      // driver's one raw call is on its Claude Code branch, which starts no Copilot.
      const raw = source.match(/execFileSync\(BIN, \["--version"\]/g) ?? [];
      if (file === ".capture/reply-surrogates/drive.mjs") {
        expect(raw, file).toHaveLength(1);
        expect(source, file).toMatch(
          /HARNESS === "copilot" \? copilotVersion\(BIN, SCRATCH\) : execFileSync\(BIN, \["--version"\]/,
        );
      } else {
        expect(raw, file).toEqual([]);
      }
    },
  );
});

/** The Copilot runners that drive a terminal. */
const COPILOT_PTY_RUNNERS = [
  ".capture/interrupt/copilot-pty.mjs",
  ".capture/copilot/surface-probe-pty.mjs",
  ".capture/copilot/interactive-approval-probe.mjs",
  ".capture/copilot/interactive-compact-probe.mjs",
  ".capture/copilot/interactive-skill-probe.mjs",
  ".capture/copilot/session-start-notify-pty.mjs",
];

describe("the Copilot terminal runners", () => {
  it.each(COPILOT_PTY_RUNNERS)("%s owns no terminal itself: a host process does (scripts/pty-host.mjs)", (file) => {
    const source = readFileSync(join(ROOT, file), "utf8");
    expect(source, file).not.toMatch(/node-pty"\)|\bpty\.spawn\(/);
    expect(source, file).toMatch(/spawnHostedPty\(/);
  });
});

describe("the Codex account-skills control", () => {
  const runner = join(ROOT, ".capture/harness-playback/codex-account-skills.mjs");
  const record = join(root, "codex-starts.jsonl");
  const bin = join(root, "bin");

  /** A stand-in Codex that appends the environment it was started with. */
  function standIn() {
    mkdirSync(bin, { recursive: true });
    writeFileSync(
      join(bin, "record.mjs"),
      'import { appendFileSync } from "node:fs"; appendFileSync(process.env.HKN_ENV_RECORD, JSON.stringify(process.env) + "\\n");\n',
    );
    if (process.platform === "win32") {
      writeFileSync(join(bin, "codex.cmd"), '@node "%~dp0\\record.mjs" %*\r\n');
      return join(bin, "codex.cmd");
    }
    const launcher = join(bin, "codex");
    writeFileSync(launcher, '#!/bin/sh\nexec node "$(dirname "$0")/record.mjs" "$@"\n');
    chmodSync(launcher, 0o755);
    return launcher;
  }

  function run(scratch) {
    return spawnSync(process.execPath, ["--experimental-strip-types", runner, standIn(), "--scratch", scratch], {
      cwd: root,
      encoding: "utf8",
      timeout: 240_000,
      env: {
        ...process.env,
        HKN_ENV_RECORD: record,
        // The account's directories, as this shell holds them.
        XDG_CONFIG_HOME: join(root, "account", ".config"),
        CODEX_HOME: join(root, "account", ".codex"),
      },
    });
  }

  it.runIf(process.platform === "win32")("refuses to run on Windows, where Codex reads the real profile", () => {
    const result = run(join(root, "win-scratch"));
    expect(result.status, result.stderr).toBe(3);
    expect(result.stderr).toMatch(/refuses to run on Windows/);
    expect(existsSync(record), "a stand-in Codex was started").toBe(false);
  });

  it.skipIf(process.platform === "win32")(
    "starts every Codex under a disposable profile inside its scratch folder",
    () => {
      const scratch = join(root, "posix-scratch");
      const result = run(scratch);
      expect(result.status, result.stderr).toBe(0);
      const starts = readFileSync(record, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      expect(starts.length).toBeGreaterThan(0);
      for (const env of starts) {
        for (const name of ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "CODEX_HOME"]) {
          expect(env[name]?.startsWith(scratch), `${name}=${env[name]}`).toBe(true);
        }
        expect(Object.keys(env).filter((name) => name.startsWith("XDG_"))).toEqual([]);
      }
    },
    300_000,
  );
});
