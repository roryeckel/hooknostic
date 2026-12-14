// The launches probe-features.mjs starts pi in, kept apart from the probe,
// which starts pi as soon as it is imported, so a test can build them and
// start the version read against a stand-in (scripts/pi-runner-launches.test.mjs).
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";

import { caseLaunch, launchedEnvironment, makeFolderInside } from "../../scripts/isolated-launch.mjs";

/**
 * One feature session's launch of its run folder `root`
 * (scripts/isolated-launch.mjs). pi's home is `root` itself (HOME and
 * USERPROFILE, and on Windows HOMEDRIVE and HOMEPATH naming the same folder),
 * as the probe has always had it: the skills routes place an ancestor
 * `.agents` folder and the repository boundary there. The rest:
 * - PI_CODING_AGENT_DIR = `<root>/agent`;
 * - the tee's record folder HKN_CAPTURE_DIR = `<root>/captured`, one of the
 *   launch's own locations, so each start checks where it resolves, links
 *   followed, not only its value;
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
    set: {
      HOME: root,
      USERPROFILE: root,
      PI_CODING_AGENT_DIR: join(root, "agent"),
      HKN_CAPTURE_DIR: join(root, "captured"),
    },
    // HOME is the run folder itself, not a folder inside it.
    roots: [root],
  });
}

/**
 * What a feature session's pi gets over its launch: the tee's mode, then the
 * case's own settings (a SHELL or PATH). PI_OFFLINE and PI_SKIP_VERSION_CHECK
 * stay unset, as the feature sessions and their local installs always ran.
 *
 * @param {Record<string, string>} [own]
 */
export function featureSettings(own = {}) {
  return { HKN_PI_PROBE: "tee", ...own };
}

/**
 * `pi --version` for the scratch build `pi` ({ command, args }), in one fresh
 * run folder made in `parent` and a feature launch of it ({@link featureLaunch}):
 * its home is that folder, its agent folder and a work folder are made inside
 * it, the environment actually passed is checked for the work folder at the
 * start, and PI_OFFLINE and PI_SKIP_VERSION_CHECK are 1, as the read always
 * ran. The folder is removed afterwards. Throws on a non-zero exit.
 *
 * @param {(command: string, args: string[], options: { cwd: string, env: Record<string, string>, timeoutMs: number }) => Promise<{ code: number | null, stdout: string, stderr: string }>} runProcess
 * @param {{ command: string, args: string[] }} pi
 * @param {string} parent
 */
export async function featureVersion(runProcess, pi, parent) {
  const root = mkdtempSync(join(parent, "hkn-pi-version-"));
  try {
    const launch = featureLaunch(root);
    const work = join(root, "work");
    const settings = { PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1" };
    // Checked before anything is made, then made inside the run folder only.
    launchedEnvironment(launch, work, settings);
    makeFolderInside(work, root);
    makeFolderInside(launch.values.PI_CODING_AGENT_DIR, root);
    const result = await runProcess(pi.command, [...pi.args, "--version"], {
      cwd: work,
      env: launchedEnvironment(launch, work, settings),
      timeoutMs: 30000,
    });
    if (result.code !== 0) throw new Error(`${pi.args[0] ?? pi.command} --version exited ${result.code}: ${result.stderr}`);
    return result.stdout.trim();
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}
