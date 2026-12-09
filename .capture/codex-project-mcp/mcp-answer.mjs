// The Streamable HTTP probe server's answer to one JSON-RPC request
// (startup.mjs serves it on loopback).
export function answer(message) {
  const result = message.method === "initialize" ? { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "synthetic", version: "1.0.0" } } : { tools: [] };
  return { jsonrpc: "2.0", id: message.id, result };
}
