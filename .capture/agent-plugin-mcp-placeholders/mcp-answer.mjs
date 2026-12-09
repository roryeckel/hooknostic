// The Streamable HTTP placeholder server's answer to one POST, as `name`
// (probe.mjs and package-remote.test.ts serve it on loopback): the HTTP
// status, and the JSON-RPC answer when there is one. A legacy (MCP 2025-11-25
// or earlier) server: a request whose MCP-Protocol-Version it does not
// support -- an MCP 2026-07-28 client's `server/discover` probe, for one --
// gets a plain 400, the answer that client falls back to `initialize` on
// (packages/cli/test/mcp-legacy-http.mjs). At a supported version, or with no
// header, an unserved method gets 200 and JSON-RPC error -32601.
import { acceptsProtocolVersion, negotiateProtocolVersion } from "../../packages/cli/test/mcp-legacy-http.mjs";

export function answer(rpc, headers, name) {
  if (!acceptsProtocolVersion(headers)) return { status: 400 };
  if (rpc.id === undefined) return { status: 202 };
  const result =
    rpc.method === "initialize"
      ? {
          protocolVersion: negotiateProtocolVersion(rpc.params?.protocolVersion),
          capabilities: { tools: {} },
          serverInfo: { name, version: "1.0.0" },
        }
      : rpc.method === "tools/list"
        ? { tools: [] }
        : rpc.method === "ping"
          ? {}
          : undefined;
  return {
    status: 200,
    message:
      result === undefined
        ? { jsonrpc: "2.0", id: rpc.id, error: { code: -32601, message: "Method not found" } }
        : { jsonrpc: "2.0", id: rpc.id, result },
  };
}
