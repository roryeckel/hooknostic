// The probe's stdio MCP server (probe.mjs writes it into each plugin). A legacy
// (MCP 2025-11-25 or earlier) server: a request it does not serve,
// `server/discover` included, gets JSON-RPC error -32601, so a client that
// probes for MCP 2026-07-28 falls back to `initialize`.
import { createInterface } from "node:readline";
import { appendFileSync } from "node:fs";
const logAt = process.argv.indexOf("--startup-log");
if (logAt !== -1) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.endsWith("_COPY")));
  appendFileSync(process.argv[logAt + 1], JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), env }) + "\n");
}
const send = (message) => process.stdout.write(JSON.stringify(message) + "\n");
const tools = [
  {
    name: "probe_echo",
    description: "Echo a message back, with the server's cwd and argv for capture.",
    inputSchema: { type: "object", properties: { message: { type: "string" } }, required: ["message"] },
  },
];
createInterface({ input: process.stdin }).on("line", (line) => {
  if (line.trim() === "") return;
  const request = JSON.parse(line);
  if (request.method === "initialize") {
    send({ jsonrpc: "2.0", id: request.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "probe", version: "1.0.0" } } });
  } else if (request.method === "tools/list") {
    send({ jsonrpc: "2.0", id: request.id, result: { tools } });
  } else if (request.method === "tools/call") {
    const message = request.params?.arguments?.message ?? "(none)";
    send({ jsonrpc: "2.0", id: request.id, result: { content: [{ type: "text", text: "mcp-echo:" + message + "|cwd=" + process.cwd() + "|argv=" + process.argv.slice(2).join(",") + "|root=" + (process.env.PLUGIN_ROOT ?? "") + "|data=" + (process.env.PLUGIN_DATA ?? "") + "|root_copy=" + (process.env.ROOT_COPY ?? "") + "|data_copy=" + (process.env.DATA_COPY ?? "") + "|ambient_copy=" + (process.env.AMBIENT_COPY ?? "") }] } });
  } else if (request.method === "ping") {
    send({ jsonrpc: "2.0", id: request.id, result: {} });
  } else if (request.id !== undefined) {
    send({ jsonrpc: "2.0", id: request.id, error: { code: -32601, message: "Method not found" } });
  }
});
