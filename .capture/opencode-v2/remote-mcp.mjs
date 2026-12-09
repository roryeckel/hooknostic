// Minimal constructed MCP peers, solely on loopback. No OAuth or external service.
//
// `/http` is a Streamable HTTP server of one MCP era (README, "MCP 2026-07-28
// discovery"):
// - "legacy", the default and what the remote fixtures model: MCP 2025-11-25
//   or earlier, opened by `initialize`. A request whose MCP-Protocol-Version
//   it does not support -- a 2026-07-28 client's `server/discover` probe, for
//   one -- gets a plain 400, as the 2025-11-25 binding requires; the
//   2026-07-28 binding falls back to `initialize` on exactly that
//   (packages/cli/test/mcp-legacy-http.mjs). At a supported version, or with
//   no header, it serves initialize, ping, tools/list and tools/call, and
//   answers any other method with JSON-RPC error -32601 in a 200 response.
// - "modern": MCP 2026-07-28, with no handshake. It answers `server/discover`
//   with a DiscoverResult, and tools/list and tools/call with `resultType`
//   (tools/list is also cacheable: `ttlMs`, `cacheScope`). An unimplemented
//   method, ping included, is 404 with -32601, and `initialize` is 400 with
//   UnsupportedProtocolVersion naming the version it supports.
// `/sse` is a legacy HTTP+SSE server in both eras; `/messages` is its POST
// endpoint.
import { createServer } from "node:http";

import { acceptsProtocolVersion, negotiateProtocolVersion } from "../../packages/cli/test/mcp-legacy-http.mjs";

const SERVER_INFO = { name: "hooknostic-remote", version: "1.0.0" };
const TOOL = { name: "hooknostic_echo", description: "Echo the remote fixture sentinel", inputSchema: { type: "object", properties: {}, required: [] } };
const OUTPUT = [{ type: "text", text: "hooknostic-remote-output" }];
const METHOD_NOT_FOUND = { code: -32601, message: "Method not found" };
const MODERN_VERSIONS = ["2026-07-28"];

/** [status, the answer's result or error] for a legacy server, at a version it supports. */
function legacy(body) {
  if (body.method === "initialize") {
    return [200, { result: { protocolVersion: negotiateProtocolVersion(body.params?.protocolVersion), capabilities: { tools: {} }, serverInfo: SERVER_INFO } }];
  }
  if (body.method === "tools/list") return [200, { result: { tools: [TOOL] } }];
  if (body.method === "tools/call") return [200, { result: { content: OUTPUT } }];
  if (body.method === "ping") return [200, { result: {} }];
  return [200, { error: METHOD_NOT_FOUND }];
}

/** [status, the answer's result or error] for a 2026-07-28 server. */
function modern(body) {
  const complete = fields => ({ resultType: "complete", ...fields, _meta: { "io.modelcontextprotocol/serverInfo": SERVER_INFO } });
  const cacheable = { ttlMs: 0, cacheScope: "private" };
  if (body.method === "server/discover") return [200, { result: complete({ supportedVersions: MODERN_VERSIONS, capabilities: { tools: {} }, ...cacheable }) }];
  if (body.method === "tools/list") return [200, { result: complete({ tools: [TOOL], ...cacheable }) }];
  if (body.method === "tools/call") return [200, { result: complete({ content: OUTPUT }) }];
  if (body.method === "initialize") {
    return [400, { error: { code: -32022, message: "Unsupported protocol version", data: { supported: MODERN_VERSIONS, requested: body.params?.protocolVersion ?? null } } }];
  }
  return [404, { error: METHOD_NOT_FOUND }];
}

export async function startRemoteMcp({ era = "legacy" } = {}) {
  if (era !== "legacy" && era !== "modern") throw new Error(`unknown MCP era ${JSON.stringify(era)}`);
  const requests = [];
  let stream;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString() || "{}");
    const path = new URL(req.url, "http://127.0.0.1").pathname;
    requests.push({ method: req.method, path: req.url, headers: req.headers, body });
    if (path === "/sse" && req.method === "GET") {
      stream = res;
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.write("event: endpoint\ndata: /messages\n\n");
      return;
    }
    if (path === "/sse") { res.writeHead(405); res.end(); return; }
    if (path === "/messages") {
      if (body.id !== undefined) {
        const [, answer] = legacy(body);
        stream.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, ...answer })}\n\n`);
      }
      res.writeHead(202); res.end();
      return;
    }
    // Streamable HTTP from here on.
    if (era === "legacy" && !acceptsProtocolVersion(req.headers)) { res.writeHead(400); res.end(); return; }
    if (path === "/http" && req.method !== "POST") { res.writeHead(405); res.end(); return; }
    if (body.id === undefined) { res.writeHead(202); res.end(); return; }
    const [status, answer] = era === "modern" ? modern(body) : legacy(body);
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, ...answer }));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, requests,
    close: () => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }) };
}
