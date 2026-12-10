// .capture/opencode-v2/drive.mjs: the modes added for plugin routes
// (approval, prompt-context, route-*) start every child with scratch homes, a
// scratch working folder and a scrubbed environment (isolation.mjs). No
// harness runs: Node stands in for OpenCode and records what it was given.
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { clearTimeout, setTimeout } from "node:timers";
import { fileURLToPath } from "node:url";

import { afterAll, describe, expect, it } from "vitest";

import { canonicalPath } from "../.capture/codex-model-request/runner.mjs";
import {
  checkLaunch,
  OPENCODE_ISOLATED_NAMES,
  openCodeCase,
  openCodeEnvironment,
} from "../.capture/opencode-v2/isolation.mjs";

const repo = fileURLToPath(new URL("..", import.meta.url));
const drive = join(repo, ".capture", "opencode-v2", "drive.mjs");
const scratch = mkdtempSync(join(tmpdir(), "hkn-v2-isolation-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** Inherited names that must never reach OpenCode, in mixed case. */
const HOSTILE = {
  Openai_Api_Key: "leak-openai",
  My_Service_Token: "leak-token",
  Aws_Profile: "leak-profile",
  Google_Application_Credentials: "leak-google",
  ClaudeCode: "1",
  Claude_Code_Entrypoint: "leak-claude",
  Ai_Agent: "leak-agent",
  Agent: "1",
  OpenChamber_Agent_Tool_Url: "http://127.0.0.1:9",
  Opencode_Config: "leak-opencode-config",
  Opencode_Session_Id: "leak-session",
  Git_Dir: "leak-git",
  Node_Pending_Deprecation: "1",
  Https_Proxy: "http://127.0.0.1:9",
  http_proxy: "http://127.0.0.1:9",
  Npm_Config_Userconfig: "leak-npmrc",
  Xdg_Runtime_Dir: "leak-xdg",
};
const leaked = (env) =>
  Object.keys(env).filter((name) => Object.keys(HOSTILE).some((bad) => bad.toUpperCase() === name.toUpperCase()));

describe("openCodeEnvironment", () => {
  it("removes credential, selector, session, OPENCODE, GIT, NODE, XDG, proxy and npm names in any case on Windows", () => {
    const env = openCodeEnvironment(
      { PATH: "/bin", HKN_PROBE: "kept", ...HOSTILE },
      { HOME: "/case/home", NODE_V8_COVERAGE: "", GIT_CONFIG_NOSYSTEM: "1" },
      { platform: "win32" },
    );
    expect(leaked(env)).toEqual([]);
    expect(env).toMatchObject({ PATH: "/bin", HKN_PROBE: "kept", HOME: "/case/home", NODE_V8_COVERAGE: "" });
  });

  it("replaces every inherited spelling of a name the case sets", () => {
    const env = openCodeEnvironment({ Home: "/real", home: "/real" }, { HOME: "/case/home" }, { platform: "win32" });
    expect(Object.keys(env).filter((name) => name.toUpperCase() === "HOME")).toEqual(["HOME"]);
  });
});

describe("openCodeCase", () => {
  it("puts every home in the case and OpenCode's data, state and cache beside the project, not in it", () => {
    const root = join(scratch, "beside");
    const values = openCodeCase(root, join(root, "project"));
    for (const name of OPENCODE_ISOLATED_NAMES) expect(relative(root, values[name]).startsWith("..")).toBe(false);
    for (const name of ["XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME", "XDG_CONFIG_HOME"])
      expect(relative(join(root, "project"), values[name]).startsWith("..")).toBe(true);
    expect(values).toMatchObject({ NODE_V8_COVERAGE: "", GIT_CONFIG_NOSYSTEM: "1" });
  });

  it("refuses a junction that leads outside before creating anything", () => {
    const outside = join(scratch, "outside-home");
    mkdirSync(outside, { recursive: true });
    const root = join(scratch, "junctioned");
    mkdirSync(root, { recursive: true });
    symlinkSync(outside, join(root, "home"), "junction");
    expect(() => openCodeCase(root, join(root, "project"))).toThrow(/not inside the scratch folder/);
    expect(readdirSync(root)).toEqual(["home"]);
    expect(readdirSync(outside)).toEqual([]);
  });

  it("refuses a relative root and one with a .. segment", () => {
    expect(() => openCodeCase("relative/case", "relative/case/project")).toThrow(/absolute/);
    // join() would fold the segment away; a caller's string keeps it.
    const dotted = `${scratch}/a/../b`;
    expect(() => openCodeCase(dotted, `${dotted}/project`)).toThrow(/\.\. segment/);
  });
});

describe("checkLaunch", () => {
  const root = join(scratch, "launch");
  const values = openCodeCase(root, join(root, "project"));
  const env = openCodeEnvironment({ PATH: "/bin" }, values, { platform: "win32" });
  const project = join(root, "project");
  it("accepts the case's own environment in its project", () => {
    expect(() => checkLaunch({ cwd: project, env, root, values, platform: "win32" })).not.toThrow();
  });
  it("refuses a working folder outside the case, a second spelling, a credential and a home elsewhere", () => {
    expect(() => checkLaunch({ cwd: repo, env, root, values, platform: "win32" })).toThrow(/working folder/);
    expect(() =>
      checkLaunch({ cwd: project, env: { ...env, Home: "/real" }, root, values, platform: "win32" }),
    ).toThrow(/must be set once/);
    expect(() =>
      checkLaunch({ cwd: project, env: { ...env, Gcloud_Project: "x" }, root, values, platform: "win32" }),
    ).toThrow(/inherited/);
    expect(() =>
      checkLaunch({ cwd: project, env: { ...env, APPDATA: tmpdir() }, root, values: { ...values, APPDATA: tmpdir() } }),
    ).toThrow(/not inside the scratch folder/);
  });
});

/** Runs the drive in `mode` with Node standing in for OpenCode; returns what each child recorded. */
async function driveWithStandIn(mode) {
  const root = join(scratch, `case-${mode}`);
  const project = join(root, "project");
  mkdirSync(project, { recursive: true });
  // `node serve ...` and `node run ...` load these from the working folder.
  const standIn = [
    'const fs = process.getBuiltinModule("node:fs");',
    "fs.appendFileSync(process.argv[1] + '.jsonl', JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), env: process.env }) + '\\n');",
    "console.log('http://127.0.0.1:9');",
  ].join("\n");
  for (const name of ["serve", "run"]) writeFileSync(join(project, name), standIn);
  const hostEnv = { ...process.env, ...HOSTILE, HKN_OPENCODE_BINARY: process.execPath, HKN_CAPTURE_ROOT: root };
  for (const name of Object.keys(hostEnv)) if (/^HOOKNOSTIC_PLAYBACK$/i.test(name)) delete hostEnv[name];
  await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--experimental-strip-types", drive, mode], {
      cwd: scratch,
      env: hostEnv,
      stdio: "ignore",
    });
    const timer = setTimeout(() => child.kill(), 90_000);
    child.on("error", reject);
    child.on("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
  const records = ["serve", "run"]
    .map((name) => join(project, `${name}.jsonl`))
    .filter((path) => existsSync(path))
    .flatMap((path) => readFileSync(path, "utf8").trim().split("\n").map(JSON.parse));
  return { root, project, records };
}

describe("drive.mjs, the modes added for plugin routes", () => {
  it.each(["approval", "prompt-context", "route-assert", "route-assert-run"])(
    "%s starts OpenCode with scratch homes, a scratch working folder and a scrubbed environment",
    async (mode) => {
      const { root, project, records } = await driveWithStandIn(mode);
      expect(records.length, "the stand-in was started").toBeGreaterThan(0);
      const real = canonicalPath(root);
      for (const { cwd, env } of records) {
        expect(canonicalPath(cwd)).toBe(canonicalPath(project));
        for (const name of OPENCODE_ISOLATED_NAMES) {
          const value = Object.entries(env).find(([key]) => key.toUpperCase() === name)?.[1];
          expect(value, name).toBeDefined();
          expect(relative(real, canonicalPath(value)).startsWith(".."), `${name}=${value}`).toBe(false);
        }
        expect(leaked(env)).toEqual([]);
        expect(env.NODE_V8_COVERAGE).toBe("");
        expect(env.GIT_CONFIG_NOSYSTEM).toBe("1");
      }
    },
    120_000,
  );
});
