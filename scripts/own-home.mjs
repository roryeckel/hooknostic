// A home of a harness call's own. A capture runner that passes the account's
// HOME, USERPROFILE and AppData folders lets each harness read from them and
// write into them beside its own config home: Claude's and OpenCode's account
// skills and instructions, Bun's install cache, Codex's ~/.agents. Codex on
// Windows takes its profile folder from the OS, not from these names, so this
// does not reach what it reads there.
//
// Plain JavaScript with no dependencies but environment-names.mjs, so the
// capture runners import it without a build step.
import { mkdirSync } from "node:fs";
import { join } from "node:path";

import { deleteNames } from "./environment-names.mjs";

/**
 * A copy of `env` whose home is `home`, made if missing: HOME and USERPROFILE,
 * APPDATA and LOCALAPPDATA inside it, and on Windows HOMEDRIVE and HOMEPATH.
 * Every spelling of each name in `env` is replaced (environment-names.mjs).
 *
 * @param {Record<string, string | undefined>} env
 * @param {string} home an absolute folder
 * @param {{ platform?: string }} [options]
 * @returns {Record<string, string | undefined>}
 */
export function withOwnHome(env, home, { platform = process.platform } = {}) {
  mkdirSync(home, { recursive: true });
  const own = {
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(home, "AppData", "Roaming"),
    LOCALAPPDATA: join(home, "AppData", "Local"),
    ...(platform === "win32" ? { HOMEDRIVE: home.slice(0, 2), HOMEPATH: home.slice(2) } : {}),
  };
  return { ...deleteNames({ ...env }, Object.keys(own), { platform }), ...own };
}
