// The launch drive.mjs starts Codex and git in, kept apart from the driver so
// a test can build it without running Codex
// (scripts/codex-runner-launches.test.mjs).
import { join } from "node:path";

import { GIT_BASH_LOCATOR } from "../../scripts/environment-names.mjs";
import { caseLaunch } from "../../scripts/isolated-launch.mjs";

/**
 * A case's launch in its run folder `root` (scripts/isolated-launch.mjs): a
 * home, application data, temp, git and XDG folders in `<root>/launch`,
 * CODEX_HOME = `home`, and no inherited credential, enclosing Codex or Claude
 * Code session's variable (CODEX_*, CLAUDE*, AI_AGENT, TRACEPARENT), or record
 * folder (HKN_CAPTURE_DIR): a drive must not look like a session's child, and
 * it names its probe's files itself (.capture/README.md). Claude Code's Git
 * Bash locator stays, as this driver always kept it: host configuration, not
 * session state. The version read runs in a launch of its own folder.
 *
 * @param {string} root
 * @param {string} home
 */
export function replyLaunch(root, home) {
  return caseLaunch({
    scratch: root,
    caseRoot: join(root, "launch"),
    set: { CODEX_HOME: home },
    keep: [GIT_BASH_LOCATOR],
  });
}

/**
 * The case's probe files, set over its launch.
 *
 * @param {{ log: string, spec: string }} run
 */
export function replySettings({ log, spec }) {
  return { HKN_REPLY_LOG: log, HKN_REPLY_SPEC: spec };
}
