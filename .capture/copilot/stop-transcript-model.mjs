// The scripted loopback model of stop-transcript-probe.mjs: an OpenAI
// chat-completions and Responses server on 127.0.0.1 that answers each agent
// request (one that offers tools) with the next step of a script, and forwards
// nothing. It starts no process.
//
// The shared playback server (packages/cli/test/harness-playback.ts) scripts
// one tool call or one text per step. The stop-transcript cases need steps it
// has no form for: text beside a tool call in one step, an empty reply, a
// reasoning part, and an HTTP error. This one serves those, on both wires, and
// states every Responses item in the stream and in `response.completed`'s
// `output`, as Copilot's client reads it (README, "Re-probe on 1.0.123").
//
// A step:
//   { text?, tools?: [{ name, arguments, id? }], reasoning?, status?, error?, delayMs? }
// - `text`: the assistant text ("" sends an empty content; undefined, none);
// - `tools`: function calls made in the same step, after the text;
// - `reasoning`: reasoning text. On completions it rides as `reasoning_text`
//   and as `reasoning_content`, each suffixed (`-rtext`, `-rcontent`) so a hit
//   names the field that carried it; on Responses it is a `reasoning` item's
//   summary;
// - `status`: answer the request with this HTTP status and `error` as the
//   message, instead of a model step;
// - `delayMs`: how long the step's answer is held back, in place of the
//   model's `latencyMs`.
// The loopback model answers at once, which no real model does: `latencyMs`
// holds every agent step's answer back that long, so a run can be timed as a
// real turn is.
// A request past the script's end gets `overrun` (a marker text by default),
// so a harness that asks again is visible in what it then records. A request
// without tools (titling) gets `auxiliary`, a marker of its own.
import { createServer } from "node:http";

/** The id a step's call gets when the script names none: unique per step and position. */
function callId(step, index, position) {
  return step.tools[position].id ?? `call_hkn_${index + 1}_${position + 1}`;
}

function chatEvents(step, index) {
  const base = { id: `chatcmpl-hkn-${index + 1}`, object: "chat.completion.chunk", created: 0, model: "hooknostic-playback" };
  const chunk = (delta, finish = null) => ({ ...base, choices: [{ index: 0, delta, finish_reason: finish }] });
  const events = [];
  const first = { role: "assistant" };
  if (step.reasoning !== undefined) {
    first.reasoning_text = `${step.reasoning}-rtext`;
    first.reasoning_content = `${step.reasoning}-rcontent`;
  }
  if (step.text !== undefined) first.content = step.text;
  events.push(chunk(first));
  const tools = step.tools ?? [];
  tools.forEach((tool, position) => {
    events.push(
      chunk({ tool_calls: [{ index: position, id: callId(step, index, position), type: "function", function: { name: tool.name, arguments: "" } }] }),
      chunk({ tool_calls: [{ index: position, function: { arguments: JSON.stringify(tool.arguments ?? {}) } }] }),
    );
  });
  events.push(chunk({}, tools.length > 0 ? "tool_calls" : "stop"));
  return events;
}

function responsesEvents(step, index) {
  const id = `resp_hkn_${index + 1}`;
  const items = [];
  if (step.reasoning !== undefined) {
    items.push({ id: `rs_${id}`, type: "reasoning", summary: [{ type: "summary_text", text: step.reasoning }] });
  }
  if (step.text !== undefined) {
    items.push({
      id: `msg_${id}`,
      type: "message",
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text: step.text, annotations: [] }],
    });
  }
  (step.tools ?? []).forEach((tool, position) => {
    items.push({
      id: `fc_${id}_${position + 1}`,
      type: "function_call",
      call_id: callId(step, index, position),
      name: tool.name,
      arguments: JSON.stringify(tool.arguments ?? {}),
      status: "completed",
    });
  });
  const base = { id, object: "response", created_at: 0, model: "hooknostic-playback" };
  const events = [
    { type: "response.created", response: { ...base, status: "in_progress", output: [] } },
    { type: "response.in_progress", response: { ...base, status: "in_progress", output: [] } },
  ];
  items.forEach((item, output_index) => {
    if (item.type === "message") {
      const text = item.content[0].text;
      events.push(
        { type: "response.output_item.added", output_index, item: { ...item, status: "in_progress", content: [] } },
        { type: "response.content_part.added", item_id: item.id, output_index, content_index: 0, part: { type: "output_text", text: "", annotations: [] } },
        { type: "response.output_text.delta", item_id: item.id, output_index, content_index: 0, delta: text },
        { type: "response.output_text.done", item_id: item.id, output_index, content_index: 0, text },
        { type: "response.content_part.done", item_id: item.id, output_index, content_index: 0, part: item.content[0] },
      );
    } else if (item.type === "reasoning") {
      const text = item.summary[0].text;
      events.push(
        { type: "response.output_item.added", output_index, item: { ...item, summary: [] } },
        { type: "response.reasoning_summary_part.added", item_id: item.id, output_index, summary_index: 0, part: { type: "summary_text", text: "" } },
        { type: "response.reasoning_summary_text.delta", item_id: item.id, output_index, summary_index: 0, delta: text },
        { type: "response.reasoning_summary_text.done", item_id: item.id, output_index, summary_index: 0, text },
        { type: "response.reasoning_summary_part.done", item_id: item.id, output_index, summary_index: 0, part: item.summary[0] },
      );
    } else {
      events.push(
        { type: "response.output_item.added", output_index, item },
        { type: "response.function_call_arguments.delta", item_id: item.id, output_index, delta: item.arguments },
        { type: "response.function_call_arguments.done", item_id: item.id, output_index, arguments: item.arguments },
      );
    }
    events.push({ type: "response.output_item.done", output_index, item });
  });
  const usage = { input_tokens: 10, input_tokens_details: { cached_tokens: 0 }, output_tokens: 3, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 13 };
  events.push({ type: "response.completed", response: { ...base, status: "completed", output: items, usage } });
  return events;
}

/** A request's conversation without its tool schemas, each long text cut to `limit` characters. */
export function trimmedRequest(body, limit = 600) {
  const cut = (value) => {
    if (typeof value === "string") return value.length > limit ? `${value.slice(0, limit)}…[${value.length} chars]` : value;
    if (Array.isArray(value)) return value.map(cut);
    if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, cut(entry)]));
    return value;
  };
  const { tools, ...rest } = body ?? {};
  return { ...cut(rest), toolCount: Array.isArray(tools) ? tools.length : 0 };
}

/**
 * Starts the model. `served` lists every request in order: its path, whether
 * it was an agent request, the script step it got (`step`, zero-based;
 * `"overrun"` past the end; `"auxiliary"` for a request without tools), the
 * HTTP status answered, and the request body. `script(steps, overrun)` replaces
 * the script, and what follows its end, and starts it again from its first
 * step, for a second process of one session.
 *
 * @param {{ steps: object[], overrun?: object, auxiliary?: object, latencyMs?: number }} options
 */
export async function startScriptedModel({ steps, overrun = { text: "HKN-OVERRUN" }, auxiliary = { text: "HKN-AUXILIARY" }, latencyMs = 0 }) {
  let script = steps;
  let after = overrun;
  let next = 0;
  const served = [];
  const sockets = new Set();
  const server = createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", async () => {
      const path = (request.url ?? "").split("?")[0];
      if (/\/models$/.test(path)) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ object: "list", data: [{ id: "hooknostic-playback", object: "model", owned_by: "hooknostic" }] }));
        return;
      }
      const text = Buffer.concat(chunks).toString("utf8");
      let body;
      try {
        body = text === "" ? {} : JSON.parse(text);
      } catch {
        body = { unparsed: text.slice(0, 2000) };
      }
      const agent = Array.isArray(body.tools) && body.tools.length > 0;
      let step;
      let label;
      if (!agent) {
        step = auxiliary;
        label = "auxiliary";
      } else if (next < script.length) {
        step = script[next];
        label = next;
        next += 1;
      } else {
        step = after;
        label = "overrun";
      }
      const index = served.length;
      const record = { at: new Date().toISOString(), method: request.method, path, agent, step: label, status: step.status ?? 200, body };
      served.push(record);
      const wait = step.delayMs ?? (agent ? latencyMs : 0);
      if (wait > 0) await new Promise((done) => setTimeout(done, wait));
      if (step.status !== undefined) {
        response.writeHead(step.status, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: { message: step.error ?? `scripted failure ${step.status}`, type: "invalid_request_error", code: "hkn_scripted_failure" } }));
        return;
      }
      const responses = /\/responses$/.test(path);
      const events = responses ? responsesEvents(step, index) : chatEvents(step, index);
      response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
      events.forEach((event, sequence) => {
        response.write(responses ? `event: ${event.type}\ndata: ${JSON.stringify({ ...event, sequence_number: sequence })}\n\n` : `data: ${JSON.stringify(event)}\n\n`);
      });
      response.end(responses ? undefined : "data: [DONE]\n\n");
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
    served,
    script(steps, overrun = after) {
      script = steps;
      after = overrun;
      next = 0;
    },
    close: () =>
      new Promise((done) => {
        server.close(() => done());
        for (const socket of sockets) socket.destroy();
      }),
  };
}
