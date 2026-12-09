// The Streamable HTTP probe server's answer to one JSON-RPC request
// (startup.mjs serves it on loopback). A legacy (MCP 2025-11-25 or earlier)
// server: a request it does not serve, `server/discover` included, gets
// JSON-RPC error -32601, so a client that probes for MCP 2026-07-28 falls
// back to `initialize`.
export function answer(message) {
  const result = message.method === "initialize" ? { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "synthetic", version: "1.0.0" } }
    : message.method === "tools/list" ? { tools: [] }
    : message.method === "ping" ? {} : undefined;
  return result === undefined
    ? { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } }
    : { jsonrpc: "2.0", id: message.id, result };
}
