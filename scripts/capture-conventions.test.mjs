// The shared HKN_CAPTURE_DIR convention (.capture/README.md): a tee with no
// runner reads it with its own default, and the drift driver, which owns its
// run, keeps an inherited value away from the tees it starts.
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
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
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { readProjectToml } from "../packages/core/src/project-toml.js";
import { withCommandLookupIn } from "../packages/testkit/src/command-lookup.js";
import { recordEvidence } from "./collect-drift-capture.mjs";
import { readCaptureManifest, realLocation } from "./drive-capture-session-utils.mjs";
import { withoutNames } from "./environment-names.mjs";
import { assertHarnessesShadowed, DRIFT_HARNESS_BINARIES, writeStandIns } from "./harness-stand-ins.mjs";
import { stageDriftCapture } from "./stage-drift-capture.mjs";
import { registerStandIn, standInTemp } from "./stand-in-run.mjs";

const repo = fileURLToPath(new URL("..", import.meta.url));
const tempDirs = [];
const tempDir = (prefix) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
};
/** This environment without HKN_CAPTURE_DIR as a child reads it: any spelling on Windows. */
const withoutCaptureDir = () => withoutNames(process.env, ["HKN_CAPTURE_DIR"]);

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("command-hook tees", () => {
  // Each appends the hook's stdin to <record folder>/Stop.jsonl.
  const run = (tee, env) =>
    spawnSync(process.execPath, [tee, "Stop"], {
      input: JSON.stringify({ hook_event_name: "Stop", stop_hook_active: true }),
      env,
      encoding: "utf8",
      timeout: 10_000,
    });

  it.each([
    ".capture/claude/capture.mjs",
    ".capture/codex-capture/capture.mjs",
    ".capture/claude-output/probe.mjs",
    ".capture/codex-output/probe.mjs",
  ])("%s records into HKN_CAPTURE_DIR, and beside itself when unset", (tee) => {
    // Both runs use a temporary copy, so whatever the tee does, its default
    // folder is never the checkout's.
    const copy = join(tempDir("hooknostic-tee-copy-"), "tee.mjs");
    copyFileSync(join(repo, tee), copy);
    const beside = join(copy, "..", "captured");

    const records = tempDir("hooknostic-tee-records-");
    const chosen = run(copy, { ...withoutCaptureDir(), HKN_CAPTURE_DIR: records });
    expect(chosen.status, chosen.stderr).toBe(0);
    expect(readdirSync(records)).toEqual(["Stop.jsonl"]);
    expect(readFileSync(join(records, "Stop.jsonl"), "utf8")).toContain('"hook_event_name":"Stop"');
    expect(existsSync(beside)).toBe(false);

    const fallback = run(copy, withoutCaptureDir());
    expect(fallback.status, fallback.stderr).toBe(0);
    expect(readdirSync(beside)).toEqual(["Stop.jsonl"]);
  });
});

describe("drift driver sessions", () => {
  // A stand-in harness fires one hook, loading the tee from the scratch folder
  // the way the real harness does, in the environment the driver gave it.
  const STAND_IN = `import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
const name = process.argv[2];
// For a test: how many starts of a harness (never git) end, exit 3, before
// any of the stand-in runs, as a process that failed to start would.
const failing = process.env.HKN_STAND_IN_FAILED_STARTS;
if (failing && name !== "git") {
  const left = Number(readFileSync(failing, "utf8"));
  if (left > 0) {
    writeFileSync(failing, String(left - 1));
    process.exit(3);
  }
}
// That it started: the first thing it does, so a harness that exited before
// this ran none of it.
if (process.env.HKN_STAND_IN_STARTED) {
  mkdirSync(process.env.HKN_STAND_IN_STARTED, { recursive: true });
  writeFileSync(join(process.env.HKN_STAND_IN_STARTED, name + "-" + process.pid), "");
}
// ok: this run's session, kept as the harness keeps it. stale: an earlier
// session's record there, and none of this run's. empty: this run's record,
// empty. outer: ok, and a file written into the home the harness inherited.
const mode = process.env.HKN_STAND_IN_MODE ?? "ok";
const id = "stand-in-" + process.pid;
const put = (path, text) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};
const keep = (path, earlier) => (mode === "stale" ? put(earlier, "{}\\n") : put(path, mode === "empty" ? "" : "{}\\n"));
// What reached git init: an inherited GIT_DIR or NODE_OPTIONS, and the global config it reads.
if (name === "git")
  writeFileSync(
    join(process.cwd(), "git-env.json"),
    JSON.stringify({
      gitDir: process.env.GIT_DIR ?? null,
      globalConfig: process.env.GIT_CONFIG_GLOBAL ?? null,
      nodeOptions: process.env.NODE_OPTIONS ?? null,
    }),
  );
// silent: the harness starts and exits, and its tee writes nothing.
if (mode === "silent" && name !== "git") process.exit(0);
// APPDATA: a home no drive names as its harness's own, on any platform.
if (mode === "outer" && name !== "git" && process.env.APPDATA)
  put(join(process.env.APPDATA, "stand-in-account-state"), "written outside\\n");
// outer-link: ok, and a link (a junction on Windows) made in that home, to a
// disposable folder beside the scratch project.
if (mode === "outer-link" && name !== "git" && process.env.APPDATA) {
  const target = join(dirname(process.cwd()), "outer-link-target-" + process.pid);
  put(join(target, "kept-elsewhere"), "\\n");
  mkdirSync(process.env.APPDATA, { recursive: true });
  symlinkSync(target, join(process.env.APPDATA, "stand-in-link"), "junction");
}
// root-link, root-file, root-gone: ok, and a sentinel folder the launch made
// (its XDG folder; for OpenCode, whose XDG folders are its own, its home's
// AppData) replaced by a link (a junction on Windows) to a disposable folder,
// replaced by a regular file, or removed.
if (mode.startsWith("root-") && name !== "git") {
  const root = name === "opencode" ? dirname(process.env.APPDATA) : dirname(process.env.XDG_CONFIG_HOME);
  rmSync(root, { recursive: true, force: true });
  if (mode === "root-link") {
    const target = join(dirname(process.cwd()), "root-target-" + process.pid);
    mkdirSync(target, { recursive: true });
    symlinkSync(target, root, "junction");
  } else if (mode === "root-file") writeFileSync(root, "");
}
// deviceid: ok, and the device id Copilot 1.0.126 wrote on Linux, a regular
// file at exactly XDG_CACHE_HOME/Microsoft/DeveloperTools/deviceid.
// deviceid+<name>: that file, and <name> beside it. deviceid-dir: an empty
// folder of that name; deviceid-dir-file: a folder of that name holding a
// file; deviceid-link: a link of that name (a junction on Windows) to a
// disposable folder; deviceid-linked-folder: DeveloperTools a link to a
// disposable folder that holds a regular deviceid.
if (mode.startsWith("deviceid") && name !== "git" && process.env.XDG_CACHE_HOME) {
  const tools = join(process.env.XDG_CACHE_HOME, "Microsoft", "DeveloperTools");
  const elsewhere = () => {
    const target = join(dirname(process.cwd()), "deviceid-target-" + process.pid);
    mkdirSync(target, { recursive: true });
    return target;
  };
  if (mode === "deviceid") put(join(tools, "deviceid"), "stand-in-id\\n");
  else if (mode.startsWith("deviceid+")) {
    put(join(tools, "deviceid"), "stand-in-id\\n");
    put(join(tools, mode.slice("deviceid+".length)), "stand-in-id\\n");
  } else if (mode === "deviceid-dir") mkdirSync(join(tools, "deviceid"), { recursive: true });
  else if (mode === "deviceid-dir-file") put(join(tools, "deviceid", "inner"), "stand-in-id\\n");
  else if (mode === "deviceid-link") {
    mkdirSync(tools, { recursive: true });
    symlinkSync(elsewhere(), join(tools, "deviceid"), "junction");
  } else if (mode === "deviceid-linked-folder") {
    const target = elsewhere();
    put(join(target, "deviceid"), "stand-in-id\\n");
    mkdirSync(dirname(tools), { recursive: true });
    symlinkSync(target, tools, "junction");
  }
}
// shell: ok, and the startup cache PowerShell writes when the harness starts it.
if (mode === "shell" && name !== "git" && process.env.LOCALAPPDATA)
  put(join(process.env.LOCALAPPDATA, "Microsoft", "Windows", "PowerShell", "StartupProfileData-NonInteractive"), "");
// shell-elsewhere: ok, and the cache's file name somewhere that is not LOCALAPPDATA.
if (mode === "shell-elsewhere" && name !== "git" && process.env.XDG_CONFIG_HOME)
  put(join(dirname(process.env.XDG_CONFIG_HOME), "Local", "Microsoft", "Windows", "PowerShell", "StartupProfileData-NonInteractive"), "");
// shell-beside: ok, and another file beside that cache, which is no shell's.
if (mode === "shell-beside" && name !== "git" && process.env.LOCALAPPDATA)
  put(join(process.env.LOCALAPPDATA, "Microsoft", "Windows", "PowerShell", "StartupProfileData-NonInteractive.account"), "");
if (name === "opencode") {
  const plugin = await import(pathToFileURL(join(process.cwd(), ".opencode", "plugins", "hooknostic-capture.js")).href);
  const hooks = await plugin.default({ directory: process.cwd() });
  await hooks["chat.message"]({ sessionID: id }, { message: { sessionID: id } });
  // The session store, where OpenCode keeps it and the driver looks for it.
  if (process.env.XDG_DATA_HOME) {
    const store = join(process.env.XDG_DATA_HOME, "opencode", "opencode.db");
    mkdirSync(dirname(store), { recursive: true });
    if (mode === "empty") writeFileSync(store, "");
    else {
      const { DatabaseSync } = await import("node:sqlite");
      const db = new DatabaseSync(store);
      db.exec("CREATE TABLE session (id TEXT PRIMARY KEY)");
      db.prepare("INSERT INTO session (id) VALUES (?)").run(mode === "stale" ? "ses_earlier" : id);
      db.close();
    }
  }
  // What reached the harness: the OpenCode variables, and its data home.
  const opencode = Object.keys(process.env).filter((key) => /^opencode/i.test(key));
  writeFileSync(join(process.cwd(), "stand-in-env.json"), JSON.stringify({ opencode, data: process.env.XDG_DATA_HOME }));
} else if (name !== "git") {
  // Where the drive told the harness to keep its account state, with this
  // run's session there as the harness keeps it, which the driver looks for.
  let homes;
  let payload;
  if (name === "claude") {
    homes = { home: process.env.CLAUDE_CONFIG_DIR };
    const transcript = join(homes.home ?? process.cwd(), "projects", "stand-in", id + ".jsonl");
    if (homes.home) keep(transcript, join(homes.home, "projects", "stand-in", "earlier.jsonl"));
    payload = { session_id: id, transcript_path: transcript };
  } else if (name === "codex") {
    homes = { home: process.env.CODEX_HOME };
    // Codex keeps its state databases in CODEX_SQLITE_HOME when it is set.
    if (process.env.CODEX_SQLITE_HOME) put(join(process.env.CODEX_SQLITE_HOME, "state.sqlite"), "");
    const day = join(homes.home ?? process.cwd(), "sessions", "2026", "01", "01");
    const transcript = join(day, "rollout-" + id + ".jsonl");
    if (homes.home) keep(transcript, join(day, "rollout-earlier.jsonl"));
    payload = { session_id: id, transcript_path: transcript };
  } else {
    // Copilot keeps its cache under %LOCALAPPDATA%\\copilot on Windows and
    // $XDG_CACHE_HOME/copilot on Linux; LOCALAPPDATA means nothing to it
    // elsewhere, and this stand-in keeps no cache on macOS, where no drive
    // ran (HKN_STAND_IN_PLATFORM models each on any host). no-cache: it keeps
    // none. cache-beside: also a file in the XDG cache folder outside copilot/.
    const platform = process.env.HKN_STAND_IN_PLATFORM ?? process.platform;
    const windows = platform === "win32";
    const linux = platform === "linux";
    homes = {
      home: process.env.COPILOT_HOME,
      ...(windows ? { localAppData: process.env.LOCALAPPDATA } : {}),
      ...(linux ? { cache: process.env.XDG_CACHE_HOME } : {}),
    };
    if (homes.home) {
      const state = join(homes.home, "session-state");
      keep(join(state, id, "events.jsonl"), join(state, "earlier", "events.jsonl"));
    }
    // cache-link: the cache folder is a link (a junction on Windows, which
    // needs no privilege) to another disposable folder holding a cache's file.
    // cache-link-inside: a real cache, with a link in it to such a folder.
    const cacheRoot = windows ? homes.localAppData : linux ? homes.cache : undefined;
    const elsewhere = () => {
      const target = join(dirname(process.cwd()), "link-target-" + process.pid);
      put(join(target, "pkg", "stand-in", "app.js"), "\\n");
      return target;
    };
    if (cacheRoot && mode === "cache-link") {
      mkdirSync(cacheRoot, { recursive: true });
      symlinkSync(elsewhere(), join(cacheRoot, "copilot"), "junction");
    } else if (cacheRoot && mode !== "no-cache") put(join(cacheRoot, "copilot", "pkg", "stand-in", "app.js"), "\\n");
    if (cacheRoot && mode === "cache-link-inside") symlinkSync(elsewhere(), join(cacheRoot, "copilot", "pkg", "linked"), "junction");
    if (mode === "cache-beside" && process.env.XDG_CACHE_HOME)
      put(join(process.env.XDG_CACHE_HOME, "copilot.other", "stand-in-cache.json"), "{}\\n");
    payload = { sessionId: id };
    // Whether the drive started Copilot offline (COPILOT_OFFLINE).
    writeFileSync(join(process.cwd(), "stand-in-offline.json"), JSON.stringify(process.env.COPILOT_OFFLINE ?? null));
  }
  writeFileSync(join(process.cwd(), "stand-in-env.json"), JSON.stringify(homes));
  // The hook the harness fires, through the tee the drive installed.
  const tee =
    name === "copilot"
      ? spawnSync(process.execPath, [join(process.cwd(), "capture-tee.mjs"), join(process.cwd(), "captured"), "sessionStart", "", "0"], {
          input: JSON.stringify(payload),
        })
      : spawnSync(process.execPath, [join(process.cwd(), "capture.mjs"), "SessionStart"], { input: JSON.stringify(payload) });
  process.exit(tee.status ?? 1);
}
`;
  const DRIVE = `const [driver, repo, harness, scratch, tempRecord] = process.argv.slice(2);
// The temporary folder this driver process sees, where its tool folder goes.
(await import("node:fs")).writeFileSync(tempRecord, (await import("node:os")).tmpdir());
const { driveClaude, driveCodex, driveCopilot, driveOpencode, prepareScratch, reportHarnessExit } = await import(driver);
prepareScratch(repo, harness, scratch);
const result =
  harness === "claude"
    ? await driveClaude(scratch, { url: "http://127.0.0.1:9" })
    : harness === "codex"
      ? await driveCodex(scratch, { baseUrl: "http://127.0.0.1:9/v1", name: "stand-in" })
      : harness === "copilot"
        ? await driveCopilot(scratch, { baseUrl: "http://127.0.0.1:9", name: "stand-in" }, undefined, {
            platform: process.env.HKN_DRIVE_PLATFORM || undefined,
          })
        : await driveOpencode(scratch, "stand-in");
// As the driver's own command line reports it: a harness that failed is never a silent exit.
reportHarnessExit(result);
process.exit(result.code ?? 1);
`;

  const harnesses = [
    ["claude", ["captured"], "SessionStart.jsonl"],
    ["codex", ["captured"], "SessionStart.jsonl"],
    ["opencode", [".opencode", "plugins", "captured"], "chat.message.jsonl"],
  ];
  // A child on Windows reads any spelling as HKN_CAPTURE_DIR; elsewhere another
  // spelling is another variable, which no tee reads.
  const spellings = process.platform === "win32" ? ["HKN_CAPTURE_DIR", "hkn_capture_dir"] : ["HKN_CAPTURE_DIR"];
  const cases = spellings.flatMap((spelling) => harnesses.map((harness) => [spelling, ...harness]));

  /**
   * Drives `harness`, whose binary is the stand-in, with `inherited` added to
   * the driver's environment. The homes the driver inherits stand for the
   * account's, in `account`: never the real ones, which a drive that failed to
   * isolate its harness would otherwise reach.
   */
  // `cli` runs the driver's own command line (main) with `--scratch`, as a
  // caller does, rather than the drive function; its verdict is not checked.
  const driveStandIn = (
    harness,
    inherited,
    {
      expectFailure = false,
      root: reused,
      cli = false,
      anyStatus = false,
      args: extra = [],
      failedStarts = 0,
      failedHarnessStarts = 0,
    } = {},
  ) => {
    // A reused root runs the drive again in the same scratch folder. A new one
    // is inside the live run's folder, where the stand-ins written here are
    // registered (scripts/stand-in-run.mjs).
    const root = reused ?? standInTemp("drift-records-");
    const account = join(root, "account");
    const accountHomes = {
      HOME: join(account, "home"),
      USERPROFILE: join(account, "home"),
      APPDATA: join(account, "appdata"),
      LOCALAPPDATA: join(account, "localappdata"),
      XDG_CONFIG_HOME: join(account, "xdg-config"),
      XDG_DATA_HOME: join(account, "xdg-data"),
      XDG_STATE_HOME: join(account, "xdg-state"),
      XDG_CACHE_HOME: join(account, "xdg-cache"),
    };
    for (const dir of Object.values(accountHomes)) mkdirSync(dir, { recursive: true });
    const bin = join(root, "bin");
    const scratch = join(root, "scratch");
    mkdirSync(bin, { recursive: true });
    const standIn = join(root, "stand-in.mjs");
    writeFileSync(standIn, STAND_IN);
    const drive = join(root, "drive.mjs");
    writeFileSync(drive, DRIVE);
    // `bin` is the whole PATH: a stand-in for every harness the driver can
    // start, and the `git init` before a drive (scripts/harness-stand-ins.mjs).
    writeStandIns(bin, standIn, { names: [...DRIFT_HARNESS_BINARIES, "git"], withName: true });
    // The driver's temporary folder in `root` too: its start-time probe makes a
    // tool folder there (hkn-tool-*), which a driver ended at the timeout below
    // cannot remove itself, and `root` goes with the run's folder.
    const temp = join(root, "temp");
    mkdirSync(temp, { recursive: true });
    const temps = { TEMP: temp, TMP: temp, TMPDIR: temp };
    // For a test: the harness's first starts end before any of the stand-in runs.
    const harnessFaults = {};
    if (failedHarnessStarts > 0) {
      harnessFaults.HKN_STAND_IN_FAILED_STARTS = join(root, "stand-in-failed-starts.txt");
      writeFileSync(harnessFaults.HKN_STAND_IN_FAILED_STARTS, String(failedHarnessStarts));
    }
    // The stand-in's control variables are this helper's alone: none is
    // inherited, in any spelling, so a stand-in never decrements a counter or
    // marks a start anywhere a case did not make for it.
    const env = withCommandLookupIn(bin, {
      ...withoutNames(withoutCaptureDir(), [...Object.keys(accountHomes), ...Object.keys(temps), ...STAND_IN_CONTROLS]),
      ...accountHomes,
      ...temps,
      ...harnessFaults,
      ...inherited,
    });
    assertHarnessesShadowed(env);
    const driver = pathToFileURL(join(repo, "scripts/drive-capture-session.mjs")).href;
    const args = cli
      ? [
          "--experimental-strip-types",
          join(repo, "scripts/drive-capture-session.mjs"),
          harness,
          "--scratch",
          scratch,
          ...extra,
        ]
      : ["--experimental-strip-types", drive, driver, repo, harness, scratch, join(root, "driver-temp.txt")];
    // The stand-in harness whose start is marked: OpenCode v2's is a copy of Node, which marks nothing.
    const standInHarness = harness === "opencode-v1" ? "opencode" : harness === "opencode-v2" ? undefined : harness;
    // Its harness's start may be made again only where the run owns everything
    // it writes: a --capture-manifest is the caller's, and the first attempt claimed it.
    const replaySafe = !extra.includes("--capture-manifest");
    const { result, attempts, marked } = startDriver(root, args, env, {
      failedStarts,
      harness: standInHarness,
      replaySafe,
    });
    if (anyStatus) {
      // The caller checks what the run left, whatever its verdict.
    } else if (cli) {
      // main exits with the comparator's verdict: 0, 4 or 5, never a drive failure.
      expect([0, 4, 5], result.stdout + result.stderr).toContain(result.status);
    } else if (expectFailure) {
      expect(result.status, result.stdout + result.stderr).not.toBe(0);
      // A failed drive says why on stderr; one that does not is described here
      // by what is known of it, never by its environment or paths.
      expect(
        result.stderr,
        `the driver failed printing nothing on stderr (${startOutcome(result)}, attempts ${attempts}, ` +
          `driver start marked: ${marked ? "yes" : "no"})`,
      ).not.toBe("");
    } else expect(result.status, result.stdout + result.stderr).toBe(0);
    return { root, scratch, account, result, attempts };
  };

  /** The stand-in's control variables, which only driveStandIn and startDriver set. */
  const STAND_IN_CONTROLS = ["HKN_STAND_IN_FAILED_STARTS", "HKN_STAND_IN_STARTED"];
  /** How many times a drive that never got to run is started, in all. */
  const START_ATTEMPTS = 3;
  /** The driver's report of a harness that did not exit 0 (reportHarnessExit), and its exit. */
  const HARNESS_FAILED = /\[drift\] harness exit (?!0\b)(\S+)/;
  /** The driver's report of what a harness printed (reportHarnessExit): only a harness that printed nothing has none. */
  const HARNESS_SAID = /\[drift\] harness output tail:/;
  /** A start's outcome, in words: its exit status or signal, and any spawn error. */
  const startOutcome = (result) =>
    [
      result.error ? `spawn error ${result.error.code ?? result.error.message}` : undefined,
      result.signal ? `signal ${result.signal}` : undefined,
      result.status !== null && result.status !== undefined ? `exit ${result.status}` : undefined,
    ]
      .filter(Boolean)
      .join(", ") || "no status";
  /**
   * Runs the driver (`node <args>`) in `root` with `env`, and returns its
   * result once the drive got to run, with `attempts` and whether the driver's
   * start was marked. Two starts ran none of the drive, and say nothing about
   * it, so each is made again, up to START_ATTEMPTS in all, and then this
   * throws, with each attempt's outcome:
   * - the driver's: a preload, the first code the process runs, marks its
   *   start, and a process that exited before that, printing nothing, ran none
   *   of the driver (on Windows CI one exited non-zero in 78 ms, faster than
   *   Node can load the driver);
   * - its harness's, only where the whole invocation is `replaySafe` (it owns
   *   no output a caller named, such as --capture-manifest, which the first
   *   attempt already claimed): the stand-in marks its start first thing (in
   *   HKN_STAND_IN_STARTED), and a `harness` the driver reported failing
   *   (reportHarnessExit) with no mark and no output at all (no output tail
   *   reported) ran none of the stand-in. A harness that said anything, a
   *   launcher's or a module's error say, keeps its result and its words.
   * Anything else is the drive's result, kept as it is: a driver or stand-in
   * that started and then failed, silently or not, is never started again.
   * For a test: `failedStarts` replaces the first starts with a process that
   * exits 3 before any of the driver runs, and `start(attempt)` replaces each
   * start outright with the `{ result, marked, harnessStarted }` it returns.
   */
  const startDriver = (root, args, env, { failedStarts = 0, start, harness, replaySafe = true } = {}) => {
    const marker = join(root, "driver-started.txt");
    const preload = join(root, "driver-started.mjs");
    const standIns = join(root, "stand-ins-started");
    writeFileSync(
      preload,
      `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, String(process.pid));\n`,
    );
    const spawnStart = (attempt) => {
      rmSync(marker, { force: true });
      rmSync(standIns, { recursive: true, force: true });
      const command =
        attempt <= failedStarts ? ["-e", "process.exit(3)"] : ["--import", pathToFileURL(preload).href, ...args];
      const result = spawnSync(process.execPath, command, {
        cwd: root,
        encoding: "utf8",
        timeout: 60_000,
        env: { ...env, HKN_STAND_IN_STARTED: standIns },
      });
      const harnessStarted =
        harness === undefined ||
        (existsSync(standIns) && readdirSync(standIns).some((file) => file.startsWith(`${harness}-`)));
      return { result, marked: existsSync(marker), harnessStarted };
    };
    const failed = [];
    for (let attempt = 1; ; attempt += 1) {
      const { result, marked, harnessStarted = true } = (start ?? spawnStart)(attempt);
      const printed = `${result.stdout ?? ""}${result.stderr ?? ""}`;
      const harnessExit = HARNESS_FAILED.exec(printed)?.[1];
      let unrun;
      if (!marked && printed === "") unrun = `the driver never started: ${startOutcome(result)}`;
      else if (
        replaySafe &&
        result.status !== 0 &&
        harnessExit !== undefined &&
        !harnessStarted &&
        !HARNESS_SAID.test(printed)
      ) {
        unrun = `the ${harness} stand-in never started: harness exit ${harnessExit}`;
      }
      if (unrun === undefined) return { result, attempts: attempt, marked };
      failed.push(unrun);
      if (attempt === START_ATTEMPTS) {
        throw new Error(
          `The drive never got to run in ${START_ATTEMPTS} attempts (${failed.join("; ")}): ` +
            "each time a process exited before any of its code ran.",
        );
      }
    }
  };

  // The owner's rule for the real Windows profile: a run whose harness still
  // reads it (Codex's .agents\skills there) prints a limit: line, where that
  // folder exists, and runs; nothing is refused, whichever account runs it.
  // This drive runs as this test's own account, which is no lane account.
  it.runIf(process.platform === "win32")(
    "starts a Codex drive on Windows as whichever account runs it, and refuses nothing",
    () => {
      // driveStandIn requires the drive to exit 0.
      const { result, scratch, root } = driveStandIn("codex", {});
      expect(result.stdout + result.stderr).not.toMatch(/Refusing to start Codex/);
      // The driver's temporary folder, and so its tool folder, is in the case
      // root: a driver ended at the spawn timeout leaves nothing outside it.
      const temp = readFileSync(join(root, "driver-temp.txt"), "utf8");
      const rest = relative(realpathSync.native(root), realpathSync.native(temp));
      expect(rest !== "" && !rest.startsWith("..") && !isAbsolute(rest), temp).toBe(true);
      // The stand-in ran: its tee recorded the session.
      expect(readdirSync(join(scratch, "captured")).filter((file) => file.endsWith(".jsonl")).length).toBeGreaterThan(
        0,
      );
    },
  );

  // A --scratch is the caller's: main runs each drive in a fresh folder under
  // it, so the caller's own files, and an earlier run's records, stay as they were.
  it.each(["claude", "codex", "copilot"])(
    "leave the caller's files in a --scratch a %s drift run is given",
    (harness) => {
      const root = standInTemp("drift-caller-");
      const caller = join(root, "scratch");
      mkdirSync(join(caller, "captured"), { recursive: true });
      writeFileSync(join(caller, "captured", "caller.txt"), "the caller's\n");
      const { result } = driveStandIn(harness, {}, { root, cli: true });
      expect(readFileSync(join(caller, "captured", "caller.txt"), "utf8")).toBe("the caller's\n");
      const ran = /\[drift\] harness=\S+ transport=\S+ scratch=(.+)$/m.exec(result.stdout)?.[1]?.trim();
      expect(ran, result.stdout).toBeTypeOf("string");
      expect(dirname(ran)).toBe(realpathSync.native(caller));
      // This run's records, in its own folder.
      expect(readdirSync(join(ran, "captured")).filter((file) => file.endsWith(".jsonl")).length).toBeGreaterThan(0);
    },
  );

  // harness-watch stages the folder named in the manifest the driver writes at
  // the path its caller gives (--capture-manifest): this invocation's, never an
  // earlier run's beside it. OpenCode v1 writes it before its plugin dependency
  // is installed, so with no build named it stops right after; OpenCode v2's
  // drive.mjs runs with Node standing in for OpenCode, and its root is named
  // whatever its exit. A file at the old fixed name in the caller's root stays.
  it.each([
    ["claude", "claude", ["captured"]],
    ["codex", "codex", ["captured"]],
    ["copilot", "copilot", ["captured"]],
    ["opencode-v1", "opencode", [".opencode", "plugins", "captured"]],
    ["opencode-v2", "hooknostic-v2", ["captured"]],
  ])(
    "name the %s run's own capture folder in the manifest its caller chose, and stage only that one",
    (harness, label, sink) => {
      const root = standInTemp("drift-manifest-");
      const caller = join(root, "scratch");
      // An earlier run's folder and records, and a caller's file at the old export name.
      const older = join(caller, `${label}-older`, ...sink);
      mkdirSync(older, { recursive: true });
      writeFileSync(join(older, "earlier.jsonl"), "{}\n");
      writeFileSync(join(caller, "drift-capture.json"), "the caller's\n");
      const manifest = join(root, "manifests", `${harness}.json`);
      // For v2, a copy of this Node standing in for OpenCode, registered in the
      // live run, which the drive's launch check allows (scripts/harness-launch.mjs).
      const nodeStandIn = () => {
        const file = join(root, process.platform === "win32" ? "opencode.exe" : "opencode");
        copyFileSync(process.execPath, file);
        chmodSync(file, 0o755);
        registerStandIn(file);
        return file;
      };
      const inherited =
        harness === "opencode-v2"
          ? { HKN_OPENCODE_BINARY: nodeStandIn(), HOOKNOSTIC_PLAYBACK_VERSION: "" }
          : { HOOKNOSTIC_PLAYBACK_VERSION: "" };
      const { result } = driveStandIn(harness, inherited, {
        root,
        cli: true,
        anyStatus: true,
        args: ["--capture-manifest", manifest],
      });
      const output = result.stdout + result.stderr;
      const entry = readCaptureManifest(manifest);
      expect(entry?.harness, output).toBe(harness === "opencode-v1" ? "opencode" : harness);
      const run = relative(realLocation(caller), realLocation(entry.captured)).split(sep);
      expect(run.slice(1), output).toEqual(sink);
      expect(run[0].startsWith(`${label}-`) && run[0] !== `${label}-older`).toBe(true);
      if (harness !== "opencode-v1" && harness !== "opencode-v2") {
        // This run's records stage, as harness-watch stages them, and are evidence; the earlier run's do not.
        const staged = join(root, "staged");
        expect(stageDriftCapture(manifest, root, staged).status).toBe("staged");
        expect(readdirSync(staged)).not.toContain("earlier.jsonl");
        expect(recordEvidence(harness, staged).length, output).toBeGreaterThan(0);
      }
      expect(readFileSync(join(older, "earlier.jsonl"), "utf8")).toBe("{}\n");
      expect(readFileSync(join(caller, "drift-capture.json"), "utf8")).toBe("the caller's\n");
    },
    120_000,
  );

  it("keep each invocation's manifest its own when two share a root", () => {
    const root = standInTemp("drift-manifests-");
    const first = join(root, "first.json");
    const second = join(root, "second.json");
    driveStandIn("claude", {}, { root, cli: true, anyStatus: true, args: ["--capture-manifest", first] });
    driveStandIn("claude", {}, { root, cli: true, anyStatus: true, args: ["--capture-manifest", second] });
    const a = readCaptureManifest(first).captured;
    const b = readCaptureManifest(second).captured;
    expect(a).not.toBe(b);
    expect(dirname(dirname(a))).toBe(dirname(dirname(b)));
  }, 120_000);

  it("refuse a manifest path that already exists, before anything runs", () => {
    const root = standInTemp("drift-manifest-taken-");
    const manifest = join(root, "taken.json");
    writeFileSync(manifest, "someone else's\n");
    const { result } = driveStandIn(
      "claude",
      {},
      {
        root,
        cli: true,
        anyStatus: true,
        args: ["--capture-manifest", manifest],
      },
    );
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("already exists");
    expect(readFileSync(manifest, "utf8")).toBe("someone else's\n");
    expect(existsSync(join(root, "scratch"))).toBe(false);
  }, 60_000);

  const standIns = ["claude", "codex", "copilot", "opencode"];
  // A drive's check is against this run's session, as its hooks reported it: an
  // earlier session left in the drive's home, or this run's left empty, is no
  // evidence the run kept its state there.
  it.each(
    standIns.flatMap((harness) => [
      [harness, "stale"],
      [harness, "empty"],
    ]),
  )("fail a %s drive whose own home holds only a %s session", (harness, mode) => {
    const { result } = driveStandIn(harness, { HKN_STAND_IN_MODE: mode }, { expectFailure: true });
    expect(result.stderr).toMatch(/this run|holds no session|left it empty|kept nothing|no session store/);
  });

  // A driver process that exits before any of its code runs (CI saw one exit
  // non-zero, printing nothing, in 78 ms) is no failed drive: it is started
  // again, and the drive's own verdict is what the case checks.
  it("starts again a driver that never started, and judges the drive it then runs", () => {
    // One start that runs nothing, then real ones: a real start may itself
    // fail to start, so the drive may run on either of the two left.
    const { result, attempts } = driveStandIn(
      "opencode",
      { HKN_STAND_IN_MODE: "empty" },
      { expectFailure: true, failedStarts: 1 },
    );
    // The drive's own verdict, first: without the restart this is CI's failure.
    expect(result.stderr).toMatch(/this run|holds no session|left it empty|kept nothing|no session store/);
    expect(attempts).toBeGreaterThanOrEqual(2);
    expect(attempts).toBeLessThanOrEqual(START_ATTEMPTS);
  });

  // The restart's rule, against starts whose outcomes the case sets.
  describe("a driver's start", () => {
    const outcome = (fields) => ({ status: null, signal: null, stdout: "", stderr: "", ...fields });
    const controlled = (outcomes, { replaySafe = true } = {}) => {
      const asked = [];
      const start = (attempt) => {
        asked.push(attempt);
        return outcomes[attempt - 1];
      };
      return {
        asked,
        run: () => startDriver(standInTemp("drift-start-"), [], {}, { start, harness: "opencode", replaySafe }),
      };
    };
    const unstarted = (fields) => ({ result: outcome(fields), marked: false });
    // The driver ran and reported its harness failing: `harnessStarted` says
    // whether the stand-in marked its start.
    const harnessFailed = (harnessStarted, code = 3) => ({
      result: outcome({ status: code, stdout: `[drift] harness exit ${code}\n` }),
      marked: true,
      harnessStarted,
    });

    it("is made again after one that ran nothing, and the first that ran is the result", () => {
      const ran = { result: outcome({ status: 0, stdout: "drove\n" }), marked: true };
      const { asked, run } = controlled([unstarted({ status: 3 }), ran]);
      const { result, attempts } = run();
      expect(attempts).toBe(2);
      expect(asked).toEqual([1, 2]);
      expect(result).toBe(ran.result);
    });

    it("fails after three that ran nothing, naming each one's outcome", () => {
      const { asked, run } = controlled([
        unstarted({ status: 3221225794 }),
        unstarted({ signal: "SIGKILL" }),
        unstarted({
          error: Object.assign(new Error("spawn failed"), { code: "EPERM" }),
          stdout: undefined,
          stderr: undefined,
        }),
      ]);
      expect(run).toThrow(
        "The drive never got to run in 3 attempts (the driver never started: exit 3221225794; " +
          "the driver never started: signal SIGKILL; the driver never started: spawn error EPERM)",
      );
      expect(asked).toEqual([1, 2, 3]);
    });

    it("is made again after one whose harness never started, and names each", () => {
      const { asked, run } = controlled([harnessFailed(false, 3), harnessFailed(false, 9), harnessFailed(false, 3)]);
      expect(run).toThrow(
        "The drive never got to run in 3 attempts (the opencode stand-in never started: harness exit 3; " +
          "the opencode stand-in never started: harness exit 9; the opencode stand-in never started: harness exit 3)",
      );
      expect(asked).toEqual([1, 2, 3]);
    });

    it("is made again after one whose harness never started, and the next that ran is the result", () => {
      const ran = { result: outcome({ status: 1, stderr: "opencode's hooks reported no session\n" }), marked: true };
      const { asked, run } = controlled([harnessFailed(false), ran]);
      expect(run().result).toBe(ran.result);
      expect(asked).toEqual([1, 2]);
    });

    // A launcher or module error before the mark is a failure with words, kept
    // with them: restarting could pass an intermittent defect, and would drop
    // a deterministic one's diagnostic.
    it("is not made again after one whose harness never marked its start but said something", () => {
      const said = {
        result: outcome({
          status: 1,
          stdout: "[drift] harness exit 1\n[drift] harness output tail:\nthe launcher's own error\n",
        }),
        marked: true,
        harnessStarted: false,
      };
      const { asked, run } = controlled([said, harnessFailed(false)]);
      expect(run().result).toBe(said.result);
      expect(asked).toEqual([1]);
    });

    // An invocation that owns a caller's output (a --capture-manifest the
    // first attempt claimed) is never replayed after its driver started.
    it("is not made again after a silent harness when the invocation is not replay-safe", () => {
      const silent = harnessFailed(false);
      const { asked, run } = controlled([silent, harnessFailed(false)], { replaySafe: false });
      expect(run().result).toBe(silent.result);
      expect(asked).toEqual([1]);
    });

    // Before the driver ran, nothing was claimed: that restart is made whatever the invocation.
    it("is made again after a driver that never started, even when the invocation is not replay-safe", () => {
      const ran = { result: outcome({ status: 0, stdout: "drove\n" }), marked: true };
      const { asked, run } = controlled([unstarted({ status: 3 }), ran], { replaySafe: false });
      expect(run().result).toBe(ran.result);
      expect(asked).toEqual([1, 2]);
    });

    // A harness that started and then failed is the drive's own failure.
    it("is not made again after one whose harness started and then failed", () => {
      const failed = harnessFailed(true);
      const { asked, run } = controlled([failed, harnessFailed(false)]);
      expect(run().result).toBe(failed.result);
      expect(asked).toEqual([1]);
    });

    // A driver that started and then failed silently is the driver's own
    // failure: restarting it could hide a defect in it.
    it("is not made again after one that started and failed printing nothing", () => {
      const silent = { result: outcome({ status: 1 }), marked: true };
      const { asked, run } = controlled([silent, unstarted({ status: 3 })]);
      const { result, attempts } = run();
      expect(attempts).toBe(1);
      expect(asked).toEqual([1]);
      expect(result).toBe(silent.result);
    });

    it("is not made again after one that printed anything, marked or not", () => {
      const printed = { result: outcome({ status: 1, stderr: "node: bad option\n" }), marked: false };
      const { asked, run } = controlled([printed, unstarted({ status: 3 })]);
      expect(run().attempts).toBe(1);
      expect(asked).toEqual([1]);
    });
  });

  // A reused scratch still holds the earlier run's records, and OpenCode's
  // store beside it that run's session: a run whose tee wrote nothing must
  // report no records, not the earlier ones.
  it.each(["claude", "codex", "opencode"])(
    "report no records for a %s drive whose tee wrote nothing in a reused scratch",
    (harness) => {
      const first = driveStandIn(harness, {});
      const { result } = driveStandIn(
        harness,
        { HKN_STAND_IN_MODE: "silent" },
        { expectFailure: true, root: first.root },
      );
      expect(result.stderr).toMatch(/reported no session/);
    },
  );

  // CI's second failure: this case, for OpenCode, failed with nothing on
  // stderr, the stand-in having exited non-zero (its launcher, or Node under
  // it, ending before any of it ran) and the drive's wrapper reporting none of
  // it. The drive is made again, and its own verdict is what is checked.
  it("starts the drive again when its harness never started, in a reused scratch", () => {
    const first = driveStandIn("opencode", {});
    const { result, attempts } = driveStandIn(
      "opencode",
      { HKN_STAND_IN_MODE: "silent" },
      { expectFailure: true, root: first.root, failedHarnessStarts: 1 },
    );
    expect(result.stderr).toMatch(/reported no session/);
    expect(attempts).toBeGreaterThanOrEqual(2);
  });

  // The first attempt claimed and wrote the caller's manifest before its
  // harness ran: a replay would find it taken, and a caller would read the
  // first attempt's manifest beside the second's result. So it is the result.
  it("keeps the first result of a --capture-manifest run whose harness never started", () => {
    const root = standInTemp("drift-manifest-unreplayed-");
    const manifest = join(root, "manifest.json");
    // Real processes: the driver may itself be started again before it runs
    // (startDriver), so no count is asserted here; the controlled cases pin those.
    const { result } = driveStandIn(
      "claude",
      {},
      { root, cli: true, anyStatus: true, args: ["--capture-manifest", manifest], failedHarnessStarts: 1 },
    );
    const output = result.stdout + result.stderr;
    // The harness that never started is the result, reported, not replayed into the claimed manifest.
    expect(output).toMatch(/\[drift\] harness exit 3/);
    expect(output).not.toMatch(/already exists/);
    // The caller's manifest, as this run wrote it: Claude's, naming a capture folder in the run's scratch.
    const entry = readCaptureManifest(manifest);
    expect(entry?.harness, output).toBe("claude");
    const captured = relative(realLocation(join(root, "scratch")), realLocation(entry.captured));
    expect(captured !== "" && !captured.startsWith("..") && !isAbsolute(captured), entry.captured).toBe(true);
  });

  // The stand-in's control variables are the helper's alone: one inherited, in
  // any spelling this host reads as that name, reaches no stand-in.
  it("lets no inherited stand-in control variable reach a stand-in", () => {
    const outside = standInTemp("drift-controls-outside-");
    const counter = join(outside, "counter.txt");
    writeFileSync(counter, "1");
    const marks = join(outside, "marks");
    const spell = (name) => (process.platform === "win32" ? name.charAt(0) + name.slice(1).toLowerCase() : name);
    const names = { [spell("HKN_STAND_IN_FAILED_STARTS")]: counter, [spell("HKN_STAND_IN_STARTED")]: marks };
    const saved = Object.fromEntries(Object.keys(names).map((name) => [name, process.env[name]]));
    Object.assign(process.env, names);
    try {
      // It succeeds (driveStandIn requires exit 0). Real processes: no count is
      // asserted, since the driver may itself be started again before it runs.
      driveStandIn("claude", {});
    } finally {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
    expect(readFileSync(counter, "utf8"), "the counter outside the case").toBe("1");
    expect(existsSync(marks), "a mark outside the case").toBe(false);
  });

  it.each(standIns)("fail a %s drive whose harness wrote into a home the drive stood in for", (harness) => {
    const { result, account } = driveStandIn(harness, { HKN_STAND_IN_MODE: "outer" }, { expectFailure: true });
    expect(result.stderr).toContain("wrote outside its own homes");
    // The write went to the drive's sentinel, never to the home it inherited.
    expect(readdirSync(join(account, "appdata"))).toEqual([]);
  });

  // A sentinel folder the launch made that the harness replaced or removed
  // cannot be inspected, which is no evidence that nothing was written there:
  // the drive fails. Copilot runs by the Windows rule here, whose cache is
  // outside the XDG folder, so only the sentinel check is in play; the link is
  // a junction on Windows (no privilege needed), so every host runs every case.
  it.each(
    ["root-link", "root-file", "root-gone"].flatMap((mode) => [
      ["claude", mode, {}],
      ["codex", mode, {}],
      ["copilot", mode, { HKN_STAND_IN_PLATFORM: "win32", HKN_DRIVE_PLATFORM: "win32" }],
      ["opencode", mode, {}],
    ]),
  )("fail a %s drive whose harness left a sentinel folder as %s", (harness, mode, platform) => {
    const { result } = driveStandIn(harness, { ...platform, HKN_STAND_IN_MODE: mode }, { expectFailure: true });
    expect(result.stderr).toContain("a home the launch made for the account");
    expect(result.stderr).toMatch(
      mode === "root-link" ? /a link \(or junction\)/ : mode === "root-file" ? /no longer a folder/ : /it is gone/,
    );
  });

  // A link made in a home the drive stood in for is a write the account would
  // have received, listed as itself and never followed.
  it.each(standIns)("fail a %s drive whose harness made a link in a home the drive stood in for", (harness) => {
    const { result } = driveStandIn(harness, { HKN_STAND_IN_MODE: "outer-link" }, { expectFailure: true });
    expect(result.stderr).toContain("wrote outside its own homes");
    expect(result.stderr).toContain("stand-in-link");
    expect(result.stderr).not.toContain("kept-elsewhere");
  });

  // A shell the harness starts keeps its own startup cache in the home it is
  // given: that is the launch's, and no state of the harness's.
  it.each(standIns)("pass a %s drive whose shell kept its startup cache in the launch's AppData", (harness) => {
    const { result } = driveStandIn(harness, { HKN_STAND_IN_MODE: "shell" });
    expect(result.stderr).not.toContain("wrote outside its own homes");
  });

  // The exemption is that file at that place, not a pattern: another file
  // beside it is still a write the account would have received.
  it.each(["claude", "codex"])("fail a %s drive that wrote the cache's file name outside LOCALAPPDATA", (harness) => {
    const { result } = driveStandIn(harness, { HKN_STAND_IN_MODE: "shell-elsewhere" }, { expectFailure: true });
    expect(result.stderr).toContain("wrote outside its own homes");
  });

  it.each(["claude", "codex", "opencode"])(
    "fail a %s drive that wrote another file beside the shell's startup cache",
    (harness) => {
      const { result } = driveStandIn(harness, { HKN_STAND_IN_MODE: "shell-beside" }, { expectFailure: true });
      expect(result.stderr).toContain("wrote outside its own homes");
      expect(result.stderr).toContain("StartupProfileData-NonInteractive.account");
    },
  );

  it.each(cases)("keep an inherited %s from moving the %s tee's records", (spelling, harness, folder, record) => {
    const inherited = tempDir("hooknostic-drift-inherited-");
    const { scratch } = driveStandIn(harness, { [spelling]: inherited });
    // Where the driver reads them, not where the inherited value pointed.
    expect(readdirSync(join(scratch, ...folder))).toContain(record);
    expect(readdirSync(inherited)).toEqual([]);
  });

  // Each harness's own homes, as the drive must set them, and the inherited
  // homes it would otherwise use: by default the user's ~/.claude, ~/.codex,
  // ~/.copilot and, on Windows, %LOCALAPPDATA%\copilot. The drive's launch
  // keeps them in its case folder beside the scratch project.
  const windows = process.platform === "win32";
  const linux = process.platform === "linux";
  // A path a child reported, or a launch made, compared by real location: on
  // macOS the temp folder is reached through /var -> /private/var.
  const real = (paths) => Object.fromEntries(Object.entries(paths).map(([name, path]) => [name, realLocation(path)]));
  const caseFolder = (scratch, harness) => join(dirname(scratch), `${basename(scratch)}.homes`, harness);
  it.each([
    ["claude", ["CLAUDE_CONFIG_DIR"], (scratch) => ({ home: join(caseFolder(scratch, "claude"), "claude-config") })],
    [
      "codex",
      ["CODEX_HOME", "CODEX_SQLITE_HOME"],
      (scratch) => ({ home: join(caseFolder(scratch, "codex"), "codex-home") }),
    ],
    [
      "copilot",
      // On Linux its cache goes to the launch's XDG cache folder, never an inherited one.
      ["COPILOT_HOME", ...(windows ? ["LOCALAPPDATA"] : []), ...(linux ? ["XDG_CACHE_HOME"] : [])],
      (scratch) => ({
        home: join(caseFolder(scratch, "copilot"), "copilot-home"),
        ...(windows ? { localAppData: join(caseFolder(scratch, "copilot"), "localappdata") } : {}),
        ...(linux ? { cache: join(caseFolder(scratch, "copilot"), "xdg", "cache") } : {}),
      }),
    ],
  ])("keep %s's account state in the scratch folder, not an inherited home", (harness, names, own) => {
    const inherited = Object.fromEntries(names.map((name) => [name, tempDir("hooknostic-drift-account-")]));
    // The stand-in models this host's platform, as the drive does.
    const { scratch } = driveStandIn(harness, { ...inherited, HKN_STAND_IN_PLATFORM: process.platform });
    expect(real(JSON.parse(readFileSync(join(scratch, "stand-in-env.json"), "utf8")))).toEqual(real(own(scratch)));
    for (const dir of Object.values(inherited)) expect(readdirSync(dir)).toEqual([]);
  });

  // Copilot's cache rule differs by platform: on Windows the drive gives it a
  // LOCALAPPDATA of its own and requires the cache there; on Linux the cache
  // is $XDG_CACHE_HOME/copilot in the launch's XDG folder, required there and
  // the one folder of it the sentinel leaves to Copilot (drift run 49413878041
  // failed on 1.0.126's); elsewhere LOCALAPPDATA is the launch's, inside the
  // home the sentinel watches, and a Copilot (or stand-in) writing a cache
  // there fails the drive. The stand-in and the drive are both told the
  // platform, so each rule runs on this host.
  it.each(["win32", "linux", "darwin"])("drive copilot by %s's cache rule, with the sentinel strict", (platform) => {
    const { scratch, result } = driveStandIn("copilot", {
      HKN_STAND_IN_PLATFORM: platform,
      HKN_DRIVE_PLATFORM: platform,
    });
    const homes = real(JSON.parse(readFileSync(join(scratch, "stand-in-env.json"), "utf8")));
    expect(homes, result.stdout + result.stderr).toEqual(
      real({
        home: join(caseFolder(scratch, "copilot"), "copilot-home"),
        ...(platform === "win32" ? { localAppData: join(caseFolder(scratch, "copilot"), "localappdata") } : {}),
        ...(platform === "linux" ? { cache: join(caseFolder(scratch, "copilot"), "xdg", "cache") } : {}),
      }),
    );
  });

  // A machine with a stored GitHub login (Windows Credential Manager, macOS
  // Keychain) lent it to a loopback Copilot run that was not offline
  // (docs/testing.md). The drift drive starts Copilot offline whatever the
  // driver inherits: every COPILOT_* is dropped, then COPILOT_OFFLINE set.
  it("drive copilot offline, whatever the driver inherits", () => {
    const { scratch, result } = driveStandIn("copilot", { COPILOT_OFFLINE: "false" });
    expect(
      JSON.parse(readFileSync(join(scratch, "stand-in-offline.json"), "utf8")),
      result.stdout + result.stderr,
    ).toBe("true");
  });

  it("fail a POSIX copilot drive whose harness wrote a cache under the launch's LOCALAPPDATA", () => {
    // A Copilot that behaved as on Windows, on Linux: the sentinel catches it.
    const { result } = driveStandIn(
      "copilot",
      { HKN_STAND_IN_PLATFORM: "win32", HKN_DRIVE_PLATFORM: "linux" },
      { expectFailure: true },
    );
    expect(result.stderr).toContain("wrote outside its own homes");
    expect(result.stderr).toContain("app.js");
  });

  // The folder left to Copilot is copilot/ itself: a file beside it in the XDG
  // cache, here in a folder whose name only starts with copilot, is still a
  // write the account would have received.
  it("fail a Linux copilot drive whose harness wrote into the XDG cache outside copilot/", () => {
    const { result } = driveStandIn(
      "copilot",
      { HKN_STAND_IN_PLATFORM: "linux", HKN_DRIVE_PLATFORM: "linux", HKN_STAND_IN_MODE: "cache-beside" },
      { expectFailure: true },
    );
    expect(result.stderr).toContain("wrote outside its own homes");
    expect(result.stderr).toContain("stand-in-cache.json");
  });

  it.each(["win32", "linux"])(
    "fail a %s copilot drive whose harness kept no cache where the drive put it",
    (platform) => {
      const { result } = driveStandIn(
        "copilot",
        { HKN_STAND_IN_PLATFORM: platform, HKN_DRIVE_PLATFORM: platform, HKN_STAND_IN_MODE: "no-cache" },
        { expectFailure: true },
      );
      expect(result.stderr).toContain("the folder the drive gave it for one: it is empty or absent");
    },
  );

  // The cache folder counts, and is left out of the sentinel, only where it is
  // spelled: a cache folder that is a link to another folder, or a link in it
  // to one outside it, could credit Copilot with files kept elsewhere. The
  // links are junctions on Windows (no privilege needed), symbolic links
  // elsewhere, so every host runs every case.
  it.each([
    ["win32", "cache-link", /own folder .* is not a folder there/],
    ["linux", "cache-link", /own folder .* is not a folder there/],
    ["win32", "cache-link-inside", /linked .*linked out of its own folder/],
    ["linux", "cache-link-inside", /linked .*linked out of its own folder/],
  ])("fail a %s copilot drive whose cache is a %s", (platform, mode, message) => {
    const { result } = driveStandIn(
      "copilot",
      { HKN_STAND_IN_PLATFORM: platform, HKN_DRIVE_PLATFORM: platform, HKN_STAND_IN_MODE: mode },
      { expectFailure: true },
    );
    expect(result.stderr).toMatch(message);
  });

  // The device id Copilot wrote on Linux in drift run 49413878041, allowed by
  // the owner's decision of 2026-12-14 as exactly one regular file at
  // XDG_CACHE_HOME/Microsoft/DeveloperTools/deviceid, for Copilot on Linux
  // only (.capture/copilot/README.md, "Linux cache folder").
  const linuxCopilot = (mode) => ({
    HKN_STAND_IN_PLATFORM: "linux",
    HKN_DRIVE_PLATFORM: "linux",
    HKN_STAND_IN_MODE: mode,
  });

  it("pass a Linux copilot drive whose harness wrote its device id as a regular file in the XDG cache", () => {
    const { result } = driveStandIn("copilot", linuxCopilot("deviceid"));
    expect(result.stderr).not.toContain("wrote outside its own homes");
  });

  // Only that name: a sibling of it, or another file in DeveloperTools, is
  // still a write the account would have received.
  it.each([
    ["deviceid+deviceid2", "deviceid2"],
    ["deviceid+deviceid.tmp", "deviceid.tmp"],
    ["deviceid+other", "other"],
  ])("fail a Linux copilot drive whose harness also wrote %s", (mode, name) => {
    const { result } = driveStandIn("copilot", linuxCopilot(mode), { expectFailure: true });
    expect(result.stderr).toContain("wrote outside its own homes");
    expect(result.stderr).toMatch(new RegExp(`DeveloperTools[\\\\/]${name.replace(".", "\\.")}(,|$|\\s)`, "m"));
  });

  // Only as a regular file where it is spelled: a folder of that name, empty
  // or not, a link of that name, or DeveloperTools itself a link elsewhere.
  it.each(["deviceid-dir", "deviceid-dir-file", "deviceid-link", "deviceid-linked-folder"])(
    "fail a Linux copilot drive whose harness wrote a %s",
    (mode) => {
      const { result } = driveStandIn("copilot", linuxCopilot(mode), { expectFailure: true });
      expect(result.stderr).toContain("wrote outside its own homes");
      expect(result.stderr).toMatch(/DeveloperTools/);
    },
  );

  // Only Copilot's drive, and only by the Linux rule: another harness writing
  // the same file in the launch's XDG folder fails, and so does Copilot by the
  // macOS or Windows rule. OpenCode is not here: its XDG folders are its own
  // (sentinelFolders), so the drive watches none of them for it.
  it.each([
    ["claude", {}],
    ["codex", {}],
    ["copilot", { HKN_STAND_IN_PLATFORM: "darwin", HKN_DRIVE_PLATFORM: "darwin" }],
    ["copilot", { HKN_STAND_IN_PLATFORM: "win32", HKN_DRIVE_PLATFORM: "win32" }],
  ])("fail a %s drive whose harness wrote the device id, under %j", (harness, platform) => {
    const { result } = driveStandIn(harness, { ...platform, HKN_STAND_IN_MODE: "deviceid" }, { expectFailure: true });
    expect(result.stderr).toContain("wrote outside its own homes");
    expect(result.stderr).toMatch(/DeveloperTools[\\/]deviceid/);
  });

  // Drift run 49413878041 named ten files and stopped, so a write further down
  // the list was invisible. The error says how many more there were, and in
  // which folders; an own folder's files and an allowed file are not counted.
  it("name how many more files a harness wrote, and where, past the first ten", () => {
    const folder = tempDir("hooknostic-outer-writes-");
    const files = [
      ...Array.from({ length: 10 }, (_, i) => join("cache", "aa", `f${i}`)),
      join("cache", "zz", "late"),
      join("state", "tool", "late"),
      join("cache", "own", "inside"),
      join("config", "allowed"),
    ];
    for (const file of files) {
      mkdirSync(dirname(join(folder, file)), { recursive: true });
      writeFileSync(join(folder, file), "");
    }
    const driver = pathToFileURL(join(repo, "scripts/drive-capture-session.mjs")).href;
    const CHECK = `const { expectNoOuterWrites } = await import(process.argv[1]);
const [folder, own, allowed] = process.argv.slice(2);
try { expectNoOuterWrites("Stand-in", [folder], [allowed], [own]); } catch (error) { process.stdout.write(error.message); }
`;
    const result = spawnSync(
      process.execPath,
      [
        "--experimental-strip-types",
        "--input-type=module",
        "-e",
        CHECK,
        driver,
        folder,
        join(folder, "cache", "own"),
        join(folder, "config", "allowed"),
      ],
      { encoding: "utf8", timeout: 60_000 },
    );
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("wrote outside its own homes");
    expect(result.stdout).toMatch(/, and 2 more under cache\/zz, state\/tool$/);
    expect(result.stdout).not.toContain("inside");
    expect(result.stdout).not.toContain("allowed");
  });

  // `git init` runs in the drive's launch: no inherited git or Node setting
  // redirects it, and its global config is the launch's own, not the account's.
  it.each(["codex", "opencode"])("run %s's git init in the drive's launch", (harness) => {
    const inherited = tempDir("hooknostic-drift-git-dir-");
    const { scratch } = driveStandIn(harness, { GIT_DIR: inherited, NODE_OPTIONS: "--no-deprecation" });
    const seen = JSON.parse(readFileSync(join(scratch, "git-env.json"), "utf8"));
    expect(seen.gitDir).toBeNull();
    expect(seen.nodeOptions).toBeNull();
    expect(realLocation(seen.globalConfig)).toBe(realLocation(join(caseFolder(scratch, harness), "gitconfig")));
    expect(readdirSync(inherited)).toEqual([]);
  });

  it("give OpenCode none of the host's OpenCode variables, and homes of its own beside the scratch project", () => {
    // What an OpenCode host such as OpenChamber passes down. OPENCODE_CONFIG
    // names its own configuration, which OpenCode v1 rejects. On Windows a
    // child reads any spelling, so one goes in lower case there.
    const host = {
      OPENCODE: "1",
      OPENCODE_CONFIG: join(tempDir("hooknostic-drift-host-"), "opencode.managed.json"),
      OPENCODE_SESSION_ID: "ses_host",
      ...(process.platform === "win32" ? { opencode_config_content: "{}" } : {}),
    };
    const { scratch } = driveStandIn("opencode", host);
    // Beside the project, in the run's folder: OpenCode snapshots the project's
    // work tree into its data home.
    expect(JSON.parse(readFileSync(join(scratch, "stand-in-env.json"), "utf8"))).toEqual({
      opencode: [],
      data: join(dirname(scratch), `${basename(scratch)}.homes`, "opencode", "xdg", "data"),
    });
  });
});

describe("Codex model-request and Stop-notice runners", () => {
  // Both drives start Codex in probeEnvironment(); runner.mjs has no side
  // effects, so this loads it without starting Codex.
  const runner = () => import(pathToFileURL(join(repo, ".capture/codex-model-request/runner.mjs")).href);

  it.each(["win32", "linux"])("drops credentials and harness settings in any spelling on %s", async (platform) => {
    const { probeEnvironment } = await runner();
    const env = probeEnvironment(
      {
        Gh_Token: "token",
        Openai_Api_Key: "key",
        codex_home: "inherited",
        Claude_Code_Entrypoint: "cli",
        Ai_Agent: "agent",
        Hkn_Probe: "kept",
        PATH: "path",
      },
      { CODEX_HOME: "home" },
      { platform },
    );
    expect(env).toEqual({ Hkn_Probe: "kept", PATH: "path", CODEX_HOME: "home" });
  });

  it.each(["win32", "linux"])("drops a credential under the probe's own prefixes on %s", async (platform) => {
    const { probeEnvironment } = await runner();
    const env = probeEnvironment(
      {
        HKN_API_KEY: "key",
        HOOKNOSTIC_PROJECT_TOKEN: "token",
        Hkn_Secret: "secret",
        hooknostic_password: "password",
        HKN_PROBE: "kept",
        HOOKNOSTIC_CODEX_BIN: "codex",
      },
      {},
      { platform },
    );
    expect(env).toEqual({ HKN_PROBE: "kept", HOOKNOSTIC_CODEX_BIN: "codex" });
  });

  it("keeps an inherited HKN_CAPTURE_DIR away, and passes each name it sets in one spelling", async () => {
    const { probeEnvironment } = await runner();
    const env = probeEnvironment(
      { Hkn_Capture_Dir: "inherited", hkn_tee_answers: "inherited", HKN_OTHER: "kept" },
      { HKN_TEE_ANSWERS: "answers" },
      { platform: "win32" },
    );
    expect(env).toEqual({ HKN_OTHER: "kept", HKN_TEE_ANSWERS: "answers" });
    // The runner's own folder replaces any inherited one.
    expect(
      probeEnvironment({ HKN_CAPTURE_DIR: "inherited" }, { HKN_CAPTURE_DIR: "scratch" }, { platform: "linux" }),
    ).toEqual({ HKN_CAPTURE_DIR: "scratch" });
  });

  it("promotes precompact records by appending, never dropping or changing one", () => {
    const promote = join(repo, ".capture/codex-model-request/promote-precompact-failure.mjs");
    const out = tempDir("hooknostic-promote-out-");
    const scratch = join(tempDir("hooknostic-promote-scratch-"), "case");
    const arm = join(out, "0.175.0", "precompact-exit1-block");
    mkdirSync(arm, { recursive: true });
    const summary = {
      exit: 1,
      preCompactRuns: 1,
      compactionRequests: 0,
      postCompactRuns: 0,
      requestsAfterPreCompact: [],
      stopRuns: 0,
      scratch,
      hookLines: [],
    };
    writeFileSync(join(arm, "summary.json"), JSON.stringify(summary));
    writeFileSync(
      join(arm, "stderr.txt"),
      `warning: not a status line\nhook: PreCompact\nhook: PreCompact Blocked in ${scratch}\\project\nturn interrupted\n`,
    );
    const into = join(tempDir("hooknostic-promote-into-"), "observations.json");
    const earlier = [
      { harness: "claude", version: "2.1.337", case: "pre-exit1-block@plugin", callRan: false },
      { harness: "codex", version: "0.175.0", case: "pre-exit1-block", callRan: false },
    ];
    writeFileSync(into, JSON.stringify(earlier, null, 2) + "\n");
    const run = () =>
      spawnSync(process.execPath, [promote, "--from", out, "--into", into, "0.175.0"], {
        encoding: "utf8",
        timeout: 30_000,
      });

    const first = run();
    expect(first.status, first.stderr).toBe(0);
    const written = JSON.parse(readFileSync(into, "utf8"));
    expect(written.slice(0, 2)).toEqual(earlier);
    expect(written.slice(2)).toEqual([
      {
        harness: "codex",
        version: "0.175.0",
        case: "precompact-exit1-block",
        hooks: { PreCompact: ["exit1:block"] },
        exit: 1,
        preCompactRuns: 1,
        compactionRequests: 0,
        postCompactRuns: 0,
        requestsAfterPreCompact: [],
        stopRuns: 0,
        messages: ["hook: PreCompact", "hook: PreCompact Blocked in <scratch>\\project", "turn interrupted"],
      },
    ]);

    // The same record again adds nothing.
    const bytes = readFileSync(into, "utf8");
    expect(run().status).toBe(0);
    expect(readFileSync(into, "utf8")).toBe(bytes);

    // A different outcome for a recorded case is refused, and the file kept.
    writeFileSync(join(arm, "summary.json"), JSON.stringify({ ...summary, exit: 0 }));
    const changed = run();
    expect(changed.status).not.toBe(0);
    expect(changed.stderr).toMatch(/already recorded, differently/);
    expect(readFileSync(into, "utf8")).toBe(bytes);
  });

  it("takes its test pause only from a bounded flag, never from the environment", () => {
    const promote = join(repo, ".capture/codex-model-request/promote-precompact-failure.mjs");
    const out = tempDir("hooknostic-promote-pause-");
    const arm = join(out, "0.175.0", "precompact-ok-block");
    mkdirSync(arm, { recursive: true });
    writeFileSync(
      join(arm, "summary.json"),
      JSON.stringify({
        exit: 0,
        preCompactRuns: 1,
        compactionRequests: 1,
        postCompactRuns: 1,
        requestsAfterPreCompact: ["compaction"],
        stopRuns: 1,
        scratch: join(out, "scratch"),
        hookLines: [],
      }),
    );
    const into = join(tempDir("hooknostic-promote-pause-into-"), "observations.json");
    writeFileSync(into, "[]\n");
    const run = (args, env = process.env) =>
      spawnSync(process.execPath, [promote, "--from", out, "--into", into, ...args, "0.175.0"], {
        env,
        encoding: "utf8",
        timeout: 30_000,
      });

    // An inherited variable of the old name holds nothing.
    const started = Date.now();
    const inherited = run([], { ...process.env, HKN_PROMOTE_PAUSE_AFTER_READ_MS: "8000" });
    expect(inherited.status, inherited.stderr).toBe(0);
    expect(Date.now() - started, "the promotion paused for an inherited variable").toBeLessThan(5_000);

    // The flag accepts only a finite number of milliseconds within its bound.
    const bytes = readFileSync(into, "utf8");
    for (const value of ["Infinity", "NaN", "-1", "10001", "", "1e9", "soon"]) {
      const refused = run(["--test-pause-after-read-ms", value]);
      expect(refused.status, value).not.toBe(0);
      expect(refused.stderr, value).toMatch(/must be a number of milliseconds from 0 to 10000/);
      expect(readFileSync(into, "utf8"), value).toBe(bytes);
    }
    expect(run(["--test-pause-after-read-ms", "10"]).status).toBe(0);
  });

  it("keeps both promotions' records when two run at once", async () => {
    const promote = join(repo, ".capture/codex-model-request/promote-precompact-failure.mjs");
    const out = tempDir("hooknostic-promote-race-");
    for (const version of ["0.173.0", "0.175.0"]) {
      const arm = join(out, version, "precompact-exit1-block");
      mkdirSync(arm, { recursive: true });
      writeFileSync(
        join(arm, "summary.json"),
        JSON.stringify({
          exit: 1,
          preCompactRuns: 1,
          compactionRequests: 0,
          postCompactRuns: 0,
          requestsAfterPreCompact: [],
          stopRuns: 0,
          scratch: join(out, "scratch"),
          hookLines: [],
        }),
      );
      writeFileSync(join(arm, "stderr.txt"), "hook: PreCompact Blocked\n");
    }
    const folder = tempDir("hooknostic-promote-race-into-");
    const into = join(folder, "observations.json");
    const earlier = [{ harness: "codex", version: "0.148.0", case: "tol-deny-block", callRan: false }];
    writeFileSync(into, JSON.stringify(earlier, null, 2) + "\n");
    // Each holds between reading and replacing, long enough that without a
    // lock both read the same file and the second replace drops the first's.
    const promotion = (version) =>
      new Promise((done) => {
        const child = spawn(process.execPath, [
          promote,
          "--from",
          out,
          "--into",
          into,
          "--test-pause-after-read-ms",
          "1500",
          version,
        ]);
        let stderr = "";
        child.stderr.on("data", (chunk) => (stderr += chunk));
        child.on("close", (code) => done({ code, stderr }));
      });
    const results = await Promise.all([promotion("0.173.0"), promotion("0.175.0")]);
    for (const result of results) expect(result.code, result.stderr).toBe(0);
    const written = JSON.parse(readFileSync(into, "utf8"));
    expect(written[0]).toEqual(earlier[0]);
    expect(
      written
        .slice(1)
        .map((entry) => entry.version)
        .sort(),
    ).toEqual(["0.173.0", "0.175.0"]);
    // The lock is gone with its holders.
    expect(readdirSync(folder).sort()).toEqual(["observations.json"]);
  }, 60_000);

  it("isolates every home, temp and Codex state variable inside the scratch folder", async () => {
    const { ISOLATED_NAMES, REQUIRED_VALUES, assertIsolated, isolatedHome, probeEnvironment } = await runner();
    const scratch = tempDir("hooknostic-isolated-");
    const isolated = isolatedHome(join(scratch, "case"), scratch);
    expect(Object.keys(isolated).sort()).toEqual([...ISOLATED_NAMES, ...Object.keys(REQUIRED_VALUES)].sort());
    for (const name of ISOLATED_NAMES) expect(existsSync(isolated[name]), name).toBe(true);
    // The real home, in another spelling, is replaced rather than kept beside it.
    const env = probeEnvironment({ UserProfile: "C:\\Users\\someone", Home: "/home/someone", PATH: "path" }, isolated, {
      platform: "win32",
    });
    expect(() => assertIsolated(env, scratch, isolated)).not.toThrow();
    expect(env).not.toHaveProperty("UserProfile");

    expect(() => assertIsolated({ ...env, TEMP: tmpdir() }, scratch, isolated)).toThrow(/TEMP=.* is not this case's/);
    expect(() => assertIsolated({ ...env, CODEX_HOME: scratch }, scratch, isolated)).toThrow(
      /CODEX_HOME=.* is not this case's/,
    );
    const { LOCALAPPDATA: _dropped, ...missing } = env;
    expect(() => assertIsolated(missing, scratch, isolated)).toThrow(/LOCALAPPDATA must be set once/);
    expect(() => assertIsolated({ ...env, Codex_Home: join(scratch, "y") }, scratch, isolated)).toThrow(
      /CODEX_HOME must be set once/,
    );
    // Values the runner itself set are still held inside the scratch folder.
    expect(() => assertIsolated({ ...env, TEMP: tmpdir() }, scratch, { ...isolated, TEMP: tmpdir() })).toThrow(
      /TEMP=.* is not inside/,
    );
  });

  it.each([
    ["git", { Git_Dir: "C:\\repo\\.git", GIT_CONFIG_SYSTEM: "x", git_exec_path: "x" }],
    ["node", { Node_Options: "--require evil.js", NODE_PATH: "x", node_extra_ca_certs: "x" }],
    ["proxy", { Http_Proxy: "h", HTTPS_PROXY: "h", all_proxy: "h", No_Proxy: "h", ftp_proxy: "h" }],
    [
      "cloud selectors",
      {
        Aws_Profile: "p",
        AWS_DEFAULT_PROFILE: "p",
        aws_config_file: "f",
        AWS_SHARED_CREDENTIALS_FILE: "f",
        Aws_Role_Arn: "a",
        AWS_WEB_IDENTITY_TOKEN_FILE: "f",
        Aws_Container_Credentials_Full_Uri: "u",
        AWS_EC2_METADATA_SERVICE_ENDPOINT: "u",
        Aws_Region: "r",
        Google_Application_Credentials: "f",
        Google_Cloud_Project: "p",
        Cloudsdk_Config: "c",
        Azure_Config_Dir: "c",
        Otel_Exporter_Otlp_Endpoint: "u",
      },
    ],
    ["xdg", { Xdg_Config_Home: "c", XDG_RUNTIME_DIR: "r", xdg_data_dirs: "d" }],
  ])("removes the inherited %s family in any spelling, and sets the case's own", async (_family, inherited) => {
    const { isolatedHome, probeEnvironment } = await runner();
    const scratch = tempDir("hooknostic-families-");
    const isolated = isolatedHome(join(scratch, "case"), scratch);
    for (const platform of ["win32", "linux"]) {
      expect(probeEnvironment({ ...inherited, PATH: "path" }, isolated, { platform }), platform).toEqual({
        PATH: "path",
        ...isolated,
      });
    }
    expect(isolated).toMatchObject({
      NODE_V8_COVERAGE: "",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: join(scratch, "case", "gitconfig"),
      XDG_CONFIG_HOME: join(scratch, "case", "xdg", "config"),
    });
  });

  it("refuses a launch missing a value the runner sets, or carrying an inherited one", async () => {
    const { assertIsolated, isolatedHome, probeEnvironment } = await runner();
    const scratch = tempDir("hooknostic-required-");
    const expected = isolatedHome(join(scratch, "case"), scratch);
    const env = probeEnvironment({ PATH: "path" }, expected);
    expect(() => assertIsolated(env, scratch, expected)).not.toThrow();
    for (const name of ["NODE_V8_COVERAGE", "GIT_CONFIG_NOSYSTEM", "GIT_CONFIG_GLOBAL", "XDG_STATE_HOME", "HOME"]) {
      const { [name]: _dropped, ...missing } = env;
      expect(() => assertIsolated(missing, scratch, expected), name).toThrow(new RegExp(`${name} must be set once`));
    }
    // The expected values themselves must carry the required ones.
    const { NODE_V8_COVERAGE: _coverage, ...lax } = expected;
    expect(() => assertIsolated(env, scratch, lax)).toThrow(/must set NODE_V8_COVERAGE=""/);
    for (const [name, value] of [
      ["Node_Options", "--require x"],
      ["Git_Dir", "x"],
      ["https_proxy", "x"],
      ["Aws_Profile", "x"],
      ["Xdg_Runtime_Dir", "x"],
      ["Openai_Api_Key", "x"],
    ]) {
      expect(() => assertIsolated({ ...env, [name]: value }, scratch, expected), name).toThrow(
        new RegExp(`${name} is inherited`),
      );
    }
  });

  it("keeps a parent's NODE_V8_COVERAGE from reaching a child it starts", async () => {
    const scratch = tempDir("hooknostic-coverage-");
    const coverage = join(scratch, "coverage");
    mkdirSync(coverage);
    // A parent with coverage on starts a child in the runner's environment; the
    // child prints its pid. Node writes coverage-<pid>-... for each process.
    const parent = join(scratch, "parent.mjs");
    writeFileSync(
      parent,
      [
        'import { execFileSync } from "node:child_process";',
        'import { join } from "node:path";',
        `const { isolatedHome, probeEnvironment } = await import(${JSON.stringify(
          pathToFileURL(join(repo, ".capture/codex-model-request/runner.mjs")).href,
        )});`,
        `const root = ${JSON.stringify(join(scratch, "case"))};`,
        `const env = probeEnvironment(process.env, isolatedHome(root, ${JSON.stringify(scratch)}));`,
        'const child = execFileSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { cwd: root, env, encoding: "utf8" });',
        "process.stdout.write(JSON.stringify({ parent: process.pid, child: Number(child) }));",
      ].join("\n"),
    );
    const result = spawnSync(process.execPath, [parent], {
      env: { ...withoutNames(process.env, ["NODE_V8_COVERAGE"]), NODE_V8_COVERAGE: coverage },
      encoding: "utf8",
      timeout: 30_000,
    });
    expect(result.status, result.stderr).toBe(0);
    const pids = JSON.parse(result.stdout);
    const files = readdirSync(coverage);
    // Coverage was on: the parent wrote its own file.
    expect(
      files.some((name) => name.startsWith(`coverage-${pids.parent}-`)),
      files.join(", "),
    ).toBe(true);
    expect(files.filter((name) => name.startsWith(`coverage-${pids.child}-`))).toEqual([]);
  });

  it("refuses a .. segment, which text normalization would hide", async () => {
    const { canonicalPath } = await runner();
    const scratch = tempDir("hooknostic-dotdot-");
    // Built by hand: join() would fold the .. away before the check saw it.
    expect(() => canonicalPath(`${scratch}${sep}case${sep}..${sep}..${sep}outside`)).toThrow(/\.\. segment/);
    expect(() => canonicalPath("relative/home")).toThrow(/not an absolute path/);
  });

  it("refuses a case folder that a junction or symbolic link points outside, creating nothing through it", async (context) => {
    const { assertIsolated, isolatedHome, probeEnvironment } = await runner();
    const scratch = tempDir("hooknostic-linked-");
    const outside = tempDir("hooknostic-outside-");
    writeFileSync(join(outside, "already-here.txt"), "x");
    const before = readdirSync(outside, { recursive: true }).sort();
    const root = join(scratch, "case");
    mkdirSync(root);
    // A junction needs no privilege on Windows, and a directory symlink none
    // elsewhere; a host that refuses either cannot run this case.
    try {
      symlinkSync(outside, join(root, "home"), process.platform === "win32" ? "junction" : "dir");
    } catch (error) {
      if (["EPERM", "EACCES", "ENOTSUP", "ENOSYS"].includes(error.code)) {
        context.skip(
          `this host cannot create a ${process.platform === "win32" ? "junction" : "symlink"}: ${error.code}`,
        );
      }
      throw error;
    }
    // Refused before anything is created: the folder the link leads to is as it was.
    expect(() => isolatedHome(root, scratch)).toThrow(/home.* is not inside the scratch folder/);
    expect(readdirSync(outside, { recursive: true }).sort()).toEqual(before);
    // And a launch through it is refused: the text is inside, the location is not.
    const clean = isolatedHome(join(scratch, "clean"), scratch);
    const linked = { ...clean, HOME: join(root, "home"), USERPROFILE: join(root, "home") };
    expect(() => assertIsolated(probeEnvironment({ PATH: "path" }, linked), scratch, linked)).toThrow(
      /HOME=.* is not inside the scratch folder/,
    );
    expect(readdirSync(outside, { recursive: true }).sort()).toEqual(before);
  });

  it("accepts the scratch folder under its 8.3 short name", async (context) => {
    // Each condition this case needs, and the reason it is skipped without one.
    if (process.platform !== "win32") context.skip("8.3 short names exist only on Windows");
    const { assertIsolated, isolatedHome, probeEnvironment } = await runner();
    const long = join(tempDir("hooknostic-short-"), "a scratch folder with a long name");
    mkdirSync(long);
    // Verbatim, or Node quotes the inner quotes and cmd sees another path.
    const lookup = spawnSync("cmd", ["/d", "/s", "/c", `"for %I in ("${long}") do @echo %~sI"`], {
      encoding: "utf8",
      windowsVerbatimArguments: true,
    });
    if (lookup.error !== undefined) context.skip(`cmd is not available to name the short alias: ${lookup.error.code}`);
    const short = lookup.stdout.trim();
    if (short === "" || !existsSync(short) || short.toUpperCase() === long.toUpperCase()) {
      context.skip(`${long} has no distinct 8.3 alias: 8.3 name creation looks off on this volume`);
    }
    // The case built under the long name, the scratch folder named by its short
    // one, and the reverse: both name the same place.
    const fromLong = isolatedHome(join(long, "case"), long);
    expect(() => assertIsolated(probeEnvironment({}, fromLong), short, fromLong)).not.toThrow();
    const fromShort = isolatedHome(join(short, "other"), short);
    expect(() => assertIsolated(probeEnvironment({}, fromShort), long, fromShort)).not.toThrow();
  });

  it("refuses another case's folders, though they are inside the scratch folder", async () => {
    const { assertIsolated, isolatedHome, probeEnvironment } = await runner();
    const scratch = tempDir("hooknostic-cases-");
    const first = isolatedHome(join(scratch, "first"), scratch);
    const second = isolatedHome(join(scratch, "second"), scratch);
    expect(() => assertIsolated(probeEnvironment({}, first), scratch, second)).toThrow(/is not this case's/);
  });

  it("refuses to start a child with no working folder, or one outside the scratch folder", async () => {
    const { assertLaunch, isolatedHome, probeEnvironment } = await runner();
    const scratch = tempDir("hooknostic-launch-");
    const expected = isolatedHome(join(scratch, "case"), scratch);
    const env = probeEnvironment({}, expected);
    expect(() => assertLaunch({ env, scratch, expected })).toThrow(/needs a working folder/);
    expect(() => assertLaunch({ cwd: "", env, scratch, expected })).toThrow(/needs a working folder/);
    expect(() => assertLaunch({ cwd: tmpdir(), env, scratch, expected })).toThrow(/is not inside the scratch folder/);
    expect(() => assertLaunch({ cwd: join(scratch, "case", "home"), env, scratch, expected })).not.toThrow();
  });

  it("writes a config.toml that names any scratch path exactly", async () => {
    const { codexConfig, tomlString } = await runner();
    // A --scratch under a folder named O'Brien, as Windows writes it, and a
    // folder name with a double quote, which POSIX allows.
    const project = 'C:\\Users\\O\'Brien\\scratch "one"\\project';
    const text = codexConfig({
      model: "hooknostic-playback",
      baseUrl: "http://127.0.0.1:4000",
      project,
      settings: ["model_auto_compact_token_limit = 10000"],
      provider: ["request_max_retries = 0", "stream_max_retries = 2"],
    });
    const config = readProjectToml(text);
    expect(config).toMatchObject({
      model: "hooknostic-playback",
      model_auto_compact_token_limit: 10000,
      model_providers: {
        hooknostic_playback: { base_url: "http://127.0.0.1:4000/v1", request_max_retries: 0, stream_max_retries: 2 },
      },
      windows: { sandbox: "unelevated" },
    });
    expect(config.projects).toEqual({ [project]: { trust_level: "trusted" } });
    // Control characters too, in the one form a basic string allows.
    const odd = "tab\there\nline\u007fdel";
    expect(readProjectToml(`value = ${tomlString(odd)}`)).toEqual({ value: odd });
  });

  it("splits --scratch off the arguments, resolved against the working folder", async () => {
    const { scratchOption } = await runner();
    const cwd = tempDir("hooknostic-runner-cwd-");
    expect(scratchOption(["--surface", "exec", "--scratch", "runs", "notify"], cwd)).toEqual({
      scratch: join(cwd, "runs"),
      rest: ["--surface", "exec", "notify"],
    });
    expect(scratchOption(["cadence"], cwd)).toEqual({ scratch: undefined, rest: ["cadence"] });
    expect(() => scratchOption(["--scratch"], cwd)).toThrow(/needs a folder/);
    expect(() => scratchOption(["--scratch", "--surface"], cwd)).toThrow(/needs a folder/);
  });
});
