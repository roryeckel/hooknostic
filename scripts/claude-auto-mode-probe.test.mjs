// .capture/claude-auto-mode-rewrite: what probe.mjs --paid --flags-on refuses
// before it runs any claude binary, and what flag-fetch.mjs records. No real
// Claude Code runs: a stand-in `claude` records whether it was started, and
// the probe's home is a scratch directory, so a refusal that failed to fire
// would fail on the stand-in's marker without touching a real install.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  featureFlagRecord,
  FLAG_FETCH_OFF,
  flagFetchOffVariables,
} from "../.capture/claude-auto-mode-rewrite/flag-fetch.mjs";

const probe = fileURLToPath(new URL("../.capture/claude-auto-mode-rewrite/probe.mjs", import.meta.url));

/** A stand-in claude that writes HKN_STUB_MARKER when started and answers --version. */
function standInClaude(dir) {
  const script = join(dir, "stand-in-claude.mjs");
  writeFileSync(
    script,
    'import { writeFileSync } from "node:fs"; writeFileSync(process.env.HKN_STUB_MARKER, "ran"); console.log("9.9.9 (Claude Code)");\n',
  );
  if (process.platform === "win32") {
    const launcher = join(dir, "claude.cmd");
    writeFileSync(launcher, '@node "%~dp0stand-in-claude.mjs" %*\r\n');
    return launcher;
  }
  const launcher = join(dir, "claude");
  writeFileSync(launcher, '#!/bin/sh\nexec node "$(dirname "$0")/stand-in-claude.mjs" "$@"\n');
  chmodSync(launcher, 0o755);
  return launcher;
}

/** Run the probe in --paid --flags-on mode with exactly `set` of the fetch-off variables. */
function runFlagsOn(set) {
  const scratch = mkdtempSync(join(tmpdir(), "hkn-auto-mode-probe-"));
  try {
    const home = join(scratch, "home");
    const probeScratch = join(scratch, "probe-scratch");
    mkdirSync(home);
    mkdirSync(probeScratch);
    const marker = join(scratch, "claude-ran");
    const inherited = Object.fromEntries(
      Object.entries(process.env).filter(([name]) => !FLAG_FETCH_OFF.includes(name.toUpperCase())),
    );
    const result = spawnSync(process.execPath, ["--experimental-strip-types", probe, "--paid", "--flags-on"], {
      encoding: "utf8",
      timeout: 60_000,
      env: {
        ...inherited,
        ...set,
        HKN_AUTO_MODE_PAID: "1",
        HOOKNOSTIC_CLAUDE_BIN: standInClaude(scratch),
        HKN_STUB_MARKER: marker,
        HKN_PROBE_SCRATCH: probeScratch,
        HKN_PROBE_OUT: join(scratch, "out"),
        HOME: home,
        USERPROFILE: home,
      },
    });
    return {
      status: result.status,
      stderr: result.stderr,
      claudeRan: existsSync(marker),
      scratchEntries: readdirSync(probeScratch),
    };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

describe("probe.mjs --paid --flags-on", () => {
  // Review finding: the check read the session's environment after cleanEnv()
  // had dropped every CLAUDE_* variable, so these two were stripped silently
  // and the run went ahead. They must be refused like the others.
  it.each(["CLAUDE_CODE_DISABLE_FEATURE_FLAGS", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "DISABLE_TELEMETRY"])(
    "refuses an inherited %s before running any claude binary",
    (name) => {
      const run = runFlagsOn({ [name]: "1" });
      expect(run.stderr).toContain(`--flags-on needs feature-flag fetching, but the environment sets ${name}`);
      expect(run.status).not.toBe(0);
      expect(run.claudeRan).toBe(false);
      expect(run.scratchEntries).toEqual([]);
    },
    90_000,
  );
});

describe("flag-fetch.mjs", () => {
  it("names every set fetch-off variable, in any case, and ignores empty ones", () => {
    expect(
      flagFetchOffVariables({ PATH: "x", Do_Not_Track: "0", DISABLE_TELEMETRY: "", DISABLE_GROWTHBOOK: "1" }),
    ).toEqual(["DISABLE_GROWTHBOOK", "Do_Not_Track"]);
  });

  it("records a shared flag-cache update only as indirect evidence, never as a confirmed fetch", () => {
    // Review finding: the cache is shared by every Claude Code process, so an
    // update inside the session's window, even with no other process seen at
    // its start or end, cannot show that this session fetched.
    const record = featureFlagRecord({
      env: { PATH: "x" },
      before: { cachedFeatureFlagsAt: 100 },
      after: { cachedFeatureFlagsAt: 150 },
      startedAt: 120,
      endedAt: 200,
      othersAtStart: 0,
      othersAtEnd: 0,
    });
    expect(record.fetching).toBe("enabled");
    expect(record.indirectFetchEvidence.sharedCacheUpdatedInSessionWindow).toBe(true);
    expect(JSON.stringify(record)).not.toMatch(/confirm/i);
  });
});
