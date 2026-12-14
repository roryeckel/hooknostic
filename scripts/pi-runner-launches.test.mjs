// pi's feature probe (.capture/pi/probe-features.mjs) starts pi in a launch of
// each session's run folder (.capture/pi/feature-launch.mjs,
// scripts/isolated-launch.mjs), each start checked by launchedEnvironment as
// it starts. First the launch, built on a planted host environment: what a
// launch removes is gone in every spelling, pi's home is the run folder itself
// as the probe has always had it, and a start outside the run folder is
// refused. Then the probe's source: every start of pi builds its environment
// at the start from that launch, and its version read starts from a launch's
// environment, never this process's. Every value here is a placeholder; no
// harness runs.
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, describe, expect, it } from "vitest";

import { featureLaunch, featureSettings } from "../.capture/pi/feature-launch.mjs";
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

/** What a host may hold that no pi start of the probe gets, in mixed spellings Windows reads as the names. */
const PLANTED = {
  Pi_Coding_Agent_Dir: "/account/.pi/agent",
  PI_SKIP_VERSION_CHECK: "0",
  Gemini_Api_Key: "placeholder",
  OPENAI_BASE_URL: "http://placeholder",
  Ai_Agent: "placeholder",
  Traceparent: "00-placeholder-01",
  ClaudeCode: "1",
  AWS_PROFILE: "placeholder",
  Git_Dir: "/elsewhere/.git",
  Git_Config_Global: "/account/.gitconfig",
  Node_Options: "--require /elsewhere/preload.cjs",
  Https_Proxy: "http://127.0.0.1:9",
  Hkn_Capture_Dir: "/elsewhere/records",
  Xdg_Config_Home: "/elsewhere/config",
  AppData: "/account/AppData/Roaming",
};
const host = { Path: "C:\\Windows", HKN_SYNTHETIC: "kept", ...PLANTED };

describe("a feature session's launch", () => {
  const root = tempDir("hkn-pi-features-launch-");
  const project = join(root, "project");
  const capture = join(root, "captured");
  mkdirSync(project);
  const launch = featureLaunch(root);
  const settings = featureSettings(capture, {
    SHELL: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
  });
  const env = launchedEnvironment(launch, project, settings, host);
  const spelled = (wanted) => Object.keys(env).filter((key) => key.toUpperCase() === wanted.toUpperCase());
  // The names the launch sets itself, once, in place of every inherited spelling.
  const OWN = ["PI_CODING_AGENT_DIR", "GIT_CONFIG_GLOBAL", "XDG_CONFIG_HOME", "APPDATA", "HKN_CAPTURE_DIR"];

  it("removes every spelling of what a launch removes, PI_* among them", () => {
    for (const planted of Object.keys(PLANTED).filter((key) => !OWN.includes(key.toUpperCase())))
      expect(spelled(planted), planted).toEqual([]);
    for (const own of OWN) expect(spelled(own), own).toEqual([own]);
  });

  it("gives pi the run folder as its home, its agent folder inside it, and the tee's record folder", () => {
    expect(env).toMatchObject({
      HOME: root,
      USERPROFILE: root,
      PI_CODING_AGENT_DIR: join(root, "agent"),
      HKN_CAPTURE_DIR: capture,
      HKN_PI_PROBE: "tee",
      SHELL: "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
      Path: "C:\\Windows",
      HKN_SYNTHETIC: "kept",
      NODE_V8_COVERAGE: "",
      GIT_CONFIG_NOSYSTEM: "1",
    });
    for (const own of ["APPDATA", "LOCALAPPDATA", "TEMP", "TMP", "XDG_CONFIG_HOME", "GIT_CONFIG_GLOBAL"])
      expect(env[own]?.startsWith(join(root, "launch")), own).toBe(true);
  });

  it("replaces every inherited spelling of a name a case sets, such as PATH", () => {
    const own = launchedEnvironment(launch, project, featureSettings(capture, { PATH: "C:\\only" }), host);
    expect(Object.keys(own).filter((key) => key.toUpperCase() === "PATH")).toEqual(["PATH"]);
    expect(own["PATH"]).toBe("C:\\only");
  });

  it("refuses a start outside the run folder", () => {
    const outside = tempDir("hkn-pi-features-outside-");
    expect(() => launchedEnvironment(launch, outside, settings, host)).toThrow(/is not inside the scratch folder/);
  });
});

describe("probe-features.mjs's starts", () => {
  const source = readFileSync(fileURLToPath(new URL("../.capture/pi/probe-features.mjs", import.meta.url)), "utf8");
  const code = source.split("\n").filter((line) => !/^\s*(?:\/\/|\*|\/\*)/.test(line));

  it("build each pi start's environment at the start, from the session's launch", () => {
    expect(source).toContain("const launch = featureLaunch(root);");
    expect(source).toContain(
      "const environment = () => launchedEnvironment(launch, project, featureSettings(capture, options.env));",
    );
    // The session and the package install, each with its own environment(),
    // and no environment bound once and reused (`env` shorthand or a binding).
    expect(code.filter((line) => /env: environment\(\)/.test(line))).toHaveLength(2);
    // (A case's own settings, such as `{ settings, env, tools }` for a shell
    // case, are no start's options: only lines with a working folder are.)
    expect(code.filter((line) => /cwd:.*[{,] env ?[,}]|(?:const|let) env = /.test(line))).toEqual([]);
  });

  it("reads pi's version from a launch's environment", () => {
    expect(source).toMatch(
      /isolatedPiVersion\(\s*runProcess,\s*pi,\s*caseEnvironment\(caseLaunch\(\{ scratch: toolFolder\(\), caseRoot: join\(toolFolder\(\), "pi-version", "launch"\) \}\)\)\.env,\s*\)/,
    );
  });

  it("hands this process's environment itself to nothing", () => {
    expect(code.filter((line) => /process\.env(?![\w$.[])/.test(line))).toEqual([]);
    expect(source).not.toMatch(/withoutCredentials\(|withoutPiVariables\(/);
  });
});
