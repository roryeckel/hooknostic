// Writing where a caller pointed a runner (--out, --output, --project,
// HKN_CAPTURE_ROOT, HKN_PROBE_OUT): a run adds its own files there and never
// deletes, empties or replaces one that was there before. An earlier run's
// records are the caller's to move.
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/**
 * `folder`, made if missing; throws if it already holds anything, rather than
 * emptying it.
 *
 * @param {string} folder
 * @param {string} [hint] what the caller can do instead
 */
export function claimEmptyFolder(folder, hint = "move what is there first, or name another folder") {
  if (existsSync(folder) && readdirSync(folder).length > 0) throw new Error(`${folder} is not empty; ${hint}`);
  mkdirSync(folder, { recursive: true });
  return folder;
}

/**
 * Throws if `path` exists: a file this run would otherwise replace.
 *
 * @param {string} path
 * @param {string} [hint]
 */
export function assertAbsent(path, hint = "move it first, or name another path") {
  if (existsSync(path)) throw new Error(`${path} already exists; ${hint}`);
}

/**
 * Writes `path` only if it does not exist (its folder made if missing).
 *
 * @param {string} path
 * @param {string | Uint8Array} data
 */
export function writeNewFile(path, data) {
  mkdirSync(dirname(path), { recursive: true });
  try {
    writeFileSync(path, data, { flag: "wx" });
  } catch (error) {
    if (error?.code === "EEXIST") throw new Error(`${path} already exists; move it first, or name another path`);
    throw error;
  }
}
