// OpenCode v2's drive (.capture/opencode-v2/drive.mjs) and its case root. A
// case root is single-use: a root already holding any name the run would
// create is refused before anything is written or started, and nothing in it
// is deleted or changed. A caller's own files at other names are left alone.
// While a run goes, a file it writes that is a link out of the root, or a hard
// link to a file outside it, is refused; and a file another puts at the name
// of one the run created is never overwritten.
import { execFile, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { setImmediate } from "node:timers";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { afterAll, describe, expect, it, vi } from "vitest";

import { CAPTURE_DIR, OUTPUT_PHASES, outputFiles, RUN_FOLDERS, SINKS } from "../.capture/opencode-v2/run-files.mjs";
import { runProcess } from "../packages/cli/test/harness-playback.js";
import { writeStandIns } from "./harness-stand-ins.mjs";
import { registerStandIn, standInTemp } from "./stand-in-run.mjs";

const REPO = fileURLToPath(new URL("..", import.meta.url));
const drive = join(REPO, ".capture/opencode-v2/drive.mjs");
// Inside the live run's folder, where the stand-in written here is registered.
const root = standInTemp("v2-containment-");
afterAll(() => rmSync(root, { recursive: true, force: true }));

// A stand-in OpenCode that records each start, with the NODE_OPTIONS it was
// given (none: runDrive strips it). Node runs it as a script: a POSIX launcher
// runs `node recorder.mjs`, and the Windows stand-in below is Node itself,
// registered with recorder.mjs as its argument prefix.
//
// After a package install, it does what the package's MCP server does when
// OpenCode starts it: writes package/src/startup.json in the installed
// package, and exits 0. Otherwise it fails.
const recorder = join(root, "recorder.mjs");
writeFileSync(
  recorder,
  [
    'import { appendFileSync, existsSync, realpathSync, writeFileSync } from "node:fs";',
    'import { dirname, join } from "node:path";',
    'import { fileURLToPath } from "node:url";',
    "const real = (file) => { try { return realpathSync(file); } catch { return undefined; } };",
    "if (process.argv[1] !== undefined && real(process.argv[1]) === real(fileURLToPath(import.meta.url))) {",
    '  const options = Object.entries(process.env).filter(([name]) => name.toUpperCase() === "NODE_OPTIONS");',
    "  // OpenCode starts in <caller's root>/hooknostic-v2-XXXXXX/project. A launch hands",
    "  // the stand-in no record variable, so its record goes in the caller's root.",
    '  appendFileSync(join(dirname(dirname(process.cwd())), "launch.record"), `started; NODE_OPTIONS: ${JSON.stringify(options)}\\n`);',
    '  const server = join(dirname(process.cwd()), "relocated", "node_modules", "@hooknostic-probe", "v2", "package", "src");',
    "  if (existsSync(server)) {",
    '    writeFileSync(join(server, "startup.json"), JSON.stringify({ cwd: server, marker: "package-marker", root: dirname(server) }));',
    "    process.exit(0);",
    "  }",
    "  process.exit(1);",
    "}",
    "",
  ].join("\n"),
);
// The stand-in the drive starts, directly, as it starts OpenCode. On POSIX a
// launcher script. On Windows a .cmd cannot be spawned without a shell (Node
// refuses it, EINVAL), so the stand-in is native: a copy of this Node,
// registered as opencode.exe with an argument prefix, [recorder.mjs], which
// the launch hands the drive (launchHarness), so Node runs the recorder.
function makeStandIn(name) {
  if (process.platform === "win32") {
    const folder = join(root, name);
    mkdirSync(folder);
    const file = join(folder, "opencode.exe");
    copyFileSync(process.execPath, file);
    registerStandIn(file, process.env, { prefix: [recorder] });
    return file;
  }
  return join(writeStandIns(join(root, name), recorder, { names: ["opencode"] }), "opencode");
}
const opencode = makeStandIn("stand-ins");

/**
 * A caller acting during a run, preloaded into the drive's process: it polls
 * the case root, and the first time `when` (relative to the root) exists it
 * runs `act` (a function body given fs, path and the root) once.
 */
function callerWhen(name, when, act) {
  const file = join(root, `caller-${name}.mjs`);
  writeFileSync(
    file,
    [
      'import * as fs from "node:fs";',
      'import * as path from "node:path";',
      "const caller = process.env.HKN_CAPTURE_ROOT;",
      "let root;",
      "let done = false;",
      "const timer = setInterval(() => {",
      '  root ??= fs.existsSync(caller) ? fs.readdirSync(caller).filter((name) => name.startsWith("hooknostic-v2-")).map((name) => path.join(caller, name))[0] : undefined;',
      `  if (done || root === undefined || !fs.existsSync(path.join(root, ${JSON.stringify(when)}))) return;`,
      "  done = true;",
      `  ((fs, path, root) => { ${act} })(fs, path, root);`,
      "}, 1);",
      "timer.unref();",
      "",
    ].join("\n"),
  );
  return file;
}
/**
 * A caller acting at a fixed point of a run, preloaded into the drive's
 * process: it wraps fs.writeSync before the drive loads, and the first time
 * the drive records `phase` as started (its phases.jsonl line goes through
 * fs.writeSync, synchronously) it runs `act` (a function body given fs, path
 * and the run's folder) once, before that record is written. Unlike
 * callerWhen's poll, it acts while none of the drive's own asynchronous file
 * operations is in flight: a poll can fire while one (a recursive mkdir of the
 * folder being replaced, say) runs on another thread and races the caller.
 */
function callerAtPhase(name, phase, act) {
  const file = join(root, `caller-at-${name}.mjs`);
  writeFileSync(
    file,
    [
      'import fs from "node:fs";',
      'import { syncBuiltinESMExports } from "node:module";',
      'import path from "node:path";',
      "const write = fs.writeSync;",
      "let acted = false;",
      "fs.writeSync = function (fd, buffer, ...rest) {",
      `  if (!acted && String(buffer).includes(${JSON.stringify(`"phase":"${phase}","status":"started"`)})) {`,
      "    acted = true;",
      "    const caller = process.env.HKN_CAPTURE_ROOT;",
      '    const root = fs.readdirSync(caller).filter((entry) => entry.startsWith("hooknostic-v2-")).map((entry) => path.join(caller, entry))[0];',
      `    ((fs, path, root) => { ${act} })(fs, path, root);`,
      "  }",
      "  return write.call(this, fd, buffer, ...rest);",
      "};",
      "syncBuiltinESMExports();",
      "",
    ].join("\n"),
  );
  return file;
}
/** A caller's replacement of `target`: a new file of the same name, with the caller's bytes. */
const replaceWith = (target) =>
  `fs.rmSync(path.join(root, ${JSON.stringify(target)})); fs.writeFileSync(path.join(root, ${JSON.stringify(target)}), "the caller's\\n");`;

/**
 * A caller who creates folder `name` in the case root, with a note in it, at
 * the last moment: when the run itself creates it, after its absent-outputs
 * check. Preloaded into the drive's process, it wraps fs.mkdirSync before the
 * drive loads, and acts once, just before the run's own call for that folder.
 */
function callerAtCreation(name) {
  const file = join(root, `caller-creates-${name}.mjs`);
  writeFileSync(
    file,
    [
      'import fs from "node:fs";',
      'import { syncBuiltinESMExports } from "node:module";',
      'import path from "node:path";',
      // The caller's root exists only once the drive makes it: resolved when a folder is made.
      "const real = (folder) => { try { return fs.realpathSync.native(folder); } catch { return undefined; } };",
      "const make = fs.mkdirSync;",
      "let acted = false;",
      "fs.mkdirSync = function (folder, ...rest) {",
      "  const target = path.resolve(String(folder));",
      "  const run = path.dirname(target);",
      `  if (!acted && path.basename(target) === ${JSON.stringify(name)} && path.basename(run).startsWith("hooknostic-v2-") && path.dirname(run) === real(process.env.HKN_CAPTURE_ROOT)) {`,
      "    acted = true;",
      "    make(target);",
      '    fs.writeFileSync(path.join(target, "caller.txt"), "the caller\'s\\n");',
      "  }",
      "  return make.call(this, folder, ...rest);",
      "};",
      "syncBuiltinESMExports();",
      "",
    ].join("\n"),
  );
  return file;
}

/**
 * Every process on the machine: its pid, its parent's pid, when it started (in
 * milliseconds since the epoch, to tell a process from a later one given the
 * same pid) and its command line. Throws when the listing fails or lists
 * nothing.
 */
async function listProcesses() {
  const [command, args] =
    process.platform === "win32"
      ? [
          "powershell.exe",
          [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId)`t$($_.ParentProcessId)`t$(if ($_.CreationDate) { $_.CreationDate.ToFileTimeUtc() } else { 0 })`t$($_.CommandLine)" }',
          ],
        ]
      : ["ps", ["-eo", "pid=,ppid=,lstart=,args="]];
  const { stdout } = await promisify(execFile)(command, args, {
    encoding: "utf8",
    windowsHide: true,
    timeout: 60_000,
    maxBuffer: 64 * 1024 * 1024,
  });
  const listed = parseListing(stdout);
  if (!listed.some(({ pid }) => pid === process.pid)) {
    throw new Error(
      `listing the processes failed: this process (${process.pid}) is not among the ${listed.length} listed`,
    );
  }
  return listed;
}

/**
 * One process, by pid, listed synchronously (as listProcesses lists each), or
 * undefined when no process has that pid. Throws when the lookup fails.
 */
function identifyProcess(pid) {
  const result =
    process.platform === "win32"
      ? spawnSync(
          "powershell.exe",
          [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            `Get-CimInstance Win32_Process -Filter 'ProcessId=${Number(pid)}' | ForEach-Object { "$($_.ProcessId)\`t$($_.ParentProcessId)\`t$(if ($_.CreationDate) { $_.CreationDate.ToFileTimeUtc() } else { 0 })\`t$($_.CommandLine)" }`,
          ],
          { encoding: "utf8", windowsHide: true, timeout: 60_000 },
        )
      : spawnSync("ps", ["-o", "pid=,ppid=,lstart=,args=", "-p", String(Number(pid))], {
          encoding: "utf8",
          timeout: 60_000,
        });
  if (result.error !== undefined) throw result.error;
  // ps exits 1 when no process has the pid; PowerShell lists nothing.
  if (result.status !== 0 && !(process.platform !== "win32" && result.status === 1 && result.stdout.trim() === "")) {
    throw new Error(`looking up process ${pid} failed (exit ${result.status}): ${String(result.stderr).slice(0, 300)}`);
  }
  return parseListing(result.stdout).find((entry) => entry.pid === Number(pid));
}

/** listProcesses's and identifyProcess's output, parsed. */
function parseListing(stdout) {
  return String(stdout)
    .split(/\r?\n/)
    .filter((line) => line.trim() !== "")
    .map((line) => {
      if (process.platform === "win32") {
        const [pid, ppid, started, ...command] = line.split("\t");
        // A FILETIME (100 ns since 1601), exact as a BigInt, in milliseconds since 1970.
        const time =
          /^\d+$/.test(started) && started !== "0" ? Number(BigInt(started) / 10_000n) - 11_644_473_600_000 : 0;
        return { pid: Number(pid), ppid: Number(ppid), started: time, command: command.join("\t") };
      }
      // pid, ppid, then lstart's five words, then the arguments.
      const words = line.trim().split(/\s+/);
      return {
        pid: Number(words[0]),
        ppid: Number(words[1]),
        started: Date.parse(words.slice(2, 7).join(" ")),
        command: words.slice(7).join(" "),
      };
    });
}

/** Ends every process whose command line holds `marker`, as a test's own cleanup. */
async function endMarked(marker) {
  for (const { pid, command } of await listProcesses()) {
    if (pid !== process.pid && command.includes(marker)) {
      try {
        process.kill(pid);
      } catch {
        // Already gone.
      }
    }
  }
}

/**
 * A preload for the drive's process that leaves a process behind whose
 * command line does not name the case: a child that starts a detached
 * grandchild (holding `marker`) and exits after 15 s, so the grandchild's
 * parent is gone and a tree kill from the drive cannot reach it. The drive
 * itself stays at least 10 s, so the listings after it is bound see it with
 * its child even under load: a descendant whose parent exited before any
 * listing saw them together is not linked (watchTree). With `hang`, the
 * drive never gets past the preload.
 */
function leaker(name, marker, { hang = false } = {}) {
  const grandchild = `setInterval(() => {}, 1000); // ${marker}`;
  const child = [
    'const { spawn } = require("node:child_process");',
    `spawn(process.execPath, ["-e", ${JSON.stringify(grandchild)}], { detached: true, stdio: "ignore", windowsHide: true }).unref();`,
    "setTimeout(() => {}, 15000);",
  ].join(" ");
  const file = join(root, `leaker-${name}.mjs`);
  writeFileSync(
    file,
    [
      'import { spawn } from "node:child_process";',
      `spawn(process.execPath, ["-e", ${JSON.stringify(child)}], { stdio: "ignore", windowsHide: true }).unref();`,
      ...(hang ? ["setInterval(() => {}, 1000);", "await new Promise(() => {});"] : ["setTimeout(() => {}, 10_000);"]),
      "",
    ].join("\n"),
  );
  return file;
}

/**
 * Follows a process tree while it runs, by identity: a pid with the start time
 * it was first recorded with. The drive's identity is bound in `root(pid)`,
 * which runProcess's onSpawn calls as soon as spawn returns, before anything
 * is awaited, so the child is still running: that pid is looked up then
 * (`identify`), and taken in only if its parent is this runner. Otherwise
 * nothing is tracked and nothing is ended, and `rootProblem` says why, so the
 * case fails: what the drive left is unknown. A drive found to have exited
 * before that lookup (its handle saw the exit, or processRunning says its pid
 * runs no more) is not a failure by itself: nothing is tracked or ended, and
 * driveVerdict fails the case only on a process naming the case root. Each
 * listing first drops every member
 * that is gone or whose pid now names another process (another start time),
 * then adds every process whose parent is a member still running as itself
 * and that started no earlier than that parent. A pid an exited parent left
 * and an unrelated process reused admits nothing. A descendant is found
 * whatever its command line says, if a listing saw it while its parent lived.
 * Listing starts only after the drive is bound, so no listing taken before it
 * started can drop it. A limit: a process is linked only through a parent seen
 * running as itself in the same listing, so a descendant whose parent had
 * already exited by the first listing that shows it is not taken in; and a
 * drive that exited before its lookup is not tracked at all, so what it left
 * is found only if its command line names the case, and then fails the case
 * without being ended.
 * `finish()` lists once more and returns that listing; it throws if any
 * listing failed.
 */
/**
 * Whether `pid` may still name a running process: process.kill(pid, 0). Only
 * ESRCH says it is gone; EPERM, or any other error, leaves it possibly
 * running, so a caller fails closed. For a child whose handle this process
 * holds, the answer is about that child, not a later process given its pid.
 * On Windows kill(pid, 0) opens the pid afresh, but this process's open handle
 * to the child keeps the pid from being reused during this synchronous check,
 * and libuv reports ESRCH once the child's exit code is no longer
 * STILL_ACTIVE. On POSIX an exited child this process has not reaped is a
 * zombie that keeps its pid and passes kill(pid, 0): it counts as running,
 * which only fails closed.
 */
function processRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== "ESRCH";
  }
}

function watchTree(lister, { identify = identifyProcess, alive = processRunning } = {}) {
  const tree = new Map();
  let rootProblem = "the drive's process was never identified";
  let exitedBeforeBind = false;
  let failure;
  let stopped = false;
  const absorb = (listed) => {
    const now = new Map(listed.map((entry) => [entry.pid, entry]));
    for (const [pid, started] of tree) if (now.get(pid)?.started !== started) tree.delete(pid);
    for (let grew = true; grew;) {
      grew = false;
      for (const { pid, ppid, started } of listed) {
        const parent = tree.get(ppid);
        if (!tree.has(pid) && parent !== undefined && started >= parent) {
          tree.set(pid, started);
          grew = true;
        }
      }
    }
  };
  // Polling starts only once the drive is bound (root): a listing taken
  // before that need not hold it, and would drop it from the tree for good.
  let loop = Promise.resolve();
  const poll = async () => {
    while (!stopped) {
      try {
        absorb(await lister());
      } catch (error) {
        failure ??= error;
        return;
      }
    }
  };
  let rooted = false;
  return {
    root(pid, child) {
      if (rooted) throw new Error("watchTree's root is bound once");
      rooted = true;
      // The drive's exit, as its handle has seen it, or as the operating system
      // reports it for that handle's process (processRunning), all before this
      // process's event loop runs again.
      const exited = () => child?.exitCode != null || child?.signalCode != null || !alive(pid);
      let self;
      try {
        self = identify(pid);
      } catch (error) {
        rootProblem = `the drive's process ${pid} could not be looked up as it started: ${error?.message ?? error}`;
        return;
      }
      if (self === undefined) {
        // Not listed: if it had already exited, its pid was free to be reused,
        // so nothing is taken in, nothing is ended, and that alone fails
        // nothing (driveVerdict). If it still ran, the lookup missed it, and
        // the case fails closed.
        if (exited()) {
          exitedBeforeBind = true;
          rootProblem = undefined;
        } else rootProblem = `the drive's process ${pid} was not listed while it was still running`;
      } else if (self.ppid !== process.pid) {
        rootProblem = `the drive's pid ${pid} belongs to a process whose parent is ${self.ppid}, not this runner (${process.pid})`;
      } else {
        tree.set(pid, self.started);
        rootProblem = undefined;
        loop = poll();
      }
    },
    /** Why the drive's process tree is unknown, or undefined once it was bound or had exited before. */
    get rootProblem() {
      return rootProblem;
    },
    /** Whether the drive had exited before it could be bound, so nothing was tracked. */
    get exitedBeforeBind() {
      return exitedBeforeBind;
    },
    /** Whether `entry` is a process this tree took in (the same pid and start). */
    holds: ({ pid, started }) => tree.get(pid) === started,
    async finish() {
      stopped = true;
      await loop;
      if (failure === undefined) {
        try {
          const listed = await lister();
          absorb(listed);
          return listed;
        } catch (error) {
          failure = error;
        }
      }
      throw new Error(
        `listing the processes failed, so what the drive left running is unknown: ${failure?.message ?? failure}`,
      );
    },
  };
}

/**
 * What the drive left running, from the last listing. Each process in its
 * tree (the same pid and start time) is ended through `kill` and returned, so
 * the case fails. A process outside the tree whose command line names the case
 * is only reported: a command line is no identity, so nothing is ended on it.
 */
function endSurvivors(
  tree,
  listed,
  caseRoot,
  { kill = (pid) => process.kill(pid), report = (line) => process.stderr.write(`${line}\n`) } = {},
) {
  const fold = (text) => (process.platform === "win32" ? text.toLowerCase() : text);
  const survivors = listed.filter((entry) => entry.pid !== process.pid && tree.holds(entry));
  for (const { pid } of survivors) {
    try {
      kill(pid);
    } catch {
      // Already gone.
    }
  }
  for (const entry of listed) {
    if (entry.pid !== process.pid && !tree.holds(entry) && fold(entry.command).includes(fold(caseRoot))) {
      report(
        `[containment] a process outside the drive's tree names the case; not ended: ${entry.pid} ${entry.command.slice(0, 300)}`,
      );
    }
  }
  return survivors;
}

/**
 * A case's verdict on what its drive left, from the last listing: the
 * failures (none when the case passes) and the processes ended. Tree members
 * still running are ended and fail it (endSurvivors); a tree that could not be
 * bound fails it. A drive that had exited before it could be bound tracked
 * nothing: then a process naming the case root fails it, reported and not
 * ended (a command line is no identity).
 */
function driveVerdict(tree, listed, caseRoot, options = {}) {
  const ended = endSurvivors(tree, listed, caseRoot, options);
  const failures = [];
  if (tree.exitedBeforeBind) {
    const fold = (text) => (process.platform === "win32" ? text.toLowerCase() : text);
    const named = listed.filter((entry) => entry.pid !== process.pid && fold(entry.command).includes(fold(caseRoot)));
    if (named.length > 0) {
      failures.push(
        `the drive exited before it could be bound, and a process naming the case outlived it (not ended): ${JSON.stringify(named.map(({ pid, command }) => `${pid} ${command.slice(0, 300)}`))}`,
      );
    }
  }
  if (tree.rootProblem !== undefined) {
    failures.push(`the drive's process tree is unknown, so it may have left processes running: ${tree.rootProblem}`);
  }
  if (ended.length > 0) {
    failures.push(
      `a process the drive started outlived it: ${JSON.stringify(ended.map(({ command }) => command.slice(0, 300)))}`,
    );
  }
  return { failures, ended };
}

/** Runs the v2 drive in `caseRoot` against the stand-in. */
async function runDrive(
  name,
  caseRoot,
  effect = "observe",
  {
    preload,
    artifacts = join(root, "artifacts"),
    binary = opencode,
    extra = {},
    timeoutMs = 180_000,
    lister = listProcesses,
  } = {},
) {
  const record = join(caseRoot, "launch.record");
  const imports = preload ? ["--import", pathToFileURL(preload).href] : [];
  const tree = watchTree(lister);
  let result;
  let failed;
  try {
    result = await runProcess(process.execPath, ["--experimental-strip-types", ...imports, drive, effect], {
      cwd: REPO,
      timeoutMs,
      onSpawn: (pid, child) => tree.root(pid, child),
      env: {
        // No NODE_OPTIONS, in any spelling: nothing reaches the stand-in through it.
        ...Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toUpperCase() !== "NODE_OPTIONS")),
        HKN_CAPTURE_ROOT: caseRoot,
        HKN_PLAYBACK_ARTIFACT_DIR: artifacts,
        HKN_OPENCODE_BINARY: binary,
        ...extra,
      },
    });
  } catch (error) {
    // A timeout (or a start that failed): what the drive left is still checked below.
    failed = { error };
  }
  // Nothing the drive started may outlive it, whether it exited or timed out:
  // each process in its tree (whatever its command line says) still running
  // now is ended here, so it never outlives the case, and fails the case.
  // Another process naming the case is reported (endSurvivors). A listing that
  // fails fails the case.
  const verdict = driveVerdict(tree, await tree.finish(), caseRoot);
  for (const failure of verdict.failures) process.stderr.write(`[containment] ${failure}\n`);
  if (verdict.failures.length > 0) throw new Error(verdict.failures.join("\n"));
  if (failed !== undefined) throw failed.error;
  // The fresh run folder the drive made under the caller's root and printed.
  const printed = result.stdout.split("\n").find((line) => line.startsWith('{"root"'));
  const runRoot = printed === undefined ? undefined : JSON.parse(printed).root;
  return { ...result, output: result.stdout + result.stderr, started: existsSync(record), record, root: runRoot };
}

/**
 * The environment variables `source` writes a file through, by name: given
 * straight to a write (process.env.X or process.env["X"]), or first held in a
 * constant that a write is then given.
 */
function environmentWrites(source) {
  const variable = String.raw`process\.env(?:\.(\w+)|\[\s*["'](\w+)["']\s*\])`;
  const write = String.raw`(?:appendFile|writeFile)(?:Sync)?\(\s*`;
  const found = new Set();
  for (const match of source.matchAll(new RegExp(write + variable, "g"))) found.add(match[1] ?? match[2]);
  for (const match of source.matchAll(new RegExp(String.raw`const (\w+) = ` + variable, "g"))) {
    if (new RegExp(write + match[1] + String.raw`\b`).test(source)) found.add(match[2] ?? match[3]);
  }
  return found;
}

// watchTree against a made-up listing: no process starts, and nothing is ended.
describe("the drive's process tree", () => {
  const tick = () => new Promise((resolve) => setImmediate(resolve));

  it("takes in no child of a process that reused an exited parent's pid, and ends neither", async () => {
    const base = Date.now() - 60_000;
    const self = { pid: process.pid, ppid: 1, started: base - 60_000, command: "the test runner" };
    const drive = { pid: 900_001, ppid: process.pid, started: base, command: "node drive.mjs" };
    const parent = { pid: 900_002, ppid: 900_001, started: base + 10, command: "node parent.js" };
    // The parent has exited; an unrelated process now has its pid, and a child.
    const reused = { pid: 900_002, ppid: 4, started: base + 5_000, command: "an unrelated process" };
    const child = { pid: 900_003, ppid: 900_002, started: base + 5_010, command: "the unrelated process's child" };
    const listings = [
      [self, drive, parent],
      [self, drive],
      [self, drive, reused, child],
    ];
    let served = 0;
    const lister = async () => {
      await tick();
      const listing = listings[Math.min(served, listings.length - 1)];
      served += 1;
      return listing;
    };
    const tree = watchTree(lister, { identify: (pid) => (pid === drive.pid ? drive : undefined) });
    tree.root(drive.pid);
    while (served <= listings.length) await tick();
    const listed = await tree.finish();
    expect(tree.holds(child), "the reused pid's child is in the tree").toBe(false);
    expect(tree.holds(reused), "the process that reused the pid is in the tree").toBe(false);
    const killed = [];
    const reported = [];
    endSurvivors(tree, listed, join(root, "case-synthetic"), {
      kill: (pid) => killed.push(pid),
      report: (line) => reported.push(line),
    });
    expect(killed, "ended").not.toContain(child.pid);
    expect(killed, "ended").not.toContain(reused.pid);
    expect(reported).toEqual([]);
  });

  it("lets no listing taken before the drive is bound drop it, and still ends what it leaks", async () => {
    const base = Date.now();
    const self = { pid: process.pid, ppid: 1, started: base - 60_000, command: "the test runner" };
    const drive = { pid: 900_201, ppid: process.pid, started: base, command: "node drive.mjs" };
    const leaked = { pid: 900_202, ppid: 900_201, started: base + 10, command: "a descendant it leaks" };
    // A listing taken before the bind does not hold the drive yet; those after
    // it show the drive with its child, then the child alone.
    let bound = false;
    const after = [
      [self, drive, leaked],
      [self, leaked],
    ];
    let served = 0;
    const lister = () => {
      const listing = bound ? after[Math.min(served++, after.length - 1)] : [self];
      return tick().then(() => listing);
    };
    // The bind is the lookup: from then on, listings are taken after it.
    const identify = (pid) => {
      bound = true;
      return pid === drive.pid ? drive : undefined;
    };
    const tree = watchTree(lister, { identify });
    await tick();
    tree.root(drive.pid);
    while (served <= after.length) await tick();
    const listed = await tree.finish();
    expect(tree.rootProblem).toBeUndefined();
    expect(tree.holds(leaked), "the leaked descendant is in the tree").toBe(true);
    const killed = [];
    endSurvivors(tree, listed, join(root, "case-synthetic"), { kill: (pid) => killed.push(pid), report: () => {} });
    expect(killed, "ended").toEqual([leaked.pid]);
  });

  // A drive that had exited before root() looked it up: its pid was free to
  // be reused, so nothing is taken in or ended, and the case is not failed for
  // that alone; only a process left behind that names the case fails it.
  const exitedBeforeBind = async ({ child, alive, listing }) => {
    const self = { pid: process.pid, ppid: 1, started: Date.now() - 60_000, command: "the test runner" };
    const tree = watchTree(
      async () => {
        await tick();
        return [self, ...listing];
      },
      { identify: () => undefined, alive },
    );
    tree.root(900_301, child);
    for (let index = 0; index < 5; index += 1) await tick();
    const killed = [];
    const reported = [];
    const verdict = driveVerdict(tree, await tree.finish(), join(root, "case-exited"), {
      kill: (pid) => killed.push(pid),
      report: (line) => reported.push(line),
    });
    return { verdict, killed, reported };
  };

  it("passes a case whose drive exited before it could be bound, and ends nothing", async () => {
    // The child handle had seen the exit; or it had not, but the pid no longer
    // named a running process (process.kill(pid, 0) failed).
    for (const [child, alive] of [
      [{ exitCode: 0, signalCode: null }, () => true],
      [{ exitCode: null, signalCode: null }, () => false],
    ]) {
      const unrelated = { pid: 900_302, ppid: 4, started: Date.now(), command: "an unrelated process" };
      const { verdict, killed } = await exitedBeforeBind({ child, alive, listing: [unrelated] });
      expect(verdict.failures).toEqual([]);
      expect(killed).toEqual([]);
    }
  });

  it("fails a case whose drive exited before the bind and left a process naming the case, and ends none", async () => {
    const left = {
      pid: 900_303,
      ppid: 900_301,
      started: Date.now(),
      command: `node something ${join(root, "case-exited", "hooknostic-v2-x")}`,
    };
    const { verdict, killed, reported } = await exitedBeforeBind({
      child: { exitCode: 0, signalCode: null },
      alive: () => false,
      listing: [left],
    });
    expect(verdict.failures.join("\n")).toMatch(
      /exited before it could be bound, and a process naming the case outlived it/,
    );
    expect(killed).toEqual([]);
    expect(reported.join("\n")).toMatch(/names the case; not ended: 900303/);
  });

  it("fails a case whose drive the lookup missed while it still ran, and ends none", async () => {
    const { verdict, killed } = await exitedBeforeBind({
      child: { exitCode: null, signalCode: null },
      alive: () => true,
      listing: [],
    });
    expect(verdict.failures.join("\n")).toMatch(/was not listed while it was still running/);
    expect(killed).toEqual([]);
  });

  // processRunning (the default alive check) reads only ESRCH as gone: any
  // other error from process.kill(pid, 0) leaves the drive possibly running,
  // so an empty lookup fails the case.
  it.for([
    ["EINVAL", Object.assign(new Error("kill EINVAL"), { code: "EINVAL" })],
    ["no code", new Error("something else")],
  ])("fails a case whose empty lookup is followed by a kill check that errs (%s), and ends none", async ([, error]) => {
    const kill = vi.spyOn(process, "kill").mockImplementation(() => {
      throw error;
    });
    try {
      const self = { pid: process.pid, ppid: 1, started: Date.now() - 60_000, command: "the test runner" };
      const tree = watchTree(
        async () => {
          await tick();
          return [self];
        },
        { identify: () => undefined },
      );
      tree.root(900_401, { exitCode: null, signalCode: null });
      const killed = [];
      const verdict = driveVerdict(tree, await tree.finish(), join(root, "case-kill-errs"), {
        kill: (pid) => killed.push(pid),
        report: () => {},
      });
      expect(verdict.failures.join("\n")).toMatch(/was not listed while it was still running/);
      expect(killed).toEqual([]);
    } finally {
      kill.mockRestore();
    }
  });

  it("takes in no process holding the drive's pid whose parent is not this runner, and ends none", async () => {
    const base = Date.now();
    const self = { pid: process.pid, ppid: 1, started: base - 60_000, command: "the test runner" };
    // The pid spawn returned, held by a process this runner did not start.
    const imposter = { pid: 900_101, ppid: 4, started: base, command: "an unrelated process" };
    const child = { pid: 900_102, ppid: 900_101, started: base + 10, command: "the unrelated process's child" };
    const listing = [self, imposter, child];
    const lister = async () => {
      await tick();
      return listing;
    };
    const tree = watchTree(lister, { identify: (pid) => (pid === imposter.pid ? imposter : undefined) });
    tree.root(imposter.pid);
    // An unbound tree takes no listings while the drive runs; finish takes one.
    for (let index = 0; index < 5; index += 1) await tick();
    const listed = await tree.finish();
    expect(tree.holds(imposter), "the process holding the pid is in the tree").toBe(false);
    expect(tree.holds(child), "its child is in the tree").toBe(false);
    const killed = [];
    endSurvivors(tree, listed, join(root, "case-synthetic"), { kill: (pid) => killed.push(pid), report: () => {} });
    expect(killed, "ended").toEqual([]);
    // Reported, so runDrive fails the case: what the drive left is unknown.
    expect(tree.rootProblem).toMatch(/whose parent is 4, not this runner/);
  });
});

describe("OpenCode v2's drive and its case root", () => {
  // The positive control for every "OpenCode was started" check below: from a
  // clean root the drive reaches the stand-in, on every platform, so a refusal
  // that reports no start is evidence, not a stand-in that could never start.
  it("starts the stand-in from a clean root, with no NODE_OPTIONS", async () => {
    const result = await runDrive("clean", join(root, "case-clean"));
    expect(result.started, result.output).toBe(true);
    expect(readFileSync(result.record, "utf8")).toBe("started; NODE_OPTIONS: []\n");
  }, 200_000);

  // runDrive itself: nothing the drive started may outlive it, found by the
  // drive's process tree, whatever its arguments say, and whether the drive
  // exits or times out; and a case fails when that cannot be checked.
  it("fails a case whose drive leaves a process behind that does not name the case", async () => {
    const marker = `hkn-leak-${randomUUID()}`;
    try {
      await expect(
        runDrive("leak", join(root, "case-leak"), "observe", { preload: leaker("leak", marker) }),
      ).rejects.toThrow(/a process the drive started outlived it/);
      expect((await listProcesses()).filter(({ command }) => command.includes(marker))).toEqual([]);
    } finally {
      await endMarked(marker);
    }
  }, 400_000);

  it("checks for what the drive left when it times out, too", async () => {
    const marker = `hkn-leak-${randomUUID()}`;
    try {
      await expect(
        runDrive("leak-timeout", join(root, "case-leak-timeout"), "observe", {
          preload: leaker("leak-timeout", marker, { hang: true }),
          timeoutMs: 30_000,
        }),
      ).rejects.toThrow(/a process the drive started outlived it/);
      expect((await listProcesses()).filter(({ command }) => command.includes(marker))).toEqual([]);
    } finally {
      await endMarked(marker);
    }
  }, 400_000);

  it("fails a case when the processes cannot be listed", async () => {
    await expect(
      runDrive("unlisted", join(root, "case-unlisted"), "observe", {
        lister: async () => {
          throw new Error("no listing here");
        },
      }),
    ).rejects.toThrow(/listing the processes failed/);
  }, 400_000);

  // Every folder the run creates, claimed as it is created: one that appears
  // after the absent-outputs check is refused, not used, and nothing is
  // written in it.
  it.for([
    ["project", "observe"],
    ["package-source", "package"],
    ["relocated", "package"],
    ["npm-cache", "package-registry"],
    // OpenCode's XDG folders, in the root.
    ["data", "observe"],
    ["config", "observe"],
    ["cache", "observe"],
    ["state", "observe"],
  ])(
    "refuses %s when it appears after the absent-outputs check, and writes nothing in it",
    async ([name, effect]) => {
      const caseRoot = join(root, `case-late-${name}`);
      const result = await runDrive(`late-${name}`, caseRoot, effect, { preload: callerAtCreation(name) });
      expect(result.code, result.output).not.toBe(0);
      expect(result.output).toMatch(new RegExp(`Refusing to create ${name} in .*: something is already there`));
      expect(readdirSync(join(result.root, name))).toEqual(["caller.txt"]);
      expect(readFileSync(join(result.root, name, "caller.txt"), "utf8")).toBe("the caller's\n");
      expect(result.started, "OpenCode was started").toBe(false);
    },
    400_000,
  );

  // This reads the sources for names written as string literals. It cannot
  // see a computed name (a template literal, a variable): those are the pack
  // folder, packed-<uuid>, claimed through ownFolder() at run time, and are covered
  // by behaviour below (a root holding a pack folder; package mode in a root
  // holding another archive).
  it("lists every name the drive and its modes create in the root by literal name", () => {
    const folder = join(REPO, ".capture/opencode-v2");
    const sources = [
      "drive.mjs",
      "lifecycle.mjs",
      "nested.mjs",
      "notification-drive.mjs",
      "oauth-audit.mjs",
      "session-model.mjs",
    ].map((name) => [name, readFileSync(join(folder, name), "utf8")]);
    const listed = new Set(outputFiles().map((file) => file.replaceAll("\\", "/")));
    const written = new Set();
    const claimed = new Set();
    const phases = new Set();
    const underProject = new Set();
    for (const [name, source] of sources) {
      // A file written into the root by name, in place or by append, or as a snapshot.
      for (const match of source.matchAll(/(?:writeFile|appendFile|copyFile)(?:Sync)?\([^)]*?join\(root, "([^"]+)"\)/g))
        written.add(match[1]);
      for (const match of source.matchAll(/diagnostics\.snapshot\("([^"]+)"/g)) written.add(match[1]);
      // An output the run creates as it first writes it, and checks before every later write (run-files.mjs).
      for (const match of source.matchAll(/\b(?:writeOutput|appendOutput)\(root, "([^"]+)"/g)) written.add(match[1]);
      // The permission probe's appends, in the project.
      for (const match of source.matchAll(/appendFileSync\('([^']+)'/g)) written.add(`project/${match[1]}`);
      // A folder in the root the run creates.
      for (const match of source.matchAll(/\bownFolder\("([^"]+)"\)/g)) claimed.add(match[1]);
      for (const match of source.matchAll(/\bjoin\(root, "([^"/.]+)"\)/g)) claimed.add(match[1]);
      // Each phase whose output is logged.
      for (const match of source.matchAll(/runCaptureProcess\(\s*"([^"]+)"/g)) phases.add(match[1]);
      for (const match of source.matchAll(/diagnostics\.output\("([^"]+)"/g)) phases.add(match[1]);
      // Each harness-side sink named in the drive's environment.
      if (name === "drive.mjs")
        for (const match of source.matchAll(/^\s+HKN_\w+: join\(root, "([^"]+)"\),/gm)) written.add(match[1]);
      // What the drive writes under project/: covered, as computed names are,
      // by claiming the project folder whole (RUN_FOLDERS).
      for (const match of source.matchAll(
        /(?:writeFile|appendFile|copyFile)(?:Sync)?\([^;]*?join\(project, "([^"]+)"\)/g,
      ))
        underProject.add(match[1]);
    }
    expect(underProject.size, "the drive writes its project files under project/").toBeGreaterThan(0);
    expect(underProject).toContain(".opencode/plugins/capture.js");
    expect(RUN_FOLDERS).toContain("project");
    // The harness-side writers, which OpenCode, the tee and the MCP servers
    // run, files copied into the root and code generated as text into it
    // alike: each writes through a variable the drive sets, which must be a
    // sink (SINKS), or, the tee, by literal name in its folder (HKN_CAPTURE_DIR).
    const playback = readFileSync(join(REPO, "packages/cli/test/harness-playback.ts"), "utf8");
    const harnessSide = [
      [".capture/opencode-v2/capture.js", "HKN_CAPTURE_DIR"],
      [".capture/opencode-v2/notification-server.js"],
      [".capture/opencode-v2/notification-tui.js"],
      [".capture/opencode-v2/results.ts"],
      [".capture/opencode-v2-mcp/guard.ts"],
      // The MCP server the drive rewrites, as text, to log its calls (HKN_MCP_CALLS).
      [".capture/opencode-v2/drive.mjs"],
      // The generated playback hooks the drive builds into the project
      // (buildPlaybackArtifact), which write the trace.
      [
        "packages/cli/test/harness-playback.ts: playbackPluginSource",
        undefined,
        playback.slice(
          playback.indexOf("function playbackPluginSource("),
          playback.indexOf("export async function buildPlaybackArtifact("),
        ),
      ],
    ];
    const variables = new Set();
    for (const [file, folderVariable, text] of harnessSide) {
      const source = text ?? readFileSync(join(REPO, file), "utf8");
      const found = environmentWrites(source);
      expect(source.length, file).toBeGreaterThan(0);
      if (folderVariable === undefined) expect(found.size, `${file} writes through no variable`).toBeGreaterThan(0);
      for (const variable of found) variables.add(variable);
      if (folderVariable !== undefined) {
        expect(source, file).toContain(`const root = process.env.${folderVariable};`);
        for (const match of source.matchAll(/(?:appendFile|writeFile)(?:Sync)?\(\s*join\(root, "([^"]+)"\)/g))
          written.add(`${CAPTURE_DIR}/${match[1]}`);
      }
    }
    expect([...variables].filter((variable) => !(variable in SINKS)).sort()).toEqual([]);
    for (const variable of variables) written.add(SINKS[variable]);
    expect(written).toContain(`${CAPTURE_DIR}/events.jsonl`);
    // Written relative to the module that writes it, and so in a claimed
    // folder: the drive's MCP server probe records its startup beside itself
    // (in the project, or the package it installs). Covered by behaviour.
    expect(readFileSync(drive, "utf8")).toContain('recordStartup(new URL("./startup.json", import.meta.url)');
    expect([...written].filter((file) => !listed.has(file) && !file.startsWith(".opencode")).sort()).toEqual([]);
    // Each folder the run creates in the root, but the tee's (captured, a caller
    // may keep notes there; its events file is an output) and the files above.
    const folders = [...claimed].filter((entry) => entry !== "captured" && !listed.has(entry));
    expect(folders.filter((entry) => !RUN_FOLDERS.includes(entry)).sort()).toEqual([]);
    expect([...phases].sort()).toEqual([...OUTPUT_PHASES].sort());
    // Configuration a caller may place is not an output of every mode.
    expect(listed.has(".npmrc")).toBe(false);
  });

  it("runs in a root holding only a caller's own files, and leaves them byte for byte", async () => {
    const caseRoot = join(root, "case-placed");
    mkdirSync(join(caseRoot, "captured"), { recursive: true });
    const placed = {
      // Not registry mode: the drive does not write .npmrc, so a caller's stays theirs.
      ".npmrc": "registry=https://registry.example.invalid/\n",
      "aaa-caller.tgz": "a caller's archive\n",
      [join("captured", "notes.txt")]: "caller's notes\n",
      "notes.stdout.log": "caller's log\n",
      "settings.json": '{"caller":true}\n',
    };
    for (const [file, bytes] of Object.entries(placed)) writeFileSync(join(caseRoot, file), bytes);
    const before = Object.fromEntries(
      Object.keys(placed).map((file) => [file, statSync(join(caseRoot, file)).mtimeMs]),
    );
    const result = await runDrive("placed", caseRoot);
    expect(result.started, result.output).toBe(true);
    for (const [file, bytes] of Object.entries(placed)) {
      expect(readFileSync(join(caseRoot, file), "utf8"), file).toBe(bytes);
      expect(statSync(join(caseRoot, file)).mtimeMs, file).toBe(before[file]);
    }
  }, 200_000);

  // The positive control for package mode: a real pack and install, OpenCode
  // (the stand-in) creating package/src/startup.json in the installed package
  // as the package's MCP server does, and the run ending cleanly.
  it("packs into a folder of its own, installs that archive, not another in the root, and completes", async () => {
    const caseRoot = join(root, "case-package");
    mkdirSync(caseRoot, { recursive: true });
    // Sorts before anything pnpm pack names, so the first *.tgz in the root.
    writeFileSync(join(caseRoot, "aaa-stale.tgz"), "not a package\n");
    const result = await runDrive("package", caseRoot, "package");
    expect(result.code, result.output).toBe(0);
    expect(result.started).toBe(true);
    const install = readFileSync(join(result.root, "phases.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
      .find((entry) => entry.phase === "npm-install");
    expect(install, "the package was never installed").toBeDefined();
    const archive = install.args.at(-1);
    expect(archive).not.toMatch(/aaa-stale/);
    expect(archive).toMatch(/packed-[0-9a-f]{12}[\\/][^\\/]+\.tgz$/);
    expect(readFileSync(join(caseRoot, "aaa-stale.tgz"), "utf8")).toBe("not a package\n");
    const startup = join(
      result.root,
      "relocated",
      "node_modules",
      "@hooknostic-probe",
      "v2",
      "package",
      "src",
      "startup.json",
    );
    expect(existsSync(startup), "package/src/startup.json").toBe(true);
    expect(readFileSync(join(result.root, "mcp-startup.json"), "utf8")).toBe(readFileSync(startup, "utf8"));
  }, 400_000);

  // What these cannot show: each caller acts inside the drive's own process,
  // between two of its steps, where a real caller is another process acting at
  // any instant; and they show the checks the run makes, not that no window is
  // left between a check and the write after it (the identity check is made on
  // the open file, which closes that window for the drive's own writes only).
  it("keeps a caller's replacement of the run's .npmrc, and never writes through it", async () => {
    const caseRoot = join(root, "case-npmrc-replaced");
    const caller = callerWhen("npmrc", ".npmrc", replaceWith(".npmrc"));
    const result = await runDrive("npmrc-first", caseRoot, "package-registry", { preload: caller });
    expect(readFileSync(join(result.root, ".npmrc"), "utf8"), "the caller's replacement").toBe("the caller's\n");
  }, 600_000);

  it("stops rather than overwrite a caller's replacement of model.json between two snapshots", async () => {
    const caseRoot = join(root, "case-model-replaced");
    // After the first snapshot; the drive writes another before it ends.
    const caller = callerWhen("model", "model.json", replaceWith("model.json"));
    const result = await runDrive("model-replaced", caseRoot, "observe", { preload: caller });
    expect(result.code, result.output).not.toBe(0);
    expect(result.output).toMatch(/Refusing to write model\.json .*no longer the file this run created/);
    expect(readFileSync(join(result.root, "model.json"), "utf8")).toBe("the caller's\n");
  }, 400_000);

  // OpenCode appends to the sinks by name, through its own handles, and the
  // drive cannot make it check. It verifies them at the end instead.
  it("fails a run whose sink another replaced while it ran, and keeps the replacement", async () => {
    const caseRoot = join(root, "case-sink-replaced");
    const caller = callerWhen("sink", "trace.jsonl", replaceWith("trace.jsonl"));
    // Package mode: without the caller, the positive control above exits 0.
    const result = await runDrive("sink-replaced", caseRoot, "package", { preload: caller });
    expect(result.code, result.output).not.toBe(0);
    expect(result.output).toMatch(
      /Refusing to accept this run's records: trace\.jsonl is no longer the file this run created/,
    );
    expect(readFileSync(join(result.root, "trace.jsonl"), "utf8")).toBe("the caller's\n");
  }, 400_000);

  // A claimed folder's identity is recorded when the run creates it and
  // checked at exit (not before each write into it).
  it("fails a run whose claimed folder another replaced while it ran", async () => {
    const caseRoot = join(root, "case-folder-replaced");
    // package-source/: claimed when package mode starts building, and not
    // OpenCode's working folder, so a caller can replace it on any platform.
    // Renamed aside, not removed: the original still exists, so the new folder
    // must have another inode. A removed folder's number may be reused at
    // once, which the exit check cannot see (and the README says so).
    // Replaced when the build into it starts, after the run claimed it and
    // before anything is written into it, so the build fills the caller's.
    const caller = callerAtPhase(
      "folder",
      "build-artifact",
      'fs.renameSync(path.join(root, "package-source"), path.join(root, "package-source-aside")); fs.mkdirSync(path.join(root, "package-source")); fs.writeFileSync(path.join(root, "package-source", "caller.txt"), "the caller\'s\\n");',
    );
    const result = await runDrive("folder-replaced", caseRoot, "package", { preload: caller });
    expect(result.code, result.output).not.toBe(0);
    expect(result.output).toMatch(
      /Refusing to accept this run's records: package-source is no longer the folder this run created/,
    );
    expect(readFileSync(join(result.root, "package-source", "caller.txt"), "utf8")).toBe("the caller's\n");
    expect(existsSync(join(result.root, "package-source-aside")), "the run's own folder, renamed aside").toBe(true);
  }, 400_000);

  // The same for OpenCode's XDG folders: state/, claimed before the launch,
  // replaced when the drive starts resolving the binary it launches: after the
  // claim, before OpenCode (here the stand-in) is given the folder.
  it("fails a run whose XDG folder another replaced while it ran", async () => {
    const caseRoot = join(root, "case-xdg-replaced");
    const caller = callerAtPhase(
      "xdg",
      "resolve-native-binary",
      'fs.renameSync(path.join(root, "state"), path.join(root, "state-aside")); fs.mkdirSync(path.join(root, "state")); fs.writeFileSync(path.join(root, "state", "caller.txt"), "the caller\'s\\n");',
    );
    const result = await runDrive("xdg-replaced", caseRoot, "observe", { preload: caller });
    expect(result.code, result.output).not.toBe(0);
    expect(result.output).toMatch(
      /Refusing to accept this run's records: state is no longer the folder this run created/,
    );
    expect(readFileSync(join(result.root, "state", "caller.txt"), "utf8")).toBe("the caller's\n");
  }, 400_000);

  // The launch check runs when the drive starts; the start comes later. The
  // stand-in's identity is checked again immediately before each spawn, and a
  // file that changed since is refused, never started (with or without its
  // prefix). The seam: a preload that wraps fs.writeSync and, when the drive
  // records the native run as started (after the launch check, before the
  // spawn), replaces the stand-in with another runnable program.
  /**
   * A preload that replaces `binary` with another runnable program when the
   * drive records `phase` as started: after the launch check, and after
   * whatever the drive does before it records a phase (for a captured phase,
   * the case-root walk); before the spawn. The original is renamed aside, not
   * removed, so the replacement must have another file id.
   */
  function callerReplacesAt(binary, phase) {
    const replacement =
      process.platform === "win32"
        ? `fs.copyFileSync(process.execPath, ${JSON.stringify(binary)});`
        : `fs.writeFileSync(${JSON.stringify(binary)}, "#!/bin/sh\\nexit 0\\n", { mode: 0o755 });`;
    const caller = join(root, `caller-replaces-at-${phase}.mjs`);
    writeFileSync(
      caller,
      [
        'import fs from "node:fs";',
        'import { syncBuiltinESMExports } from "node:module";',
        "const write = fs.writeSync;",
        "let acted = false;",
        "fs.writeSync = function (fd, buffer, ...rest) {",
        `  if (!acted && String(buffer).includes('"phase":"${phase}","status":"started"')) {`,
        "    acted = true;",
        `    fs.renameSync(${JSON.stringify(binary)}, ${JSON.stringify(`${binary}.aside`)});`,
        `    ${replacement}`,
        "  }",
        "  return write.call(this, fd, buffer, ...rest);",
        "};",
        "syncBuiltinESMExports();",
        "",
      ].join("\n"),
    );
    return caller;
  }

  it.for([
    // The native run.
    ["native-run", {}],
    // The version check, which runs under HOOKNOSTIC_PLAYBACK=opencode-v2:
    // decided inside its captured phase, after the walk and the phase record.
    ["native-version", { HOOKNOSTIC_PLAYBACK: "opencode-v2" }],
  ])(
    "refuses a stand-in replaced after the launch check and before the %s spawn, and starts nothing",
    async ([phase, extra]) => {
      const binary = makeStandIn(`replaced-at-${phase}`);
      const caseRoot = join(root, `case-replaced-at-${phase}`);
      const result = await runDrive(`replaced-at-${phase}`, caseRoot, "observe", {
        preload: callerReplacesAt(binary, phase),
        binary,
        extra,
      });
      expect(result.code, result.output).not.toBe(0);
      // The exit code too: CI once saw this case on Windows exit non-zero with
      // no output at all, for a reason not yet known; the code is a clue.
      expect(result.output, `the drive's output (exit code ${result.code})`).toMatch(
        /it was approved as a stand-in, but it is no longer the file that was approved/,
      );
      const phases = readFileSync(join(result.root, "phases.jsonl"), "utf8");
      expect(phases).toContain(`"phase":"${phase}","status":"started"`);
      expect(phases, "the replacement ran").not.toContain(`"phase":"${phase}","status":"completed"`);
      expect(result.started, "the recorder ran").toBe(false);
    },
    400_000,
  );
});
