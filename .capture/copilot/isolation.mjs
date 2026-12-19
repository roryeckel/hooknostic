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
// - a start whose working folder, home, temp or state location would leave
//   its place is refused before it starts: the launch's own locations cannot be
//   replaced by a passed or runner setting, each must still resolve, links
//   followed, inside the launch's own folder and away from the project, and a
//   state location a setting supplies must resolve inside the run folder.
//
// A probe that drives a real provider passes on only the variables its
// caller names, with `--pass NAME` (repeatable, or comma-separated), such as
// `--pass COPILOT_GITHUB_TOKEN`. The run's home holds no login, so without one
// such a session has no provider. Nothing else the shell holds reaches the
// harness.
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";

import { withoutNames } from "../../scripts/environment-names.mjs";
import {
  assertInside,
  canonicalPath,
  caseLaunch,
  HOME_NAMES,
  launchedEnvironment,
  makeFolderInside,
  PACKAGE_TOOL_SETTINGS,
  readSetting,
} from "../../scripts/isolated-launch.mjs";

/**
 * What a Copilot child inherits none of beyond the shared launch, in every
 * spelling: GitHub host and gh configuration (GH_*, such as GH_HOST and
 * GH_CONFIG_DIR) and GitHub's endpoint settings, which harness-playback.ts's
 * HARNESS_CHILD_REMOVED has always removed and the shared launch does not
 * (they are neither credentials nor another harness's settings).
 */
export const COPILOT_DROP = Object.freeze([/^GH_/i, "GITHUB_SERVER_URL", "GITHUB_API_URL"]);

/**
 * Where a harness keeps an account's state that a Copilot launch does not set
 * itself (harness-playback.ts's ACCOUNT_LOCATIONS beyond the launch's own): a
 * passed or runner setting that supplies one must resolve inside the run folder.
 */
export const STATE_LOCATIONS = Object.freeze([
  "XDG_RUNTIME_DIR",
  "CODEX_HOME",
  "CODEX_SQLITE_HOME",
  "CLAUDE_CONFIG_DIR",
  "PI_CODING_AGENT_DIR",
]);

/** The temporary-folder names, which must never resolve into the project. */
const TEMP_NAMES = Object.freeze(["TEMP", "TMP", "TMPDIR"]);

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

const same = (left, right) => left.toUpperCase() === right.toUpperCase();

/** Whether `path` is `root` or inside it, both where they are on disk. */
function atOrInside(path, root) {
  const rest = relative(canonicalPath(root), canonicalPath(path));
  return rest === "" || (!rest.startsWith("..") && !isAbsolute(rest));
}

/**
 * Throws unless `env`, built for a start of `launch` in `cwd` (and `workRoot`,
 * where the runner names one), keeps the launch's own layout: each home name
 * the launch sets (HOME_NAMES, and on Windows HOMEDRIVE+HOMEPATH) resolves,
 * links followed, inside the launch's own folder `launch.caseRoot`; that
 * folder neither holds nor lies in the project; the temporary folders resolve
 * outside the project; and each {@link STATE_LOCATIONS} name `env` holds
 * resolves inside the run folder. Expected values come from the launch as
 * made, never from `env` or `cwd`.
 */
function assertLayout(launch, cwd, env, workRoot) {
  const projects = [cwd, ...(workRoot === undefined ? [] : [workRoot])];
  for (const project of projects) {
    if (atOrInside(launch.caseRoot, project) || atOrInside(project, launch.caseRoot))
      throw new Error(`the launch's own folder ${launch.caseRoot} overlaps the start's folder ${project}`);
  }
  const homes = HOME_NAMES.filter((name) => typeof launch.values[name] === "string" && isAbsolute(launch.values[name]));
  for (const name of homes) {
    if (!atOrInside(env[name], launch.caseRoot) || canonicalPath(env[name]) === canonicalPath(launch.caseRoot))
      throw new Error(`${name}=${env[name]} does not resolve inside the launch's own folder ${launch.caseRoot}`);
  }
  if (launch.platform === "win32" && typeof launch.values.HOMEDRIVE === "string") {
    const home = `${env.HOMEDRIVE ?? ""}${env.HOMEPATH ?? ""}`;
    if (!isAbsolute(home) || !atOrInside(home, launch.caseRoot))
      throw new Error(`HOMEDRIVE+HOMEPATH=${home} does not resolve inside the launch's own folder ${launch.caseRoot}`);
  }
  for (const name of TEMP_NAMES.filter((temp) => typeof env[temp] === "string")) {
    for (const project of projects) {
      if (atOrInside(env[name], project)) throw new Error(`${name}=${env[name]} resolves into the project ${project}`);
    }
  }
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined || !STATE_LOCATIONS.some((state) => same(state, name))) continue;
    if (!isAbsolute(value) || !atOrInside(value, launch.scratch) || canonicalPath(value) === canonicalPath(launch.scratch))
      throw new Error(`${name}=${value} is not inside the run folder ${launch.scratch}`);
  }
}

/**
 * The environment one start of a child of `launch` gets in `cwd`, checked
 * there (launchedEnvironment, then the launch's own layout): the launch's own
 * values, then the variables `pass` names, read from `env` as the child would
 * read them (a name that is not set is an error, not an empty setting), then
 * `extra`, the runner's own settings, where `null` (or undefined) unsets a
 * name in every spelling. Names match in any letter case, as the launch matches
 * them: a runner's setting replaces a passed one in any spelling, and the child
 * gets it once, in the runner's spelling. Neither may replace or unset one of
 * the launch's own values (its home, temp, application data, git and XDG
 * folders, COPILOT_HOME, a record folder, HOMEDRIVE and HOMEPATH). `workRoot` is
 * a working folder the runner names outside the run folder (a `--scratch`
 * project); without it the start must be inside the run folder.
 *
 * @param {ReturnType<typeof caseLaunch>} launch
 * @param {string} cwd
 * @param {{ pass?: string[], extra?: Record<string, string | null | undefined>, env?: Record<string, string | undefined>, workRoot?: string }} [options]
 * @returns {Record<string, string | undefined>}
 */
export function copilotEnvironment(launch, cwd, { pass = [], extra = {}, env = process.env, workRoot } = {}) {
  const protectedNames = [...Object.keys(launch.values), "HOMEDRIVE", "HOMEPATH"];
  const isProtected = (name) => protectedNames.some((own) => same(own, name));
  /** @type {Map<string, [string, string | null]>} upper-case name -> [spelling, value or null to unset] */
  const settings = new Map();
  for (const name of pass) {
    if (typeof name !== "string" || name.trim() === "") throw new Error("--pass needs a variable name");
    const value = readSetting(env, name, launch.platform);
    if (value === undefined) throw new Error(`${name} was named to pass to the harness, but it is not set`);
    settings.set(name.toUpperCase(), [name, value]);
  }
  for (const [name, value] of Object.entries(extra)) settings.set(name.toUpperCase(), [name, typeof value === "string" ? value : null]);
  for (const [key, [name, value]] of settings) {
    if (!isProtected(name)) continue;
    if (value === null) throw new Error(`${name} is the launch's own setting; it cannot be unset`);
    const own = Object.keys(launch.values).find((launchName) => same(launchName, name));
    if (own === undefined || launch.values[own] !== value)
      throw new Error(`${name} is the launch's own setting; a passed or runner setting cannot replace it`);
    // The launch's own value, in any spelling: the launch supplies it, once,
    // under its own name, so no second spelling reaches the child.
    settings.delete(key);
  }
  const unset = [...settings.values()].filter(([, value]) => value === null).map(([name]) => name);
  const set = Object.fromEntries([...settings.values()].filter(([, value]) => value !== null));
  // An unset name goes from the base in every spelling, so none is inherited.
  const anyCase = unset.map((name) => new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i"));
  const built = launchedEnvironment(launch, cwd, set, withoutNames(env, anyCase, { platform: launch.platform }), workRoot);
  for (const name of unset) {
    if (Object.keys(built).some((key) => same(key, name))) throw new Error(`${name} was to be unset, but the child still gets it`);
  }
  assertLayout(launch, cwd, built, workRoot);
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
 * arguments in order. A `--pass` with no name after it, or with nothing but
 * commas or blanks (`--pass ""`, `--pass ,`), is an error.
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
    const names = value
      .split(",")
      .map((name) => name.trim())
      .filter(Boolean);
    if (names.length === 0) throw new Error(`--pass needs a variable name, not ${JSON.stringify(value)}`);
    pass.push(...names);
    index += 1;
  }
  return { pass, rest };
}

/** Removes a run folder this module made, retried while Windows still holds it. */
function removeRun(root) {
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

/**
 * `bin --version`, first line, in a run folder of its own made inside `parent`
 * and a Copilot launch of it, as a session's: started in its `work` folder,
 * made there, with the environment checked for it at the start,
 * COPILOT_AUTO_UPDATE=false over `extra`, so a native binary reports its own
 * build, not a newer one from the shared cache, and a runner's own further
 * families dropped (`drop`, as its sessions drop them). The run folder is
 * removed afterwards, whether the read returns or throws.
 *
 * @param {string} bin
 * @param {string} parent
 * @param {{ pass?: string[], extra?: Record<string, string | null | undefined>, drop?: (string | RegExp)[], exec?: typeof execFileSync }} [options]
 */
export function copilotVersion(bin, parent, { pass = [], extra = {}, drop = [], exec = execFileSync } = {}) {
  mkdirSync(parent, { recursive: true });
  const root = mkdtempSync(join(parent, "hkn-copilot-version-"));
  try {
    const launch = copilotLaunch(root, { drop });
    const work = join(root, "work");
    const settings = { pass, extra: { COPILOT_AUTO_UPDATE: "false", ...extra } };
    // Checked before the folder is made, then made inside the run folder only.
    copilotEnvironment(launch, work, settings);
    makeFolderInside(work, root);
    return String(exec(bin, ["--version"], { cwd: work, env: copilotEnvironment(launch, work, settings), encoding: "utf8" }))
      .split(/\r?\n/)[0]
      .trim();
  } finally {
    removeRun(root);
  }
}

/**
 * What the binary discovery's npm lookup removes beyond the shared launch, in
 * every spelling: npm's and pnpm's own settings (PACKAGE_TOOL_SETTINGS), what
 * every Copilot child goes without ({@link COPILOT_DROP}), and PREFIX and
 * DESTDIR, from which npm's config loader takes its global prefix, and so the
 * global npmrc (<PREFIX>/etc/npmrc) it reads.
 */
export const NPM_LOOKUP_DROP = Object.freeze([...PACKAGE_TOOL_SETTINGS, ...COPILOT_DROP, "PREFIX", "DESTDIR"]);

/**
 * The global modules folder `npm root -g` reports in a scratch home, for
 * finding an installed Copilot binary: npm runs in a launch of a run folder of
 * its own (scripts/isolated-launch.mjs), its home, application data and npm
 * cache there, and none of {@link NPM_LOOKUP_DROP}, so it reads no account
 * configuration and writes nothing outside the run folder, which is removed
 * afterwards. Not the
 * account's real prefix: stop-prevent-probe.mjs uses npmGlobalModules for that,
 * to recognise and refuse the account's global install.
 *
 * @param {{ exec?: typeof execFileSync, parent?: string }} [options]
 * @returns {string}
 */
export function scratchNpmRoot({ exec = execFileSync, parent = tmpdir() } = {}) {
  const root = mkdtempSync(join(parent, "hkn-copilot-npm-root-"));
  try {
    const launch = caseLaunch({ scratch: root, caseRoot: join(root, "tmp"), drop: [...NPM_LOOKUP_DROP] });
    const work = join(root, "work");
    launchedEnvironment(launch, work);
    makeFolderInside(work, root);
    return String(
      exec("npm", ["root", "-g"], { cwd: work, env: launchedEnvironment(launch, work), encoding: "utf8", shell: true }),
    ).trim();
  } finally {
    removeRun(root);
  }
}
