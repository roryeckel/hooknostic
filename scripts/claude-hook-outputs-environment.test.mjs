// The environment the .capture/claude-hook-outputs probes hand Claude Code
// (.capture/README.md, "Removing variables from a harness's environment"): on
// Windows a child reads a name in any case, so every spelling has to go.
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import {
  assertInsideScratch,
  assertIsolatedEnvironment,
  assertPathInside,
  cleanEnv,
  HOME_NAMES,
  isolatedHome,
  REQUIRED_CHILD_ENV,
  runnerArgs,
  withValues,
} from "../.capture/claude-hook-outputs/environment.mjs";
import { createLauncher } from "../.capture/claude-hook-outputs/launch.mjs";
import { claudeBinary, claudeVersion, prepareRun } from "../.capture/claude-hook-outputs/run.mjs";
import { spawnHelperCheck } from "./pty-helper.mjs";
import { PTY_HOST } from "./pty-process.mjs";

const nodePtyLoads = (() => {
  try {
    createRequire(new URL("../packages/cli/package.json", import.meta.url))("node-pty");
    return true;
  } catch {
    return false;
  }
})();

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
      // An exact name in another spelling is another variable there...
      ClaudeCode: "another variable",
      // ...but a secret goes in any spelling, on every platform.
      Anthropic_Api_Key: "sk-lower",
    };
    expect(cleanEnv(env, { platform: "linux" })).toEqual({
      PATH: "/bin",
      CLAUDE_CODE_GIT_BASH_PATH: "/usr/bin/bash",
      ClaudeCode: "another variable",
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

describe("claude-hook-outputs lowercase conventions under POSIX rules", () => {
  // Review finding: POSIX tools read proxies in lowercase (http_proxy, ...),
  // and the patterns matched as written there, so those spellings survived.
  const lowercase = {
    http_proxy: "http://user:pass@proxy.example:8080",
    https_proxy: "http://proxy.example:8080",
    all_proxy: "socks5://proxy.example:1080",
    no_proxy: "example",
    ftp_proxy: "http://proxy.example:8080",
    FTP_PROXY: "http://proxy.example:8080",
    // npm reads its settings in any case: config files that can hold tokens, and tokens.
    npm_config_userconfig: "/home/someone/.npmrc",
    npm_config__auth: "dXNlcjpwYXNz",
    "npm_config_//registry.npmjs.org/:_authToken": "t",
    github_token: "t",
  };

  it("removes them", () => {
    expect(cleanEnv({ PATH: "/bin", ...lowercase }, { platform: "linux" })).toEqual({ PATH: "/bin" });
  });

  it("refuses them in a child's environment", () => {
    const scratch = resolve(tmpdir(), "hkn-scratch");
    const home = { ...isolatedHome(join(scratch, "home-1"), { platform: "linux" }), ...REQUIRED_CHILD_ENV };
    expect(() => assertIsolatedEnvironment(home, scratch, { platform: "linux" })).not.toThrow();
    for (const [name, value] of Object.entries(lowercase)) {
      expect(() => assertIsolatedEnvironment({ ...home, [name]: value }, scratch, { platform: "linux" }), name).toThrow(
        `${name} may not be set for a child`,
      );
    }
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

  it("puts every home, application-data, temp and config variable inside the folder it is given", () => {
    const home = isolatedHome(join(scratch, "home-1"), { platform: "linux" });
    expect(Object.keys(home).sort()).toEqual([...HOME_NAMES].sort());
    expect(() => assertInsideScratch(home, scratch, HOME_NAMES)).not.toThrow();
  });

  it.runIf(process.platform === "win32")("names the same home through HOMEDRIVE and HOMEPATH on Windows", () => {
    const home = { ...isolatedHome(join(scratch, "home-1"), { platform: "win32" }), ...REQUIRED_CHILD_ENV };
    expect(`${home.HOMEDRIVE}${home.HOMEPATH}`).toBe(home.HOME);
    expect(() => assertIsolatedEnvironment(home, scratch, { platform: "win32" })).not.toThrow();
    // Git for Windows and others build the home from these two when HOME is unset.
    expect(() =>
      assertIsolatedEnvironment({ ...home, HOMEPATH: "\\Users\\someone" }, scratch, { platform: "win32" }),
    ).toThrow("HOMEDRIVE and HOMEPATH points outside the scratch folder");
    const { HOMEDRIVE: _, ...noDrive } = home;
    expect(() => assertIsolatedEnvironment(noDrive, scratch, { platform: "win32" })).toThrow(
      "HOMEDRIVE must be set once",
    );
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

describe("claude-hook-outputs real locations", () => {
  // Review finding: the check compared path strings, so a junction or symlink
  // inside the scratch folder could lead outside it.
  const made = [];
  const temp = (prefix) => {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    made.push(dir);
    return dir;
  };
  afterEach(() => {
    for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  const link = (target, path) => symlinkSync(target, path, process.platform === "win32" ? "junction" : "dir");
  const homeIn = (root) => isolatedHome(root, { platform: "linux" });

  it("refuses a path that a junction or symlink inside the scratch folder leads outside", () => {
    const scratch = temp("hkn-real-scratch-");
    const outside = temp("hkn-real-outside-");
    link(outside, join(scratch, "escape"));
    const home = homeIn(join(scratch, "home-1"));
    // An existing link, and a path under it that does not exist yet.
    expect(() => assertInsideScratch({ ...home, APPDATA: join(scratch, "escape") }, scratch, HOME_NAMES)).toThrow(
      "APPDATA points outside the scratch folder",
    );
    expect(() =>
      assertInsideScratch({ ...home, TEMP: join(scratch, "escape", "not", "yet") }, scratch, HOME_NAMES),
    ).toThrow("TEMP points outside the scratch folder");
  });

  it("accepts the scratch folder however it is spelled: through a link to it, or its real path", () => {
    const scratch = temp("hkn-real-scratch-");
    const aliases = temp("hkn-real-alias-");
    const alias = join(aliases, "scratch-alias");
    link(scratch, alias);
    const home = homeIn(join(realpathSync.native(scratch), "home-1"));
    expect(() => assertInsideScratch(home, alias, HOME_NAMES)).not.toThrow();
    expect(() => assertInsideScratch(homeIn(join(alias, "home-1")), scratch, HOME_NAMES)).not.toThrow();
  });

  it.runIf(process.platform === "win32")("accepts an 8.3 short spelling of the scratch folder", () => {
    const scratch = temp("hkn-real-scratch-long-folder-name-");
    // Verbatim, so cmd gets the quotes as written and prints the short name.
    const short = execFileSync("cmd", ["/d", "/s", "/c", `for %I in ("${scratch}") do @echo %~sI`], {
      encoding: "utf8",
      windowsVerbatimArguments: true,
    }).trim();
    expect(realpathSync.native(short).toLowerCase()).toBe(realpathSync.native(scratch).toLowerCase());
    if (short.toLowerCase() === scratch.toLowerCase()) return; // no 8.3 names on this volume
    expect(() => assertInsideScratch(homeIn(join(scratch, "home-1")), short, HOME_NAMES)).not.toThrow();
    expect(() => assertInsideScratch(homeIn(join(short, "home-1")), scratch, HOME_NAMES)).not.toThrow();
  });
});

describe("claude-hook-outputs launcher", () => {
  // Review finding: three runners started Claude Code, and their other
  // children, against the real account home. Every launch now checks the
  // environment its child would get, and an outside path stops it.
  const recorder = (answer = () => "") => {
    const calls = [];
    const start = (file, args, options) => {
      calls.push({ file, args, options });
      return answer(file, args);
    };
    return { calls, start };
  };
  const made = [];
  const launcherIn = () => {
    const scratch = mkdtempSync(join(tmpdir(), "hkn-launch-"));
    made.push(scratch);
    // A stub for every child: `where` finds a binary, anything else answers --version.
    const exec = recorder((file) =>
      file === "where" || file === "which" ? "C:\\bin\\claude.exe\r\n" : "2.1.337 (Claude Code)\n",
    );
    const run = recorder();
    // The pty host process: a stand-in child with an IPC channel that never answers.
    const pty = recorder(() => ({
      pid: 1,
      connected: true,
      on() {},
      once() {},
      send() {},
      disconnect() {},
      unref() {},
      kill() {},
    }));
    const launch = createLauncher(scratch, {
      base: { PATH: process.env.PATH ?? "", ANTHROPIC_API_KEY: "sk-real", HOME: tmpdir(), TEMP: tmpdir() },
      execFile: exec.start,
      runProcess: run.start,
      startProcess: pty.start,
    });
    return { scratch, launch, recorders: { exec, run, pty } };
  };
  const outside = resolve(tmpdir(), "hkn-not-the-scratch");
  afterEach(() => {
    for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("starts every child in a working folder inside the scratch folder, never the runner's own", () => {
    // Review ruling: no Git call, or any other child, may run in the real
    // checkout. A child given no folder would inherit the runner's.
    const context = launcherIn();
    context.launch.binary();
    context.launch.exec(process.execPath, ["runtime.mjs"], { env: context.launch.env });
    for (const call of context.recorders.exec.calls) {
      expect(typeof call.options.cwd, call.file).toBe("string");
      expect(() => assertPathInside(call.options.cwd, "cwd", context.scratch)).not.toThrow();
    }
    const checkout = fileURLToPath(new URL("..", import.meta.url));
    expect(() => context.launch.exec("git", ["status"], { env: context.launch.env, cwd: checkout })).toThrow(
      "working folder points outside the scratch folder",
    );
    expect(() => context.launch.runProcess("claude", [], { env: context.launch.env, cwd: checkout })).toThrow(
      "working folder points outside the scratch folder",
    );
    // A project outside the scratch folder: its git init is refused.
    const elsewhere = mkdtempSync(join(tmpdir(), "hkn-launch-elsewhere-"));
    made.push(elsewhere);
    expect(() => context.launch.prepareRun(elsewhere, "case", {})).toThrow(
      "working folder points outside the scratch folder",
    );
    expect(context.recorders.exec.calls.filter((call) => call.file === "git")).toEqual([]);
    expect(context.recorders.run.calls).toEqual([]);
  });

  it("removes inherited Node preloads and path settings, in any spelling on Windows, from every child", () => {
    // Review ruling: an inherited NODE_OPTIONS preload would run in every Node
    // child (the pty host, the CLI build, the generated runtime) and whatever
    // they fork.
    const scratch = mkdtempSync(join(tmpdir(), "hkn-launch-"));
    made.push(scratch);
    const real = resolve(tmpdir(), "hkn-real-home");
    const host = recorder(() => ({ pid: 1, connected: true, on() {}, send() {}, disconnect() {}, unref() {} }));
    const launch = createLauncher(scratch, {
      base: {
        PATH: "x",
        NODE_OPTIONS: `--require=${join(real, "preload.cjs")}`,
        NODE_PATH: join(real, "node_modules"),
        NODE_EXTRA_CA_CERTS: join(real, "ca.pem"),
        NODE_REPL_EXTERNAL_MODULE: join(real, "repl.js"),
        NODE_REPL_HISTORY: join(real, ".node_repl_history"),
        NODE_V8_COVERAGE: join(real, "coverage"),
        NODE_COMPILE_CACHE: join(real, "cache"),
        NODE_REDIRECT_WARNINGS: join(real, "warnings.txt"),
        NODE_ICU_DATA: join(real, "icu"),
        ...(process.platform === "win32" ? { Node_Options: "--import=x" } : {}),
      },
      execFile: recorder().start,
      startProcess: host.start,
    });
    const node = Object.keys(launch.env).filter((name) =>
      (process.platform === "win32" ? /^node_/i : /^NODE_/).test(name),
    );
    // Only coverage, set off under its exact key (see the next test).
    expect(node).toEqual(["NODE_V8_COVERAGE"]);
    expect(launch.env.NODE_V8_COVERAGE).toBe("");
    launch.spawnPty("claude", [], { env: launch.env, cwd: join(scratch, "project") });
    expect(Object.keys(host.calls[0].options.env).filter((name) => /^node_options$/i.test(name))).toEqual([]);
    expect(() => launch.childEnv({ NODE_OPTIONS: "--require=x" })).toThrow("NODE_OPTIONS may not be set for a child");
  });

  // Review finding: the check accepted an environment that lacked a value the
  // launcher sets, so a child could start without it. Every one is required:
  // missing, or set otherwise, nothing starts.
  it.each([
    ["GIT_CONFIG_NOSYSTEM", "0"],
    ["NODE_V8_COVERAGE", "x"],
    ["DISABLE_AUTOUPDATER", "0"],
    ["HOME", undefined],
    ["USERPROFILE", undefined],
    ["APPDATA", undefined],
    ["LOCALAPPDATA", undefined],
    ["TEMP", undefined],
    ["TMP", undefined],
    ["TMPDIR", undefined],
    ["CLAUDE_CONFIG_DIR", undefined],
  ])("starts no child whose environment lacks %s", (name, other) => {
    const context = launcherIn();
    const { [name]: _, ...missing } = context.launch.env;
    expect(() => context.launch.exec(process.execPath, ["-e", "1"], { env: missing })).toThrow(name);
    if (other !== undefined) {
      expect(() =>
        context.launch.exec(process.execPath, ["-e", "1"], { env: { ...context.launch.env, [name]: other } }),
      ).toThrow(name);
    }
    expect(context.recorders.exec.calls).toEqual([]);
  });

  it.runIf(process.platform === "win32")("starts no child whose environment lacks HOMEDRIVE or HOMEPATH", () => {
    for (const name of ["HOMEDRIVE", "HOMEPATH"]) {
      const context = launcherIn();
      const { [name]: _, ...missing } = context.launch.env;
      expect(() => context.launch.exec(process.execPath, [], { env: missing }), name).toThrow(name);
      expect(context.recorders.exec.calls).toEqual([]);
    }
  });

  // Review ruling: whatever stops a write, a run should say when the real
  // ~/.claude or ~/.claude.json changed while it ran, without claiming a writer.
  describe("the real home's Claude files around each Claude run", () => {
    const realHomeIn = () => {
      const realHome = mkdtempSync(join(tmpdir(), "hkn-launch-realhome-"));
      made.push(realHome);
      mkdirSync(join(realHome, ".claude"));
      writeFileSync(join(realHome, ".claude", "settings.json"), "{}");
      writeFileSync(join(realHome, ".claude.json"), "{}");
      return realHome;
    };
    const launcherWith = (realHome, runProcess, startProcess) => {
      const scratch = mkdtempSync(join(tmpdir(), "hkn-launch-"));
      made.push(scratch);
      return createLauncher(scratch, {
        base: { PATH: "x" },
        realHome,
        execFile: recorder().start,
        runProcess,
        startProcess,
      });
    };

    it("records what changed during a headless run, without naming a writer", async () => {
      const realHome = realHomeIn();
      const launch = launcherWith(realHome, async () => {
        writeFileSync(join(realHome, ".claude.json"), '{"changed":true}');
        writeFileSync(join(realHome, ".claude", "new.json"), "{}");
        return { code: 0 };
      });
      await launch.runProcess("claude", [], {
        env: launch.claudeEnv("http://127.0.0.1:1", join(launch.home.HOME, "c")),
      });
      const [record, ...more] = launch.takeRealHomeChanges();
      expect(more).toEqual([]);
      expect(record.note).toBe("changed during the run, writer unknown");
      expect(record.changes.map((change) => [change.path, change.kind]).sort()).toEqual(
        [
          // The folder's own time changes with a new entry.
          [join(realHome, ".claude"), "changed"],
          [join(realHome, ".claude", "new.json"), "added"],
          [join(realHome, ".claude.json"), "changed"],
        ].sort(),
      );
      expect(launch.takeRealHomeChanges()).toEqual([]);
    });

    it("records nothing for a run during which nothing changed", async () => {
      const launch = launcherWith(realHomeIn(), async () => ({ code: 0 }));
      await launch.runProcess("claude", [], { env: launch.env });
      expect(launch.takeRealHomeChanges()).toEqual([]);
    });

    it("records what changed during a pty run, once it exits", () => {
      const realHome = realHomeIn();
      const listeners = {};
      const host = () => ({
        pid: 1,
        connected: true,
        on(event, listener) {
          listeners[event] = listener;
        },
        send() {},
        disconnect() {},
        unref() {},
      });
      const launch = launcherWith(realHome, undefined, host);
      launch.spawnPty("claude", [], { env: launch.env, cwd: launch.home.HOME });
      writeFileSync(join(realHome, ".claude", "settings.json"), '{"changed":true}');
      expect(launch.takeRealHomeChanges()).toEqual([]);
      listeners.message({ type: "exit", exitCode: 0 });
      const [record] = launch.takeRealHomeChanges();
      expect(record.changes).toEqual([
        expect.objectContaining({ path: join(realHome, ".claude", "settings.json"), kind: "changed" }),
      ]);
    });
  });

  it("disables coverage for every child, so Node cannot copy NODE_V8_COVERAGE back in", () => {
    // Review ruling: deleting NODE_V8_COVERAGE is not enough. Node's spawn
    // copies the parent's value into a child's environment that lacks that
    // exact key (lib/child_process.js copyProcessEnvToEnv, 22.22.2 to 26.0.0),
    // and an empty value is the form that turns coverage off.
    const context = launcherIn();
    expect(context.launch.env.NODE_V8_COVERAGE).toBe("");
    expect(() => context.launch.childEnv({ NODE_V8_COVERAGE: "" })).not.toThrow();
    expect(() => context.launch.childEnv({ NODE_V8_COVERAGE: join(context.scratch, "coverage") })).toThrow(
      'NODE_V8_COVERAGE must be set to ""',
    );
  });

  it("writes no coverage from a real child of a parent that collects it", async () => {
    const scratch = mkdtempSync(join(tmpdir(), "hkn-launch-"));
    const coverage = mkdtempSync(join(tmpdir(), "hkn-launch-coverage-"));
    made.push(scratch, coverage);
    const before = process.env.NODE_V8_COVERAGE;
    process.env.NODE_V8_COVERAGE = coverage;
    try {
      const launch = createLauncher(scratch, { base: process.env });
      launch.exec(process.execPath, ["-e", "1"], { env: launch.childEnv(), stdio: "ignore" });
      expect(readdirSync(coverage), "a direct child").toEqual([]);
      // A real terminal: only where node-pty can start one (docs/testing.md, "node-pty on macOS").
      if (nodePtyLoads && spawnHelperCheck() === undefined) {
        // The pty host is a Node child too, and so is the terminal's program here.
        const term = launch.spawnPty(process.execPath, ["-e", "1"], { env: launch.env, cwd: launch.home.HOME });
        await new Promise((resolve) => term.onExit(resolve));
        await delay(1_000);
        expect(readdirSync(coverage), "the pty host or its program").toEqual([]);
      }
    } finally {
      if (before === undefined) delete process.env.NODE_V8_COVERAGE;
      else process.env.NODE_V8_COVERAGE = before;
    }
  }, 30_000);

  it("keeps an inherited XDG_CONFIG_HOME's git/ignore from hiding a file in the scratch project", () => {
    // Review ruling: Git reads $XDG_CONFIG_HOME/git/{config,ignore,attributes}.
    const scratch = mkdtempSync(join(tmpdir(), "hkn-launch-"));
    const outside = mkdtempSync(join(tmpdir(), "hkn-launch-xdg-"));
    made.push(scratch, outside);
    mkdirSync(join(outside, "git"));
    writeFileSync(join(outside, "git", "ignore"), "hkn-hidden.txt\n");
    const launch = createLauncher(scratch, { base: { ...process.env, XDG_CONFIG_HOME: outside } });
    const run = launch.prepareRun(scratch, "case", {});
    writeFileSync(join(run.project, "hkn-hidden.txt"), "x");
    const status = launch.exec("git", ["--no-optional-locks", "status", "--porcelain", "--untracked-files=all"], {
      cwd: run.project,
      env: launch.env,
      encoding: "utf8",
    });
    expect(status).toContain("hkn-hidden.txt");
  });

  it("removes credential selectors and other secrets, keeping only the loopback's own key and URL", () => {
    // Review ruling: variables that select or locate credentials let a
    // Bedrock or Vertex credential chain, or a tool, reach outside the scratch
    // folder; secret-named variables reached every child.
    const scratch = mkdtempSync(join(tmpdir(), "hkn-launch-"));
    made.push(scratch);
    const real = resolve(tmpdir(), "hkn-real-home");
    const selectors = {
      AWS_PROFILE: "prod",
      AWS_CONFIG_FILE: join(real, ".aws", "config"),
      AWS_SHARED_CREDENTIALS_FILE: join(real, ".aws", "credentials"),
      AWS_ROLE_ARN: "arn:aws:iam::1:role/x",
      AWS_WEB_IDENTITY_TOKEN_FILE: join(real, "token"),
      AWS_BEARER_TOKEN_BEDROCK: "t",
      GOOGLE_APPLICATION_CREDENTIALS: join(real, "adc.json"),
      GOOGLE_CLOUD_PROJECT: "p",
      GCLOUD_PROJECT: "p",
      CLOUDSDK_CONFIG: join(real, "gcloud"),
      CLOUD_ML_REGION: "us-east5",
      VERTEX_REGION_CLAUDE_3_5_HAIKU: "us-east5",
      CLAUDE_CODE_USE_BEDROCK: "1",
      CLAUDE_CODE_USE_VERTEX: "1",
      CLAUDE_CODE_USE_FOUNDRY: "1",
      ANTHROPIC_BEDROCK_BASE_URL: "https://bedrock.example",
      ANTHROPIC_VERTEX_PROJECT_ID: "p",
      ANTHROPIC_FOUNDRY_API_KEY: "k",
      AZURE_CLIENT_SECRET: "s",
      HTTPS_PROXY: "http://user:pass@proxy.example:8080",
      HTTP_PROXY: "http://proxy.example:8080",
      NO_PROXY: "example",
      OTEL_EXPORTER_OTLP_HEADERS: "authorization=Bearer t",
      GH_TOKEN: "t",
      GITHUB_TOKEN: "t",
      NPM_TOKEN: "t",
      SOME_SERVICE_API_KEY: "k",
      SOME_UI_PASSWORD: "p",
      ...(process.platform === "win32" ? { Gh_Token: "t", Aws_Profile: "prod" } : {}),
    };
    const launch = createLauncher(scratch, { base: { PATH: "x", ...selectors }, execFile: recorder().start });
    const claude = launch.claudeEnv("http://127.0.0.1:1", join(scratch, "c"));
    const fold = (name) => (process.platform === "win32" ? name.toUpperCase() : name);
    for (const name of Object.keys(selectors)) {
      expect(Object.keys(launch.env).map(fold), name).not.toContain(fold(name));
      expect(Object.keys(claude).map(fold), name).not.toContain(fold(name));
    }
    expect(
      Object.keys(claude)
        .filter((name) => /^ANTHROPIC_/.test(name))
        .sort(),
    ).toEqual(["ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL"]);
    expect(() => launch.childEnv({ AWS_PROFILE: "prod" })).toThrow("AWS_PROFILE may not be set for a child");
    expect(() => launch.childEnv({ ANTHROPIC_API_KEY: "sk-real" })).toThrow(
      "ANTHROPIC_API_KEY may not be set for a child",
    );
    expect(() => launch.claudeEnv("https://api.anthropic.com", join(scratch, "c"))).toThrow(
      "ANTHROPIC_BASE_URL may not be set for a child",
    );
  });

  it("removes every inherited Git variable, in any spelling on Windows, and sets only GIT_CONFIG_NOSYSTEM", () => {
    // Review finding: GIT_DIR and GIT_CONFIG_SYSTEM survived the filter.
    const scratch = mkdtempSync(join(tmpdir(), "hkn-launch-"));
    made.push(scratch);
    const real = resolve(tmpdir(), "hkn-real-home");
    const launch = createLauncher(scratch, {
      base: {
        PATH: "x",
        GIT_DIR: join(real, "repo", ".git"),
        GIT_WORK_TREE: join(real, "repo"),
        GIT_CONFIG_SYSTEM: join(real, "gitconfig"),
        GIT_INDEX_FILE: join(real, "index"),
        GIT_ASKPASS: join(real, "askpass.exe"),
        Git_Dir: join(real, "other", ".git"),
      },
      execFile: recorder().start,
    });
    const git = Object.keys(launch.env).filter((name) =>
      (process.platform === "win32" ? /^git_/i : /^GIT_/).test(name),
    );
    expect(git).toEqual(["GIT_CONFIG_NOSYSTEM"]);
    expect(launch.env.GIT_CONFIG_NOSYSTEM).toBe("1");
    // One added for a child is refused, inside the scratch folder or not.
    expect(() => launch.childEnv({ GIT_DIR: join(scratch, "x", ".git") })).toThrow(
      "GIT_DIR may not be set for a child",
    );
    expect(() => launch.childEnv({ GIT_CONFIG_NOSYSTEM: "0" })).toThrow('GIT_CONFIG_NOSYSTEM must be set to "1"');
    if (process.platform === "win32") {
      expect(() => launch.childEnv({ git_index_file: join(scratch, "i") })).toThrow(
        "git_index_file may not be set for a child",
      );
    }
  });

  it("runs git init in the scratch project, reading no config outside the scratch folder", () => {
    const scratch = mkdtempSync(join(tmpdir(), "hkn-launch-"));
    const outside = mkdtempSync(join(tmpdir(), "hkn-launch-outside-"));
    made.push(scratch, outside);
    writeFileSync(join(outside, "gitconfig"), "[user]\n\tname = hkn-outside-marker\n");
    const launch = createLauncher(scratch, {
      base: {
        ...process.env,
        GIT_DIR: join(outside, "repo.git"),
        GIT_CONFIG_SYSTEM: join(outside, "gitconfig"),
        GIT_CONFIG_GLOBAL: join(outside, "gitconfig"),
      },
    });
    const run = launch.prepareRun(scratch, "case", {});
    expect(existsSync(join(run.project, ".git"))).toBe(true);
    expect(existsSync(join(outside, "repo.git"))).toBe(false);
    const listed = execFileSync("git", ["config", "--list", "--show-origin"], {
      cwd: run.project,
      env: launch.env,
      encoding: "utf8",
    });
    expect(listed).not.toContain("hkn-outside-marker");
    for (const line of listed.split("\n").filter((entry) => entry.trim() !== "")) {
      // Every origin is the new repository's own config.
      expect(line, "a config origin outside the scratch project").toMatch(/^file:\.git\/config\t/);
    }
  });

  it("drops inherited variables that would point Git or XDG lookups back at the real home", () => {
    const scratch = mkdtempSync(join(tmpdir(), "hkn-launch-"));
    made.push(scratch);
    const real = resolve(tmpdir(), "hkn-real-home");
    const launch = createLauncher(scratch, {
      base: {
        PATH: "x",
        GIT_CONFIG_GLOBAL: join(real, ".gitconfig"),
        GIT_CONFIG: join(real, ".gitconfig"),
        XDG_CONFIG_HOME: join(real, ".config"),
        XDG_CACHE_HOME: join(real, ".cache"),
        XDG_DATA_HOME: join(real, ".local", "share"),
        XDG_STATE_HOME: join(real, ".local", "state"),
      },
      execFile: recorder().start,
    });
    for (const name of [
      "GIT_CONFIG_GLOBAL",
      "GIT_CONFIG",
      "XDG_CONFIG_HOME",
      "XDG_CACHE_HOME",
      "XDG_DATA_HOME",
      "XDG_STATE_HOME",
    ]) {
      expect(launch.env[name], name).toBeUndefined();
    }
    // And one added for a child is checked like the home.
    expect(() => launch.childEnv({ XDG_CONFIG_HOME: join(real, ".config") })).toThrow(
      "XDG_CONFIG_HOME points outside the scratch folder",
    );
    expect(() => launch.childEnv({ GIT_CONFIG_GLOBAL: join(real, ".gitconfig") })).toThrow(
      "GIT_CONFIG_GLOBAL may not be set for a child",
    );
  });

  it("builds every home, application-data, temp and config path inside the scratch folder, without credentials", () => {
    const { scratch, launch } = launcherIn();
    expect(() => assertIsolatedEnvironment(launch.env, scratch)).not.toThrow();
    expect(launch.env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(launch.env.DISABLE_AUTOUPDATER).toBe("1");
    const claude = launch.claudeEnv("http://127.0.0.1:1", join(scratch, "run", "claude-config"));
    expect(claude.ANTHROPIC_BASE_URL).toBe("http://127.0.0.1:1");
    expect(() => assertIsolatedEnvironment(claude, scratch)).not.toThrow();
  });

  // Each kind of child a runner starts: [kind, which stub starts it, the
  // launch, with one path moved outside the scratch folder when `poisoned`].
  const kinds = [
    [
      "binary discovery",
      "exec",
      ({ launch }, poisoned) => {
        if (poisoned) launch.env.TEMP = outside;
        return launch.binary();
      },
    ],
    [
      "--version",
      "exec",
      ({ launch }, poisoned) => {
        if (poisoned) launch.env.APPDATA = outside;
        return launch.version("C:\\bin\\claude.exe");
      },
    ],
    [
      "git init",
      "exec",
      ({ launch, scratch }, poisoned) => {
        if (poisoned) launch.env.HOME = outside;
        return launch.prepareRun(scratch, "case", {});
      },
    ],
    [
      "a CLI build or the generated runtime",
      "exec",
      ({ launch }, poisoned) =>
        launch.exec(process.execPath, ["runtime.mjs"], {
          env: { ...launch.childEnv(), ...(poisoned ? { USERPROFILE: outside } : {}) },
        }),
    ],
    [
      "Claude Code headless",
      "run",
      ({ launch, scratch }, poisoned) =>
        launch.runProcess("claude", ["-p", "x"], {
          env: {
            ...launch.claudeEnv("http://127.0.0.1:1", join(scratch, "c")),
            ...(poisoned ? { TMPDIR: outside } : {}),
          },
        }),
    ],
    [
      "Claude Code with its config dir",
      "run",
      ({ launch, scratch }, poisoned) =>
        launch.runProcess("claude", ["-p", "x"], {
          env: launch.claudeEnv("http://127.0.0.1:1", poisoned ? outside : join(scratch, "c")),
        }),
    ],
    [
      "Claude Code under a pty",
      "pty",
      ({ launch, scratch }, poisoned) =>
        launch.spawnPty("claude", [], {
          cwd: join(scratch, "project"),
          env: { ...launch.env, ...(poisoned ? { LOCALAPPDATA: outside } : {}) },
        }),
    ],
    [
      "the pty host in a working folder",
      "pty",
      ({ launch, scratch }, poisoned) =>
        launch.spawnPty("claude", [], { cwd: poisoned ? outside : join(scratch, "project"), env: launch.env }),
    ],
  ];

  it("opens a pty only from a host process it starts with the checked environment and a scratch working folder", () => {
    // Review finding: node-pty's ConPTY kill forks conpty_console_list_agent
    // with its own process's environment and working folder, so the process
    // that owns the pty must be the isolated one, not the runner.
    const context = launcherIn();
    const project = join(context.scratch, "project");
    const term = context.launch.spawnPty("C:\\bin\\claude.exe", ["--model", "m"], {
      cwd: project,
      cols: 120,
      rows: 40,
      env: context.launch.env,
    });
    const [call] = context.recorders.pty.calls;
    expect(call.file).toBe(process.execPath);
    expect(call.args[0]).toBe(PTY_HOST);
    expect(JSON.parse(call.args[1])).toMatchObject({
      file: "C:\\bin\\claude.exe",
      args: ["--model", "m"],
      cols: 120,
      rows: 40,
    });
    expect(call.options.env).toBe(context.launch.env);
    expect(call.options.cwd).toBe(project);
    expect(call.options.stdio).toContain("ipc");
    for (const method of ["onData", "onExit", "write", "kill"]) expect(typeof term[method], method).toBe("function");
    // Without a working folder it is refused: the runner's own would be inherited.
    expect(() => context.launch.spawnPty("claude", [], { env: context.launch.env })).toThrow(
      "the pty host needs a working folder",
    );
  });

  it.each(kinds)("does not start %s with an outside path", (_kind, stub, start) => {
    const context = launcherIn();
    expect(() => start(context, true)).toThrow(/points outside the scratch folder/);
    expect(context.recorders[stub].calls).toEqual([]);
  });

  it.each(kinds)("starts %s with the runner's own environment", (_kind, stub, start) => {
    const context = launcherIn();
    start(context, false);
    expect(context.recorders[stub].calls.length).toBeGreaterThan(0);
    for (const call of context.recorders[stub].calls) {
      expect(() => assertIsolatedEnvironment(call.options.env, context.scratch)).not.toThrow();
    }
  });
});

describe("claude-hook-outputs runners start children only through their launcher", () => {
  // A child started any other way would skip the check above.
  const RUNNERS = ["tool-output", "precompact", "precompact-pty", "session-end"];
  const DIRECT =
    /(?<![.\w])(execFileSync|execSync|spawnSync|spawn|fork|runProcess|spawnTui|claudeBinary|claudeVersion|prepareRun|probeEnv)\s*\(|\bpty\.spawn\s*\(/g;
  const code = (runner) =>
    readFileSync(new URL(`../.capture/claude-hook-outputs/${runner}.mjs`, import.meta.url), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");

  it.each(RUNNERS)("%s", (runner) => {
    const source = code(runner);
    expect(
      [...source.matchAll(DIRECT)].map((match) => match[0]),
      "children started outside the launcher",
    ).toEqual([]);
    expect(source, "imports node:child_process").not.toMatch(/node:child_process/);
    expect(source, "loads node-pty itself").not.toMatch(/["']node-pty["']/);
    expect(source, "builds its launcher").toMatch(/runnerLauncher\(scratch/);
  });

  it("pty.mjs opens no pty in the runner's process", () => {
    // The pty host (scripts/pty-host.mjs) is the only place a pty is opened.
    const source = code("pty");
    expect(source).not.toMatch(/["']node-pty["']/);
    expect(source).not.toMatch(/\bpty\.spawn\s*\(/);
  });
});

describe("claude-hook-outputs children before Claude Code", () => {
  // Review finding: prepareRun ran `git init`, and binary discovery ran
  // `where claude`, in the inherited environment, so a runner that isolated
  // its home still let them read the real one.
  const recorder = (stdout = "") => {
    const calls = [];
    const exec = (file, args, options) => {
      calls.push({ file, args, options });
      return stdout;
    };
    return { calls, exec };
  };
  const scratch = () => mkdtempSync(join(tmpdir(), "hkn-run-children-"));

  it("gives the project's git init the environment the runner built, and a fixed initial branch", () => {
    const root = scratch();
    try {
      const env = withValues(cleanEnv({ PATH: "/bin" }), isolatedHome(join(root, "home-1")));
      const { calls, exec } = recorder();
      const run = prepareRun(root, "case", {}, {}, {}, { env, exec });
      expect(calls).toHaveLength(1);
      expect(calls[0].file).toBe("git");
      // No global config is needed, and none decides the branch Claude Code sees.
      expect(calls[0].args).toEqual(["init", "-q", "--initial-branch=master"]);
      expect(calls[0].options.cwd).toBe(run.project);
      expect(calls[0].options.env).toBe(env);
      expect(() => assertInsideScratch(calls[0].options.env, root, HOME_NAMES)).not.toThrow();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("refuses to start git init without an environment chosen for it", () => {
    const root = scratch();
    try {
      expect(() => prepareRun(root, "case", {}, {}, {}, { exec: recorder().exec })).toThrow("prepareRun needs an env");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("discovers the binary in the environment it is given, and reads the override from it", () => {
    const env = { PATH: "C:\\bin", HOME: "x" };
    const { calls, exec } = recorder("C:\\bin\\claude.exe\r\n");
    expect(claudeBinary(env, { exec, platform: "win32" })).toBe("C:\\bin\\claude.exe");
    expect(calls).toEqual([{ file: "where", args: ["claude"], options: { encoding: "utf8", env } }]);
    const none = recorder();
    expect(claudeBinary({ ...env, HOOKNOSTIC_CLAUDE_BIN: "C:\\pinned\\claude.exe" }, { exec: none.exec })).toBe(
      "C:\\pinned\\claude.exe",
    );
    expect(none.calls).toEqual([]);
    expect(() => claudeBinary(undefined, { exec })).toThrow("claudeBinary needs an env");
  });

  it("runs --version in the environment it is given, and only that one", () => {
    const env = { PATH: "C:\\bin" };
    const { calls, exec } = recorder("2.1.337 (Claude Code)\n");
    expect(claudeVersion("C:\\bin\\claude.exe", env, { exec, platform: "win32" })).toBe("2.1.337");
    expect(calls[0].options.env).toBe(env);
    expect(() => claudeVersion("C:\\bin\\claude.exe", undefined, { exec })).toThrow("claudeVersion needs an env");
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
