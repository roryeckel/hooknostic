// The launch the Claude Code capture runners start Claude in, and their
// version and help reads. Plain JavaScript with no side effects on import, so
// scripts/claude-runner-launches.test.mjs can build the launch and start the
// query against a stand-in.
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";

import { GIT_BASH_LOCATOR } from "../scripts/environment-names.mjs";
import { caseLaunch, launchedEnvironment, makeFolderInside } from "../scripts/isolated-launch.mjs";

/**
 * A Claude launch of the run folder `root` (scripts/isolated-launch.mjs):
 * - a home, application data, temp, git and XDG folders in `<root>/launch`;
 * - CLAUDE_CONFIG_DIR = `configDir` (inside `root`);
 * - none of the host's credentials (by name, shape and selector), other
 *   harnesses' settings, an enclosing Claude or agent session's variables,
 *   the GIT_*, NODE_*, proxy and XDG_* families, or record folders.
 *
 * Claude Code's Git Bash locator stays, as these runners always kept it: it
 * is the host's shell configuration, not session state, and Claude's Windows
 * build needs it to find a shell. Each start takes its environment from it with
 * launchedEnvironment.
 *
 * @param {string} root
 * @param {string} configDir
 * @param {{ set?: Record<string, string>, own?: Record<string, string>, caseRoot?: string, drop?: RegExp[] }} [options]
 *   `caseRoot`: the launch's own folders, inside `root` (`<root>/launch` by
 *   default), for a run with several sessions of their own. `drop`: inherited
 *   names a runner always removed beyond the shared launch's, such as
 *   {@link ANTHROPIC_FAMILY}.
 */
export function claudeLaunch(root, configDir, { set = {}, own = {}, caseRoot = join(root, "launch"), drop = [] } = {}) {
  return caseLaunch({
    scratch: root,
    caseRoot,
    own,
    set: { CLAUDE_CONFIG_DIR: configDir, ...set },
    keep: [GIT_BASH_LOCATOR],
    drop,
  });
}

/**
 * Every inherited name that starts ANTHROPIC, with or without an underscore,
 * in any case: the fence and tolerance probes' own filter, broader than the
 * shared launch's ANTHROPIC_ prefix (an ANTHROPICHEADERS goes too).
 */
export const ANTHROPIC_FAMILY = /^ANTHROPIC/i;

/**
 * What a session against the loopback model gets over its launch: the
 * playback server as Anthropic's API, a placeholder key it accepts, and no
 * background traffic, update check or telemetry.
 *
 * @param {string} baseUrl
 * @param {string} apiKey
 */
export function loopbackSettings(baseUrl, apiKey) {
  return {
    ANTHROPIC_API_KEY: apiKey,
    ANTHROPIC_BASE_URL: baseUrl,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    CLAUDE_CODE_DISABLE_UNKNOWN_MODEL_WINDOW_ENFORCEMENT: "1",
    DISABLE_AUTOUPDATER: "1",
    DISABLE_TELEMETRY: "1",
  };
}

/**
 * One read of a Claude Code build (`--version`, `--help`): `file` with `args`
 * in `<root>/work`, a new run folder `root` made in `parent` with `prefix`,
 * in a Claude launch whose CLAUDE_CONFIG_DIR is `<root>/claude-config`.
 * The launch is checked for that folder before anything is made, both folders
 * are made inside the run folder, and the launch is checked again at the
 * start. Returns the output as text.
 *
 * @param {string} file
 * @param {string[]} args
 * @param {{ parent: string, prefix: string, shell?: boolean, exec?: typeof execFileSync, drop?: RegExp[] }} options
 *   `drop`: as for {@link claudeLaunch}, the runner's own further filter, so
 *   its read gets exactly what its sessions get.
 */
export function claudeQuery(file, args, { parent, prefix, shell = false, exec = execFileSync, drop = [] }) {
  const root = mkdtempSync(join(parent, prefix));
  const work = join(root, "work");
  const configDir = join(root, "claude-config");
  const launch = claudeLaunch(root, configDir, { drop });
  launchedEnvironment(launch, work);
  makeFolderInside(work, root);
  makeFolderInside(configDir, root);
  return String(exec(file, args, { cwd: work, env: launchedEnvironment(launch, work), encoding: "utf8", shell }));
}
