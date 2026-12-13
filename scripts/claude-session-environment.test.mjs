// The environments two Claude capture runners hand Claude Code, through the
// shared filters (.capture/README.md, "Removing variables from a harness's
// environment"): an enclosing session's variables go in every spelling a child
// reads, and Claude Code's Git Bash locator stays. Both once filtered with a
// hand-written, case-sensitive loop. Then the starts of three more drivers
// (hook-on-failure, codex-reply-acceptance, reply-surrogates), each of which
// once handed its harness an enclosing session's TRACEPARENT. Every value here
// is a placeholder.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { execFormEnvironment, queryEnvironment } from "../.capture/claude-exec-form/environment.mjs";
import { cleanEnv } from "../.capture/claude-hook-surface/environment.mjs";
import { copilotAccountEnv, harnessProbeEnv } from "../packages/cli/test/harness-playback.ts";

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

/**
 * Three more drivers' starts (environment builders tested in
 * scripts/capture-driver-environments.test.mjs). Each start of a harness, its
 * `--version` read included, must carry the driver's session filter, which
 * drops TRACEPARENT and keeps the Git Bash locator; the only other starts are
 * `git init`. Source text only; nothing starts.
 */
const DRIVES = [
  {
    file: ".capture/hook-on-failure/drive.mjs",
    helpers: [],
    // The version read, and a Claude and a Codex session.
    harness: 3,
    env: /env: queryEnvironment\(withoutCredentials\(\)\)|[{,] env[,}]/,
    builds: [
      "const env = environment(scratch, playback.baseUrl);",
      "return onFailureEnvironment(withoutCredentials(), {",
    ],
  },
  {
    file: ".capture/codex-reply-acceptance/drive.mjs",
    helpers: [],
    // The version read and the session.
    harness: 2,
    env: /env: (?:queryEnvironment\(withoutCredentials\(\)\)|environment\(scratch\))/,
    builds: ["return replyEnvironment(withoutCredentials(), {"],
  },
  {
    file: ".capture/reply-surrogates/drive.mjs",
    // isolation.mjs's starts: under harnessProbeEnv and copilotCaptureEnv, which
    // drop an enclosing session's markers themselves (below, and
    // scripts/session-markers.test.mjs).
    helpers: ["runHelper", "copilotVersion"],
    // Claude's and Copilot's version reads, and the session.
    harness: 3,
    env: /^runHelper\(BIN, \["--version"\], \{[^}]*harness: "claude"|^copilotVersion\(BIN, SCRATCH\)$|env: environment\(root, home, playback\.baseUrl\)/,
    builds: [
      "const env = surrogateEnvironment(withoutCredentials(), { harness: HARNESS, root, home, baseUrl });",
      'return HARNESS === "copilot" ? copilotSurrogateEnvironment({ root, home, baseUrl }) : env;',
    ],
  },
];

describe.each(DRIVES)("$file's starts", ({ file, helpers, harness, env, builds }) => {
  const source = readFileSync(fileURLToPath(new URL(`../${file}`, import.meta.url)), "utf8");
  const starts = rawStarts(source, helpers);
  const harnesses = starts.filter((call) => /\bBIN\b|invoke\(/.test(call));

  it("starts nothing but its harness and git init", () => {
    expect(starts.filter((call) => !harnesses.includes(call) && !/^\w+\("git", \["init"/.test(call))).toEqual([]);
    expect(harnesses.length).toBe(harness);
  });

  it("gives every start of its harness the session filter", () => {
    for (const call of harnesses) expect(call).toMatch(env);
    for (const line of builds) expect(source).toContain(line);
  });
});

describe("reply-surrogates' Copilot session environment", () => {
  it("builds on surrogateEnvironment", () => {
    const source = readFileSync(
      fileURLToPath(new URL("../.capture/reply-surrogates/copilot-env.mjs", import.meta.url)),
      "utf8",
    );
    expect(source).toContain("base: surrogateEnvironment(withoutCredentials(), where),");
  });
});

describe("reply-surrogates' version reads", () => {
  // The builders isolation.mjs runs them under: harnessProbeEnv for Claude Code
  // (runHelper with `harness`), copilotAccountEnv for Copilot (copilotVersion,
  // through copilotCaptureEnv). Both start from this process's environment.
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

  const reads = [
    ["Claude Code's", () => harnessProbeEnv("claude", { scratch })],
    [
      "Copilot's",
      () =>
        copilotAccountEnv({
          scratch,
          home: join(scratch, "copilot-home"),
          accountHome: join(scratch, "account-home"),
          extra: { COPILOT_AUTO_UPDATE: "false" },
        }),
    ],
  ];

  it.each(reads)("%s runs without the session's markers, and keeps the locator", (_, build) => {
    const env = build();
    for (const name of Object.keys(MARKERS)) expect(env[name], name).toBeUndefined();
    expect(env[LOCATOR_NAME]).toBe("/placeholder/bash");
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
