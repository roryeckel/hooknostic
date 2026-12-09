// The Streamable HTTP placeholder server's answer to one JSON-RPC request,
// as `name` (probe.mjs and package-remote.test.ts serve it on loopback).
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
        : {};
  return { jsonrpc: "2.0", id: rpc.id, result };
}
