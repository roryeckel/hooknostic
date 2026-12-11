// What the Codex model-request and Stop-notice runners share
// (.capture/codex-model-request/drive.mjs, .capture/codex-stop-notice/drive.mjs):
// the environment they start Codex in, and their --scratch option
// (.capture/README.md). The isolation itself is the repository's one set of
// launch builders (scripts/isolated-launch.mjs), which began here; this module
// gives them their Codex forms. Plain JavaScript with no side effects, so a
// test can load it without starting Codex.
import { join, resolve } from "node:path";

import {
  assertIsolated as assertIsolatedLaunch,
  assertLaunch as assertLaunchOf,
  caseFolders,
  HOME_NAMES,
  isolatedEnvironment,
} from "../../scripts/isolated-launch.mjs";

export {
  assertInside,
  canonicalPath,
  makeFolderInside,
  REQUIRED_VALUES,
  writeFileInside,
} from "../../scripts/isolated-launch.mjs";

/**
 * The variables that locate a home, a temp folder or Codex's own state. A run
 * points every one into its scratch folder, so neither the real home nor
 * ~/.codex is read or written ({@link isolatedHome}, {@link assertIsolated}).
 */
export const ISOLATED_NAMES = [...HOME_NAMES, "CODEX_HOME", "CODEX_SQLITE_HOME"];

/**
 * A case's environment settings, with every folder inside `root` created: the
 * shared case folders (scripts/isolated-launch.mjs caseFolders) and Codex's
 * CODEX_HOME and CODEX_SQLITE_HOME. Pass the result as `extra` to
 * {@link probeEnvironment} and as `expected` to {@link assertIsolated}.
 *
 * @param {string} root an absolute folder inside the run's scratch folder
 * @param {string} scratch the run's scratch folder
 * @returns {Record<string, string>}
 */
export function isolatedHome(root, scratch) {
  return caseFolders(root, scratch, {
    CODEX_HOME: join(root, "codex-home"),
    CODEX_SQLITE_HOME: join(root, "codex-sqlite"),
  });
}

/**
 * Throws unless `env` carries exactly the case's own values, every name in
 * {@link ISOLATED_NAMES} inside `scratch` (scripts/isolated-launch.mjs).
 *
 * @param {Record<string, string | undefined>} env
 * @param {string} scratch
 * @param {Record<string, string>} expected what the runner set for this case ({@link isolatedHome})
 */
export function assertIsolated(env, scratch, expected) {
  assertIsolatedLaunch(env, scratch, expected, { names: ISOLATED_NAMES });
}

/**
 * Throws unless a child may start: a working folder inside `scratch` and an
 * environment that passes {@link assertIsolated}.
 *
 * @param {{ cwd?: string, env: Record<string, string | undefined>, scratch: string, expected: Record<string, string> }} launch
 */
export function assertLaunch({ cwd, env, scratch, expected }) {
  assertLaunchOf({ cwd, env, scratch, expected, names: ISOLATED_NAMES });
}

/**
 * `env` as a Codex probe starts with it: scripts/isolated-launch.mjs's
 * isolatedEnvironment, which removes credentials, the inherited families and
 * every harness's settings (CODEX_* included) and then sets `extra`.
 *
 * @param {Record<string, string | undefined>} env
 * @param {Record<string, string>} extra
 * @param {{ platform?: string }} [options] whose naming rules apply, this process's by default
 * @returns {Record<string, string | undefined>}
 */
export function probeEnvironment(env, extra, { platform = process.platform } = {}) {
  return isolatedEnvironment(env, extra, { platform });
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
