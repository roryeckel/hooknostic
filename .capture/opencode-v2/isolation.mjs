// The scratch folders and the environment for the drive modes this capture
// added for plugin routes: `approval`, `prompt-context` and every `route-*`
// mode (drive.mjs). The playback suite runs the first two, so they run on a
// developer's machine as well as in the playback lane, and OpenCode must never
// see the real account home there.
//
// The approach is the Codex model-request runner's
// (.capture/codex-model-request/runner.mjs), whose checks this reuses: every
// destination is checked by real location before anything is created, the
// environment is scrubbed and then given the case's own values, and every child
// is checked against exactly those values, with a scratch working folder,
// before it starts. The drive's other modes, which predate this, are unchanged.
//
// Plain JavaScript with no side effects on import, so a test can load it
// without starting OpenCode.
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";

import { withoutNames, withoutSecrets } from "../../scripts/environment-names.mjs";
import {
  assertInside,
  assertLaunch,
  canonicalPath,
  makeFolderInside,
  probeEnvironment,
  REQUIRED_VALUES,
  writeFileInside,
} from "../codex-model-request/runner.mjs";

/** Whether a drive mode is one of those this module isolates. */
export const isIsolatedMode = (effect) => effect === "approval" || effect === "prompt-context" || effect.startsWith("route-");

/**
 * The variables that locate a home, a temp folder, git's global config or
 * OpenCode's own config, data, state and cache. Each case points every one into
 * its own folder ({@link openCodeCase}), and a child starts only when each
 * resolves there ({@link checkLaunch}).
 */
export const OPENCODE_ISOLATED_NAMES = [
  "HOME",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "TEMP",
  "TMP",
  "TMPDIR",
  "GIT_CONFIG_GLOBAL",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
  "XDG_CACHE_HOME",
];

/**
 * Inherited names the shared scrub ({@link probeEnvironment}, `withoutSecrets`)
 * leaves that still do not belong to the case: npm's configuration, which can
 * locate a user `.npmrc` and its tokens (a child that runs npm is given what it
 * needs explicitly), and an enclosing OpenCode or OpenChamber agent session's
 * markers.
 */
const ALSO_REMOVED = [/^npm_/i, "AGENT", /^OPENCHAMBER_/i];

/**
 * The case's folders, every one checked inside `root` by real location before
 * any is created, then created: a home with Windows' roaming and local
 * application-data folders inside it, a temp folder, an empty git global
 * config, and OpenCode's XDG config, data, state and cache folders. Those sit
 * beside `project`, never inside it: OpenCode snapshots the project into a git
 * repository it keeps in its data folder, and a data folder inside the project
 * would be snapshotted into itself.
 *
 * @param {string} root the case's folder, absolute, the scratch the checks compare against
 * @param {string} project the folder OpenCode runs in, inside `root`
 * @returns {Record<string, string>} the values the case sets, {@link REQUIRED_VALUES} included
 */
export function openCodeCase(root, project) {
  canonicalPath(root);
  const home = join(root, "home");
  const temp = join(root, "tmp");
  const folders = {
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(home, "AppData", "Roaming"),
    LOCALAPPDATA: join(home, "AppData", "Local"),
    TEMP: temp,
    TMP: temp,
    TMPDIR: temp,
    XDG_CONFIG_HOME: join(root, "config"),
    XDG_DATA_HOME: join(root, "data"),
    XDG_STATE_HOME: join(root, "state"),
    XDG_CACHE_HOME: join(root, "cache"),
  };
  const gitConfig = join(root, "gitconfig");
  for (const path of [project, ...Object.values(folders), gitConfig]) assertInside(path, root);
  for (const name of ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"])
    if (within(folders[name], project)) throw new Error(`${name} must not be inside the project folder ${project}`);
  for (const folder of [project, ...new Set(Object.values(folders))]) makeFolderInside(folder, root);
  writeFileInside(gitConfig, "", root, { flag: "a" });
  return { ...folders, GIT_CONFIG_GLOBAL: gitConfig, ...REQUIRED_VALUES };
}

/**
 * Throws if anything under `root` is a link (a symbolic link or, on Windows, a
 * junction) whose real location is outside `root`, or one that does not
 * resolve. A case root can hold what an earlier run, or anyone, left there:
 * `project/.opencode/plugins` or `captured` planted as a junction would take
 * the drive's writes, or the tee's, elsewhere. The drive calls this before it
 * writes into the root and again before every child starts. Links are not
 * followed; every real folder is.
 *
 * Also throws for a regular file with more than one hard link. Every write
 * these modes make into the root goes to its name in place (writeFile,
 * appendFile, copyFile, the diagnostics, the tee), so a file in the root that
 * is also named outside it, such as a reused root's route-control.json, would
 * be truncated or appended to wherever its other name is. Refusing every such
 * file in the root, not only those the drive names today, covers what OpenCode
 * and the tee write as well, and costs one lstat per entry, which the walk makes
 * anyway. A reused root stays usable, so a caller can still place files in it.
 *
 * @param {string} root
 */
export function assertNoOutwardLinks(root) {
  const base = canonicalPath(root);
  const visit = (folder) => {
    for (const name of readdirSync(folder)) {
      const path = join(folder, name);
      const stat = lstatSync(path);
      if (stat.isSymbolicLink()) {
        let target;
        try {
          target = realpathSync.native(path);
        } catch {
          throw new Error(`${path} is a link that does not resolve; the case root must hold none`);
        }
        const rest = relative(base, target);
        if (rest === "" || rest.startsWith("..") || isAbsolute(rest))
          throw new Error(`${path} is a link to ${target}, outside the case root ${root}`);
      } else if (stat.isDirectory()) visit(path);
      else if (stat.isFile() && stat.nlink > 1)
        throw new Error(`${path} has ${stat.nlink} hard links; a file in the case root may have no other name`);
    }
  };
  visit(base);
}

/** Whether `path` is `folder` or inside it, by real location. */
function within(path, folder) {
  if (canonicalPath(path) === canonicalPath(folder)) return true;
  try {
    assertInside(path, folder);
    return true;
  } catch {
    return false;
  }
}

/**
 * `hostEnv` without credentials (by name and shape), credential selectors and
 * locators, an enclosing agent session's variables, the host's OPENCODE*,
 * GIT_*, NODE_*, XDG_* and proxy variables and npm's configuration, each in
 * every spelling on Windows, then with `values`, which replace every inherited
 * spelling of their names.
 *
 * @param {Record<string, string | undefined>} hostEnv
 * @param {Record<string, string>} values the case's folders ({@link openCodeCase}) and the drive's own settings
 * @param {{ platform?: string }} [options]
 */
export function openCodeEnvironment(hostEnv, values, { platform = process.platform } = {}) {
  const scrubbed = withoutNames(withoutSecrets(hostEnv, { platform }), ALSO_REMOVED, { platform });
  return probeEnvironment(scrubbed, values, { platform });
}

/**
 * Throws unless a child may start: a working folder inside `root`, and an
 * environment carrying exactly the case's `values` plus `added` (what this one
 * launch sets on top, such as the server password), every isolated name
 * resolving inside `root`, and nothing a scrub removes.
 *
 * @param {{ cwd: string, env: Record<string, string | undefined>, root: string, values: Record<string, string>, added?: Record<string, string>, platform?: string }} launch
 */
export function checkLaunch({ cwd, env, root, values, added = {}, platform = process.platform }) {
  const expected = { ...values, ...added };
  assertLaunch({ cwd, env, scratch: root, expected, names: OPENCODE_ISOLATED_NAMES });
  const own = new Set(Object.keys(expected).map((name) => name.toUpperCase()));
  const rest = Object.fromEntries(Object.entries(env).filter(([name]) => !own.has(name.toUpperCase())));
  const kept = new Set(Object.keys(withoutNames(withoutSecrets(rest, { platform }), ALSO_REMOVED, { platform })));
  for (const name of Object.keys(rest)) if (!kept.has(name)) throw new Error(`${name} is inherited from a family the drive removes`);
}
