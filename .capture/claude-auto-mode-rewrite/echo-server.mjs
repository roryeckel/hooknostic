#!/usr/bin/env node
// A minimal stdio MCP server with one tool, `echo`, whose call the probe's
// PreToolUse hook rewrites. It appends every tools/call's arguments to
// HKN_ECHO_LOG, so what actually ran is recorded independently of Claude.
// Each log line is redacted before it is written: a paid run passes the
// credential's digest and length as arguments (--redact-sha256,
// --redact-length; redact-secret.mjs), never the credential.
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

import { digestRedactor, readDigestArgs } from "./redact-secret.mjs";

const redact = digestRedactor(readDigestArgs(process.argv.slice(2)).target);
const log = process.env["HKN_ECHO_LOG"];
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");

createInterface({ input: process.stdin }).on("line", (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (message.id === undefined) return;
  if (message.method === "initialize") {
    send({
      id: message.id,
      result: {
        protocolVersion: message.params?.protocolVersion ?? "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "hkn-echo", version: "1.0.0" },
      },
    });
  } else if (message.method === "tools/list") {
    send({
      id: message.id,
      result: {
        tools: [
          {
            name: "echo",
            description: "Echo the given text back.",
            inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
          },
        ],
      },
    });
  } else if (message.method === "tools/call") {
    const text = String(message.params?.arguments?.text ?? "");
    if (log) appendFileSync(log, redact(JSON.stringify({ at: Date.now(), arguments: message.params?.arguments ?? null })) + "\n");
    send({ id: message.id, result: { content: [{ type: "text", text: `echo: ${text}` }] } });
  } else {
    send({ id: message.id, error: { code: -32601, message: `method not found: ${message.method}` } });
  }
});
