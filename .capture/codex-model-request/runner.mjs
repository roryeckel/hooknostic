// What the Codex model-request and Stop-notice runners share
// (.capture/codex-model-request/drive.mjs, .capture/codex-stop-notice/drive.mjs):
// the environment they start Codex in, and their --scratch option
// (.capture/README.md). Plain JavaScript with no side effects, so a test can
// load it without starting Codex.
import { lstatSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

import { withoutNames } from "../../scripts/environment-names.mjs";

/**
 * The variables that locate a home, a temp folder or Codex's own state. A run
 * points every one into its scratch folder, so neither the real home nor
 * ~/.codex is read or written ({@link isolatedHome}, {@link assertIsolated}).
 */
export const ISOLATED_NAMES = [
  "HOME",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "TEMP",
  "TMP",
  "CODEX_HOME",
  "CODEX_SQLITE_HOME",
  "GIT_CONFIG_GLOBAL",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "XDG_STATE_HOME",
];

/**
 * Values every case sets, not paths. NODE_V8_COVERAGE is set empty, never left
 * out: Node copies its parent's value into a child whose environment lacks
 * that exact key, and an empty value turns coverage off. GIT_CONFIG_NOSYSTEM
 * keeps git from reading the machine's system config.
 */
export const REQUIRED_VALUES = { NODE_V8_COVERAGE: "", GIT_CONFIG_NOSYSTEM: "1" };

/**
 * Throws unless `path` resolves, junctions, links and short names followed,
 * strictly inside `scratch`. Call it before creating anything there.
 *
 * @param {string} path
 * @param {string} scratch
 */
export function assertInside(path, scratch) {
  if (typeof scratch !== "string" || scratch === "") throw new Error("a scratch folder is required");
  if (!insideCanonical(path, scratch)) throw new Error(`${path} is not inside the scratch folder ${scratch}`);
}

/** mkdirSync(path, recursive), refused unless `path` resolves inside `scratch` first. */
export function makeFolderInside(path, scratch) {
  assertInside(path, scratch);
  mkdirSync(path, { recursive: true });
}

/** writeFileSync, refused unless `path` resolves inside `scratch` first. */
export function writeFileInside(path, data, scratch, options) {
  assertInside(path, scratch);
  writeFileSync(path, data, options);
}

/**
 * A case's environment settings, with every folder inside `root` created:
 * the home, temp and Codex folders in {@link ISOLATED_NAMES}, git's global
 * config file (empty), the four XDG base folders, and {@link REQUIRED_VALUES}.
 * Pass the result as `extra` to {@link probeEnvironment}, which removes every
 * inherited spelling first, and as `expected` to {@link assertIsolated}.
 *
 * Every destination is checked inside `scratch` before anything is created, so
 * a junction or link in the case folder never has a folder made through it.
 *
 * @param {string} root an absolute folder inside the run's scratch folder
 * @param {string} scratch the run's scratch folder
 * @returns {Record<string, string>}
 */
export function isolatedHome(root, scratch) {
  const home = join(root, "home");
  const xdg = join(root, "xdg");
  const folders = {
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(home, "AppData", "Roaming"),
    LOCALAPPDATA: join(home, "AppData", "Local"),
    TEMP: join(root, "tmp"),
    TMP: join(root, "tmp"),
    CODEX_HOME: join(root, "codex-home"),
    CODEX_SQLITE_HOME: join(root, "codex-sqlite"),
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

/**
 * Throws unless `env` carries exactly the case's own values: each name in
 * `expected` set once, in that spelling, to that value. On Windows a child
 * reads any spelling, so a second one could point anywhere. Every name in
 * {@link ISOLATED_NAMES} must be among them, and resolve, junctions and short
 * names followed, inside `scratch`.
 *
 * @param {Record<string, string | undefined>} env
 * @param {string} scratch
 * @param {Record<string, string>} expected what the runner set for this case ({@link isolatedHome})
 * @param {readonly string[]} [names] the names that must resolve inside scratch: {@link ISOLATED_NAMES}
 *   by default, or another harness's own list (.capture/opencode-v2/isolation.mjs)
 */
export function assertIsolated(env, scratch, expected, names = ISOLATED_NAMES) {
  if (expected === null || typeof expected !== "object") throw new Error("assertIsolated needs the case's expected values");
  for (const name of names) {
    if (typeof expected[name] !== "string") throw new Error(`the expected values name no ${name}`);
  }
  for (const [name, value] of Object.entries(REQUIRED_VALUES)) {
    if (expected[name] !== value) throw new Error(`the expected values must set ${name}=${JSON.stringify(value)}`);
  }
  // Nothing inherited from a removed family or a credential, in any spelling,
  // other than the names the case sets itself.
  const own = new Set(Object.keys(expected).map((name) => name.toUpperCase()));
  for (const name of Object.keys(env)) {
    if (own.has(name.toUpperCase())) continue;
    const removed =
      [...CREDENTIALS, ...INHERITED_FAMILIES].some((pattern) => pattern.test(name)) ||
      (STRIPPED.some((pattern) => pattern.test(name)) && !KEPT.some((pattern) => pattern.test(name)));
    if (removed) throw new Error(`${name} is inherited from a family the runner removes`);
  }
  for (const [name, value] of Object.entries(expected)) {
    const spellings = Object.keys(env).filter((key) => key.toUpperCase() === name.toUpperCase());
    if (spellings.length !== 1 || spellings[0] !== name) {
      throw new Error(`${name} must be set once, as ${name}: found ${JSON.stringify(spellings)}`);
    }
    if (env[name] !== value) throw new Error(`${name}=${env[name]} is not this case's ${JSON.stringify(value)}`);
  }
  for (const name of names) {
    if (!insideCanonical(env[name], scratch)) {
      throw new Error(`${name}=${env[name]} is not inside the scratch folder ${scratch}`);
    }
  }
}

/**
 * Throws unless a child may start: it has a working folder, inside `scratch`
 * by canonical location, and `env` passes {@link assertIsolated} for the case.
 * A child with no working folder would inherit the runner's, which is the
 * checkout.
 *
 * @param {{ cwd?: string, env: Record<string, string | undefined>, scratch: string, expected: Record<string, string>, names?: readonly string[] }} launch
 */
export function assertLaunch({ cwd, env, scratch, expected, names }) {
  if (typeof cwd !== "string" || cwd === "") throw new Error("a child needs a working folder inside the scratch folder");
  if (!insideCanonical(cwd, scratch)) throw new Error(`working folder ${cwd} is not inside the scratch folder ${scratch}`);
  assertIsolated(env, scratch, expected, names);
}

/**
 * Any credential, whatever its name starts with: no prefix keeps one. Each
 * pattern here and below ignores case on every platform, as these probes
 * always have.
 */
const CREDENTIALS = [/API_KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|ACCESS_KEY/i];

/**
 * Inherited families that would steer a child away from the case, removed
 * like credentials, with no exception. A case sets its own GIT_CONFIG_*,
 * NODE_V8_COVERAGE and XDG base folders afterwards ({@link isolatedHome}).
 *
 * - GIT_*: git's own settings, from config locations to the repository it
 *   works on.
 * - NODE_*: NODE_OPTIONS can preload code into every Node child, the hooks
 *   included.
 * - Proxies, in any letter case on every platform: curl-style tools read the
 *   lower-case names, others the upper-case ones.
 * - Cloud credential selectors and locators, and the provider settings
 *   Codex's binary names (0.175.0): AWS_* (Bedrock: profile, region, role and
 *   metadata endpoints), GOOGLE_CLOUD_* (Vertex), CLOUDSDK_*, AZURE_*, and
 *   OTEL_* (its telemetry exporter's endpoint). OPENAI_* and CODEX_* are
 *   removed below.
 * - XDG_*: every base folder and the runtime folder.
 */
const INHERITED_FAMILIES = [
  /^GIT_/i,
  /^NODE_/i,
  /^(?:http|https|all|no|ftp)_proxy$/i,
  /^AWS_/i,
  /^GOOGLE_APPLICATION_CREDENTIALS$/i,
  /^GOOGLE_CLOUD_/i,
  /^CLOUDSDK_/i,
  /^AZURE_/i,
  /^OTEL_/i,
  /^XDG_/i,
];

/**
 * Inherited settings a probe must not hand Codex or the hooks it starts: other
 * harnesses' configuration, an enclosing agent session's markers, and every
 * CODEX_* name (the probe sets CODEX_HOME itself).
 */
const STRIPPED = [
  /^COPILOT_/i,
  /^ANTHROPIC_/i,
  /^CLAUDE/i,
  /^OPENAI_/i,
  /^OPENCODE(?:_|$)/i,
  /^PI_/i,
  /^CODEX_/i,
  /^AI_AGENT$/i,
  /^HARNESS_LLM_/i,
];

/** The probe's own settings, kept where a {@link STRIPPED} pattern matches them, never past {@link CREDENTIALS}. */
const KEPT = [/^(?:HKN|HOOKNOSTIC)_/i];

/**
 * `env` without credentials, then without what {@link STRIPPED} matches
 * outside the probe's own settings, then with `extra`. The runner
 * owns its tee's record folder, so an inherited HKN_CAPTURE_DIR never passes
 * through, and every name `extra` sets replaces each inherited spelling of it:
 * on Windows a child reading a name gets any spelling, so two would leave which
 * one it reads undefined.
 *
 * @param {Record<string, string | undefined>} env
 * @param {Record<string, string>} extra
 * @param {{ platform?: string }} [options] whose naming rules apply, this process's by default
 * @returns {Record<string, string | undefined>}
 */
export function probeEnvironment(env, extra, { platform = process.platform } = {}) {
  const scrubbed = withoutNames(env, [...CREDENTIALS, ...INHERITED_FAMILIES], { platform });
  const kept = withoutNames(scrubbed, STRIPPED, { except: KEPT, platform });
  return { ...withoutNames(kept, ["HKN_CAPTURE_DIR", ...Object.keys(extra)], { platform }), ...extra };
}

/**
 * `value` as a TOML basic string, valid for any path: a backslash, a double
 * quote and every control character are escaped. A literal string cannot hold
 * an apostrophe at all, so `O'Brien` needs this form.
 *
 * @param {string} value
 * @returns {string}
 */
export function tomlString(value) {
  const escaped = String(value).replace(/[\\"\u0000-\u001f\u007f]/g, (char) => {
    if (char === "\\") return "\\\\";
    if (char === '"') return '\\"';
    return `\\u${char.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}`;
  });
  return `"${escaped}"`;
}

/**
 * The config.toml both runners write into their CODEX_HOME: the loopback
 * playback provider at `baseUrl`, trust for `project`, and the unelevated
 * Windows sandbox. `settings` are extra top-level lines, `provider` the
 * provider table's retry lines.
 *
 * @param {{ model: string, baseUrl: string, project: string, settings?: string[], provider?: string[] }} options
 * @returns {string}
 */
export function codexConfig({
  model,
  baseUrl,
  project,
  settings = [],
  provider = ["request_max_retries = 0", "stream_max_retries = 0"],
}) {
  return [
    `model = ${tomlString(model)}`,
    'model_provider = "hooknostic_playback"',
    'approval_policy = "never"',
    'sandbox_mode = "danger-full-access"',
    "check_for_update_on_startup = false",
    ...settings,
    "",
    "[analytics]",
    "enabled = false",
    "",
    "[model_providers.hooknostic_playback]",
    'name = "Hooknostic Playback"',
    `base_url = ${tomlString(`${baseUrl}/v1`)}`,
    'wire_api = "responses"',
    "requires_openai_auth = false",
    ...provider,
    "",
    `[projects.${tomlString(project)}]`,
    'trust_level = "trusted"',
    "",
    "[windows]",
    'sandbox = "unelevated"',
    "",
  ].join("\n");
}

/**
 * Splits `--scratch <dir>` off a runner's arguments. `scratch` is the folder,
 * resolved against `cwd`, that each run's scratch project is made in; it is
 * undefined without the option, and the runner uses the OS temp folder.
 *
 * @param {string[]} args
 * @param {string} [cwd]
 * @returns {{ scratch: string | undefined, rest: string[] }}
 */
export function scratchOption(args, cwd = process.cwd()) {
  const at = args.indexOf("--scratch");
  if (at === -1) return { scratch: undefined, rest: args };
  const value = args[at + 1];
  if (value === undefined || value.startsWith("--")) throw new Error("--scratch needs a folder");
  return { scratch: resolve(cwd, value), rest: args.filter((_, index) => index !== at && index !== at + 1) };
}
