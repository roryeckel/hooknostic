// The registry of harness stand-ins for one test run. vitest.config.ts starts a
// run: it removes any inherited HKN_STAND_IN_RUN, creates a fresh per-run
// folder holding an empty registry and the main process's pid, and names that
// folder in HKN_STAND_IN_RUN for every worker and every child they start. A
// stand-in is a launcher the helper (scripts/harness-stand-ins.mjs) wrote inside
// that folder and registered by its real path; nothing else is one, whatever
// its name or content. scripts/harness-launch.mjs accepts a launch under the
// test runner only for a registered file of a live run.
//
// A messy environment refuses rather than accepts: a stale HKN_STAND_IN_RUN from
// the developer's shell is replaced when the run starts; a child given no run,
// or one whose folder or registry is missing, has no stand-ins; and a leftover
// folder from a crashed run is refused, since its recorded process is gone.
//
// Plain JavaScript with no side effects on import.
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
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

/**
 * Starts a run in `env` (vitest.config.ts passes process.env): removes every
 * inherited spelling of STAND_IN_RUN, creates a fresh folder in `base` with an
 * empty registry and this process's pid, and names it in `env`. Returns it.
 */
export function startStandInRun(env = process.env, { base = tmpdir(), platform = process.platform } = {}) {
  for (const name of Object.keys(env)) if (sameName(name, STAND_IN_RUN, platform)) delete env[name];
  const folder = realpathSync.native(mkdtempSync(join(base, "hooknostic-stand-in-run-")));
  writeFileSync(join(folder, REGISTRY), "");
  writeFileSync(join(folder, OWNER), JSON.stringify({ pid: process.pid }));
  env[STAND_IN_RUN] = folder;
  return folder;
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
};

/**
 * The live run `env` names, by real location, or undefined: none named, its
 * folder or registry missing, or its recorded process gone.
 */
export function standInRun(env = process.env, { platform = process.platform } = {}) {
  const named = valueOf(env, STAND_IN_RUN, platform);
  if (named === undefined || named === "") return undefined;
  try {
    const folder = realpathSync.native(named);
    if (!statSync(join(folder, REGISTRY)).isFile()) return undefined;
    const { pid } = JSON.parse(readFileSync(join(folder, OWNER), "utf8"));
    return Number.isInteger(pid) && alive(pid) ? folder : undefined;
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
