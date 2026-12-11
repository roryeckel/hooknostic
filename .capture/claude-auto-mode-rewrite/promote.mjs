#!/usr/bin/env node
// Promote one probe run to the committed record, observations-<version>.json:
// the run's own summary, the hook records, what Claude Code told the model,
// usage counted once per model message, and the /cost screen's totals. The
// transcript itself stays local (it carries whole requests).
//
//   node --experimental-strip-types .capture/claude-auto-mode-rewrite/promote.mjs <run-dir> [<run-dir>...]
//
// A <run-dir> is the scratch directory probe.mjs made (auto-mode-rewrite-*),
// holding everything this reads: summary.raw.json, transcript.jsonl and the
// screens (screen-afterTurn.txt, screen-cost.txt). Nothing comes from the
// shared HKN_PROBE_OUT copy, which a later run of the same mode overwrites, so
// one run's transcript cannot be paired with another run's screens. A run that
// sent its prompt must have its screens there. Runs already in the committed
// file are kept; a promoted run replaces only its own mode's entry.
//
// Each run's entry is built by promote-run.mjs, which also redacts it once
// more by the run's recorded token digest. The build comes from the runs' summaries (HKN_PROBE_VERSION for run
// directories from before probe.mjs recorded it); no claude binary is run.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { redact } from "../claude-hook-surface/common.mjs";
import { runEntry } from "./promote-run.mjs";

const HERE = resolve(fileURLToPath(new URL(".", import.meta.url)));
const dirs = process.argv.slice(2);
if (dirs.length === 0) throw new Error("pass at least one run directory");
const summaries = dirs.map((dir) => JSON.parse(readFileSync(join(dir, "summary.raw.json"), "utf8")));
const versions = new Set(summaries.map((summary) => summary.version ?? process.env["HKN_PROBE_VERSION"]));
if (versions.has(undefined)) throw new Error("a run's summary records no version: set HKN_PROBE_VERSION");
if (versions.size !== 1) throw new Error(`the runs are of different builds (${[...versions].join(", ")}): promote them separately`);
const [version] = versions;

const path = join(HERE, `observations-${version}.json`);
const record = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : { harness: "claude", version, platform: process.platform, runs: {} };
for (const [index, dir] of dirs.entries()) record.runs[summaries[index].mode] = runEntry(dir, summaries[index]);
writeFileSync(path, redact(JSON.stringify(record, null, 2)) + "\n", "utf8");
console.log(path);
