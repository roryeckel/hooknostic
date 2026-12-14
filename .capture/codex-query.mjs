// One read of a Codex build (`--version`, `--help`) in a run folder and
// launch of its own, for the Codex capture runners. Plain JavaScript with no
// side effects on import, so scripts/codex-runner-launches.test.mjs can start
// it against a stand-in.
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";

import { launchedEnvironment, makeFolderInside } from "../scripts/isolated-launch.mjs";

/**
 * Starts `bin` with `args` in `<root>/work`, a new run folder `root` made in
 * `parent` with `prefix`. The launch comes from `launchOf(root, home)`, home
 * being `<root>/codex-home`. The launch is checked for that work folder
 * (launchedEnvironment) before anything is made. Then the work folder and the
 * home are both created: Codex requires a CODEX_HOME it is given to exist
 * (find_codex_home), and only warns and goes on at startup without one, so a
 * read that succeeded would not show the launch was valid. Returns the output
 * as text.
 *
 * @param {string} bin
 * @param {string[]} args
 * @param {{ parent: string, prefix: string, launchOf: (root: string, home: string) => ReturnType<typeof import("../scripts/isolated-launch.mjs").caseLaunch>,
 *   shell?: boolean, exec?: typeof execFileSync }} options
 */
export function codexQuery(bin, args, { parent, prefix, launchOf, shell = false, exec = execFileSync }) {
  const root = mkdtempSync(join(parent, prefix));
  const work = join(root, "work");
  const home = join(root, "codex-home");
  const launch = launchOf(root, home);
  // Checked before anything is made, each folder made only where it resolves
  // inside the run folder, and the launch checked again for the start itself.
  launchedEnvironment(launch, work);
  makeFolderInside(work, root);
  makeFolderInside(home, root);
  return String(exec(bin, args, { cwd: work, env: launchedEnvironment(launch, work), encoding: "utf8", shell }));
}
