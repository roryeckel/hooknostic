// The registry of harness stand-ins for one test run. vitest.config.ts starts a
// run: it removes any inherited HKN_STAND_IN_RUN, creates a fresh per-run
// folder holding an empty registry and the main process's pid, and names that
// folder in HKN_STAND_IN_RUN for every worker and every child they start. A
// stand-in is a launcher the helper (scripts/harness-stand-ins.mjs) wrote inside
// that folder and registered by its real path; nothing else is one, whatever
// its name or content. scripts/harness-launch.mjs accepts a launch under the
// test runner only for a registered file of a live run.
//
// The run is its process instance, asked again at every check. On Windows it
// is a named pipe with a random name that the run's process listens on: the
// pipe exists exactly while that process lives (no child inherits it), so a
// check is one stat of its name, with no process started and no pid involved
// (ownerPipe). Elsewhere it is the pid and the start time the OS reports for
// it (probeStartTime), recorded together: a process that now holds a recycled
// pid has another start time, so it is not the run. A host that can tell
// neither is reported when the run starts, and every stand-in launch is then
// refused with the reason.
//
// A messy environment refuses rather than accepts: a stale HKN_STAND_IN_RUN from
// the developer's shell is replaced when the run starts; a child given no run,
// or one whose folder or registry is missing, has no stand-ins; and a leftover
// folder from a crashed run is refused, since its process instance is gone.
// A run removes its own folder when it ends normally, and nothing else: this
// code never removes another folder, whatever it is called or records. A
// killed run's folder stays where it was made, in the test temp folder
// (vitest.config.ts: the real os.tmpdir() of the run), refused by the identity
// check; removing such folders is the developer's to do (docs/testing.md).
//
// Plain JavaScript with no side effects on import.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

import { toolEnvironment, toolFolder } from "./isolated-launch.mjs";

/** The variable naming the current run's folder. */
export const STAND_IN_RUN = "HKN_STAND_IN_RUN";
/**
 * The registry: one stand-in per line, its real path, then optionally a tab
 * and the JSON array of arguments a launch puts before its own (registerStandIn).
 */
const REGISTRY = "stand-ins.txt";
/** The process that started the run, so a leftover folder can be told from a live one. */
const OWNER = "run.json";

const sameName = (left, right, platform) =>
  platform === "win32" ? left.toUpperCase() === right.toUpperCase() : left === right;
const fold = (path, platform) => (platform === "win32" ? path.toLowerCase() : path);
const valueOf = (env, name, platform) =>
  Object.entries(env).find(([key, value]) => sameName(key, name, platform) && value !== undefined)?.[1];

const PREFIX = "hooknostic-stand-in-run-";

const powershell = () =>
  // By its own path: a test may give this process a PATH of stand-ins only.
  join(
    process.env.SystemRoot ?? process.env.windir ?? "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
/** What `ps -o lstart=` prints under LC_ALL=C, e.g. "Thu Dec 10 09:04:05 2026". */
const LSTART = /^[A-Z][a-z]{2} [A-Z][a-z]{2} +\d{1,2} \d{2}:\d{2}:\d{2} \d{4}$/;
const firstLine = (error) => String(error?.message ?? error).split(/\r?\n/)[0];

/**
 * Asks the OS when process `pid` started, under `platform`'s method, with no
 * cache: a pid can be recycled between two asks. Answers `{ started }` (an
 * opaque string), `{ gone: true }` (no process holds the pid), or
 * `{ unavailable }` (the method could not tell, and what was tried), which is
 * never taken as live or as dead.
 *
 * - Windows: System.Diagnostics.Process.StartTime in UTC ticks, through
 *   Windows PowerShell at its absolute path under SystemRoot: one process, a
 *   few hundred milliseconds.
 * - Linux (any host with /proc/self/stat): the start field of
 *   /proc/<pid>/stat, a file read.
 * - Other POSIX: `/bin/ps -o lstart= -p <pid>` under LC_ALL=C, one short
 *   process.
 */
export function probeStartTime(pid, platform = process.platform) {
  if (!Number.isInteger(pid) || pid <= 0) return { gone: true };
  if (platform === "win32") {
    const shell = powershell();
    if (!existsSync(shell)) return { unavailable: `no Windows PowerShell at ${shell}` };
    let out;
    try {
      out = execFileSync(
        shell,
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `try { [System.Diagnostics.Process]::GetProcessById(${pid}).StartTime.ToUniversalTime().Ticks } ` +
            "catch [System.ArgumentException] { 'gone' } catch [System.InvalidOperationException] { 'gone' }",
        ],
        // A lookup tool's environment and folder; it starts nothing.
        {
          cwd: toolFolder(),
          env: toolEnvironment(),
          encoding: "utf8",
          windowsHide: true,
          timeout: 20_000,
          stdio: ["ignore", "pipe", "pipe"],
        },
      ).trim();
    } catch (error) {
      return { unavailable: `${shell} could not read the start time of process ${pid} (${firstLine(error)})` };
    }
    if (out === "gone") return { gone: true };
    if (/^\d+$/.test(out)) return { started: out };
    return { unavailable: `${shell} answered ${JSON.stringify(out)} for the start time of process ${pid}` };
  }
  if (existsSync("/proc/self/stat")) {
    let stat;
    try {
      stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    } catch (error) {
      if (error.code === "ENOENT") return { gone: true };
      return { unavailable: `/proc/${pid}/stat is unreadable (${error.code ?? firstLine(error)})` };
    }
    // Field 22, after the parenthesised command name, which may hold spaces.
    const field = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
    if (/^\d+$/.test(field ?? "")) return { started: field };
    return { unavailable: `/proc/${pid}/stat has no start-time field` };
  }
  if (!existsSync("/bin/ps")) return { unavailable: "no /proc/self/stat, and no /bin/ps" };
  const result = spawnSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], {
    cwd: toolFolder(),
    encoding: "utf8",
    env: { ...toolEnvironment(), LC_ALL: "C" },
    timeout: 20_000,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.error) return { unavailable: `no /proc/self/stat, and /bin/ps failed (${firstLine(result.error)})` };
  const out = (result.stdout ?? "").trim();
  // ps -p of a pid no process holds prints nothing and exits 1.
  if (out === "" && result.status === 1) return { gone: true };
  if (LSTART.test(out)) return { started: out };
  return {
    unavailable: `no /proc/self/stat, and /bin/ps -o lstart= answered ${JSON.stringify(out)} (exit ${result.status})`,
  };
}

/** The start time of process `pid` (probeStartTime), or undefined when gone or unknown. */
export function processStartTime(pid, platform = process.platform) {
  return probeStartTime(pid, platform).started;
}

/**
 * This process's own start time, on this host: the one answer that cannot
 * change, so the only one kept.
 */
let own;
const ownStartTime = () => (own ??= probeStartTime(process.pid, process.platform));

/** The Windows named-pipe path of a run's owner pipe, by its recorded name. */
const PIPE_NAME = /^hooknostic-stand-in-run-[0-9a-f-]{36}$/;
const pipePath = (name) => `\\\\.\\pipe\\${name}`;

/**
 * Whether the owner pipe `name` exists now, by one stat of its path: no process
 * is started. Answers `{ live: true }` (it exists; EBUSY, every instance busy,
 * is also only said of a pipe that exists), `{ gone: true }` (no such pipe), or
 * `{ unavailable }`, which is never taken as live or as dead.
 */
export function probeOwnerPipe(name) {
  if (typeof name !== "string" || !PIPE_NAME.test(name))
    return { unavailable: `${JSON.stringify(name)} is no owner pipe name` };
  try {
    statSync(pipePath(name));
    return { live: true };
  } catch (error) {
    if (error?.code === "EBUSY") return { live: true };
    if (error?.code === "ENOENT") return { gone: true };
    return {
      unavailable: `the owner pipe ${pipePath(name)} could not be looked up (${error?.code ?? firstLine(error)})`,
    };
  }
}

/**
 * On Windows, a named pipe this process listens on for as long as it lives,
 * created and seen to exist before this returns: `{ pipe }`, its name, or
 * `{ unavailable }`, why there is none. Connections to it (each lookup is one)
 * are closed at once; it keeps nothing alive.
 */
function ownerPipe() {
  const name = `${PREFIX}${randomUUID()}`;
  const server = createServer((socket) => socket.destroy());
  let failed;
  server.on("error", (error) => {
    failed ??= error;
  });
  try {
    server.listen(pipePath(name));
  } catch (error) {
    return { unavailable: `could not listen on ${pipePath(name)} (${firstLine(error)})` };
  }
  server.unref();
  // The listen binds synchronously; a bind that failed is seen here as no pipe.
  const seen = probeOwnerPipe(name);
  if (!seen.live) {
    server.close();
    return {
      unavailable: `the owner pipe ${pipePath(name)} does not exist after listening on it (${
        failed?.code ?? seen.unavailable ?? "not found"
      })`,
    };
  }
  return { pipe: name };
}

/**
 * Starts a run in `env` (vitest.config.ts passes process.env): removes every
 * inherited spelling of STAND_IN_RUN; creates a fresh folder in `base` with an
 * empty registry and this process's identity (its pid, and on Windows the name
 * of its owner pipe, elsewhere its start time); names it in `env`; and removes
 * that folder, and only it, when this process exits. Returns it.
 *
 * The identity comes from this host, whatever `platform` (which sets only the
 * rules for variable names). If the host cannot give one, the run says so
 * once, here, on stderr, with what was tried, and records the reason: every
 * stand-in of the run is then refused with it. `probe` replaces the host's
 * method with a start-time probe for this process, for a test.
 */
export function startStandInRun(env = process.env, { base = tmpdir(), platform = process.platform, probe } = {}) {
  for (const name of Object.keys(env)) if (sameName(name, STAND_IN_RUN, platform)) delete env[name];
  const folder = realpathSync.native(mkdtempSync(join(base, PREFIX)));
  writeFileSync(join(folder, REGISTRY), "");
  let owner;
  if (probe === undefined && process.platform === "win32") {
    const self = ownerPipe();
    owner =
      self.pipe !== undefined
        ? { pid: process.pid, pipe: self.pipe }
        : { pid: process.pid, unavailable: `the run's owner pipe cannot be read on this host: ${self.unavailable}` };
  } else {
    const self = probe ? probe(process.pid) : ownStartTime();
    owner =
      self.started !== undefined
        ? { pid: process.pid, started: self.started }
        : {
            pid: process.pid,
            unavailable: `process start times cannot be read on this host: ${self.unavailable ?? "the probe found no such process"}`,
          };
  }
  writeFileSync(join(folder, OWNER), JSON.stringify(owner));
  if (owner.unavailable !== undefined) {
    process.stderr.write(
      `hooknostic: ${owner.unavailable}. Every stand-in launch in this run (${folder}) will be refused.\n`,
    );
  }
  env[STAND_IN_RUN] = folder;
  process.on("exit", () => {
    try {
      rmSync(folder, { recursive: true, force: true });
    } catch {
      // Held open (Windows can, briefly): it stays, as a killed run's would.
    }
  });
  return folder;
}

/**
 * The live run `env` names, as `{ folder }` by real location, or `{ problem }`
 * saying why there is none: none named; its folder, registry or owner record
 * missing; its host unable to identify the run's process; or its recorded
 * process instance (its owner pipe, or its pid and start time) gone, or not
 * shown to be there.
 */
export function liveStandInRun(env = process.env, { platform = process.platform } = {}) {
  const named = valueOf(env, STAND_IN_RUN, platform);
  if (named === undefined || named === "")
    return { problem: `${STAND_IN_RUN} is not set: vitest.config.ts starts one` };
  let folder;
  let owner;
  try {
    folder = realpathSync.native(named);
    if (!statSync(join(folder, REGISTRY)).isFile()) throw new Error("no registry");
    owner = JSON.parse(readFileSync(join(folder, OWNER), "utf8"));
  } catch {
    return { problem: `${named} is not a run folder with a registry and an owner record` };
  }
  if (typeof owner?.unavailable === "string") {
    return { problem: owner.unavailable };
  }
  if (typeof owner?.pipe === "string") {
    // The same process instance: the pipe it listens on for as long as it lives.
    const now = probeOwnerPipe(owner.pipe);
    if (now.unavailable !== undefined) return { problem: `the run's owner pipe cannot be read: ${now.unavailable}` };
    if (now.gone) return { problem: `the process that started ${folder} has ended` };
    return { folder };
  }
  if (!Number.isInteger(owner?.pid) || typeof owner?.started !== "string") {
    return { problem: `${join(folder, OWNER)} records no process instance` };
  }
  // The same process instance: a process holds the pid and reports the start recorded.
  const now = probeStartTime(owner.pid);
  if (now.unavailable !== undefined) {
    return { problem: `process start times cannot be read on this host: ${now.unavailable}` };
  }
  if (now.started !== owner.started) return { problem: `the process that started ${folder} has ended` };
  return { folder };
}

/** The live run's folder (liveStandInRun), or undefined. */
export function standInRun(env = process.env, { platform = process.platform } = {}) {
  return liveStandInRun(env, { platform }).folder;
}

const inside = (path, folder, platform) => {
  const rest = relative(fold(folder, platform), fold(path, platform));
  return rest !== "" && !rest.startsWith("..") && !isAbsolute(rest);
};

/** A new folder for a test's stand-ins (and anything beside them), inside the live run. */
export function standInTemp(prefix, env = process.env) {
  const { folder: run, problem } = liveStandInRun(env);
  if (run === undefined) throw new Error(`No live stand-in run (${STAND_IN_RUN}): ${problem}.`);
  mkdirSync(run, { recursive: true });
  return realpathSync.native(mkdtempSync(join(run, prefix)));
}

/**
 * What a registered stand-in is, beyond its path: its device and inode, its
 * size, and the SHA-256 of its bytes, all from one open of the file (the
 * descriptor's fstat and the bytes read through it), so they describe one
 * file. A launch reads the file again to check it (a few milliseconds for a
 * script; about 60 ms for a copy of node.exe). `bytes` keeps what was read.
 */
export function fileIdentity(path, { bytes = false } = {}) {
  const fd = openSync(path, "r");
  try {
    const { dev, ino, size, mode } = fstatSync(fd, { bigint: true });
    const content = readFileSync(fd);
    return {
      dev: String(dev),
      ino: String(ino),
      size: String(size),
      sha256: createHash("sha256").update(content).digest("hex"),
      ...(bytes ? { bytes: content, mode: Number(mode & 0o777n) } : {}),
    };
  } finally {
    closeSync(fd);
  }
}

/** Whether two identities (fileIdentity) are of the same file and bytes. */
export function sameIdentity(left, right) {
  return (
    left !== undefined &&
    right !== undefined &&
    ["dev", "ino", "size", "sha256"].every((key) => left[key] === right[key])
  );
}

/**
 * The registry line for `file`, by its real path: its identity
 * (fileIdentity) and its `prefix`, arguments every launch of it puts before
 * its own. A test that builds a registry by hand writes these.
 */
export function registryLine(file, { prefix = [], identity } = {}) {
  if (!Array.isArray(prefix) || prefix.some((word) => typeof word !== "string")) {
    throw new Error(`A stand-in's prefix is a list of arguments: ${JSON.stringify(prefix)}`);
  }
  const real = realpathSync.native(file);
  const { dev, ino, size, sha256 } = identity ?? fileIdentity(real);
  return `${real}\t${JSON.stringify({ prefix, dev, ino, size, sha256 })}\n`;
}

/**
 * Registers `file`, a launcher a test just wrote, as a stand-in of the live
 * run: by its real path, which must lie inside the run's folder, and its
 * identity then (fileIdentity), so that another file later put at that path
 * is not it. `prefix`, arguments every launch of it puts before its own, lets
 * a native executable stand in by itself: a copy of Node with a script as its
 * prefix (harness-launch.mjs's launchHarness). Only a registered stand-in, still
 * the file that was registered, has one.
 */
export function registerStandIn(file, env = process.env, { platform = process.platform, prefix = [], identity } = {}) {
  const { folder: run, problem } = liveStandInRun(env, { platform });
  if (run === undefined) throw new Error(`No live stand-in run (${STAND_IN_RUN}): ${problem}.`);
  const real = realpathSync.native(file);
  if (!inside(real, run, platform)) throw new Error(`A stand-in must lie inside the run's folder ${run}: ${real}`);
  appendFileSync(join(run, REGISTRY), registryLine(real, { prefix, identity }));
  return real;
}

/** The live run's registry, as { path, prefix, identity } entries inside its folder. A line with no identity has none. */
function registryEntries(env, platform) {
  const run = standInRun(env, { platform });
  if (run === undefined) return [];
  return readFileSync(join(run, REGISTRY), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const tab = line.indexOf("\t");
      if (tab === -1) return { path: line, prefix: [], identity: undefined };
      const recorded = JSON.parse(line.slice(tab + 1));
      const { prefix = [], ...identity } = Array.isArray(recorded) ? { prefix: recorded } : recorded;
      return { path: line.slice(0, tab), prefix, identity: identity.sha256 === undefined ? undefined : identity };
    })
    .filter(({ path }) => inside(path, run, platform));
}

/** Every file the live run registered, by real path. */
export function registeredStandIns(env = process.env, { platform = process.platform } = {}) {
  return registryEntries(env, platform).map(({ path }) => path);
}

/** Whether `path` is where it says: no link at it, and its real location is the path itself. */
export function inPlace(path, platform = process.platform) {
  try {
    return !lstatSync(path).isSymbolicLink() && fold(realpathSync.native(path), platform) === fold(path, platform);
  } catch {
    return false;
  }
}

const identityOrNone = (path) => {
  try {
    return fileIdentity(path);
  } catch {
    return undefined;
  }
};

/**
 * `file`'s entry in the live run's registry (the latest): the path the
 * launch would start, its prefix, its recorded identity, and whether the
 * file there now is the one registered (`same`); or undefined if the run
 * registered neither the path as given nor its real location.
 *
 * The path as given is looked up first, before anything resolves it. If it is
 * registered, it must be that file, in place: no link at it or above it (its
 * real location is the path itself) and its identity, read now, the one
 * recorded. A link there, already or since, leads elsewhere, and `same` is
 * false: refused, never followed to its target. Only a path not registered
 * under its given name is resolved, and its real location looked up (a stand-in
 * reached through a system link above it, as macOS's /var is), which must then
 * be in place and match in the same way.
 */
export function standInEntry(file, env = process.env, platform = process.platform) {
  const entries = registryEntries(env, platform);
  const find = (path) => entries.findLast((entry) => fold(entry.path, platform) === fold(path, platform));
  const given = resolve(file);
  let path = given;
  let entry = find(given);
  if (entry === undefined) {
    try {
      path = realpathSync.native(file);
    } catch {
      return undefined;
    }
    entry = find(path);
    if (entry === undefined) return undefined;
  }
  const same = inPlace(path, platform) && sameIdentity(entry.identity, identityOrNone(path));
  // In place, its real location is the same file: returned in its canonical spelling.
  return { real: same ? realpathSync.native(path) : path, prefix: entry.prefix, identity: entry.identity, same };
}

/**
 * The real path of `file` if the live run registered it there, inside the
 * run's folder, and it is still the file that was registered; otherwise
 * undefined.
 */
export function registeredStandIn(file, env = process.env, { platform = process.platform } = {}) {
  const entry = standInEntry(file, env, platform);
  return entry?.same ? entry.real : undefined;
}

/** The folders that hold the live run's registered stand-ins. */
export function registeredFolders(env = process.env, { platform = process.platform } = {}) {
  return [...new Set(registeredStandIns(env, { platform }).map((path) => dirname(path)))];
}
