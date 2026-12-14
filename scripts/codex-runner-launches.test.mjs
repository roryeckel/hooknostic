// The Codex capture runners that start Codex in a launch of their own run
// folder (scripts/isolated-launch.mjs), each start checked by
// launchedEnvironment before it starts. First, each runner's launch builder,
// called on a planted host environment: what a launch removes is gone, in
// every spelling on Windows, CODEX_HOME is the runner's, and a start outside
// the run folder is refused. Then each runner's source: every start of Codex,
// git or a system tool carries an environment from a checked launch, or the
// tool environment, never this process's. Every value here is a placeholder;
// no harness runs.
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, describe, expect, it } from "vitest";

import { approvalLaunch } from "../.capture/codex-hook-ask/approval-environment.mjs";
import { pluginProbeLaunch, PROBE_SETTINGS } from "../.capture/codex-plugin-mcp-environment/environment.mjs";
import { projectProbeLaunch } from "../.capture/codex-project-mcp/environment.mjs";
import { replyLaunch, replySettings } from "../.capture/codex-reply-acceptance/environment.mjs";
import { compareLaunch, controlLaunch } from "../.capture/skill-directory/environment.mjs";
import { launchedEnvironment } from "./isolated-launch.mjs";

const made = [];
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});
const tempDir = (prefix) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  made.push(dir);
  return dir;
};

/** What a host may hold that no Codex start of these runners gets, in mixed spellings Windows reads as the names. */
const PLANTED = {
  Openai_Api_Key: "placeholder",
  OPENAI_BASE_URL: "http://placeholder",
  Codex_Home: "/account/.codex",
  CODEX_THREAD_ID: "placeholder",
  Ai_Agent: "placeholder",
  Traceparent: "00-placeholder-01",
  ClaudeCode: "1",
  Github_Token: "placeholder",
  AWS_PROFILE: "placeholder",
  Git_Dir: "/elsewhere/.git",
  Node_Options: "--require /elsewhere/preload.cjs",
  Https_Proxy: "http://127.0.0.1:9",
  Hkn_Capture_Dir: "/elsewhere/records",
  Xdg_Config_Home: "/elsewhere/config",
  OPENCODE_CONFIG: "/elsewhere/opencode.json",
};
const host = { Path: "C:\\Windows", HKN_SYNTHETIC: "kept", ...PLANTED };

/** Names a launch sets itself, once, in place of every inherited spelling. */
const SET_BY_LAUNCH = ["CODEX_HOME", "XDG_CONFIG_HOME"];

/** Each runner's launch, its work folder inside the run folder, and what it sets over the launch. */
const BUILDERS = [
  ["exec-approval", (root) => approvalLaunch(root, join(root, "home")), {}],
  ["codex-plugin-mcp-environment", (root) => pluginProbeLaunch(root, join(root, "home")), PROBE_SETTINGS],
  ["codex-project-mcp", (root) => projectProbeLaunch(root, join(root, "home")), {}],
  [
    "codex-reply-acceptance",
    (root) => replyLaunch(root, join(root, "home")),
    replySettings({ log: "/scratch/probe.jsonl", spec: "/scratch/spec.json" }),
  ],
  [
    "skill-directory compare",
    (root) => compareLaunch(root, join(root, "run-01"), join(root, "run-01", "codex-home")),
    {},
  ],
  ["skill-directory control", (root) => controlLaunch(root, join(root, "home")), {}],
];

describe.each(BUILDERS)("%s's launch", (name, build, settings) => {
  const root = tempDir("hkn-codex-runner-launch-");
  const project = join(root, "project");
  mkdirSync(project);
  const launch = build(root);
  const env = launchedEnvironment(launch, project, settings, host);
  const spelled = (wanted) => Object.keys(env).filter((key) => key.toUpperCase() === wanted.toUpperCase());

  // A launch removes these in any spelling on every platform (isolatedEnvironment's anyCase).
  it("removes every spelling of what a launch removes, and sets its own names once, inside the run folder", () => {
    for (const planted of Object.keys(PLANTED).filter((key) => !SET_BY_LAUNCH.includes(key.toUpperCase())))
      expect(spelled(planted), planted).toEqual([]);
    for (const own of SET_BY_LAUNCH) expect(spelled(own), own).toEqual([own]);
    expect(env["CODEX_HOME"].startsWith(root)).toBe(true);
    for (const own of ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP", "XDG_CONFIG_HOME"])
      expect(env[own]?.startsWith(root), own).toBe(true);
    expect(env).toMatchObject({ Path: "C:\\Windows", NODE_V8_COVERAGE: "", GIT_CONFIG_NOSYSTEM: "1", ...settings });
  });

  it("keeps or drops the repository's own HKN_* names as the runner always has", () => {
    expect(env["HKN_SYNTHETIC"]).toBe(name === "skill-directory compare" ? undefined : "kept");
  });

  it("refuses a start outside the run folder", () => {
    const outside = tempDir("hkn-codex-runner-outside-");
    expect(() => launchedEnvironment(launch, outside, settings, host)).toThrow(/is not inside the scratch folder/);
  });
});

/** The text from `open` (an opening bracket's index) to its matching close. */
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
 * Every raw start in `source`, comment lines aside, on one line. A start whose
 * options are a name (`pty.spawn(BIN, args, options)`) carries that name's
 * nearest earlier `const` definition, so the options it passes are checked.
 */
function rawStarts(source) {
  const code = source
    .split("\n")
    .filter((line) => !/^\s*(?:\/\/|\*|\/\*)/.test(line))
    .join("\n");
  const RAW = /(?:(?<![\w.$])(?:spawn|spawnSync|execFileSync|execFile|execSync|runProcess)|\bpty\.spawn)\s*\(/g;
  return [...code.matchAll(RAW)].map((match) => {
    const call = balanced(code, match.index + match[0].length - 1);
    const text = code.slice(match.index, match.index + match[0].length - 1) + call;
    const named = /,\s*(\w+)\s*\)$/.exec(call)?.[1];
    const definedAt = named === undefined ? -1 : code.lastIndexOf(`const ${named} = {`, match.index);
    const definition = definedAt === -1 ? "" : ` [${named}: ${balanced(code, code.indexOf("{", definedAt))}]`;
    return (text + definition).replace(/\s+/g, " ");
  });
}

/** An environment a start may carry: from a checked launch, a name bound to one, or the tool environment. */
const CHECKED_ENV = /env: (?:launchedEnvironment\(|toolEnvironment\(\)|environment\(|versionEnv\b)|[{,] env ?[,}]/;
/** This process's environment itself, not one of its variables. */
const BARE = /process\.env(?![\w$.[])/;

/**
 * Each runner: how many raw starts it has, and the lines that bind every
 * environment name its starts use (`env`, `versionEnv`, `environment()`) to
 * launchedEnvironment. A start with any other environment, or none, fails.
 */
const RUNNERS = [
  {
    file: ".capture/codex-hook-ask/exec-approval.mjs",
    starts: 3,
    builds: [],
  },
  {
    file: ".capture/codex-session-start/drive.mjs",
    // where, --version, --help, git init, the exec session, two pty.spawn branches.
    starts: 7,
    builds: ["return launchedEnvironment(scratch.launch, scratch.project, {"],
  },
  {
    file: ".capture/interrupt/codex-pty.mjs",
    starts: 4,
    builds: [
      "return launchedEnvironment(scratch.launch, scratch.project, { HKN_CAPTURE_DIR: scratch.captureDir }, process.env, scratch.project);",
    ],
  },
  {
    file: ".capture/codex-plugin-mcp-environment/probe.mjs",
    starts: 7,
    builds: ["const env = launchedEnvironment(pluginProbeLaunch(scratch, home), project, PROBE_SETTINGS);"],
    // The MCP server's own script, which records the names it was given.
    exempt: ["names: Object.keys(process.env).sort(),"],
  },
  {
    file: ".capture/codex-project-mcp/probe.mjs",
    starts: 1,
    builds: ["const env = launchedEnvironment(launch, cwd);"],
  },
  {
    file: ".capture/codex-project-mcp/startup.mjs",
    starts: 3,
    builds: ['const env = launchedEnvironment(launch, join(project, "nested"), SETTINGS);'],
  },
  {
    file: ".capture/skill-directory/compare-codex-paths.mjs",
    starts: 1,
    // run(command, args, cwd, env) starts Codex, git and bash: every call passes one of these.
    builds: [
      "const versionEnv = launchedEnvironment(",
      "let env = launchedEnvironment(launch, project, SETTINGS);",
      "env = launchedEnvironment(launch, project, {",
    ],
    helper: /^run\([^,]+, [^)]*, (?:versionEnv|env)(?:, |\))/,
    // A read of PATH alone, which the probe puts Git Bash in front of.
    exempt: ['PATH: `${bashDirectory};${readSetting(process.env, "PATH") ?? ""}`,'],
  },
  {
    file: ".capture/skill-directory/control-codex-execution.mjs",
    starts: 1,
    builds: ["const env = launchedEnvironment(controlLaunch(root, home), project, {"],
  },
  {
    file: ".capture/harness-playback/codex-account-skills.mjs",
    starts: 2,
    builds: ["const env = launchedEnvironment(launch, project);"],
  },
  {
    file: ".capture/codex-reply-acceptance/drive.mjs",
    starts: 3,
    builds: ["return launchedEnvironment(scratch.launch, scratch.project, replySettings(scratch));"],
  },
];

describe.each(RUNNERS)("$file's starts", ({ file, starts, builds, helper, exempt }) => {
  const source = readFileSync(fileURLToPath(new URL(`../${file}`, import.meta.url)), "utf8");
  const code = source.split("\n").filter((line) => !/^\s*(?:\/\/|\*|\/\*)/.test(line));

  it("each carry an environment from a checked launch or the tool environment", () => {
    const found = rawStarts(source);
    expect(found).toHaveLength(starts);
    for (const call of found) {
      expect(call).toMatch(CHECKED_ENV);
      expect(call.replaceAll(/launchedEnvironment\([^)]*\)/g, "")).not.toMatch(BARE);
    }
    for (const line of builds) expect(source).toContain(line);
  });

  it("bind every environment name its starts use to launchedEnvironment", () => {
    const bindings = code.filter((line) => /^\s*(?:(?:const|let) )?(?:env|versionEnv) = /.test(line));
    for (const line of bindings) expect(line, line.trim()).toMatch(/= launchedEnvironment\(/);
    const environment = source.indexOf("function environment(");
    if (environment !== -1)
      expect(balanced(source, source.indexOf("{", environment))).toMatch(/return launchedEnvironment\(/);
  });

  it("hand this process's environment itself to nothing but launchedEnvironment", () => {
    expect(
      code.filter(
        (line) =>
          BARE.test(line) &&
          !/launchedEnvironment\(/.test(line) &&
          !(exempt ?? []).some((allowed) => line.includes(allowed)),
      ),
    ).toEqual([]);
  });

  it("report what the launch cannot redirect", () => {
    expect(source).toMatch(/reportProfileLimit\("codex", /);
  });

  if (helper !== undefined)
    it("pass a checked environment to every call of the runner's own start helper", () => {
      const calls = [...source.matchAll(/(?<![\w.$])run\(/g)].map((match) =>
        source.slice(match.index, match.index + balanced(source, match.index + 3).length + 3).replace(/\s+/g, " "),
      );
      const uses = calls.filter((call) => !/^run\(command\b/.test(call));
      expect(uses.length).toBeGreaterThan(0);
      for (const call of uses) expect(call).toMatch(helper);
    });
});
