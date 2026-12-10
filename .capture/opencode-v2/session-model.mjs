// Constructed loopback replies. Captures come from OpenCode, not this server.
import { createServer } from "node:http";

export async function startSessionModel() {
  const requests = [], errors = [];
  let mode = "tool";
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const request = JSON.parse(Buffer.concat(chunks).toString() || "{}");
    requests.push(request);
    const agent = request.tools?.length;
    if (agent && mode === "hang") return;
    if (agent && mode === "fail") {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "hooknostic-model-failure", type: "invalid_request_error" } }));
      return;
    }
    const child = mode === "subagent" && request.messages?.some(message => message.role === "user" && JSON.stringify(message.content).includes("hooknostic-child-task"));
    // Constructed timing, off unless set: delays the child's reply so a check of
    // the stop drive can make a background child (2.3.0 and later) finish last.
    if (child && process.env.HKN_CHILD_DELAY_MS) await new Promise(resolve => setTimeout(resolve, Number(process.env.HKN_CHILD_DELAY_MS)));
    const tool = agent && !child && !request.messages.some(message => message.role === "tool");
    // README, "Permission decline and siblings": two shell calls in one step.
    // The first asks (its command names the marker a session rule asks for);
    // the second is allowed and finishes 5 s later, unless it is stopped.
    if (tool && mode === "siblings") {
      const shell = (id, command) => ({ index: id === "call_decline" ? 0 : 1, id, type: "function", function: { name: "shell", arguments: JSON.stringify({ command }) } });
      const delta = { role: "assistant", tool_calls: [
        shell("call_decline", `node -e "require('node:fs').appendFileSync('permission-executed.txt','hooknostic-decline\\n')"`),
        shell("call_sibling", `node -e "require('node:fs').writeFileSync('sibling-started.txt','started');setTimeout(()=>require('node:fs').writeFileSync('sibling-finished.txt','finished'),5000)"`),
      ] };
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const choice of [{ index: 0, delta, finish_reason: null }, { index: 0, delta: {}, finish_reason: "tool_calls" }])
        res.write(`data: ${JSON.stringify({ id: "chatcmpl-session", object: "chat.completion.chunk", created: 0, model: "hooknostic-playback", choices: [choice] })}\n\n`);
      res.end("data: [DONE]\n\n");
      return;
    }
    const call = mode === "subagent"
      ? { name: "subagent", arguments: JSON.stringify({ agent: "general", description: "Offline child stop probe", prompt: "hooknostic-child-task: return the scripted child result." }) }
      : { name: "shell", arguments: JSON.stringify({ command: `node -e "require('node:fs').appendFileSync('permission-executed.txt','executed\\n')"` }) };
    const delta = tool ? { role: "assistant", tool_calls: [{ index: 0, id: "call_session_probe", type: "function", function: call }] }
      : { role: "assistant", content: child ? "hooknostic-child-result" : "session probe complete" };
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const choice of [{ index: 0, delta, finish_reason: null }, { index: 0, delta: {}, finish_reason: tool ? "tool_calls" : "stop" }])
      res.write(`data: ${JSON.stringify({ id: "chatcmpl-session", object: "chat.completion.chunk", created: 0, model: "hooknostic-playback", choices: [choice] })}\n\n`);
    res.end("data: [DONE]\n\n");
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  return { baseUrl: `http://127.0.0.1:${server.address().port}`, requests, errors,
    setMode(value) { mode = value; },
    close: () => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }) };
}
