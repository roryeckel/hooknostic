// The Copilot capture runners start Copilot, its `--version` read and their
// helpers in launches of run folders of their own (.capture/copilot/isolation.mjs,
// on scripts/isolated-launch.mjs's caseLaunch), each start's environment built
// and checked as it starts.
//
// Scope: the Node runners under .capture/copilot/ that start Copilot, and
// the two that start it from elsewhere through their own builders
// (.capture/interrupt/copilot-env.mjs, .capture/reply-surrogates/copilot-env.mjs).
// The shell probes (claude-settings-probe.sh, workspace-probe.sh,
// foreign-components-probe.sh, linux-capture.sh) start Copilot directly, in the
// disposable containers their headers name, and are not covered here. The
// drift session probe runs the drift driver's launch, and the Job Object
// launcher (job-launch.mjs) starts the approval probe again inside a job,
// whose own start is pinned below.
//
// Every expected value here is written from the folder the test made, never
// read back from the environment or working folder under test. Stand-ins
// only: no Copilot runs.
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
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, describe, expect, it } from "vitest";

import {
  COPILOT_DROP,
  copilotEnvironment,
  copilotLaunch,
  copilotVersion,
  scratchNpmRoot,
  takePass,
} from "../.capture/copilot/isolation.mjs";
import { copilotInterruptEnvironment, INTERRUPT_DROP, interruptLaunch } from "../.capture/interrupt/copilot-env.mjs";
import { copilotSurrogateEnvironment, copilotSurrogateLaunch } from "../.capture/reply-surrogates/copilot-env.mjs";
import { SURROGATE_DROP, surrogateSettings } from "../.capture/reply-surrogates/environment.mjs";

const made = [];
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});
const tempDir = (prefix) => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  made.push(dir);
  return dir;
};
const WINDOWS = process.platform === "win32";

/**
 * What every Copilot child has gone without (harness-playback.ts,
 * HARNESS_CHILD_REMOVED and ACCOUNT_LOCATIONS, written out here as names), and
 * what the shared launch removes besides, each in a mixed spelling Windows
 * reads as the name and a POSIX child would not.
 */
const PLANTED = {
  Git_Dir: "/elsewhere/.git",
  Node_Options: "--require /elsewhere/preload.cjs",
  Http_Proxy: "http://127.0.0.1:9",
  hTTPS_PROXY: "http://127.0.0.1:9",
  All_Proxy: "http://127.0.0.1:9",
  No_Proxy: "*",
  Ftp_Proxy: "http://127.0.0.1:9",
  Aws_Profile: "placeholder",
  Aws_Default_Profile: "placeholder",
  Aws_Config_File: "/account/.aws/config",
  Aws_Shared_Credentials_File: "/account/.aws/credentials",
  Aws_Role_Arn: "placeholder",
  Aws_Web_Identity_Token_File: "/account/token",
  Aws_Container_Credentials_Full_Uri: "http://127.0.0.1:9",
  Aws_Ec2_Metadata_Disabled: "true",
  Google_Application_Credentials: "/account/gcloud.json",
  CloudSdk_Config: "/account/.config/gcloud",
  Google_Cloud_Project: "placeholder",
  Azure_Config_Dir: "/account/.azure",
  Azure_OpenAI_Endpoint: "http://127.0.0.1:9",
  // GitHub host and gh configuration, and GitHub's endpoints: no credential,
  // so only the Copilot launch's own drop (COPILOT_DROP) removes them.
  Gh_Host: "github.example.invalid",
  Gh_Config_Dir: "/account/.config/gh",
  Gh_Repo: "placeholder/placeholder",
  Github_Server_Url: "https://github.example.invalid",
  github_api_url: "https://api.github.example.invalid",
  Codex_Home: "/account/.codex",
  Codex_Sqlite_Home: "/account/.codex",
  Claude_Config_Dir: "/account/.claude",
  Pi_Coding_Agent_Dir: "/account/.pi/agent",
  Xdg_Runtime_Dir: "/run/user/1000",
  Xdg_Config_Home: "/account/.config",
  Copilot_Model: "placeholder",
  Copilot_Provider_Api_Key_Command: "placeholder",
  Copilot_Home: "/account/.copilot",
  Copilot_Github_Token: "placeholder",
  Ai_Agent: "placeholder",
  Traceparent: "00-placeholder-01",
  Hkn_Capture_Dir: "/elsewhere/records",
  npm_config__auth: "placeholder",
  Some_Api_Key: "placeholder",
  Home: "/account",
  UserProfile: "/account",
  AppData: "/account/AppData/Roaming",
  LocalAppData: "/account/AppData/Local",
  Temp: "/account/AppData/Local/Temp",
};
const host = { Path: "C:\\Windows", HKN_SYNTHETIC: "kept", ...PLANTED };

/** The launch's own values for the run folder `root`, its folders in `<root>/tmp`, written out. */
function launchValues(root, copilotHome) {
  const launch = join(root, "tmp");
  const home = join(launch, "home");
  return {
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(home, "AppData", "Roaming"),
    LOCALAPPDATA: join(home, "AppData", "Local"),
    TEMP: join(launch, "tmp"),
    TMP: join(launch, "tmp"),
    TMPDIR: join(launch, "tmp"),
    XDG_CONFIG_HOME: join(launch, "xdg", "config"),
    XDG_DATA_HOME: join(launch, "xdg", "data"),
    XDG_CACHE_HOME: join(launch, "xdg", "cache"),
    XDG_STATE_HOME: join(launch, "xdg", "state"),
    GIT_CONFIG_GLOBAL: join(launch, "gitconfig"),
    GIT_CONFIG_NOSYSTEM: "1",
    NODE_V8_COVERAGE: "",
    COPILOT_HOME: copilotHome,
    ...(WINDOWS ? { HOMEDRIVE: home.slice(0, 2), HOMEPATH: home.slice(2) } : {}),
  };
}

/** A run folder laid out as the in-project probes lay theirs: project/, COPILOT_HOME in it. */
function inProjectRun() {
  const root = tempDir("hkn-copilot-launch-");
  const project = join(root, "project");
  mkdirSync(project);
  const home = join(project, ".copilot-home");
  return { root, project, home, launch: copilotLaunch(root, { home }) };
}

describe("a Copilot launch (isolation.mjs)", () => {
  it("gives a start exactly its own values and the host's harmless names, nothing else", () => {
    const run = inProjectRun();
    const env = copilotEnvironment(run.launch, run.project, {
      extra: { HOOKNOSTIC_PROBE_SET: "set-value" },
      env: host,
    });
    expect(env).toEqual({
      Path: "C:\\Windows",
      HKN_SYNTHETIC: "kept",
      ...launchValues(run.root, run.home),
      HOOKNOSTIC_PROBE_SET: "set-value",
    });
  });

  it("drops GH_*, GITHUB_SERVER_URL and GITHUB_API_URL in every spelling, on top of the shared launch", () => {
    expect(COPILOT_DROP.map(String)).toEqual(["/^GH_/i", "GITHUB_SERVER_URL", "GITHUB_API_URL"]);
    const run = inProjectRun();
    const env = copilotEnvironment(run.launch, run.project, { env: host });
    for (const name of ["Gh_Host", "Gh_Config_Dir", "Gh_Repo", "Github_Server_Url", "github_api_url"])
      expect(
        Object.keys(env).filter((key) => key.toUpperCase() === name.toUpperCase()),
        name,
      ).toEqual([]);
  });

  it("keeps the launch's temp, home and git config out of the git project, in <root>/tmp", () => {
    const run = inProjectRun();
    const env = copilotEnvironment(run.launch, run.project, { env: host });
    for (const name of [
      "TEMP",
      "TMP",
      "TMPDIR",
      "HOME",
      "APPDATA",
      "LOCALAPPDATA",
      "XDG_CACHE_HOME",
      "GIT_CONFIG_GLOBAL",
    ]) {
      expect(env[name].startsWith(run.project), name).toBe(false);
      expect(env[name].startsWith(join(run.root, "tmp")), name).toBe(true);
    }
  });

  it("passes on only the names --pass names, read as the child reads them, and refuses one that is not set", () => {
    const run = inProjectRun();
    const own = { COPILOT_GITHUB_TOKEN: "passed-token", ...host };
    const env = copilotEnvironment(run.launch, run.project, { pass: ["COPILOT_GITHUB_TOKEN"], env: own });
    expect(env["COPILOT_GITHUB_TOKEN"]).toBe("passed-token");
    // The inherited mixed spelling goes; the named one alone reaches the child.
    expect(Object.keys(env).filter((key) => key.toUpperCase() === "COPILOT_GITHUB_TOKEN")).toEqual([
      "COPILOT_GITHUB_TOKEN",
    ]);
    expect(() => copilotEnvironment(run.launch, run.project, { pass: ["HKN_NOT_SET_ANYWHERE"], env: host })).toThrow(
      /HKN_NOT_SET_ANYWHERE was named to pass to the harness, but it is not set/,
    );
  });

  it("sets a runner's own setting over a passed one, and over the launch's", () => {
    const run = inProjectRun();
    const env = copilotEnvironment(run.launch, run.project, {
      pass: ["COPILOT_MODEL"],
      extra: { COPILOT_MODEL: "runner-model" },
      env: { ...host, COPILOT_MODEL: "passed-model" },
    });
    expect(env["COPILOT_MODEL"]).toBe("runner-model");
  });

  it("unsets an inherited name given null, in every spelling, and refuses to unset one of the launch's own", () => {
    const run = inProjectRun();
    const inherited = { ...host, Hooknostic_Probe_Set: "inherited", HOOKNOSTIC_PROBE_SET: "inherited" };
    expect(copilotEnvironment(run.launch, run.project, { env: inherited })["HOOKNOSTIC_PROBE_SET"]).toBe("inherited");
    const env = copilotEnvironment(run.launch, run.project, { extra: { HOOKNOSTIC_PROBE_SET: null }, env: inherited });
    expect(Object.keys(env).filter((key) => key.toUpperCase() === "HOOKNOSTIC_PROBE_SET")).toEqual([]);
    // A passed name given null goes too.
    const passed = copilotEnvironment(run.launch, run.project, {
      pass: ["COPILOT_GITHUB_TOKEN"],
      extra: { COPILOT_GITHUB_TOKEN: null },
      env: { ...host, COPILOT_GITHUB_TOKEN: "passed-token" },
    });
    expect(passed["COPILOT_GITHUB_TOKEN"]).toBeUndefined();
    expect(() => copilotEnvironment(run.launch, run.project, { extra: { home: null }, env: host })).toThrow(
      /home is the launch's own setting; it cannot be unset/,
    );
  });

  it("refuses a start outside the run folder, and a COPILOT_HOME that leads out of it", () => {
    const run = inProjectRun();
    const outside = tempDir("hkn-copilot-outside-");
    expect(() => copilotEnvironment(run.launch, outside, { env: host })).toThrow(/is not inside the scratch folder/);
    expect(() => copilotLaunch(run.root, { home: join(outside, ".copilot-home") })).toThrow(
      /is not inside the scratch folder/,
    );
  });

  it("refuses a start once COPILOT_HOME is redirected out of the run folder, with stand-in folders", (context) => {
    const root = tempDir("hkn-copilot-redirect-");
    const outside = tempDir("hkn-copilot-redirect-outside-");
    const project = join(root, "project");
    mkdirSync(project);
    const launch = copilotLaunch(root);
    expect(() => copilotEnvironment(launch, project, { env: host })).not.toThrow();
    rmSync(join(root, "copilot-home"), { recursive: true });
    try {
      symlinkSync(outside, join(root, "copilot-home"), WINDOWS ? "junction" : "dir");
    } catch (error) {
      if (!["EPERM", "EACCES", "ENOTSUP", "ENOSYS"].includes(error?.code)) throw error;
      context.skip(`this host cannot create a link: ${error.code}`);
    }
    expect(() => copilotEnvironment(launch, project, { env: host })).toThrow(
      /COPILOT_HOME=.* is not inside the scratch folder/,
    );
  });
});

describe("--pass (takePass)", () => {
  it("takes repeated and comma-separated names, and refuses a --pass with no name", () => {
    expect(takePass(["mode", "--pass", "A,B", "--pass", "C"])).toEqual({ pass: ["A", "B", "C"], rest: ["mode"] });
    expect(() => takePass(["mode", "--pass"])).toThrow(/--pass needs a variable name/);
    expect(() => takePass(["--pass", "--prompt", "x"])).toThrow(/--pass needs a variable name/);
  });
});

describe("Copilot's --version read (copilotVersion)", () => {
  it("starts in a work folder of a fresh run folder of its own, its homes there, auto-update off", () => {
    const parent = tempDir("hkn-copilot-version-parent-");
    // A stand-in at the child boundary: a real process, started with exactly
    // the folder and environment copilotVersion passes, reports what it finds.
    const report =
      'const e = process.env; process.stdout.write(JSON.stringify({ cwd: process.cwd(), home: e.HOME, profile: e.USERPROFILE, drive: e.HOMEDRIVE ?? null, path: e.HOMEPATH ?? null, copilotHome: e.COPILOT_HOME, temp: e.TEMP, local: e.LOCALAPPDATA, update: e.COPILOT_AUTO_UPDATE ?? null, gh: e.GH_CONFIG_DIR ?? null, token: e.COPILOT_GITHUB_TOKEN ?? null }) + "\\n")';
    const exec = (command, args, options) => execFileSync(process.execPath, ["-e", report], options);
    const previous = { gh: process.env.GH_CONFIG_DIR, token: process.env.COPILOT_GITHUB_TOKEN };
    process.env.GH_CONFIG_DIR = "/account/.config/gh";
    process.env.COPILOT_GITHUB_TOKEN = "placeholder";
    let seen;
    try {
      seen = JSON.parse(copilotVersion("copilot", parent, { exec }));
    } finally {
      for (const [name, value] of [
        ["GH_CONFIG_DIR", previous.gh],
        ["COPILOT_GITHUB_TOKEN", previous.token],
      ]) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
    // One new run folder directly in `parent`: its work folder, and the
    // launch's own folders beside it.
    const root = join(seen.cwd, "..");
    expect(join(root, "..")).toBe(parent);
    expect(seen.cwd).toBe(join(root, "work"));
    expect(seen).toMatchObject({
      home: join(root, "tmp", "home"),
      profile: join(root, "tmp", "home"),
      copilotHome: join(root, "copilot-home"),
      temp: join(root, "tmp", "tmp"),
      local: join(root, "tmp", "home", "AppData", "Local"),
      update: "false",
      gh: null,
      token: null,
    });
    if (WINDOWS) expect(`${seen.drive}${seen.path}`).toBe(join(root, "tmp", "home"));
  });
});

describe("the interrupt probe's launch (interrupt/copilot-env.mjs)", () => {
  function interruptRun() {
    const root = tempDir("hkn-interrupt-copilot-");
    const project = join(root, "project");
    const home = join(root, "copilot-home");
    const captureDir = join(root, "captured");
    mkdirSync(project);
    mkdirSync(captureDir);
    return { root, project, home, captureDir, launch: interruptLaunch({ root, home, captureDir }) };
  }
  const LOOPBACK = {
    COPILOT_PROVIDER_BASE_URL: "http://127.0.0.1:9/v1",
    COPILOT_PROVIDER_TYPE: "openai",
    COPILOT_PROVIDER_WIRE_API: "completions",
    COPILOT_PROVIDER_API_KEY: "hooknostic-playback",
    COPILOT_MODEL: "hooknostic-playback",
    COPILOT_PROVIDER_MODEL_ID: "gpt-5.4",
    COPILOT_PROVIDER_WIRE_MODEL: "hooknostic-playback",
    COPILOT_PROVIDER_MAX_PROMPT_TOKENS: "128000",
    COPILOT_PROVIDER_MAX_OUTPUT_TOKENS: "8192",
  };

  it("gives a case exactly its launch, its record folder and the loopback settings", () => {
    const run = interruptRun();
    const env = copilotEnvironment(run.launch, run.project, { extra: LOOPBACK, env: host });
    expect(env).toEqual({
      Path: "C:\\Windows",
      HKN_SYNTHETIC: "kept",
      ...launchValues(run.root, run.home),
      HKN_CAPTURE_DIR: run.captureDir,
      ...LOOPBACK,
    });
    // The probe's own builder gives the same, from this process's environment.
    const own = copilotInterruptEnvironment(run, "http://127.0.0.1:9");
    expect(Object.fromEntries(Object.keys(LOOPBACK).map((name) => [name, own[name]]))).toEqual(LOOPBACK);
    expect(own["HKN_CAPTURE_DIR"]).toBe(run.captureDir);
  });

  it("drops every GITHUB_* name too, as its own base did, names that are no credential included", () => {
    const run = interruptRun();
    const env = copilotEnvironment(run.launch, run.project, {
      env: { ...host, Github_Workspace: "/account/work", GITHUB_REPOSITORY: "placeholder/placeholder" },
    });
    expect(Object.keys(env).filter((name) => /^GITHUB_/i.test(name))).toEqual([]);
  });

  it("checks where the record folder resolves at each start: one redirected after setup is refused", (context) => {
    const run = interruptRun();
    const outside = tempDir("hkn-interrupt-records-outside-");
    expect(() => copilotInterruptEnvironment(run, "http://127.0.0.1:9")).not.toThrow();
    rmSync(run.captureDir, { recursive: true });
    try {
      symlinkSync(outside, run.captureDir, WINDOWS ? "junction" : "dir");
    } catch (error) {
      if (!["EPERM", "EACCES", "ENOTSUP", "ENOSYS"].includes(error?.code)) throw error;
      context.skip(`this host cannot create a link: ${error.code}`);
    }
    expect(() => copilotInterruptEnvironment(run, "http://127.0.0.1:9")).toThrow(
      /HKN_CAPTURE_DIR=.* is not inside the scratch folder/,
    );
  });

  it("starts in a --scratch project outside the run folder only where the case names it as the work root", () => {
    const run = interruptRun();
    const named = tempDir("hkn-interrupt-named-scratch-");
    expect(() => copilotInterruptEnvironment({ ...run, project: named }, "http://127.0.0.1:9")).toThrow(
      /working folder .* is not inside the scratch folder/,
    );
    expect(() =>
      copilotInterruptEnvironment({ ...run, project: named, workRoot: named }, "http://127.0.0.1:9"),
    ).not.toThrow();
  });
});

describe("reply-surrogates' Copilot launch (reply-surrogates/copilot-env.mjs)", () => {
  it("gives a case exactly its launch and its settings, and none of the driver's families", () => {
    const root = tempDir("hkn-surrogate-copilot-");
    const project = join(root, "project");
    const home = join(root, "home");
    mkdirSync(project);
    const launch = copilotSurrogateLaunch({ root, home });
    const settings = {
      HKN_SURROGATE_LOG: join(root, "probe.log"),
      COPILOT_HOME: home,
      COPILOT_PROVIDER_BASE_URL: "http://127.0.0.1:9/v1",
      COPILOT_PROVIDER_TYPE: "openai",
      COPILOT_PROVIDER_WIRE_API: "completions",
      COPILOT_PROVIDER_API_KEY: "hkn-surrogate",
      COPILOT_MODEL: "hooknostic-playback",
      COPILOT_PROVIDER_MODEL_ID: "gpt-5.4",
      COPILOT_PROVIDER_WIRE_MODEL: "hooknostic-playback",
      COPILOT_PROVIDER_MAX_PROMPT_TOKENS: "128000",
      COPILOT_PROVIDER_MAX_OUTPUT_TOKENS: "8192",
    };
    const env = copilotEnvironment(launch, project, {
      extra: settings,
      env: { ...host, Github_Workspace: "/account/work", Codex_Thread_Id: "placeholder" },
    });
    expect(env).toEqual({ Path: "C:\\Windows", HKN_SYNTHETIC: "kept", ...launchValues(root, home), ...settings });
    // The driver's own builder gives the same settings.
    const own = copilotSurrogateEnvironment({ root, home, project, baseUrl: "http://127.0.0.1:9" });
    expect(Object.fromEntries(Object.keys(settings).map((name) => [name, own[name]]))).toEqual(settings);
  });
});

describe("a Copilot launch's own locations, final and resolved", () => {
  it("cannot be replaced by a passed or runner setting, the home pair included", () => {
    const run = inProjectRun();
    const own = { ...host, TEMP: run.project, HOMEPATH: "\\elsewhere", HOMEDRIVE: "D:" };
    for (const name of ["TEMP", "HOMEPATH", "HOMEDRIVE"]) {
      expect(() => copilotEnvironment(run.launch, run.project, { pass: [name], env: own }), name).toThrow(
        new RegExp(`${name} is the launch's own setting; a passed or runner setting cannot replace it`),
      );
    }
    expect(() =>
      copilotEnvironment(run.launch, run.project, { extra: { Xdg_Cache_Home: join(run.project, "cache") }, env: host }),
    ).toThrow(/Xdg_Cache_Home is the launch's own setting/);
    // The launch's own value, set again, is no replacement.
    expect(() =>
      copilotEnvironment(run.launch, run.project, { extra: { COPILOT_HOME: run.home }, env: host }),
    ).not.toThrow();
  });

  it("takes the launch's own value set again in another spelling, passed or set, and gives the child one key", () => {
    const run = inProjectRun();
    const homes = (env) => Object.keys(env).filter((name) => name.toUpperCase() === "COPILOT_HOME");
    const set = copilotEnvironment(run.launch, run.project, { extra: { Copilot_Home: run.home }, env: host });
    expect(homes(set)).toEqual(["COPILOT_HOME"]);
    expect(set["COPILOT_HOME"]).toBe(run.home);
    const passed = copilotEnvironment(run.launch, run.project, {
      pass: ["Copilot_Home"],
      env: { Path: "C:\\Windows", Copilot_Home: run.home },
    });
    expect(homes(passed)).toEqual(["COPILOT_HOME"]);
    expect(passed["COPILOT_HOME"]).toBe(run.home);
    // Another value in another spelling is still a replacement.
    expect(() =>
      copilotEnvironment(run.launch, run.project, { extra: { Copilot_Home: join(run.root, "other-home") }, env: host }),
    ).toThrow(/Copilot_Home is the launch's own setting; a passed or runner setting cannot replace it/);
  });

  it("checks a state location a setting supplies: inside the run folder or refused", () => {
    const run = inProjectRun();
    const outside = tempDir("hkn-copilot-runtime-outside-");
    expect(() =>
      copilotEnvironment(run.launch, run.project, {
        pass: ["XDG_RUNTIME_DIR"],
        env: { ...host, XDG_RUNTIME_DIR: outside },
      }),
    ).toThrow(/XDG_RUNTIME_DIR=.* is not inside the run folder/);
    expect(() =>
      copilotEnvironment(run.launch, run.project, { extra: { CODEX_HOME: join(run.root, "codex-home") }, env: host }),
    ).not.toThrow();
  });

  it("refuses a start once the launch's temp is redirected into the project, with stand-in folders", (context) => {
    const run = inProjectRun();
    expect(() => copilotEnvironment(run.launch, run.project, { env: host })).not.toThrow();
    const temp = join(run.root, "tmp", "tmp");
    rmSync(temp, { recursive: true });
    try {
      symlinkSync(run.project, temp, WINDOWS ? "junction" : "dir");
    } catch (error) {
      if (!["EPERM", "EACCES", "ENOTSUP", "ENOSYS"].includes(error?.code)) throw error;
      context.skip(`this host cannot create a link: ${error.code}`);
    }
    expect(() => copilotEnvironment(run.launch, run.project, { env: host })).toThrow(
      /TEMP=.* does not resolve inside the launch's own folder/,
    );
  });

  it("refuses a start in a folder that holds the launch's own folder", () => {
    const run = inProjectRun();
    expect(() => copilotEnvironment(run.launch, run.root, { env: host, workRoot: run.root })).toThrow(
      /the launch's own folder .* overlaps the start's folder/,
    );
  });
});

describe("a passed name and a runner's setting in other spellings", () => {
  it("give the child the runner's setting once, in the runner's spelling", () => {
    const run = inProjectRun();
    const env = copilotEnvironment(run.launch, run.project, {
      pass: ["copilot_model"],
      extra: { COPILOT_MODEL: "runner-model" },
      env: { ...host, copilot_model: "passed-model" },
    });
    expect(Object.keys(env).filter((name) => name.toUpperCase() === "COPILOT_MODEL")).toEqual(["COPILOT_MODEL"]);
    expect(env["COPILOT_MODEL"]).toBe("runner-model");
  });

  it("refuse an empty --pass name", () => {
    expect(() => takePass(["--pass", ""])).toThrow(/--pass needs a variable name/);
    expect(() => takePass(["--pass", ","])).toThrow(/--pass needs a variable name/);
    const run = inProjectRun();
    expect(() => copilotEnvironment(run.launch, run.project, { pass: [""], env: host })).toThrow(
      /--pass needs a variable name/,
    );
  });
});

/** What each stand-in start was asked to run. */
const asked = [];

/** A stand-in at the child boundary: a real Node child reports the names asked for, its folder and HOME. */
function reporter(names) {
  const report = `process.stdout.write(JSON.stringify({ cwd: process.cwd(), home: process.env.HOME ?? null, seen: Object.fromEntries(${JSON.stringify(
    names,
  )}.map((n) => [n, Object.keys(process.env).filter((k) => k.toUpperCase() === n.toUpperCase()).map((k) => process.env[k])])) }) + "\\n")`;
  // The child is Node itself, started without a shell whatever the caller asks
  // (scratchNpmRoot asks for one, to run npm.cmd); the shell is recorded.
  return (command, args, { shell, ...options }) => {
    asked.push({ command, args, shell: shell ?? false });
    return execFileSync(process.execPath, ["-e", report], options);
  };
}

/** Runs `body` with `planted` in this process's environment, restoring it afterwards. */
function withPlanted(planted, body) {
  const previous = Object.fromEntries(Object.keys(planted).map((name) => [name, process.env[name]]));
  Object.assign(process.env, planted);
  try {
    return body();
  } finally {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

describe("the indirect runners' version reads drop their own families", () => {
  it.each([
    ["interrupt", INTERRUPT_DROP],
    ["reply-surrogates", SURROGATE_DROP],
  ])("%s's: a planted GITHUB_WORKSPACE reaches the generic read's child and not theirs", (_, drop) => {
    const parent = tempDir("hkn-copilot-version-drop-");
    const read = (options) =>
      JSON.parse(
        withPlanted({ GITHUB_WORKSPACE: "/account/work" }, () =>
          copilotVersion("copilot", parent, { ...options, exec: reporter(["GITHUB_WORKSPACE"]) }),
        ),
      );
    expect(read({}).seen.GITHUB_WORKSPACE).toEqual(["/account/work"]);
    expect(read({ drop: [...drop] }).seen.GITHUB_WORKSPACE).toEqual([]);
  });

  it("is what each runner's read passes", () => {
    expect(code(".capture/interrupt/copilot-pty.mjs")).toContain(
      "copilotVersion(BIN, tmpdir(), { drop: [...INTERRUPT_DROP] })",
    );
    expect(code(".capture/reply-surrogates/drive.mjs").replace(/\s+/g, " ")).toContain(
      'HARNESS === "copilot" ? copilotVersion(BIN, SCRATCH, { drop: [...SURROGATE_DROP] }) : claudeVersion(),',
    );
  });
});

describe("copilotVersion's run folder", () => {
  it("is removed after a read that returns and after one that throws", () => {
    const parent = tempDir("hkn-copilot-version-clean-");
    expect(copilotVersion("copilot", parent, { exec: () => "GitHub Copilot CLI 9.9.9\n" })).toBe(
      "GitHub Copilot CLI 9.9.9",
    );
    expect(readdirSync(parent)).toEqual([]);
    expect(() =>
      copilotVersion("copilot", parent, {
        exec: () => {
          throw new Error("stand-in exited 1");
        },
      }),
    ).toThrow(/stand-in exited 1/);
    expect(readdirSync(parent)).toEqual([]);
  });
});

describe("the binary discovery's npm lookup (scratchNpmRoot)", () => {
  it("runs npm in a scratch home of its own, without the account's npm settings, and removes it", () => {
    const parent = tempDir("hkn-copilot-npm-root-parent-");
    const seen = JSON.parse(
      withPlanted(
        {
          npm_config_prefix: "/account/npm",
          NPM_CONFIG_USERCONFIG: "/account/.npmrc",
          COREPACK_HOME: "/account/corepack",
          Gh_Config_Dir: "/account/.config/gh",
          Github_Server_Url: "https://github.example.invalid",
          github_api_url: "https://api.github.example.invalid",
          Prefix: "/account/prefix",
          DestDir: "/account/destdir",
        },
        () =>
          scratchNpmRoot({
            parent,
            exec: reporter([
              "npm_config_prefix",
              "npm_config_userconfig",
              "COREPACK_HOME",
              "GH_CONFIG_DIR",
              "GITHUB_SERVER_URL",
              "GITHUB_API_URL",
              "PREFIX",
              "DESTDIR",
              "APPDATA",
            ]),
          }),
      ),
    );
    const root = join(seen.cwd, "..");
    expect(join(root, "..")).toBe(parent);
    expect(seen.home).toBe(join(root, "tmp", "home"));
    expect(seen.seen).toEqual({
      npm_config_prefix: [],
      npm_config_userconfig: [],
      COREPACK_HOME: [],
      GH_CONFIG_DIR: [],
      GITHUB_SERVER_URL: [],
      GITHUB_API_URL: [],
      PREFIX: [],
      DESTDIR: [],
      APPDATA: [join(root, "tmp", "home", "AppData", "Roaming")],
    });
    expect(existsSync(root)).toBe(false);
    expect(asked.at(-1)).toEqual({ command: "npm", args: ["root", "-g"], shell: true });
  });

  // The real npm beside this Node, which starts no harness. With POSIX
  // defaults npm's config loader takes its global prefix from PREFIX and reads
  // <PREFIX>/etc/npmrc, whose `prefix` would then name the folder `npm root -g`
  // reports. On Windows the npmrc bundled with Node fixes the prefix to
  // %APPDATA%\npm, so a planted PREFIX moves nothing there (observed with npm
  // 11 on Windows 11) and this test shows only that the lookup is not
  // redirected. The stand-in test above shows PREFIX never reaches npm on
  // any platform.
  it("cannot be redirected by a planted PREFIX and its npmrc", (context) => {
    const planted = tempDir("hkn-copilot-npm-planted-prefix-");
    const marker = tempDir("hkn-copilot-npm-marker-");
    mkdirSync(join(planted, "etc"));
    writeFileSync(join(planted, "etc", "npmrc"), `prefix=${marker.replaceAll("\\", "/")}\n`);
    let reported;
    try {
      reported = withPlanted({ PREFIX: planted }, () => scratchNpmRoot({ parent: tempDir("hkn-copilot-npm-real-") }));
    } catch (error) {
      if (/ENOENT|not recognized|not found/i.test(String(error?.message)))
        context.skip(`no npm here: ${error.message}`);
      throw error;
    }
    const canonical = (path) => path.replaceAll("\\", "/").toLowerCase();
    expect(canonical(reported)).not.toContain(canonical(marker));
    expect(canonical(reported)).not.toContain(canonical(planted));
  }, 120_000);

  it("is what binary discovery uses; only the stop probes ask for the account's real prefix", () => {
    for (const file of [".capture/copilot/probe.mjs", ".capture/copilot/interactive-skill-probe.mjs"]) {
      expect(code(file), file).toContain("roots.push(scratchNpmRoot());");
      expect(code(file), file).not.toMatch(/npmGlobalModules/);
    }
    // To refuse a COPILOT_BINARY in the account's global install (assertScratchInstall).
    for (const file of [
      ".capture/copilot/stop-prevent-probe.mjs",
      ".capture/copilot/stop-transcript-probe.mjs",
      ".capture/copilot/stop-transcript-provider-probe.mjs",
    ])
      expect(code(file), file).toMatch(/assertScratchInstall\([^;]*npmGlobalModules\(\)\);/);
  });
});

describe("reply-surrogates' Copilot case environment, in every spelling", () => {
  // Carried over from the retired surrogateEnvironment's test, onto the live
  // builder: what the driver filters goes in every spelling, each name it sets
  // reaches the child once, and Claude Code's locator does not reach Copilot.
  const removed = [
    "Claude_Code_Entrypoint",
    "ClaudeCode",
    "Ai_Agent",
    "Codex_Thread_Id",
    "Copilot_Agent",
    "Gh_Token",
    "Github_Token",
    "Hkn_Capture_Dir",
    "Traceparent",
  ];
  const set = ["COPILOT_HOME", "COPILOT_PROVIDER_BASE_URL", "HKN_SURROGATE_LOG"];

  it("removes every spelling of what it filters and sets each of its names once", () => {
    const root = tempDir("hkn-surrogate-spellings-");
    const project = join(root, "project");
    const home = join(root, "home");
    mkdirSync(project);
    const base = {
      Path: "C:\\Windows",
      HKN_SYNTHETIC: "kept",
      Claude_Code_Git_Bash_Path: "C:\\Git\\bin\\bash.exe",
      ...Object.fromEntries(removed.map((name) => [name, "inherited"])),
      ...Object.fromEntries(set.map((name) => [name[0] + name.slice(1).toLowerCase(), "inherited"])),
    };
    const env = copilotEnvironment(copilotSurrogateLaunch({ root, home }), project, {
      extra: surrogateSettings({ harness: "copilot", root, home, baseUrl: "http://127.0.0.1:9" }),
      env: base,
    });
    const spellings = (name) => Object.keys(env).filter((key) => key.toUpperCase() === name.toUpperCase());
    for (const name of removed) expect(spellings(name), name).toEqual([]);
    for (const name of set) {
      expect(spellings(name), name).toEqual([name]);
      expect(env[name], name).not.toBe("inherited");
    }
    expect(spellings("CLAUDE_CODE_GIT_BASH_PATH"), "the Git Bash locator").toEqual([]);
    expect(env).toMatchObject({ Path: "C:\\Windows", HKN_SYNTHETIC: "kept" });
  });
});

/** The source of a runner, comments aside. */
function code(file) {
  return readFileSync(fileURLToPath(new URL(`../${file}`, import.meta.url)), "utf8")
    .split("\n")
    .filter((line) => !/^\s*(?:\/\/|\*|\/\*)/.test(line))
    .join("\n");
}

/** Each call of `name(` in `text`, with its whole argument list, whitespace collapsed. */
function calls(text, name) {
  const found = [];
  const pattern = new RegExp(`(?<![\\w.$])${name}\\(`, "g");
  for (const match of text.matchAll(pattern)) {
    let depth = 0;
    let end = match.index + match[0].length - 1;
    for (; end < text.length; end += 1) {
      if (text[end] === "(") depth += 1;
      else if (text[end] === ")" && --depth === 0) break;
    }
    found.push(text.slice(match.index, end + 1).replace(/\s+/g, " "));
  }
  return found;
}

/**
 * Each runner's Copilot starts and the launch it makes: `start` the call that
 * starts Copilot, `count` how many, and for each start its working folder and
 * the environment built for that same folder, as written in the source.
 */
const RUNNERS = [
  {
    file: ".capture/copilot/probe.mjs",
    launch: 'const launch = copilotLaunch(root, { home: join(scratch, ".copilot-home") });',
    root: "const root = mkdtempSync(join(tmpdir(), `hkn-copilot-probe-${options.probe}-`));",
    start: "spawnSync",
    count: 1,
    env: /cwd: scratch, env: copilotEnvironment\(launch, scratch, \{ pass: options\.pass,/,
  },
  {
    file: ".capture/copilot/transport-probe.mjs",
    launch: 'const launch = copilotLaunch(root, { home: join(scratch, ".copilot-home") });',
    root: "const root = mkdtempSync(join(tmpdir(), `hkn-copilot-${name}-`));",
    start: "spawnSync",
    count: 1,
    env: /cwd: scratch, env: copilotEnvironment\(launch, scratch, \{ pass: PASS, extra: \{ HOOKNOSTIC_PROBE_SET: "set-value" \} \}\)/,
  },
  {
    file: ".capture/copilot/project-transport-probe.mjs",
    launch: 'const launch = copilotLaunch(root, { home: join(scratch, ".copilot-home") });',
    root: "const root = mkdtempSync(join(tmpdir(), `hkn-copilot-${name}-`));",
    start: "spawnSync",
    count: 1,
    env: /cwd: scratch, env: copilotEnvironment\(launch, scratch, \{ pass: PASS, extra: \{ HOOKNOSTIC_PROBE_SET: "set-value" \} \}\)/,
  },
  {
    file: ".capture/copilot/interactive-compact-probe.mjs",
    launch: 'const LAUNCH = copilotLaunch(ROOT, { home: join(SCRATCH, ".copilot-home") });',
    root: "const ROOT = mkdtempSync(join(tmpdir(), `hkn-copilot-compact${SUFFIX}-`));",
    start: "startPtyHost",
    count: 1,
    env: /cwd: SCRATCH, env: copilotEnvironment\(LAUNCH, SCRATCH, \{ pass: PASS,/,
  },
  {
    file: ".capture/copilot/interactive-approval-run.mjs",
    launch: 'const LAUNCH = copilotLaunch(ROOT, { home: join(SCRATCH, ".copilot-home") });',
    // The No plan's suffix names the run folder too (--no-plan).
    root: "const ROOT = mkdtempSync(join(tmpdir(), `hkn-copilot-approval-${mode}${suffix}-`));",
    start: "startPtyHost",
    count: 1,
    env: /cwd: SCRATCH, env: \(\(\) => \{ .* return loopbackEnv !== undefined \? loopbackEnv\(\{ launch: LAUNCH, project: SCRATCH \}, own\) : copilotEnvironment\(LAUNCH, SCRATCH, \{ pass: PASS, extra: own \}\); \}\)\(\)/,
  },
  {
    file: ".capture/copilot/interactive-skill-probe.mjs",
    launch: 'const launch = copilotLaunch(root, { home: join(scratch, ".copilot-home") });',
    root: "const root = mkdtempSync(join(tmpdir(), `hkn-copilot-interactive-skill-${mode}-`));",
    start: "startPtyHost|spawnSync",
    count: 2,
    env: /cwd: scratch, env: copilotEnvironment\(launch, scratch, \{ pass: PASS,/,
  },
  {
    file: ".capture/copilot/installed-plugin-probe.mjs",
    launch:
      "const routeLaunch = (name) => copilotLaunch(ROOT, { home: join(ROOT, `home-${name}`), caseRoot: join(ROOT, `tmp-${name}`) });",
    root: 'const ROOT = mkdtempSync(join(tmpdir(), "hkn-copilot-installed-plugin-"));',
    start: "spawn",
    count: 1,
    env: /cwd, env: copilotEnvironment\(launch, cwd, \{ pass: PASS, extra: ROUTE_SETTINGS \}\)/,
  },
  {
    file: ".capture/copilot/surface-probe.mjs",
    launch: "const launch = copilotLaunch(root, { home });",
    root: "const root = mkdtempSync(join(SCRATCH_ROOT, `hkn-copilot-surface-${label}-`));",
    start: "runProcess",
    count: 2,
    env: /cwd: paths\.project, .*env: copilotEnv\(playback\.baseUrl, paths, \{/,
  },
  {
    file: ".capture/copilot/surface-probe-pty.mjs",
    start: "startPtyHost",
    count: 2,
    env: /cwd: paths\.project, env: copilotEnv\(playback\.baseUrl, paths, \{/,
  },
  {
    file: ".capture/copilot/session-start-notify.mjs",
    launch: "const launch = copilotLaunch(root, { home });",
    root: "const root = mkdtempSync(join(tmpdir(), `hkn-copilot-ssn-${label}-`));",
    start: "runProcess",
    count: 1,
    env: /cwd: paths\.project, .*env: copilotEnv\(playback\.baseUrl, paths, hookEnv\(variant, paths\.log\)\)/,
  },
  {
    file: ".capture/copilot/session-start-notify-pty.mjs",
    start: "startPtyHost",
    count: 1,
    env: /cwd: paths\.project, env: copilotEnv\(playback\.baseUrl, paths, \{/,
  },
  {
    // A session's headless `-p` processes (spawn) and its `tui` cases'
    // terminal (startPtyHost); each session's launch is of its own folder in
    // the fresh run folder (pinned with its builder below).
    file: ".capture/copilot/stop-transcript-probe.mjs",
    launch: "const launch = copilotLaunch(root, { home });",
    root: 'const run = freshRunFolder(scratch, "copilot-stop-transcript");',
    start: "spawn|startPtyHost",
    count: 2,
    env: /cwd: paths\.project, env: copilotEnv\(baseUrl, paths, spec[,)]/,
  },
  {
    // The same probe against a real model: a session's headless `-p`
    // processes, each in the session's own launch, with the provider the
    // caller names passed on by name (pinned with its builder below).
    file: ".capture/copilot/stop-transcript-provider-probe.mjs",
    launch: "const launch = copilotLaunch(root, { home });",
    root: 'const run = freshRunFolder(scratch, "copilot-stop-transcript-provider");',
    start: "spawn",
    count: 1,
    env: /cwd: paths\.project, env: copilotEnv\(paths\),/,
  },
  {
    file: ".capture/interrupt/copilot-pty.mjs",
    launch: "const launch = interruptLaunch({ root, home, captureDir });",
    root: "const root = mkdtempSync(join(tmpdir(), `hkn-interrupt-copilot-${label}-`));",
    start: "startPtyHost",
    count: 1,
    env: /cwd: scratch\.project, env: environment\(scratch, proxy\.baseUrl\)/,
  },
  {
    file: ".capture/reply-surrogates/drive.mjs",
    root: "const root = mkdtempSync(join(SCRATCH, `hkn-surrogate-${HARNESS}-`));",
    start: "runProcess",
    count: 1,
    env: /cwd: project, env: environment\(root, home, project, playback\.baseUrl\)/,
  },
];

describe.each(RUNNERS)("$file", ({ file, launch, root, start, count, env }) => {
  const source = code(file);

  it("starts each Copilot with the environment built for that start's own working folder", () => {
    const starts = start
      .split("|")
      .flatMap((name) => calls(source, name))
      .filter((call) => !/^\w+\("git"/.test(call));
    expect(starts, starts.join("\n")).toHaveLength(count);
    for (const call of starts) expect(call).toMatch(env);
  });

  it("makes a run folder of its own and its launch there, and clears no fixed path", () => {
    if (root !== undefined) expect(source).toContain(root);
    if (launch !== undefined) expect(source).toContain(launch);
    // No builder of the old scratch account, and no fixed scratch path cleared.
    expect(source).not.toMatch(/copilotCaptureEnv|runHelper|spawnHelper|helperScratch/);
    expect(source).not.toMatch(/hooknostic-copilot-(?:capture|compact|approval|interactive|installed)/);
    expect(source).not.toMatch(/rmSync\((?:scratch|ROOT|root)\b/);
  });
});

describe("the builders the runners' starts name", () => {
  it("build each environment for the start's own project, from the case's launch", () => {
    expect(code(".capture/copilot/surface-probe.mjs")).toContain(
      "return copilotEnvironment(paths.launch, paths.project, {",
    );
    expect(code(".capture/copilot/session-start-notify.mjs")).toContain(
      "return copilotEnvironment(paths.launch, paths.project, {",
    );
    // The stop-transcript probe's: a session's folder in the run folder, its
    // launch made of it, and offline mode set after every other setting.
    const stopTranscript = code(".capture/copilot/stop-transcript-probe.mjs");
    expect(stopTranscript).toContain("const root = join(run, label);");
    expect(stopTranscript).toContain("return { root, project, home, records, launch, reason, hooks };");
    expect(stopTranscript).toContain("return copilotEnvironment(paths.launch, paths.project, {");
    expect(stopTranscript.replace(/\s+/g, " ")).toMatch(/\.\.\.extra, \.\.\.OFFLINE, \}, \}\); \}/);
    // The same probe against a real model: the same folders, the provider's
    // variables passed on by name and nothing else of this process's, and
    // offline mode set after them, as the runner's own setting. A runner's
    // setting replaces a passed one in any spelling (copilotEnvironment,
    // above), so a passed COPILOT_OFFLINE cannot turn offline mode off.
    const provider = code(".capture/copilot/stop-transcript-provider-probe.mjs");
    expect(provider).toContain("const root = join(run, label);");
    expect(provider).toContain("return { root, project, home, records, launch, hooks };");
    expect(provider.replace(/\s+/g, " ")).toContain(
      'return copilotEnvironment(paths.launch, paths.project, { pass: PASS, extra: { COPILOT_AUTO_UPDATE: "false", COPILOT_ALLOW_ALL: "true", ...OFFLINE }, });',
    );
    expect(provider).toContain('const OFFLINE = Object.freeze({ COPILOT_OFFLINE: "true" });');
    // Its --version read is offline too, and it refuses to start with nothing passed.
    expect(provider).toContain("const BUILD = copilotVersion(BIN, run, { extra: { ...OFFLINE } });");
    expect(provider).toContain("if (PASS.length === 0) throw new Error(");
    // A passed value is read for two things only: the search for a credential
    // in what a session left, and the provider's type, wire and model for the
    // record. Neither puts a value on a command line or in a log line.
    expect(provider.match(/process\.env\b[^\n]*/g)).toEqual([
      "process.env.COPILOT_BINARY;",
      'process.env[name] ?? "" }))',
      "process.env[name] ?? null]),",
    ]);
    expect(provider).toContain('passing ${PASS.join(", ")}`);');
    expect(code(".capture/interrupt/copilot-pty.mjs")).toContain(
      "return copilotInterruptEnvironment(scratch, baseUrl);",
    );
    expect(code(".capture/interrupt/copilot-env.mjs")).toContain(
      "return copilotEnvironment(scratch.launch, scratch.project, { extra: interruptSettings(baseUrl), workRoot: scratch.workRoot });",
    );
  });

  it("start every helper in a launch, checked for its own folder", () => {
    let seen = 0;
    for (const file of RUNNERS.map((runner) => runner.file)) {
      const git = calls(code(file), "runInLaunch").filter((call) => /"git"/.test(call));
      seen += git.length;
      for (const call of git)
        expect(call, file).toMatch(/^runInLaunch\((?:launch|HELPERS), "git", .*\{ cwd(?:: [\w.]+)?[,} ]/);
      // No helper started any other way.
      expect(code(file), file).not.toMatch(/exec(?:File)?Sync\("git"|spawn\("git"/);
    }
    expect(seen).toBeGreaterThan(10);
  });
});
