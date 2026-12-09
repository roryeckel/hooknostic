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
// - "modern": MCP 2026-07-28, with no handshake. It validates each request as
//   the 2026-07-28 binding's Server Validation requires: a missing or
//   mismatched MCP-Protocol-Version, Mcp-Method or Mcp-Name, or an Mcp-Name
//   whose Base64 sentinel is malformed, is 400 HeaderMismatch (-32020), and a
//   request without the required `_meta` fields (client capabilities an
//   object) is 400 Invalid params (-32602). An unsupported version is 400
//   UnsupportedProtocolVersion (-32022) naming the one it supports. It
//   answers `server/discover` with a DiscoverResult, and tools/list and
//   tools/call with `resultType` (tools/list is also cacheable: `ttlMs`,
//   `cacheScope`). An unimplemented method, ping and initialize included, is
//   404 with -32601. A legacy client's headerless initialize therefore fails
//   header validation, and the error names the version it supports.
// `/sse` is a legacy HTTP+SSE server in both eras; `/messages` is its POST
// endpoint.
import { createServer } from "node:http";

import { acceptsProtocolVersion, negotiateProtocolVersion } from "../../packages/cli/test/mcp-legacy-http.mjs";

const SERVER_INFO = { name: "hooknostic-remote", version: "1.0.0" };
const TOOL = { name: "hooknostic_echo", description: "Echo the remote fixture sentinel", inputSchema: { type: "object", properties: {}, required: [] } };
const OUTPUT = [{ type: "text", text: "hooknostic-remote-output" }];
const METHOD_NOT_FOUND = { code: -32601, message: "Method not found" };
const MODERN_VERSIONS = ["2026-07-28"];
const PROTOCOL_VERSION = "io.modelcontextprotocol/protocolVersion";
const CLIENT_CAPABILITIES = "io.modelcontextprotocol/clientCapabilities";
/** The body field each method's Mcp-Name header mirrors (Standard Request Headers). */
const NAMED = { "tools/call": "name", "prompts/get": "name", "resources/read": "uri" };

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

const isPlainObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
/** Canonical Base64: whole quanta, padding only at the end. Node's own decoder skips invalid characters. */
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
// ignoreBOM keeps a leading U+FEFF as part of the name: stripping it would let a
// sentinel naming "﻿hooknostic_echo" match a body naming "hooknostic_echo".
const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/**
 * A header value as sent, or decoded from its Base64 sentinel form (Value
 * Encoding); undefined when the sentinel holds anything but canonical Base64
 * of UTF-8, so a malformed value is refused rather than half-decoded.
 */
function decodeHeader(value) {
  const encoded = /^=\?base64\?(.*)\?=$/.exec(value);
  if (encoded === null) return value;
  if (!BASE64.test(encoded[1])) return undefined;
  const bytes = Buffer.from(encoded[1], "base64");
  // Canonical only: the regex admits non-zero padding bits ("YR==" decodes to
  // "a", whose canonical form is "YQ=="), so the bytes must re-encode to the
  // payload exactly.
  if (bytes.toString("base64") !== encoded[1]) return undefined;
  try {
    return UTF8.decode(bytes);
  } catch {
    return undefined;
  }
}

/** Why a 2026-07-28 request is refused before dispatch, as [status, error], or undefined. */
function modernRefusal(headers, body) {
  const mismatch = message => [400, { code: -32020, message: `Header mismatch: ${message}` }];
  const version = headers["mcp-protocol-version"];
  const method = headers["mcp-method"];
  const name = headers["mcp-name"];
  // An own key only: a method named toString names no body field.
  const nameField = Object.hasOwn(NAMED, body.method) ? NAMED[body.method] : undefined;
  if (version === undefined) return mismatch(`the MCP-Protocol-Version header is missing; this server supports ${MODERN_VERSIONS.join(", ")}`);
  if (method === undefined) return mismatch("the Mcp-Method header is missing");
  if (nameField !== undefined && name === undefined) return mismatch("the Mcp-Name header is missing");
  const meta = body.params?._meta;
  if (!isPlainObject(meta) || typeof meta[PROTOCOL_VERSION] !== "string" || !isPlainObject(meta[CLIENT_CAPABILITIES])) {
    return [400, { code: -32602, message: `Invalid params: _meta must carry ${PROTOCOL_VERSION} and ${CLIENT_CAPABILITIES}, an object` }];
  }
  if (version !== meta[PROTOCOL_VERSION]) return mismatch(`MCP-Protocol-Version header value '${version}' does not match body value '${meta[PROTOCOL_VERSION]}'`);
  if (method !== body.method) return mismatch(`Mcp-Method header value '${method}' does not match body value '${body.method}'`);
  if (nameField !== undefined) {
    const decoded = decodeHeader(name);
    if (decoded === undefined) return mismatch(`Mcp-Name header value '${name}' is not a valid Base64 sentinel`);
    if (decoded !== body.params?.[nameField]) {
      return mismatch(`Mcp-Name header value '${name}' does not match body value '${body.params?.[nameField]}'`);
    }
  }
  if (!MODERN_VERSIONS.includes(version)) {
    return [400, { code: -32022, message: "Unsupported protocol version", data: { supported: MODERN_VERSIONS, requested: version } }];
  }
  return undefined;
}

/** [status, the answer's result or error] for a 2026-07-28 server. */
function modern(headers, body) {
  const refusal = modernRefusal(headers, body);
  if (refusal !== undefined) return [refusal[0], { error: refusal[1] }];
  const complete = fields => ({ resultType: "complete", ...fields, _meta: { "io.modelcontextprotocol/serverInfo": SERVER_INFO } });
  const cacheable = { ttlMs: 0, cacheScope: "private" };
  if (body.method === "server/discover") return [200, { result: complete({ supportedVersions: MODERN_VERSIONS, capabilities: { tools: {} }, ...cacheable }) }];
  if (body.method === "tools/list") return [200, { result: complete({ tools: [TOOL], ...cacheable }) }];
  if (body.method === "tools/call") return [200, { result: complete({ content: OUTPUT }) }];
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
    const [status, answer] = era === "modern" ? modern(req.headers, body) : legacy(body);
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, ...answer }));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, requests,
    close: () => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }) };
}
