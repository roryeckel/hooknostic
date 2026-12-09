// The Streamable HTTP placeholder server's answer to one JSON-RPC request,
// as `name` (probe.mjs and package-remote.test.ts serve it on loopback). A
// legacy (MCP 2025-11-25 or earlier) server: a request it does not serve,
// `server/discover` included, gets JSON-RPC error -32601, so a client that
// probes for MCP 2026-07-28 falls back to `initialize`.
export function answer(rpc, name) {
  const result =
    rpc.method === "initialize"
      ? {
          protocolVersion: rpc.params?.protocolVersion ?? "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name, version: "1.0.0" },
        }
      : rpc.method === "tools/list"
        ? { tools: [] }
        : rpc.method === "ping"
          ? {}
          : undefined;
  return result === undefined
    ? { jsonrpc: "2.0", id: rpc.id, error: { code: -32601, message: "Method not found" } }
    : { jsonrpc: "2.0", id: rpc.id, result };
}
