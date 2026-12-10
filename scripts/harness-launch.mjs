// The check every harness launch passes, wherever it is reached from: the drift
// driver's drives (scripts/drive-capture-session.mjs), OpenCode v2's drive
// (.capture/opencode-v2/drive.mjs) and shell-dialects' version check. It
// resolves the exact file the launch would start, and the launch then starts
// that file.
//
// Under a test runner, that file must be a stand-in the helper
// (scripts/harness-stand-ins.mjs) wrote and registered in the live run
// (scripts/stand-in-run.mjs), or the real harness in
// a case that granted that harness by name (grantRealHarness) while
// HOOKNOSTIC_PLAYBACK selects that harness's lane. Anything else, or a name
// that resolves to nothing, is refused, never passed through. Outside a test runner (a capture
// or drift run by hand or in harness-watch) the file is resolved the same way
// and started.
//
// Plain JavaScript with no side effects, so tests and plain-Node drivers alike
// load it.
import { accessSync, constants, lstatSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

import { harnessLaneId, isKnownLane } from "./harness-lanes.mjs";
import { fileIdentity, liveStandInRun, sameIdentity, standInEntry } from "./stand-in-run.mjs";

/**
 * What checkHarnessLaunch approved, by the exact path it returned: a
 * registered stand-in (with the identity and prefix recorded for it then), or
 * a real harness the case granted. launchHarness decides from this, never by
 * looking the path up again. Per process: the drive checks and starts in one.
 */
const approvals = new Map();

/**
 * A stand-in is a file the live run registered (scripts/stand-in-run.mjs), by
 * real path, inside the run's folder: never one recognised by its name, its
 * folder or its content. A Windows .cmd shim is itself the file started, so a
 * shim is a stand-in only if registered, and what a registered shim starts in
 * turn is outside this check. A .ps1 is never started: an override naming one
 * is refused, and PATHEXT does not name one for a bare name.
 *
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

/** Whether a POSIX shell would run `path`: it has an execute bit this user may use. */
const executableHere = (path) => {
  try {
    accessSync(path, constants.X_OK);
    return true;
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
  { env = process.env, cwd = process.cwd(), platform = process.platform, isExecutable = executableHere } = {},
) {
  if (platform === "win32" && /\.ps1$/i.test(command)) {
    throw new Error(
      `Refusing to start ${command}: cmd does not run a PowerShell script; name the .cmd or .exe beside it.`,
    );
  }
  // As the shell would: on POSIX a file without an execute bit is passed over.
  const runnable = (path) => isFile(path) && (platform === "win32" || isExecutable(path));
  const extensions =
    platform === "win32"
      ? ["", ...(valueOf(env, "PATHEXT", platform) ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean)]
      : [""];
  const candidates = (base) =>
    extensions
      .map((extension) => `${base}${extension}`)
      .filter((path) => platform !== "win32" || path !== base || /\.[^\\/.]+$/.test(base));
  if (isAbsolute(command) || /[\\/]/.test(command)) {
    return candidates(resolve(cwd, command)).find(runnable);
  }
  const folders = (valueOf(env, "PATH", platform) ?? "").split(platform === "win32" ? ";" : ":").filter(Boolean);
  for (const folder of [...(platform === "win32" ? [cwd] : []), ...folders]) {
    const found = candidates(join(resolve(cwd, folder), command)).find(runnable);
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
 * starts exactly the file returned: a stand-in's registered real path.
 */
export function checkHarnessLaunch(
  harness,
  command,
  { env = process.env, cwd = process.cwd(), platform = process.platform, self = process.env, isExecutable } = {},
) {
  const file = resolveExecutable(command, { env, cwd, platform, ...(isExecutable ? { isExecutable } : {}) });
  if (file === undefined) {
    throw new Error(`Refusing to start ${harness}: ${command} resolves to no file from ${cwd}.`);
  }
  if (!underTestRunner(self, platform)) return file;
  const entry = standInEntry(file, self, platform);
  if (entry?.same) {
    approvals.set(entry.real, { kind: "stand-in", identity: entry.identity, prefix: entry.prefix });
    return entry.real;
  }
  // Registered by path, but another file is there now: never started, as the
  // stand-in, with its prefix, or as a real harness. Decided on the one read
  // above, never looked up again.
  if (entry !== undefined) {
    throw new Error(
      `Refusing to start ${file} for ${harness}: it is registered as a stand-in, but it is not the file that was ` +
        "registered (its file id, size or bytes have changed since).",
    );
  }
  const granted = valueOf(self, REAL_HARNESS_GRANT, platform) === harness;
  if (granted && laneSelects(harness, self, platform)) {
    approvals.set(file, { kind: "real harness" });
    return file;
  }
  const { problem } = liveStandInRun(self, { platform });
  throw new Error(
    `Refusing to start ${file} for ${harness} under the test runner: it is not a stand-in ` +
      "registered in the live run (scripts/harness-stand-ins.mjs, scripts/stand-in-run.mjs)" +
      (problem === undefined ? "" : ` (no live run: ${problem})`) +
      (granted
        ? `, and HOOKNOSTIC_PLAYBACK does not select the ${harness} lane, though the case granted it.`
        : `, and no case granted the real ${harness} (${REAL_HARNESS_GRANT}, grantRealHarness).`),
  );
}

/**
 * What to spawn, now, for `file` (as checkHarnessLaunch returned it) and a
 * launch whose own arguments are `args`: { command, args }. Call it
 * immediately before each spawn and spawn exactly what it returns.
 *
 * Under the test runner it decides from what checkHarnessLaunch approved for
 * that exact path (approvals), never from the registry or the path again:
 * - a real harness the case granted starts as given, `args` unchanged;
 * - a stand-in must still be the file approved: no link at its path, its real
 *   location the approved path itself (no link or junction above it), and
 *   its identity, read now in one open, the one recorded at approval. It then
 *   starts with its prefix first: how a native stand-in, a copy of Node,
 *   reaches its script. Otherwise the launch is refused, never started, with
 *   or without its prefix, and never as if it were a real harness;
 * - a path no check approved is refused.
 * Outside the test runner there are no stand-ins: every launch is as given.
 *
 * What remains: between this check and the operating system's exec of the
 * path there is a gap, the rest of the caller's synchronous code before its
 * spawn call and the spawn's own path lookup. Small, but a path-based launch
 * cannot close it.
 */
export function launchHarness(file, args, { self = process.env, platform = process.platform } = {}) {
  if (!underTestRunner(self, platform)) return { command: file, args };
  const approval = approvals.get(file);
  if (approval === undefined) {
    throw new Error(
      `Refusing to start ${file}: no launch check approved it (scripts/harness-launch.mjs, checkHarnessLaunch).`,
    );
  }
  if (approval.kind === "real harness") return { command: file, args };
  let still = false;
  try {
    still =
      !lstatSync(file).isSymbolicLink() &&
      realpathSync.native(file) === file &&
      sameIdentity(approval.identity, fileIdentity(file));
  } catch {
    still = false;
  }
  if (!still) {
    throw new Error(
      `Refusing to start ${file}: it was approved as a stand-in, but it is no longer the file that was approved ` +
        "(a link now leads elsewhere, or its file id, size or bytes have changed).",
    );
  }
  return { command: file, args: approval.prefix.length > 0 ? [...approval.prefix, ...args] : args };
}

/**
 * `env` for a case that asks for the real `harness` by name: the grant
 * checkHarnessLaunch honours while HOOKNOSTIC_PLAYBACK selects that harness's
 * lane. Only a case may add it.
 */
export function grantRealHarness(harness, env = process.env) {
  return { ...env, [REAL_HARNESS_GRANT]: harness };
}
