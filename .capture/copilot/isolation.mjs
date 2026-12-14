// The one way a Copilot capture runner starts a process: in a launch of a run
// folder of its own (copilotLaunch, on scripts/isolated-launch.mjs's
// caseLaunch), with the environment each start gets built and checked at that
// start (copilotEnvironment). Harness, `--version` and helper (git, a loopback
// server) alike. That means:
//
// - a run folder the runner makes for itself (mkdtemp), never a fixed path
//   another run could share or clear: the harness runs in a project inside it,
//   and the launch's own home, application data, temp, git config and XDG
//   folders lie beside the project, in `<root>/tmp`, so no temporary file lands
//   in the git project;
// - COPILOT_HOME where the runner names it, inside the run folder (a probe that
//   reads its session state keeps it where it always had it);
// - nothing inherited that the shared launch removes (credentials by name,
//   shape and selector, the GIT_*, NODE_*, proxy, cloud-selector and XDG_*
//   families, every harness's settings, COPILOT_* among them, an enclosing
//   agent session's markers, record folders), and on top of it what every
//   Copilot child has gone without since packages/cli/test/harness-playback.ts
//   (HARNESS_CHILD_REMOVED): GitHub's host and gh configuration (GH_*) and
//   GitHub's endpoint settings (COPILOT_DROP), each in every spelling;
// - a start whose working folder, home or state location would leave the run
//   folder is refused before it starts.
//
// A probe that drives a real provider passes on only the variables its
// caller names, with `--pass NAME` (repeatable, or comma-separated), such as
// `--pass COPILOT_GITHUB_TOKEN`. The run's home holds no login, so without one
// such a session has no provider. Nothing else the shell holds reaches the
// harness.
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";

import { withoutNames } from "../../scripts/environment-names.mjs";
import { assertInside, caseLaunch, launchedEnvironment, makeFolderInside, readSetting } from "../../scripts/isolated-launch.mjs";

/**
 * What a Copilot child inherits none of beyond the shared launch, in every
 * spelling: GitHub host and gh configuration (GH_*, such as GH_HOST and
 * GH_CONFIG_DIR) and GitHub's endpoint settings, which harness-playback.ts's
 * HARNESS_CHILD_REMOVED has always removed and the shared launch does not
 * (they are neither credentials nor another harness's settings).
 */
export const COPILOT_DROP = Object.freeze([/^GH_/i, "GITHUB_SERVER_URL", "GITHUB_API_URL"]);

/**
 * A launch of the run folder `root` for Copilot (scripts/isolated-launch.mjs,
 * caseLaunch): the launch's own folders in `caseRoot` (`<root>/tmp` by
 * default, beside the project), COPILOT_HOME `home` (`<root>/copilot-home` by
 * default; made, inside `root` only), `set` (further locations the launch
 * owns, such as a tee's HKN_CAPTURE_DIR, each checked where it resolves at
 * every start), and {@link COPILOT_DROP} plus a runner's own `drop`.
 *
 * @param {string} root the run folder, made by the runner for this run
 * @param {{ home?: string, caseRoot?: string, set?: Record<string, string>, drop?: (string | RegExp)[], platform?: string }} [options]
 */
export function copilotLaunch(
  root,
  { home = join(root, "copilot-home"), caseRoot = join(root, "tmp"), set = {}, drop = [], platform = process.platform } = {},
) {
  // Checked before anything is made: caseLaunch checks its own folders too.
  assertInside(home, root);
  const launch = caseLaunch({
    scratch: root,
    caseRoot,
    set: { COPILOT_HOME: home, ...set },
    drop: [...COPILOT_DROP, ...drop],
    platform,
  });
  makeFolderInside(home, root);
  return launch;
}

/**
 * The environment one start of a child of `launch` gets in `cwd`, checked
 * there (launchedEnvironment): the launch's own values, then the variables
 * `pass` names, read from `env` as the child would read them (a name that is
 * not set is an error, not an empty setting), then `extra`, the runner's own
 * settings, where `null` (or undefined) unsets a name in every spelling. A
 * launch's own location cannot be unset. `workRoot` is a working folder the
 * runner names outside the run folder (a `--scratch` project); without it the
 * start must be inside the run folder.
 *
 * @param {ReturnType<typeof caseLaunch>} launch
 * @param {string} cwd
 * @param {{ pass?: string[], extra?: Record<string, string | null | undefined>, env?: Record<string, string | undefined>, workRoot?: string }} [options]
 * @returns {Record<string, string | undefined>}
 */
export function copilotEnvironment(launch, cwd, { pass = [], extra = {}, env = process.env, workRoot } = {}) {
  const passed = {};
  for (const name of pass) {
    const value = readSetting(env, name, launch.platform);
    if (value === undefined) throw new Error(`${name} was named to pass to the harness, but it is not set`);
    passed[name] = value;
  }
  const unset = Object.keys(extra).filter((name) => typeof extra[name] !== "string");
  const same = (left, right) => left.toUpperCase() === right.toUpperCase();
  for (const name of unset) {
    if (Object.keys(launch.values).some((own) => same(own, name)))
      throw new Error(`${name} is the launch's own setting; it cannot be unset`);
  }
  const own = Object.fromEntries(Object.entries(extra).filter((entry) => typeof entry[1] === "string"));
  const settings = Object.fromEntries(
    Object.entries({ ...passed, ...own }).filter(([name]) => !unset.some((gone) => same(gone, name))),
  );
  // An unset name goes from the base in every spelling, so none is inherited.
  const anyCase = unset.map((name) => new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i"));
  const built = launchedEnvironment(launch, cwd, settings, withoutNames(env, anyCase, { platform: launch.platform }), workRoot);
  for (const name of unset) {
    if (Object.keys(built).some((key) => same(key, name))) throw new Error(`${name} was to be unset, but the child still gets it`);
  }
  return built;
}

/**
 * execFileSync for a helper (git, npm) in `launch`, in `options.cwd`, with the
 * environment {@link copilotEnvironment} builds and checks for that folder at
 * this start.
 *
 * @param {ReturnType<typeof caseLaunch>} launch
 * @param {string} command
 * @param {string[]} args
 * @param {{ cwd: string, workRoot?: string, extra?: Record<string, string | null | undefined> } & import("node:child_process").ExecFileSyncOptions} options
 */
export function runInLaunch(launch, command, args, { cwd, workRoot, extra, ...options }) {
  return execFileSync(command, args, { ...options, cwd, env: copilotEnvironment(launch, cwd, { extra, workRoot }) });
}

/**
 * spawn for a helper (a loopback server, git http-backend) in `launch`, as
 * {@link runInLaunch}.
 *
 * @param {ReturnType<typeof caseLaunch>} launch
 * @param {string} command
 * @param {string[]} args
 * @param {{ cwd: string, workRoot?: string, extra?: Record<string, string | null | undefined> } & import("node:child_process").SpawnOptions} options
 */
export function spawnInLaunch(launch, command, args, { cwd, workRoot, extra, ...options }) {
  return spawn(command, args, { ...options, cwd, env: copilotEnvironment(launch, cwd, { extra, workRoot }) });
}

/**
 * `--pass NAME` and `--pass A,B` taken out of `argv`: the names, and the other
 * arguments in order. A `--pass` with no name after it is an error.
 *
 * @param {string[]} argv
 * @returns {{ pass: string[], rest: string[] }}
 */
export function takePass(argv) {
  const pass = [];
  const rest = [];
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] !== "--pass") {
      rest.push(argv[index]);
      continue;
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) throw new Error("--pass needs a variable name");
    pass.push(...value.split(",").filter(Boolean));
    index += 1;
  }
  return { pass, rest };
}

/**
 * `bin --version`, first line, in a run folder of its own made inside `parent`
 * and a Copilot launch of it, as a session's: started in its `work` folder,
 * made there, with the environment checked for it at the start, and
 * COPILOT_AUTO_UPDATE=false over `extra`, so a native binary reports its own
 * build, not a newer one from the shared cache.
 *
 * @param {string} bin
 * @param {string} parent
 * @param {{ pass?: string[], extra?: Record<string, string | null | undefined>, exec?: typeof execFileSync }} [options]
 */
export function copilotVersion(bin, parent, { pass = [], extra = {}, exec = execFileSync } = {}) {
  mkdirSync(parent, { recursive: true });
  const root = mkdtempSync(join(parent, "hkn-copilot-version-"));
  const launch = copilotLaunch(root);
  const work = join(root, "work");
  const settings = { pass, extra: { COPILOT_AUTO_UPDATE: "false", ...extra } };
  // Checked before the folder is made, then made inside the run folder only.
  copilotEnvironment(launch, work, settings);
  makeFolderInside(work, root);
  return String(exec(bin, ["--version"], { cwd: work, env: copilotEnvironment(launch, work, settings), encoding: "utf8" }))
    .split(/\r?\n/)[0]
    .trim();
}
