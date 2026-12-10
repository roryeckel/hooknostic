// The check every harness launch passes, wherever it is reached from: the drift
// driver's drives (scripts/drive-capture-session.mjs), OpenCode v2's drive
// (.capture/opencode-v2/drive.mjs) and shell-dialects' version check. It
// resolves the exact file the launch would start, and the launch then starts
// that file.
//
// Under a test runner, that file must be a stand-in written by
// scripts/harness-stand-ins.mjs (its folder is marked), or the real harness in
// a case that granted that harness by name (grantRealHarness) while
// HOOKNOSTIC_PLAYBACK selects that harness's lane. Anything else, or a name
// that resolves to nothing, is refused, never passed through. Outside a test runner (a capture
// or drift run by hand or in harness-watch) the file is resolved the same way
// and started.
//
// Plain JavaScript with no side effects, so tests and plain-Node drivers alike
// load it.
import { readFileSync, realpathSync, statSync } from "node:fs";
import { delimiter, isAbsolute, join, resolve } from "node:path";

import { harnessLaneId, isKnownLane } from "./harness-lanes.mjs";

/**
 * The mark a stand-in carries in its own content (scripts/harness-stand-ins.mjs
 * writes it as a comment line). The mark is read from the file at its real
 * location, so a link, a .cmd shim or a junctioned folder that leads to an
 * installed harness never borrows it: the installed file has none. A Windows
 * .cmd shim is itself the file started, so the shim is what must carry it;
 * what a marked shim starts in turn is outside this check. A .ps1 shim is
 * never resolved: cmd does not run one, and PATHEXT does not name it.
 */
export const STAND_IN_MARK = "hooknostic:stand-in";

/** The largest file read for the mark: a stand-in launcher is a few lines. */
const MARK_READ_LIMIT = 64 * 1024;

/** Whether `file`, at its real location, is a stand-in: it carries the mark. */
export function isStandIn(file) {
  try {
    const real = realpathSync.native(file);
    if (statSync(real).size > MARK_READ_LIMIT) return false;
    return readFileSync(real, "utf8").includes(STAND_IN_MARK);
  } catch {
    return false;
  }
}

/**
 * The variable in which a case grants one real harness, by name, to the
 * launches below it. vitest.config.ts removes an inherited one, so only a case
 * that sets it in a child's environment grants anything.
 */
export const REAL_HARNESS_GRANT = "HKN_REAL_HARNESS";

/** The value of `name` in `env`, in whichever spelling it holds it on Windows. */
function valueOf(env, name, platform) {
  if (platform !== "win32") return env[name];
  const upper = name.toUpperCase();
  return Object.entries(env).find(([key, value]) => key.toUpperCase() === upper && value !== undefined)?.[1];
}

/**
 * Whether this process runs under the test runner. vitest sets VITEST and
 * VITEST_WORKER_ID in every worker, and every process a test starts with an
 * environment built from the worker's inherits them, so no test has to
 * remember to say so.
 */
export function underTestRunner(env = process.env, platform = process.platform) {
  return valueOf(env, "VITEST", platform) !== undefined || valueOf(env, "VITEST_WORKER_ID", platform) !== undefined;
}

/**
 * Whether HOOKNOSTIC_PLAYBACK selects the playback lane of `harness` (a
 * binary name): the explicit opt-in, a developer's or CI's, that the lanes
 * themselves read (scripts/harness-lanes.mjs). Both OpenCode lanes run
 * `opencode`; `opencode` names the v1 lane, as harnessLaneId has it.
 */
export function laneSelects(harness, env = process.env, platform = process.platform) {
  const lane = valueOf(env, "HOOKNOSTIC_PLAYBACK", platform);
  if (!isKnownLane(lane)) return false;
  const id = harnessLaneId(lane);
  return (id.startsWith("opencode") ? "opencode" : id) === harness;
}

const isFile = (path) => {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
};

/**
 * The absolute file a launch of `command` with `env` in `cwd` starts, or
 * undefined. A path (absolute, or with a separator) is that file, from `cwd`.
 * A bare name is looked up as the launch would: on Windows in the working
 * folder first, as cmd.exe does, then each PATH folder, each with every
 * PATHEXT extension; elsewhere each PATH folder. A relative PATH folder is
 * taken from `cwd`, the child's working folder, as the child would take it.
 * The caller starts the absolute path returned, so what is checked is what
 * runs.
 */
export function resolveExecutable(
  command,
  { env = process.env, cwd = process.cwd(), platform = process.platform } = {},
) {
  const extensions =
    platform === "win32"
      ? ["", ...(valueOf(env, "PATHEXT", platform) ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean)]
      : [""];
  const candidates = (base) =>
    extensions
      .map((extension) => `${base}${extension}`)
      .filter((path) => platform !== "win32" || path !== base || /\.[^\\/.]+$/.test(base));
  if (isAbsolute(command) || /[\\/]/.test(command)) {
    return candidates(resolve(cwd, command)).find(isFile);
  }
  const folders = (valueOf(env, "PATH", platform) ?? "").split(platform === "win32" ? ";" : delimiter).filter(Boolean);
  for (const folder of [...(platform === "win32" ? [cwd] : []), ...folders]) {
    const found = candidates(join(resolve(cwd, folder), command)).find(isFile);
    if (found !== undefined) return found;
  }
  return undefined;
}

/**
 * The file to start for `harness` (an adapter's binary name: claude, codex,
 * copilot, opencode, pi), launched as `command` (its name, or an override path)
 * with `env` in `cwd`. Throws if it resolves to nothing, and under a test
 * runner unless that file is a marked stand-in, or the case granted `harness`
 * (REAL_HARNESS_GRANT) while HOOKNOSTIC_PLAYBACK selects its lane. The caller
 * starts exactly the file returned.
 */
export function checkHarnessLaunch(
  harness,
  command,
  { env = process.env, cwd = process.cwd(), platform = process.platform, self = process.env } = {},
) {
  const file = resolveExecutable(command, { env, cwd, platform });
  if (file === undefined) {
    throw new Error(`Refusing to start ${harness}: ${command} resolves to no file from ${cwd}.`);
  }
  if (!underTestRunner(self, platform)) return file;
  if (isStandIn(file)) return file;
  const granted = valueOf(self, REAL_HARNESS_GRANT, platform) === harness;
  if (granted && laneSelects(harness, self, platform)) return file;
  throw new Error(
    `Refusing to start ${file} for ${harness} under the test runner: it is not a stand-in ` +
      "(scripts/harness-stand-ins.mjs)" +
      (granted
        ? `, and HOOKNOSTIC_PLAYBACK does not select the ${harness} lane, though the case granted it.`
        : `, and no case granted the real ${harness} (${REAL_HARNESS_GRANT}, grantRealHarness).`),
  );
}

/**
 * `env` for a case that asks for the real `harness` by name: the grant
 * checkHarnessLaunch honours while HOOKNOSTIC_PLAYBACK selects that harness's
 * lane. Only a case may add it.
 */
export function grantRealHarness(harness, env = process.env) {
  return { ...env, [REAL_HARNESS_GRANT]: harness };
}
