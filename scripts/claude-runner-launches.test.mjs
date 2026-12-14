// The Claude Code capture runners that start Claude (and, for onFailure,
// Codex) in a launch of their own run folder (.capture/claude-launch.mjs,
// scripts/isolated-launch.mjs), each start checked by launchedEnvironment as
// it starts. First, each runner's launch and settings, built on a planted
// host environment: what a launch removes is gone, in every spelling, Claude
// Code's Git Bash locator stays, the harness's config home is the runner's, and
// a start outside the run folder is refused. Then the version and help reads
// (claudeQuery), at a real child boundary: the config folder they name exists
// when the child starts. Last, each runner's source: every start of a harness,
// git or a system tool builds its environment from a checked launch for that
// start, or the tool environment, never this process's. Every value here is a
// placeholder; no harness runs.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, describe, expect, it } from "vitest";

import { execFormSettings } from "../.capture/claude-exec-form/environment.mjs";
import { ANTHROPIC_FAMILY, claudeLaunch, claudeQuery } from "../.capture/claude-launch.mjs";
import { onFailureLaunch, onFailureSettings } from "../.capture/hook-on-failure/environment.mjs";
import { SURROGATE_DROP, surrogateSettings } from "../.capture/reply-surrogates/environment.mjs";
import { launchedEnvironment } from "./isolated-launch.mjs";

const made = [];
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});
const tempDir = (prefix) => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  made.push(dir);
  return dir;
};

/** What a host may hold that no start of these runners gets, in mixed spellings Windows reads as the names. */
const PLANTED = {
  Anthropic_Api_Key: "placeholder",
  ANTHROPIC_BASE_URL: "http://placeholder",
  Claude_Config_Dir: "/account/.claude",
  ClaudeCode: "1",
  Claude_Code_Entrypoint: "cli",
  CLAUDE_CODE_SESSION_ID: "placeholder",
  Codex_Home: "/account/.codex",
  Codex_Thread_Id: "placeholder",
  Ai_Agent: "placeholder",
  Traceparent: "00-placeholder-01",
  Github_Token: "placeholder",
  AWS_PROFILE: "placeholder",
  Git_Dir: "/elsewhere/.git",
  Node_Options: "--require /elsewhere/preload.cjs",
  Https_Proxy: "http://127.0.0.1:9",
  Hkn_Capture_Dir: "/elsewhere/records",
  Xdg_Config_Home: "/elsewhere/config",
  OPENCODE_CONFIG: "/elsewhere/opencode.json",
};
const LOCATOR = "CLAUDE_CODE_GIT_BASH_PATH";
/**
 * Names that are no credential, which a runner's own filter removes beyond the
 * shared launch's: the fence and tolerance probes' ANTHROPIC names without an
 * underscore, and reply-surrogates' GH_* and GITHUB_* names.
 */
const RUNNER_FAMILIES = {
  ANTHROPICHEADERS: "x-placeholder: 1",
  AnthropicProxy: "http://placeholder",
  GH_CONFIG_DIR: "/account/.config/gh",
  Github_Workspace: "/account/work",
  GITHUB_SERVER_URL: "https://placeholder",
  Github_Api_Url: "https://placeholder/api",
  Gh_Host: "placeholder",
};
const host = {
  Path: "C:\\Windows",
  HKN_SYNTHETIC: "kept",
  Claude_Code_Git_Bash_Path: "C:\\Git\\bin\\bash.exe",
  ...PLANTED,
  ...RUNNER_FAMILIES,
};
const BASE_URL = "http://127.0.0.1:9";
/** What every loopback Claude session must get, written out here, not taken from the builders under test. */
const LOOPBACK = (key) => ({
  ANTHROPIC_BASE_URL: BASE_URL,
  ANTHROPIC_API_KEY: key,
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  CLAUDE_CODE_DISABLE_UNKNOWN_MODEL_WINDOW_ENFORCEMENT: "1",
  DISABLE_AUTOUPDATER: "1",
  DISABLE_TELEMETRY: "1",
});
/** The fence and tolerance probes' unreachable endpoint and placeholder key, as their sources set them (pinned below). */
const UNREACHABLE = { ANTHROPIC_BASE_URL: "http://127.0.0.1:9", ANTHROPIC_API_KEY: "hooknostic-capture" };

/**
 * Each runner's launch for a run folder `root`: the config-home name it sets
 * and the folder it names, its settings over the launch, what the session must
 * get (`expected`, independent literals), and the runner's own further
 * removals (`removed`). Names the runner sets itself come back once, in its
 * own spelling, with its own value.
 */
const BUILDERS = [
  {
    name: "claude-exec-form",
    build: (root) => claudeLaunch(root, join(root, "config")),
    home: "CLAUDE_CONFIG_DIR",
    homeFolder: "config",
    settingsOf: () => execFormSettings(BASE_URL),
    expected: () => LOOPBACK("hkn-exec-form"),
    removed: [],
  },
  {
    name: "hook-on-failure (claude)",
    build: (root) => onFailureLaunch("claude", root, join(root, "home")),
    home: "CLAUDE_CONFIG_DIR",
    homeFolder: "home",
    settingsOf: (root) => onFailureSettings({ harness: "claude", log: join(root, "probe.jsonl"), baseUrl: BASE_URL }),
    expected: (root) => ({ ...LOOPBACK("hkn-onfail"), HKN_ONFAIL_LOG: join(root, "probe.jsonl") }),
    removed: [],
  },
  {
    name: "hook-on-failure (codex)",
    build: (root) => onFailureLaunch("codex", root, join(root, "home")),
    home: "CODEX_HOME",
    homeFolder: "home",
    settingsOf: (root) => onFailureSettings({ harness: "codex", log: join(root, "probe.jsonl"), baseUrl: BASE_URL }),
    expected: (root) => ({ HKN_ONFAIL_LOG: join(root, "probe.jsonl") }),
    removed: [],
  },
  {
    name: "reply-surrogates (claude)",
    build: (root) => claudeLaunch(root, join(root, "home"), { drop: [...SURROGATE_DROP] }),
    home: "CLAUDE_CONFIG_DIR",
    homeFolder: "home",
    settingsOf: (root) => surrogateSettings({ harness: "claude", root, home: join(root, "home"), baseUrl: BASE_URL }),
    expected: (root) => ({ ...LOOPBACK("hkn-surrogate"), HKN_SURROGATE_LOG: join(root, "probe.log") }),
    removed: ["GH_CONFIG_DIR", "Github_Workspace", "GITHUB_SERVER_URL", "Github_Api_Url", "Gh_Host"],
  },
  {
    // As claude-mcp-fence-probe.mjs and claude-tolerance-probe.mjs build theirs (pinned below).
    name: "copilot/claude fence and tolerance probes",
    build: (root) => claudeLaunch(root, join(root, "claude-config"), { drop: [ANTHROPIC_FAMILY] }),
    home: "CLAUDE_CONFIG_DIR",
    homeFolder: "claude-config",
    settingsOf: () => UNREACHABLE,
    expected: () => ({ ANTHROPIC_BASE_URL: "http://127.0.0.1:9", ANTHROPIC_API_KEY: "hooknostic-capture" }),
    removed: ["ANTHROPICHEADERS", "AnthropicProxy"],
  },
];

describe.each(BUILDERS)("$name's launch", ({ build, home, homeFolder, settingsOf, expected, removed }) => {
  const root = tempDir("hkn-claude-runner-launch-");
  const project = join(root, "project");
  mkdirSync(project);
  const settings = settingsOf(root);
  const launch = build(root);
  const env = launchedEnvironment(launch, project, settings, host);
  const spelled = (wanted) => Object.keys(env).filter((key) => key.toUpperCase() === wanted.toUpperCase());

  // A launch removes these in any spelling on every platform (isolatedEnvironment's anyCase).
  it("removes every spelling of what a launch removes, and sets its own names once, inside the run folder", () => {
    const own = new Set([home, "XDG_CONFIG_HOME", ...Object.keys(settings)].map((name) => name.toUpperCase()));
    for (const planted of Object.keys(PLANTED).filter((key) => !own.has(key.toUpperCase())))
      expect(spelled(planted), planted).toEqual([]);
    for (const name of [home, "XDG_CONFIG_HOME", ...Object.keys(settings)]) expect(spelled(name), name).toEqual([name]);
    expect(env[home]).toBe(join(root, homeFolder));
    for (const own of ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP", "XDG_CONFIG_HOME"])
      expect(env[own]?.startsWith(root), own).toBe(true);
    expect(env).toMatchObject({ Path: "C:\\Windows", HKN_SYNTHETIC: "kept", NODE_V8_COVERAGE: "" });
  });

  it("gives the session exactly the loopback settings the runner needs", () => {
    expect(env).toMatchObject(expected(root));
    // A Codex case gets none of Claude's.
    if (home === "CODEX_HOME") {
      expect(env["ANTHROPIC_BASE_URL"]).toBeUndefined();
      expect(env["ANTHROPIC_API_KEY"]).toBeUndefined();
    }
  });

  it("removes the runner's own further families, names that are no credential included", () => {
    for (const name of removed) expect(spelled(name), name).toEqual([]);
  });

  it("keeps Claude Code's Git Bash locator, as these runners always have", () => {
    expect(spelled(LOCATOR)).toHaveLength(1);
    expect(env[spelled(LOCATOR)[0]]).toBe("C:\\Git\\bin\\bash.exe");
  });

  it("refuses a start outside the run folder", () => {
    const outside = tempDir("hkn-claude-runner-outside-");
    expect(() => launchedEnvironment(launch, outside, settings, host)).toThrow(/is not inside the scratch folder/);
  });
});

describe("a version read's own filter (claudeQuery drop)", () => {
  it("removes the runner's further families from the read's child, names that are no credential included", () => {
    const parent = tempDir("hkn-claude-query-drop-");
    const planted = {
      ANTHROPICHEADERS: "x-placeholder: 1",
      GH_CONFIG_DIR: "/account/.config/gh",
      GITHUB_WORKSPACE: "/account/work",
    };
    const saved = Object.fromEntries(Object.keys(planted).map((name) => [name, process.env[name]]));
    Object.assign(process.env, planted);
    const seen = (drop) =>
      JSON.parse(
        claudeQuery("claude", ["--version"], {
          parent,
          prefix: "query-",
          drop,
          exec: (file, args, options) =>
            execFileSync(
              process.execPath,
              [
                "-e",
                `process.stdout.write(JSON.stringify(${JSON.stringify(Object.keys(planted))}.filter((name) => process.env[name] !== undefined)))`,
              ],
              options,
            ),
        }),
      );
    try {
      // Without a runner's own filter each reaches the child: the shared launch keeps them.
      expect(seen([])).toEqual(Object.keys(planted));
      expect(seen([ANTHROPIC_FAMILY])).toEqual(["GH_CONFIG_DIR", "GITHUB_WORKSPACE"]);
      expect(seen([...SURROGATE_DROP])).toEqual(["ANTHROPICHEADERS"]);
    } finally {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });
});

describe("claudeLaunch's own launch folder", () => {
  it("gives two sessions in one run folder launch folders of their own", () => {
    const root = tempDir("hkn-claude-runner-two-");
    const a = claudeLaunch(root, join(root, "A-config"), { caseRoot: join(root, "A-launch") });
    const b = claudeLaunch(root, join(root, "B-config"), { caseRoot: join(root, "B-launch") });
    expect(a.values.HOME).toBe(join(root, "A-launch", "home"));
    expect(b.values.HOME).toBe(join(root, "B-launch", "home"));
    expect(a.values.TEMP).not.toBe(b.values.TEMP);
  });
});

describe("a version or help read (claudeQuery)", () => {
  it("starts Claude with its config folder already made, in its own work folder", () => {
    const parent = tempDir("hkn-claude-query-");
    // A stand-in at the child boundary: a real process that reports what it
    // finds on disk as it starts.
    const seen = JSON.parse(
      claudeQuery("claude", ["--version"], {
        parent,
        prefix: "query-",
        exec: (file, args, options) =>
          execFileSync(
            process.execPath,
            [
              "-e",
              'const fs = require("node:fs"); const dir = process.env.CLAUDE_CONFIG_DIR; process.stdout.write(JSON.stringify({ config: dir, configIsFolder: fs.existsSync(dir) && fs.statSync(dir).isDirectory(), cwd: process.cwd(), locator: process.env.CLAUDE_CODE_GIT_BASH_PATH ?? null }))',
            ],
            options,
          ),
      }),
    );
    const root = dirname(seen.config);
    expect(dirname(root)).toBe(parent);
    expect(seen).toMatchObject({ config: join(root, "claude-config"), configIsFolder: true, cwd: join(root, "work") });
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
 * options are a name (`pty.spawn(binary, args, options)`) carries that name's
 * nearest earlier `const` definition, so the options it passes are checked.
 */
function rawStarts(
  source,
  RAW = /(?:(?<![\w.$])(?:spawn|spawnSync|execFileSync|execFile|execSync|runProcess)|\bpty\.spawn)\s*\(/g,
) {
  const code = source
    .split("\n")
    .filter((line) => !/^\s*(?:\/\/|\*|\/\*)/.test(line))
    .join("\n");
  return [...code.matchAll(RAW)].map((match) => {
    const call = balanced(code, match.index + match[0].length - 1);
    const text = code.slice(match.index, match.index + match[0].length - 1) + call;
    const named = /,\s*(\w+)\s*\)$/.exec(call)?.[1];
    const definedAt = named === undefined ? -1 : code.lastIndexOf(`const ${named} = {`, match.index);
    const definition = definedAt === -1 ? "" : ` [${named}: ${balanced(code, code.indexOf("{", definedAt))}]`;
    return (text + definition).replace(/\s+/g, " ");
  });
}

/** An environment a start may carry: built for it from a checked launch, or the tool environment. */
const CHECKED_ENV = /env: (?:launchedEnvironment\(|toolEnvironment\(\)|environment\()/;
/** This process's environment itself, not one of its variables. */
const BARE = /process\.env(?![\w$.[])/;

/**
 * Each runner: how many raw starts it has (`raw`, where its starts are not the
 * usual calls), the lines that build each start's environment from
 * launchedEnvironment at that start, and any start that is no harness's
 * (`other`, with why).
 */
const RUNNERS = [
  {
    // The session; --version and --help are claudeQuery's; the CLI build starts no harness.
    file: ".capture/claude-exec-form/drive.mjs",
    starts: 2,
    builds: [
      "return launchedEnvironment(launch, project, execFormSettings(baseUrl));",
      "const query = (args) => claudeQuery(",
    ],
    other: /^execFileSync\(process\.execPath, \[join\(REPO, "packages\/cli\/bin\/hooknostic\.mjs"\), "build"/,
  },
  {
    // git init, a Claude case and a Codex case; --version is claudeQuery's or codexQuery's.
    file: ".capture/hook-on-failure/drive.mjs",
    starts: 3,
    builds: [
      "return launchedEnvironment(scratch.launch, scratch.project, onFailureSettings({ harness: HARNESS, log: scratch.log, baseUrl }));",
      'claudeQuery(...invoke(["--version"]), { parent: SCRATCH, prefix: "hkn-onfail-version-" })',
    ],
  },
  {
    // where, and the TUI's two pty.spawn branches; --version is claudeQuery's.
    file: ".capture/claude-output/session-start-pty.mjs",
    starts: 3,
    builds: ["return launchedEnvironment(launch, scratch, {"],
  },
  {
    // The TUI's pty.spawn; its own runProcess(root, label, ...) helper starts only that.
    file: ".capture/interrupt/claude-pty.mjs",
    starts: 1,
    raw: /\bpty\.spawn\s*\(/g,
    builds: [
      "return launchedEnvironment(launch, project, settings, process.env, WORK_ROOT);",
      "const WORK_ROOT = SCRATCH;",
    ],
  },
  {
    file: ".capture/copilot/claude-mcp-fence-probe.mjs",
    starts: 2,
    builds: [
      'const ROOT = mkdtempSync(join(tmpdir(), "hooknostic-claude-mcp-fence-"));',
      "const LAUNCH = claudeLaunch(ROOT, CONFIG_DIR, { drop: [ANTHROPIC_FAMILY] });",
      'return claudeQuery(CLAUDE, ["--version"], { parent: ROOT, prefix: "version-", drop: [ANTHROPIC_FAMILY] }).trim();',
      'const UNREACHABLE = { ANTHROPIC_BASE_URL: "http://127.0.0.1:9", ANTHROPIC_API_KEY: "hooknostic-capture" };',
      "env: launchedEnvironment(LAUNCH, PROJECT, UNREACHABLE),",
    ],
    // A fixed folder cleared at each start would let two runs delete each other's.
    absent: ["rmSync("],
  },
  {
    file: ".capture/copilot/claude-tolerance-probe.mjs",
    starts: 2,
    builds: [
      'const ROOT = mkdtempSync(join(tmpdir(), "hooknostic-claude-tolerance-"));',
      "const LAUNCH = claudeLaunch(ROOT, CONFIG_DIR, { drop: [ANTHROPIC_FAMILY] });",
      'return claudeQuery(CLAUDE, ["--version"], { parent: ROOT, prefix: "version-", drop: [ANTHROPIC_FAMILY] }).trim();',
      'const UNREACHABLE = { ANTHROPIC_BASE_URL: "http://127.0.0.1:9", ANTHROPIC_API_KEY: "hooknostic-capture" };',
      "env: launchedEnvironment(LAUNCH, project, UNREACHABLE),",
    ],
    // A fixed folder cleared at each start would let two runs delete each other's.
    absent: ["rmSync("],
  },
  {
    // The session; Claude's --version is claudeQuery's; git and Copilot's read are isolation.mjs's.
    file: ".capture/reply-surrogates/drive.mjs",
    starts: 1,
    builds: [
      "claudeLaunch(root, home, { drop: [...SURROGATE_DROP] }),",
      "surrogateSettings({ harness: HARNESS, root, home, baseUrl }),",
      'return claudeQuery(BIN, ["--version"], { parent: SCRATCH, prefix: "hkn-surrogate-version-", drop: [...SURROGATE_DROP] });',
    ],
  },
  {
    // The version and help reads' one start, in the query's own launch.
    file: ".capture/claude-launch.mjs",
    starts: 1,
    raw: /(?<![\w.$])exec\s*\(/g,
    builds: ["env: launchedEnvironment(launch, work)"],
  },
];

describe.each(RUNNERS)("$file's starts", ({ file, starts, builds, raw, other, absent = [] }) => {
  const source = readFileSync(fileURLToPath(new URL(`../${file}`, import.meta.url)), "utf8");
  const code = source.split("\n").filter((line) => !/^\s*(?:\/\/|\*|\/\*)/.test(line));

  it("each carry an environment from a checked launch or the tool environment", () => {
    const found = rawStarts(source, raw);
    expect(found).toHaveLength(starts);
    for (const call of found.filter((start) => other === undefined || !other.test(start))) {
      expect(call).toMatch(CHECKED_ENV);
      expect(call.replaceAll(/launchedEnvironment\([^)]*\)/g, "")).not.toMatch(BARE);
    }
    for (const line of builds) expect(source).toContain(line);
    for (const line of absent) expect(source).not.toContain(line);
  });

  it("build each start's environment at the start, never once for several", () => {
    const bindings = code.filter((line) => /^\s*(?:(?:const|let) )?env = /.test(line));
    for (const line of bindings) {
      expect(line, line.trim()).toMatch(/= launchedEnvironment\(/);
      expect(line, line.trim()).toMatch(/^\s+/);
    }
    const environment = source.indexOf("function environment(");
    // Returned directly, or as reply-surrogates' Claude branch beside its Copilot one.
    if (environment !== -1)
      expect(balanced(source, source.indexOf("{", environment))).toMatch(/(?:return|:) launchedEnvironment\(/);
  });

  it("hand this process's environment itself to nothing but launchedEnvironment", () => {
    expect(code.filter((line) => BARE.test(line) && !/launchedEnvironment\(/.test(line))).toEqual([]);
  });
});
