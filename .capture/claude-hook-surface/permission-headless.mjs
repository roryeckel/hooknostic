#!/usr/bin/env node
// Item: does PermissionRequest fire in headless `-p`, and under which
// permission modes? Does its decision take effect there? See README.md.
//
//   HOOKNOSTIC_CLAUDE_BIN=<claude> node --experimental-strip-types .capture/claude-hook-surface/permission-headless.mjs [mode...]
//
// Per mode, one observe-only run: PreToolUse, PermissionRequest and PostToolUse
// tee their payloads and answer nothing; the scripted Bash call would write a
// marker. Then, for every mode in which PermissionRequest fired, one run whose
// PermissionRequest hook allows and one whose hook denies with a nonce message.
// Writes <out>/permission-headless/<version>/<run>/ (summary.json, the tee
// records, and the redacted stream-json transcript).
import { randomBytes } from "node:crypto";
import { cpSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  claudeBinary,
  claudeVersion,
  outDir,
  prepareRun,
  probeEnv,
  readLabel,
  readMarker,
  redact,
  requestsCarrying,
  runProcess,
  scratchRoot,
  startModelPlayback,
  writeJson,
} from "./common.mjs";
import { parseRunnerArgs } from "./args.mjs";

// Read before anything starts Claude: the version probe below comes first.
const MODE_NAMES = ["none", "manual", "default", "acceptEdits", "dontAsk", "auto", "bypass"];
const { scratch, cases: modes } = parseRunnerArgs(process.argv.slice(2), MODE_NAMES);

const binary = claudeBinary();
const version = claudeVersion(binary);
const MARKER = "hkn-headless-marker.txt";
const MODES = {
  none: [],
  manual: ["--permission-mode", "manual"],
  default: ["--permission-mode", "default"],
  acceptEdits: ["--permission-mode", "acceptEdits"],
  dontAsk: ["--permission-mode", "dontAsk"],
  auto: ["--permission-mode", "auto"],
  bypass: ["--dangerously-skip-permissions"],
};
if (JSON.stringify(Object.keys(MODES)) !== JSON.stringify(MODE_NAMES)) throw new Error("MODE_NAMES must list MODES");

async function run(name, modeArgs, permissionAnswer) {
  const nonce = randomBytes(4).toString("hex");
  const answer =
    typeof permissionAnswer === "function" ? permissionAnswer(nonce) : (permissionAnswer ?? null);
  const r = prepareRun(
    scratchRoot(scratch),
    `headless-${name}`,
    {
      PreToolUse: [{ label: "PreToolUse" }],
      PermissionRequest: [{ label: "PermissionRequest" }],
      PostToolUse: [{ label: "PostToolUse" }],
      PostToolUseFailure: [{ label: "PostToolUseFailure" }],
    },
    { PermissionRequest: answer },
  );
  const server = await startModelPlayback("anthropic-messages", "rewrite", [
    { kind: "tool", disposition: "rewrite", marker: MARKER },
    { kind: "text" },
  ]);
  let result;
  try {
    result = await runProcess(
      binary,
      [
        "-p",
        "Use the shell tool once to create the marker file.",
        "--model",
        "hooknostic-playback",
        "--output-format",
        "stream-json",
        "--verbose",
        "--max-turns",
        "4",
        ...modeArgs,
      ],
      { cwd: r.project, env: probeEnv(server.baseUrl, r.configDir), timeoutMs: 150_000 },
    ).catch((error) => ({ code: "timeout", stdout: String(error.message), stderr: "" }));
  } finally {
    await server.close();
  }
  const permission = readLabel(r.captured, "PermissionRequest");
  const pre = readLabel(r.captured, "PreToolUse");
  const summary = {
    harness: "claude",
    version,
    platform: process.platform,
    run: name,
    args: modeArgs,
    permissionAnswer: answer,
    exit: result.code,
    preToolUse: pre.map(({ received }) => ({
      permission_mode: received?.permission_mode,
      tool_name: received?.tool_name,
    })),
    permissionRequest: permission.map(({ received }) => ({
      permission_mode: received?.permission_mode,
      tool_name: received?.tool_name,
      keys: Object.keys(received ?? {}),
    })),
    postToolUse: readLabel(r.captured, "PostToolUse").length,
    postToolUseFailure: readLabel(r.captured, "PostToolUseFailure").map(({ received }) => received?.error),
    marker: readMarker(r.project, MARKER),
    modelRequests: server.requests.length,
    agentTurns: server.turnCount,
    playbackErrors: server.errors,
    denyMessageInRequests: answer?.hookSpecificOutput?.decision?.message
      ? requestsCarrying(server.requests, answer.hookSpecificOutput.decision.message)
      : undefined,
    toolResults: server.requests
      .flatMap((request) => (Array.isArray(request?.messages) ? request.messages : []))
      .flatMap((message) => (Array.isArray(message?.content) ? message.content : []))
      .filter((part) => part?.type === "tool_result")
      .map((part) => redact(JSON.stringify(part.content)).slice(0, 400)),
  };
  const dest = outDir("permission-headless", version, name);
  writeJson(join(dest, "summary.json"), summary);
  writeFileSync(join(dest, "stream.jsonl"), redact(result.stdout), "utf8");
  if (result.stderr) writeFileSync(join(dest, "stderr.txt"), redact(result.stderr), "utf8");
  cpSync(r.captured, join(dest, "captured"), { recursive: true });
  console.log(
    `[${version} ${name}] exit=${result.code} PreToolUse=${pre.length} PermissionRequest=${permission.length} ` +
      `mode=${permission[0]?.received?.permission_mode ?? pre[0]?.received?.permission_mode} marker=${summary.marker}`,
  );
  return summary;
}

const fired = [];
for (const mode of modes) {
  const summary = await run(`observe-${mode}`, MODES[mode]);
  if (summary.permissionRequest.length > 0) fired.push(mode);
}
for (const mode of fired) {
  await run(`allow-${mode}`, MODES[mode], {
    hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } },
  });
  await run(`deny-${mode}`, MODES[mode], (nonce) => ({
    hookSpecificOutput: {
      hookEventName: "PermissionRequest",
      decision: { behavior: "deny", message: `HKN-DENY-${nonce}` },
    },
  }));
}
console.log(`PermissionRequest fired in: ${fired.join(", ") || "(none)"}`);
