// The shared launch builder (scripts/isolated-launch.mjs) as the lanes, the
// drift driver and the capture runners use it: caseLaunch, caseEnvironment and
// assertCaseLaunch. The #352 runner's forms of the same checks are pinned in
// capture-conventions.test.mjs.
import { Buffer } from "node:buffer";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { pathToFileURL } from "node:url";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  assertCaseLaunch,
  assertScratchInstall,
  caseEnvironment,
  caseLaunch,
  launchedEnvironment,
  npmCache,
  npmGlobalModules,
  RECORD_LOCATIONS,
  runnerEnvironment,
} from "./isolated-launch.mjs";

const made = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const tempDir = (prefix) => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  made.push(dir);
  return dir;
};

/**
 * Every strip rule a runner used before it moved to the shared launch, as
 * master or this branch's earlier rounds had it, with names each rule removed.
 * The launch must remove every one of them: moving to the shared list may add
 * removals, never drop one.
 */
const REPLACED_RULES = [
  // .capture/opencode-disabled-mcp/drive.mjs (master): isolatedEnv.
  ["opencode-disabled-mcp", "/^OPENCODE/", ["OPENCODE", "OPENCODE_CONFIG", "OPENCODE2_BINARY", "OPENCODEX"]],
  [
    "opencode-disabled-mcp",
    "/API_KEY|AUTH_TOKEN|SECRET|TOKEN/",
    ["EXA_API_KEY", "GH_AUTH_TOKEN", "MY_SECRET", "GITHUB_TOKEN"],
  ],
  ["opencode-disabled-mcp", '"AI_PAT"', ["AI_PAT"]],
  ["opencode-disabled-mcp", '"EXA_API_KEY"', ["EXA_API_KEY"]],
  ["opencode-disabled-mcp", '"STRIPE_DEV_SECRET_KEY"', ["STRIPE_DEV_SECRET_KEY"]],
  // .capture/opencode-v2/drive.mjs and the v2 effect drives (master).
  [
    "opencode-v2 drive, v2 effect drives",
    "/API_KEY|AUTH_TOKEN|SECRET|TOKEN|OPENCODE/",
    ["X_API_KEY", "MY_TOKEN", "OPENCODE_PID", "MY_OPENCODE_DIR"],
  ],
  // .capture/claude-hook-surface/common.mjs cleanEnv (master).
  [
    "claude-hook-surface",
    '"CLAUDECODE", "AI_AGENT", "TRACEPARENT", CLAUDE_*',
    ["CLAUDECODE", "AI_AGENT", "TRACEPARENT", "CLAUDE_CODE_ENTRYPOINT"],
  ],
  [
    "claude-hook-surface",
    "/^(?:ANTHROPIC|OPENAI|OPENROUTER|AZURE_OPENAI|AWS|GOOGLE_APPLICATION|HARNESS_LLM)_/",
    [
      "ANTHROPIC_BASE_URL",
      "OPENAI_BASE_URL",
      "OPENROUTER_BASE_URL",
      "AZURE_OPENAI_ENDPOINT",
      "AWS_REGION",
      "GOOGLE_APPLICATION_NAME",
      "HARNESS_LLM_MODEL",
    ],
  ],
  // .capture/skill-invocation/drive.mjs and permission-preservation.mjs (master).
  [
    "skill-invocation, permission-preservation",
    "OPENCODE_CONFIG*, OPENCODE_BINARY, CLAUDE_CODE_OAUTH_TOKEN*, ANTHROPIC_BASE_URL, OPENAI_BASE_URL",
    [
      "OPENCODE_CONFIG",
      "OPENCODE_CONFIG_CONTENT",
      "OPENCODE_CONFIG_DIR",
      "OPENCODE_BINARY",
      "CLAUDE_CODE_OAUTH_TOKEN",
      "CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR",
      "ANTHROPIC_BASE_URL",
      "OPENAI_BASE_URL",
    ],
  ],
  // .capture/opencode-notice/drive.mjs (master): deleteClaudeNames(..., [/^OPENCODE/, "AI_AGENT"]).
  ["opencode-notice", '/^CLAUDE/, /^OPENCODE/, "AI_AGENT"', ["CLAUDEX", "CLAUDE_PID", "OPENCODEX", "AI_AGENT"]],
  // .capture/opencode-permission/run-capture.mjs and the serve lane (master).
  [
    "opencode-permission, serve lane",
    '"OPENCODE", "OPENCODE_PID", "OPENCODE_BINARY", "OPENCODE_CONFIG_CONTENT"',
    ["OPENCODE", "OPENCODE_PID", "OPENCODE_BINARY", "OPENCODE_CONFIG_CONTENT"],
  ],
  // withoutCredentials(): the driver's CREDENTIAL_NAMES, and the lane's own list (master).
  [
    "drift driver, lanes, dispose, turn-fields, skill-directory, shell-dialects",
    "withoutCredentials()",
    [
      "ANTHROPIC_API_KEY",
      "ANTHROPIC_AUTH_TOKEN",
      "AWS_ACCESS_KEY_ID",
      "AWS_SECRET_ACCESS_KEY",
      "AWS_SESSION_TOKEN",
      "AZURE_OPENAI_API_KEY",
      "CLAUDE_CODE_USE_BEDROCK",
      "CLAUDE_CODE_USE_FOUNDRY",
      "CLAUDE_CODE_USE_VERTEX",
      "GOOGLE_APPLICATION_CREDENTIALS",
      "OPENAI_API_KEY",
      "OPENROUTER_API_KEY",
      "HARNESS_LLM_API_KEY",
    ],
  ],
  // The lanes' withoutClaudeSession (master) and this branch's earlier withoutOpenCodeHostConfig.
  [
    "pty lanes",
    'withoutClaudeSession: "CLAUDECODE", "AI_AGENT", "TRACEPARENT", /^CLAUDE_/',
    ["CLAUDECODE", "AI_AGENT", "TRACEPARENT", "CLAUDE_CODE_SESSION_ID"],
  ],
  [
    "OpenCode lanes, earlier rounds",
    "withoutOpenCodeHostConfig: /^OPENCODE/",
    ["OPENCODE", "OPENCODE_SESSION_ID", "OPENCODE2_HOME"],
  ],
  // .capture/pi/run-capture.mjs (master): /^PI_/ and the probe's own names, which it then set.
  [
    "pi run-capture",
    '/^PI_/, "HKN_CAPTURE_DIR", "HKN_PI_PROBE"',
    ["PI_CODING_AGENT_DIR", "PI_OFFLINE", "HKN_CAPTURE_DIR"],
  ],
  // .capture/codex-model-request/runner.mjs (#352, master): CREDENTIALS, INHERITED_FAMILIES, STRIPPED.
  [
    "codex-model-request (#352)",
    "/API_KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|ACCESS_KEY/i",
    ["X_API_KEY", "MY_TOKEN", "DB_PASSWORD", "AWS_ACCESS_KEY", "MY_CREDENTIAL"],
  ],
  [
    "codex-model-request (#352)",
    "INHERITED_FAMILIES",
    [
      "GIT_DIR",
      "NODE_OPTIONS",
      "https_proxy",
      "AWS_PROFILE",
      "GOOGLE_CLOUD_PROJECT",
      "CLOUDSDK_CONFIG",
      "AZURE_CONFIG_DIR",
      "OTEL_EXPORTER_OTLP_HEADERS",
      "XDG_RUNTIME_DIR",
    ],
  ],
  [
    "codex-model-request (#352)",
    "STRIPPED",
    [
      "COPILOT_HOME",
      "ANTHROPIC_MODEL",
      "CLAUDE_CONFIG_DIR",
      "OPENAI_ORG",
      "OPENCODE_CONFIG",
      "PI_HOME",
      "CODEX_HOME",
      "AI_AGENT",
      "HARNESS_LLM_MODEL",
    ],
  ],
];

describe("the rules the shared launch replaced", () => {
  it.each(
    REPLACED_RULES.flatMap(([runner, rule, names]) =>
      ["win32", "linux"].map((platform) => [runner, rule, names, platform]),
    ),
  )("%s: %s is still removed on %s", (_runner, _rule, names, platform) => {
    const scratch = tempDir("hooknostic-launch-replaced-");
    const launch = caseLaunch({ scratch, caseRoot: join(scratch, "case"), platform });
    // Every name as written, and on Windows in two other spellings as well.
    const spellings = names.flatMap((name) =>
      platform === "win32" ? [name, name.toLowerCase(), name[0] + name.slice(1).toLowerCase()] : [name],
    );
    const inherited = Object.fromEntries(spellings.map((name) => [name, "inherited"]));
    const { env } = caseEnvironment(launch, {}, { PATH: "/bin", ...inherited });
    expect(Object.keys(env).filter((name) => spellings.includes(name))).toEqual([]);
  });

  it("gives a child no AI_PAT in any spelling", () => {
    const scratch = tempDir("hooknostic-launch-ai-pat-");
    const launch = caseLaunch({ scratch, caseRoot: join(scratch, "case") });
    const work = join(scratch, "case", "home");
    for (const spelling of ["AI_PAT", "ai_pat", "Ai_Pat"]) {
      const { env, expected } = caseEnvironment(launch, {}, { ...process.env, [spelling]: "hooknostic-synthetic-pat" });
      assertCaseLaunch(launch, work, env, expected);
      // What the child itself reads: only whether such a name is there.
      const seen = execFileSync(
        process.execPath,
        [
          "-e",
          "process.stdout.write(String(Object.keys(process.env).some((name) => name.toUpperCase() === 'AI_PAT')))",
        ],
        { cwd: work, env, encoding: "utf8" },
      );
      expect(seen, spelling).toBe("false");
    }
  });
});

describe("a case launch", () => {
  it.each(["win32", "linux"])(
    "removes every inherited record location on %s, in any spelling a child reads",
    (platform) => {
      const scratch = tempDir("hooknostic-launch-records-");
      const launch = caseLaunch({ scratch, caseRoot: join(scratch, "case"), platform });
      const inherited = {
        PATH: "/bin",
        HKN_CAPTURE_ROOT: "/elsewhere",
        HKN_PLAYBACK_ARTIFACT_DIR: "/elsewhere",
        HKN_CAPTURE_DIR: "/elsewhere",
        HKN_MODEL_ID: "hooknostic-playback",
        ...(platform === "win32" ? { hkn_capture_root: "/elsewhere" } : {}),
      };
      const { env } = caseEnvironment(launch, {}, inherited);
      for (const name of [...RECORD_LOCATIONS, "hkn_capture_root"]) expect(env[name], name).toBeUndefined();
      // The repository's other settings stay.
      expect(env["HKN_MODEL_ID"]).toBe("hooknostic-playback");
    },
  );

  it("sets a record location the launch names itself, once", () => {
    const scratch = tempDir("hooknostic-launch-own-record-");
    const launch = caseLaunch({ scratch, caseRoot: join(scratch, "case"), platform: "win32" });
    const records = join(scratch, "records");
    const { env, expected } = caseEnvironment(launch, { HKN_CAPTURE_DIR: records }, { Hkn_Capture_Dir: "/elsewhere" });
    expect(Object.keys(env).filter((name) => name.toUpperCase() === "HKN_CAPTURE_DIR")).toEqual(["HKN_CAPTURE_DIR"]);
    expect(env["HKN_CAPTURE_DIR"]).toBe(records);
    expect(() => assertCaseLaunch(launch, join(scratch, "case", "home"), env, expected)).not.toThrow();
  });

  it("refuses a child that inherits a record location the launch did not set", () => {
    const scratch = tempDir("hooknostic-launch-record-check-");
    const launch = caseLaunch({ scratch, caseRoot: join(scratch, "case") });
    const { env, expected } = caseEnvironment(launch, {}, { PATH: "/bin" });
    expect(() =>
      assertCaseLaunch(launch, join(scratch, "case", "home"), { ...env, HKN_CAPTURE_ROOT: "/elsewhere" }, expected),
    ).toThrow(/HKN_CAPTURE_ROOT is inherited/);
  });

  it("keeps a harness setting a caller names, never a credential", () => {
    const scratch = tempDir("hooknostic-launch-keep-");
    const launch = caseLaunch({
      scratch,
      caseRoot: join(scratch, "case"),
      keep: ["CLAUDE_CODE_SHELL", "ANTHROPIC_API_KEY"],
    });
    const { env } = caseEnvironment(
      launch,
      {},
      {
        CLAUDE_CODE_SHELL: "/usr/bin/zsh",
        CLAUDE_CODE_SESSION_ID: "outer",
        ANTHROPIC_API_KEY: "sk-ant-outer",
      },
    );
    expect(env["CLAUDE_CODE_SHELL"]).toBe("/usr/bin/zsh");
    expect(env["CLAUDE_CODE_SESSION_ID"]).toBeUndefined();
    expect(env["ANTHROPIC_API_KEY"]).toBeUndefined();
  });

  it("names every home inside the case, and a prepared folder where it is", () => {
    const scratch = tempDir("hooknostic-launch-prepared-");
    const prepared = tempDir("hooknostic-launch-prepared-config-");
    const launch = caseLaunch({
      scratch,
      caseRoot: join(scratch, "case"),
      own: { CODEX_HOME: "codex-home" },
      set: { CLAUDE_CONFIG_DIR: prepared },
      roots: [prepared],
      platform: "win32",
    });
    const { env, expected } = caseEnvironment(launch, {}, { PATH: "/bin", CODEX_HOME: "/account/.codex" });
    expect(env["CODEX_HOME"]).toBe(join(scratch, "case", "codex-home"));
    expect(env["CLAUDE_CONFIG_DIR"]).toBe(prepared);
    expect(env["HOMEPATH"]).toBe(join(scratch, "case", "home").slice(2));
    expect(env["NODE_V8_COVERAGE"]).toBe("");
    expect(() => assertCaseLaunch(launch, join(scratch, "case", "home"), env, expected)).not.toThrow();
    // The same prepared folder, not allowed by the launch, is refused.
    const strict = caseLaunch({ scratch, caseRoot: join(scratch, "strict"), set: { CLAUDE_CONFIG_DIR: prepared } });
    const built = caseEnvironment(strict, {}, { PATH: "/bin" });
    expect(() => assertCaseLaunch(strict, join(scratch, "strict", "home"), built.env, built.expected)).toThrow(
      /CLAUDE_CONFIG_DIR=.* is not inside the scratch folder/,
    );
  });

  it("gives a child its own temporary folder under every name a platform reads", () => {
    const scratch = tempDir("hooknostic-launch-tmp-");
    const outside = tempDir("hooknostic-launch-account-tmp-");
    const launch = caseLaunch({ scratch, caseRoot: join(scratch, "case") });
    const inherited = { ...process.env, TMPDIR: outside, TEMP: outside, TMP: outside };
    const { env, expected } = caseEnvironment(launch, {}, inherited);
    const work = join(scratch, "case", "home");
    assertCaseLaunch(launch, work, env, expected);
    // What the child itself sees: only these names and os.tmpdir() are printed.
    const seen = JSON.parse(
      execFileSync(
        process.execPath,
        [
          "-e",
          "const os = require('node:os'); process.stdout.write(JSON.stringify({ TMPDIR: process.env.TMPDIR, TEMP: process.env.TEMP, TMP: process.env.TMP, tmpdir: os.tmpdir() }))",
        ],
        { cwd: work, env, encoding: "utf8" },
      ),
    );
    const own = join(scratch, "case", "tmp");
    expect(seen).toEqual({ TMPDIR: own, TEMP: own, TMP: own, tmpdir: own });
  });

  it("refuses a child that inherits a temporary folder outside the case", () => {
    const scratch = tempDir("hooknostic-launch-tmp-check-");
    const launch = caseLaunch({ scratch, caseRoot: join(scratch, "case") });
    const { env, expected } = caseEnvironment(launch, {}, { PATH: "/bin" });
    expect(() =>
      assertCaseLaunch(launch, join(scratch, "case", "home"), { ...env, TMPDIR: tmpdir() }, expected),
    ).toThrow(/TMPDIR/);
  });

  it("builds one start's environment with launchedEnvironment, and refuses a start it cannot check", () => {
    const scratch = tempDir("hooknostic-launch-start-");
    const outside = tempDir("hooknostic-launch-start-outside-");
    const launch = caseLaunch({
      scratch,
      caseRoot: join(scratch, "case"),
      set: { CODEX_HOME: join(scratch, "codex") },
    });
    const project = join(scratch, "project");
    const inherited = { PATH: "/bin", OPENAI_API_KEY: "sk-outer", CODEX_HOME: "/account/.codex", AI_AGENT: "outer" };
    const env = launchedEnvironment(launch, project, { HKN_PROBE_LOG: join(scratch, "log") }, inherited);
    expect(env).toEqual(caseEnvironment(launch, { HKN_PROBE_LOG: join(scratch, "log") }, inherited).env);
    expect(env["CODEX_HOME"]).toBe(join(scratch, "codex"));
    for (const name of ["OPENAI_API_KEY", "AI_AGENT"]) expect(env[name], name).toBeUndefined();
    // A start outside the case, or with no working folder, is refused.
    expect(() => launchedEnvironment(launch, outside, {}, inherited)).toThrow(/is not inside the scratch folder/);
    expect(() => launchedEnvironment(launch, undefined, {}, inherited)).toThrow(/needs a working folder/);
    // A named work root admits it.
    expect(() => launchedEnvironment(launch, outside, {}, inherited, outside)).not.toThrow();
    // An extra home value outside the case is refused, as a launch's own would be.
    expect(() => launchedEnvironment(launch, project, { HOME: outside }, inherited)).toThrow(/HOME=/);
  });

  it("refuses a working folder outside the case unless the caller names it", () => {
    const scratch = tempDir("hooknostic-launch-cwd-");
    const project = tempDir("hooknostic-launch-project-");
    const launch = caseLaunch({ scratch, caseRoot: join(scratch, "case") });
    const { env, expected } = caseEnvironment(launch, {}, { PATH: "/bin" });
    expect(() => assertCaseLaunch(launch, project, env, expected)).toThrow(/is not inside the scratch folder/);
    expect(() => assertCaseLaunch(launch, project, env, expected, project)).not.toThrow();
  });

  it("creates nothing through a case folder a junction or symbolic link points outside", (context) => {
    const scratch = tempDir("hooknostic-launch-link-");
    const outside = tempDir("hooknostic-launch-outside-");
    mkdirSync(join(scratch, "case"));
    try {
      symlinkSync(outside, join(scratch, "case", "home"), process.platform === "win32" ? "junction" : "dir");
    } catch (error) {
      // Only a host without links (Windows without the privilege: EPERM) skips;
      // any other error is this test's failure.
      if (!["EPERM", "EACCES", "ENOTSUP", "ENOSYS"].includes(error?.code)) throw error;
      context.skip(`this host cannot create a link: ${error.code}`);
    }
    expect(() => caseLaunch({ scratch, caseRoot: join(scratch, "case") })).toThrow(/is not inside the scratch folder/);
    expect(readdirSync(outside)).toEqual([]);
  });
});

describe("running only a build from a named scratch install", () => {
  // .capture/codex-hook-ask/drive.mjs: --bin must be the native binary inside
  // the --prefix folder it was installed into. PATH is set to the launcher's
  // folder in each case, because the rule must not depend on it.
  const PE = Buffer.from([0x4d, 0x5a, 0x90, 0x00]);
  // A global modules folder unrelated to every layout below.
  const ELSEWHERE = join(tmpdir(), "hooknostic-no-global-modules", "node_modules");
  const separator = process.platform === "win32" ? ";" : ":";
  const install = (prefix) => {
    const bin = join(prefix, "node_modules", "@openai", "codex", "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "codex.exe"), PE);
    return join(bin, "codex.exe");
  };
  const layout = () => {
    const root = tempDir("hooknostic-scratch-install-");
    // The account's install outside every PATH folder, reached from PATH by a
    // launcher shim in its own folder: the case the launcher-folder rule missed.
    const external = install(join(root, "tools", "codex"));
    const launchers = join(root, "bin");
    mkdirSync(launchers);
    writeFileSync(join(launchers, "codex.cmd"), `@"${external}" %*\r\n`);
    writeFileSync(join(launchers, "codex"), `#!/bin/sh\nexec "${external}" "$@"\n`);
    vi.stubEnv("PATH", [launchers, process.env["PATH"] ?? ""].join(separator));
    return { root, external, launchers };
  };
  afterEach(() => vi.unstubAllEnvs());

  it("refuses an install outside the prefix, whether named directly or through a link from inside it", (context) => {
    const { root, external } = layout();
    const prefix = join(root, "scratch");
    mkdirSync(join(prefix, "node_modules"), { recursive: true });
    expect(() => assertScratchInstall(external, prefix, ELSEWHERE)).toThrow(/outside the install prefix/);
    try {
      symlinkSync(
        join(root, "tools", "codex", "node_modules", "@openai"),
        join(prefix, "node_modules", "@openai"),
        process.platform === "win32" ? "junction" : "dir",
      );
    } catch (error) {
      if (!["EPERM", "EACCES", "ENOTSUP", "ENOSYS"].includes(error?.code)) throw error;
      context.skip(`this host cannot create a link: ${error.code}`);
    }
    const through = join(prefix, "node_modules", "@openai", "codex", "bin", "codex.exe");
    expect(() => assertScratchInstall(through, prefix, ELSEWHERE)).toThrow(/outside the install prefix/);
  });

  it("refuses a launcher shim inside the prefix, which could start any install", () => {
    const { root, external } = layout();
    const prefix = join(root, "scratch");
    install(prefix);
    const shim = join(prefix, "node_modules", ".bin", "codex.cmd");
    mkdirSync(join(prefix, "node_modules", ".bin"));
    writeFileSync(shim, `@"${external}" %*\r\n`);
    expect(() => assertScratchInstall(shim, prefix, ELSEWHERE)).toThrow(/not a native executable/);
  });

  it("accepts the native binary of a scratch install beneath a folder that holds a launcher", () => {
    const { launchers } = layout();
    const prefix = join(launchers, "builds", "0.175.0");
    expect(() => assertScratchInstall(install(prefix), prefix, ELSEWHERE)).not.toThrow();
  });

  it("needs absolute paths and an npm prefix folder", () => {
    const { root } = layout();
    const prefix = join(root, "scratch");
    const bin = install(prefix);
    expect(() => assertScratchInstall("codex.exe", prefix, ELSEWHERE)).toThrow(/not an absolute path/);
    expect(() => assertScratchInstall(bin, join(root, "missing"), ELSEWHERE)).toThrow(/does not exist/);
    expect(() => assertScratchInstall(bin, join(prefix, "node_modules", "@openai"), ELSEWHERE)).toThrow(
      /holds no node_modules/,
    );
    expect(() => assertScratchInstall(bin, prefix, "node_modules")).toThrow(/global modules folder .* not an absolute/);
  });

  it("refuses the account's global prefix passed as the install prefix", () => {
    const { root } = layout();
    const globalPrefix = join(root, "npm-global");
    const bin = install(globalPrefix);
    const globalModules = join(globalPrefix, "node_modules");
    expect(() => assertScratchInstall(bin, globalPrefix, globalModules)).toThrow(/global npm modules folder/);
    // A prefix inside the global tree is that tree too.
    const nested = join(globalModules, "@openai", "codex");
    mkdirSync(join(nested, "node_modules"), { recursive: true });
    const inner = join(nested, "node_modules", "codex.exe");
    writeFileSync(inner, PE);
    expect(() => assertScratchInstall(inner, nested, globalModules)).toThrow(/global npm modules folder/);
  });

  it("refuses a scratch prefix whose node_modules is a junction or link to another tree", (context) => {
    const { root } = layout();
    const other = join(root, "npm-global");
    install(other);
    const prefix = join(root, "scratch");
    mkdirSync(prefix);
    try {
      symlinkSync(
        join(other, "node_modules"),
        join(prefix, "node_modules"),
        process.platform === "win32" ? "junction" : "dir",
      );
    } catch (error) {
      if (!["EPERM", "EACCES", "ENOTSUP", "ENOSYS"].includes(error?.code)) throw error;
      context.skip(`this host cannot create a link: ${error.code}`);
    }
    const through = join(prefix, "node_modules", "@openai", "codex", "bin", "codex.exe");
    // Into a tree that is not the global one, and into the global one.
    expect(() => assertScratchInstall(through, prefix, ELSEWHERE)).toThrow(
      /outside the install prefix .*not a scratch install/,
    );
    expect(() => assertScratchInstall(through, prefix, join(other, "node_modules"))).toThrow(
      /outside the install prefix .*not a scratch install/,
    );
  });
});

describe("finding the account's global npm modules folder", () => {
  it("runs the npm beside node as `root -g`, with no shell, from a tool folder, with only the npm prefix names added", () => {
    const calls = [];
    const exec = (file, args, options) => {
      calls.push({ file, args, options });
      return `${join(tmpdir(), "npm", "node_modules")}\n`;
    };
    const env = {
      PATH: "/usr/bin",
      APPDATA: "/account/AppData/Roaming",
      HOME: "/account",
      npm_config_prefix: "/account/npm",
      OPENAI_API_KEY: "sk-host",
      NODE_OPTIONS: "--import=/host/preload.mjs",
      GITHUB_TOKEN: "ghp_host",
    };
    expect(npmGlobalModules({ env, exec })).toBe(join(tmpdir(), "npm", "node_modules"));
    expect(calls).toHaveLength(1);
    const [{ file, args, options }] = calls;
    expect(file).toBe(process.execPath);
    expect(args.slice(0, 1)[0]).toMatch(/npm-cli\.js$/);
    expect(args.slice(1)).toEqual(["root", "-g"]);
    expect(options.shell).toBe(false);
    expect(options.cwd).not.toBe(process.cwd());
    expect(options.env).toMatchObject({
      PATH: "/usr/bin",
      APPDATA: "/account/AppData/Roaming",
      HOME: "/account",
      npm_config_prefix: "/account/npm",
    });
    for (const name of ["OPENAI_API_KEY", "NODE_OPTIONS", "GITHUB_TOKEN"])
      expect(options.env[name], name).toBeUndefined();
  });

  it("gives npm a scratch cache and log folder and no update check, keeping the real home and prefix", () => {
    // Review finding: npm root -g can write debug logs to the account's npm
    // cache and prune old ones there.
    const calls = [];
    const env = {
      PATH: "/usr/bin",
      APPDATA: "/account/AppData/Roaming",
      HOME: "/account",
      npm_config_prefix: "/account/npm",
      npm_config_cache: "/account/.npm",
      npm_config_logs_dir: "/account/.npm/_logs",
    };
    npmGlobalModules({
      env,
      exec: (file, args, options) => {
        calls.push(options);
        return `${join(tmpdir(), "npm", "node_modules")}\n`;
      },
    });
    const [{ cwd, env: lookup }] = calls;
    const inScratch = (path) => {
      const rest = relative(cwd, path ?? "");
      return path !== undefined && rest !== "" && !rest.startsWith("..") && !isAbsolute(rest);
    };
    expect(inScratch(lookup["npm_config_cache"]), lookup["npm_config_cache"]).toBe(true);
    expect(inScratch(lookup["npm_config_logs_dir"]), lookup["npm_config_logs_dir"]).toBe(true);
    expect(existsSync(lookup["npm_config_cache"])).toBe(true);
    expect(existsSync(lookup["npm_config_logs_dir"])).toBe(true);
    expect(lookup["npm_config_update_notifier"]).toBe("false");
    expect(lookup).toMatchObject({ APPDATA: env.APPDATA, HOME: env.HOME, npm_config_prefix: env.npm_config_prefix });
  });

  it("refuses an answer that is not an absolute folder", () => {
    expect(() => npmGlobalModules({ env: {}, exec: () => "\n" })).toThrow(/no absolute folder/);
  });
});

describe("a runner's environment and the stand-in recorder", () => {
  const host = {
    PATH: "/usr/bin",
    HOME: "/home/someone",
    NODE_OPTIONS: "--import=/host/preload.mjs",
    HKN_RAW_DIR: "/host/raw",
    HKN_STAND_IN_PRELOAD: "/host/recorder.mjs",
    HKN_MODEL_ID: "host",
    HOOKNOSTIC_PLAYBACK: "opencode-v2",
    HOOKNOSTIC_PLAYBACK_TRACE: "/host/trace",
    HKN_OPENCODE_BINARY: "/opt/opencode",
    npm_config_registry: "https://mirror.example/",
    npm_config_cache: "/host/npm-cache",
  };

  it("hands a runner only its scrubbed base and what it is given by name", () => {
    const env = runnerEnvironment(host, { set: { HKN_CAPTURE_ROOT: "/caller/root" }, platform: "linux" });
    expect(Object.keys(env).sort()).toEqual(
      [
        "GIT_CONFIG_NOSYSTEM",
        "HKN_CAPTURE_ROOT",
        "HKN_OPENCODE_BINARY",
        "HOME",
        "HOOKNOSTIC_PLAYBACK",
        "NODE_V8_COVERAGE",
        "PATH",
        "npm_config_cache",
      ].sort(),
    );
    expect(env.npm_config_cache).toBe("/host/npm-cache");
  });

  // npm reads HOME by its exact name on POSIX: a `Home` listed first is another
  // variable there. Windows names are one variable in any spelling.
  it.each([
    ["linux", join("/home/real", ".npm")],
    ["darwin", join("/home/real", ".npm")],
    ["win32", join("C:\\Users\\real\\AppData\\Local", "npm-cache")],
  ])("finds npm's default cache by %s's reading of HOME", (platform, expected) => {
    const env =
      platform === "win32"
        ? { Localappdata: "C:\\Users\\real\\AppData\\Local", HOME: "/home/other" }
        : { Home: "/home/other", HOME: "/home/real" };
    expect(npmCache(env, { platform })).toBe(expected);
    // An inherited npm_config_cache still wins, in any spelling: npm's own lookup.
    expect(npmCache({ ...env, Npm_Config_Cache: "/ci/npm-cache" }, { platform })).toBe("/ci/npm-cache");
  });

  it("drops an inherited HKN_STAND_IN_PRELOAD like any other HKN_ name", () => {
    expect(runnerEnvironment(host, { platform: "linux" }).HKN_STAND_IN_PRELOAD).toBeUndefined();
  });

  it("never sets a launch's NODE_OPTIONS, whatever HKN_STAND_IN_PRELOAD says", () => {
    const scratch = realpathSync.native(mkdtempSync(join(tmpdir(), "hooknostic-stand-in-recorder-")));
    try {
      const recorder = join(scratch, "recorder.mjs");
      const marker = join(scratch, "ran");
      writeFileSync(
        recorder,
        `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "ran");\n`,
      );
      // Set in this process's own environment, as a person's shell would have it.
      process.env.HKN_STAND_IN_PRELOAD = recorder;
      let launch;
      try {
        launch = caseLaunch({ scratch, caseRoot: join(scratch, "case") });
      } finally {
        delete process.env.HKN_STAND_IN_PRELOAD;
      }
      expect(launch.values.NODE_OPTIONS).toBeUndefined();
      for (const outer of [
        { ...process.env, HKN_STAND_IN_PRELOAD: recorder },
        { ...process.env, NODE_OPTIONS: `--import=${pathToFileURL(recorder).href}` },
      ]) {
        const { env, expected } = caseEnvironment(launch, {}, outer);
        expect(Object.keys(env).filter((name) => /^node_options$/i.test(name))).toEqual([]);
        const cwd = join(scratch, "case", "work");
        mkdirSync(cwd, { recursive: true });
        assertCaseLaunch(launch, cwd, env, expected);
        expect(spawnSync(process.execPath, ["-e", "0"], { cwd, env }).status).toBe(0);
      }
      expect(existsSync(marker)).toBe(false);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});

// A host may spell a removed name any way it likes (Hkn_Capture_Dir,
// Aws_Profile, Anthropic_Api_Key, Home beside the launch's HOME). On Windows a
// child reads any spelling; on POSIX only the exact one, but the launch's own
// check refuses a removed name in any spelling, so the builder removes them in
// any letter case on every platform. Each platform's rule runs on this host.
describe.each(["linux", "darwin", "win32"])("a %s launch given mixed-case host names", (platform) => {
  it("drops them, passes its own check, and hands the child none of them", () => {
    const scratch = realpathSync.native(mkdtempSync(join(tmpdir(), "hooknostic-mixed-case-")));
    try {
      const outer = {
        ...process.env,
        Hkn_Capture_Dir: join(scratch, "elsewhere"),
        Hkn_Raw_Dir: join(scratch, "elsewhere"),
        Aws_Profile: "host-profile",
        Anthropic_Api_Key: "host-key",
        Git_Config_Parameters: "'core.pager=host'",
      };
      const launch = caseLaunch({ scratch, caseRoot: join(scratch, "case"), platform });
      const { env, expected } = caseEnvironment(launch, {}, outer);
      const cwd = join(scratch, "case", "work");
      mkdirSync(cwd, { recursive: true });
      expect(() => assertCaseLaunch(launch, cwd, env, expected)).not.toThrow();
      const planted = /^(hkn_capture_dir|hkn_raw_dir|aws_profile|anthropic_api_key|git_config_parameters)$/i;
      expect(Object.keys(env).filter((name) => planted.test(name))).toEqual([]);
      const child = spawnSync(
        process.execPath,
        ["-e", `console.log(JSON.stringify(Object.keys(process.env).filter((name) => ${planted}.test(name))))`],
        { cwd, env, encoding: "utf8" },
      );
      expect(child.status, child.stderr).toBe(0);
      expect(JSON.parse(child.stdout)).toEqual([]);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });
});
