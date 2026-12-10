// Under a test runner, a harness starts only as a marked stand-in
// (scripts/harness-stand-ins.mjs), or as the real one in a case that granted it
// by name where the lane's isolation is present (scripts/harness-launch.mjs).
// The check is at the launch itself: the file the launch would start, however
// the drive is reached and wherever the name resolves.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterAll, describe, expect, it } from "vitest";

import { runProcess } from "../packages/cli/test/harness-playback.js";
import { DRIFT_HARNESS_BINARIES, writeStandIns } from "./harness-stand-ins.mjs";

const REPO = fileURLToPath(new URL("..", import.meta.url));
const driver = fileURLToPath(new URL("./drive-capture-session.mjs", import.meta.url));
const root = mkdtempSync(join(tmpdir(), "hooknostic-harness-launch-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const sep = process.platform === "win32" ? ";" : ":";

// A recorder: appends which launcher ran (its folder's label) to a file.
const recorder = join(root, "recorder.mjs");
writeFileSync(
  recorder,
  'import { appendFileSync } from "node:fs";\nappendFileSync(process.env.HKN_LAUNCH_RECORD, process.argv[2] + "\\n");\nif (process.argv.includes("--version")) process.stdout.write("9.9.9\\n");\nprocess.exit(1);\n',
);

/**
 * Launchers for every harness, each recording `label`: marked as stand-ins,
 * or, with `marked: false`, as an installed harness would be, unmarked.
 */
function launchers(label, { marked }) {
  const folder = join(root, label);
  writeStandIns(folder, recorder, { names: DRIFT_HARNESS_BINARIES, withName: false });
  // writeStandIns marks its folder; an installed harness's folder has no mark.
  if (!marked) rmSync(join(folder, ".hooknostic-stand-ins"));
  // The label, as the launcher's first argument.
  for (const name of DRIFT_HARNESS_BINARIES) {
    const file = join(folder, process.platform === "win32" ? `${name}.cmd` : name);
    const text = readFileSync(file, "utf8");
    writeFileSync(
      file,
      text.replace(
        process.platform === "win32" ? " %*" : ' "$@"',
        process.platform === "win32" ? ` ${label} %*` : ` ${label} "$@"`,
      ),
    );
  }
  return folder;
}
const real = launchers("installed", { marked: false });
const stand = launchers("stand-in", { marked: true });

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
  // Never an inherited grant or isolation marker: each case states its own.
  delete env.HKN_REAL_HARNESS;
  delete env.HOOKNOSTIC_PLAYBACK_NETWORK;
  return { ...env, ...extra };
};
const run = (args, env, cwd = REPO) =>
  runProcess(process.execPath, ["--experimental-strip-types", ...args], { cwd, env, timeoutMs: 120_000 });

describe("a harness launch under a test runner", () => {
  it("refuses a real-looking harness in the child's working folder, and starts it nowhere", async () => {
    const requested = join(root, "cwd-scratch");
    const project = join(requested, "project");
    mkdirSync(project, { recursive: true });
    // An unmarked copilot in the folder the session starts in.
    writeStandIns(project, recorder, { names: ["copilot"] });
    rmSync(join(project, ".hooknostic-stand-ins"));
    const file = join(project, process.platform === "win32" ? "copilot.cmd" : "copilot");
    writeFileSync(
      file,
      readFileSync(file, "utf8").replace(
        process.platform === "win32" ? " %*" : ' "$@"',
        process.platform === "win32" ? " working-folder %*" : ' working-folder "$@"',
      ),
    );
    const result = await run([driver, "copilot", "--scratch", requested], envWith("cwd", [stand]));
    expect(ran("cwd")).not.toContain("working-folder");
    if (process.platform === "win32") {
      // cmd looks in the working folder before PATH: that file is what would start.
      expect(result.stdout + result.stderr).toMatch(/Refusing to start .*copilot/);
      expect(ran("cwd")).toEqual([]);
    }
  }, 150_000);

  it("refuses an absolute HKN_OPENCODE_BINARY that is not a stand-in, before OpenCode v2's drive writes or starts anything", async () => {
    const binary = join(real, process.platform === "win32" ? "opencode.cmd" : "opencode");
    const caseRoot = join(root, "v2-override");
    const result = await run(
      [join(REPO, ".capture/opencode-v2/drive.mjs"), "observe"],
      envWith("v2", [stand], { HKN_OPENCODE_BINARY: binary, HKN_CAPTURE_ROOT: caseRoot }),
    );
    expect(result.code, result.stdout + result.stderr).not.toBe(0);
    expect(result.stdout + result.stderr).toMatch(/Refusing to start .*opencode/);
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
    expect(result.stdout + result.stderr).toMatch(/Refusing to start .*claude/);
    expect(ran("nested")).toEqual([]);
  }, 150_000);

  it("refuses a drive reached through a wrapper that computes its command (shell-dialects' version check)", async () => {
    const result = await run(
      [join(REPO, ".capture/shell-dialects/drive.mjs"), "claude"],
      envWith("wrapped", [real, stand], { HKN_CAPTURE_ROOT: join(root, "wrapped-captured") }),
    );
    expect(result.code).not.toBe(0);
    expect(result.stdout + result.stderr).toMatch(/Refusing to start .*claude/);
    expect(ran("wrapped")).toEqual([]);
  }, 150_000);

  it("refuses the real pi to a case that inherited HOOKNOSTIC_PLAYBACK=pi without granting it", async () => {
    const scratch = join(root, "inherited-pi");
    const result = await run(
      [driver, "pi", "--transport", "playback", "--scratch", scratch],
      envWith("inherited-pi", [real, stand], { HOOKNOSTIC_PLAYBACK: "pi", HOOKNOSTIC_PLAYBACK_NETWORK: "none" }),
    );
    expect(result.stdout + result.stderr).toMatch(/Refusing to start .*pi/);
    expect(ran("inherited-pi")).toEqual([]);
  }, 150_000);

  it("refuses a granted real harness where the lane's isolation is absent, and starts it where it is present", async () => {
    const refused = await run(
      [driver, "pi", "--transport", "playback", "--scratch", join(root, "granted-open")],
      envWith("granted-open", [real, stand], { HKN_REAL_HARNESS: "pi" }),
    );
    expect(refused.stdout + refused.stderr).toMatch(/isolation/);
    expect(ran("granted-open")).toEqual([]);
    await run(
      [driver, "pi", "--transport", "playback", "--scratch", join(root, "granted-isolated")],
      envWith("granted-isolated", [real, stand], { HKN_REAL_HARNESS: "pi", HOOKNOSTIC_PLAYBACK_NETWORK: "none" }),
    );
    // The case asked for pi by name, in an isolated lane: the installed one ran.
    expect(ran("granted-isolated")).toEqual(["installed"]);
  }, 150_000);
});
