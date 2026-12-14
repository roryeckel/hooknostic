// How every harness launch the repository makes is isolated: the drift
// driver's drives, the playback lanes, and the capture runners. One set of
// builders, so a launch cannot drift from another:
//
// - caseFolders() makes a case's own home, application data, temp, git and
//   XDG folders, and any harness-state folders, each checked to resolve inside
//   the case's root (junctions, links and 8.3 short names followed) before
//   anything is created;
// - isolatedEnvironment() removes, in every spelling a child reads (all of
//   them on Windows), credentials by name, shape and selector
//   (scripts/environment-names.mjs), the GIT_*, NODE_*, proxy, cloud-selector
//   and XDG_* families, other harnesses' and enclosing sessions' settings, and
//   each name the launch then sets itself;
// - assertLaunch() refuses a child whose working folder or environment is not
//   the case's own.
//
// Moved from .capture/codex-model-request/runner.mjs (#352), which re-exports
// its Codex-specific forms. Plain JavaScript with no side effects, so tests and
// runners load it without a build step.
import { Buffer } from "node:buffer";
import { execFileSync as childExecFileSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

import { CREDENTIAL_NAMES, CREDENTIAL_SELECTORS, CREDENTIAL_SHAPE, withoutNames } from "./environment-names.mjs";
import { removeHeldFolderSync } from "./remove-held-folder.mjs";

/** The variables that locate a home, application data, a temp folder, git's global config or an XDG base folder. */
export const HOME_NAMES = Object.freeze([
  "HOME",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "TEMP",
  "TMP",
  "TMPDIR",
  "GIT_CONFIG_GLOBAL",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "XDG_STATE_HOME",
]);

/**
 * Values every launch sets, not paths. NODE_V8_COVERAGE is set empty, never left
 * out: Node copies its parent's value into a child whose environment lacks
 * that exact key, and an empty value turns coverage off. GIT_CONFIG_NOSYSTEM
 * keeps git from reading the machine's system config.
 */
export const REQUIRED_VALUES = Object.freeze({ NODE_V8_COVERAGE: "", GIT_CONFIG_NOSYSTEM: "1" });

/**
 * Credentials: every name environment-names.mjs lists or shapes as one, and
 * every selector that locates one. Removed before anything is kept: no prefix
 * keeps a credential.
 */
export const CREDENTIALS = Object.freeze([
  ...CREDENTIAL_NAMES,
  CREDENTIAL_SHAPE,
  /ACCESS_KEY/i,
  ...CREDENTIAL_SELECTORS,
]);

/**
 * Inherited families that would steer a child away from the case, removed with
 * no exception; a launch sets its own GIT_CONFIG_*, NODE_V8_COVERAGE and XDG
 * base folders afterwards.
 *
 * - GIT_*: git's own settings, from config locations to the repository it works on.
 * - NODE_*: NODE_OPTIONS can preload code into every Node child, the hooks included.
 * - Proxies, in any letter case: curl-style tools read the lower-case names, others the upper-case ones.
 * - Cloud credential selectors and provider settings: AWS_*, GOOGLE_CLOUD_*,
 *   CLOUDSDK_*, AZURE_*, OTEL_* (Codex 0.175.0's binary names them).
 * - XDG_*: every base folder and the runtime folder.
 * - Any name holding OPENCODE, in any case: the rule the v2 drive and its
 *   effect drives used before this module (/API_KEY|...|OPENCODE/), which also
 *   covers an OpenCode host's own names (OPENCODE, OPENCODE_PID, OPENCODE2_*)
 *   and the repository's HKN_OPENCODE_BINARY, which no harness child reads. A
 *   launch sets the OpenCode names it means to afterwards. OPENCHAMBER, the
 *   host that starts OpenCode sessions, likewise (session-get's own strip).
 * - GOOGLE_APPLICATION_*: the credentials file and the rest of that prefix, as
 *   claude-hook-surface's own strip removed it.
 */
export const INHERITED_FAMILIES = Object.freeze([
  /^GIT_/i,
  /^NODE_/i,
  /^(?:http|https|all|no|ftp)_proxy$/i,
  /^AWS_/i,
  /^GOOGLE_APPLICATION_/i,
  /^GOOGLE_CLOUD_/i,
  /^CLOUDSDK_/i,
  /^AZURE_/i,
  /^OTEL_/i,
  /^XDG_/i,
  /OPENCODE/i,
  /OPENCHAMBER/i,
]);

/**
 * Inherited settings no harness launch should carry: every harness's own
 * configuration, an enclosing agent session's markers, and the hosts that
 * start sessions (OpenCode, OpenChamber). A launch sets the ones it means to
 * afterwards.
 */
export const HARNESS_FAMILIES = Object.freeze([
  /^COPILOT_/i,
  /^ANTHROPIC_/i,
  /^CLAUDE/i,
  /^OPENAI_/i,
  /^OPENROUTER_/i,
  /^PI_/i,
  /^CODEX_/i,
  /^AI_AGENT$/i,
  /^TRACEPARENT$/i,
  /^HARNESS_LLM_/i,
]);

/** The repository's own settings, kept where a {@link HARNESS_FAMILIES} pattern matches them, never past {@link CREDENTIALS} or {@link RECORD_LOCATIONS}. */
export const KEPT = Object.freeze([/^(?:HKN|HOOKNOSTIC)_/i]);

/**
 * The repository's own names that say where a run records: a launch owns its
 * record folder, so an inherited one never passes through. A playback drive or
 * capture started from inside another one's run would otherwise write its
 * records into that run's folder (HKN_CAPTURE_ROOT names the drive's
 * recording folder, HKN_PLAYBACK_ARTIFACT_DIR the lane's artifacts and
 * HKN_CAPTURE_DIR a tee's).
 */
export const RECORD_LOCATIONS = Object.freeze([
  "HKN_CAPTURE_DIR",
  "HKN_CAPTURE_ROOT",
  "HKN_PLAYBACK_ARTIFACT_DIR",
  // opencode-v2-plugin-throw's raw output folder.
  "HKN_RAW_DIR",
]);

/**
 * Throws unless `path` resolves, junctions, links and short names followed,
 * strictly inside `root`. Call it before creating anything there.
 *
 * @param {string} path
 * @param {string} root
 */
export function assertInside(path, root) {
  if (typeof root !== "string" || root === "") throw new Error("a scratch folder is required");
  if (!insideCanonical(path, root)) throw new Error(`${path} is not inside the scratch folder ${root}`);
}

/** mkdirSync(path, recursive), refused unless `path` resolves inside `root` first. */
export function makeFolderInside(path, root) {
  assertInside(path, root);
  mkdirSync(path, { recursive: true });
}

/** writeFileSync, refused unless `path` resolves inside `root` first. */
export function writeFileInside(path, data, root, options) {
  assertInside(path, root);
  writeFileSync(path, data, options);
}

/**
 * A case's folders, each inside `root` and created there after all are checked:
 * a home (HOME, USERPROFILE, and AppData\Roaming and AppData\Local in it),
 * temp, the four XDG base folders, git's global config (an empty file), and
 * `own`, the harness-state folders a launch names (CODEX_HOME, COPILOT_HOME,
 * ...), with {@link REQUIRED_VALUES}. Pass the result as `extra` to
 * {@link isolatedEnvironment} and as `expected` to {@link assertLaunch}.
 *
 * @param {string} root an absolute folder inside `scratch`
 * @param {string} scratch the folder every destination must resolve inside
 * @param {Record<string, string>} [own] harness-state names and their folders
 * @returns {Record<string, string>}
 */
export function caseFolders(root, scratch, own = {}) {
  const home = join(root, "home");
  const xdg = join(root, "xdg");
  const folders = {
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(home, "AppData", "Roaming"),
    LOCALAPPDATA: join(home, "AppData", "Local"),
    // TEMP and TMP on Windows, TMPDIR on POSIX (os.tmpdir reads it there): all
    // three, so no platform's temporary folder is the account's.
    TEMP: join(root, "tmp"),
    TMP: join(root, "tmp"),
    TMPDIR: join(root, "tmp"),
    ...own,
    XDG_CONFIG_HOME: join(xdg, "config"),
    XDG_DATA_HOME: join(xdg, "data"),
    XDG_CACHE_HOME: join(xdg, "cache"),
    XDG_STATE_HOME: join(xdg, "state"),
  };
  const gitConfig = join(root, "gitconfig");
  // All of them first, then create: nothing is made if any one leads outside.
  for (const path of [root, ...Object.values(folders), gitConfig]) assertInside(path, scratch);
  for (const folder of [root, ...Object.values(folders)]) makeFolderInside(folder, scratch);
  writeFileInside(gitConfig, "", scratch, { flag: "a" });
  return { ...folders, GIT_CONFIG_GLOBAL: gitConfig, ...REQUIRED_VALUES };
}

/**
 * Where `path` really is: the canonical location of its nearest existing
 * ancestor (`realpathSync.native`, which follows junctions and symbolic links
 * and expands Windows 8.3 short names), then the segments that do not exist
 * yet. Refuses a relative path, one with a `..` segment, and an entry that
 * exists but does not resolve, such as a link whose target is gone.
 *
 * @param {string} path
 * @returns {string}
 */
export function canonicalPath(path) {
  if (!isAbsolute(path)) throw new Error(`${path} is not an absolute path`);
  if (path.split(/[\\/]+/).includes("..")) throw new Error(`${path} contains a .. segment`);
  let existing = resolve(path);
  const rest = [];
  for (;;) {
    try {
      lstatSync(existing);
      break;
    } catch (error) {
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
    }
    const parent = dirname(existing);
    if (parent === existing) break;
    rest.unshift(basename(existing));
    existing = parent;
  }
  return join(realpathSync.native(existing), ...rest);
}

/** Whether `path` is strictly inside `root`, comparing canonical locations. */
function insideCanonical(path, root) {
  const rest = relative(canonicalPath(root), canonicalPath(path));
  return rest !== "" && !rest.startsWith("..") && !isAbsolute(rest);
}

/** Whether `path` is `root` or inside it, comparing canonical locations. */
function atOrInsideCanonical(path, root) {
  const rest = relative(canonicalPath(root), canonicalPath(path));
  return rest === "" || (!rest.startsWith("..") && !isAbsolute(rest));
}

/**
 * Inherited settings of the package tools a step runs itself (npm, pnpm): a
 * launch for such a step drops them (`drop`) and sets back only what the step
 * needs, such as {@link npmCache}. Not removed from a harness's launch: what a
 * harness's own installs read is the harness's business.
 */
export const PACKAGE_TOOL_SETTINGS = Object.freeze([/^npm_config_/i, /^pnpm_/i, /^NPM_TOKEN$/i, /^COREPACK_/i]);

/**
 * npm's cache as the outer environment names it, for a package step that must
 * keep using it (the offline lanes install from it): an inherited
 * npm_config_cache in any spelling (CI's drift container sets one), otherwise
 * npm's own default, %LOCALAPPDATA%\npm-cache on Windows and ~/.npm elsewhere
 * (npm's config definitions). Resolved from `env`, so the launch's redirected
 * home does not move it; no npm process is started to ask.
 *
 * @param {Record<string, string | undefined>} env
 * @param {{ platform?: string, home?: string }} [options]
 */
export function npmCache(env, { platform = process.platform, home } = {}) {
  const spelled = Object.keys(env).find((name) => name.toUpperCase() === "NPM_CONFIG_CACHE");
  if (spelled !== undefined && env[spelled]) return env[spelled];
  // A setting is read as the platform reads it: in any spelling on Windows,
  // by its exact name elsewhere (a POSIX `Home` is not npm's HOME).
  const read = (name) => readSetting(env, name, platform);
  if (platform === "win32") {
    const local = read("LOCALAPPDATA") ?? join(read("USERPROFILE") ?? home ?? "", "AppData", "Local");
    return join(local, "npm-cache");
  }
  return join(read("HOME") ?? home ?? "", ".npm");
}

/** Whether `name` is one a launch removes when inherited: a credential, an inherited family, or another harness's setting. */
function removedWhenInherited(name, keep, drop = []) {
  if (drop.some((pattern) => (typeof pattern === "string" ? pattern === name.toUpperCase() : pattern.test(name))))
    return true;
  if (
    CREDENTIALS.some((pattern) => (typeof pattern === "string" ? pattern === name.toUpperCase() : pattern.test(name)))
  )
    return true;
  if (INHERITED_FAMILIES.some((pattern) => pattern.test(name))) return true;
  if (RECORD_LOCATIONS.includes(name.toUpperCase())) return true;
  return (
    HARNESS_FAMILIES.some((pattern) => pattern.test(name)) &&
    ![...KEPT, ...keep].some((pattern) =>
      typeof pattern === "string" ? pattern === name.toUpperCase() : pattern.test(name),
    )
  );
}

/**
 * `env` without credentials (by name, shape and selector), without the
 * {@link INHERITED_FAMILIES}, without what {@link HARNESS_FAMILIES} matches
 * outside {@link KEPT} and `keep`, then with `extra`. The launch owns its
 * record folders, so no inherited {@link RECORD_LOCATIONS} name passes through,
 * and every name `extra` sets replaces each inherited spelling of it: on
 * Windows a child reading a name gets any spelling, so two would leave which
 * one it reads undefined.
 *
 * @param {Record<string, string | undefined>} env
 * @param {Record<string, string>} extra
 * @param {{ platform?: string, keep?: Iterable<string | RegExp>, drop?: (string | RegExp)[] }} [options]
 *   `keep`: inherited names a harness needs that a family would remove, such as
 *   Claude Code's CLAUDE_CODE_GIT_BASH_PATH; never a credential. `drop`: further
 *   inherited families this launch removes, such as {@link PACKAGE_TOOL_SETTINGS}.
 * @returns {Record<string, string | undefined>}
 */
export function isolatedEnvironment(env, extra, { platform = process.platform, keep = [], drop = [] } = {}) {
  const scrubbed = withoutNames(env, anyCase([...CREDENTIALS, ...INHERITED_FAMILIES, ...drop]), { platform });
  const kept = withoutNames(scrubbed, HARNESS_FAMILIES, { except: anyCase([...KEPT, ...keep]), platform });
  return { ...withoutNames(kept, anyCase([...RECORD_LOCATIONS, ...Object.keys(extra)]), { platform }), ...extra };
}

/**
 * `names` with each string matched in any letter case, on every platform. A
 * POSIX child reads only the exact name, but the launch's own check
 * (removedWhenInherited) refuses a removed name in any spelling: a host's
 * `Hkn_Capture_Dir` on Linux would otherwise be kept and then refused. Every
 * RegExp family here is already case-insensitive.
 *
 * @param {Iterable<string | RegExp>} names
 */
function anyCase(names) {
  return [...names].map((name) =>
    typeof name === "string" ? new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "i") : name,
  );
}

/**
 * Throws unless `env` carries exactly the case's own values: each name in
 * `expected` set once, in that spelling, to that value (on Windows a child
 * reads any spelling, so a second one could point anywhere), nothing a launch
 * removes inherited, and every name in `names` resolving, junctions and short
 * names followed, inside one of `roots`.
 *
 * @param {Record<string, string | undefined>} env
 * @param {string} scratch the case's root
 * @param {Record<string, string>} expected what the launch set ({@link caseFolders} and the harness's own)
 * @param {{ names?: readonly string[], roots?: readonly string[], keep?: Iterable<string | RegExp> }} [options]
 *   `names`: the location names to check, {@link HOME_NAMES} by default;
 *   `roots`: where they may be, `[scratch]` by default (a prepared home, or a
 *   config home in the project, adds its own folder).
 */
export function assertIsolated(
  env,
  scratch,
  expected,
  { names = HOME_NAMES, roots = [scratch], keep = [], drop = [] } = {},
) {
  if (expected === null || typeof expected !== "object")
    throw new Error("assertIsolated needs the case's expected values");
  for (const name of names) {
    if (typeof expected[name] !== "string") throw new Error(`the expected values name no ${name}`);
  }
  for (const [name, value] of Object.entries(REQUIRED_VALUES)) {
    if (expected[name] !== value) throw new Error(`the expected values must set ${name}=${JSON.stringify(value)}`);
  }
  // Nothing inherited that a launch removes, in any spelling, other than the
  // names the case sets itself.
  const own = new Set(Object.keys(expected).map((name) => name.toUpperCase()));
  for (const name of Object.keys(env)) {
    if (own.has(name.toUpperCase())) continue;
    if (removedWhenInherited(name, keep, drop))
      throw new Error(`${name} is inherited from a family the runner removes`);
  }
  for (const [name, value] of Object.entries(expected)) {
    const spellings = Object.keys(env).filter((key) => key.toUpperCase() === name.toUpperCase());
    if (spellings.length !== 1 || spellings[0] !== name) {
      throw new Error(`${name} must be set once, as ${name}: found ${JSON.stringify(spellings)}`);
    }
    if (env[name] !== value) throw new Error(`${name}=${env[name]} is not this case's ${JSON.stringify(value)}`);
  }
  // Strictly inside the case's root, or at or inside a folder the launch
  // declares as its own (a lane's project, which Pi takes as its home).
  for (const name of names) {
    if (
      !roots.some((root, index) =>
        index === 0 && root === scratch ? insideCanonical(env[name], root) : atOrInsideCanonical(env[name], root),
      )
    ) {
      throw new Error(`${name}=${env[name]} is not inside the scratch folder ${roots.join(" or ")}`);
    }
  }
}

/**
 * Throws unless a child may start: it has a working folder, the case's own by
 * canonical location (strictly inside `scratch`, or `workRoot` itself or inside
 * it where the launch names one, such as a lane's project folder), and `env`
 * passes {@link assertIsolated}. A child with no working folder would inherit
 * the runner's, which is the checkout.
 *
 * @param {{ cwd?: string, env: Record<string, string | undefined>, scratch: string, expected: Record<string, string>,
 *   workRoot?: string, names?: readonly string[], roots?: readonly string[], keep?: Iterable<string | RegExp> }} launch
 */
export function assertLaunch({ cwd, env, scratch, expected, workRoot, names, roots, keep, drop }) {
  if (typeof cwd !== "string" || cwd === "")
    throw new Error("a child needs a working folder inside the scratch folder");
  const ownFolder = workRoot === undefined ? insideCanonical(cwd, scratch) : atOrInsideCanonical(cwd, workRoot);
  if (!ownFolder) throw new Error(`working folder ${cwd} is not inside the scratch folder ${workRoot ?? scratch}`);
  assertIsolated(env, scratch, expected, { names, roots, keep, drop });
}

/**
 * One launch's isolation, for the lanes, the drift driver and the capture
 * runners alike: {@link caseFolders} in `caseRoot` (strictly inside `scratch`,
 * every destination checked before anything is made), `own` harness-state
 * folders named relative to `caseRoot`, `set` values (a prepared state folder,
 * a home a harness must keep elsewhere), HOMEDRIVE and HOMEPATH naming the
 * home on Windows, the location names to check (every home name, every `own`
 * name and every absolute `set` value), where they may be (`scratch`, then
 * `roots`), and the inherited names it keeps (`keep`, never a credential).
 *
 * @param {{ scratch: string, caseRoot: string, own?: Record<string, string>, set?: Record<string, string>,
 *   roots?: string[], keep?: (string | RegExp)[], drop?: (string | RegExp)[], platform?: string }} options
 *   `drop`: further inherited families the launch removes and checks
 *   ({@link PACKAGE_TOOL_SETTINGS} for a package step).
 */
export function caseLaunch({
  scratch,
  caseRoot,
  own = {},
  set = {},
  roots = [],
  keep = [],
  drop = [],
  platform = process.platform,
}) {
  const ownFolders = Object.fromEntries(Object.entries(own).map(([name, folder]) => [name, join(caseRoot, folder)]));
  const merged = { ...caseFolders(caseRoot, scratch, ownFolders), ...set };
  const home = merged.HOME;
  const values = {
    ...merged,
    ...(platform === "win32" ? { HOMEDRIVE: home.slice(0, 2), HOMEPATH: home.slice(2) } : {}),
  };
  const names = [
    ...new Set([...HOME_NAMES, ...Object.keys(own), ...Object.keys(set).filter((name) => isAbsolute(set[name]))]),
  ];
  return { scratch, caseRoot, values, names, roots: [scratch, ...roots], keep, drop, platform };
}

/**
 * The environment a child of `launch` ({@link caseLaunch}) gets from `env`:
 * {@link isolatedEnvironment} with the launch's values and `extra` (a name
 * whose value is undefined is left out), and what the child must then see.
 *
 * @returns {{ env: Record<string, string | undefined>, expected: Record<string, string> }}
 */
export function caseEnvironment(launch, extra = {}, env = process.env) {
  const set = Object.fromEntries(Object.entries(extra).filter((entry) => entry[1] !== undefined));
  const expected = { ...launch.values, ...set };
  return {
    env: isolatedEnvironment(env, expected, { platform: launch.platform, keep: launch.keep, drop: launch.drop ?? [] }),
    expected,
  };
}

/**
 * Throws unless a child of `launch` may start in `cwd` with `env`: its working
 * folder is inside the launch's scratch folder, or `workRoot` itself or inside
 * it where the caller names one, and its environment is exactly the launch's
 * ({@link assertLaunch}).
 */
export function assertCaseLaunch(launch, cwd, env, expected, workRoot) {
  assertLaunch({
    cwd,
    env,
    scratch: launch.scratch,
    expected,
    workRoot,
    names: launch.names,
    roots: launch.roots,
    keep: launch.keep,
    drop: launch.drop ?? [],
  });
}

/**
 * The environment one start of a child of `launch` ({@link caseLaunch}) gets
 * in `cwd`: {@link caseEnvironment} from `env` with `extra`, refused unless
 * {@link assertCaseLaunch} passes for `cwd` (inside the launch's scratch
 * folder, or `workRoot` itself or inside it). A runner calls this at each
 * start, its `--version` and `git init` included, and passes `cwd` as the
 * start's working folder.
 *
 * @param {ReturnType<typeof caseLaunch>} launch
 * @param {string} cwd
 * @param {Record<string, string | undefined>} [extra]
 * @param {Record<string, string | undefined>} [env]
 * @param {string} [workRoot]
 */
export function launchedEnvironment(launch, cwd, extra = {}, env = process.env, workRoot) {
  const built = caseEnvironment(launch, extra, env);
  assertCaseLaunch(launch, cwd, built.env, built.expected, workRoot);
  return built.env;
}

/** The account's profile folder as the OS names it, whatever HOME or USERPROFILE say. */
export function accountProfile() {
  try {
    return userInfo().homedir;
  } catch {
    return homedir();
  }
}

/** What OpenCode 2.x reads in every ancestor as project configuration (ConfigDiscovery.discover, 2.0.17). */
const OPENCODE_V2_PROJECT_NAMES = Object.freeze([".claude", ".agents", ".opencode", "opencode.json", "opencode.jsonc"]);

/**
 * `path`'s real location and each of its ancestors, nearest first, junctions,
 * links and short names followed (canonicalPath): a session folder reached
 * through a junction or a linked temp folder walks the real tree. `top`, for
 * tests, stands for the filesystem root.
 */
function realAncestors(path, top) {
  const stop = top === undefined ? undefined : canonicalPath(top);
  const chain = [];
  for (let dir = canonicalPath(path); ; dir = dirname(dir)) {
    chain.push(dir);
    if (dir === stop || dirname(dir) === dir) return chain;
  }
}

/**
 * What a launch cannot redirect with environment variables, for `harness`
 * run in `project` (docs/testing.md, "What a launch cannot redirect"): the
 * lines a drive prints so its own output says it ran with that limit, or
 * undefined. Each fires only when the folders it names exist; nothing refuses
 * or skips such a run. The project's own folders are the drive's and count
 * for none.
 *
 * - "codex": on Windows Codex reads `.agents/skills` from the account's
 *   profile folder whatever HOME says (found on #351 and #352).
 * - "opencode-v1": OpenCode 1.18.18 reads every `.opencode` folder from the
 *   project up to its worktree's root, its own or an enclosing repository's,
 *   and up to the filesystem root when there is none (ConfigPaths.directories,
 *   read from the 1.18.18 binary), and installs @opencode-ai/plugin into each.
 * - "opencode-v2": OpenCode 2.0.17 reads `.claude`, `.agents`, `.opencode` and
 *   `opencode.json(c)` in every ancestor of the session's folder as project
 *   configuration, with no stop (ConfigDiscovery.discover, read from the 2.0.17
 *   binary, not captured).
 * - "opencode": a build of either family, so both checks.
 *
 * @param {string} harness
 * @param {string} [project]
 * @param {{ platform?: string, profile?: string, top?: string }} [options]
 * @returns {string | undefined}
 */
export function profileReadLimit(
  harness,
  project,
  { platform = process.platform, profile = accountProfile(), top } = {},
) {
  const lines = [];
  if (harness === "codex" && platform === "win32") {
    const skills = join(profile, ".agents", "skills");
    if (existsSync(skills)) {
      lines.push(
        `limit: on Windows Codex reads ${skills} from the account's profile whatever HOME says; this run could read the skills there`,
      );
    }
  }
  if (project !== undefined && (harness === "opencode-v1" || harness === "opencode")) {
    const chain = realAncestors(project, top);
    const root = chain.findIndex((dir) => existsSync(join(dir, ".git")));
    const walked = (root === -1 ? chain : chain.slice(0, root + 1)).slice(1);
    const found = walked.map((dir) => join(dir, ".opencode")).filter((path) => existsSync(path));
    if (found.length > 0) {
      lines.push(
        `limit: OpenCode 1.x reads every .opencode folder from ${project} up to ${root === -1 ? "the filesystem root (no worktree)" : `its worktree's root ${chain[root]}`}, and installs into each; this run could read ${found.join(", ")}`,
      );
    }
  }
  if (project !== undefined && (harness === "opencode-v2" || harness === "opencode")) {
    const found = realAncestors(project, top)
      .slice(1)
      .flatMap((dir) => OPENCODE_V2_PROJECT_NAMES.map((name) => join(dir, name)))
      .filter((path) => existsSync(path));
    if (found.length > 0) {
      lines.push(
        `limit: OpenCode 2.x reads .claude, .agents, .opencode and opencode.json(c) in every folder above ${project} as project configuration (read from the 2.0.17 binary, not captured); this run could read ${found.join(", ")}`,
      );
    }
  }
  return lines.length > 0 ? lines.join("\n") : undefined;
}

/**
 * Prints profileReadLimit's lines for a session about to start in `project`,
 * so the run's own output says it ran with that limit. Returns them.
 *
 * @param {string} harness
 * @param {string} project
 * @param {(line: string) => void} [print]
 */
export function reportProfileLimit(harness, project, print = (line) => console.log(line)) {
  const limit = profileReadLimit(harness, project);
  if (limit !== undefined) for (const line of limit.split("\n")) print(`[launch] ${line}`);
  return limit;
}

/** The first bytes of a native executable: PE (MZ), ELF, and Mach-O (thin and fat, either byte order). */
const NATIVE_MAGIC = Object.freeze([
  [0x4d, 0x5a],
  [0x7f, 0x45, 0x4c, 0x46],
  [0xfe, 0xed, 0xfa, 0xce],
  [0xfe, 0xed, 0xfa, 0xcf],
  [0xce, 0xfa, 0xed, 0xfe],
  [0xcf, 0xfa, 0xed, 0xfe],
  [0xca, 0xfe, 0xba, 0xbe],
]);

/**
 * Throws unless `binary` is a native executable inside the scratch install
 * `prefix` names, the folder a caller passed to `npm install --prefix`. The
 * rule is an allow-list: the binary's canonical location (links, junctions and
 * short names followed, canonicalPath) must lie inside the canonical
 * `<prefix>/node_modules`, and its first bytes must be a native executable's
 * (PE, ELF or Mach-O). A link from the prefix into another install resolves
 * to that install and is refused; a launcher script (an npm `.cmd`, `.ps1` or
 * shell shim), which could start any install, is refused for not being native.
 * Where the prefix sits does not matter, so a scratch install under a folder
 * that also holds a launcher passes. Two more conditions, each by canonical
 * location: `<prefix>/node_modules` must resolve inside the prefix (a junction
 * or link to another tree is refused), and it must not be, lie inside or
 * contain `globalModules`, the account's global npm modules folder
 * ({@link npmGlobalModules}), so the global prefix passed as `--prefix` is
 * refused. A drive that must never run the account's install calls this
 * before it starts `binary` for the first time, `--version` included.
 *
 * @param {string} binary
 * @param {string} prefix
 * @param {string} globalModules
 */
export function assertScratchInstall(binary, prefix, globalModules) {
  for (const [what, path] of [
    ["binary", binary],
    ["install prefix", prefix],
  ]) {
    if (typeof path !== "string" || !isAbsolute(path)) throw new Error(`the ${what} ${path} is not an absolute path`);
    if (!existsSync(path)) throw new Error(`the ${what} ${path} does not exist`);
  }
  if (typeof globalModules !== "string" || !isAbsolute(globalModules))
    throw new Error(`the global modules folder ${globalModules} is not an absolute path (npmGlobalModules)`);
  const modules = join(prefix, "node_modules");
  if (!existsSync(modules)) throw new Error(`${prefix} holds no node_modules: not an npm install --prefix folder`);
  // The prefix's own node_modules, by where it really is: a junction or link
  // that leads out of the prefix (into the global tree or any other) is refused.
  const realModules = canonicalPath(modules);
  if (!insideCanonical(realModules, prefix)) {
    throw new Error(
      `${modules} resolves to ${realModules}, outside the install prefix ${prefix}: not a scratch install`,
    );
  }
  // The account's global modules folder is never a scratch install, wherever
  // --prefix points (the global prefix itself, or a folder inside that tree).
  if (atOrInsideCanonical(realModules, globalModules) || atOrInsideCanonical(globalModules, realModules)) {
    throw new Error(`${modules} is the account's global npm modules folder ${globalModules}, or shares its tree`);
  }
  const real = canonicalPath(binary);
  if (!insideCanonical(real, modules)) {
    throw new Error(
      `${binary} resolves to ${real}, outside the install prefix ${prefix}: only a build installed there with ` +
        `npm install --prefix ${prefix} is run`,
    );
  }
  const head = Buffer.alloc(4);
  const fd = openSync(real, "r");
  let read;
  try {
    read = readSync(fd, head, 0, 4, 0);
  } finally {
    closeSync(fd);
  }
  const native = NATIVE_MAGIC.some(
    (magic) => magic.length <= read && magic.every((byte, index) => head[index] === byte),
  );
  if (!native) throw new Error(`${real} is not a native executable (a launcher script can start any install)`);
}

/**
 * The names npm reads to find the account's global prefix: the home folders
 * (on Windows the default prefix is %APPDATA%\npm, and ~/.npmrc may set
 * another), and the npm settings that move the prefix or its config files.
 */
const NPM_PREFIX_NAMES = Object.freeze([
  /^HOME$/i,
  /^USERPROFILE$/i,
  /^APPDATA$/i,
  /^LOCALAPPDATA$/i,
  /^HOMEDRIVE$/i,
  /^HOMEPATH$/i,
  /^PREFIX$/i,
  /^npm_config_(?:prefix|userconfig|globalconfig)$/i,
]);

/**
 * The account's global npm modules folder, as `npm root -g` reports it. npm
 * runs as `node <npm-cli.js> root -g`, the npm bundled beside `node` (no
 * shell, no `npm.cmd`), from {@link toolFolder}. The environment is
 * {@link toolEnvironment} plus only {@link NPM_PREFIX_NAMES} from `env`, with
 * npm's cache and log folder in the tool folder and its update notifier off.
 * This is not the scratch environment: a scratch home would change the answer,
 * because npm derives the global prefix from the account's home and npmrc.
 * Nothing is printed. Throws when npm cannot be found or reports no absolute
 * folder, so a caller refuses rather than proceeds without the check.
 *
 * @param {{ env?: Record<string, string | undefined>, node?: string, exec?: typeof import("node:child_process").execFileSync }} [options]
 * @returns {string}
 */
export function npmGlobalModules({ env = process.env, node = process.execPath, exec = childExecFileSync } = {}) {
  const cli = [
    join(dirname(node), "node_modules", "npm", "bin", "npm-cli.js"),
    join(dirname(node), "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
  ].find((candidate) => existsSync(candidate));
  if (cli === undefined) throw new Error(`no npm-cli.js beside ${node}: cannot find the global npm modules folder`);
  const lookup = { ...toolEnvironment(env) };
  for (const [name, value] of Object.entries(env)) {
    if (value !== undefined && NPM_PREFIX_NAMES.some((pattern) => pattern.test(name))) lookup[name] = value;
  }
  // npm may write debug logs to its cache and prune old ones there: give it a
  // cache and a log folder of its own in the tool folder, and no update check,
  // so the lookup writes nothing in the account's npm cache. The environment
  // beats any npmrc setting of these; the home and prefix names stay real.
  const cache = join(toolFolder(), "npm-root-cache");
  const logs = join(toolFolder(), "npm-root-logs");
  mkdirSync(cache, { recursive: true });
  mkdirSync(logs, { recursive: true });
  Object.assign(lookup, {
    npm_config_cache: cache,
    npm_config_logs_dir: logs,
    npm_config_update_notifier: "false",
  });
  const root = String(
    exec(node, [resolve(cli), "root", "-g"], { cwd: toolFolder(), env: lookup, encoding: "utf8", shell: false }),
  ).trim();
  if (!isAbsolute(root)) throw new Error(`npm root -g reported no absolute folder: ${JSON.stringify(root)}`);
  return root;
}

/** What a system tool (where, which, reg, taskkill, tar) needs of the environment to find and run programs. */
const TOOL_NAMES = Object.freeze(["PATH", "PATHEXT", "SYSTEMROOT", "WINDIR", "COMSPEC", "SYSTEMDRIVE"]);

/**
 * The environment for a lookup or process-control tool a runner starts itself
 * (`where`/`which`, `reg query`, `taskkill`, `tar`): only TOOL_NAMES from
 * `env`, in the spelling `env` has, and NODE_V8_COVERAGE empty. No credential,
 * harness or host setting, git, Node or proxy variable reaches it.
 *
 * @param {Record<string, string | undefined>} [env]
 */
export function toolEnvironment(env = process.env) {
  const kept = Object.entries(env).filter(
    ([name, value]) => value !== undefined && TOOL_NAMES.includes(name.toUpperCase()),
  );
  return { ...Object.fromEntries(kept), ...REQUIRED_VALUES };
}

let toolScratch;

/**
 * A scratch working folder for such a tool, never the checkout or the folder
 * a runner started in: one per process, made on first use under the system
 * temporary folder and removed when the process exits.
 */
export function toolFolder() {
  if (toolScratch === undefined) {
    toolScratch = mkdtempSync(join(tmpdir(), "hkn-tool-"));
    process.once("exit", releaseToolFolderAtExit);
  }
  return toolScratch;
}

/**
 * Removes this process's tool folder now, if it has one; the next toolFolder()
 * makes a new one. A process that is ended without an `exit` event (a test
 * runner's worker is) never runs the handler toolFolder registers, so the test
 * setup (scripts/vitest-tool-folder.mjs) calls this after each test file.
 * A folder Windows still holds is retried for about five seconds
 * (removeHeldFolderSync); then the error thrown names it.
 */
export function releaseToolFolder() {
  if (toolScratch === undefined) return;
  removeHeldFolderSync(toolScratch, { attempts: 25 });
  toolScratch = undefined;
}

/**
 * releaseToolFolder for an `exit` listener, where a throw would replace the
 * exit code: a folder that could not be removed is named on stderr instead.
 */
export function releaseToolFolderAtExit() {
  try {
    releaseToolFolder();
  } catch (error) {
    process.stderr.write(`hooknostic: ${error.message}; it is left in the temporary folder\n`);
  }
}

/**
 * The settings a caller hands a runner it starts (a capture runner, drive.mjs),
 * by exact name, when it has them: the lane and the harness build it selects,
 * the selected binary, the network mode, and the ripgrep cache; and, under the
 * test runner, the live stand-in run and a case's real-harness grant, which the
 * runner's launch check reads (scripts/harness-launch.mjs).
 */
export const RUNNER_SETTINGS = Object.freeze([
  "HOOKNOSTIC_PLAYBACK",
  "HOOKNOSTIC_PLAYBACK_VERSION",
  "HOOKNOSTIC_PLAYBACK_NETWORK",
  "HKN_OPENCODE_BINARY",
  "HKN_RIPGREP_DIR",
  "HKN_STAND_IN_RUN",
  "HKN_REAL_HARNESS",
]);

/**
 * The environment of a runner process (a capture runner or drive.mjs), built
 * before it starts: `env` scrubbed as a launch scrubs it ({@link isolatedEnvironment}:
 * no credential, NODE_*, GIT_*, proxy, harness or host setting, or record
 * location), less every inherited HKN_*, HOOKNOSTIC_*, npm, pnpm and Corepack
 * setting. Then, explicitly: {@link RUNNER_SETTINGS} and `pass` from `env`,
 * npm's cache folder (npmCache, as the outer environment names it), and `set` (the output locations
 * the caller owns, and anything else it means). A host NODE_OPTIONS preload
 * therefore never runs in the runner, and no inherited record folder
 * (HKN_RAW_DIR among them) reaches it.
 *
 * @param {Record<string, string | undefined>} env
 * @param {{ set?: Record<string, string>, pass?: string[], platform?: string }} [options]
 */
/**
 * The value of `name` in `env` as a child on `platform` reads it: any spelling
 * on Windows, the exact name elsewhere (a POSIX child never reads another
 * spelling). Undefined when there is none.
 *
 * @param {Record<string, string | undefined>} env
 * @param {string} name
 * @param {string} [platform]
 */
export function readSetting(env, name, platform = process.platform) {
  const spelled = Object.keys(env).find((key) =>
    platform === "win32" ? key.toUpperCase() === name.toUpperCase() : key === name,
  );
  return spelled === undefined ? undefined : env[spelled];
}

export function runnerEnvironment(env = process.env, { set = {}, pass = [], platform = process.platform } = {}) {
  const read = (name) => {
    const spelled = Object.keys(env).find((key) =>
      platform === "win32" ? key.toUpperCase() === name.toUpperCase() : key === name,
    );
    return spelled === undefined ? undefined : env[spelled];
  };
  const handed = { npm_config_cache: npmCache(env, { platform }) };
  for (const name of [...RUNNER_SETTINGS, ...pass]) {
    const value = read(name);
    if (value !== undefined && value !== "") handed[name] = value;
  }
  const scrubbed = isolatedEnvironment(
    env,
    {},
    {
      platform,
      drop: [...PACKAGE_TOOL_SETTINGS, /^HKN_/i, /^HOOKNOSTIC_/i],
    },
  );
  const values = { ...handed, ...set, ...REQUIRED_VALUES };
  return { ...withoutNames(scrubbed, Object.keys(values), { platform }), ...values };
}
