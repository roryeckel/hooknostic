// README, "Code Mode call ids and permission prompts". Constructed loopback
// replies; the hook payloads, permission requests and bus events are the
// harness's own.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const TERMINAL = ["session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"];

/**
 * One session whose every permission asks. The scripted model runs one Code
 * Mode program that calls the MCP fixture tool and a custom tool together.
 * Each pending permission is answered `once` through the API, as a user
 * would, so the program runs to the end; each is recorded first.
 */
export async function auditCodeMode({ api, wait, records, model, project, root }) {
  const before = (await records()).length;
  const {
    data: { id },
  } = await api("/session", {
    location: { directory: project },
    model: { id: "hooknostic-playback", providerID: "playback" },
    permissions: [{ action: "*", resource: "*", effect: "ask" }],
  });
  await api(`/session/${id}/prompt`, { text: "Run the Code Mode probe, then stop." });
  const answered = [];
  const terminal = async () =>
    (await records())
      .slice(before)
      .some((row) => row.hook === "event" && TERMINAL.includes(row.event.type) && row.event.data?.sessionID === id);
  for (let i = 0; i < 300 && !(await terminal()); i++) {
    for (const pending of (await api(`/session/${id}/permission`)).data ?? []) {
      if (answered.some((seen) => seen.id === pending.id)) continue;
      answered.push(pending);
      await api(`/session/${id}/permission/${pending.id}/reply`, { decision: "once" });
    }
    await delay(100);
  }
  await wait(terminal);
  await delay(1000);
  const rows = (await records())
    .slice(before)
    .filter((row) => row.event?.sessionID === id || row.event?.data?.sessionID === id);
  const trace = (await readFile(join(root, "trace.jsonl"), "utf8").catch(() => ""))
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .filter((row) => row.sessionId === id && (row.event.startsWith("tool.") || row.event === "permission.request"))
    .map(({ event, toolNativeName, toolCallId, nativeId }) => ({ event, toolNativeName, toolCallId, nativeId }));
  return {
    sessionID: id,
    pending: answered,
    evaluations: rows.filter((row) => row.hook === "evaluate").map((row) => row.event),
    toolHooks: rows
      .filter((row) => row.hook === "execute.before" || row.hook === "execute.after")
      .map((row) => ({ hook: row.hook, id: row.event.id, tool: row.event.tool, status: row.event.status })),
    permissionEvents: rows
      .filter((row) => row.hook === "event" && String(row.event.type).startsWith("permission."))
      .map((row) => row.event),
    terminals: rows.filter((row) => row.hook === "event" && TERMINAL.includes(row.event.type)).map((row) => row.event),
    trace,
    mcpCalls: (await readFile(join(root, "mcp-calls.jsonl"), "utf8").catch(() => ""))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line)),
    records: rows,
  };
}
