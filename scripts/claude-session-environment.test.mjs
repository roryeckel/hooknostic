// The environment claude-hook-surface hands Claude Code through the shared
// filter (.capture/README.md, "Removing variables from a harness's
// environment"): an enclosing session's variables go in every spelling a child
// reads, and Claude Code's Git Bash locator stays. Then the starts of the
// reply-surrogates driver, which once handed its harness an enclosing
// session's TRACEPARENT. The exec-form and onFailure drivers start Claude (and
// Codex) in launches now (scripts/claude-runner-launches.test.mjs), as
// codex-reply-acceptance starts Codex (scripts/codex-runner-launches.test.mjs).
// Every value here is a placeholder.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { cleanEnv } from "../.capture/claude-hook-surface/environment.mjs";
import { copilotEnvironment, copilotLaunch } from "../.capture/copilot/isolation.mjs";

/** An enclosing Claude session's markers, a mixed-case spelling among them. */
const SESSION = {
  CLAUDECODE: "1",
  AI_AGENT: "placeholder",
  TRACEPARENT: "00-placeholder-01",
  Claude_Code_Entrypoint: "cli",
  CLAUDE_CODE_SESSION_ID: "placeholder",
};
const LOCATOR = { CLAUDE_CODE_GIT_BASH_PATH: "C:/placeholder/bash.exe" };

/**
 * Every raw process start in `source`, comments aside, with its whole argument
 * list; `helpers` names further functions that start a process.
 */
function rawStarts(source, helpers = []) {
  const code = source
    .split("\n")
    .filter((line) => !/^\s*(?:\/\/|\*|\/\*)/.test(line))
    .join("\n");
  const RAW = new RegExp(
    `(?<![\\w.$])(?:${["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork", "runProcess", ...helpers].join("|")})\\s*\\(`,
    "g",
  );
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

/**
 * The reply-surrogates driver's starts (its Copilot launch tested in
 * scripts/copilot-runner-launches.test.mjs). Each start of a harness, its
 * `--version` read included, must carry the driver's session filter or a
 * launch, which drop TRACEPARENT and keep the Git Bash locator; the only other
 * start is `git init`. Source text only; nothing starts.
 */
const DRIVES = [
  {
    file: ".capture/reply-surrogates/drive.mjs",
    // Claude's read in a Claude launch of its own (claudeQuery), Copilot's in
    // a Copilot launch of its own (isolation.mjs copilotVersion), which drops
    // an enclosing session's markers as every launch does (below). Git setup
    // runs in the case's launch (runInLaunch).
    helpers: ["runInLaunch", "copilotVersion", "claudeQuery"],
    // Claude's and Copilot's version reads, and the session.
    harness: 3,
    env: /^claudeQuery\(BIN, \["--version"\], \{ parent: SCRATCH,|^copilotVersion\(BIN, SCRATCH, \{ drop: \[\.\.\.SURROGATE_DROP\] \}\)$|env: environment\(root, home, project, playback\.baseUrl\)/,
    builds: [
      "? copilotSurrogateEnvironment({ root, home, project, baseUrl })",
      "claudeLaunch(root, home, { drop: [...SURROGATE_DROP] }),",
      "surrogateSettings({ harness: HARNESS, root, home, baseUrl }),",
    ],
  },
];

describe.each(DRIVES)("$file's starts", ({ file, helpers, harness, env, builds }) => {
  const source = readFileSync(fileURLToPath(new URL(`../${file}`, import.meta.url)), "utf8");
  const starts = rawStarts(source, helpers);
  const harnesses = starts.filter((call) => /\bBIN\b|invoke\(/.test(call));

  it("starts nothing but its harness and git init", () => {
    expect(
      starts.filter((call) => !harnesses.includes(call) && !/^\w+\((?:launch, )?"git", \["init"/.test(call)),
    ).toEqual([]);
    expect(harnesses.length).toBe(harness);
  });

  it("gives every start of its harness the session filter", () => {
    for (const call of harnesses) expect(call).toMatch(env);
    for (const line of builds) expect(source).toContain(line);
  });
});

describe("reply-surrogates' Copilot session environment", () => {
  // Its launch drops the driver's own families (SURROGATE_DROP) as its Claude
  // cases do (scripts/copilot-runner-launches.test.mjs checks the result).
  it("is a Copilot launch with the driver's own drop", () => {
    const source = readFileSync(
      fileURLToPath(new URL("../.capture/reply-surrogates/copilot-env.mjs", import.meta.url)),
      "utf8",
    );
    expect(source).toContain(
      'return copilotLaunch(root, { home, caseRoot: join(root, "tmp"), drop: [...SURROGATE_DROP] });',
    );
  });
});

describe("reply-surrogates' version reads", () => {
  // What isolation.mjs runs Copilot's under: a Copilot launch of its own
  // (copilotVersion, through copilotEnvironment), from this process's
  // environment. Claude's read runs in a launch (claudeQuery).
  const MARKERS = { TRACEPARENT: "00-placeholder-01", AI_AGENT: "placeholder" };
  const LOCATOR_NAME = "CLAUDE_CODE_GIT_BASH_PATH";
  let saved;
  let scratch;
  beforeEach(() => {
    saved = Object.fromEntries([...Object.keys(MARKERS), LOCATOR_NAME].map((name) => [name, process.env[name]]));
    Object.assign(process.env, MARKERS, { [LOCATOR_NAME]: "/placeholder/bash" });
    scratch = mkdtempSync(join(tmpdir(), "hkn-version-markers-"));
  });
  afterEach(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(scratch, { recursive: true, force: true });
  });

  it("Copilot's runs without the session's markers, or Claude Code's locator, which no Copilot reads", () => {
    const env = copilotEnvironment(copilotLaunch(scratch), join(scratch, "work"), {
      extra: { COPILOT_AUTO_UPDATE: "false" },
    });
    for (const name of Object.keys(MARKERS)) expect(env[name], name).toBeUndefined();
    // Every CLAUDE* name is another harness's setting to a Copilot launch
    // (scripts/isolated-launch.mjs, HARNESS_FAMILIES); the old builder kept it.
    expect(env[LOCATOR_NAME]).toBeUndefined();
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
