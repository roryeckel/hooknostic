// .capture/claude-auto-mode-rewrite: the paid probe's refusals, the
// environments its children get, and what flag-fetch.mjs records. No harness
// starts: preflight and the environment builders run in this process, and the
// probe itself is spawned only with a stand-in `claude` that records how it
// was started, in cases that stop before any project or terminal exists.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  featureFlagRecord,
  FLAG_FETCH_OFF,
  flagFetchOffVariables,
} from "../.capture/claude-auto-mode-rewrite/flag-fetch.mjs";
import {
  assertPaidEnvironment,
  AUTOMATION_NAMES,
  checkVersion,
  paidEnvironment,
  preflight,
  SPEND_FLAG,
} from "../.capture/claude-auto-mode-rewrite/preflight.mjs";
import { createLauncher } from "../.capture/claude-hook-outputs/launch.mjs";

const repo = fileURLToPath(new URL("..", import.meta.url));
const probe = fileURLToPath(new URL("../.capture/claude-auto-mode-rewrite/probe.mjs", import.meta.url));

function withScratch(run) {
  const scratch = mkdtempSync(join(tmpdir(), "hkn-auto-mode-probe-"));
  try {
    return run(scratch);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** A file to name as --claude (preflight checks only that it exists). */
function binaryIn(dir) {
  const path = join(dir, "claude-binary");
  writeFileSync(path, "");
  return path;
}

const paidArgs = (claude, ...extra) => [
  "--paid",
  SPEND_FLAG,
  "--claude",
  claude,
  "--claude-version",
  "9.9.9",
  ...extra,
];
const quiet = { PATH: process.env.PATH ?? "", HKN_CLAUDE_OAUTH_TOKEN: "test-token-not-real" };

describe("preflight", () => {
  it("refuses --paid without the flag naming the spend", () => {
    withScratch((scratch) => {
      const claude = binaryIn(scratch);
      expect(() =>
        preflight({ argv: ["--paid", "--claude", claude, "--claude-version", "9.9.9"], env: quiet }),
      ).toThrow(`--paid spends model credits: pass ${SPEND_FLAG} as well`);
    });
  });

  it.each(AUTOMATION_NAMES)("refuses to start under %s, a CI service or test runner", (name) => {
    withScratch((scratch) => {
      expect(() =>
        preflight({ argv: paidArgs(binaryIn(scratch), "--scratch", scratch), env: { ...quiet, [name]: "true" } }),
      ).toThrow(/this is CI or a test runner/);
    });
  });

  it("reads an automation variable in any spelling on Windows", () => {
    withScratch((scratch) => {
      expect(() =>
        preflight({
          argv: paidArgs(binaryIn(scratch), "--scratch", scratch),
          env: { ...quiet, Ci: "1" },
          platform: "win32",
        }),
      ).toThrow(/CI is set/);
    });
  });

  // Review finding: the check once read the environment after cleanEnv() had
  // dropped every CLAUDE_* name, so the two CLAUDE_CODE_* switches were
  // stripped silently and the run went ahead.
  it.each(FLAG_FETCH_OFF)("refuses --flags-on with an inherited %s, before any variable is removed", (name) => {
    withScratch((scratch) => {
      expect(() =>
        preflight({
          argv: paidArgs(binaryIn(scratch), "--flags-on", "--scratch", scratch),
          env: { ...quiet, [name]: "1" },
        }),
      ).toThrow(`--flags-on needs feature-flag fetching, but the environment sets ${name}`);
    });
  });

  it("needs the OAuth token for a paid run", () => {
    withScratch((scratch) => {
      expect(() => preflight({ argv: paidArgs(binaryIn(scratch), "--scratch", scratch), env: { PATH: "x" } })).toThrow(
        /--paid needs HKN_CLAUDE_OAUTH_TOKEN/,
      );
    });
  });

  it("takes --scratch and its operand first, so the operand is never read as an option", () => {
    withScratch((scratch) => {
      const claude = binaryIn(scratch);
      expect(() => preflight({ argv: ["--scratch", SPEND_FLAG, ...paidArgs(claude)], env: quiet })).toThrow(
        "--scratch needs a folder",
      );
      expect(() =>
        preflight({ argv: ["--scratch", scratch, "--scratch", scratch, ...paidArgs(claude)], env: quiet }),
      ).toThrow("--scratch given twice");
      const folder = join(scratch, "runs");
      expect(preflight({ argv: [...paidArgs(claude), `--scratch=${folder}`], env: quiet }).scratch).toBe(folder);
    });
  });

  it("pins the binary by absolute path and version, and refuses anything else on the command line", () => {
    withScratch((scratch) => {
      const claude = binaryIn(scratch);
      const env = quiet;
      expect(() => preflight({ argv: ["--dry-run", "--claude", "claude", "--claude-version", "9.9.9"], env })).toThrow(
        /absolute path/,
      );
      expect(() => preflight({ argv: ["--dry-run", "--claude", claude], env })).toThrow(/--claude-version/);
      expect(() => preflight({ argv: ["--dry-run", "--claude", claude, "--claude-version", "latest"], env })).toThrow(
        /x\.y\.z/,
      );
      expect(() =>
        preflight({
          argv: ["--dry-run", "--claude", join(scratch, "none"), "--claude-version", "9.9.9", "--scratch", scratch],
          env,
        }),
      ).toThrow(/names no file/);
      expect(() => preflight({ argv: [...paidArgs(claude), "--extra"], env })).toThrow(/unknown argument --extra/);
      expect(checkVersion("9.9.9", "9.9.9")).toBe("9.9.9");
      expect(() => checkVersion("9.9.8", "9.9.9")).toThrow("the binary is 9.9.8, not the pinned 9.9.9");
    });
  });

  it("refuses a scratch folder in the checkout, in the real ~/.claude, or holding the real home", () => {
    withScratch((scratch) => {
      const claude = binaryIn(scratch);
      const realHome = join(scratch, "home");
      const check = (folder) => () =>
        preflight({ argv: [...paidArgs(claude), "--scratch", folder], env: quiet, realHome });
      expect(check(join(repo, "scratch-here"))).toThrow(/inside the checkout/);
      expect(check(join(realHome, ".claude", "runs"))).toThrow(/inside the real ~\/.claude/);
      expect(check(scratch)).toThrow(/holds the real home/);
      expect(existsSync(join(repo, "scratch-here"))).toBe(false);
    });
  });

  it("refuses a scratch folder that a link inside an outside folder points into the checkout", (context) => {
    withScratch((scratch) => {
      const link = join(scratch, "to-checkout");
      try {
        symlinkSync(repo, link, process.platform === "win32" ? "junction" : "dir");
      } catch {
        context.skip();
      }
      const claude = binaryIn(scratch);
      expect(() =>
        preflight({
          argv: [...paidArgs(claude), "--scratch", join(link, "runs")],
          env: quiet,
          realHome: join(scratch, "home"),
        }),
      ).toThrow(/inside the checkout/);
      expect(existsSync(join(repo, "runs"))).toBe(false);
    });
  });
});

describe("the paid session's environment", () => {
  const inherited = {
    PATH: process.env.PATH ?? "",
    ANTHROPIC_API_KEY: "sk-not-real",
    HKN_CLAUDE_OAUTH_TOKEN: "test-token-not-real",
    AWS_PROFILE: "someone",
    GIT_DIR: "/elsewhere/.git",
    NODE_OPTIONS: "--require /elsewhere/preload.js",
    XDG_CONFIG_HOME: "/elsewhere/config",
    HTTPS_PROXY: "http://proxy.invalid:8080",
    CLAUDECODE: "1",
  };

  it("keeps the token as the one credential, with a scratch home and config and no auto-update", () => {
    withScratch((scratch) => {
      const launcher = createLauncher(scratch, { base: inherited });
      const configDir = join(scratch, "run", "claude-config");
      const env = paidEnvironment(launcher.env, { token: "test-token-not-real", configDir, flagsOn: true, scratch });
      expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe("test-token-not-real");
      for (const name of Object.keys(inherited).filter((name) => name !== "PATH"))
        expect(env[name], name).toBeUndefined();
      expect(env.DISABLE_AUTOUPDATER).toBe("1");
      expect(env.NODE_V8_COVERAGE).toBe("");
      expect(env.CLAUDE_CONFIG_DIR).toBe(configDir);
      for (const name of ["HOME", "USERPROFILE", "TEMP", "TMP", "TMPDIR"])
        expect(env[name].startsWith(scratch), name).toBe(true);
      expect(flagFetchOffVariables(env)).toEqual([]);
      const off = paidEnvironment(launcher.env, { token: "t", configDir, flagsOn: false, scratch });
      expect(flagFetchOffVariables(off)).toEqual(["CLAUDE_CODE_DISABLE_FEATURE_FLAGS"]);
    });
  });

  it("refuses a second credential, a second token spelling, a Node preload, or auto-update left on", () => {
    withScratch((scratch) => {
      const launcher = createLauncher(scratch, { base: { PATH: "x" } });
      const configDir = join(scratch, "run", "claude-config");
      const good = paidEnvironment(launcher.env, { token: "t", configDir, flagsOn: true, scratch });
      const check =
        (env, platform = process.platform) =>
        () =>
          assertPaidEnvironment(env, { scratch, flagsOn: true, platform });
      expect(check({ ...good, ANTHROPIC_API_KEY: "sk" })).toThrow(/ANTHROPIC_API_KEY may not be set/);
      expect(check({ ...good, Claude_Code_Oauth_Token: "t2" }, "win32")).toThrow(/set once, under that exact name/);
      expect(check({ ...good, NODE_OPTIONS: "--require x" })).toThrow(/NODE_OPTIONS may not be set/);
      expect(check({ ...good, DISABLE_AUTOUPDATER: "0" })).toThrow(/DISABLE_AUTOUPDATER must be set/);
      expect(check({ ...good, DISABLE_TELEMETRY: "1" })).toThrow(/feature-flag setting/);
      // paidEnvironment checks what it builds: a credential in the env it is given stops it.
      expect(() =>
        paidEnvironment(
          { ...launcher.env, ANTHROPIC_API_KEY: "sk" },
          { token: "t", configDir, flagsOn: true, scratch },
        ),
      ).toThrow(/ANTHROPIC_API_KEY may not be set/);
    });
  });
});

/** A stand-in claude that records its environment and working folder, and reports `version`. */
function standInClaude(dir, record, version) {
  const script = join(dir, "stand-in-claude.mjs");
  writeFileSync(
    script,
    `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(record)}, JSON.stringify({ env: process.env, cwd: process.cwd() })); console.log(${JSON.stringify(`${version} (Claude Code)`)});\n`,
  );
  if (process.platform === "win32") {
    const launcher = join(dir, "claude.cmd");
    writeFileSync(launcher, '@node "%~dp0stand-in-claude.mjs" %*\r\n');
    return launcher;
  }
  const launcher = join(dir, "claude");
  writeFileSync(launcher, '#!/bin/sh\nexec node "$(dirname "$0")/stand-in-claude.mjs" "$@"\n', { mode: 0o755 });
  return launcher;
}

/** Spawn the probe. `automation: false` takes this test runner's own variables out, for the cases that must get past them. */
function spawnProbe(args, env, { automation = true } = {}) {
  const inheritedEnv = Object.fromEntries(
    Object.entries(process.env).filter(
      ([name]) =>
        !/^(HKN_|HOOKNOSTIC_)/i.test(name) &&
        !FLAG_FETCH_OFF.includes(name.toUpperCase()) &&
        (automation || !AUTOMATION_NAMES.includes(name.toUpperCase())),
    ),
  );
  return spawnSync(process.execPath, ["--experimental-strip-types", probe, ...args], {
    encoding: "utf8",
    timeout: 60_000,
    env: { ...inheritedEnv, ...env },
  });
}

describe("probe.mjs, spawned with a stand-in claude", () => {
  it("starts nothing under the test runner, and creates no folder", () => {
    withScratch((dir) => {
      const record = join(dir, "started.json");
      const claude = standInClaude(dir, record, "9.9.9");
      const scratch = join(dir, "scratch");
      const result = spawnProbe(paidArgs(claude, "--scratch", scratch), {
        HKN_CLAUDE_OAUTH_TOKEN: "t",
        VITEST: "true",
      });
      expect(result.stderr).toMatch(/this is CI or a test runner/);
      expect(result.status).not.toBe(0);
      expect(existsSync(record)).toBe(false);
      expect(existsSync(scratch)).toBe(false);
    });
  }, 90_000);

  it("runs --version scrubbed, in a scratch folder, with auto-update off, and stops on an unpinned version", () => {
    withScratch((dir) => {
      const record = join(dir, "started.json");
      const claude = standInClaude(dir, record, "9.9.8");
      const scratch = join(dir, "scratch");
      const result = spawnProbe(
        paidArgs(claude, "--scratch", scratch),
        {
          HKN_CLAUDE_OAUTH_TOKEN: "test-token-not-real",
          ANTHROPIC_API_KEY: "sk-not-real",
          AWS_PROFILE: "someone",
          GIT_DIR: join(dir, "elsewhere.git"),
          XDG_CONFIG_HOME: join(dir, "elsewhere-config"),
          HTTPS_PROXY: "http://127.0.0.1:9",
          NODE_OPTIONS: "--no-deprecation",
        },
        { automation: false },
      );
      expect(result.stderr).toContain("the binary is 9.9.8, not the pinned 9.9.9");
      expect(result.status).not.toBe(0);
      const started = JSON.parse(readFileSync(record, "utf8"));
      const names = Object.keys(started.env).map((name) => name.toUpperCase());
      for (const name of [
        "HKN_CLAUDE_OAUTH_TOKEN",
        "CLAUDE_CODE_OAUTH_TOKEN",
        "ANTHROPIC_API_KEY",
        "AWS_PROFILE",
        "GIT_DIR",
        "XDG_CONFIG_HOME",
        "HTTPS_PROXY",
        "NODE_OPTIONS",
      ]) {
        expect(names, name).not.toContain(name);
      }
      expect(started.env.DISABLE_AUTOUPDATER).toBe("1");
      expect(started.env.NODE_V8_COVERAGE).toBe("");
      const inside = (path) => path.toLowerCase().startsWith(scratch.toLowerCase());
      expect(inside(started.cwd), started.cwd).toBe(true);
      expect(inside(started.env.HOME ?? started.env.USERPROFILE), "home").toBe(true);
      expect(readdirSync(scratch).filter((name) => name.startsWith("auto-mode-rewrite-"))).toEqual([]);
    });
  }, 90_000);
});

describe("flag-fetch.mjs", () => {
  it("names every set fetch-off variable, in any case, and ignores empty ones", () => {
    expect(
      flagFetchOffVariables({ PATH: "x", Do_Not_Track: "0", DISABLE_TELEMETRY: "", DISABLE_GROWTHBOOK: "1" }),
    ).toEqual(["DISABLE_GROWTHBOOK", "Do_Not_Track"]);
  });

  it("records a flag-cache write only as indirect evidence, never as a confirmed fetch", () => {
    const record = featureFlagRecord({
      env: { PATH: "x" },
      before: { hasCompletedOnboarding: true },
      after: { cachedFeatureFlagsAt: 150 },
      startedAt: 120,
      endedAt: 200,
    });
    expect(record.fetching).toBe("enabled");
    expect(record.indirectFetchEvidence.sessionConfigFlagCacheWrittenInWindow).toBe(true);
    expect(JSON.stringify(record)).not.toMatch(/confirm/i);
  });
});
