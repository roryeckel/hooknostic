// What the Codex model-request and Stop-notice runners share
// (.capture/codex-model-request/drive.mjs, .capture/codex-stop-notice/drive.mjs):
// the environment they start Codex in, and their --scratch option
// (.capture/README.md). Plain JavaScript with no side effects, so a test can
// load it without starting Codex.
import { lstatSync, mkdirSync, realpathSync } from "node:fs";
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
];

/**
 * A home, temp folder and Codex state folder inside `root`, created, as the
 * variables in {@link ISOLATED_NAMES}. Pass the result as `extra` to
 * {@link probeEnvironment}, which removes every inherited spelling first.
 *
 * @param {string} root an absolute folder inside the run's scratch folder
 * @returns {Record<string, string>}
 */
export function isolatedHome(root) {
  const home = join(root, "home");
  const env = {
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(home, "AppData", "Roaming"),
    LOCALAPPDATA: join(home, "AppData", "Local"),
    TEMP: join(root, "tmp"),
    TMP: join(root, "tmp"),
    CODEX_HOME: join(root, "codex-home"),
    CODEX_SQLITE_HOME: join(root, "codex-sqlite"),
  };
  for (const folder of Object.values(env)) mkdirSync(folder, { recursive: true });
  return env;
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
 */
export function assertIsolated(env, scratch, expected) {
  if (expected === null || typeof expected !== "object") throw new Error("assertIsolated needs the case's expected values");
  for (const name of ISOLATED_NAMES) {
    if (typeof expected[name] !== "string") throw new Error(`the expected values name no ${name}`);
  }
  for (const [name, value] of Object.entries(expected)) {
    const spellings = Object.keys(env).filter((key) => key.toUpperCase() === name.toUpperCase());
    if (spellings.length !== 1 || spellings[0] !== name) {
      throw new Error(`${name} must be set once, as ${name}: found ${JSON.stringify(spellings)}`);
    }
    if (env[name] !== value) throw new Error(`${name}=${env[name]} is not this case's ${JSON.stringify(value)}`);
  }
  for (const name of ISOLATED_NAMES) {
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
 * @param {{ cwd?: string, env: Record<string, string | undefined>, scratch: string, expected: Record<string, string> }} launch
 */
export function assertLaunch({ cwd, env, scratch, expected }) {
  if (typeof cwd !== "string" || cwd === "") throw new Error("a child needs a working folder inside the scratch folder");
  if (!insideCanonical(cwd, scratch)) throw new Error(`working folder ${cwd} is not inside the scratch folder ${scratch}`);
  assertIsolated(env, scratch, expected);
}

/**
 * Any credential, whatever its name starts with: no prefix keeps one. Each
 * pattern here and below ignores case on every platform, as these probes
 * always have.
 */
const CREDENTIALS = [/API_KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|ACCESS_KEY/i];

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
  const kept = withoutNames(withoutNames(env, CREDENTIALS, { platform }), STRIPPED, { except: KEPT, platform });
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
