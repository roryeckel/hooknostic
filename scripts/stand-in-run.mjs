// The registry of harness stand-ins for one test run. vitest.config.ts starts a
// run: it removes any inherited HKN_STAND_IN_RUN, creates a fresh per-run
// folder holding an empty registry and the main process's pid, and names that
// folder in HKN_STAND_IN_RUN for every worker and every child they start. A
// stand-in is a launcher the helper (scripts/harness-stand-ins.mjs) wrote inside
// that folder and registered by its real path; nothing else is one, whatever
// its name or content. scripts/harness-launch.mjs accepts a launch under the
// test runner only for a registered file of a live run.
//
// The run is its process instance: the pid and the start time the OS reports
// for it (processStartTime), recorded together. A process that now holds a
// recycled pid has another start time, so it is not the run.
//
// A messy environment refuses rather than accepts: a stale HKN_STAND_IN_RUN from
// the developer's shell is replaced when the run starts; a child given no run,
// or one whose folder or registry is missing, has no stand-ins; and a leftover
// folder from a crashed run is refused, since its process instance is gone.
// A run removes its folder when it ends normally. A killed run's folder stays
// until the next run starts in the same place, which removes it if, and only
// if, its recorded instance is shown dead by the same rule.
//
// Plain JavaScript with no side effects on import.
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative } from "node:path";

/** The variable naming the current run's folder. */
export const STAND_IN_RUN = "HKN_STAND_IN_RUN";
/** The registry: one real path per line. */
const REGISTRY = "stand-ins.txt";
/** The process that started the run, so a leftover folder can be told from a live one. */
const OWNER = "run.json";

const sameName = (left, right, platform) =>
  platform === "win32" ? left.toUpperCase() === right.toUpperCase() : left === right;
const fold = (path, platform) => (platform === "win32" ? path.toLowerCase() : path);
const valueOf = (env, name, platform) =>
  Object.entries(env).find(([key, value]) => sameName(key, name, platform) && value !== undefined)?.[1];

const PREFIX = "hooknostic-stand-in-run-";

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
};

/** Start times already asked for, by pid: a process here outlives no pid it asked about. */
const startTimes = new Map();

/**
 * The start time the OS reports for process `pid`, as an opaque string, or
 * undefined if there is no such process. Windows: the process's StartTime from
 * System.Diagnostics.Process, in UTC ticks, through one PowerShell call (a few
 * hundred milliseconds). Linux: the start field of /proc/<pid>/stat (a file
 * read). Other POSIX: `ps -o lstart=` (one short process). Each process asks
 * once per pid.
 */
export function processStartTime(pid, platform = process.platform) {
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  if (startTimes.has(pid)) return startTimes.get(pid);
  let started;
  try {
    if (platform === "win32") {
      started = execFileSync(
        // By its own path: a test may give this process a PATH of stand-ins only.
        join(
          process.env.SystemRoot ?? process.env.windir ?? "C:\\Windows",
          "System32",
          "WindowsPowerShell",
          "v1.0",
          "powershell.exe",
        ),
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `[System.Diagnostics.Process]::GetProcessById(${pid}).StartTime.ToUniversalTime().Ticks`,
        ],
        { encoding: "utf8", windowsHide: true, timeout: 20_000, stdio: ["ignore", "pipe", "ignore"] },
      ).trim();
    } else if (existsSync(`/proc/${pid}/stat`)) {
      // Field 22, after the parenthesised command name, which may hold spaces.
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      started = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
    } else {
      started = execFileSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], {
        encoding: "utf8",
        env: { ...process.env, LC_ALL: "C" },
        timeout: 20_000,
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
    }
  } catch {
    started = undefined;
  }
  if (started === "") started = undefined;
  startTimes.set(pid, started);
  return started;
}

/**
 * Whether `folder`'s run is shown to be over: its owner record names a pid
 * that no process holds, or one whose start time differs from the one
 * recorded. A folder without a readable owner record is not shown either way.
 */
function provablyDead(folder) {
  let owner;
  try {
    owner = JSON.parse(readFileSync(join(folder, OWNER), "utf8"));
  } catch {
    return false;
  }
  if (!Number.isInteger(owner?.pid)) return false;
  // No process holds the pid: over, whatever else it recorded.
  if (!alive(owner.pid)) return true;
  if (typeof owner.started !== "string") return false;
  const started = processStartTime(owner.pid);
  return started !== undefined && started !== owner.started;
}

/**
 * Starts a run in `env` (vitest.config.ts passes process.env): removes every
 * inherited spelling of STAND_IN_RUN; removes each run folder in `base` shown
 * to be a dead run's, and nothing else; creates a fresh folder there with an
 * empty registry and this process's pid and start time; names it in `env`;
 * and removes it when this process exits. Returns it.
 */
export function startStandInRun(env = process.env, { base = tmpdir(), platform = process.platform } = {}) {
  for (const name of Object.keys(env)) if (sameName(name, STAND_IN_RUN, platform)) delete env[name];
  for (const name of existsSync(base) ? readdirSync(base) : []) {
    if (!name.startsWith(PREFIX)) continue;
    const leftover = join(base, name);
    if (provablyDead(leftover)) rmSync(leftover, { recursive: true, force: true });
  }
  const folder = realpathSync.native(mkdtempSync(join(base, PREFIX)));
  writeFileSync(join(folder, REGISTRY), "");
  writeFileSync(
    join(folder, OWNER),
    JSON.stringify({ pid: process.pid, started: processStartTime(process.pid, platform) }),
  );
  env[STAND_IN_RUN] = folder;
  process.on("exit", () => {
    try {
      rmSync(folder, { recursive: true, force: true });
    } catch {
      // Held open (Windows can, briefly): the next run removes it, being a dead run's.
    }
  });
  return folder;
}

/**
 * The live run `env` names, by real location, or undefined: none named, its
 * folder, registry or owner record missing, or its recorded process instance
 * (pid and start time) gone.
 */
export function standInRun(env = process.env, { platform = process.platform } = {}) {
  const named = valueOf(env, STAND_IN_RUN, platform);
  if (named === undefined || named === "") return undefined;
  try {
    const folder = realpathSync.native(named);
    if (!statSync(join(folder, REGISTRY)).isFile()) return undefined;
    const { pid, started } = JSON.parse(readFileSync(join(folder, OWNER), "utf8"));
    // The same process instance: alive, and started when the run recorded.
    if (!Number.isInteger(pid) || typeof started !== "string" || !alive(pid)) return undefined;
    return processStartTime(pid, platform) === started ? folder : undefined;
  } catch {
    return undefined;
  }
}

const inside = (path, folder, platform) => {
  const rest = relative(fold(folder, platform), fold(path, platform));
  return rest !== "" && !rest.startsWith("..") && !isAbsolute(rest);
};

/** A new folder for a test's stand-ins (and anything beside them), inside the live run. */
export function standInTemp(prefix, env = process.env) {
  const run = standInRun(env);
  if (run === undefined) throw new Error(`No live stand-in run (${STAND_IN_RUN}): vitest.config.ts starts one.`);
  mkdirSync(run, { recursive: true });
  return realpathSync.native(mkdtempSync(join(run, prefix)));
}

/**
 * Registers `file`, a launcher a test just wrote, as a stand-in of the live
 * run: by its real path, which must lie inside the run's folder.
 */
export function registerStandIn(file, env = process.env, { platform = process.platform } = {}) {
  const run = standInRun(env, { platform });
  if (run === undefined) throw new Error(`No live stand-in run (${STAND_IN_RUN}): vitest.config.ts starts one.`);
  const real = realpathSync.native(file);
  if (!inside(real, run, platform)) throw new Error(`A stand-in must lie inside the run's folder ${run}: ${real}`);
  appendFileSync(join(run, REGISTRY), `${real}\n`);
  return real;
}

/** Every file the live run registered, by real path. */
export function registeredStandIns(env = process.env, { platform = process.platform } = {}) {
  const run = standInRun(env, { platform });
  if (run === undefined) return [];
  return readFileSync(join(run, REGISTRY), "utf8")
    .split("\n")
    .filter(Boolean)
    .filter((path) => inside(path, run, platform));
}

/**
 * The real path of `file` if the live run registered it there, inside the
 * run's folder; otherwise undefined.
 */
export function registeredStandIn(file, env = process.env, { platform = process.platform } = {}) {
  let real;
  try {
    real = realpathSync.native(file);
  } catch {
    return undefined;
  }
  const registered = registeredStandIns(env, { platform }).map((path) => fold(path, platform));
  return registered.includes(fold(real, platform)) ? real : undefined;
}

/** The folders that hold the live run's registered stand-ins. */
export function registeredFolders(env = process.env, { platform = process.platform } = {}) {
  return [...new Set(registeredStandIns(env, { platform }).map((path) => dirname(path)))];
}
