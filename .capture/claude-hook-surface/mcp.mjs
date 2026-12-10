#!/usr/bin/env node
// Item: the `mcp_server { name, source }` object Claude Code adds to MCP tool
// events (documented from 2.1.274). See README.md.
//
//   HOOKNOSTIC_CLAUDE_BIN=<claude> node --experimental-strip-types .capture/claude-hook-surface/mcp.mjs
//
// Two -p runs call the playback lane's stdio MCP fixture server
// (packages/cli/test/mcp-fixture-server.mjs), configured through
// --strict-mcp-config --mcp-config as the lane does. `bypass` tees PreToolUse
// and PostToolUse; `manual` also tees the PermissionRequest that the prompting
// mode raises for the MCP tool (nobody answers it, so the call is refused).
// Writes <out>/mcp/<version>/<run>/.
import { cpSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  claudeBinary,
  claudeVersion,
  outDir,
  prepareRun,
  probeEnv,
  readLabel,
  redact,
  REPO,
  runProcess,
  scratchRoot,
  startModelPlayback,
  writeJson,
} from "./common.mjs";

const binary = claudeBinary();
const version = claudeVersion(binary);
const SERVER = join(REPO, "packages/cli/test/mcp-fixture-server.mjs");
const RUNS = { bypass: ["--dangerously-skip-permissions"], manual: ["--permission-mode", "manual"] };

for (const [name, modeArgs] of Object.entries(RUNS)) {
  const r = prepareRun(scratchRoot(), `mcp-${name}`, {
    PreToolUse: [{ label: "PreToolUse" }],
    PostToolUse: [{ label: "PostToolUse" }],
    PermissionRequest: [{ label: "PermissionRequest" }],
  });
  const mcpConfig = join(r.dir, "mcp.json");
  writeFileSync(
    mcpConfig,
    JSON.stringify({ mcpServers: { hooknostic_fixture: { type: "stdio", command: "node", args: [SERVER] } } }),
    "utf8",
  );
  const server = await startModelPlayback("anthropic-messages", "rewrite", [
    { kind: "tool", toolName: "hooknostic_echo", arguments: {} },
    { kind: "text" },
  ]);
  let result;
  try {
    result = await runProcess(
      binary,
      [
        "-p",
        "Call the fixture MCP tool once.",
        "--model",
        "hooknostic-playback",
        "--output-format",
        "stream-json",
        "--verbose",
        "--max-turns",
        "6",
        "--strict-mcp-config",
        "--mcp-config",
        mcpConfig,
        ...modeArgs,
      ],
      { cwd: r.project, env: probeEnv(server.baseUrl, r.configDir), timeoutMs: 150_000 },
    ).catch((error) => ({ code: "timeout", stdout: String(error.message), stderr: "" }));
  } finally {
    await server.close();
  }
  const brief = (label) =>
    readLabel(r.captured, label).map(({ received }) => ({
      tool_name: received?.tool_name,
      mcp_server: received?.mcp_server,
      keys: Object.keys(received ?? {}),
    }));
  const summary = {
    harness: "claude",
    version,
    platform: process.platform,
    run: name,
    args: modeArgs,
    exit: result.code,
    PreToolUse: brief("PreToolUse"),
    PostToolUse: brief("PostToolUse"),
    PermissionRequest: brief("PermissionRequest"),
    playbackErrors: server.errors,
  };
  const dest = outDir("mcp", version, name);
  writeJson(join(dest, "summary.json"), summary);
  writeFileSync(join(dest, "stream.jsonl"), redact(result.stdout), "utf8");
  cpSync(r.captured, join(dest, "captured"), { recursive: true });
  const show = (records) => records.map((record) => `${record.tool_name}${record.mcp_server ? JSON.stringify(record.mcp_server) : ""}`).join(" ");
  console.log(
    `[${version} ${name}] exit=${result.code} pre=${show(summary.PreToolUse)} post=${show(summary.PostToolUse)} permission=${show(summary.PermissionRequest)}`,
  );
}
