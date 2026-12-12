// The environments two Claude capture runners hand Claude Code, through the
// shared filters (.capture/README.md, "Removing variables from a harness's
// environment"): an enclosing session's variables go in every spelling a child
// reads, and Claude Code's Git Bash locator stays. Both once filtered with a
// hand-written, case-sensitive loop. Every value here is a placeholder.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { execFormEnvironment, queryEnvironment } from "../.capture/claude-exec-form/environment.mjs";
import { cleanEnv } from "../.capture/claude-hook-surface/environment.mjs";

/** An enclosing Claude session's markers, a mixed-case spelling among them. */
const SESSION = {
  CLAUDECODE: "1",
  AI_AGENT: "placeholder",
  TRACEPARENT: "00-placeholder-01",
  Claude_Code_Entrypoint: "cli",
  CLAUDE_CODE_SESSION_ID: "placeholder",
};
const LOCATOR = { CLAUDE_CODE_GIT_BASH_PATH: "C:/placeholder/bash.exe" };
const run = { configDir: "C:/placeholder/config", baseUrl: "http://127.0.0.1:1" };
const SETTINGS = {
  CLAUDE_CONFIG_DIR: run.configDir,
  ANTHROPIC_API_KEY: "hkn-exec-form",
  ANTHROPIC_BASE_URL: run.baseUrl,
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  CLAUDE_CODE_DISABLE_UNKNOWN_MODEL_WINDOW_ENFORCEMENT: "1",
  DISABLE_AUTOUPDATER: "1",
  DISABLE_TELEMETRY: "1",
};

describe("the exec-form drive's environment", () => {
  it("removes the session's variables in every spelling on Windows, and keeps the Git Bash locator", () => {
    const base = { PATH: "/bin", ...SESSION, ...LOCATOR, claude_config_dir: "stale", Anthropic_Base_Url: "stale" };
    expect(execFormEnvironment(base, run, { platform: "win32" })).toEqual({ PATH: "/bin", ...LOCATOR, ...SETTINGS });
  });

  it("removes TRACEPARENT on POSIX too, where names are exact", () => {
    const env = execFormEnvironment({ PATH: "/bin", TRACEPARENT: "00-placeholder-01", ...LOCATOR }, run, {
      platform: "linux",
    });
    expect(env).toEqual({ PATH: "/bin", ...LOCATOR, ...SETTINGS });
  });
});

describe("the exec-form drive's version and help reads", () => {
  it("start Claude without the session's variables or the host's credentials, in every spelling", () => {
    const base = { PATH: "/bin", ...SESSION, ...LOCATOR };
    expect(queryEnvironment(base, { platform: "win32" })).toEqual({ PATH: "/bin", ...LOCATOR });
  });
});

/** Every raw process start in `source`, comments aside, with its whole argument list. */
function rawStarts(source) {
  const code = source
    .split("\n")
    .filter((line) => !/^\s*(?:\/\/|\*|\/\*)/.test(line))
    .join("\n");
  const RAW = /(?<![\w.$])(?:spawn|spawnSync|exec|execSync|execFile|execFileSync|fork|runProcess)\s*\(/g;
  return [...code.matchAll(RAW)].map((match) => {
    let depth = 0;
    let end = match.index + match[0].length - 1;
    for (; end < code.length; end += 1) {
      if (code[end] === "(") depth += 1;
      else if (code[end] === ")" && --depth === 0) break;
    }
    return code.slice(match.index, end + 1).replace(/\s+/g, " ");
  });
}

describe("the exec-form drive's starts", () => {
  // Reads the drive's source; starts nothing. Each start of Claude goes through
  // invoke() and must carry an environment from environment.mjs, never this
  // process's. The only other start is the CLI build, which starts no harness.
  const source = readFileSync(
    fileURLToPath(new URL("../.capture/claude-exec-form/drive.mjs", import.meta.url)),
    "utf8",
  );
  const starts = rawStarts(source);
  const claude = starts.filter((call) => call.includes("invoke("));

  it("starts nothing but Claude and the CLI build", () => {
    expect(starts.filter((call) => !call.includes("invoke(") && !call.includes("hooknostic.mjs"))).toEqual([]);
    // The version and help reads, and the session.
    expect(claude.length).toBe(2);
  });

  it("gives every start of Claude a filtered environment", () => {
    for (const call of claude)
      expect(call).toMatch(/env: (?:queryEnvironment\(withoutCredentials\(\)\)|environment\()/);
    expect(source).toContain("return execFormEnvironment(withoutCredentials(), { configDir, baseUrl });");
  });
});

describe("claude-hook-surface cleanEnv", () => {
  it("removes the session's variables and credentials in every spelling on Windows, and keeps the locator", () => {
    const env = { PATH: "/bin", ...SESSION, ...LOCATOR, Anthropic_Base_Url: "stale", OPENAI_API_KEY: "placeholder" };
    expect(cleanEnv(env, { platform: "win32" })).toEqual({ PATH: "/bin", ...LOCATOR });
  });

  it("keeps exact-name behaviour on POSIX", () => {
    const env = { PATH: "/bin", TRACEPARENT: "x", CLAUDE_PID: "1", ...LOCATOR, claude_lower: "kept" };
    expect(cleanEnv(env, { platform: "linux" })).toEqual({ PATH: "/bin", ...LOCATOR, claude_lower: "kept" });
  });
});
