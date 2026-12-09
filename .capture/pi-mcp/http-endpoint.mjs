import { createServer } from "node:http";

/**
 * A minimal streamable-HTTP MCP endpoint that records each request's headers.
 * A legacy (MCP 2025-11-25 or earlier) server: a request it does not serve,
 * `server/discover` included, gets JSON-RPC error -32601, so a client that
 * probes for MCP 2026-07-28 falls back to `initialize`.
 */
export async function startHttpEndpoint() {
  const received = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += String(chunk);
    received.push({ method: request.method, url: request.url, headers: request.headers });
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
            protocolVersion: rpc.params?.protocolVersion ?? "2024-11-05",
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
