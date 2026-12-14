// The environment of a Copilot reply-surrogates case (drive.mjs), importable
// on its own so a test can check it without starting the drive
// (scripts/copilot-runner-launches.test.mjs).
import { join } from "node:path";

import { copilotEnvironment, copilotLaunch } from "../copilot/isolation.mjs";
import { SURROGATE_DROP, surrogateSettings } from "./environment.mjs";

/**
 * A Copilot case's launch of its run folder `root` (isolation.mjs): COPILOT_HOME
 * `home`, the launch's own folders in `<root>/tmp`, and none of the driver's
 * own inherited families (SURROGATE_DROP: every GH_*, GITHUB_*, CODEX_* and
 * COPILOT_* name), as its Claude cases and version reads go without them.
 *
 * @param {{ root: string, home: string }} where
 */
export function copilotSurrogateLaunch({ root, home }) {
  return copilotLaunch(root, { home, caseRoot: join(root, "tmp"), drop: [...SURROGATE_DROP] });
}

/**
 * The environment of the case's Copilot start in `project`: its launch
 * ({@link copilotSurrogateLaunch}) with the case's own settings over it
 * (environment.mjs, surrogateSettings), checked for the project as it starts.
 *
 * @param {{ root: string, home: string, project: string, baseUrl: string }} where
 */
export function copilotSurrogateEnvironment({ root, home, project, baseUrl }) {
  return copilotEnvironment(copilotSurrogateLaunch({ root, home }), project, {
    extra: surrogateSettings({ harness: "copilot", root, home, baseUrl }),
  });
}
