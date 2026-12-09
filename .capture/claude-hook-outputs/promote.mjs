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

const PROBES = ["tool-output", "precompact", "session-end"];
const versions = new Set(PROBES.flatMap((probe) => dirs(join(root, probe))));
for (const version of [...versions].sort()) {
  const record = { harness: "claude", version, platform: process.platform, probes: {} };

  const toolOutput = join(root, "tool-output", version);
  for (const name of dirs(toolOutput)) {
    const s = json(join(toolOutput, name, "summary.json"));
    (record.probes["tool-output"] ??= {})[name] = {
      tool: s.tool,
      emitted: s.emitted?.hookSpecificOutput ?? null,
      ...(s.emitted === null ? { toolResponse: short(s.toolResponse, 600) } : {}),
      modelSaw: { replacement: s.modelSaw.replacement, original: s.modelSaw.original, toolResult: short(s.modelSaw.toolResult?.content, 300), isError: s.modelSaw.toolResult?.is_error ?? false },
      exit: s.exit,
    };
  }

  for (const probe of ["precompact", "session-end"]) {
    const base = join(root, probe, version);
    for (const name of dirs(base)) {
      const path = join(base, name, "summary.json");
      if (existsSync(path)) (record.probes[probe] ??= {})[name] = json(path).observation;
    }
  }

  const path = join(HERE, `observations-${version}.json`);
  writeFileSync(path, redact(JSON.stringify(record, null, 2)) + "\n", "utf8");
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
