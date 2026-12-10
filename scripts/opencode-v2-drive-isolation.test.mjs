// .capture/opencode-v2/drive.mjs: the modes added for plugin routes
// (approval, prompt-context, route-*) start every child with scratch homes, a
// scratch working folder and a scrubbed environment (isolation.mjs). No
// harness runs: Node stands in for OpenCode and records what it was given.
import { spawn } from "node:child_process";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { clearTimeout, setTimeout } from "node:timers";
import { fileURLToPath } from "node:url";

import { afterAll, describe, expect, it } from "vitest";

import { canonicalPath } from "../.capture/codex-model-request/runner.mjs";
import {
  assertNoOutwardLinks,
  checkLaunch,
  OPENCODE_ISOLATED_NAMES,
  openCodeCase,
  openCodeEnvironment,
} from "../.capture/opencode-v2/isolation.mjs";

const repo = fileURLToPath(new URL("..", import.meta.url));
const drive = join(repo, ".capture", "opencode-v2", "drive.mjs");
const scratch = mkdtempSync(join(tmpdir(), "hkn-v2-isolation-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/**
 * Inherited names that must never reach OpenCode, in mixed case: every one is
 * removed through a pattern, so in any case on every platform. `AGENT` is a
 * whole name (scripts/environment-names.mjs): on Windows a child reads any
 * spelling of it, so every spelling goes; elsewhere `Agent` is another
 * variable, and only `AGENT` itself goes ({@link hostile}).
 */
const COMMON = {
  Openai_Api_Key: "leak-openai",
  My_Service_Token: "leak-token",
  Aws_Profile: "leak-profile",
  Google_Application_Credentials: "leak-google",
  ClaudeCode: "1",
  Claude_Code_Entrypoint: "leak-claude",
  Ai_Agent: "leak-agent",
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
/** The hostile names for `platform`, and the one that platform's rules keep. */
const hostile = (platform) =>
  platform === "win32"
    ? { names: { ...COMMON, Agent: "1" }, kept: [] }
    : { names: { ...COMMON, AGENT: "1", Agent: "another variable" }, kept: ["Agent"] };
/** The hostile names `env` still has, matched as a child on `platform` reads them. */
const leaked = (env, platform = process.platform) => {
  const { names, kept } = hostile(platform);
  const fold = (name) => (platform === "win32" ? name.toUpperCase() : name);
  const bad = new Set(
    Object.keys(names)
      .filter((name) => !kept.includes(name))
      .map(fold),
  );
  return Object.keys(env).filter((name) => bad.has(fold(name)));
};

describe("openCodeEnvironment", () => {
  it.each(["win32", "linux"])(
    "removes credential, selector, session, OPENCODE, GIT, NODE, XDG, proxy and npm names by %s's rules",
    (platform) => {
      const { names, kept } = hostile(platform);
      const env = openCodeEnvironment(
        { PATH: "/bin", HKN_PROBE: "kept", ...names },
        { HOME: "/case/home", NODE_V8_COVERAGE: "", GIT_CONFIG_NOSYSTEM: "1" },
        { platform },
      );
      expect(leaked(env, platform)).toEqual([]);
      for (const name of kept) expect(env[name], `${name} is another variable on ${platform}`).toBe(names[name]);
      expect(env).toMatchObject({ PATH: "/bin", HKN_PROBE: "kept", HOME: "/case/home", NODE_V8_COVERAGE: "" });
    },
  );

  it("replaces every inherited spelling of a name the case sets on Windows, and only that name elsewhere", () => {
    const inherited = { Home: "/real", home: "/real" };
    const windows = openCodeEnvironment(inherited, { HOME: "/case/home" }, { platform: "win32" });
    expect(Object.keys(windows).filter((name) => name.toUpperCase() === "HOME")).toEqual(["HOME"]);
    const linux = openCodeEnvironment({ ...inherited, HOME: "/real" }, { HOME: "/case/home" }, { platform: "linux" });
    expect(linux).toMatchObject({ Home: "/real", home: "/real", HOME: "/case/home" });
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

describe.each(["win32", "linux"])("checkLaunch, by %s's rules", (platform) => {
  const root = join(scratch, `launch-${platform}`);
  const values = openCodeCase(root, join(root, "project"));
  const env = openCodeEnvironment({ PATH: "/bin" }, values, { platform });
  const project = join(root, "project");
  it("accepts the case's own environment in its project", () => {
    expect(() => checkLaunch({ cwd: project, env, root, values, platform })).not.toThrow();
  });
  it("refuses a working folder outside the case, a credential selector and a home elsewhere", () => {
    expect(() => checkLaunch({ cwd: repo, env, root, values, platform })).toThrow(/working folder/);
    expect(() => checkLaunch({ cwd: project, env: { ...env, GCLOUD_PROJECT: "x" }, root, values, platform })).toThrow(
      /inherited/,
    );
    expect(() =>
      checkLaunch({
        cwd: project,
        env: { ...env, APPDATA: tmpdir() },
        root,
        values: { ...values, APPDATA: tmpdir() },
        platform,
      }),
    ).toThrow(/not inside the scratch folder/);
  });
  it("refuses a second spelling of a name the case sets, which the shared check does on every platform", () => {
    // Stricter than the scrub on POSIX, where `Home` is another variable: the
    // runner's assertIsolated compares spellings without case everywhere.
    expect(() => checkLaunch({ cwd: project, env: { ...env, Home: "/real" }, root, values, platform })).toThrow(
      /must be set once/,
    );
  });
  it("refuses a selector in another case on Windows, and only its exact name elsewhere", () => {
    const launch = () => checkLaunch({ cwd: project, env: { ...env, Gcloud_Project: "x" }, root, values, platform });
    if (platform === "win32") expect(launch).toThrow(/inherited/);
    else expect(launch).not.toThrow();
  });
});

/** Runs the drive in `mode` with Node standing in for OpenCode; returns what each child recorded. */
async function driveWithStandIn(mode, { name = mode, plant } = {}) {
  const root = join(scratch, `case-${name}`);
  const project = join(root, "project");
  mkdirSync(project, { recursive: true });
  // `node serve ...` and `node run ...` load these from the working folder.
  const standIn = [
    'const fs = process.getBuiltinModule("node:fs");',
    "fs.appendFileSync(process.argv[1] + '.jsonl', JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), env: process.env }) + '\\n');",
    "console.log('http://127.0.0.1:9');",
  ].join("\n");
  for (const file of ["serve", "run"]) writeFileSync(join(project, file), standIn);
  plant?.(root);
  const hostEnv = {
    ...process.env,
    ...hostile(process.platform).names,
    HKN_OPENCODE_BINARY: process.execPath,
    HKN_CAPTURE_ROOT: root,
  };
  for (const name of Object.keys(hostEnv)) if (/^HOOKNOSTIC_PLAYBACK$/i.test(name)) delete hostEnv[name];
  const code = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--experimental-strip-types", drive, mode], {
      cwd: scratch,
      env: hostEnv,
      stdio: "ignore",
    });
    const timer = setTimeout(() => child.kill(), 90_000);
    child.on("error", reject);
    child.on("exit", (exitCode) => {
      clearTimeout(timer);
      resolve(exitCode);
    });
  });
  const records = ["serve", "run"]
    .map((name) => join(project, `${name}.jsonl`))
    .filter((path) => existsSync(path))
    .flatMap((path) => readFileSync(path, "utf8").trim().split("\n").map(JSON.parse));
  return { root, project, records, code };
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

describe("assertNoOutwardLinks", () => {
  it("accepts a link that stays inside the case and refuses one that leaves it, however deep", () => {
    const root = join(scratch, "links");
    mkdirSync(join(root, "project", "deep"), { recursive: true });
    symlinkSync(join(root, "project"), join(root, "inward"), "junction");
    expect(() => assertNoOutwardLinks(root)).not.toThrow();
    symlinkSync(tmpdir(), join(root, "project", "deep", "out"), "junction");
    expect(() => assertNoOutwardLinks(root)).toThrow(/outside the case root/);
  });
});

describe("drive.mjs, a reused case root", () => {
  it.each([
    ["project/.opencode/plugins", ["project", ".opencode", "plugins"]],
    ["captured", ["captured"]],
  ])(
    "refuses a link at %s that leads outside, before writing or launching",
    async (label, segments) => {
      const outside = join(scratch, `outside-${segments.join("-")}`);
      mkdirSync(outside, { recursive: true });
      const { records, code } = await driveWithStandIn("route-assert", {
        name: `planted-${segments.join("-")}`,
        plant: (root) => {
          const at = join(root, ...segments);
          mkdirSync(dirname(at), { recursive: true });
          symlinkSync(outside, at, "junction");
        },
      });
      expect(readdirSync(outside), `nothing was written through ${label}`).toEqual([]);
      expect(records, "OpenCode was not started").toEqual([]);
      expect(code, "the drive refused").not.toBe(0);
    },
    120_000,
  );
});

/**
 * Whether this host can make a hard link in the scratch folder; where it
 * cannot (some file systems and mounts), the hard-link tests skip and say why.
 */
const hardLinks = (() => {
  const probe = join(scratch, "hard-link-probe");
  try {
    writeFileSync(probe, "probe");
    linkSync(probe, `${probe}-2`);
    return undefined;
  } catch (error) {
    return `this host cannot make a hard link in ${scratch}: ${error.code ?? error.message}`;
  }
})();
if (hardLinks !== undefined) console.warn(`Skipping the hard-link tests: ${hardLinks}`);

describe.skipIf(hardLinks !== undefined)("a hard-linked file in the case root", () => {
  it("is refused by assertNoOutwardLinks", () => {
    const root = join(scratch, "hard-unit");
    mkdirSync(root, { recursive: true });
    const outside = join(scratch, "hard-unit-outside.json");
    writeFileSync(outside, "outside\n");
    linkSync(outside, join(root, "route-control.json"));
    expect(() => assertNoOutwardLinks(root)).toThrow(/2 hard links/);
  });

  it("stops the drive before it writes route-control.json, leaving the other name's bytes", async () => {
    const outside = join(scratch, "hard-drive-outside.json");
    writeFileSync(outside, "the outside file's own bytes\n");
    const { records, code } = await driveWithStandIn("route-assert", {
      name: "planted-hard-link",
      plant: (root) => linkSync(outside, join(root, "route-control.json")),
    });
    expect(readFileSync(outside, "utf8"), "the outside file was not truncated").toBe("the outside file's own bytes\n");
    expect(records, "OpenCode was not started").toEqual([]);
    expect(code, "the drive refused").not.toBe(0);
  }, 120_000);
});
