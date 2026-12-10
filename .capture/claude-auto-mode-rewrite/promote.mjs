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
// The build comes from the runs' summaries (HKN_PROBE_VERSION for run
// directories from before probe.mjs recorded it); no claude binary is run.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { redact } from "../claude-hook-surface/common.mjs";

const HERE = resolve(fileURLToPath(new URL(".", import.meta.url)));
const rows = (path) =>
  existsSync(path)
    ? readFileSync(path, "utf8")
        .split("\n")
        .filter((line) => line.trim() !== "")
        .map((line) => JSON.parse(line))
    : [];
const dirs = process.argv.slice(2);
if (dirs.length === 0) throw new Error("pass at least one run directory");
const summaries = dirs.map((dir) => JSON.parse(readFileSync(join(dir, "summary.raw.json"), "utf8")));
const versions = new Set(summaries.map((summary) => summary.version ?? process.env["HKN_PROBE_VERSION"]));
if (versions.has(undefined)) throw new Error("a run's summary records no version: set HKN_PROBE_VERSION");
if (versions.size !== 1) throw new Error(`the runs are of different builds (${[...versions].join(", ")}): promote them separately`);
const [version] = versions;

/** One of the run's own screens, as lines; missing is an error once the prompt went out. */
const screenLines = (dir, summary, name) => {
  const file = join(dir, `screen-${name}.txt`);
  if (existsSync(file)) return readFileSync(file, "utf8").split("\n");
  if (summary.promptSent) throw new Error(`${file} is missing: promote reads each run's screens from its own directory`);
  return [];
};

const path = join(HERE, `observations-${version}.json`);
const record = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : { harness: "claude", version, platform: process.platform, runs: {} };
for (const [index, dir] of dirs.entries()) {
  const summary = summaries[index];
  const transcript = rows(join(dir, "transcript.jsonl"));
  const messages = [
    ...new Map(transcript.filter((entry) => entry.type === "assistant" && entry.message?.usage).map((entry) => [entry.message.id, entry.message])).values(),
  ];
  const usage = messages.map(({ id, model, usage: u }) => ({
    id,
    model,
    input_tokens: u.input_tokens ?? 0,
    output_tokens: u.output_tokens ?? 0,
    cache_creation_input_tokens: u.cache_creation_input_tokens ?? 0,
    cache_read_input_tokens: u.cache_read_input_tokens ?? 0,
  }));
  const totals = usage.reduce(
    (sum, u) => Object.fromEntries(Object.keys(sum).map((key) => [key, sum[key] + u[key]])),
    { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
  );
  const finalText = transcript
    .filter((entry) => entry.type === "assistant")
    .flatMap((entry) => (Array.isArray(entry.message?.content) ? entry.message.content : []))
    .filter((part) => part?.type === "text")
    .map((part) => part.text);
  const cost = screenLines(dir, summary, "cost")
    .map((line) => line.trim())
    .filter((line) => /^(Estimated cost|Total duration|claude-|hooknostic-)/.test(line));
  const afterTurn = screenLines(dir, summary, "afterTurn")
    .map((line) => line.trimEnd())
    .filter((line) => /Bash\(|Not run|Allowed by auto mode|⎿\s+HKN-|auto mode on|Update installed|mcp__|hkn_echo/.test(line));
  record.runs[summary.mode] = {
    ...(summary.binary === undefined ? {} : { binary: summary.binary }),
    command: summary.command,
    env: summary.env,
    prompt: summary.prompt,
    ...(summary.featureFlags == null ? {} : { featureFlags: summary.featureFlags }),
    ...(summary.autoModeServerBeforePrompt === undefined ? {} : { autoModeServerBeforePrompt: summary.autoModeServerBeforePrompt }),
    ...(summary.autoModeServerAfterTurn === undefined ? {} : { autoModeServerAfterTurn: summary.autoModeServerAfterTurn }),
    ...(summary.otherBilledModels === undefined ? {} : { otherBilledModels: summary.otherBilledModels }),
    promptSent: summary.promptSent,
    exitedOnItsOwn: summary.exitedOnItsOwn,
    ...(summary.error ? { error: summary.error } : {}),
    preToolUse: summary.preToolUse,
    postToolUse: summary.postToolUse.map(({ tool, input, response }) => ({ tool, input, response })),
    permissionDenied: summary.permissionDenied.map(({ tool_name, tool_input, reason, permission_mode }) => ({ tool_name, tool_input, reason, permission_mode })),
    permissionRequest: summary.permissionRequest,
    mcpServerRan: summary.mcpServerRan,
    toolUses: summary.toolUses,
    toolResults: summary.toolResults,
    denialTextSeen: summary.denialTextSeen,
    finalText,
    screenAfterTurn: afterTurn,
    usagePerMessage: usage,
    totals,
    costScreen: cost,
    configChanges: summary.configChanges,
    ...(summary.realHomeChanges === undefined ? {} : { realHomeChanges: summary.realHomeChanges, pinnedBinaryUnchanged: summary.pinnedBinaryUnchanged }),
  };
}
writeFileSync(path, redact(JSON.stringify(record, null, 2)) + "\n", "utf8");
console.log(path);
