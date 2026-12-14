// The Codex capture runners that start Codex in a launch of their own run
// folder (scripts/isolated-launch.mjs), each start checked by
// launchedEnvironment as it starts. First, each runner's launch builder,
// called on a planted host environment: what a launch removes is gone, in
// every spelling on Windows, CODEX_HOME is the runner's, and a start outside
// the run folder (or, for the paid comparison, outside its own arm) is
// refused. Then the version and help reads (codex-query.mjs), at a real child
// boundary: the CODEX_HOME they name exists when Codex starts. Then a folder
// swapped for a junction between two starts. Last, each runner's source: every
// start of Codex, git or a system tool builds its environment from a checked
// launch for that start, or the tool environment, never this process's. Every
// value here is a placeholder; no harness runs.
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, describe, expect, it } from "vitest";

import { approvalLaunch } from "../.capture/codex-hook-ask/approval-environment.mjs";
import {
  MCP_PROBE_DROP as PLUGIN_DROP,
  pluginProbeLaunch,
  PROBE_SETTINGS,
} from "../.capture/codex-plugin-mcp-environment/environment.mjs";
import { MCP_PROBE_DROP as PROJECT_DROP, projectProbeLaunch } from "../.capture/codex-project-mcp/environment.mjs";
import { codexQuery } from "../.capture/codex-query.mjs";
import { replyLaunch, replySettings } from "../.capture/codex-reply-acceptance/environment.mjs";
import { compareLaunch, controlLaunch, withTemporaryLogin } from "../.capture/skill-directory/environment.mjs";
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
/** Names that merely contain ANTHROPIC, OPENAI or CODEX_HOME: the MCP probes' older filter removed them, the shared prefixes do not. */
const CONTAINING = {
  Custom_OpenAI_Headers: "placeholder",
  my_anthropic_proxy: "http://placeholder",
  Old_Codex_Home_Backup: "/account/.codex-old",
};
const LOCATOR = "CLAUDE_CODE_GIT_BASH_PATH";
const host = {
  Path: "C:\\Windows",
  HKN_SYNTHETIC: "kept",
  [LOCATOR]: "C:\\Git\\bin\\bash.exe",
  ...PLANTED,
  ...CONTAINING,
};

/** Names a launch sets itself, once, in place of every inherited spelling. */
const SET_BY_LAUNCH = ["CODEX_HOME", "XDG_CONFIG_HOME"];

/**
 * Each runner's launch for a run folder `root`, the folder its starts run in,
 * what it sets over the launch, and what it keeps of the planted host.
 */
const BUILDERS = [
  [
    "exec-approval",
    (root) => approvalLaunch(root, join(root, "home")),
    (root) => join(root, "project"),
    {},
    { locator: false },
  ],
  [
    "codex-plugin-mcp-environment",
    (root) => pluginProbeLaunch(root, join(root, "home")),
    (root) => join(root, "project"),
    PROBE_SETTINGS,
    { locator: false, containing: false },
  ],
  [
    "codex-project-mcp",
    (root) => projectProbeLaunch(root, join(root, "home")),
    (root) => join(root, "project", "nested"),
    {},
    { locator: false, containing: false },
  ],
  [
    "codex-reply-acceptance",
    (root) => replyLaunch(root, join(root, "home")),
    (root) => join(root, "project"),
    replySettings({ log: "/scratch/probe.jsonl", spec: "/scratch/spec.json" }),
    { locator: true },
  ],
  [
    "skill-directory compare",
    (root) => compareLaunch(root, "run-01"),
    (root) => join(root, "run-01", "project"),
    {},
    { locator: false, hkn: false },
  ],
  [
    "skill-directory control",
    (root) => controlLaunch(root, join(root, "home")),
    (root) => join(root, "project"),
    {},
    { locator: false },
  ],
];

describe.each(BUILDERS)("%s's launch", (name, build, projectOf, settings, keeps) => {
  const root = tempDir("hkn-codex-runner-launch-");
  const project = projectOf(root);
  mkdirSync(project, { recursive: true });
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
    expect(env["HKN_SYNTHETIC"]).toBe(keeps.hkn === false ? undefined : "kept");
  });

  it("keeps Claude Code's Git Bash locator where the runner always kept it", () => {
    expect(env[LOCATOR]).toBe(keeps.locator ? "C:\\Git\\bin\\bash.exe" : undefined);
  });

  if (keeps.containing === false)
    it("drops any name that contains ANTHROPIC, OPENAI or CODEX_HOME, in any case, as the probe always did", () => {
      for (const planted of Object.keys(CONTAINING)) expect(spelled(planted), planted).toEqual([]);
    });

  it("refuses a start outside the run folder", () => {
    const outside = tempDir("hkn-codex-runner-outside-");
    expect(() => launchedEnvironment(launch, outside, settings, host)).toThrow(/is not inside the scratch folder/);
  });
});

describe("the MCP probes' own filter", () => {
  it("is the same in both probes, and matches by containment in any case", () => {
    expect(PLUGIN_DROP.source).toBe(PROJECT_DROP.source);
    for (const name of Object.keys(CONTAINING)) expect(PLUGIN_DROP.test(name), name).toBe(true);
  });
});

describe("the paid comparison's arms", () => {
  // The comparison copies a Codex login into each arm's CODEX_HOME: one arm's
  // launch never reaches another arm's folders.
  it("refuse a start in another arm's folder, and a CODEX_HOME there", () => {
    const root = tempDir("hkn-codex-compare-arms-");
    for (const arm of ["run-01", "run-02"]) mkdirSync(join(root, arm, "project"), { recursive: true });
    const first = compareLaunch(root, "run-01");
    expect(() => launchedEnvironment(first, join(root, "run-01", "project"), {}, host)).not.toThrow();
    expect(() => launchedEnvironment(first, join(root, "run-02", "project"), {}, host)).toThrow(
      /is not inside the scratch folder/,
    );
    expect(() => launchedEnvironment(first, join(root, "project"), {}, host)).toThrow(
      /is not inside the scratch folder/,
    );
    const crossed = compareLaunch(root, "run-01", join(root, "run-02", "codex-home"));
    expect(() => launchedEnvironment(crossed, join(root, "run-01", "project"), {}, host)).toThrow(
      /CODEX_HOME=.* is not inside the scratch folder/,
    );
  });
});

/** A junction (a directory link elsewhere) at `path` to `target`, or a skip where this host cannot make one. */
const linkOrSkip = (context, target, path) => {
  try {
    symlinkSync(target, path, process.platform === "win32" ? "junction" : "dir");
  } catch (error) {
    if (!["EPERM", "EACCES", "ENOTSUP", "ENOSYS"].includes(error?.code)) throw error;
    context.skip(`this host cannot create a link: ${error.code}`);
  }
};

describe("a redirected arm", () => {
  it("is refused, though everything inside it resolves inside it", (context) => {
    const root = tempDir("hkn-codex-compare-redirected-");
    const elsewhere = tempDir("hkn-codex-compare-elsewhere-");
    mkdirSync(join(elsewhere, "project"));
    linkOrSkip(context, elsewhere, join(root, "run-01"));
    expect(() => compareLaunch(root, "run-01")).toThrow(/the arm folder .* is a link or junction/);
    // An arm named outside the comparison root, and a root that is not canonical, are refused too.
    expect(() => compareLaunch(elsewhere, "../x")).toThrow();
    // A comparison root reached through a junction is not its canonical path.
    const alias = join(tempDir("hkn-codex-compare-alias-"), "root");
    linkOrSkip(context, root, alias);
    expect(() => compareLaunch(alias, "run-02")).toThrow(/is not canonical/);
  });
});

describe("the temporary login (withTemporaryLogin)", () => {
  /** A comparison root with one arm, a login to copy, and an outside folder holding a login of its own. */
  const setup = () => {
    const root = tempDir("hkn-codex-login-");
    const login = join(tempDir("hkn-codex-login-source-"), "auth.json");
    writeFileSync(login, "TEMPORARY");
    const external = tempDir("hkn-codex-login-external-");
    writeFileSync(join(external, "auth.json"), "EXTERNAL");
    const launch = compareLaunch(root, "run-01");
    const home = join(root, "run-01", "codex-home");
    return { root, login, external, launch, home };
  };

  it("copies the login into the arm's home for the session, then removes that copy only", async () => {
    const { login, launch, home } = setup();
    mkdirSync(home, { recursive: true });
    const seen = await withTemporaryLogin(launch, login, home, async () =>
      readFileSync(join(home, "auth.json"), "utf8"),
    );
    expect(seen).toBe("TEMPORARY");
    expect(existsSync(join(home, "auth.json"))).toBe(false);
    expect(readFileSync(login, "utf8")).toBe("TEMPORARY");
  });

  it("never replaces a login already in the home, and does not start the session", async () => {
    const { login, launch, home } = setup();
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, "auth.json"), "PREEXISTING");
    let used = false;
    await expect(withTemporaryLogin(launch, login, home, async () => (used = true))).rejects.toThrow(
      /a login is already there/,
    );
    expect(used).toBe(false);
    expect(readFileSync(join(home, "auth.json"), "utf8")).toBe("PREEXISTING");
  });

  it("removes nothing when the home points at another directory inside the same arm", async (context) => {
    const { root, login, launch, home } = setup();
    mkdirSync(home, { recursive: true });
    const other = join(root, "run-01", "other-home");
    mkdirSync(other);
    writeFileSync(join(other, "auth.json"), "OTHER");
    await expect(
      withTemporaryLogin(launch, login, home, async () => {
        // Inside the arm still, but not the directory the login was copied to.
        renameSync(home, join(root, "run-01", "moved-home"));
        linkOrSkip(context, other, home);
      }),
    ).rejects.toThrow(/the temporary login made at .* was left in place/);
    expect(readFileSync(join(other, "auth.json"), "utf8")).toBe("OTHER");
    // The copy this call made is where it was made, reported rather than chased.
    expect(readFileSync(join(root, "run-01", "moved-home", "auth.json"), "utf8")).toBe("TEMPORARY");
  });

  it("refuses a home redirected outside the arm, and leaves the login there intact", async (context) => {
    const { external, launch, home } = setup();
    mkdirSync(join(home, ".."), { recursive: true });
    linkOrSkip(context, external, home);
    let used = false;
    await expect(
      withTemporaryLogin(launch, join(external, "auth.json"), home, async () => (used = true)),
    ).rejects.toThrow(/is not inside the scratch folder/);
    expect(used).toBe(false);
    expect(readFileSync(join(external, "auth.json"), "utf8")).toBe("EXTERNAL");
  });

  it("removes nothing through a home redirected during the session", async (context) => {
    const { root, login, external, launch, home } = setup();
    mkdirSync(home, { recursive: true });
    await expect(
      withTemporaryLogin(launch, login, home, async () => {
        // The session's home is moved away and replaced by a junction to the outside login.
        renameSync(home, join(root, "run-01", "moved-home"));
        linkOrSkip(context, external, home);
      }),
    ).rejects.toThrow(/is not inside the scratch folder/);
    expect(readFileSync(join(external, "auth.json"), "utf8")).toBe("EXTERNAL");
  });

  it("removes nothing through an arm redirected during the session", async (context) => {
    const { root, login, external, launch, home } = setup();
    mkdirSync(home, { recursive: true });
    mkdirSync(join(external, "codex-home"));
    writeFileSync(join(external, "codex-home", "auth.json"), "EXTERNAL");
    await expect(
      withTemporaryLogin(launch, login, home, async () => {
        // The whole arm is moved away and replaced by a junction to an outside folder with a login of its own.
        renameSync(join(root, "run-01"), join(root, "moved-arm"));
        linkOrSkip(context, external, join(root, "run-01"));
      }),
    ).rejects.toThrow(/the arm folder .* is a link or junction/);
    expect(readFileSync(join(external, "codex-home", "auth.json"), "utf8")).toBe("EXTERNAL");
  });
});

describe("a version or help read (codexQuery)", () => {
  it("starts Codex with its CODEX_HOME already made, in its own work folder", () => {
    const parent = tempDir("hkn-codex-query-");
    // A stand-in at the child boundary: a real process that reports what it
    // finds on disk as it starts.
    const seen = JSON.parse(
      codexQuery("codex", ["--version"], {
        parent,
        prefix: "query-",
        launchOf: approvalLaunch,
        exec: (bin, args, options) =>
          execFileSync(
            process.execPath,
            [
              "-e",
              'const fs = require("node:fs"); process.stdout.write(JSON.stringify({ home: process.env.CODEX_HOME, homeIsFolder: fs.existsSync(process.env.CODEX_HOME) && fs.statSync(process.env.CODEX_HOME).isDirectory(), cwd: process.cwd() }))',
            ],
            options,
          ),
      }),
    );
    const root = dirname(seen.home);
    expect(dirname(root)).toBe(parent);
    expect(seen).toEqual({ home: join(root, "codex-home"), homeIsFolder: true, cwd: join(root, "work") });
  });
});

describe("a case folder changed between two starts", () => {
  it("is refused at the second start: each start checks its own launch", (context) => {
    const root = tempDir("hkn-codex-swapped-");
    const outside = tempDir("hkn-codex-swapped-outside-");
    const project = join(root, "project");
    mkdirSync(project);
    const launch = projectProbeLaunch(root, join(root, "home"));
    expect(() => launchedEnvironment(launch, project, {}, host)).not.toThrow();
    rmSync(project, { recursive: true });
    try {
      symlinkSync(outside, project, process.platform === "win32" ? "junction" : "dir");
    } catch (error) {
      if (!["EPERM", "EACCES", "ENOTSUP", "ENOSYS"].includes(error?.code)) throw error;
      context.skip(`this host cannot create a link: ${error.code}`);
    }
    expect(() => launchedEnvironment(launch, project, {}, host)).toThrow(/is not inside the scratch folder/);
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

/** An environment a start may carry: built for it from a checked launch, a name bound to one in the start's own function, or the tool environment. */
const CHECKED_ENV =
  /env: (?:launchedEnvironment\(|toolEnvironment\(\)|environment\(|probeEnvironment\()|[{,] env ?[,}]/;
/** This process's environment itself, not one of its variables. */
const BARE = /process\.env(?![\w$.[])/;

/**
 * Each runner: how many raw starts it has, and the lines that build each
 * start's environment from launchedEnvironment at that start. A start with any
 * other environment, or none, fails; so does an environment bound once at the
 * top of the file and reused across starts.
 */
const RUNNERS = [
  {
    // git init and the exec case; the --version read is codexQuery's.
    file: ".capture/codex-hook-ask/exec-approval.mjs",
    starts: 2,
    builds: ['const version = codexQuery(bin, ["--version"], {'],
  },
  {
    // where, git init, the exec session, two pty.spawn branches; --version and --help are codexQuery's.
    file: ".capture/codex-session-start/drive.mjs",
    starts: 5,
    builds: ["return launchedEnvironment(scratch.launch, scratch.project, {", "keep: [GIT_BASH_LOCATOR]"],
  },
  {
    file: ".capture/interrupt/codex-pty.mjs",
    starts: 2,
    builds: [
      "return launchedEnvironment(scratch.launch, scratch.project, { HKN_CAPTURE_DIR: scratch.captureDir }, process.env, WORK_ROOT);",
      "const WORK_ROOT = SCRATCH;",
      "keep: [GIT_BASH_LOCATOR]",
    ],
  },
  {
    file: ".capture/codex-plugin-mcp-environment/probe.mjs",
    starts: 7,
    builds: ["const probeEnvironment = (cwd) => launchedEnvironment(launch, cwd, PROBE_SETTINGS);"],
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
    builds: ["env: launchedEnvironment(launch, nested, SETTINGS)", "env: launchedEnvironment(launch, project)"],
  },
  {
    file: ".capture/skill-directory/compare-codex-paths.mjs",
    starts: 1,
    // run(command, args, cwd, launch, settings) starts Codex, git and bash, building the environment there.
    builds: [
      "env: launchedEnvironment(launch, cwd, settings)",
      "const session = await withTemporaryLogin(launch, authSource, home, () =>",
      "  assertArm(launch.arm.root, launch.arm.state);\n  return new Promise(",
    ],
    helper: /^run\([^,]+, .*, (?:versionLaunch|launch)(?:, traced)?\)$/,
    // A read of PATH alone, which the probe puts Git Bash in front of.
    exempt: ['PATH: `${bashDirectory};${readSetting(process.env, "PATH") ?? ""}`,'],
  },
  {
    file: ".capture/skill-directory/control-codex-execution.mjs",
    starts: 1,
    builds: ["env: launchedEnvironment(launch, project, SETTINGS)"],
  },
  {
    file: ".capture/harness-playback/codex-account-skills.mjs",
    starts: 2,
    builds: ["const env = launchedEnvironment(launch, project);"],
  },
  {
    // git init and the reply case; the --version read is codexQuery's.
    file: ".capture/codex-reply-acceptance/drive.mjs",
    starts: 2,
    builds: ["return launchedEnvironment(scratch.launch, scratch.project, replySettings(scratch));"],
  },
  {
    // The version and help reads' one start, in the query's own launch.
    file: ".capture/codex-query.mjs",
    starts: 1,
    builds: ["env: launchedEnvironment(launch, work)"],
    reports: false,
    // Its start is the injected `exec` (execFileSync unless a test stands in).
    raw: /(?<![\w.$])exec\s*\(/g,
  },
];

describe.each(RUNNERS)("$file's starts", ({ file, starts, builds, helper, exempt, reports = true, raw }) => {
  const source = readFileSync(fileURLToPath(new URL(`../${file}`, import.meta.url)), "utf8");
  const code = source.split("\n").filter((line) => !/^\s*(?:\/\/|\*|\/\*)/.test(line));

  it("each carry an environment from a checked launch or the tool environment", () => {
    const found = rawStarts(source, raw);
    expect(found).toHaveLength(starts);
    for (const call of found) {
      expect(call).toMatch(CHECKED_ENV);
      expect(call.replaceAll(/launchedEnvironment\([^)]*\)/g, "")).not.toMatch(BARE);
    }
    for (const line of builds) expect(source).toContain(line);
  });

  it("build each start's environment at the start, never once for several", () => {
    const bindings = code.filter((line) => /^\s*(?:(?:const|let) )?(?:env|versionEnv) = /.test(line));
    for (const line of bindings) {
      expect(line, line.trim()).toMatch(/= launchedEnvironment\(/);
      // Bound inside the function that starts the child, not at the top of the file.
      expect(line, line.trim()).toMatch(/^\s+/);
    }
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

  if (reports)
    it("report what the launch cannot redirect", () => {
      expect(source).toMatch(/reportProfileLimit\("codex", /);
    });

  if (helper !== undefined)
    it("pass a launch to every call of the runner's own start helper", () => {
      const calls = [...source.matchAll(/(?<![\w.$])run\(/g)].map((match) =>
        source.slice(match.index, match.index + balanced(source, match.index + 3).length + 3).replace(/\s+/g, " "),
      );
      const uses = calls.filter((call) => !/^run\(command\b/.test(call));
      expect(uses.length).toBeGreaterThan(0);
      for (const call of uses) expect(call).toMatch(helper);
    });
});
