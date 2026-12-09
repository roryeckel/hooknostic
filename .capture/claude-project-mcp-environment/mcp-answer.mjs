// The Streamable HTTP probe server's answer to one JSON-RPC request
// (probe.test.ts serves it on loopback).
export function answer(rpc) {
  const result = rpc.method === "initialize"
    ? { protocolVersion: rpc.params?.protocolVersion ?? "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "hooknostic-environment-probe", version: "1.0.0" } }
    : rpc.method === "tools/list" ? { tools: [] } : {};
  return { jsonrpc: "2.0", id: rpc.id, result };
}
