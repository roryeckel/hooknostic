// The launches drive.mjs starts its harness and git in, kept apart from the
// driver so a test can build them without running a harness
// (scripts/claude-runner-launches.test.mjs).
import { join } from "node:path";

import { GIT_BASH_LOCATOR } from "../../scripts/environment-names.mjs";
import { caseLaunch } from "../../scripts/isolated-launch.mjs";
import { claudeLaunch, loopbackSettings } from "../claude-launch.mjs";

/** The placeholder key the drive's isolated Claude config approves. */
export const ON_FAILURE_KEY = "hkn-onfail";

/**
 * A case's launch in its run folder `root` (scripts/isolated-launch.mjs), for
 * `harness`:
 * - a home, application data, temp, git and XDG folders in `<root>/launch`;
 * - the harness's own config home `home`: CLAUDE_CONFIG_DIR for Claude
 *   (claudeLaunch), CODEX_HOME for Codex;
 * - no inherited credential, enclosing Codex, Claude or agent session's
 *   variable (CODEX_*, CLAUDE*, AI_AGENT, TRACEPARENT), or record folder
 *   (HKN_CAPTURE_DIR): a drive started from inside a session must not look
 *   like its child, and it names its probe's log itself (.capture/README.md).
 *
 * Claude Code's Git Bash locator stays for both, as this driver always kept
 * it. The `--version` read runs in a launch of its own folder.
 *
 * @param {"claude" | "codex"} harness
 * @param {string} root
 * @param {string} home
 */
export function onFailureLaunch(harness, root, home) {
  return harness === "claude"
    ? claudeLaunch(root, home)
    : caseLaunch({ scratch: root, caseRoot: join(root, "launch"), set: { CODEX_HOME: home }, keep: [GIT_BASH_LOCATOR] });
}

/**
 * The case's settings over its launch: the probe's log, and for Claude the
 * loopback model with the approved placeholder key.
 *
 * @param {{ harness: "claude" | "codex", log: string, baseUrl: string }} run
 */
export function onFailureSettings({ harness, log, baseUrl }) {
  return { HKN_ONFAIL_LOG: log, ...(harness === "claude" ? loopbackSettings(baseUrl, ON_FAILURE_KEY) : {}) };
}
