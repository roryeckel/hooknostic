// Kept free of surface-probe's CLI parsing and version probe so another
// runner can use the loopback server without starting a second client.
import { createServer } from "node:http";

/**
 * A Responses-API loopback model for Copilot. The shared playback server's
 * Responses stream follows Codex, whose client assembles items from the
 * stream; Copilot 1.0.123 reported "The model returned an empty response" for
 * it, text and tool turns alike, because its client reads the finished
 * `response.output` of `response.completed`. This one states each item in both
 * places. Turns: { kind: "text", text } or { kind: "tool", toolName,
 * freeformInput } (a custom tool call) or { kind: "tool", toolName, arguments }
 * (a function call). Requests without tools (titling) get the last text turn.
 */
export async function startResponsesPlayback(turns) {
  const requests = [];
  const errors = [];
  let turn = 0;
  const sockets = new Set();
  const server = createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      const path = (request.url ?? "").split("?")[0];
      if (/\/models$/.test(path)) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ object: "list", data: [{ id: "hooknostic-playback", object: "model", owned_by: "hooknostic" }] }));
        return;
      }
      const body = Buffer.concat(chunks).toString("utf8");
      const parsed = body === "" ? {} : JSON.parse(body);
      requests.push(parsed);
      const agentTurn = Array.isArray(parsed.tools) && parsed.tools.length > 0;
      if (agentTurn) turn += 1;
      const fallback = [...turns].reverse().find((action) => action.kind === "text") ?? { kind: "text", text: "done" };
      const action = agentTurn ? (turns[Math.min(turn, turns.length) - 1] ?? fallback) : fallback;
      const id = `resp_probe_${turn}_${requests.length}`;
      let item;
      if (action.kind === "tool" && action.freeformInput !== undefined) {
        item = { id: `ctc_${id}`, type: "custom_tool_call", call_id: `call_${id}`, name: action.toolName, input: action.freeformInput, status: "completed" };
      } else if (action.kind === "tool") {
        item = { id: `fc_${id}`, type: "function_call", call_id: `call_${id}`, name: action.toolName, arguments: JSON.stringify(action.arguments ?? {}), status: "completed" };
      } else {
        item = { id: `msg_${id}`, type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: action.text ?? "done", annotations: [] }] };
      }
      const usage = { input_tokens: 10, input_tokens_details: { cached_tokens: 0 }, output_tokens: 3, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 13 };
      const base = { id, object: "response", created_at: 0, model: "hooknostic-playback" };
      let sequence = 0;
      const events = [
        { type: "response.created", response: { ...base, status: "in_progress", output: [] } },
        { type: "response.in_progress", response: { ...base, status: "in_progress", output: [] } },
        { type: "response.output_item.added", output_index: 0, item: item.type === "message" ? { ...item, status: "in_progress", content: [] } : item },
      ];
      if (item.type === "message") {
        const text = item.content[0].text;
        events.push(
          { type: "response.content_part.added", item_id: item.id, output_index: 0, content_index: 0, part: { type: "output_text", text: "", annotations: [] } },
          { type: "response.output_text.delta", item_id: item.id, output_index: 0, content_index: 0, delta: text },
          { type: "response.output_text.done", item_id: item.id, output_index: 0, content_index: 0, text },
          { type: "response.content_part.done", item_id: item.id, output_index: 0, content_index: 0, part: item.content[0] },
        );
      } else if (item.type === "custom_tool_call") {
        events.push(
          { type: "response.custom_tool_call_input.delta", item_id: item.id, output_index: 0, delta: item.input },
          { type: "response.custom_tool_call_input.done", item_id: item.id, output_index: 0, input: item.input },
        );
      } else {
        events.push(
          { type: "response.function_call_arguments.delta", item_id: item.id, output_index: 0, delta: item.arguments },
          { type: "response.function_call_arguments.done", item_id: item.id, output_index: 0, arguments: item.arguments },
        );
      }
      events.push(
        { type: "response.output_item.done", output_index: 0, item },
        { type: "response.completed", response: { ...base, status: "completed", output: [item], usage } },
      );
      response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
      for (const event of events) response.write(`event: ${event.type}\ndata: ${JSON.stringify({ ...event, sequence_number: sequence++ })}\n\n`);
      response.end();
    });
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  await new Promise((done, fail) => {
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => done());
  });
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    requests,
    errors,
    close: () =>
      new Promise((done) => {
        server.close(() => done());
        for (const socket of sockets) socket.destroy();
      }),
  };
}
