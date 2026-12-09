/**
 * Constructed MCP peer for Agent Plugin projection playback: one Streamable
 * HTTP endpoint (`/http`) and one legacy HTTP+SSE endpoint (`/sse`, with
 * `/sse/messages`), each serving one marker tool. Loopback only. It counts
 * and records what arrives so a scenario can assert which transport a
 * harness used and which headers it sent.
 *
 * Both endpoints are legacy (MCP 2025-11-25 or earlier) servers. A request
 * they do not serve gets JSON-RPC error -32601, MCP 2026-07-28's
 * `server/discover` included, so a client that probes for the newer protocol
 * falls back to `initialize`. Only the answer to `initialize` names a session.
 */
import { createServer, type ServerResponse } from "node:http";

export async function startProjectionMcpTransports(): Promise<{
  httpUrl: string;
  sseUrl: string;
  counts: { http: number; sseGet: number; ssePost: number };
  received: { httpPaths: string[]; authorizations: (string | undefined)[]; protoHeaders: string[] };
  close(): Promise<void>;
}> {
  const counts = { http: 0, sseGet: 0, ssePost: 0 };
  const received: { httpPaths: string[]; authorizations: (string | undefined)[]; protoHeaders: string[] } = {
    httpPaths: [],
    authorizations: [],
    protoHeaders: [],
  };
  let baseUrl = "";
  let sse: ServerResponse | undefined;
  const result = (request: Record<string, unknown>, toolName: string) => {
    if (request.method === "initialize") {
      const parameters = request.params as { protocolVersion?: string } | undefined;
      return {
        protocolVersion: parameters?.protocolVersion ?? "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: `hooknostic-${toolName}`, version: "1.0.0" },
      };
    }
    if (request.method === "tools/list") {
      return {
        tools: [
          {
            name: toolName,
            description: "Projected transport playback marker.",
            inputSchema: { type: "object", properties: {}, required: [] },
          },
        ],
      };
    }
    if (request.method === "tools/call") return { content: [{ type: "text", text: `${toolName}-marker` }] };
    if (request.method === "ping") return {};
    return undefined;
  };
  const answerFor = (request: Record<string, unknown>, toolName: string) => {
    const served = result(request, toolName);
    return served === undefined
      ? { jsonrpc: "2.0", id: request.id, error: { code: -32601, message: "Method not found" } }
      : { jsonrpc: "2.0", id: request.id, result: served };
  };
  const server = createServer(async (request, response) => {
    if (request.method === "GET" && request.url === "/sse") {
      counts.sseGet += 1;
      sse = response;
      response.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
        connection: "keep-alive",
      });
      response.write(`event: endpoint\ndata: ${baseUrl}/sse/messages\n\n`);
      return;
    }
    let body = "";
    for await (const chunk of request) body += String(chunk);
    const rpc = body === "" ? {} : (JSON.parse(body) as Record<string, unknown>);
    if (request.method === "POST" && request.url?.startsWith("/http")) {
      counts.http += 1;
      received.httpPaths.push(request.url);
      received.authorizations.push(request.headers.authorization);
      // From the raw list: a parsed headers object cannot be trusted to hold __proto__.
      for (let index = 0; index < request.rawHeaders.length; index += 2) {
        if (request.rawHeaders[index]!.toLowerCase() === "__proto__")
          received.protoHeaders.push(request.rawHeaders[index + 1]!);
      }
      if (rpc.id === undefined) {
        response.writeHead(202).end();
      } else {
        response.writeHead(200, {
          "content-type": "application/json",
          ...(rpc.method === "initialize" ? { "mcp-session-id": "hooknostic-http-session" } : {}),
        });
        response.end(JSON.stringify(answerFor(rpc, "http_probe")));
      }
      return;
    }
    if (request.method === "POST" && request.url?.startsWith("/sse/messages")) {
      counts.ssePost += 1;
      response.writeHead(202).end();
      if (rpc.id !== undefined) {
        sse?.write(`event: message\ndata: ${JSON.stringify(answerFor(rpc, "sse_probe"))}\n\n`);
      }
      return;
    }
    response.writeHead(404).end();
  });
  await new Promise<void>((resolvePromise, rejectPromise) => {
    server.once("error", rejectPromise);
    server.listen(0, "127.0.0.1", resolvePromise);
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("transport server has no TCP address");
  baseUrl = `http://127.0.0.1:${address.port}`;
  return {
    httpUrl: `${baseUrl}/http`,
    sseUrl: `${baseUrl}/sse`,
    counts,
    received,
    async close() {
      sse?.end();
      server.closeAllConnections();
      await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()));
    },
  };
}
