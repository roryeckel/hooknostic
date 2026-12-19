// How promote.mjs updates a committed observations file: whole or not at all,
// and one promotion of a file at a time. Kept apart from common.mjs, which
// loads the playback harness on import, so a test can drive it
// (scripts/claude-hook-outputs-record.test.mjs).
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

import { withLock, writeWhole } from "../../scripts/dist-output.mjs";

/**
 * The folder whose lock serializes updates of `path`: one per file, so per
 * probed version, under the capture's git-ignored `captured-locks/`.
 */
export function lockFolder(path) {
  return join(dirname(path), "captured-locks", basename(path));
}

/**
 * Replace `path` with `update(current)`, where `current` is its parsed JSON
 * (undefined if it does not exist yet) and the result is the file's new text.
 * The read and the write happen under the file's lock (the build lock of
 * scripts/dist-output.mjs, which waits for a live holder and reclaims one
 * that has exited), so a second promotion of the same version reads what the
 * first wrote. The write is writeWhole's: a temporary file renamed over
 * `path`, so an interruption leaves the previous file whole. `writeFile` and
 * `lock` (acquireLock's options) are for tests.
 */
export function updateRecord(path, update, { writeFile, lock = {} } = {}) {
  const folder = lockFolder(path);
  mkdirSync(folder, { recursive: true });
  return withLock(
    folder,
    () => {
      const current = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined;
      writeWhole(path, update(current), writeFile === undefined ? {} : { writeFile });
    },
    lock,
  );
}
