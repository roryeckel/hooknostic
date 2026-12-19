// The launch exec-approval.mjs starts Codex and git in, kept apart from the
// runner, which starts Codex as soon as it is imported, so a test can build
// it (scripts/codex-runner-launches.test.mjs).
import { join } from "node:path";

import { caseLaunch } from "../../scripts/isolated-launch.mjs";

/**
 * One run folder's launch (scripts/isolated-launch.mjs): a home, application
 * data, temp, git and XDG folders in `<root>/launch`, CODEX_HOME = `home`
 * (inside `root`), and the inherited environment without credentials, other
 * harnesses' and enclosing sessions' settings, or the GIT_*, NODE_*, proxy and
 * XDG_* families. Each start takes its environment from it with
 * launchedEnvironment, which checks its working folder too.
 *
 * @param {string} root
 * @param {string} home
 */
export function approvalLaunch(root, home) {
  return caseLaunch({ scratch: root, caseRoot: join(root, "launch"), set: { CODEX_HOME: home } });
}
