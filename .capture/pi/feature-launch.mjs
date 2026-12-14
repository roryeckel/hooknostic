// The launch probe-features.mjs starts pi in, kept apart from the probe,
// which starts pi as soon as it is imported, so a test can build it
// (scripts/pi-runner-launches.test.mjs).
import { join } from "node:path";

import { caseLaunch } from "../../scripts/isolated-launch.mjs";

/**
 * One feature session's launch of its run folder `root`
 * (scripts/isolated-launch.mjs). pi's home is `root` itself (HOME and
 * USERPROFILE), as the probe has always had it: the skills routes place an
 * ancestor `.agents` folder and the repository boundary there. The rest:
 * - PI_CODING_AGENT_DIR = `<root>/agent`;
 * - application data, temp, git config and XDG folders of the launch's own,
 *   in `<root>/launch`;
 * - no inherited credential (by name, shape or selector), PI_* setting,
 *   enclosing agent session's variable, GIT_*, NODE_*, proxy or XDG_* family,
 *   or record folder.
 *
 * Each start takes its environment from it with launchedEnvironment.
 *
 * @param {string} root
 */
export function featureLaunch(root) {
  return caseLaunch({
    scratch: root,
    caseRoot: join(root, "launch"),
    set: { HOME: root, USERPROFILE: root, PI_CODING_AGENT_DIR: join(root, "agent") },
    // HOME is the run folder itself, not a folder inside it.
    roots: [root],
  });
}

/**
 * What a feature session's pi gets over its launch: the tee's record folder
 * and mode, then the case's own settings (a SHELL or PATH).
 *
 * @param {string} capture
 * @param {Record<string, string>} [own]
 */
export function featureSettings(capture, own = {}) {
  return { HKN_CAPTURE_DIR: capture, HKN_PI_PROBE: "tee", ...own };
}
