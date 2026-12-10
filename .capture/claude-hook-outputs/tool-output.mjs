#!/usr/bin/env node
// Item: which replacement a PostToolUse hook's `updatedToolOutput` (and the
// MCP-only `updatedMCPToolOutput`) puts in front of the model, per tool and per
// value shape. See README.md.
//
//   HOOKNOSTIC_CLAUDE_BIN=<claude> node --experimental-strip-types .capture/claude-hook-outputs/tool-output.mjs [--scratch <dir>] [case...]
//
// Each case is one headless -p run (--dangerously-skip-permissions) whose
// scripted model calls one tool: Bash printing `hkn-original-output`, the
// playback lane's stdio MCP fixture tool (which returns
// `hooknostic-mcp-tool-output`), or Read on a seeded file holding
// `hkn-original-file`. A PostToolUse hook answers that tool only, with a
// replacement carrying a per-run nonce; the next model request's tool_result
// shows which value the model was given. `*-original` cases answer nothing and
// record the tool's own tool_response shape.
// Writes <out>/tool-output/<version>/<case>/ (summary.json, the tee records and
// the redacted stream-json transcript).
import { randomBytes } from "node:crypto";
import { cpSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  outDir,
  readLabel,
  redact,
  REPO,
  requestsCarrying,
  runnerArgs,
  runnerLauncher,
  scratchRoot,
  startModelPlayback,
  toolResults,
  writeJson,
} from "./common.mjs";

const SERVER = join(REPO, "packages/cli/test/mcp-fixture-server.mjs");
const MCP_TOOL = "mcp__hooknostic_fixture__hooknostic_echo";
const ORIGINAL = { bash: "hkn-original-output", mcp: "hooknostic-mcp-tool-output", read: "hkn-original-file" };

const TOOLS = {
  bash: { name: "Bash", step: () => ({ toolName: "Bash", arguments: { command: `node -e "process.stdout.write('hkn-original-output')"`, description: "Playback probe command" } }) },
  mcp: { name: MCP_TOOL, step: () => ({ toolName: "hooknostic_echo", arguments: {} }) },
  read: { name: "Read", step: (project) => ({ toolName: "Read", arguments: { file_path: join(project, "seed.txt") } }) },
};

const post = (fields) => ({ hookSpecificOutput: { hookEventName: "PostToolUse", ...fields } });
const CASES = {
  "bash-original": { tool: "bash" },
  "bash-shape": { tool: "bash", answer: (n) => post({ updatedToolOutput: { stdout: n, stderr: "", interrupted: false, isImage: false } }) },
  "bash-from-response": { tool: "bash", answer: (n) => ({ $fromResponse: { path: ["stdout"], value: n }, ...post({}) }) },
  "bash-string": { tool: "bash", answer: (n) => post({ updatedToolOutput: n }) },
  "bash-stdout-only": { tool: "bash", answer: (n) => post({ updatedToolOutput: { stdout: n } }) },
  "bash-foreign-object": { tool: "bash", answer: (n) => post({ updatedToolOutput: { text: n } }) },
  "bash-mcp-field": { tool: "bash", answer: (n) => post({ updatedMCPToolOutput: n }) },
  "mcp-original": { tool: "mcp" },
  "mcp-string": { tool: "mcp", answer: (n) => post({ updatedToolOutput: n }) },
  "mcp-blocks": { tool: "mcp", answer: (n) => post({ updatedToolOutput: [{ type: "text", text: n }] }) },
  "mcp-object": { tool: "mcp", answer: (n) => post({ updatedToolOutput: { text: n } }) },
  "mcp-legacy": { tool: "mcp", answer: (n) => post({ updatedMCPToolOutput: n }) },
  "read-original": { tool: "read" },
  "read-from-response": { tool: "read", answer: (n) => ({ $fromResponse: { path: ["file", "content"], value: n }, ...post({}) }) },
  "read-string": { tool: "read", answer: (n) => post({ updatedToolOutput: n }) },
  // 2026-12-09. Is isImage required of a Bash replacement?
  "bash-shape-no-isimage": { tool: "bash", answer: (n) => post({ updatedToolOutput: { stdout: n, stderr: "", interrupted: false } }) },
  // Can one JSON answer both replace the output and stop the continuation
  // (top-level decision "block" with a reason, PostToolUse decision control)?
  "bash-shape-block": {
    tool: "bash",
    answer: (n) => ({ decision: "block", reason: reasonOf(n), ...post({ updatedToolOutput: { stdout: n, stderr: "", interrupted: false, isImage: false } }) }),
  },
  "mcp-string-block": { tool: "mcp", answer: (n) => ({ decision: "block", reason: reasonOf(n), ...post({ updatedToolOutput: n }) }) },
  // 2026-12-09, later. The schema's last required field alone: stdout and stderr, no interrupted.
  "bash-no-interrupted": { tool: "bash", answer: (n) => post({ updatedToolOutput: { stdout: n, stderr: "" } }) },
  // An optional field of the wrong type, and a field the schema does not name.
  "bash-bad-optional": {
    tool: "bash",
    answer: (n) => post({ updatedToolOutput: { stdout: n, stderr: "", interrupted: false, noOutputExpected: "no" } }),
  },
  "bash-unknown-field": {
    tool: "bash",
    answer: (n) => post({ updatedToolOutput: { stdout: n, stderr: "", interrupted: false, hknUnknownField: 1 } }),
  },
  // A text block without its text: does the build that sizes blocks by text.length take it?
  "mcp-block-no-text": { tool: "mcp", answer: () => post({ updatedToolOutput: [{ type: "text" }] }) },
};
/** The reason a blocking answer carries, distinct from its replacement's nonce. */
function reasonOf(nonce) {
  return nonce.replace("HKN-REPLACED-", "HKN-REASON-");
}
const { cases, scratch } = runnerArgs(Object.keys(CASES));

// Every child runs through the launcher, with a home, application data, temp
// and config inside the scratch folder, checked before each launch: binary
// discovery, --version, each project's git init, and Claude Code (with the
// MCP fixture server it starts).
const launch = runnerLauncher(scratch);
const binary = launch.binary();
const version = launch.version(binary);

for (const name of cases) {
  const spec = CASES[name];
  const tool = TOOLS[spec.tool];
  const nonce = `HKN-REPLACED-${randomBytes(4).toString("hex")}`;
  const answer = spec.answer === undefined ? null : { $onlyTool: tool.name, ...spec.answer(nonce) };
  const r = launch.prepareRun(scratchRoot(scratch), `tool-output-${name}`, { PostToolUse: [{ label: "PostToolUse" }] }, { PostToolUse: answer });
  writeFileSync(join(r.project, "seed.txt"), "hkn-original-file\n", "utf8");
  const mcpConfig = join(r.dir, "mcp.json");
  writeFileSync(mcpConfig, JSON.stringify({ mcpServers: { hooknostic_fixture: { type: "stdio", command: "node", args: [SERVER] } } }));
  const server = await startModelPlayback("anthropic-messages", "rewrite", [{ kind: "tool", ...tool.step(r.project) }, { kind: "text" }]);
  let result;
  try {
    result = await launch.runProcess(
      binary,
      [
        "-p",
        "Use the requested tool once.",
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
        "--dangerously-skip-permissions",
      ],
      { cwd: r.project, env: launch.claudeEnv(server.baseUrl, r.configDir), timeoutMs: 150_000 },
    ).catch((error) => ({ code: "timeout", stdout: String(error.message), stderr: "" }));
  } finally {
    await server.close();
  }
  const posts = readLabel(r.captured, "PostToolUse").filter((record) => record.received?.tool_name === tool.name);
  const results = toolResults(server.requests).filter((part) => !JSON.stringify(part.content).includes("tool_reference"));
  const last = results.at(-1);
  const lastText = JSON.stringify(last?.content ?? null);
  const summary = {
    harness: "claude",
    version,
    platform: process.platform,
    case: name,
    tool: tool.name,
    nonce,
    emitted: posts[0]?.emitted ?? null,
    postToolUseFired: posts.length,
    toolResponse: posts[0]?.received?.tool_response,
    exit: result.code,
    modelSaw: {
      toolResult: last === undefined ? null : { request: last.index, is_error: last.is_error ?? false, content: last.content },
      replacement: lastText.includes(nonce),
      original: lastText.includes(ORIGINAL[spec.tool]),
    },
    nonceInRequests: requestsCarrying(server.requests, nonce).map((match) => match.index),
    reasonInRequests: requestsCarrying(server.requests, reasonOf(nonce)).map((match) => ({ request: match.index, excerpt: match.excerpt })),
    requests: server.requests.length,
    hookNotices: result.stdout
      .split("\n")
      .filter((line) => /"subtype":"(?:hook_response|informational)"|hook.{0,20}(?:error|invalid)/i.test(line))
      .map((line) => redact(line).slice(0, 600)),
    playbackErrors: server.errors,
    // Changes to the real ~/.claude top level or ~/.claude.json during this run, writer unknown.
    realHome: launch.takeRealHomeChanges(),
  };
  const dest = outDir("tool-output", version, name);
  writeJson(join(dest, "summary.json"), summary);
  writeFileSync(join(dest, "stream.jsonl"), redact(result.stdout), "utf8");
  if (result.stderr) writeFileSync(join(dest, "stderr.txt"), redact(result.stderr), "utf8");
  cpSync(r.captured, join(dest, "captured"), { recursive: true });
  console.log(
    `[${version} ${name}] exit=${result.code} post=${posts.length} modelSaw: replacement=${summary.modelSaw.replacement} original=${summary.modelSaw.original} ` +
      `result=${redact(lastText).slice(0, 140)}`,
  );
}
