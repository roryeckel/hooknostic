// Constructed loopback replies. Captures come from OpenCode, not this server.
import { createServer } from "node:http";

const SUMMARY =
  "## Objective\n- Exercise offline hooks.\n## Requirements\n- Use the loopback model.\n## Decisions\n- Keep the probe isolated.\n## Work State\n### Completed\n- Ran the shell probe.\n### Active\n- None.\n### Blocked\n- None.\n## Next Move\n1. Finish the probe.\n## Relevant Files\n- hooknostic-tool.txt\n## Important Context\n- hooknostic-valid-compaction-summary";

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
    // "text" never calls a tool; "summary" answers with the structured summary a
    // compaction request needs (the lifecycle drive's text), for every request.
    // "tool-each-turn" calls the shell at the start of every turn (the last
    // message is the user's), not only the session's first.
    const tool = agent && !child && mode !== "text" && mode !== "summary" &&
      (mode === "tool-each-turn" ? request.messages.at(-1)?.role === "user" : !request.messages.some(message => message.role === "tool"));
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
      // "slow" runs for 4 s, so a prompt can be posted while the execution runs.
      : mode === "slow" ? { name: "shell", arguments: JSON.stringify({ command: `node -e "setTimeout(()=>require('node:fs').appendFileSync('permission-executed.txt','slow\\n'),4000)"` }) }
      // "approval" writes the marker the playback hook asks approval for.
      : { name: "shell", arguments: JSON.stringify({ command: `node -e "require('node:fs').appendFileSync('permission-executed.txt','${mode === "approval" ? "hooknostic-approval" : "executed"}\\n')"` }) };
    const delta = tool ? { role: "assistant", tool_calls: [{ index: 0, id: "call_session_probe", type: "function", function: call }] }
      : { role: "assistant", content: child ? "hooknostic-child-result" : mode === "summary" ? SUMMARY : "session probe complete" };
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
