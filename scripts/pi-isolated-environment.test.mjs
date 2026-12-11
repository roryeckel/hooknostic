// Where and how the pi probes start pi (.capture/pi/isolated-pi.mjs): no
// inherited PI_* variable as the child reads names, so every spelling on
// Windows and the exact names elsewhere; and the `--scratch <dir>` option new
// runners take, with one new folder per case under it (.capture/README.md).
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  caseRoot,
  globalNpmPrefix,
  isolatedPiEnvironment,
  npmPrefixEnvironment,
  removeCaseRoot,
  scratchOption,
  teeEnvironment,
  withoutPiVariables,
} from "../.capture/pi/isolated-pi.mjs";

const tempDirs = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const inherited = {
  PATH: "/bin",
  PI_PACKAGE_DIR: "/inherited/package",
  Pi_Managed_Install_Root: "/inherited/managed",
  pi_coding_agent_session_dir: "/inherited/sessions",
  PIPELINE: "kept",
};

describe("withoutPiVariables", () => {
  it("removes a PI_* variable in every spelling on Windows", () => {
    expect(withoutPiVariables(inherited, { platform: "win32" })).toEqual({ PATH: "/bin", PIPELINE: "kept" });
  });

  it("removes only the exact PI_* names elsewhere, where another spelling is another variable", () => {
    expect(withoutPiVariables(inherited, { platform: "linux" })).toEqual({
      PATH: "/bin",
      Pi_Managed_Install_Root: "/inherited/managed",
      pi_coding_agent_session_dir: "/inherited/sessions",
      PIPELINE: "kept",
    });
  });

  it("leaves the environment it was given unchanged", () => {
    const env = { ...inherited };
    withoutPiVariables(env, { platform: "win32" });
    expect(env).toEqual(inherited);
  });
});

describe("isolatedPiEnvironment", () => {
  it("drops every inherited spelling on Windows before setting its own PI_* values", () => {
    const env = isolatedPiEnvironment(inherited, "/scratch", { platform: "win32" });
    expect(Object.keys(env).filter((name) => /^PI_/i.test(name))).toEqual([
      "PI_CODING_AGENT_DIR",
      "PI_OFFLINE",
      "PI_SKIP_VERSION_CHECK",
    ]);
    expect(env.HOME).toBe("/scratch");
    expect(env.USERPROFILE).toBe("/scratch");
  });
});

describe("teeEnvironment", () => {
  // Spellings a Windows child reads as the names the runner sets.
  const spelled = {
    ...inherited,
    Home: "/inherited/home",
    UserProfile: "/inherited/profile",
    Hkn_Capture_Dir: "/inherited/captured",
    hkn_pi_probe: "mutate-input",
  };
  const OWNED = ["HOME", "USERPROFILE", "HKN_CAPTURE_DIR", "HKN_PI_PROBE"];
  const spellingsOf = (env, name) => Object.keys(env).filter((key) => key.toUpperCase() === name);

  it("removes every inherited spelling on Windows, so the runner chooses the home and the tee's destination", () => {
    const env = teeEnvironment(spelled, "/scratch", "/scratch/captured", "tee", { platform: "win32" });
    for (const name of OWNED) expect(spellingsOf(env, name), name).toEqual([name]);
    expect(env).toMatchObject({
      HOME: "/scratch",
      USERPROFILE: "/scratch",
      HKN_CAPTURE_DIR: "/scratch/captured",
      HKN_PI_PROBE: "tee",
      PI_CODING_AGENT_DIR: join("/scratch", "agent"),
      PATH: "/bin",
    });
  });

  it("keeps other spellings elsewhere, where they are other variables", () => {
    const env = teeEnvironment(spelled, "/scratch", "/scratch/captured", "tee", { platform: "linux" });
    expect(env).toMatchObject({
      Home: "/inherited/home",
      UserProfile: "/inherited/profile",
      Hkn_Capture_Dir: "/inherited/captured",
      hkn_pi_probe: "mutate-input",
      HKN_CAPTURE_DIR: "/scratch/captured",
      HKN_PI_PROBE: "tee",
    });
  });
});

describe("scratchOption", () => {
  it("takes --scratch from any position and resolves it against the working directory", () => {
    expect(scratchOption(["aborted", "--scratch", "rel/dir"])).toEqual({
      scratch: resolve("rel/dir"),
      rest: ["aborted"],
    });
    expect(scratchOption(["--scratch", "rel/dir", "a", "b"])).toEqual({
      scratch: resolve("rel/dir"),
      rest: ["a", "b"],
    });
  });

  it("leaves the arguments as they are without the option", () => {
    expect(scratchOption(["aborted"])).toEqual({ scratch: undefined, rest: ["aborted"] });
  });

  it("refuses --scratch without a folder", () => {
    expect(() => scratchOption(["aborted", "--scratch"])).toThrow("--scratch needs a folder");
  });
});

describe("caseRoot", () => {
  it("gives each case its own new folder inside --scratch, creating it, and leaves it there", () => {
    const parent = mkdtempSync(join(tmpdir(), "hkn-pi-scratch-test-"));
    tempDirs.push(parent);
    const scratch = join(parent, "not-yet");
    const first = caseRoot(scratch, "hkn-pi-test-", "aborted");
    const second = caseRoot(scratch, "hkn-pi-test-", "aborted");
    expect(dirname(first)).toBe(scratch);
    expect(dirname(second)).toBe(scratch);
    expect(first).not.toBe(second);
    removeCaseRoot(scratch, first);
    expect(existsSync(first)).toBe(true);
  });

  it("uses and removes a temporary folder without --scratch", () => {
    const root = caseRoot(undefined, "hkn-pi-test-", "aborted");
    tempDirs.push(root);
    expect(dirname(root)).toBe(tmpdir());
    removeCaseRoot(undefined, root);
    expect(existsSync(root)).toBe(false);
  });
});

describe("npm prefix -g", () => {
  // npm's real configuration, the credentials pi reads in Windows spellings,
  // npm auth values, and an enclosing Claude session's names in mixed case.
  const inherited = {
    PATH: "/bin",
    APPDATA: "/real/appdata",
    USERPROFILE: "/real/profile",
    npm_config_prefix: "/real/npm-prefix",
    npm_config_userconfig: "/real/profile/.npmrc",
    npm_config__authToken: "npm-secret",
    Anthropic_OAuth_Token: "sk-ant-oat-secret",
    Gemini_Api_Key: "gemini-secret",
    Copilot_GitHub_Token: "ghu-secret",
    OPENAI_API_KEY: "sk-secret",
    Claude_Code_Entrypoint: "cli",
    ClaudeCode: "1",
  };

  it("keeps npm's real configuration and drops everything credential-shaped and the Claude session's names", () => {
    expect(npmPrefixEnvironment(inherited, { platform: "win32" })).toEqual({
      PATH: "/bin",
      APPDATA: "/real/appdata",
      USERPROFILE: "/real/profile",
      npm_config_prefix: "/real/npm-prefix",
      npm_config_userconfig: "/real/profile/.npmrc",
      NODE_V8_COVERAGE: "",
    });
  });

  // Shared by every probe that calls scratchRoot(): what the call removes, and
  // what npm keeps to find the real prefix.
  it("removes selectors and NODE_* for every caller, and keeps npm's proxies and configuration", () => {
    const env = npmPrefixEnvironment(
      {
        ...inherited,
        Aws_Profile: "someone",
        Aws_Config_File: "/real/.aws/config",
        Node_Extra_Ca_Certs: "/real/ca.pem",
        Node_V8_Coverage: "/real/coverage",
        HTTPS_PROXY: "http://proxy.example:8080",
        npm_config_proxy: "http://proxy.example:8080",
      },
      { platform: "win32" },
    );
    expect(Object.keys(env).filter((name) => /^(AWS_|NODE_)/i.test(name))).toEqual(["NODE_V8_COVERAGE"]);
    expect(env.NODE_V8_COVERAGE).toBe("");
    expect(env).toMatchObject({
      HTTPS_PROXY: "http://proxy.example:8080",
      npm_config_proxy: "http://proxy.example:8080",
    });
  });

  it("gives npm, a Node child, no inherited NODE_* name in any Windows spelling", () => {
    const env = npmPrefixEnvironment(
      {
        ...inherited,
        Node_Options: "--require /inherited/preload.cjs",
        Node_Path: "/inherited/modules",
        Node_Extra_Ca_Certs: "/inherited/ca.pem",
        Node_Repl_External_Module: "/inherited/repl.cjs",
      },
      { platform: "win32" },
    );
    expect(Object.keys(env).filter((name) => /^NODE_/i.test(name))).toEqual(["NODE_V8_COVERAGE"]);
    expect(env.npm_config_prefix).toBe("/real/npm-prefix");
  });

  it("runs npm with that environment", () => {
    const calls = [];
    const prefix = globalNpmPrefix((command, options) => {
      calls.push({ command, options });
      return "/real/npm-prefix\n";
    }, inherited);
    expect(prefix).toBe("/real/npm-prefix");
    expect(calls).toHaveLength(1);
    expect(calls[0].command).toBe("npm prefix -g");
    expect(calls[0].options.env).toEqual(npmPrefixEnvironment(inherited));
    // Credential-shaped names go in any case on every platform.
    expect(Object.keys(calls[0].options.env).filter((name) => /TOKEN|KEY/i.test(name))).toEqual([]);
  });
});
