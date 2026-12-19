import process from "node:process";
import { createInterface } from "node:readline";

// A legacy (MCP 2025-11-25 or earlier) stdio server with one tool. It answers
// any request it does not serve with JSON-RPC error -32601, `server/discover`
// included: a client that also speaks MCP 2026-07-28 probes with that method
// first and falls back to `initialize` on an error.
createInterface({ input: process.stdin }).on("line", (line) => {
  const request = JSON.parse(line);
  if (request.id === undefined) return;
  const answer =
    request.method === "initialize"
      ? {
          result: {
            protocolVersion: request.params.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: "sample", version: "1.0.0" },
          },
        }
      : request.method === "tools/list"
        ? {
            result: {
              tools: [
                {
                  name: "sample_message",
                  description: "Return a synthetic example message.",
                  inputSchema: { type: "object", properties: {} },
                },
              ],
            },
          }
        : request.method === "tools/call"
          ? { result: { content: [{ type: "text", text: "Hello from a repository-local MCP server." }] } }
          : request.method === "ping"
            ? { result: {} }
            : { error: { code: -32601, message: "Method not found" } };
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, ...answer }) + "\n");
});
