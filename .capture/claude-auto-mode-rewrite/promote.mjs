#!/usr/bin/env node
// Promote one probe run to the committed record, observations-<version>.json:
// the run's own summary, the hook records, what Claude Code told the model,
// usage counted once per model message, and the /cost screen's totals. The
// transcript itself stays local (it carries whole requests).
//
//   node --experimental-strip-types .capture/claude-auto-mode-rewrite/promote.mjs <run-dir> [<run-dir>...]
//
// A <run-dir> is the scratch directory probe.mjs made (auto-mode-rewrite-*),
// holding summary.raw.json and transcript.jsonl; the screens come from
// HKN_PROBE_OUT (default ./captured)/<version>/<mode>.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { claudeBinary, claudeVersion, redact } from "../claude-hook-surface/common.mjs";

const HERE = resolve(fileURLToPath(new URL(".", import.meta.url)));
const rows = (path) =>
  existsSync(path)
    ? readFileSync(path, "utf8")
        .split("\n")
        .filter((line) => line.trim() !== "")
        .map((line) => JSON.parse(line))
    : [];
const version = process.env["HKN_PROBE_VERSION"] ?? claudeVersion(claudeBinary());
const out = process.env["HKN_PROBE_OUT"] ?? join(HERE, "captured");

const record = { harness: "claude", version, platform: process.platform, runs: {} };
for (const dir of process.argv.slice(2)) {
  const summary = JSON.parse(readFileSync(join(dir, "summary.raw.json"), "utf8"));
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
  const costScreen = join(out, version, summary.mode, "screen-cost.txt");
  const cost = existsSync(costScreen)
    ? readFileSync(costScreen, "utf8")
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => /^(Estimated cost|Total duration|claude-|hooknostic-)/.test(line))
    : [];
  const afterTurn = join(out, version, summary.mode, "screen-afterTurn.txt");
  record.runs[summary.mode] = {
    command: summary.command,
    env: summary.env,
    prompt: summary.prompt,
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
    screenAfterTurn: existsSync(afterTurn)
      ? readFileSync(afterTurn, "utf8")
          .split("\n")
          .map((line) => line.trimEnd())
          .filter((line) => /Bash\(|Not run|auto mode on|Update installed|mcp__|hkn_echo/.test(line))
      : [],
    usagePerMessage: usage,
    totals,
    costScreen: cost,
    configChanges: summary.configChanges,
  };
}
const path = join(HERE, `observations-${version}.json`);
writeFileSync(path, redact(JSON.stringify(record, null, 2)) + "\n", "utf8");
console.log(path);
