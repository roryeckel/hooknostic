#!/usr/bin/env node
// Copies one drift invocation's raw captures for artifact upload:
//
//   node scripts/copy-drift-capture.mjs <scratch> <destination>
//
// <scratch> is the folder the drift driver was given as --scratch, as this
// process sees it (harness-watch's $SCRATCH_HOST, which the container saw as
// /drift/<harness>). The driver names this invocation's capture folder there,
// relative to it, in drift-capture.json (CAPTURE_EXPORT in
// drive-capture-session-utils.mjs): every harness's, OpenCode v1's
// .opencode/plugins/captured and v2's run folder included. Only that folder
// is copied, never an earlier run's beside it.
//
// No export, or an exported folder the run never made: nothing is copied, and
// the script says so and exits 0, as the copy it replaces did. An export that
// names a folder outside <scratch> is refused (exit 1). An existing
// <destination> is refused too: it would mix in files from elsewhere.
import { cpSync, existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";

import { CAPTURE_EXPORT } from "./drive-capture-session-utils.mjs";
import { isMainModule } from "./is-main-module.mjs";

/**
 * The capture folder `scratch`'s export names, if it exists, checked to be
 * strictly inside `scratch` by real location; undefined when there is none.
 *
 * @param {string} scratch
 */
export function exportedCapture(scratch) {
  const file = join(scratch, CAPTURE_EXPORT);
  if (!existsSync(file)) return undefined;
  const { captured } = JSON.parse(readFileSync(file, "utf8"));
  if (typeof captured !== "string" || captured === "" || isAbsolute(captured)) {
    throw new Error(`${file} names no relative capture folder: ${JSON.stringify(captured)}`);
  }
  const folder = resolve(scratch, captured);
  if (!existsSync(folder)) return undefined;
  const rest = relative(realpathSync.native(scratch), realpathSync.native(folder));
  if (rest === "" || rest.startsWith("..") || isAbsolute(rest)) throw new Error(`${folder} is not inside ${scratch}`);
  return folder;
}

/**
 * Copies the exported capture folder of `scratch` to `destination`; returns
 * the folder copied, or undefined when there was none.
 *
 * @param {string} scratch
 * @param {string} destination
 */
export function copyDriftCapture(scratch, destination) {
  if (existsSync(destination)) throw new Error(`${destination} exists; it would mix in files from elsewhere`);
  const folder = existsSync(scratch) ? exportedCapture(scratch) : undefined;
  if (folder === undefined) return undefined;
  cpSync(folder, destination, { recursive: true });
  return folder;
}

if (isMainModule(import.meta.url, process.argv[1])) {
  const [scratch, destination] = process.argv.slice(2);
  if (!scratch || !destination) {
    console.error("usage: node scripts/copy-drift-capture.mjs <scratch> <destination>");
    process.exit(2);
  }
  try {
    const folder = copyDriftCapture(resolve(scratch), resolve(destination));
    if (folder === undefined) console.log(`copy-drift-capture: no capture folder exported in ${scratch}`);
    else {
      const files = readdirSync(destination, { recursive: true }).length;
      console.log(
        `copy-drift-capture: copied ${relative(resolve(scratch), folder)} (${files} entries) to ${destination}`,
      );
    }
  } catch (error) {
    console.error(`copy-drift-capture: ${error.message}`);
    process.exit(1);
  }
}
