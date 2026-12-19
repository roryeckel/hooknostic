// `drive.mjs prompt-context` (README, "Prompt context as an instruction
// entry"): the playback hook adds context to every prompt. One session takes
// two prompts, a compaction and a third prompt; each turn keeps its prompt's
// message id and the span of model requests it made. The loopback replies are
// constructed; prompts, events and requests are OpenCode's.
const TERMINAL = ["session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"];

export async function auditPromptContext({ api, wait, records, model, project }) {
  const { data: { id } } = await api("/session", {
    location: { directory: project },
    model: { id: "hooknostic-playback", providerID: "playback" },
    permissions: [{ action: "*", resource: "*", effect: "allow" }],
  });
  const turn = async (text) => {
    const before = (await records()).length;
    const requestsFrom = model.requests.length;
    await api(`/session/${id}/prompt`, { text });
    await wait(async () => (await records()).slice(before).some((row) => row.hook === "event" &&
      TERMINAL.includes(row.event.type) && row.event.data?.sessionID === id));
    const rows = (await records()).slice(before);
    return {
      text,
      requestsFrom,
      requestsTo: model.requests.length,
      messageID: rows.find((row) => row.hook === "prompt" && row.event.sessionID === id)?.event.messageID,
      instructionEvents: rows.filter((row) => row.hook === "event" && row.event.type === "session.instructions.updated").map((row) => row.event),
    };
  };
  model.setMode("text");
  const turns = [await turn("First prompt."), await turn("Second prompt.")];
  model.setMode("summary");
  const from = (await records()).length;
  await api(`/session/${id}/compact`, {});
  await wait(async () => (await records()).slice(from).some((row) => row.hook === "event" &&
    ["session.compaction.ended", "session.compaction.failed"].includes(row.event.type) && row.event.data?.sessionID === id));
  model.setMode("text");
  turns.push(await turn("After compaction."));
  return { sessionID: id, turns, concurrent: [await concurrent("steer"), await concurrent("queue")] };

  // A prompt posted while the session's execution runs (review of the routes
  // branch): the first prompt's shell call takes 4 s, and the second is posted,
  // steered or queued, once that call has started. Every agent request of the
  // session is kept, with its messages' roles, the users' texts and the
  // context fragments, so where each prompt's entry landed can be read.
  async function concurrent(delivery) {
    const { data: { id: sessionID } } = await api("/session", {
      location: { directory: project },
      model: { id: "hooknostic-playback", providerID: "playback" },
      permissions: [{ action: "*", resource: "*", effect: "allow" }],
    });
    model.setMode("slow");
    const before = (await records()).length;
    const requestsFrom = model.requests.length;
    const mine = (row) => row.event?.sessionID === sessionID || row.event?.data?.sessionID === sessionID;
    await api(`/session/${sessionID}/prompt`, { text: "First prompt, slow tool." });
    await wait(async () => (await records()).slice(before).some((row) => row.hook === "execute.before" && mine(row)));
    model.setMode("text");
    await api(`/session/${sessionID}/prompt`, { text: `Second prompt, ${delivery}.`, delivery });
    const terminals = async () => (await records()).slice(before).filter((row) => row.hook === "event" && TERMINAL.includes(row.event.type) && mine(row));
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      const ended = await terminals();
      const prompts = (await records()).slice(before).filter((row) => row.hook === "prompt" && mine(row)).length;
      // Done once both prompts were taken and no execution has started since the last end.
      if (ended.length > 0 && prompts === 2) {
        const started = (await records()).slice(before).filter((row) => row.hook === "event" && row.event.type === "session.execution.started" && mine(row)).length;
        if (started === ended.length) break;
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const rows = (await records()).slice(before).filter(mine);
    const fragments = (text) => [...text.matchAll(/<context key=[^]*?<\/context>|<system-update>[^]*?<\/system-update>/g)].map((m) => m[0]);
    return {
      delivery,
      sessionID,
      // In capture order: each prompt hook call (with its message id) and the execution events.
      timeline: rows.filter((row) => row.hook === "prompt" || row.hook === "execute.before" || row.hook === "execute.after" ||
        (row.hook === "event" && (row.event.type.startsWith("session.execution.") || row.event.type === "session.instructions.updated" || row.event.type.startsWith("session.inbox."))))
        .map((row) => ({ hook: row.hook, type: row.event.type, messageID: row.event.messageID, text: row.event.prompt?.text, delivery: row.event.delivery, keys: Object.keys(row.event.data?.delta ?? {}).filter((key) => key.startsWith("api/")) })),
      requests: model.requests.slice(requestsFrom).filter((request) => request.tools?.length && JSON.stringify(request).includes("First prompt, slow tool.")).map((request) =>
        request.messages.map((message) => {
          const text = typeof message.content === "string" ? message.content : JSON.stringify(message.content ?? "");
          return { role: message.role, text: message.role === "user" && !text.includes("<system-update>") ? text.slice(0, 80) : undefined, fragments: fragments(text) };
        })),
    };
  }
}
