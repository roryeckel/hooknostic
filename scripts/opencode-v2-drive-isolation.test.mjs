// .capture/opencode-v2/drive.mjs: the modes added for plugin routes
// (approval, prompt-context, route-*) start every child through the drive's
// launch (scripts/isolated-launch.mjs, playbackLaunch), checked start by start:
// homes in the run's own folder, the project as working folder, and nothing
// the launch removes. No harness runs: as in scripts/runner-launches.test.mjs,
// a preload in the drive's own process wraps node:child_process, records each
// start of the stand-in path (its folder, the names its environment holds and
// its home values), and starts a Node answerer in its place. No environment is
// printed or kept whole.
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterAll, describe, expect, it } from "vitest";

import { realLocation } from "./drive-capture-session-utils.mjs";
import { registerStandIn, standInTemp } from "./stand-in-run.mjs";

const repo = fileURLToPath(new URL("..", import.meta.url));
const temp = [];
afterAll(() => {
  for (const dir of temp) rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

// The answerer: `serve` names a loopback address no one listens on, so the
// drive's lifecycle fails at its first request, after the start was recorded;
// `--version` prints nothing; anything else exits 0.
const RECORDER = `
import childProcess from "node:child_process";
import { appendFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";

const log = process.env.HKN_TEST_START_LOG;
const standIn = process.env.HKN_TEST_STAND_IN;
const KEPT = ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME", "GIT_CONFIG_GLOBAL", "NODE_V8_COVERAGE", "GIT_CONFIG_NOSYSTEM"];
const ANSWER = 'if (process.argv[1] === "serve") console.log("http://127.0.0.1:9"); process.exit(0);';
for (const name of ["spawn", "spawnSync", "execFile", "execFileSync"]) {
  const original = childProcess[name];
  childProcess[name] = function (command, args, ...rest) {
    if (command !== standIn) return original.call(this, command, args, ...rest);
    const options = rest.find((value) => value !== null && typeof value === "object") ?? {};
    const env = options.env ?? process.env;
    const homes = Object.fromEntries(KEPT.filter((key) => env[key] !== undefined).map((key) => [key, env[key]]));
    appendFileSync(log, JSON.stringify({ args, cwd: options.cwd, names: Object.keys(env), homes }) + "\\n");
    return original.call(this, process.execPath, ["-e", ANSWER, ...(Array.isArray(args) ? args : [])], ...rest);
  };
}
syncBuiltinESMExports();
`;

/**
 * Inherited names that must never reach OpenCode, in mixed case: the launch
 * removes each in any spelling (scripts/isolated-launch.mjs anyCase), and the
 * route modes also drop AGENT and npm's settings.
 */
const HOSTILE = {
  Openai_Api_Key: "leak-openai",
  My_Service_Token: "leak-token",
  Aws_Profile: "leak-profile",
  ClaudeCode: "1",
  Claude_Code_Entrypoint: "leak-claude",
  Ai_Agent: "leak-agent",
  Agent: "1",
  OpenChamber_Agent_Tool_Url: "http://127.0.0.1:9",
  Opencode_Config: "leak-opencode-config",
  Opencode_Session_Id: "leak-session",
  Git_Dir: "leak-git",
  Node_Options: "--no-deprecation",
  Https_Proxy: "http://127.0.0.1:9",
  Npm_Config_Userconfig: "leak-npmrc",
  Xdg_Runtime_Dir: "leak-xdg",
};

/** Runs drive.mjs in `mode` with the stand-in as its OpenCode; returns each recorded start. */
function runDrive(mode) {
  // In the live stand-in run, where a registered stand-in may start under the
  // test runner (scripts/harness-launch.mjs).
  const dir = realpathSync(standInTemp("hkn-v2-routes-"));
  temp.push(dir);
  const preload = join(dir, "record-starts.mjs");
  writeFileSync(preload, RECORDER);
  const standIn = join(dir, "stand-in", process.platform === "win32" ? "opencode.exe" : "opencode");
  mkdirSync(dirname(standIn));
  // A copy of Node, registered as a stand-in: the drive checks the file it is
  // given before it starts it; the preload then starts the answerer instead.
  copyFileSync(process.execPath, standIn);
  chmodSync(standIn, 0o755);
  registerStandIn(standIn);
  const log = join(dir, "starts.jsonl");
  const callerRoot = join(dir, "captures");
  const env = {
    ...process.env,
    ...HOSTILE,
    HKN_CAPTURE_ROOT: callerRoot,
    HKN_OPENCODE_BINARY: standIn,
    HKN_TEST_START_LOG: log,
    HKN_TEST_STAND_IN: standIn,
  };
  for (const name of Object.keys(env)) if (/^HOOKNOSTIC_PLAYBACK(?:_VERSION)?$/i.test(name)) delete env[name];
  const result = spawnSync(
    process.execPath,
    [
      "--experimental-strip-types",
      "--import",
      pathToFileURL(preload).href,
      join(repo, ".capture", "opencode-v2", "drive.mjs"),
      mode,
    ],
    { cwd: dir, env, encoding: "utf8", timeout: 120_000 },
  );
  const output = `${result.stdout}\n${result.stderr}`.slice(-3000);
  const printed = result.stdout.split("\n").find((line) => line.startsWith('{"root"'));
  const starts = existsSync(log)
    ? readFileSync(log, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
    : [];
  return { root: printed === undefined ? undefined : JSON.parse(printed).root, callerRoot, starts, output };
}

describe("drive.mjs, the modes added for plugin routes", () => {
  it.each([
    ["approval", "serve"],
    ["prompt-context", "serve"],
    ["route-assert", "serve"],
    ["route-assert-run", "run"],
  ])(
    "%s starts OpenCode (%s) through the launch, in the run's own folders, with nothing it removes",
    (mode, command) => {
      const { root, callerRoot, starts, output } = runDrive(mode);
      expect(root, output).toBeDefined();
      // A fresh run folder under the caller's root.
      expect(relative(realLocation(callerRoot), realLocation(root)).startsWith(".."), root).toBe(false);
      expect(
        starts.map((start) => start.args[0]),
        output,
      ).toContain(command);
      for (const start of starts) {
        expect(realLocation(start.cwd)).toBe(realLocation(join(root, "project")));
        const upper = start.names.map((name) => name.toUpperCase());
        for (const name of Object.keys(HOSTILE))
          expect(upper, `${name} reached ${start.args[0]}`).not.toContain(name.toUpperCase());
        for (const [name, value] of Object.entries(start.homes)) {
          if (name === "NODE_V8_COVERAGE" || name === "GIT_CONFIG_NOSYSTEM") continue;
          expect(relative(realLocation(root), realLocation(value)).startsWith(".."), `${name}=${value}`).toBe(false);
        }
        expect(start.homes.HOME).not.toBe(homedir());
        expect(start.homes.NODE_V8_COVERAGE).toBe("");
        expect(start.homes.GIT_CONFIG_NOSYSTEM).toBe("1");
      }
    },
    150_000,
  );
});
