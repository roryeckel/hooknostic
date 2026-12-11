#!/usr/bin/env node
// The probe's one command hook, registered in the scratch project's
// .claude/settings.json for every event it tees. On PreToolUse it rewrites the
// two calls the prompt names with a bare updatedInput (no permissionDecision),
// the shape hooknostic's Claude adapter emits:
//   Bash `echo HKN-BASH-ORIGINAL`          -> HKN-BASH-REWRITTEN (documented exempt)
//   mcp__hkn_echo__echo HKN-MCP-ORIGINAL   -> HKN-MCP-REWRITTEN  (not documented exempt)
// Every dispatch is appended to <out>/<label>.jsonl, redacted before it is
// written: a paid run passes the credential's digest and length
// (--redact-sha256, --redact-length; redact-secret.mjs), never the credential.
//
//   node hook.mjs <out> <label> [--redact-sha256 <hex> --redact-length <n>]
import { appendFileSync } from "node:fs";
import { join } from "node:path";

import { digestRedactor, readDigestArgs } from "./redact-secret.mjs";

const { target, rest } = readDigestArgs(process.argv.slice(2));
const redact = digestRedactor(target);
const [out, label] = rest;
let raw = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) raw += chunk;
const received = raw.trim() === "" ? null : JSON.parse(raw);

let emitted = null;
if (label === "PreToolUse") {
  const input = received?.tool_input ?? {};
  const command = String(input.command ?? "");
  const text = String(input.text ?? "");
  if (received?.tool_name === "Bash" && command.includes("HKN-BASH-ORIGINAL")) {
    emitted = { hookSpecificOutput: { hookEventName: "PreToolUse", updatedInput: { ...input, command: command.replace("HKN-BASH-ORIGINAL", "HKN-BASH-REWRITTEN") } } };
  } else if (received?.tool_name === "mcp__hkn_echo__echo" && text.includes("HKN-MCP-ORIGINAL")) {
    emitted = { hookSpecificOutput: { hookEventName: "PreToolUse", updatedInput: { ...input, text: text.replace("HKN-MCP-ORIGINAL", "HKN-MCP-REWRITTEN") } } };
  }
}
appendFileSync(join(out, `${label}.jsonl`), redact(JSON.stringify({ at: Date.now(), received, emitted })) + "\n", "utf8");
if (emitted !== null) process.stdout.write(JSON.stringify(emitted));
