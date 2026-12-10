// The environment the probes in this directory hand Claude Code, and where
// they run it. Kept apart from common.mjs, which loads the playback harness on
// import, so a test can check it alone
// (scripts/claude-hook-outputs-environment.test.mjs).
import { tmpdir } from "node:os";
import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

import { withoutClaudeSession, withoutNames } from "../../scripts/environment-names.mjs";

/**
 * Model credentials by family, so a provider's other variables go too. On
 * Windows a pattern ignores case (scripts/environment-names.mjs).
 */
const CREDENTIALS = /^(?:ANTHROPIC|OPENAI|OPENROUTER|AZURE_OPENAI|AWS|GOOGLE_APPLICATION|HARNESS_LLM)_/;

/**
 * The inherited environment minus model credentials, an enclosing Claude
 * session's variables (withoutClaudeSession: CLAUDECODE, AI_AGENT, TRACEPARENT
 * and every CLAUDE_* name but the Git Bash locator) and HKN_CAPTURE_DIR, which
 * no tee here reads: these probes own their runs and pass each tee its folder
 * as an argument (.capture/README.md). On Windows every spelling of a name
 * goes, since a child reads `Anthropic_Api_Key` as ANTHROPIC_API_KEY.
 *
 * @param {Record<string, string | undefined>} [env]
 * @param {{ platform?: string }} [options]
 */
export function cleanEnv(env = process.env, { platform = process.platform } = {}) {
  return withoutClaudeSession(withoutNames(env, [CREDENTIALS, "HKN_CAPTURE_DIR"], { platform }), { platform });
}

/**
 * `base` with `values` set, every other spelling of a name in `values` gone
 * first, so on Windows a child cannot read an inherited `Disable_Telemetry`
 * in place of the DISABLE_TELEMETRY set here.
 *
 * @param {Record<string, string | undefined>} base
 * @param {Record<string, string>} values
 * @param {{ platform?: string }} [options]
 */
export function withValues(base, values, { platform = process.platform } = {}) {
  return { ...withoutNames(base, Object.keys(values), { platform }), ...values };
}

/**
 * The variables that name a home, its application data, a temporary folder
 * or Claude Code's config, every one of which Claude Code, Node, Git or a hook
 * may read or write under. On Windows HOMEDRIVE and HOMEPATH name the home
 * too, as one path together (assertIsolatedEnvironment checks them).
 */
export const HOME_NAMES = ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP", "TMPDIR", "CLAUDE_CONFIG_DIR"];

/**
 * A home for one runner invocation, inside `root`, laid out as Windows lays
 * one out: each of HOME_NAMES pointing inside it, Claude Code's config dir
 * beside it, and on Windows HOMEDRIVE and HOMEPATH naming the same home. The
 * caller creates the folders (createLauncher, launch.mjs, does).
 *
 * @param {string} root an absolute folder inside the scratch folder
 * @param {{ platform?: string }} [options]
 * @returns {Record<string, string>}
 */
export function isolatedHome(root, { platform = process.platform } = {}) {
  const home = join(root, "home");
  const local = join(home, "AppData", "Local");
  const temp = join(local, "Temp");
  const drive = platform === "win32" ? /^[A-Za-z]:/.exec(home)?.[0] : undefined;
  return {
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(home, "AppData", "Roaming"),
    LOCALAPPDATA: local,
    TEMP: temp,
    TMP: temp,
    TMPDIR: temp,
    CLAUDE_CONFIG_DIR: join(root, "claude-config"),
    ...(drive === undefined ? {} : { HOMEDRIVE: drive, HOMEPATH: home.slice(drive.length) }),
  };
}

/**
 * Variables that send a lookup somewhere other than the home: Git's global
 * config file, and the XDG base folders Git, Node tools and Claude Code may
 * read or write under. Unset, each derives from HOME. A launcher removes the
 * inherited ones; one a child is given must be inside the scratch folder.
 */
export const REDIRECT_NAMES = ["XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME"];

/**
 * Every Git override (GIT_DIR, GIT_WORK_TREE, GIT_INDEX_FILE, GIT_CONFIG_*,
 * GIT_ASKPASS and the rest) names a repository, config or program somewhere
 * the runner did not choose. A launcher removes the whole inherited family
 * (any spelling on Windows) and sets only GIT_CHILD_ENV, which keeps Git from
 * reading the installation's system-level config: with the global config
 * looked up in the scratch home, `git init` then reads no config outside the
 * scratch folder.
 */
export const GIT_FAMILY = /^GIT_/;
export const GIT_CHILD_ENV = { GIT_CONFIG_NOSYSTEM: "1" };

/** The one value a child reads for `name`, in any spelling on Windows; throws on none or several. */
function readOnce(env, name, fold) {
  const spellings = Object.keys(env).filter((key) => fold(key) === fold(name));
  if (spellings.length !== 1) throw new Error(`${name} must be set once, found ${spellings.length} spellings`);
  return env[spellings[0]];
}

/**
 * Where `path` is on disk: its real path, with every link (a junction, a
 * symlink) and every 8.3 short name resolved (realpathSync.native, as the
 * redaction code resolves homes). For a path that does not exist yet, its
 * nearest existing ancestor's real path with the rest appended: nothing below
 * that ancestor exists, so nothing there can lead elsewhere yet.
 *
 * @param {string} path
 * @param {{ realpath?: (path: string) => string }} [options]
 */
export function realLocation(path, { realpath = realpathSync.native } = {}) {
  const rest = [];
  let at = resolve(path);
  for (;;) {
    try {
      return join(realpath(at), ...rest);
    } catch (error) {
      if (error?.code !== "ENOENT" && error?.code !== "ENOTDIR") throw error;
      const parent = dirname(at);
      if (parent === at) return resolve(path);
      rest.unshift(basename(at));
      at = parent;
    }
  }
}

/**
 * Throws unless `value`, named `name`, is an absolute path strictly inside
 * `scratch`, comparing where both are on disk (realLocation), ignoring case on
 * Windows: a link inside the scratch folder that leads out of it is outside.
 */
function inside(value, name, scratch, fold) {
  if (value === undefined || !isAbsolute(value)) throw new Error(`${name} must be an absolute path, not ${value}`);
  const from = relative(fold(realLocation(scratch)), fold(realLocation(value)));
  if (from === "" || from.startsWith("..") || isAbsolute(from)) {
    throw new Error(`${name} points outside the scratch folder: ${value}`);
  }
}

/**
 * Throws unless `path`, described as `label`, is strictly inside `scratch`
 * on disk (realLocation; case ignored on Windows), such as a child's working
 * folder.
 *
 * @param {string} path
 * @param {string} label
 * @param {string} scratch
 * @param {{ platform?: string }} [options]
 */
export function assertPathInside(path, label, scratch, { platform = process.platform } = {}) {
  inside(path, label, scratch, platform === "win32" ? (text) => text.toLowerCase() : (text) => text);
}

/**
 * Throws unless every one of `names` is set in `env` to a folder inside
 * `scratch`, as a child reads it (on Windows any spelling, compared ignoring
 * case).
 *
 * @param {Record<string, string | undefined>} env
 * @param {string} scratch
 * @param {readonly string[]} [names]
 * @param {{ platform?: string }} [options]
 */
export function assertInsideScratch(env, scratch, names = HOME_NAMES, { platform = process.platform } = {}) {
  const fold = platform === "win32" ? (text) => text.toLowerCase() : (text) => text;
  for (const name of names) inside(readOnce(env, name, fold), name, scratch, fold);
}

/**
 * Throws unless `env`, the environment a child is about to start with, keeps
 * it inside `scratch`: every one of HOME_NAMES, and on Windows HOMEDRIVE plus
 * HOMEPATH read as one path. Every child a runner starts is checked with it
 * first (createLauncher), so an outside path stops the launch.
 *
 * @param {Record<string, string | undefined> | undefined} env
 * @param {string} scratch
 * @param {{ platform?: string }} [options]
 */
export function assertIsolatedEnvironment(env, scratch, { platform = process.platform } = {}) {
  if (env === null || typeof env !== "object") throw new Error("a child needs the environment its runner built");
  assertInsideScratch(env, scratch, HOME_NAMES, { platform });
  const fold = platform === "win32" ? (text) => text.toLowerCase() : (text) => text;
  for (const name of REDIRECT_NAMES) {
    if (Object.keys(env).some((key) => fold(key) === fold(name))) inside(readOnce(env, name, fold), name, scratch, fold);
  }
  const gitFamily = platform === "win32" ? new RegExp(GIT_FAMILY.source, "i") : GIT_FAMILY;
  for (const key of Object.keys(env).filter((name) => gitFamily.test(name))) {
    const allowed = Object.entries(GIT_CHILD_ENV).find(([name]) => fold(name) === fold(key));
    if (allowed === undefined || env[key] !== allowed[1]) {
      throw new Error(`${key} may not be set for a child: the launcher sets only ${Object.keys(GIT_CHILD_ENV).join(", ")} of Git's variables`);
    }
  }
  if (platform === "win32") {
    const fold = (text) => text.toLowerCase();
    const drive = readOnce(env, "HOMEDRIVE", fold);
    const path = readOnce(env, "HOMEPATH", fold);
    inside(`${drive ?? ""}${path ?? ""}`, "HOMEDRIVE and HOMEPATH", scratch, fold);
  }
}

/**
 * A runner's command line: `[--scratch <dir>] [case...]`, in any order.
 *
 * `--scratch` (or `--scratch=<dir>`) is consumed with its operand before any
 * argument is read as a case, so a scratch folder named like a case does not
 * select it. `scratch` is the folder each run's project, config dir and tee
 * records go in (.capture/README.md): the option, else HKN_PROBE_SCRATCH, else
 * the OS temp folder, resolved against this process's working folder, since
 * the harness and the tee run elsewhere and read it there. `cases` are the
 * named ones, or every one in `names` when none is named. Any other option and
 * any name not in `names` is refused rather than dropped, so a run never does
 * something other than what was asked.
 *
 * @param {readonly string[]} names the runner's cases, in run order
 * @param {readonly string[]} [argv]
 * @param {Record<string, string | undefined>} [env]
 * @returns {{ cases: string[], scratch: string }}
 */
export function runnerArgs(names, argv = process.argv.slice(2), env = process.env) {
  const cases = [];
  let scratch;
  const setScratch = (value) => {
    if (value === undefined || value === "" || value.startsWith("--")) throw new Error("--scratch needs a folder");
    if (scratch !== undefined) throw new Error("--scratch given twice");
    scratch = value;
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--scratch") {
      setScratch(argv[index + 1]);
      index += 1;
    } else if (arg.startsWith("--scratch=")) {
      setScratch(arg.slice("--scratch=".length));
    } else if (arg.startsWith("-")) {
      throw new Error(`unknown option ${arg}; usage: [--scratch <dir>] [case...]`);
    } else if (!names.includes(arg)) {
      throw new Error(`unknown case ${arg}; the cases are ${names.join(", ")}`);
    } else {
      cases.push(arg);
    }
  }
  return {
    cases: cases.length > 0 ? cases : [...names],
    scratch: resolve(scratch ?? env["HKN_PROBE_SCRATCH"] ?? tmpdir()),
  };
}
