// `drive.mjs approval` (README, "Approval from a tool.before hook"): the
// generated playback hook returns requestApproval for the scripted shell call,
// and each session answers the host's prompt through the reply API. The
// loopback replies are constructed; prompts, replies and events are OpenCode's.
import { readFile } from "node:fs/promises";
import { join } from "node:path";

const TERMINAL = ["session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"];

export async function auditApproval({ api, wait, records, model, project }) {
  const executed = async () =>
    (await readFile(join(project, "permission-executed.txt"), "utf8").catch(() => "")).split("\n").filter(Boolean).length;
  const allow = [{ action: "*", resource: "*", effect: "allow" }];
  const outcomes = [];
  for (const [mode, permissions, reply] of [
    ["once", allow, { decision: "once" }],
    ["reject", allow, { decision: "reject" }],
    ["feedback", allow, { decision: "reject", message: "hooknostic-approval-feedback" }],
    ["deny-rule", [...allow, { action: "hooknostic-approval", resource: "*", effect: "deny" }], undefined],
  ]) {
    model.setMode("approval");
    const before = (await records()).length;
    const requestsBefore = model.requests.length;
    const executedBefore = await executed();
    const { data: { id } } = await api("/session", {
      location: { directory: project }, model: { id: "hooknostic-playback", providerID: "playback" }, permissions,
    });
    await api(`/session/${id}/prompt`, { text: "Run the shell probe once, then stop." });
    let pending;
    if (reply) {
      pending = await wait(async () => (await api(`/session/${id}/permission`)).data[0]);
      await api(`/session/${id}/permission/${pending.id}/reply`, reply);
    }
    await wait(async () => (await records()).slice(before).some((row) => row.hook === "event" &&
      TERMINAL.includes(row.event.type) && row.event.data.sessionID === id));
    const rows = (await records()).slice(before).filter((row) => JSON.stringify(row).includes(id));
    outcomes.push({
      mode,
      sessionID: id,
      pending,
      executions: (await executed()) - executedBefore,
      terminal: rows.find((row) => row.hook === "event" && TERMINAL.includes(row.event.type))?.event.type,
      asked: rows.filter((row) => row.hook === "event" && row.event.type === "permission.asked").map((row) => row.event.data),
      evaluations: rows.filter((row) => row.hook === "evaluate").map((row) => row.event),
      // What the model was told about the call.
      toolMessages: [...new Set(model.requests.slice(requestsBefore).flatMap((request) =>
        (request.messages ?? []).filter((message) => message.role === "tool").map((message) => JSON.stringify(message.content))))],
      records: rows,
    });
  }
  return outcomes;
}
