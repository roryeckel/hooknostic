#!/usr/bin/env node
// Collects one drift invocation's staged records for upload, and says whether
// they are evidence of a run:
//
//   node scripts/collect-drift-capture.mjs <harness> <staging> <destination>
//
// Copies the regular files of <staging> (stage-drift-capture.mjs) into a
// hidden sibling of <destination>, looks for evidence there (recordEvidence),
// and renames it to <destination> as its last act, so <destination> exists only
// once the copy finished. Exit 0 when there is evidence; 1 when there is none
// (no staging, nothing staged, only empty or synthetic files); 2 when refused
// (an existing <destination>) or failed. Only exit 0 makes an upload.
import {
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

import { isMainModule } from "./is-main-module.mjs";

/**
 * What a harness's tee writes, as evidence that its hooks fired:
 * - claude, codex (`.capture/claude/capture.mjs`, `.capture/codex-capture/capture.mjs`),
 *   copilot (`.capture/copilot/tee.mjs`) and pi (`.capture/pi/hooknostic-capture.ts`):
 *   a non-empty `<event>.jsonl`;
 * - opencode-v1 (`.capture/opencode-capture/hooknostic-capture.js`): a non-empty
 *   `<hook>.jsonl` other than `plugin-load.jsonl`, which the plugin writes when it
 *   loads, before any hook fires;
 * - opencode-v2 (`.capture/opencode-v2/capture.js`): a non-empty `events.jsonl`.
 */
const EVIDENCE = {
  claude: (name) => name.endsWith(".jsonl"),
  codex: (name) => name.endsWith(".jsonl"),
  copilot: (name) => name.endsWith(".jsonl"),
  pi: (name) => name.endsWith(".jsonl"),
  "opencode-v1": (name) => name.endsWith(".jsonl") && name !== "plugin-load.jsonl",
  "opencode-v2": (name) => name === "events.jsonl",
};
EVIDENCE.opencode = EVIDENCE["opencode-v1"];

/**
 * The files in `dir` that are evidence for `harness` (non-empty, of its tee's kind).
 *
 * @param {string} harness
 * @param {string} dir
 */
export function recordEvidence(harness, dir) {
  const kind = EVIDENCE[harness];
  if (kind === undefined) throw new Error(`no record rule for harness ${harness}`);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => kind(name))
    .filter((name) => {
      const stat = statSync(join(dir, name));
      return stat.isFile() && stat.size > 0;
    })
    .sort();
}

/**
 * Copies `staging`'s regular files into a new `destination`; returns the evidence found there.
 *
 * @param {string} harness
 * @param {string} staging
 * @param {string} destination
 */
export function collectDriftCapture(harness, staging, destination) {
  if (existsSync(destination)) throw new Error(`${destination} exists; it would mix in files from elsewhere`);
  if (!existsSync(staging)) return { copied: [], evidence: [] };
  // Copied into a sibling the upload never names, and renamed into place as
  // the last act: a collector stopped part-way leaves no `destination`.
  mkdirSync(dirname(destination), { recursive: true });
  const partial = join(dirname(destination), `.${basename(destination)}.partial-${process.pid}`);
  mkdirSync(partial);
  const copied = [];
  try {
    for (const name of readdirSync(staging).sort()) {
      if (!lstatSync(join(staging, name)).isFile()) continue;
      copyFileSync(join(staging, name), join(partial, name), constants.COPYFILE_EXCL);
      copied.push(name);
    }
    const evidence = recordEvidence(harness, partial);
    if (existsSync(destination))
      throw new Error(`${destination} appeared during the copy; it would mix in files from elsewhere`);
    renameSync(partial, destination);
    return { copied, evidence };
  } catch (error) {
    rmSync(partial, { recursive: true, force: true });
    throw error;
  }
}

if (isMainModule(import.meta.url, process.argv[1])) {
  const [harness, staging, destination] = process.argv.slice(2);
  if (!harness || !staging || !destination) {
    console.error("usage: node scripts/collect-drift-capture.mjs <harness> <staging> <destination>");
    process.exit(2);
  }
  try {
    const { copied, evidence } = collectDriftCapture(harness, resolve(staging), resolve(destination));
    console.log(`collect-drift-capture: copied ${copied.length} file(s) to ${destination}`);
    if (evidence.length === 0) {
      console.log(`collect-drift-capture: no non-empty ${harness} record among them`);
      process.exit(1);
    }
    console.log(`collect-drift-capture: evidence: ${evidence.join(", ")}`);
  } catch (error) {
    console.error(`collect-drift-capture: ${error.message}`);
    process.exit(2);
  }
}
