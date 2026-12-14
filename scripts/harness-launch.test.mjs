// Under a test runner, a harness starts only as a marked stand-in
// (scripts/harness-stand-ins.mjs), or as the real one in a case that granted it
// by name while HOOKNOSTIC_PLAYBACK selects its lane (scripts/harness-launch.mjs).
// The check is at the launch itself: the file the launch would start, however
// the drive is reached and wherever the name resolves.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterAll, describe, expect, it } from "vitest";

import { runProcess } from "../packages/cli/test/harness-playback.js";
import { deleteNames } from "./environment-names.mjs";
import { checkHarnessLaunch } from "./harness-launch.mjs";
import { DRIFT_HARNESS_BINARIES, registerStandIns, writeStandIns } from "./harness-stand-ins.mjs";
import { standInTemp } from "./stand-in-run.mjs";

const REPO = fileURLToPath(new URL("..", import.meta.url));
const driver = fileURLToPath(new URL("./drive-capture-session.mjs", import.meta.url));
// Inside the live run's folder, where the stand-ins written here are registered.
const root = standInTemp("harness-launch-");
afterAll(() => rmSync(root, { recursive: true, force: true }));
const sep = process.platform === "win32" ? ";" : ":";

// A recorder: appends which launcher ran (its folder's label) to a file.
const recorder = join(root, "recorder.mjs");
writeFileSync(
  recorder,
  'import { appendFileSync } from "node:fs";\nappendFileSync(process.env.HKN_LAUNCH_RECORD, process.argv[2] + "\\n");\nif (process.argv.includes("--version")) process.stdout.write("9.9.9\\n");\nprocess.exit(process.argv.includes("--version") ? 0 : 1);\n',
);

/**
 * Launchers in `folder` for `names` (every harness by default), each
 * recording `label`: marked as stand-ins, or, with `marked: false`, as an
 * installed harness would be, unmarked.
 */
function launchersIn(folder, label, { marked, names = DRIFT_HARNESS_BINARIES }) {
  // Registered below, once written in full: a registration is of the file as it is then.
  writeStandIns(folder, recorder, { names, withName: false, register: false });
  // The label, as the launcher's first argument.
  for (const name of names) {
    const file = join(folder, process.platform === "win32" ? `${name}.cmd` : name);
    const text = readFileSync(file, "utf8");
    writeFileSync(
      file,
      text.replace(
        process.platform === "win32" ? " %*" : ' "$@"',
        process.platform === "win32" ? ` ${label} %*` : ` ${label} "$@"`,
      ),
    );
    if (marked) registerStandIns(file);
  }
  return folder;
}
const launchers = (label, options) => launchersIn(join(root, label), label, options);
const real = launchers("installed", { marked: false });
const stand = launchers("stand-in", { marked: true });
const launcherName = (name) => (process.platform === "win32" ? `${name}.cmd` : name);

/** Runs driveClaude in `scratch` from a process whose working folder is `cwd`. */
async function driveClaudeFrom(cwd, scratch, env) {
  const call = join(root, "drive-claude-from.mjs");
  writeFileSync(
    call,
    'const { driveClaude } = await import(process.argv[2]);\nawait driveClaude(process.argv[3], { url: "http://127.0.0.1:9" }, "Reply.", { scratchRoot: process.argv[3] });\n',
  );
  return run([call, pathToFileURL(driver).href, scratch], env, cwd);
}

const record = (name) => join(root, `${name}.record`);
const ran = (name) => (existsSync(record(name)) ? readFileSync(record(name), "utf8").trim().split("\n") : []);
const pathName = Object.keys(process.env).find((name) => name.toUpperCase() === "PATH") ?? "PATH";
/** This process's environment with `folders` first on PATH, recording to `name`'s record. */
const envWith = (name, folders, extra = {}) => {
  const env = {
    ...process.env,
    [pathName]: [...folders, process.env[pathName] ?? ""].join(sep),
    HKN_LAUNCH_RECORD: record(name),
    ...extra,
  };
  // Never an inherited grant, lane or isolation marker: each case states its own.
  delete env.HKN_REAL_HARNESS;
  delete env.HOOKNOSTIC_PLAYBACK;
  delete env.HOOKNOSTIC_PLAYBACK_NETWORK;
  return { ...env, ...extra };
};
const run = (args, env, cwd = REPO) =>
  runProcess(process.execPath, ["--experimental-strip-types", ...args], { cwd, env, timeoutMs: 120_000 });
/**
 * `env` with a temporary folder of its own, named `name` in this file's root,
 * and what the process left there afterwards (`left()`).
 */
const withTemp = (name, env) => {
  const temp = join(root, `${name}-temp`);
  mkdirSync(temp);
  const own = deleteNames({ ...env }, ["TEMP", "TMP", "TMPDIR"]);
  return { env: { ...own, TEMP: temp, TMP: temp, TMPDIR: temp }, left: () => readdirSync(temp) };
};

describe("a harness launch under a test runner", () => {
  it("refuses a real-looking harness in the child's working folder, and starts it nowhere", async () => {
    const requested = join(root, "cwd-scratch");
    const project = join(requested, "project");
    mkdirSync(project, { recursive: true });
    // An unmarked copilot in the folder the session starts in.
    writeStandIns(project, recorder, { names: ["copilot"], register: false });
    const file = join(project, process.platform === "win32" ? "copilot.cmd" : "copilot");
    writeFileSync(
      file,
      readFileSync(file, "utf8").replace(
        process.platform === "win32" ? " %*" : ' "$@"',
        process.platform === "win32" ? " working-folder %*" : ' working-folder "$@"',
      ),
    );
    const env = envWith("cwd", [stand]);
    if (process.platform === "win32") {
      // cmd looks in the working folder before PATH: that file is what would
      // start, so the check refuses it there.
      expect(() => checkHarnessLaunch("copilot", "copilot", { env, cwd: project })).toThrow(
        /Refusing to start .*copilot under the test runner: it is not a stand-in registered/,
      );
    }
    // The driver runs each session in a fresh folder of its own under the one
    // its caller names (freshRunFolder), and starts nothing planted there.
    await run([driver, "copilot", "--scratch", requested], env);
    expect(ran("cwd")).not.toContain("working-folder");
  }, 150_000);

  it("refuses an absolute HKN_OPENCODE_BINARY that is not a stand-in, before OpenCode v2's drive writes or starts anything", async () => {
    const binary = join(real, process.platform === "win32" ? "opencode.cmd" : "opencode");
    const caseRoot = join(root, "v2-override");
    const result = await run(
      [join(REPO, ".capture/opencode-v2/drive.mjs"), "observe"],
      envWith("v2", [stand], { HKN_OPENCODE_BINARY: binary, HKN_CAPTURE_ROOT: caseRoot }),
    );
    expect(result.code, result.stdout + result.stderr).not.toBe(0);
    expect(result.stdout + result.stderr).toMatch(
      /Refusing to start .*opencode under the test runner: it is not a stand-in registered/,
    );
    expect(ran("v2")).toEqual([]);
  }, 150_000);

  it("refuses a drive reached through nested processes", async () => {
    const inner = join(root, "inner.mjs");
    writeFileSync(
      inner,
      'const { driveClaude } = await import(process.argv[2]);\nawait driveClaude(process.argv[3], { url: "http://127.0.0.1:9" }, "Reply.", { scratchRoot: process.argv[3] });\n',
    );
    const outer = join(root, "outer.mjs");
    writeFileSync(
      outer,
      'import { spawnSync } from "node:child_process";\nconst result = spawnSync(process.execPath, ["--experimental-strip-types", ...process.argv.slice(2)], { stdio: "inherit" });\nprocess.exit(result.status ?? 1);\n',
    );
    const scratch = join(root, "nested-scratch");
    mkdirSync(scratch);
    const result = await run([outer, inner, pathToFileURL(driver).href, scratch], envWith("nested", [real, stand]));
    expect(result.code).not.toBe(0);
    expect(result.stdout + result.stderr).toMatch(
      /Refusing to start .*claude under the test runner: it is not a stand-in registered/,
    );
    expect(ran("nested")).toEqual([]);
  }, 150_000);

  it("refuses a drive reached through a wrapper that computes its command (shell-dialects' version check)", async () => {
    const temp = withTemp(
      "wrapped",
      envWith("wrapped", [real, stand], { HKN_CAPTURE_ROOT: join(root, "wrapped-captured") }),
    );
    const result = await run([join(REPO, ".capture/shell-dialects/drive.mjs"), "claude"], temp.env);
    expect(result.code).not.toBe(0);
    expect(result.stdout + result.stderr).toMatch(
      /Refusing to start .*claude under the test runner: it is not a stand-in registered/,
    );
    expect(ran("wrapped")).toEqual([]);
    // The version check's folder goes with the refused run.
    expect(temp.left()).toEqual([]);
  }, 150_000);

  it("refuses the real pi to a case that inherited HOOKNOSTIC_PLAYBACK=pi without granting it", async () => {
    const scratch = join(root, "inherited-pi");
    const result = await run(
      [driver, "pi", "--transport", "playback", "--scratch", scratch],
      envWith("inherited-pi", [real, stand], { HOOKNOSTIC_PLAYBACK: "pi" }),
    );
    expect(result.stdout + result.stderr).toMatch(
      /Refusing to start .*pi under the test runner: .*no case granted the real pi/,
    );
    expect(ran("inherited-pi")).toEqual([]);
  }, 150_000);

  /** The pi drive with `settings`, recording to `name`; whether the installed pi ran. */
  const drivePi = async (name, settings) => {
    const result = await run(
      [driver, "pi", "--transport", "playback", "--scratch", join(root, name)],
      envWith(name, [real, stand], settings),
    );
    return { output: result.stdout + result.stderr, ran: ran(name) };
  };

  it("refuses a granted real harness when no playback lane is selected", async () => {
    const drive = await drivePi("granted-no-lane", { HKN_REAL_HARNESS: "pi" });
    expect(drive.output).toMatch(
      /Refusing to start .*pi under the test runner: .*does not select the pi lane, though the case granted it/,
    );
    expect(drive.ran).toEqual([]);
  }, 150_000);

  it("refuses a granted real harness when another harness's lane is selected", async () => {
    const drive = await drivePi("granted-other-lane", { HKN_REAL_HARNESS: "pi", HOOKNOSTIC_PLAYBACK: "codex" });
    expect(drive.output).toMatch(
      /Refusing to start .*pi under the test runner: .*does not select the pi lane, though the case granted it/,
    );
    expect(drive.ran).toEqual([]);
  }, 150_000);

  it("refuses a harness other than the one the case granted, though its lane is selected", async () => {
    const drive = await drivePi("granted-other-harness", { HKN_REAL_HARNESS: "claude", HOOKNOSTIC_PLAYBACK: "pi" });
    expect(drive.output).toMatch(/Refusing to start .*pi under the test runner: .*no case granted the real pi/);
    expect(drive.ran).toEqual([]);
  }, 150_000);

  it("resolves a relative PATH entry from the child's working folder, and starts the file it checked", async () => {
    // The driver runs in one folder and the child in another, each with a "rel"
    // folder: a stand-in in the driver's, an unmarked claude in the child's.
    const driverCwd = join(root, "relative-driver");
    const scratch = join(root, "relative-scratch");
    launchersIn(join(driverCwd, "rel"), "driver-folder", { marked: true, names: ["claude"] });
    launchersIn(join(scratch, "rel"), "child-folder", { marked: false, names: ["claude"] });
    const result = await driveClaudeFrom(driverCwd, scratch, envWith("relative", ["rel", stand]));
    // The child would have run its own rel/claude: that is what is checked, and refused.
    expect(ran("relative")).not.toContain("child-folder");
    expect(result.stdout + result.stderr).toMatch(
      /Refusing to start .*claude under the test runner: it is not a stand-in registered/,
    );
  }, 150_000);

  it("refuses a link in a marked folder that leads to an unmarked program", async (ctx) => {
    const folder = launchersIn(join(root, "linked-stand-ins"), "linked-stand-in", {
      marked: true,
      names: DRIFT_HARNESS_BINARIES.filter((name) => name !== "claude"),
    });
    try {
      symlinkSync(join(real, launcherName("claude")), join(folder, launcherName("claude")), "file");
    } catch (error) {
      ctx.skip(
        `this host cannot create a file symbolic link (${error.code}); on Windows that takes Developer Mode or an administrator`,
      );
    }
    const scratch = join(root, "linked-scratch");
    mkdirSync(scratch, { recursive: true });
    const result = await driveClaudeFrom(REPO, scratch, envWith("linked", [folder, stand]));
    expect(ran("linked")).toEqual([]);
    expect(result.stdout + result.stderr).toMatch(
      /Refusing to start .*claude under the test runner: it is not a stand-in registered/,
    );
  }, 150_000);

  it.runIf(process.platform === "win32")(
    "refuses an unmarked program reached through a junction in a marked folder",
    async (ctx) => {
      const folder = launchersIn(join(root, "junction-stand-ins"), "junction-stand-in", {
        marked: true,
        names: ["codex"],
      });
      const junction = join(folder, "installed-bin");
      try {
        symlinkSync(real, junction, "junction");
      } catch (error) {
        ctx.skip(`this host cannot create a junction (${error.code})`);
      }
      const scratch = join(root, "junction-scratch");
      mkdirSync(scratch, { recursive: true });
      const result = await driveClaudeFrom(REPO, scratch, envWith("junction", [junction, stand]));
      expect(ran("junction")).toEqual([]);
      expect(result.stdout + result.stderr).toMatch(
        /Refusing to start .*claude under the test runner: it is not a stand-in registered/,
      );
    },
    150_000,
  );

  it("starts shell-dialects' OpenCode v2 sessions from the file it checked, though HKN_OPENCODE_BINARY changes after", async () => {
    // A preload that, once the version check has started, points
    // HKN_OPENCODE_BINARY at an unmarked program, as a case's host
    // configuration could before a session.
    const preload = join(root, "swap-binary.mjs");
    writeFileSync(
      preload,
      `import { createRequire, syncBuiltinESMExports } from "node:module";
const childProcess = createRequire(import.meta.url)("node:child_process");
const spawn = childProcess.spawn;
childProcess.spawn = function (...args) {
  const child = spawn.apply(this, args);
  if (JSON.stringify(args.slice(0, 2)).includes("--version")) process.env.HKN_OPENCODE_BINARY = process.env.HKN_SWAP_BINARY;
  return child;
};
syncBuiltinESMExports();
`,
    );
    const temp = withTemp(
      "v2-session",
      envWith("v2-session", [stand], {
        HKN_OPENCODE_BINARY: join(stand, launcherName("opencode")),
        HKN_SWAP_BINARY: join(real, launcherName("opencode")),
        HKN_CAPTURE_ROOT: join(root, "v2-session-captured"),
      }),
    );
    const result = await run(
      ["--import", pathToFileURL(preload).href, join(REPO, ".capture/shell-dialects/drive.mjs"), "opencode-v2"],
      temp.env,
    );
    // The version check and the session both ran the checked stand-in.
    expect(ran("v2-session"), result.stdout + result.stderr).not.toContain("installed");
    expect(ran("v2-session")).toContain("stand-in");
    // A session ran (its record is in the capture folder), and its scratch
    // project went once that record was copied.
    const captured = join(root, "v2-session-captured");
    const sessions = (existsSync(captured) ? readdirSync(captured, { recursive: true }) : []).filter((path) =>
      String(path).replaceAll("\\", "/").endsWith("discovery/drive.json"),
    );
    expect(sessions, result.stdout + result.stderr).toHaveLength(1);
    expect(temp.left(), result.stdout + result.stderr).toEqual([]);
  }, 150_000);

  it("starts the real harness a case granted while its lane is selected, with no offline wrapper", async () => {
    // A developer's local HOOKNOSTIC_PLAYBACK=pi run: the documented second tier.
    const drive = await drivePi("granted-lane", { HKN_REAL_HARNESS: "pi", HOOKNOSTIC_PLAYBACK: "pi" });
    expect(drive.ran, drive.output).toEqual(["installed"]);
  }, 150_000);
});
