// A constructed header-authenticated MCP peer, solely on loopback: a legacy
// (MCP 2025-11-25 or earlier) Streamable HTTP server at `/mcp` that has no
// OAuth issuer. Every path but `/mcp` is 404, the well-known OAuth metadata
// documents and `/register` included, so a client that goes looking for a
// sign-in finds none.
//
// `/mcp` wants the one credential, in either header a declaration might carry:
// `Authorization: Bearer <TOKEN>` or `x-api-key: <TOKEN>`. Anything else is a
// 401 with no body. `challenge: true` adds the `WWW-Authenticate: Bearer`
// challenge a server may send without naming any resource metadata. Once
// authorized it behaves as the repository's other legacy peers do
// (packages/cli/test/mcp-legacy-http.mjs): a plain 400 for an unsupported
// MCP-Protocol-Version, 405 for a GET, and JSON-RPC -32601 for an unserved
// method.
//
// Every request is recorded with the credential it carried. Both are synthetic.
import { createServer } from "node:http";

import { acceptsProtocolVersion, negotiateProtocolVersion } from "../../packages/cli/test/mcp-legacy-http.mjs";

export const TOKEN = "hooknostic-header-token";
export const WRONG_TOKEN = "hooknostic-wrong-token";
export const OUTPUT = "hooknostic-header-output";

export async function startHeaderPeer({ challenge = false } = {}) {
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const text = Buffer.concat(chunks).toString();
    let body = {};
    try {
      body = text ? JSON.parse(text) : {};
    } catch {
      body = {};
    }
    const path = new URL(req.url, "http://127.0.0.1").pathname;
    requests.push({
      method: req.method,
      path,
      ...(typeof body.method === "string" ? { rpc: body.method } : {}),
      authorization: req.headers.authorization ?? null,
      apiKey: req.headers["x-api-key"] ?? null,
    });
    if (path !== "/mcp") {
      res.writeHead(404);
      res.end();
      return;
    }
    if (req.headers.authorization !== `Bearer ${TOKEN}` && req.headers["x-api-key"] !== TOKEN) {
      res.writeHead(401, challenge ? { "www-authenticate": 'Bearer realm="hooknostic"' } : {});
      res.end();
      return;
    }
    if (!acceptsProtocolVersion(req.headers)) {
      res.writeHead(400);
      res.end();
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405);
      res.end();
      return;
    }
    if (body.id === undefined) {
      res.writeHead(202);
      res.end();
      return;
    }
    const result =
      body.method === "initialize"
        ? {
            protocolVersion: negotiateProtocolVersion(body.params?.protocolVersion),
            capabilities: { tools: {} },
            serverInfo: { name: "hooknostic-header", version: "1.0.0" },
          }
        : body.method === "tools/list"
          ? {
              tools: [
                {
                  name: "hooknostic_echo",
                  description: "Header-authenticated echo",
                  inputSchema: { type: "object", properties: {} },
                },
              ],
            }
          : body.method === "tools/call"
            ? { content: [{ type: "text", text: OUTPUT }] }
            : body.method === "ping"
              ? {}
              : undefined;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify(
        result === undefined
          ? { jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "Method not found" } }
          : { jsonrpc: "2.0", id: body.id, result },
      ),
    );
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    requests,
    close: () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      }),
  };
}

/** One line per recorded request: method, path, JSON-RPC method, and which credential it carried. */
export function summarize(requests) {
  return requests.map((request) => {
    // The OAuth peer (../opencode-v2/oauth-mcp.mjs) records whole headers and bodies.
    const authorization = request.authorization ?? request.headers?.authorization;
    const apiKey = request.apiKey ?? request.headers?.["x-api-key"];
    const rpc = request.rpc ?? request.body?.method;
    const path = String(request.path).split("?")[0];
    return [
      request.method,
      path,
      ...(typeof rpc === "string" ? [rpc] : []),
      authorization ? "[Authorization]" : apiKey ? "[x-api-key]" : "[no credential]",
    ].join(" ");
  });
}
