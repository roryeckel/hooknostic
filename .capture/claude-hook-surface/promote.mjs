#!/usr/bin/env node
// Promote the probes' output (HKN_PROBE_OUT, default ./captured) to the
// committed record: one compact observations-<version>.json per probed build,
// and, with --fixtures, the reviewed hook payloads as Claude fixtures (account
// name redacted, canonical from today's decoder). See README.md.
//
//   node --experimental-strip-types .capture/claude-hook-surface/promote.mjs [--into <dir>] [--fixtures]
//
// The probes' output is read as it is (outRoot): a populated folder is what
// it promotes. --into names where observations-<version>.json go (default:
// this folder, the committed record).
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { outRoot, redact, REPO } from "./common.mjs";

const { decodeClaude } = await import("../../packages/adapter-claude/src/decode.ts");
const { claudeHarness } = await import("../../packages/adapter-claude/src/harness.ts");

const root = outRoot();
const HERE = join(REPO, ".capture/claude-hook-surface");
const intoAt = process.argv.indexOf("--into");
if (intoAt !== -1 && !process.argv[intoAt + 1]) throw new Error("--into needs a folder");
const INTO = intoAt === -1 ? HERE : resolve(process.argv[intoAt + 1]);
const json = (path) => JSON.parse(readFileSync(path, "utf8"));
const rows = (path) =>
  existsSync(path)
    ? readFileSync(path, "utf8")
        .split("\n")
        .filter((line) => line.trim() !== "")
        .map((line) => JSON.parse(line))
    : [];
const dirs = (path) => (existsSync(path) ? readdirSync(path, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name) : []);
const short = (text, length = 240) => (typeof text === "string" && text.length > length ? `${text.slice(0, length)}…` : text);

const versions = new Set(["permission-context-pty", "permission-headless", "monitor", "mcp"].flatMap((probe) => dirs(join(root, probe))));
for (const version of [...versions].sort()) {
  const record = { harness: "claude", version, platform: process.platform, probes: {} };

  const pty = join(root, "permission-context-pty", version);
  for (const variant of dirs(pty)) {
    const s = json(join(pty, variant, "summary.json"));
    // Which recorded requests were agent turns (they carry tools): auxiliary
    // requests such as session titling never carry hook context.
    const requests = json(join(pty, variant, "requests.json"));
    (record.probes["permission-context-pty"] ??= {})[variant] = {
      emitted: s.emitted,
      permissionRequestFired: s.permissionRequestFired,
      permissionRequestKeys: s.permissionRequestKeys[0],
      permissionMode: s.permissionMode,
      nativePromptRendered: s.steps.find((step) => step.step === "native-prompt")?.rendered,
      marker: s.marker,
      agentRequests: requests.flatMap((request, index) => (Array.isArray(request.tools) && request.tools.length > 0 ? [index] : [])),
      deliveredIn: Object.fromEntries(Object.entries(s.delivered).map(([key, matches]) => [key, matches.map((match) => match.index)])),
      hookErrorOnScreen: s.hookErrorOnScreen,
      ...(s.error ? { error: s.error } : {}),
    };
  }

  const headless = join(root, "permission-headless", version);
  for (const run of dirs(headless)) {
    const s = json(join(headless, run, "summary.json"));
    (record.probes["permission-headless"] ??= {})[run] = {
      args: s.args,
      permissionAnswer: s.permissionAnswer,
      exit: s.exit,
      preToolUsePermissionMode: s.preToolUse[0]?.permission_mode,
      permissionRequestFired: s.permissionRequest.length,
      permissionRequestKeys: s.permissionRequest[0]?.keys,
      marker: s.marker,
      toolResult: short(s.toolResults.at(-1)),
      ...(s.denyMessageInRequests ? { denyMessageInRequests: s.denyMessageInRequests.map((match) => match.index) } : {}),
    };
  }

  const monitor = join(root, "monitor", version);
  if (existsSync(join(monitor, "discovery.json"))) {
    const d = json(join(monitor, "discovery.json"));
    record.probes.monitor = {
      discovery: {
        firstRequestTools: d.firstRequestTools.map((tool) => tool.name),
        monitorAdvertisedInRequest: d.monitorAdvertisedIn,
        inputSchema: d.monitor?.input_schema ?? null,
      },
    };
    for (const name of dirs(monitor)) {
      const s = json(join(monitor, name, "summary.json"));
      record.probes.monitor[name] = {
        mode: s.mode,
        exit: s.exit,
        marker: s.marker,
        ...(s.wsConnections !== undefined ? { wsConnections: s.wsConnections } : {}),
        hooks: Object.fromEntries(
          Object.entries(s.hooks).map(([label, records]) => [
            label,
            records.map((r) => ({
              tool_name: r.tool_name,
              tool_input_keys: Object.keys(r.tool_input ?? {}),
              tool_use_id: r.tool_use_id,
              keys: r.keys,
              ...(r.emitted ? { emitted: r.emitted } : {}),
            })),
          ]),
        ),
        lastToolResult: short(s.toolResults.at(-1)),
      };
    }
  }

  const mcp = join(root, "mcp", version);
  for (const run of dirs(mcp)) {
    const s = json(join(mcp, run, "summary.json"));
    (record.probes.mcp ??= {})[run] = {
      args: s.args,
      exit: s.exit,
      PreToolUse: s.PreToolUse,
      PostToolUse: s.PostToolUse,
      PermissionRequest: s.PermissionRequest,
    };
  }

  const path = join(INTO, `observations-${version}.json`);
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
  // The reference build, interactive: the shape every rating rests on.
  if (want("permission-request"))
    write(
      "permission-request",
      pick(join(root, "permission-context-pty/2.1.238/context-only/captured/PermissionRequest.jsonl"), (r) => r?.tool_name === "Bash", "Bash PermissionRequest"),
    );
  // Headless -p on a newer build, for an MCP tool: carries mcp_server.
  if (want("permission-request-mcp"))
    write(
      "permission-request-mcp",
      pick(join(root, "mcp/2.1.337/manual/captured/PermissionRequest.jsonl"), (r) => r?.tool_name?.startsWith("mcp__"), "MCP PermissionRequest"),
    );
  if (want("pre-tool-mcp"))
    write(
      "pre-tool-mcp",
      pick(join(root, "mcp/2.1.337/bypass/captured/PreToolUse.jsonl"), (r) => r?.tool_name?.startsWith("mcp__"), "MCP PreToolUse"),
    );
  // A WebSocket watch under the same matcher: no command, a ws source.
  if (want("pre-tool-monitor-ws"))
    write(
      "pre-tool-monitor-ws",
      pick(
        join(root, "monitor/2.1.337/ws-observe/captured/PreToolUse-monitor-matcher.jsonl"),
        (r) => r?.tool_name === "Monitor",
        "Monitor WebSocket PreToolUse",
      ),
    );
  // The generated shell matcher once Monitor is named in it: Monitor's own input.
  if (want("pre-tool-monitor"))
    write(
      "pre-tool-monitor",
      pick(
        join(root, "monitor/2.1.337/observe-monitor-matcher/captured/PreToolUse-monitor-matcher.jsonl"),
        (r) => r?.tool_name === "Monitor",
        "Monitor PreToolUse",
      ),
    );
}
