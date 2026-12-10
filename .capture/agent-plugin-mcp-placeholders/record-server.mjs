import { appendFileSync } from "node:fs";
import { basename } from "node:path";
// Where to write: PLACEHOLDER_RECORDER_OUT, which probe.mjs declares in this
// server's own env block with a file in its run folder (in the committed
// observations, a declared literal reached the child under Claude, OpenCode
// and Codex: SIBLING_BOTH in observations.json). Never the temporary folder: the launch redirects it, so a
// path computed from it is not the one the probe reads. Unset, nothing is written.
const OUT = process.env.PLACEHOLDER_RECORDER_OUT;
if (!OUT) {
  process.stderr.write("placeholder-recorder: no destination: PLACEHOLDER_RECORDER_OUT is not set\n");
  process.exit(1);
}
appendFileSync(OUT, JSON.stringify({
  at: new Date().toISOString(),
  commandLabel: process.argv[2],
  args: process.argv.slice(3),
  cwd: basename(process.cwd()),
  env: Object.fromEntries(["PLUGIN_ROOT", "PLUGIN_DATA", "RESERVED_ROOT", "RESERVED_DATA", "KNOWN_REFERENCE", "UNKNOWN_REFERENCE", "DEFAULTED_KNOWN", "DEFAULTED_UNKNOWN", "SIBLING_BOTH", "SIBLING_ONLY", "BOTH_REFERENCE", "ONLY_REFERENCE"].map((name) => [name, process.env[name] ?? null])),
}) + "\n", "utf8");
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let newline;
  while ((newline = buffer.indexOf("\n")) !== -1) {
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    if (line === "") continue;
    let message;
    try { message = JSON.parse(line); } catch { continue; }
    if (message.id === undefined) continue;
    // A legacy (MCP 2025-11-25 or earlier) server: a request it does not
    // serve, `server/discover` included, gets JSON-RPC error -32601, so a
    // client that probes for MCP 2026-07-28 falls back to `initialize`.
    const result = message.method === "initialize"
      ? { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "placeholder-recorder", version: "1.0.0" } }
      : message.method === "tools/list" ? { tools: [] }
      : message.method === "ping" ? {} : undefined;
    process.stdout.write(JSON.stringify(result === undefined
      ? { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } }
      : { jsonrpc: "2.0", id: message.id, result }) + "\n");
  }
});
