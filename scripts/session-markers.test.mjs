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

import { clientProbeEnvironment } from "../.capture/codex-client-extension/probe/environment.mjs";
import {
  approvalCaseEnvironment,
  approvalVersionEnvironment,
} from "../.capture/codex-hook-ask/approval-environment.mjs";
import { pluginProbeEnvironment } from "../.capture/codex-plugin-mcp-environment/environment.mjs";
import { projectProbeEnvironment } from "../.capture/codex-project-mcp/environment.mjs";
import { isolatedPiEnvironment, teeEnvironment } from "../.capture/pi/isolated-pi.mjs";
import {
  accountEnvironment,
  compareBaseEnvironment,
  controlBaseEnvironment,
} from "../.capture/skill-directory/environment.mjs";
import { copilotAccountEnv, helperProcessEnv, withoutCredentials } from "../packages/cli/test/harness-playback.ts";
import { deleteClaudeNames, withoutClaudeSession, withoutSessionMarkers } from "./environment-names.mjs";
import { claudeProbeEnvironment, claudeStdioEnvironment, codexProbeEnvironment } from "./probe-environments.mjs";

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

// The runners that build a harness's environment inline. Their builders live
// in side-effect-free modules (each runner starts a harness as soon as it is
// imported), so each is called here on a planted environment: both markers,
// every spelling on Windows, removed; the locator kept; nothing else changed.
const BUILDERS = [
  ["withoutSessionMarkers", (base, platform) => withoutSessionMarkers(base, { platform })],
  ["exec-approval's version read", (base, platform) => approvalVersionEnvironment(base, { platform })],
  ["exec-approval's case", (base, platform) => approvalCaseEnvironment(base, "/scratch/home", { platform })],
  ["codex-plugin-mcp-environment", (base, platform) => pluginProbeEnvironment(base, "/scratch/home", { platform })],
  ["codex-project-mcp", (base, platform) => projectProbeEnvironment(base, { platform })],
  ["skill-directory compare", (base, platform) => compareBaseEnvironment(base, { platform })],
  ["skill-directory control", (base, platform) => controlBaseEnvironment(base, { platform })],
  ["skill-directory claude mode", (base, platform) => accountEnvironment(base, { platform })],
  ["codex-client-extension", (base, platform) => clientProbeEnvironment(base, { platform })],
  ["the Codex Vitest probes", (base, platform) => codexProbeEnvironment(base, { platform })],
  ["the remote Claude Vitest probes", (base, platform) => claudeProbeEnvironment(base, { platform })],
  [
    "the Claude stdio Vitest probe",
    (base, platform) => claudeStdioEnvironment(base, { CLAUDE_CONFIG_DIR: "/scratch/config" }, { platform }),
  ],
];

describe.each(["win32", "linux"])("on %s", (platform) => {
  it.each(BUILDERS)("%s removes both markers, keeps the locator, and changes nothing else", (_, build) => {
    const base = planted(platform);
    const env = build(base, platform);
    expect(Object.keys(env).filter((name) => isMarker(name, platform))).toEqual([]);
    expect(env).toEqual(build(withoutMarkers(base, platform), platform));
    expect(env[platform === "win32" ? "Claude_Code_Git_Bash_Path" : LOCATOR]).toBeDefined();
  });
});

/** The text from `open` (an opening bracket's index in `code`) to its matching close. */
function balanced(code, open) {
  const [opener, closer] = code[open] === "{" ? ["{", "}"] : ["(", ")"];
  let depth = 0;
  let end = open;
  for (; end < code.length; end += 1) {
    if (code[end] === opener) depth += 1;
    else if (code[end] === closer && --depth === 0) break;
  }
  return code.slice(open, end + 1);
}

/**
 * Every raw process start in `source`, comment lines aside, with its whole
 * argument list on one line. `helpers` names the runner's own start helpers.
 * A start whose options are a name, such as `pty.spawn(binary, args,
 * options)`, carries that name's nearest earlier `const` definition too, so
 * the options it actually passes are what is checked.
 */
function rawStarts(source, helpers = []) {
  const code = source
    .split("\n")
    .filter((line) => !/^\s*(?:\/\/|\*|\/\*)/.test(line))
    .join("\n");
  const names = ["spawn", "spawnIntact", "spawnSync", "execFileSync", "execFile", "execSync", "runProcess", ...helpers];
  const RAW = new RegExp(`(?:(?<![\\w.$])(?:${names.join("|")})|\\bpty\\.spawn)\\s*\\(`, "g");
  return [...code.matchAll(RAW)].map((match) => {
    const call = balanced(code, match.index + match[0].length - 1);
    const text = code.slice(match.index, match.index + match[0].length - 1) + call;
    const named = /,\s*(\w+)\s*\)$/.exec(call)?.[1];
    const definedAt = named === undefined ? -1 : code.lastIndexOf(`const ${named} = {`, match.index);
    const definition = definedAt === -1 ? "" : ` [${named}: ${balanced(code, code.indexOf("{", definedAt))}]`;
    return (text + definition).replace(/\s+/g, " ");
  });
}

/** The builders a runner may hand this process's environment to. */
const BUILDER_CALL =
  /\b(?:approvalVersionEnvironment|pluginProbeEnvironment|projectProbeEnvironment|compareBaseEnvironment|controlBaseEnvironment|withoutSession|clientProbeEnvironment|claudeProbeEnvironment|claudeStdioEnvironment|codexProbeEnvironment|withoutSessionMarkers|withoutClaudeSession)\(process\.env\b/;
/** `process.env` itself, not one of its variables. */
const BARE = /process\.env(?![\w$.[])/;

/**
 * Each inline runner's harness starts, in source. `harness` picks them out
 * from the rest; each must match `env` and none may hand on `process.env`
 * itself. `builds` are the lines that build what they get, from the builders
 * above. Every other line that hands on `process.env` itself must be in
 * `exempt`: a start of git, the repository's own CLI, or a server script's
 * own text, none a harness. A start switched to `process.env`, or to an
 * environment not built from a builder, fails here.
 */
const INLINE = [
  {
    file: ".capture/codex-hook-ask/exec-approval.mjs",
    harness: /^\w+\( ?bin\b/,
    count: 2,
    env: /env: approval(?:Version|Case)Environment\((?:process\.env|withoutCredentials\(\), home)\)/,
    builds: [],
    exempt: [],
  },
  {
    file: ".capture/codex-plugin-mcp-environment/probe.mjs",
    harness: /^\w+\("codex"/,
    count: 5,
    env: /[{,] env ?[,}]/,
    builds: ["const env = pluginProbeEnvironment(process.env, home);"],
    // The MCP server's own script, which records the names it was given.
    exempt: ["names: Object.keys(process.env).sort(),"],
  },
  {
    // run(command, ...) starts codex and git alike, always with env.
    file: ".capture/codex-project-mcp/probe.mjs",
    harness: /^spawnSync\(command\b/,
    count: 1,
    env: /[{,] env ?[,}]/,
    builds: ["const env = projectProbeEnvironment(process.env);"],
    exempt: [],
    helpers: ["run"],
    helper: /^run\(/,
  },
  {
    file: ".capture/codex-project-mcp/startup.mjs",
    harness: /^spawn\("codex"/,
    count: 1,
    env: /[{,] env ?[,}]/,
    builds: ["const env = projectProbeEnvironment(process.env);"],
    exempt: [],
  },
  {
    // run(command, args, cwd, env) starts codex, git and bash alike; each call
    // must pass baseEnv or a case's env built from it.
    file: ".capture/skill-directory/compare-codex-paths.mjs",
    harness: /^spawn\(command\b/,
    count: 1,
    env: /[{,] env ?[,}]/,
    builds: ["const baseEnv = compareBaseEnvironment(process.env);", "const env = { ...baseEnv, CODEX_HOME: home,"],
    exempt: [],
    helpers: ["run"],
    helper: /^run\([^,]+, [^)]*, (?:baseEnv|env)(?:, |\))/,
  },
  {
    file: ".capture/skill-directory/control-codex-execution.mjs",
    harness: /^spawn\(binary\b/,
    count: 1,
    env: /[{,] env ?[,}]/,
    builds: ["const env = controlBaseEnvironment(process.env);"],
    exempt: [],
  },
  {
    file: ".capture/codex-client-extension/probe/run.mts",
    harness: /^runProcess\(command\b/,
    count: 1,
    env: /env: environment\b/,
    builds: ["const withoutCredentials = clientProbeEnvironment(process.env);", "  ...withoutCredentials,"],
    exempt: [],
  },
  {
    // The claude mode runs as the account on purpose, without the markers.
    file: ".capture/skill-directory/drive.mjs",
    harness: /^runProcess\( ?"claude"/,
    count: 3,
    env: /env: accountEnvironment\(\)/,
    builds: ["const accountEnvironment = () => withoutSession(process.env);"],
    exempt: [],
  },
  {
    file: ".capture/agent-plugin-mcp-placeholders/package-remote.test.ts",
    harness: /^runProcess\( ?"claude"/,
    count: 3,
    env: /env: (?:\{ \.\.\.)?withoutCredentials\(\)/,
    builds: ["return claudeProbeEnvironment(process.env) as NodeJS.ProcessEnv;"],
    exempt: [],
  },
  {
    file: ".capture/claude-project-mcp-environment/probe.test.ts",
    harness: /^runProcess\( ?"claude"/,
    count: 2,
    env: /env: (?:\{ \.\.\.)?withoutCredentials\(\)/,
    builds: ["return claudeProbeEnvironment(process.env) as NodeJS.ProcessEnv;"],
    exempt: [],
  },
  {
    file: ".capture/claude-project-mcp-environment/stdio.test.ts",
    harness: /^runProcess\( ?"claude"/,
    count: 2,
    env: /[{,] env ?[,}]/,
    builds: ["const env = claudeStdioEnvironment(process.env, {"],
    // `hooknostic sync`, the repository's own CLI.
    exempt: ["env: process.env,"],
  },
  ...[
    [".capture/codex-code-mode/probe.test.ts", 2, /[{,] env ?[,}]/, ['await runProcess("git", ["init"]']],
    [
      ".capture/codex-hook-failure/probe.test.ts",
      2,
      /env: \{ \.\.\.withoutCredentials\(\)/,
      ['await runProcess("git", ["init"]'],
    ],
    [
      ".capture/codex-hook-matcher/probe.test.ts",
      2,
      /env: \{ \.\.\.withoutCredentials\(\)/,
      ['await runProcess("git", ["init"]'],
    ],
    // Its git() helper.
    [".capture/codex-worktree-hooks/probe.test.ts", 2, /env: \{ \.\.\.withoutCredentials\(\)/, ["env: process.env,"]],
  ].map(([file, count, session, exempt]) => ({
    file,
    harness: /^(?:runProcess|spawn|spawnIntact)\( ?"codex"/,
    count,
    env: new RegExp(`env: withoutSessionMarkers\\(process\\.env\\)|${session.source}`),
    builds: ["return codexProbeEnvironment(process.env) as NodeJS.ProcessEnv;"],
    exempt,
  })),
  {
    // The --version read, and each TUI session's pty.spawn (direct, or through
    // cmd for a .cmd shim) with its options.
    file: ".capture/claude-output/session-start-pty.mjs",
    harness: /^(?:execSync\(`"\$\{binary\}" --version`|pty\.spawn\()/,
    count: 3,
    env: /env: (?:withoutSessionMarkers\(process\.env\)|environment\(playback\.baseUrl, configDir, variant\))/,
    builds: ["...withoutClaudeSession(driveEnvironment()),"],
    exempt: [],
  },
  {
    file: ".capture/claude-permission-mode/probe.test.ts",
    // Both --version branches, and each variant's pty.spawn with its options.
    harness: /^(?:execFileSync\((?:binary|process\.env\["ComSpec"\])|pty\.spawn\()/,
    count: 4,
    env: /env: (?:versionEnv\b|\{ \.\.\.cleanEnv\(\),)/,
    builds: [
      "const versionEnv = withoutSessionMarkers(process.env);",
      "return withoutNames(withoutClaudeSession(process.env), [",
    ],
    // git init, and cleanEnv's withoutClaudeSession(process.env) below.
    exempt: ['await runProcess("git", ["init"]'],
  },
];

describe.each(INLINE)(
  "$file's harness starts",
  ({ file, harness, count, env, builds, exempt, helpers = [], helper }) => {
    const source = readFileSync(fileURLToPath(new URL(`../${file}`, import.meta.url)), "utf8");

    it("each carry an environment built without AI_AGENT or TRACEPARENT", () => {
      const starts = rawStarts(source).filter((call) => harness.test(call));
      expect(starts).toHaveLength(count);
      for (const call of starts) {
        expect(call).toMatch(env);
        // process.env itself, other than as a builder's argument.
        expect(call.replaceAll(new RegExp(BUILDER_CALL.source, "g"), "")).not.toMatch(BARE);
      }
      for (const line of builds) expect(source).toContain(line);
    });

    it("hand this process's environment itself only to a builder, or to no harness", () => {
      const loose = source
        .split("\n")
        .filter((line) => !/^\s*(?:\/\/|\*|\/\*)/.test(line) && BARE.test(line) && !BUILDER_CALL.test(line))
        .filter((line) => !exempt.some((allowed) => line.includes(allowed)));
      expect(loose).toEqual([]);
    });

    if (helper !== undefined)
      it("pass a builder's environment to every call of the runner's own start helper", () => {
        const calls = rawStarts(source, helpers).filter((call) => /^run\(/.test(call) && !/^run\(command\b/.test(call));
        expect(calls.length).toBeGreaterThan(0);
        for (const call of calls) expect(call).toMatch(helper);
      });
  },
);

describe.each([
  ".capture/copilot/workspace-probe.sh",
  ".capture/copilot/claude-settings-probe.sh",
  ".capture/copilot/foreign-components-probe.sh",
  ".capture/copilot/linux-capture.sh",
])("%s", (file) => {
  // A shell script exports no builder to call; it starts its harness in a
  // Linux container, so the check stays on its source: the markers are gone
  // from the script's own environment before its first command.
  it("unsets AI_AGENT and TRACEPARENT before it starts anything", () => {
    const lines = readFileSync(fileURLToPath(new URL(`../${file}`, import.meta.url)), "utf8").split("\n");
    const unset = lines.findIndex((line) => line === "unset AI_AGENT TRACEPARENT");
    const first = lines.findIndex((line, index) => index > 0 && !/^\s*(?:#.*|set -.*|)$/.test(line) && index !== unset);
    expect(unset).toBeGreaterThan(-1);
    expect(unset).toBeLessThan(first);
    // Nothing sets either marker again.
    expect(lines.filter((line) => /\b(?:AI_AGENT|TRACEPARENT)=/.test(line))).toEqual([]);
  });
});
