// The environment the reply-surrogate capture driver gives Copilot
// (.capture/README.md, "Removing variables from a harness's environment"),
// the base its Copilot builder (copilot-env.mjs) starts from. On Windows a
// child reads a name in any case, so an inherited `Gh_Token` reaches Copilot as
// GH_TOKEN: a driver must remove every spelling of what it filters, and of
// every name it sets, or the child reads the inherited value or an arbitrary
// one of two spellings. The reply-acceptance driver starts Codex in a launch
// now (scripts/codex-runner-launches.test.mjs), and the onFailure driver and
// the surrogate driver's Claude cases start in launches too
// (scripts/claude-runner-launches.test.mjs).
import { describe, expect, it } from "vitest";

import { surrogateEnvironment } from "../.capture/reply-surrogates/environment.mjs";

const where = { root: "/scratch", home: "/scratch/home", log: "/scratch/probe.jsonl", spec: "/scratch/spec.json" };
const baseUrl = "http://127.0.0.1:9";

const drivers = [
  {
    name: "reply-surrogates (copilot)",
    build: (base, platform) => surrogateEnvironment(base, { ...where, harness: "copilot", baseUrl }, { platform }),
    removed: [
      "Claude_Code_Entrypoint",
      "ClaudeCode",
      "Ai_Agent",
      "Codex_Thread_Id",
      "Copilot_Agent",
      "Gh_Token",
      "Github_Token",
      "Hkn_Capture_Dir",
      "Traceparent",
    ],
    set: ["COPILOT_HOME", "COPILOT_PROVIDER_BASE_URL", "HKN_SURROGATE_LOG"],
    locator: true,
  },
];

/** Each name as every child on Windows reads it, with the spellings `env` holds for it. */
const spellings = (env) => {
  const byName = new Map();
  for (const name of Object.keys(env))
    byName.set(name.toUpperCase(), [...(byName.get(name.toUpperCase()) ?? []), name]);
  return byName;
};

describe.each(drivers)("the $name driver's environment", ({ build, removed, set, locator }) => {
  // Inherited values the driver sets itself, in another spelling.
  const shadowed = Object.fromEntries(set.map((name) => [name[0] + name.slice(1).toLowerCase(), "inherited"]));
  const base = {
    Path: "C:\\Windows",
    HKN_SYNTHETIC: "kept",
    Claude_Code_Git_Bash_Path: "C:\\Git\\bin\\bash.exe",
    ...Object.fromEntries(removed.map((name) => [name, "inherited"])),
    ...shadowed,
  };

  it("removes every spelling of what it filters on Windows", () => {
    const env = build(base, "win32");
    for (const name of removed) expect(spellings(env).has(name.toUpperCase()), name).toBe(false);
    expect(env).toMatchObject({ Path: "C:\\Windows", HKN_SYNTHETIC: "kept" });
    expect(spellings(env).has("CLAUDE_CODE_GIT_BASH_PATH"), "the Git Bash locator").toBe(locator);
  });

  it("sets each of its own names once on Windows, never beside an inherited spelling", () => {
    const env = build(base, "win32");
    for (const name of set) {
      expect(spellings(env).get(name), name).toEqual([name]);
      expect(env[name], name).not.toBe("inherited");
    }
  });

  it("keeps names exact elsewhere", () => {
    const env = build(base, "linux");
    // Another spelling is another variable there, and stays.
    for (const name of removed) expect(env[name], name).toBe("inherited");
    const exact = build(Object.fromEntries(removed.map((name) => [name.toUpperCase(), "inherited"])), "linux");
    for (const name of removed) expect(exact[name.toUpperCase()], name.toUpperCase()).toBeUndefined();
  });

  it("removes an enclosing session's TRACEPARENT and keeps the Git Bash locator elsewhere", () => {
    const env = build(
      { PATH: "/bin", TRACEPARENT: "00-placeholder-01", CLAUDE_CODE_GIT_BASH_PATH: "/git/bash" },
      "linux",
    );
    expect(env.TRACEPARENT).toBeUndefined();
    expect(env.CLAUDE_CODE_GIT_BASH_PATH, "the Git Bash locator").toBe(locator ? "/git/bash" : undefined);
  });
});
