// Writes one record per start next to itself, then answers the MCP handshake
// so `claude mcp list` reports the server connected (stdio.test.ts copies it).
// A legacy (MCP 2025-11-25 or earlier) server: a request it does not serve,
// `server/discover` included, gets JSON-RPC error -32601, so a client that
// probes for MCP 2026-07-28 falls back to `initialize`.
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const [label, ...argv] = process.argv.slice(2);
appendFileSync(new URL("./records.jsonl", import.meta.url), JSON.stringify({
  label, argv, cwd: process.cwd(),
  env: Object.fromEntries(["CAPTURE_ENV", "PLUGIN_ROOT", "CLAUDE_PROJECT_DIR"].map((name) => [name, process.env[name] ?? null])),
}) + "\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  let message; try { message = JSON.parse(line); } catch { return; }
  if (message.id === undefined) return;
  const result = message.method === "initialize"
    ? { protocolVersion: message.params?.protocolVersion ?? "2025-06-18", capabilities: {}, serverInfo: { name: "hooknostic-stdio-probe", version: "1.0.0" } }
    : message.method === "tools/list" ? { tools: [] }
    : message.method === "ping" ? {} : undefined;
  process.stdout.write(JSON.stringify(result === undefined
    ? { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } }
    : { jsonrpc: "2.0", id: message.id, result }) + "\n");
});
