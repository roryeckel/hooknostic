// Where probe/record.mjs writes, and where probe.mjs reads it back.
//
// The recorder runs as a harness's MCP child, in whatever environment the
// harness gives it: that environment is what it measures, so it cannot be
// handed a destination through it (Codex 0.153.2 and 0.154.0 passed the
// undeclared SYNTHETIC_MARKER to no MCP child: environment-observations.json).
// And the launch redirects the
// temporary folder, so a path the recorder computes from tmpdir() is not the
// one the probe would compute from its own. So the probe chooses a file in the
// case folder and writes it into record-destination.json beside every copy of
// the recorder in the case's own copy of the plugin, which travels with the
// plugin wherever the harness runs it from; the recorder reads it there, and
// the probe reads the same file back. A run of its own, case folders of its
// own: two runs at once share nothing.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** The file beside record.mjs that names its destination. */
export const DESTINATION_FILE = "record-destination.json";

/**
 * Names `destination` to every record.mjs under `plugin` (a case's own copy),
 * and makes its folder. Throws when `plugin` holds no recorder.
 *
 * @param {string} plugin
 * @param {string} destination
 */
export function placeRecorder(plugin, destination) {
  const recorders = readdirSync(plugin, { recursive: true, withFileTypes: true }).filter(
    (entry) => entry.isFile() && entry.name === "record.mjs",
  );
  if (recorders.length === 0) throw new Error(`${plugin} holds no record.mjs`);
  // A record already there is another case's, or another run's: never read as this one's.
  if (existsSync(destination)) throw new Error(`${destination} already holds a record; each case needs a destination of its own`);
  mkdirSync(dirname(destination), { recursive: true });
  for (const recorder of recorders) {
    writeFileSync(join(recorder.parentPath, DESTINATION_FILE), `${JSON.stringify({ path: destination })}\n`);
  }
  return recorders.length;
}

/**
 * The last record at `destination`.
 *
 * @param {string} destination
 */
export function readRecord(destination) {
  assert.ok(existsSync(destination), `MCP child wrote no record to ${destination}`);
  const lines = readFileSync(destination, "utf8").trim().split(/\r?\n/);
  return JSON.parse(lines.at(-1));
}
