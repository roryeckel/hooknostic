// What makes a file a stand-in under the test runner: the live run's registry
// (scripts/stand-in-run.mjs), never a name, a folder or a string in the file.
// Each case injects the launching process's environment (`self`) and, where a
// rule is platform-specific, the platform, so both rule sets run on any host.
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterAll, describe, expect, it, vi } from "vitest";

import { checkHarnessLaunch, resolveExecutable } from "./harness-launch.mjs";
import { withRealHarness } from "./harness-stand-ins.mjs";
import { processStartTime, registerStandIn, startStandInRun } from "./stand-in-run.mjs";

const REPO = fileURLToPath(new URL("..", import.meta.url));
const root = realpathSync.native(mkdtempSync(join(tmpdir(), "hooknostic-stand-in-registry-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const cmd = (name) => (process.platform === "win32" ? `${name}.cmd` : name);
const sep = process.platform === "win32" ? ";" : ":";

/** A launcher that mentions the old content mark, as any file might. */
function mentioningLauncher(folder, name) {
  mkdirSync(folder, { recursive: true });
  const file = join(folder, cmd(name));
  writeFileSync(
    file,
    process.platform === "win32"
      ? "@exit /b 1\r\n@rem hooknostic:stand-in\r\n"
      : "#!/bin/sh\nexit 1\n# hooknostic:stand-in\n",
    { mode: 0o755 },
  );
  return file;
}
/** A process that has ended, for a leftover run's recorded owner. */
const deadPid = () => spawnSync(process.execPath, ["-e", ""]).pid;

describe("the stand-in registry", () => {
  it("refuses a file that merely contains the mark string, on PATH or named outright", () => {
    const folder = join(root, "mentions");
    mentioningLauncher(folder, "claude");
    const self = { VITEST: "true" };
    expect(() => checkHarnessLaunch("claude", "claude", { env: { PATH: folder }, cwd: root, self })).toThrow(
      /Refusing/,
    );
    // This repository's own docs name the string too.
    expect(() => checkHarnessLaunch("claude", join(REPO, "docs", "testing.md"), { cwd: root, self })).toThrow(
      /Refusing/,
    );
  });

  it("never copies a PATH folder it did not create, whatever its files say", () => {
    const folder = join(root, "not-ours");
    mentioningLauncher(folder, "claude");
    writeFileSync(join(folder, "notes.md"), "hooknostic:stand-in\n");
    const env = withRealHarness("claude", { PATH: folder });
    const pathName = Object.keys(env).find((name) => name.toUpperCase() === "PATH");
    expect(env[pathName]).toBe(folder);
    expect(existsSync(`${folder}-without-claude`)).toBe(false);
  });

  it("refuses a leftover run's registry, whose process is gone", () => {
    const leftover = join(root, "leftover-run");
    const file = mentioningLauncher(join(leftover, "bin"), "claude");
    writeFileSync(join(leftover, "stand-ins.txt"), `${realpathSync.native(file)}\n`);
    writeFileSync(join(leftover, "run.json"), JSON.stringify({ pid: deadPid() }));
    const self = { VITEST: "true", HKN_STAND_IN_RUN: leftover };
    expect(() => checkHarnessLaunch("claude", file, { cwd: root, self })).toThrow(/Refusing/);
  });

  it("replaces a stale run variable inherited from the shell when a run starts", () => {
    const env = { HKN_STAND_IN_RUN: join(root, "leftover-run"), Hkn_Stand_In_Run: "also-stale" };
    const fresh = startStandInRun(env, { base: root, platform: "win32" });
    expect(fresh).not.toBe(join(root, "leftover-run"));
    expect(Object.keys(env).filter((name) => name.toUpperCase() === "HKN_STAND_IN_RUN")).toEqual(["HKN_STAND_IN_RUN"]);
    expect(env.HKN_STAND_IN_RUN).toBe(fresh);
  });

  it("refuses a registered path outside the run's folder", () => {
    const run = join(root, "live-run");
    mkdirSync(run);
    const outside = mentioningLauncher(join(root, "outside-run"), "claude");
    writeFileSync(join(run, "stand-ins.txt"), `${realpathSync.native(outside)}\n`);
    writeFileSync(join(run, "run.json"), JSON.stringify({ pid: process.pid }));
    const self = { VITEST: "true", HKN_STAND_IN_RUN: run };
    expect(() => checkHarnessLaunch("claude", outside, { cwd: root, self })).toThrow(/Refusing/);
  });

  it("accepts a launcher the helper registered in a live run, and starts it at its real path", () => {
    const env = {};
    const run = startStandInRun(env, { base: root });
    const folder = join(run, "bin");
    mkdirSync(folder);
    const file = join(folder, cmd("claude"));
    writeFileSync(file, process.platform === "win32" ? "@exit /b 0\r\n" : "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    registerStandIn(file, env);
    const self = { VITEST: "true", ...env };
    expect(checkHarnessLaunch("claude", "claude", { env: { PATH: folder }, cwd: root, self })).toBe(
      realpathSync.native(file),
    );
  });

  it("refuses an explicit .ps1 override under Windows rules, with the reason", () => {
    const script = join(root, "opencode.ps1");
    writeFileSync(script, "# hooknostic:stand-in\n");
    expect(() => checkHarnessLaunch("opencode", script, { cwd: root, platform: "win32", self: {} })).toThrow(/\.ps1/);
  });

  it("skips a candidate that is not executable under POSIX rules, as the shell would", () => {
    const base = join(root, "posix-rules");
    for (const folder of ["a", "b"]) {
      mkdirSync(join(base, folder), { recursive: true });
      writeFileSync(join(base, folder, "claude"), "#!/bin/sh\n");
    }
    const found = resolveExecutable("claude", {
      env: { PATH: "a:b" },
      cwd: base,
      platform: "linux",
      isExecutable: (path) => !path.startsWith(join(base, "a")),
    });
    expect(found).toBe(join(base, "b", "claude"));
  });

  it.runIf(process.platform !== "win32")("skips a real file without the execute bit earlier on PATH", () => {
    const base = join(root, "posix-real");
    for (const [folder, mode] of [
      ["a", 0o644],
      ["b", 0o755],
    ]) {
      mkdirSync(join(base, folder), { recursive: true });
      writeFileSync(join(base, folder, "claude"), "#!/bin/sh\n");
      chmodSync(join(base, folder, "claude"), mode);
    }
    expect(
      resolveExecutable("claude", { env: { PATH: `${join(base, "a")}${sep}${join(base, "b")}` }, cwd: base }),
    ).toBe(join(base, "b", "claude"));
  });

  it("refuses a run whose recorded pid now belongs to an unrelated live process", async () => {
    // A live process that is not the run: its pid is what the run recorded.
    const other = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    try {
      const run = join(root, "recycled-run");
      const file = mentioningLauncher(join(run, "bin"), "claude");
      writeFileSync(join(run, "stand-ins.txt"), `${realpathSync.native(file)}\n`);
      // The run's own start time, which the process now holding the pid does not share.
      writeFileSync(join(run, "run.json"), JSON.stringify({ pid: other.pid, started: "the recorded run's start" }));
      const self = { VITEST: "true", HKN_STAND_IN_RUN: run };
      expect(() => checkHarnessLaunch("claude", file, { cwd: root, self })).toThrow(/Refusing/);
    } finally {
      other.kill();
    }
  });

  /** A child process that starts a run in `base`, and either exits or waits to be killed. */
  const runChild = (base, then) =>
    spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `const { startStandInRun } = await import(${JSON.stringify(pathToFileURL(join(REPO, "scripts", "stand-in-run.mjs")).href)});
const env = {};
const folder = startStandInRun(env, { base: ${JSON.stringify(base)} });
process.stdout.write(folder + "\\n");
${then === "exit" ? "" : "setInterval(() => {}, 1000);"}`,
      ],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
  const folderOf = (child) =>
    new Promise((done) => {
      let out = "";
      child.stdout.on("data", (chunk) => {
        out += chunk;
        if (out.includes("\n")) done(out.trim());
      });
    });
  const ended = (child) => new Promise((done) => child.on("exit", done));
  const runFolders = (base) => readdirSync(base).filter((name) => name.startsWith("hooknostic-stand-in-run-"));

  it("leaves nothing behind when a run ends normally", async () => {
    const base = join(root, "normal-exit");
    mkdirSync(base);
    const child = runChild(base, "exit");
    const folder = await folderOf(child);
    await ended(child);
    expect(existsSync(folder), folder).toBe(false);
    expect(runFolders(base)).toEqual([]);
  }, 60_000);

  it("removes nothing but its own folder: a dead run's, a live run's and an unrelated folder all stay", async () => {
    const base = join(root, "neighbours");
    mkdirSync(base);
    // A killed run's folder, which the identity check refuses but no run removes.
    const killed = runChild(base, "wait");
    const dead = await folderOf(killed);
    killed.kill("SIGKILL");
    await ended(killed);
    // A live run's folder (another worktree's, a container's, another session's).
    const live = runChild(base, "wait");
    const liveFolder = await folderOf(live);
    // An unrelated folder that happens to share the prefix.
    const unrelated = join(base, "hooknostic-stand-in-run-unrelated");
    mkdirSync(unrelated);
    writeFileSync(join(unrelated, "run.json"), '{"pid":1}');
    writeFileSync(join(unrelated, "notes.txt"), "not a run\n");
    const snapshot = (folder) =>
      Object.fromEntries(readdirSync(folder).map((name) => [name, readFileSync(join(folder, name), "utf8")]));
    const before = [dead, liveFolder, unrelated].map(snapshot);
    try {
      const env = {};
      const fresh = startStandInRun(env, { base });
      expect([dead, liveFolder, unrelated].map(snapshot)).toEqual(before);
      expect(existsSync(fresh)).toBe(true);
    } finally {
      live.kill();
      await ended(live);
    }
  }, 60_000);

  it("asks again for a pid whose process has ended, never answering from an earlier process", async () => {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    const started = processStartTime(child.pid);
    expect(started, "the live child's start time").toBeTypeOf("string");
    child.kill();
    await ended(child);
    // The pid holds no process now (or, recycled, another one): not the answer above.
    expect(processStartTime(child.pid)).not.toBe(started);
  }, 60_000);

  it("registers stand-ins whatever another platform's probe answered earlier in this process", () => {
    const other = process.platform === "win32" ? "linux" : "win32";
    // Another platform's rules first: on this host that probe cannot run.
    processStartTime(process.pid, other);
    const env = {};
    const run = startStandInRun(env, { base: root });
    const folder = join(run, "bin");
    mkdirSync(folder);
    const file = join(folder, cmd("codex"));
    writeFileSync(file, process.platform === "win32" ? "@exit /b 0\r\n" : "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    expect(() => registerStandIn(file, env)).not.toThrow();
    // And in the other order.
    processStartTime(process.pid, other);
    expect(() => registerStandIn(file, env)).not.toThrow();
  });

  it("reports a host whose process start times cannot be read once, at the start, and refuses every launch with the reason", () => {
    const written = [];
    const spy = vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      written.push(String(chunk));
      return true;
    });
    let env;
    try {
      env = {};
      startStandInRun(env, {
        base: root,
        probe: () => ({ unavailable: "no Windows PowerShell at C:\\nowhere\\powershell.exe" }),
      });
    } finally {
      spy.mockRestore();
    }
    const said = written.filter((line) => /cannot be read/.test(line));
    expect(said).toHaveLength(1);
    expect(said[0]).toMatch(/no Windows PowerShell at C:\\nowhere/);
    const folder = join(env.HKN_STAND_IN_RUN, "bin");
    mkdirSync(folder);
    const file = join(folder, cmd("codex"));
    writeFileSync(file, process.platform === "win32" ? "@exit /b 0\r\n" : "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    // Neither registered, nor started, with the reason.
    expect(() => registerStandIn(file, env)).toThrow(/no Windows PowerShell at C:\\nowhere/);
    writeFileSync(join(env.HKN_STAND_IN_RUN, "stand-ins.txt"), `${realpathSync.native(file)}\n`);
    expect(() => checkHarnessLaunch("codex", file, { cwd: root, self: { VITEST: "true", ...env } })).toThrow(
      /no Windows PowerShell at C:\\nowhere/,
    );
  });
});
