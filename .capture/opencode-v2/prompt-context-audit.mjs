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
  return { sessionID: id, turns };
}
