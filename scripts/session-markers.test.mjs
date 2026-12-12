// An enclosing agent session's markers, AI_AGENT and TRACEPARENT, reach no
// harness: every shared builder of a harness's environment removes both
// (every spelling on Windows), keeps Claude Code's Git Bash locator, and
// changes nothing else. scripts/isolated-launch.test.mjs pins the launches';
// these are the others. Every value here is a placeholder.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, describe, expect, it } from "vitest";

import { isolatedPiEnvironment, teeEnvironment } from "../.capture/pi/isolated-pi.mjs";
import { copilotAccountEnv, helperProcessEnv, withoutCredentials } from "../packages/cli/test/harness-playback.ts";
import { deleteClaudeNames, withoutClaudeSession } from "./environment-names.mjs";

const LOCATOR = "CLAUDE_CODE_GIT_BASH_PATH";
/** Every spelling a test plants of each marker. */
const SPELLINGS = ["AI_AGENT", "Ai_Agent", "ai_agent", "TRACEPARENT", "Traceparent", "traceparent"];
/** What no builder here removes. */
const UNRELATED = { PATH: "/bin", HKN_SYNTHETIC: "kept", AI_AGENTS: "kept", TRACESTATE: "kept" };

/** The two markers, written out: not SESSION_MARKERS, which this file pins. */
const MARKERS = ["AI_AGENT", "TRACEPARENT"];

/** One spelling a platform's child reads as a marker. */
const isMarker = (name, platform) =>
  platform === "win32" ? MARKERS.includes(name.toUpperCase()) : MARKERS.includes(name);

/** A base with every spelling of both markers, the locator in two spellings (Windows takes either), and unrelated names. */
function planted(platform) {
  return {
    ...UNRELATED,
    ...Object.fromEntries(SPELLINGS.map((name) => [name, "placeholder"])),
    ...(platform === "win32"
      ? { Claude_Code_Git_Bash_Path: "C:/placeholder/bash.exe" }
      : { [LOCATOR]: "/placeholder/bash" }),
  };
}

/** `env` without the spellings a child on `platform` reads as a marker: exact names on POSIX unless `folded`. */
function withoutMarkers(env, platform, folded = false) {
  return Object.fromEntries(
    Object.entries(env).filter(([name]) => !isMarker(folded ? name.toUpperCase() : name, folded ? "linux" : platform)),
  );
}

const root = mkdtempSync(join(tmpdir(), "hkn-session-markers-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe.each(["win32", "linux"])("on %s", (platform) => {
  describe("deleteClaudeNames", () => {
    // Every caller's `others` (.capture/): none of them names TRACEPARENT.
    it.each([
      [[]],
      [["AI_AGENT"]],
      [[/^AI_AGENT/, "ANTHROPIC_BASE_URL"]],
      [[/^ANTHROPIC/]],
      [[/^CODEX_/, "AI_AGENT"]],
      [[/^CODEX_/, /^COPILOT_/, /^GH_/, /^GITHUB_/, "AI_AGENT"]],
    ])("with others %o removes both markers and keeps the locator", (others) => {
      const base = planted(platform);
      const env = deleteClaudeNames({ ...base }, others, { platform });
      // AI_AGENTS is kept unless a caller's own /^AI_AGENT/ takes it.
      const expected = withoutMarkers(base, platform);
      if (others.some((name) => name instanceof RegExp && name.source === "^AI_AGENT")) delete expected.AI_AGENTS;
      expect(env).toEqual(expected);
    });

    it("removes every spelling on POSIX too with caseInsensitive, as the Copilot surface probe asks", () => {
      const base = planted(platform);
      expect(deleteClaudeNames({ ...base }, ["AI_AGENT"], { platform, caseInsensitive: true })).toEqual(
        withoutMarkers(base, platform, true),
      );
    });
  });

  it("withoutClaudeSession removes both markers and keeps the locator", () => {
    const base = planted(platform);
    expect(withoutClaudeSession(base, { platform })).toEqual(withoutMarkers(base, platform));
  });

  it("the playback builders' withoutCredentials removes every spelling of both, on every platform", () => {
    const base = planted(platform);
    expect(withoutCredentials(base, { platform })).toEqual(withoutMarkers(base, platform, true));
  });

  it("copilotAccountEnv removes both from a caller's base, every spelling, and nothing else differs", () => {
    const scratch = mkdtempSync(join(root, "copilot-"));
    const build = (base) =>
      copilotAccountEnv({
        scratch,
        home: join(scratch, "copilot-home"),
        accountHome: join(scratch, "account-home"),
        base,
        platform,
      });
    const base = planted(platform);
    expect(build(base)).toEqual(build(withoutMarkers(base, platform, true)));
    expect(Object.keys(build(base)).filter((name) => isMarker(name.toUpperCase(), "linux"))).toEqual([]);
  });

  it("isolatedPiEnvironment and teeEnvironment remove both markers and keep the locator", () => {
    const base = planted(platform);
    const isolated = isolatedPiEnvironment(base, "/scratch", { platform });
    expect(isolated).toEqual(isolatedPiEnvironment(withoutMarkers(base, platform), "/scratch", { platform }));
    expect(Object.keys(isolated).filter((name) => isMarker(name, platform))).toEqual([]);
    const tee = teeEnvironment(base, "/scratch", "/scratch/captured", "tee", { platform });
    expect(tee).toEqual(
      teeEnvironment(withoutMarkers(base, platform), "/scratch", "/scratch/captured", "tee", { platform }),
    );
    expect(Object.keys(tee).filter((name) => isMarker(name, platform))).toEqual([]);
    expect(isolated[platform === "win32" ? "Claude_Code_Git_Bash_Path" : LOCATOR]).toBeDefined();
  });
});

describe("helperProcessEnv", () => {
  // No platform option: it removes every spelling on every platform.
  it("removes both markers from a caller's base, every spelling, and nothing else differs", () => {
    const scratch = mkdtempSync(join(root, "helper-"));
    const base = planted("linux");
    const env = helperProcessEnv({ scratch, base });
    expect(env).toEqual(helperProcessEnv({ scratch, base: withoutMarkers(base, "linux", true) }));
    expect(Object.keys(env).filter((name) => isMarker(name.toUpperCase(), "linux"))).toEqual([]);
    expect(env[LOCATOR]).toBe("/placeholder/bash");
  });
});

// Each runner's --version (and --help) reads, which once had this process's
// whole environment: each now gets the environment its session is built from,
// through deleteClaudeNames or withoutClaudeSession (pinned above).
const VERSION_READS = [
  {
    file: ".capture/codex-session-start/drive.mjs",
    start: /^const (?:VERSION|HELP) = execFileSync\(BIN, /,
    env: /env: withoutSession\(\)/,
    count: 2,
    builds: 'return deleteClaudeNames(withoutCredentials(), [/^CODEX_/, "AI_AGENT"]);',
  },
  {
    file: ".capture/interrupt/codex-pty.mjs",
    start: /^const (?:VERSION|HELP) = execFileSync\(BIN, /,
    env: /env: withoutSession\(\)/,
    count: 2,
    builds: 'return deleteClaudeNames(withoutCredentials(), [/^CODEX_/, "AI_AGENT"]);',
  },
  {
    file: ".capture/interrupt/claude-pty.mjs",
    start: /^const version = execFileSync\(binary, /,
    env: /env: withoutClaudeSession\(withoutCredentials\(\)\)/,
    count: 1,
    builds: "return withOverrides(withoutClaudeSession(withoutCredentials()), {",
  },
  {
    file: ".capture/copilot/claude-mcp-fence-probe.mjs",
    start: /^const version = spawnSync\(CLAUDE, /,
    env: /\{ encoding: "utf8", env \}/,
    count: 1,
    builds: "const env = deleteClaudeNames({ ...process.env }, [/^ANTHROPIC/]);",
  },
  {
    file: ".capture/copilot/claude-tolerance-probe.mjs",
    start: /^const version = spawnSync\(CLAUDE, /,
    env: /\{ encoding: "utf8", env \}/,
    count: 1,
    builds: "const env = deleteClaudeNames({ ...process.env }, [/^ANTHROPIC/]);",
  },
];

describe.each(VERSION_READS)("$file's version reads", ({ file, start, env, count, builds }) => {
  it("carry the runner's session-free environment", () => {
    const source = readFileSync(fileURLToPath(new URL(`../${file}`, import.meta.url)), "utf8");
    // Each top-level statement that starts a read, with its options.
    const reads = source
      .split(/\n(?=\S)/)
      .filter((statement) => start.test(statement))
      .map((statement) => statement.replace(/\s+/g, " "));
    expect(reads).toHaveLength(count);
    for (const read of reads) expect(read).toMatch(env);
    expect(source).toContain(builds);
  });
});

describe("pi's probe-features session", () => {
  // Its session environment is built inline, from withoutPiVariables.
  it("removes both markers before withoutPiVariables", () => {
    const source = readFileSync(fileURLToPath(new URL("../.capture/pi/probe-features.mjs", import.meta.url)), "utf8");
    expect(source).toContain("...withoutPiVariables(withoutNames(withoutCredentials(), SESSION_MARKERS)),");
  });
});
