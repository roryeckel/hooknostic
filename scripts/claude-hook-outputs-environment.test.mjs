// The environment the .capture/claude-hook-outputs probes hand Claude Code
// (.capture/README.md, "Removing variables from a harness's environment"): on
// Windows a child reads a name in any case, so every spelling has to go.
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { describe, expect, it } from "vitest";

import {
  assertInsideScratch,
  cleanEnv,
  HOME_NAMES,
  isolatedHome,
  runnerArgs,
  withValues,
} from "../.capture/claude-hook-outputs/environment.mjs";

const inherited = {
  Path: "C:\\bin",
  Anthropic_Api_Key: "sk-mixed",
  openai_api_key: "sk-lower",
  Aws_Secret_Access_Key: "aws-mixed",
  ClaudeCode: "1",
  Claude_Code_Entrypoint: "cli",
  Ai_Agent: "claude",
  TraceParent: "00-trace",
  Claude_Code_Git_Bash_Path: "C:\\Git\\bin\\bash.exe",
};

describe("claude-hook-outputs cleanEnv", () => {
  it("removes credentials and an enclosing session's variables in any spelling on Windows", () => {
    expect(cleanEnv(inherited, { platform: "win32" })).toEqual({
      Path: "C:\\bin",
      // The Git Bash locator is the host's shell configuration, kept in any spelling.
      Claude_Code_Git_Bash_Path: "C:\\Git\\bin\\bash.exe",
    });
  });

  it("removes the exact names elsewhere, where another spelling is another variable", () => {
    const env = {
      PATH: "/bin",
      ANTHROPIC_API_KEY: "sk",
      OPENAI_API_KEY: "sk",
      CLAUDECODE: "1",
      CLAUDE_CODE_ENTRYPOINT: "cli",
      AI_AGENT: "claude",
      TRACEPARENT: "00-trace",
      CLAUDE_CODE_GIT_BASH_PATH: "/usr/bin/bash",
      Anthropic_Api_Key: "another variable",
    };
    expect(cleanEnv(env, { platform: "linux" })).toEqual({
      PATH: "/bin",
      CLAUDE_CODE_GIT_BASH_PATH: "/usr/bin/bash",
      Anthropic_Api_Key: "another variable",
    });
  });

  it("clears an inherited HKN_CAPTURE_DIR, which the probes own (any spelling on Windows)", () => {
    expect(cleanEnv({ HKN_CAPTURE_DIR: "x", Hkn_Capture_Dir: "y", KEEP: "1" }, { platform: "win32" })).toEqual({
      KEEP: "1",
    });
  });

  it("leaves the environment it was given unchanged", () => {
    const env = { ...inherited };
    cleanEnv(env, { platform: "win32" });
    expect(env).toEqual(inherited);
  });
});

describe("claude-hook-outputs withValues", () => {
  it("sets each name once, whatever spelling was inherited, on Windows", () => {
    const base = { Disable_Telemetry: "0", hkn_sessionend_marker: "elsewhere", KEEP: "1" };
    expect(withValues(base, { DISABLE_TELEMETRY: "1", HKN_SESSIONEND_MARKER: "here" }, { platform: "win32" })).toEqual({
      KEEP: "1",
      DISABLE_TELEMETRY: "1",
      HKN_SESSIONEND_MARKER: "here",
    });
  });

  it("leaves another spelling alone elsewhere", () => {
    expect(withValues({ Disable_Telemetry: "0" }, { DISABLE_TELEMETRY: "1" }, { platform: "linux" })).toEqual({
      Disable_Telemetry: "0",
      DISABLE_TELEMETRY: "1",
    });
  });
});

describe("claude-hook-outputs home isolation", () => {
  const scratch = resolve(tmpdir(), "hkn-scratch");

  it("puts every home, application-data and temp variable inside the folder it is given", () => {
    const home = isolatedHome(join(scratch, "home-1"));
    expect(Object.keys(home).sort()).toEqual([...HOME_NAMES].sort());
    expect(() => assertInsideScratch(home, scratch, HOME_NAMES)).not.toThrow();
  });

  it("refuses a variable outside the scratch folder, missing, set twice, or the folder itself", () => {
    const home = isolatedHome(join(scratch, "home-1"));
    expect(() =>
      assertInsideScratch({ ...home, APPDATA: resolve(tmpdir(), "elsewhere") }, scratch, HOME_NAMES),
    ).toThrow("APPDATA points outside the scratch folder");
    expect(() => assertInsideScratch({ ...home, TEMP: join(scratch, "..", "hkn-other") }, scratch, HOME_NAMES)).toThrow(
      "TEMP points outside",
    );
    const { HOME: _, ...noHome } = home;
    expect(() => assertInsideScratch(noHome, scratch, HOME_NAMES)).toThrow("HOME must be set once, found 0");
    expect(() => assertInsideScratch({ ...home, Home: home.HOME }, scratch, HOME_NAMES, { platform: "win32" })).toThrow(
      "HOME must be set once, found 2",
    );
    expect(() => assertInsideScratch({ ...home, HOME: scratch }, scratch, HOME_NAMES)).toThrow("HOME points outside");
  });
});

describe("claude-hook-outputs runnerArgs", () => {
  // The case names of precompact.mjs, the runner the review reproduced with.
  const names = ["stdout-text", "json-context", "stdout-long"];

  it("does not read the --scratch folder as a case name", () => {
    // Review finding: `precompact.mjs --scratch stdout-text` ran only
    // stdout-text, its scratch folder's name, instead of the whole matrix.
    expect(runnerArgs(names, ["--scratch", "stdout-text"], {})).toEqual({
      cases: names,
      scratch: resolve("stdout-text"),
    });
    expect(runnerArgs(names, ["--scratch", "stdout-text", "json-context"], {})).toEqual({
      cases: ["json-context"],
      scratch: resolve("stdout-text"),
    });
    expect(runnerArgs(names, ["--scratch=stdout-text"], {}).cases).toEqual(names);
  });

  it("takes --scratch first, as an absolute path, then HKN_PROBE_SCRATCH, then the temp folder", () => {
    const env = { HKN_PROBE_SCRATCH: "from-env" };
    expect(runnerArgs(names, ["json-context", "--scratch", "runs"], env)).toEqual({
      cases: ["json-context"],
      scratch: resolve("runs"),
    });
    expect(runnerArgs(names, ["json-context"], env).scratch).toBe(resolve("from-env"));
    expect(runnerArgs(names, [], {})).toEqual({ cases: names, scratch: resolve(tmpdir()) });
  });

  it("refuses --scratch without one folder, an unknown option, and an unknown case", () => {
    expect(() => runnerArgs(names, ["--scratch"], {})).toThrow("--scratch needs a folder");
    expect(() => runnerArgs(names, ["--scratch", "--other"], {})).toThrow("--scratch needs a folder");
    expect(() => runnerArgs(names, ["--scratch="], {})).toThrow("--scratch needs a folder");
    expect(() => runnerArgs(names, ["--scratch", "a", "--scratch", "b"], {})).toThrow("--scratch given twice");
    expect(() => runnerArgs(names, ["--fast"], {})).toThrow("unknown option --fast");
    // A misspelt case used to be dropped in silence, so the run did something else.
    expect(() => runnerArgs(names, ["stdout-txt"], {})).toThrow("unknown case stdout-txt");
  });
});
