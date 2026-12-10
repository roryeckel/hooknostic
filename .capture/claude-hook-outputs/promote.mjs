#!/usr/bin/env node
// Promote the probes' output (HKN_PROBE_OUT, default ./captured) to the
// committed record: one compact observations-<version>.json per probed build,
// and, with --fixtures [stem...], the reviewed hook payloads as Claude fixtures
// (account name redacted, canonical from today's decoder). See README.md.
//
//   node --experimental-strip-types .capture/claude-hook-outputs/promote.mjs [--fixtures [stem...]]
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { outDir, redact, REPO } from "./common.mjs";
import { updateRecord } from "./record.mjs";

const { decodeClaude } = await import("../../packages/adapter-claude/src/decode.ts");
const { claudeHarness } = await import("../../packages/adapter-claude/src/harness.ts");

const root = outDir();
const HERE = join(REPO, ".capture/claude-hook-outputs");
const json = (path) => JSON.parse(readFileSync(path, "utf8"));
const rows = (path) =>
  existsSync(path)
    ? readFileSync(path, "utf8")
        .split("\n")
        .filter((line) => line.trim() !== "")
        .map((line) => JSON.parse(line))
    : [];
const dirs = (path) =>
  existsSync(path)
    ? readdirSync(path, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
    : [];
const short = (value, length = 300) => {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text !== undefined && text.length > length ? `${text.slice(0, length)}…` : value;
};

// Over the cap, Claude cuts a PreCompact hook's stdout and appends a marker
// naming the hook's command. Where the compaction request carries one, record
// how many characters of the stdout came before it and the marker itself, the
// command line replaced (it is the probe's scratch path).
const cutMarker = (path, nonce) => {
  if (!existsSync(path) || nonce === undefined) return {};
  const head = `HKN-PRECOMPACT-HEAD-${nonce}`;
  const texts = [];
  const walk = (value) => {
    if (typeof value === "string") {
      if (value.includes(head)) texts.push(value);
    } else if (value !== null && typeof value === "object") for (const child of Object.values(value)) walk(child);
  };
  walk(json(path));
  for (const text of texts) {
    const start = text.indexOf(head);
    const marker = /\n*\[PreCompact hook \[[^\n]*?\] (output cut: [^\]\n]*)\]/.exec(text.slice(start));
    if (marker !== null)
      return { cut: { charactersKept: marker.index, marker: `[PreCompact hook [<command>] ${marker[1]}]` } };
  }
  return {};
};

const PROBES = ["tool-output", "precompact", "precompact-pty", "session-end"];

/**
 * This checkout's output for `version` merged into `record`, the committed
 * one: a later run of some cases replaces those entries and keeps every other
 * one, rather than the file holding only what ./captured happens to have.
 */
function merge(record, version) {

  const toolOutput = join(root, "tool-output", version);
  for (const name of dirs(toolOutput)) {
    const s = json(join(toolOutput, name, "summary.json"));
    (record.probes["tool-output"] ??= {})[name] = {
      tool: s.tool,
      emitted: s.emitted?.hookSpecificOutput ?? null,
      ...(s.emitted === null ? { toolResponse: short(s.toolResponse, 600) } : {}),
      modelSaw: { replacement: s.modelSaw.replacement, original: s.modelSaw.original, toolResult: short(s.modelSaw.toolResult?.content, 300), isError: s.modelSaw.toolResult?.is_error ?? false },
      // A blocking answer's reason: which requests carried it, beside the one
      // that carried the tool result.
      ...(Array.isArray(s.reasonInRequests)
        ? { reason: { inRequests: s.reasonInRequests.map((match) => match.request), toolResultRequest: s.modelSaw.toolResult?.request ?? null } }
        : {}),
      exit: s.exit,
    };
  }

  for (const probe of ["precompact", "precompact-pty", "session-end"]) {
    const base = join(root, probe, version);
    for (const name of dirs(base)) {
      const path = join(base, name, "summary.json");
      if (!existsSync(path)) continue;
      const summary = json(path);
      const observation = { ...summary.observation, ...cutMarker(join(base, name, "compact-requests.json"), summary.nonce) };
      (record.probes[probe] ??= {})[name] = observation;
    }
  }
  return record;
}

const versions = new Set(PROBES.flatMap((probe) => dirs(join(root, probe))));
for (const version of [...versions].sort()) {
  const path = join(HERE, `observations-${version}.json`);
  // Read, merged and replaced whole under the file's lock (record.mjs).
  updateRecord(path, (committed) => {
    const record = committed ?? { harness: "claude", version, platform: process.platform, probes: {} };
    if (record.platform !== process.platform) throw new Error(`${path} was recorded on ${record.platform}, not ${process.platform}`);
    return redact(JSON.stringify(merge(record, version), null, 2)) + "\n";
  });
  console.log(path);
}

if (process.argv.includes("--fixtures")) {
  const FIXTURES = join(REPO, "fixtures/claude/2.1");
  const write = (stem, payload) => {
    const text = redact(JSON.stringify(payload, null, 2)) + "\n";
    const input = JSON.parse(text);
    writeFileSync(join(FIXTURES, `${stem}.input.json`), text, "utf8");
    const { raw, ...canonical } = decodeClaude(input, { targetId: "claude", harnessVersion: claudeHarness.referenceVersion });
    void raw;
    delete canonical.harness.version;
    writeFileSync(join(FIXTURES, `${stem}.canonical.json`), JSON.stringify(canonical, null, 2) + "\n", "utf8");
    console.log(`fixtures/claude/2.1/${stem}`);
  };
  const pick = (path, predicate, what) => {
    const found = rows(path).find((row) => predicate(row.received));
    if (found === undefined) throw new Error(`no ${what} in ${path}`);
    return found.received;
  };
  const only = process.argv.slice(process.argv.indexOf("--fixtures") + 1).filter((arg) => !arg.startsWith("--"));
  const want = (stem) => only.length === 0 || only.includes(stem);
  // The tools' own output shapes, which a replacement has to match.
  if (want("post-tool-mcp"))
    write(
      "post-tool-mcp",
      pick(join(root, "tool-output/2.1.337/mcp-original/captured/PostToolUse.jsonl"), (r) => r?.tool_name?.startsWith("mcp__"), "MCP PostToolUse"),
    );
  if (want("post-tool-read"))
    write(
      "post-tool-read",
      pick(join(root, "tool-output/2.1.337/read-original/captured/PostToolUse.jsonl"), (r) => r?.tool_name === "Read", "Read PostToolUse"),
    );
}
