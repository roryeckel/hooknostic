// Removing a test's temporary folder after a pseudo-console worked in it.
//
// Windows can hold a folder a pseudo-console worked in for a few seconds after
// every process in it has gone: rmSync fails with EPERM or EBUSY, and its own
// retries do not cover that. Checked by hand for scripts/pty-process.test.mjs
// (no process was left, and the folder went within 3 s) and for
// pi-probe-sessions-runner.test.mjs's observePty cases (no process survived
// the test in 77 reproductions, and the one folder a suite run could not
// remove was removable afterwards with nothing naming it).
import { rmSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

/**
 * Removes `dir`, retrying only EPERM and EBUSY, `delayMs` apart, at most
 * `attempts` more times; then throws the last error. Any other error is thrown
 * at once. A folder that is never released is a leak, and fails the caller.
 *
 * @param {string} dir
 * @param {{ attempts?: number, delayMs?: number, remove?: (dir: string) => void }} [options]
 */
export async function removeHeldFolder(
  dir,
  { attempts = 75, delayMs = 200, remove = (path) => rmSync(path, { recursive: true, force: true }) } = {},
) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      remove(dir);
      return;
    } catch (error) {
      if (error?.code !== "EPERM" && error?.code !== "EBUSY") throw error;
      if (attempt >= attempts) throw error;
      await delay(delayMs);
    }
  }
}
