// What makes a file a stand-in under the test runner: the live run's registry
// (scripts/stand-in-run.mjs), never a name, a folder or a string in the file.
// Each case injects the launching process's environment (`self`) and, where a
// rule is platform-specific, the platform, so both rule sets run on any host.
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";

import { afterAll, describe, expect, it, vi } from "vitest";

import { deleteNames } from "./environment-names.mjs";
import { checkHarnessLaunch, launchHarness, resolveExecutable } from "./harness-launch.mjs";
import { withRealHarness } from "./harness-stand-ins.mjs";
import {
  liveStandInRun,
  processStartTime,
  registeredStandIns,
  registerStandIn,
  registryLine,
  standInTemp,
  startStandInRun,
} from "./stand-in-run.mjs";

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
/**
 * A run folder whose owner record is this live process's own identity (pid
 * and the start time the OS reports), so a fixture that uses it is refused
 * only for the fault it adds.
 */
function liveRunFolder(name) {
  const run = join(root, name);
  mkdirSync(run, { recursive: true });
  writeFileSync(join(run, "stand-ins.txt"), "");
  writeFileSync(join(run, "run.json"), JSON.stringify({ pid: process.pid, started: processStartTime(process.pid) }));
  return run;
}
// The launch check's words for "not registered", and for "no live run".
const UNREGISTERED = /it is not a stand-in registered in the live run/;
const NO_LIVE_RUN = /no live run/;

const fold = (path) => (process.platform === "win32" ? path.toLowerCase() : path);

describe("the stand-in registry", () => {
  it("refuses a file that merely contains the mark string, on PATH or named outright", () => {
    // A live run, and each file inside its folder and executable: its one
    // fault is that no one registered it.
    const run = liveRunFolder("mentions-run");
    const folder = join(run, "mentions");
    const onPath = mentioningLauncher(folder, "claude");
    // This repository's own docs name the string too: an executable copy, so a
    // POSIX launch resolves it (docs/testing.md itself has no execute bit, and
    // is passed over before registration is checked).
    // (.cmd so Windows resolves it by name too; it is never run.)
    const docs = join(folder, "testing-md.cmd");
    writeFileSync(docs, readFileSync(join(REPO, "docs", "testing.md")), { mode: 0o755 });
    chmodSync(docs, 0o755);
    const self = { VITEST: "true", HKN_STAND_IN_RUN: run };
    const refusal = (command, rules) => {
      try {
        checkHarnessLaunch("claude", command, { env: { PATH: folder }, cwd: root, self, ...rules });
      } catch (error) {
        return error.message;
      }
      return "";
    };
    // This host's rules, by PATH and by name.
    for (const command of ["claude", docs]) {
      expect(refusal(command, {}), command).toMatch(UNREGISTERED);
      expect(refusal(command, {}), command).not.toMatch(NO_LIVE_RUN);
    }
    // POSIX rules on any host: only a file with an execute bit resolves. The
    // bit is what this test set (chmod), so the files above resolve. Named by
    // absolute path: a Windows path cannot be a POSIX PATH entry.
    const marked = new Set([onPath, docs].map((file) => realpathSync.native(file)));
    const posix = { platform: "linux", isExecutable: (file) => marked.has(realpathSync.native(file)) };
    for (const command of [onPath, docs]) {
      expect(refusal(command, posix), `${command} under POSIX rules`).toMatch(UNREGISTERED);
    }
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
    writeFileSync(join(leftover, "stand-ins.txt"), registryLine(file));
    // A well-formed identity whose process is gone: that is its one fault.
    writeFileSync(
      join(leftover, "run.json"),
      JSON.stringify({ pid: deadPid(), started: processStartTime(process.pid) }),
    );
    const self = { VITEST: "true", HKN_STAND_IN_RUN: leftover };
    expect(() => checkHarnessLaunch("claude", file, { cwd: root, self })).toThrow(
      /the process that started .* has ended/,
    );
  });

  it("replaces a stale run variable inherited from the shell when a run starts", () => {
    const env = { HKN_STAND_IN_RUN: join(root, "leftover-run"), Hkn_Stand_In_Run: "also-stale" };
    const fresh = startStandInRun(env, { base: root, platform: "win32" });
    expect(fresh).not.toBe(join(root, "leftover-run"));
    expect(Object.keys(env).filter((name) => name.toUpperCase() === "HKN_STAND_IN_RUN")).toEqual(["HKN_STAND_IN_RUN"]);
    expect(env.HKN_STAND_IN_RUN).toBe(fresh);
  });

  it("refuses a registered path outside the run's folder", () => {
    // A live run: its one fault is the registered path, outside its folder.
    const run = liveRunFolder("live-run");
    const outside = mentioningLauncher(join(root, "outside-run"), "claude");
    writeFileSync(join(run, "stand-ins.txt"), registryLine(outside));
    const self = { VITEST: "true", HKN_STAND_IN_RUN: run };
    let message = "";
    try {
      checkHarnessLaunch("claude", outside, { cwd: root, self });
    } catch (error) {
      message = error.message;
    }
    expect(message).toMatch(UNREGISTERED);
    expect(message).not.toMatch(NO_LIVE_RUN);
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
    const other = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: "ignore",
      windowsHide: true,
    });
    try {
      const run = join(root, "recycled-run");
      const file = mentioningLauncher(join(run, "bin"), "claude");
      writeFileSync(join(run, "stand-ins.txt"), registryLine(file));
      // The run's own start time, which the process now holding the pid does not share.
      writeFileSync(join(run, "run.json"), JSON.stringify({ pid: other.pid, started: "the recorded run's start" }));
      const self = { VITEST: "true", HKN_STAND_IN_RUN: run };
      expect(() => checkHarnessLaunch("claude", file, { cwd: root, self })).toThrow(
        /the process that started .* has ended/,
      );
    } finally {
      other.kill();
    }
  });

  /**
   * A child process that starts a run in `base`, and either exits or waits to
   * be killed. It prints the run's folder, then its tool folder (toolFolder,
   * the one its start-time probe ran from where the probe needs one).
   */
  const runChild = (base, then) =>
    spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `const { startStandInRun } = await import(${JSON.stringify(pathToFileURL(join(REPO, "scripts", "stand-in-run.mjs")).href)});
const { toolFolder } = await import(${JSON.stringify(pathToFileURL(join(REPO, "scripts", "isolated-launch.mjs")).href)});
const env = {};
const folder = startStandInRun(env, { base: ${JSON.stringify(base)} });
process.stdout.write(folder + "\\n" + toolFolder() + "\\n");
${then === "exit" ? "" : "setInterval(() => {}, 1000);"}`,
      ],
      // Its temp folder (and so its toolFolder) inside `base`, under this file's
      // root: a child this test kills cannot remove its own, and the root is
      // removed when the file ends. All three names: vitest.config.ts sets
      // TMPDIR, which os.tmpdir() reads first on POSIX.
      {
        stdio: ["ignore", "pipe", "inherit"],
        env: { ...deleteNames({ ...process.env }, ["TEMP", "TMP", "TMPDIR"]), TEMP: base, TMP: base, TMPDIR: base },
      },
    );
  /** The child's run folder and tool folder, as it printed them. */
  const foldersOf = (child) =>
    new Promise((done) => {
      let out = "";
      child.stdout.on("data", (chunk) => {
        out += chunk;
        const lines = out.split("\n");
        if (lines.length > 2) done({ folder: lines[0].trim(), tool: lines[1].trim() });
      });
    });
  const folderOf = async (child) => (await foldersOf(child)).folder;
  const insideBase = (base, path) => {
    const rest = relative(realpathSync.native(base), realpathSync.native(path));
    return rest !== "" && !rest.startsWith("..") && !isAbsolute(rest);
  };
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
    // Its tool folder too.
    expect(readdirSync(base)).toEqual([]);
  }, 60_000);

  it("removes nothing but its own folder: a dead run's, a live run's and an unrelated folder all stay", async () => {
    const base = join(root, "neighbours");
    mkdirSync(base);
    // A killed run's folder, which the identity check refuses but no run removes.
    const killed = runChild(base, "wait");
    // Its exit awaited from the start, so it is seen however soon it comes.
    const killedExit = ended(killed);
    let dead;
    let deadTool;
    try {
      ({ folder: dead, tool: deadTool } = await foldersOf(killed));
    } finally {
      killed.kill("SIGKILL");
      await killedExit;
    }
    // A live run's folder (another worktree's, a container's, another session's).
    const live = runChild(base, "wait");
    const liveExit = ended(live);
    // Everything from here on is inside the try, so a failed check still ends it.
    try {
      const { folder: liveFolder, tool: liveTool } = await foldersOf(live);
      // Neither child removes its tool folder once killed: both must be in this
      // file's tree, which is removed with it, never in the temp folder outside.
      expect(insideBase(base, deadTool), deadTool).toBe(true);
      expect(insideBase(base, liveTool), liveTool).toBe(true);
      // An unrelated folder that happens to share the prefix.
      const unrelated = join(base, "hooknostic-stand-in-run-unrelated");
      mkdirSync(unrelated);
      writeFileSync(join(unrelated, "run.json"), '{"pid":1}');
      writeFileSync(join(unrelated, "notes.txt"), "not a run\n");
      const snapshot = (folder) =>
        Object.fromEntries(readdirSync(folder).map((name) => [name, readFileSync(join(folder, name), "utf8")]));
      const before = [dead, liveFolder, unrelated].map(snapshot);
      const env = {};
      const fresh = startStandInRun(env, { base });
      expect([dead, liveFolder, unrelated].map(snapshot)).toEqual(before);
      expect(existsSync(fresh)).toBe(true);
    } finally {
      live.kill();
      await liveExit;
    }
  }, 60_000);

  it("asks again for a pid whose process has ended, never answering from an earlier process", async () => {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: "ignore",
      windowsHide: true,
    });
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
    writeFileSync(join(env.HKN_STAND_IN_RUN, "stand-ins.txt"), registryLine(file));
    expect(() => checkHarnessLaunch("codex", file, { cwd: root, self: { VITEST: "true", ...env } })).toThrow(
      /no Windows PowerShell at C:\\nowhere/,
    );
  });

  it("takes a run as live exactly while its process lives", async () => {
    const base = join(root, "lifetime");
    mkdirSync(base);
    const child = runChild(base, "wait");
    const folder = await folderOf(child);
    try {
      expect(liveStandInRun({ HKN_STAND_IN_RUN: folder })).toEqual({ folder });
    } finally {
      child.kill("SIGKILL");
      await ended(child);
    }
    expect(liveStandInRun({ HKN_STAND_IN_RUN: folder }).problem).toMatch(/the process that started .* has ended/);
  }, 60_000);

  // CI's flake: a PowerShell started for every check, timing out under load,
  // left a live run looking dead. On Windows the run is its owner pipe, looked
  // up by one stat, so no process is started: none can be slow, or missing.
  it.runIf(process.platform === "win32")("identifies a live run on Windows without starting any process", () => {
    const saved = { SystemRoot: process.env.SystemRoot, windir: process.env.windir };
    const nowhere = join(root, "no-system-root");
    try {
      process.env.SystemRoot = nowhere;
      process.env.windir = nowhere;
      const env = {};
      const run = startStandInRun(env, { base: root });
      expect(liveStandInRun(env)).toEqual({ folder: run });
      const folder = join(run, "bin");
      mkdirSync(folder);
      const file = join(folder, cmd("codex"));
      writeFileSync(file, "@exit /b 0\r\n");
      expect(() => registerStandIn(file, env)).not.toThrow();
      expect(checkHarnessLaunch("codex", file, { cwd: root, self: { VITEST: "true", ...env } })).toBe(
        realpathSync.native(file),
      );
    } finally {
      process.env.SystemRoot = saved.SystemRoot;
      process.env.windir = saved.windir;
    }
  });

  /**
   * Another process listening on the Windows pipe `name`, answering every
   * connection with `answer`: what a stale or unrelated listener would be.
   * `started` is given the process as soon as it is spawned, before it is
   * awaited, so a caller can end it whatever happens next.
   */
  const listenerOn = async (name, answer, started = () => {}) => {
    const child = spawn(
      process.execPath,
      [
        "-e",
        `const server = require("node:net").createServer((socket) => { socket.on("error", () => {}); socket.end(${JSON.stringify(answer)}); });
server.on("error", (error) => { process.stdout.write("error " + error.code + "\\n"); });
server.listen(${JSON.stringify(`\\\\.\\pipe\\${name}`)}, () => process.stdout.write("listening\\n"));`,
      ],
      { stdio: ["ignore", "pipe", "inherit"], windowsHide: true },
    );
    started(child);
    // Its first line: "listening", or the bind's error.
    const said = await new Promise((done) => {
      let out = "";
      child.stdout.on("data", (chunk) => {
        out += chunk;
        if (out.includes("\n")) done(out.slice(0, out.indexOf("\n")).trim());
      });
      child.on("exit", () => done(out.trim()));
    });
    expect(said).toBe("listening");
    return child;
  };
  const ownerRecord = (folder) => JSON.parse(readFileSync(join(folder, "run.json"), "utf8"));
  /** Ends `child` unless it has exited, and waits for its exit. */
  const stopChild = async (child) => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = ended(child);
      child.kill("SIGKILL");
      await exited;
    }
  };

  it.runIf(process.platform === "win32")(
    "refuses a run whose owner pipe another process answers on after the owner ended",
    async () => {
      const base = join(root, "pipe-reused");
      mkdirSync(base);
      // Each process is ended however the case goes, from the moment it is started.
      const started = [];
      const stop = stopChild;
      try {
        const owner = runChild(base, "wait");
        started.push(owner);
        const folder = await folderOf(owner);
        const { pipe } = ownerRecord(folder);
        expect(pipe, "a Windows run is identified by its owner pipe").toBeTypeOf("string");
        await stop(owner);
        // The same name, now another process's: it does not know the run's nonce.
        const answer = `${JSON.stringify({ pid: owner.pid, nonce: "another process" })}\n`;
        const other = listenerOn(pipe, answer, (child) => started.push(child));
        await other;
        expect(liveStandInRun({ HKN_STAND_IN_RUN: folder }).problem).toMatch(/the process that started .* has ended/);
      } finally {
        for (const child of started) await stop(child);
      }
    },
    60_000,
  );

  /** Whether the Windows pipe `name` is gone within `ms`. */
  const pipeGone = async (name, ms = 5_000) => {
    const deadline = Date.now() + ms;
    for (;;) {
      try {
        statSync(`\\\\.\\pipe\\${name}`);
      } catch (error) {
        if (error.code === "ENOENT") return true;
      }
      if (Date.now() > deadline) return false;
      await delay(50);
    }
  };
  /** Quiets the run's one stderr report of a host it cannot identify, for `body`. */
  const quietly = async (body) => {
    const spy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      return await body();
    } finally {
      spy.mockRestore();
    }
  };

  it.runIf(process.platform === "win32")(
    "keeps a NODE_OPTIONS preload, in any spelling, out of the threads that identify a run",
    () => {
      for (const [index, spelling] of ["NODE_OPTIONS", "Node_Options"].entries()) {
        // By index: Windows folder names ignore case, as its variable names do.
        // With a space, as a temp path may have: the preload's path is quoted.
        const folder = join(root, `preload marker ${index}`);
        mkdirSync(folder);
        const loaded = join(folder, "loaded.txt");
        const marker = join(folder, "marker.cjs");
        writeFileSync(
          marker,
          `require("node:fs").appendFileSync(${JSON.stringify(loaded)}, (require("node:worker_threads").isMainThread ? "main" : "thread") + "\\n");\n`,
        );
        const env = Object.fromEntries(
          Object.entries(process.env).filter(([name]) => name.toUpperCase() !== "NODE_OPTIONS"),
        );
        // Quoted, with forward slashes: inside NODE_OPTIONS' quotes a backslash escapes.
        env[spelling] = `--require "${marker.replaceAll("\\", "/")}"`;
        const module = pathToFileURL(join(REPO, "scripts", "stand-in-run.mjs")).href;
        const child = spawnSync(
          process.execPath,
          [
            "--input-type=module",
            "-e",
            `const { liveStandInRun, startStandInRun } = await import(${JSON.stringify(module)});
const env = {};
startStandInRun(env, { base: ${JSON.stringify(folder)} });
process.stdout.write(String(liveStandInRun(env).folder !== undefined) + "\\n");`,
          ],
          { env, encoding: "utf8", windowsHide: true, timeout: 60_000 },
        );
        expect(child.stdout.trim(), `${spelling}: ${child.stderr}`).toBe("true");
        // The process itself loads it; neither thread does.
        expect(readFileSync(loaded, "utf8").split("\n").filter(Boolean), spelling).toEqual(["main"]);
      }
    },
    60_000,
  );

  it.runIf(process.platform === "win32")(
    "refuses a run whose lookup thread cannot be started, and ends the owner's listener",
    async () => {
      const name = `hooknostic-stand-in-run-${randomUUID()}`;
      const env = {};
      const run = await quietly(() =>
        startStandInRun(env, {
          base: root,
          pipeName: name,
          makeThread: (kind, code, options) => {
            if (kind === "lookup") throw new Error("no lookup thread here");
            return new Worker(code, options);
          },
        }),
      );
      expect(ownerRecord(run).pipe).toBeUndefined();
      expect(liveStandInRun(env).problem).toMatch(/no lookup thread here/);
      expect(await pipeGone(name), "the owner's listener, ended").toBe(true);
    },
    60_000,
  );

  it.runIf(process.platform === "win32")(
    "refuses a run whose owner thread fails as it starts, and leaves no error uncaught",
    async () => {
      const env = {};
      let exited;
      await quietly(() =>
        startStandInRun(env, {
          base: root,
          // The owner is the fault here: its bind is the wait this shortens.
          pipeTimeoutMs: 1_000,
          makeThread: (kind, code, options) => {
            if (kind !== "owner") return new Worker(code, options);
            const failing = new Worker('throw new Error("the owner thread failed")', {
              eval: true,
              execArgv: [],
              env: {},
            });
            // Awaited from its creation, so an exit that comes early is not missed.
            exited = new Promise((done) => failing.once("exit", done));
            return failing;
          },
        }),
      );
      expect(liveStandInRun(env).problem).toMatch(/could not bind/);
      // Its error is raised by its exit: to a listener, not as an uncaught exception.
      await exited;
    },
    60_000,
  );

  it.runIf(process.platform === "win32")(
    "refuses a run whose lookup thread fails as it starts, and ends the owner's listener",
    async () => {
      const name = `hooknostic-stand-in-run-${randomUUID()}`;
      const env = {};
      let exited;
      // The default bounds: the healthy owner's bind gets its full time, and
      // the failed lookup is judged after PIPE_TIMEOUT_MS and its allowance.
      await quietly(() =>
        startStandInRun(env, {
          base: root,
          pipeName: name,
          makeThread: (kind, code, options) => {
            if (kind !== "lookup") return new Worker(code, options);
            const failing = new Worker('throw new Error("the lookup thread failed")', {
              eval: true,
              execArgv: [],
              env: {},
            });
            // Awaited from its creation, so an exit that comes early is not missed.
            exited = new Promise((done) => failing.once("exit", done));
            return failing;
          },
        }),
      );
      expect(liveStandInRun(env).problem).toMatch(/was bound, but/);
      expect(await pipeGone(name), "the owner's listener, ended").toBe(true);
      await exited;
    },
    60_000,
  );

  it.runIf(process.platform === "win32")(
    "records no identity for a run whose owner pipe it could not bind, and refuses with the reason",
    async () => {
      const name = `hooknostic-stand-in-run-${randomUUID()}`;
      const started = [];
      try {
        await listenerOn(name, "not a run\n", (child) => started.push(child));
        const env = {};
        const run = await quietly(() => startStandInRun(env, { base: root, pipeName: name }));
        expect(ownerRecord(run).pipe, "the name another process holds").toBeUndefined();
        expect(liveStandInRun(env).problem).toMatch(/EADDRINUSE|could not bind/);
      } finally {
        for (const child of started) await stopChild(child);
      }
    },
    60_000,
  );

  it("refuses an owner pipe record on a host other than Windows", () => {
    // On Windows a live run's own record; elsewhere a record written as one would be.
    const env = {};
    let folder;
    if (process.platform === "win32") folder = startStandInRun(env, { base: root });
    else {
      folder = join(root, "pipe-record-elsewhere");
      mkdirSync(folder);
      writeFileSync(join(folder, "stand-ins.txt"), "");
      writeFileSync(
        join(folder, "run.json"),
        JSON.stringify({ pid: process.pid, pipe: `hooknostic-stand-in-run-${randomUUID()}`, nonce: "0".repeat(64) }),
      );
      env.HKN_STAND_IN_RUN = folder;
    }
    expect(liveStandInRun(env, { host: "linux" }).problem).toMatch(/only on Windows/);
  });

  it("starts what the launch check approved: a stand-in with its prefix, a granted real harness as given, nothing else", () => {
    const run = liveRunFolder("prefix-run");
    const self = { VITEST: "true", HKN_STAND_IN_RUN: run };
    const folder = join(run, "bin");
    mkdirSync(folder, { recursive: true });
    const withPrefix = join(folder, cmd("opencode"));
    const without = join(folder, cmd("claude"));
    for (const file of [withPrefix, without]) writeFileSync(file, "stand-in\n", { mode: 0o755 });
    registerStandIn(withPrefix, self, { prefix: ["recorder.mjs"] });
    registerStandIn(without, self);
    // A real harness: a path the run never registered, outside its folder.
    const real = mentioningLauncher(join(root, "installed"), "opencode");
    const args = ["run", "--format", "json"];
    // Nothing the launch check did not approve starts, a registered stand-in included.
    expect(() => launchHarness(realpathSync.native(withPrefix), args, { self })).toThrow(/no launch check approved it/);
    const approvedWith = checkHarnessLaunch("opencode", withPrefix, { cwd: root, self });
    const approvedWithout = checkHarnessLaunch("claude", without, { cwd: root, self });
    expect(launchHarness(approvedWith, args, { self })).toEqual({
      command: realpathSync.native(withPrefix),
      args: ["recorder.mjs", ...args],
    });
    expect(launchHarness(approvedWithout, args, { self }).args).toBe(args);
    // A real harness the case granted, with its lane selected: as given, the same arguments.
    const granted = { ...self, HKN_REAL_HARNESS: "opencode", HOOKNOSTIC_PLAYBACK: "opencode-v2" };
    const approvedReal = checkHarnessLaunch("opencode", real, { cwd: root, self: granted });
    const realLaunch = launchHarness(approvedReal, args, { self: granted });
    expect(realLaunch.command).toBe(real);
    expect(realLaunch.args).toBe(args);
    // Outside the test runner there are no stand-ins: every launch is as given.
    expect(launchHarness(withPrefix, args, { self: { HKN_STAND_IN_RUN: run } })).toEqual({ command: withPrefix, args });
  });

  it("refuses a registered stand-in that another executable replaced at the same path, and hands it no prefix", () => {
    const run = liveRunFolder("replaced-run");
    const self = { VITEST: "true", HKN_STAND_IN_RUN: run };
    const folder = join(run, "bin");
    mkdirSync(folder, { recursive: true });
    const file = join(folder, cmd("opencode"));
    writeFileSync(file, process.platform === "win32" ? "@exit /b 0\r\n" : "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    registerStandIn(file, self, { prefix: ["recorder.mjs"] });
    expect(checkHarnessLaunch("opencode", file, { cwd: root, self })).toBe(realpathSync.native(file));
    // Another executable takes its path: a new file, other bytes.
    rmSync(file);
    writeFileSync(file, process.platform === "win32" ? "@echo real harness\r\n" : "#!/bin/sh\necho real harness\n", {
      mode: 0o755,
    });
    expect(() => checkHarnessLaunch("opencode", file, { cwd: root, self })).toThrow(
      /registered as a stand-in, but it is not the file that was registered/,
    );
    // And at the spawn: refused, never started without its prefix.
    expect(() => launchHarness(file, ["run"], { self })).toThrow(/approved as a stand-in, but it is no longer/);
  });

  it("refuses to copy a registered stand-in whose file changed since, for a case that asks for a real harness", () => {
    // In this process's live run, which withRealHarness reads.
    const folder = standInTemp("changed-before-copy-");
    const file = join(folder, cmd("codex"));
    writeFileSync(file, process.platform === "win32" ? "@exit /b 0\r\n" : "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    registerStandIn(file);
    writeFileSync(file, process.platform === "win32" ? "@echo changed\r\n" : "#!/bin/sh\necho changed\n", {
      mode: 0o755,
    });
    expect(() => withRealHarness("claude", { PATH: folder })).toThrow(/not the file that was registered/);
    expect(
      registeredStandIns().filter((registered) =>
        fold(registered).startsWith(fold(`${realpathSync.native(folder)}-without-claude`)),
      ),
    ).toEqual([]);
  });

  // What the launch check approved as a stand-in must still be that stand-in
  // when it starts: a path now leading to an unregistered executable (a link
  // where the file was, or a junction where its folder was) is refused, never
  // started as if it were a real harness.
  it.for(["symbolic link", "junction"])(
    "refuses an approved stand-in that a %s now leads away from, to an unregistered executable",
    (kind, ctx) => {
      const run = liveRunFolder(`approved-${kind.replace(" ", "-")}`);
      const self = { VITEST: "true", HKN_STAND_IN_RUN: run };
      const bin = join(run, "bin");
      mkdirSync(bin, { recursive: true });
      const file = join(bin, cmd("opencode"));
      writeFileSync(file, process.platform === "win32" ? "@exit /b 0\r\n" : "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      registerStandIn(file, self);
      const approved = checkHarnessLaunch("opencode", file, { cwd: root, self });
      // An executable no run registered, outside the run's folder.
      const elsewhere = join(root, `unregistered-${kind.replace(" ", "-")}`);
      mkdirSync(elsewhere);
      const target = join(elsewhere, cmd("opencode"));
      writeFileSync(target, process.platform === "win32" ? "@echo real\r\n" : "#!/bin/sh\necho real\n", {
        mode: 0o755,
      });
      try {
        if (kind === "symbolic link") {
          renameSync(approved, `${approved}.aside`);
          symlinkSync(target, approved, "file");
        } else {
          renameSync(bin, `${bin}-aside`);
          symlinkSync(elsewhere, bin, "junction");
        }
      } catch (error) {
        ctx.skip(`this host cannot create a ${kind} (${error.code})`);
      }
      expect(() => launchHarness(approved, ["run"], { self })).toThrow(/approved as a stand-in, but it is no longer/);
    },
  );

  it("registers no copy of a stand-in whose source was swapped between its verification and its copy", () => {
    const folder = standInTemp("swapped-before-copy-");
    const file = join(folder, cmd("codex"));
    writeFileSync(file, process.platform === "win32" ? "@exit /b 0\r\n" : "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    registerStandIn(file);
    const source = fold(realpathSync.native(file));
    // The seam: this worker's fs, synced into every module's bindings. Before
    // the second top-level open, read or copy of the source (the first is
    // its verification), its bytes are swapped.
    const fs = createRequire(import.meta.url)("node:fs");
    const originals = { openSync: fs.openSync, readFileSync: fs.readFileSync, copyFileSync: fs.copyFileSync };
    let inside = false;
    let accesses = 0;
    const hook = (name) =>
      function (target, ...rest) {
        if (!inside && typeof target === "string" && fold(resolve(target)) === source && ++accesses === 2) {
          inside = true;
          try {
            originals.copyFileSync.call(fs, join(REPO, "package.json"), target);
          } finally {
            inside = false;
          }
        }
        return originals[name].call(this, target, ...rest);
      };
    for (const name of Object.keys(originals)) fs[name] = hook(name);
    syncBuiltinESMExports();
    let thrown;
    try {
      withRealHarness("claude", { PATH: folder });
    } catch (error) {
      thrown = error;
    } finally {
      Object.assign(fs, originals);
      syncBuiltinESMExports();
    }
    expect(accesses, "the seam was reached").toBeGreaterThanOrEqual(2);
    expect(thrown?.message).toMatch(/not the file that was registered/);
    const copies = registeredStandIns().filter((registered) =>
      fold(registered).startsWith(fold(`${realpathSync.native(folder)}-without-claude`)),
    );
    expect(copies).toEqual([]);
  });

  // One read decides: a registered stand-in that does not match is refused on
  // that read, never looked up again (where a second read could match, and a
  // grant then approve the path as a real harness).
  it("refuses a changed stand-in on the read that found it changed, even if a second read would match", () => {
    const run = liveRunFolder("one-read-run");
    const self = {
      VITEST: "true",
      HKN_STAND_IN_RUN: run,
      HKN_REAL_HARNESS: "opencode",
      HOOKNOSTIC_PLAYBACK: "opencode-v2",
    };
    const bin = join(run, "bin");
    mkdirSync(bin, { recursive: true });
    const file = join(bin, cmd("opencode"));
    const original = process.platform === "win32" ? "@exit /b 0\r\n" : "#!/bin/sh\nexit 0\n";
    writeFileSync(file, original, { mode: 0o755 });
    registerStandIn(file, self);
    // Changed in place: the same file, other bytes of the same length.
    writeFileSync(file, original.replace("0", "1"));
    const real = fold(realpathSync.native(file));
    // Before the second open of it, its registered bytes are put back.
    const fs = createRequire(import.meta.url)("node:fs");
    const openSync = fs.openSync;
    let opens = 0;
    fs.openSync = function (target, ...rest) {
      if (typeof target === "string" && fold(resolve(target)) === real && ++opens === 2)
        fs.writeFileSync(target, original);
      return openSync.call(this, target, ...rest);
    };
    syncBuiltinESMExports();
    let approved;
    let thrown;
    try {
      approved = checkHarnessLaunch("opencode", file, { cwd: root, self });
    } catch (error) {
      thrown = error;
    } finally {
      fs.openSync = openSync;
      syncBuiltinESMExports();
    }
    expect(approved, "approved").toBeUndefined();
    expect(thrown?.message).toMatch(/registered as a stand-in, but it is not the file that was registered/);
  });

  // A registered path is looked up as given, before anything resolves it. If it
  // is registered, it must be that file, in place; a link at it or above it,
  // already there when it is first checked, is refused whatever grant exists.
  it.for(["symbolic link", "junction"])(
    "refuses a registered path that a %s already leads to an unregistered executable, though the case granted the harness",
    (kind, ctx) => {
      const tag = kind.replace(" ", "-");
      const run = liveRunFolder(`redirected-${tag}`);
      const granted = {
        VITEST: "true",
        HKN_STAND_IN_RUN: run,
        HKN_REAL_HARNESS: "opencode",
        HOOKNOSTIC_PLAYBACK: "opencode-v2",
      };
      const bin = join(run, "bin");
      mkdirSync(bin, { recursive: true });
      const file = join(bin, cmd("opencode"));
      writeFileSync(file, process.platform === "win32" ? "@exit /b 0\r\n" : "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      const registered = registerStandIn(file, granted);
      // An executable no run registered, outside the run's folder.
      const elsewhere = join(root, `unregistered-target-${tag}`);
      mkdirSync(elsewhere);
      const target = join(elsewhere, cmd("opencode"));
      writeFileSync(target, process.platform === "win32" ? "@echo real\r\n" : "#!/bin/sh\necho real\n", {
        mode: 0o755,
      });
      try {
        if (kind === "symbolic link") {
          renameSync(registered, `${registered}.aside`);
          symlinkSync(target, registered, "file");
        } else {
          renameSync(bin, `${bin}-aside`);
          symlinkSync(elsewhere, bin, "junction");
        }
      } catch (error) {
        ctx.skip(`this host cannot create a ${kind} (${error.code})`);
      }
      let approved;
      let thrown;
      try {
        approved = checkHarnessLaunch("opencode", registered, { cwd: root, self: granted });
      } catch (error) {
        thrown = error;
      }
      expect(approved, "approved as a real harness").toBeUndefined();
      expect(thrown?.message).toMatch(/registered as a stand-in, but it is not the file that was registered/);
    },
  );

  // withRealHarness copies the entry registered for the path it was asked
  // about, verified in place, and never follows a path to another launcher.
  it.for(["symbolic link", "junction"])(
    "refuses to copy a registered launcher that a %s redirects to a different registered launcher",
    (kind, ctx) => {
      const tag = kind.replace(" ", "-");
      // Two registered folders in this process's live run, each with a codex.
      const asked = standInTemp(`asked-${tag}-`);
      const other = standInTemp(`other-${tag}-`);
      const askedFile = join(asked, cmd("codex"));
      const otherFile = join(other, cmd("codex"));
      writeFileSync(askedFile, process.platform === "win32" ? "@exit /b 0\r\n" : "#!/bin/sh\nexit 0\n", {
        mode: 0o755,
      });
      writeFileSync(otherFile, process.platform === "win32" ? "@exit /b 2\r\n" : "#!/bin/sh\nexit 2\n", {
        mode: 0o755,
      });
      registerStandIn(askedFile);
      registerStandIn(otherFile, process.env, { prefix: ["other-recorder.mjs"] });
      try {
        if (kind === "symbolic link") {
          renameSync(askedFile, `${askedFile}.aside`);
          symlinkSync(otherFile, askedFile, "file");
        } else {
          renameSync(asked, `${asked}-aside`);
          symlinkSync(other, asked, "junction");
        }
      } catch (error) {
        ctx.skip(`this host cannot create a ${kind} (${error.code})`);
      }
      expect(() => withRealHarness("claude", { PATH: asked })).toThrow(/not the file that was registered/);
      const copies = registeredStandIns().filter(
        (registered) =>
          fold(registered).startsWith(fold(`${realpathSync.native(asked)}-without-claude`)) ||
          fold(registered).startsWith(fold(`${asked}-without-claude`)),
      );
      expect(copies, "a copy registered (with the other launcher's prefix)").toEqual([]);
    },
  );
});
