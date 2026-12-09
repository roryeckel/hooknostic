import { createServer } from "node:http";

import { acceptsProtocolVersion, negotiateProtocolVersion } from "../../packages/cli/test/mcp-legacy-http.mjs";

/**
 * A minimal streamable-HTTP MCP endpoint that records each request's headers.
 * A legacy (MCP 2025-11-25 or earlier) server: a request whose
 * MCP-Protocol-Version it does not support -- an MCP 2026-07-28 client's
 * `server/discover` probe, for one -- gets a plain 400, the answer that
 * client falls back to `initialize` on (packages/cli/test/mcp-legacy-http.mjs).
 * At a supported version, or with no header, an unserved method gets 200 and
 * JSON-RPC error -32601.
 */
export async function startHttpEndpoint() {
  const received = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += String(chunk);
    received.push({ method: request.method, url: request.url, headers: request.headers });
    if (!acceptsProtocolVersion(request.headers)) {
      response.writeHead(400).end();
      return;
    }
    if (request.method !== "POST") {
      response.writeHead(405).end();
      return;
    }
    const rpc = body === "" ? {} : JSON.parse(body);
    if (rpc.id === undefined) {
      response.writeHead(202).end();
      return;
    }
    const result =
      rpc.method === "initialize"
        ? {
            protocolVersion: negotiateProtocolVersion(rpc.params?.protocolVersion),
            capabilities: { tools: {} },
            serverInfo: { name: "hooknostic-pi-mcp-http", version: "1.0.0" },
          }
        : rpc.method === "tools/list"
          ? {
              tools: [
                { name: "http_echo", description: "HTTP probe.", inputSchema: { type: "object", properties: {} } },
              ],
            }
          : rpc.method === "tools/call"
            ? { content: [{ type: "text", text: "pi-mcp-http-output" }] }
            : rpc.method === "ping"
              ? {}
              : undefined;
    response.writeHead(200, { "content-type": "application/json", "mcp-session-id": "hkn-pi-mcp" });
    response.end(
      JSON.stringify(
        result === undefined
          ? { jsonrpc: "2.0", id: rpc.id, error: { code: -32601, message: "Method not found" } }
          : { jsonrpc: "2.0", id: rpc.id, result },
      ),
    );
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address();
  return { url: `http://127.0.0.1:${port}/mcp`, received, close: () => new Promise((done) => server.close(done)) };
}
