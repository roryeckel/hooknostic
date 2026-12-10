// README, "Permission decline and siblings". Constructed loopback replies; the
// hook payloads and bus events are the harness's own.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const TERMINAL = ["session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"];
const read = (path) => readFile(path, "utf8").catch(() => null);

/**
 * One session per scenario. `reply` declines through the permission API, as a
 * user would; otherwise the generated hook's permission.request block
 * (playback effect `permission-deny`) denies the ask. `single` asks for one
 * shell call; `siblings` asks for one of two parallel calls and allows the
 * other, which finishes 5 s later unless the host stops it.
 */
export async function auditDecline({ api, wait, records, model, project, reply, root }) {
  const outcomes = [];
  for (const scenario of ["single", "siblings"]) {
    model.setMode(scenario === "siblings" ? "siblings" : "tool");
    const before = (await records()).length;
    const requestCount = model.requests.length;
    const traceBefore = ((await read(join(root, "trace.jsonl"))) ?? "").split("\n").filter(Boolean).length;
    const permissions =
      scenario === "siblings"
        ? [
            { action: "*", resource: "*", effect: "allow" },
            { action: "shell", resource: "*hooknostic-decline*", effect: "ask" },
          ]
        : [{ action: "*", resource: "*", effect: "ask" }];
    const {
      data: { id },
    } = await api("/session", {
      location: { directory: project },
      model: { id: "hooknostic-playback", providerID: "playback" },
      permissions,
    });
    await api(`/session/${id}/prompt`, { text: "Run the shell probe, then stop." });
    let pending;
    if (reply) {
      pending = await wait(async () => (await api(`/session/${id}/permission`)).data[0]);
      await api(`/session/${id}/permission/${pending.id}/reply`, { decision: "reject" });
    }
    const mine = (row) =>
      row.event?.sessionID === id || row.event?.data?.sessionID === id || row.event?.data?.item?.sessionID === id;
    await wait(async () =>
      (await records())
        .slice(before)
        .some((row) => row.hook === "event" && TERMINAL.includes(row.event.type) && mine(row)),
    );
    // The hook's deny leaves the execution to succeed, so the playback hook's
    // stop prevention starts a continuation, whose stop takes the notice:
    // wait for both. After a decline, wait long enough for a post, or the
    // sibling's 5 s timer, to show if anything did either.
    const settled = async () => {
      const rows = (await records()).slice(before).filter(mine);
      const terminals = rows.filter((row) => row.hook === "event" && TERMINAL.includes(row.event.type)).length;
      const notices = rows.filter((row) => row.hook === "event" && row.event.type === "session.inbox.enqueued" &&
        JSON.stringify(row.event.data).includes("hooknostic-notify-marker")).length;
      return terminals >= 2 && notices >= 1;
    };
    if (reply) await delay(8000);
    else await wait(settled);
    const rows = (await records()).slice(before).filter(mine);
    const trace = ((await read(join(root, "trace.jsonl"))) ?? "")
      .split("\n")
      .filter(Boolean)
      .slice(traceBefore)
      .map((line) => JSON.parse(line))
      .filter((row) => row.sessionId === id);
    outcomes.push({
      scenario,
      reply,
      sessionID: id,
      pending,
      permissions,
      terminals: rows.filter((row) => row.hook === "event" && TERMINAL.includes(row.event.type)).map((row) => row.event),
      executionsStarted: rows.filter((row) => row.hook === "event" && row.event.type === "session.execution.started")
        .length,
      modelRequests: model.requests.length - requestCount,
      evaluations: rows.filter((row) => row.hook === "evaluate").map((row) => row.event),
      toolHooks: rows
        .filter((row) => row.hook === "execute.before" || row.hook === "execute.after")
        .map((row) => ({ hook: row.hook, id: row.event.id, tool: row.event.tool, status: row.event.status, error: row.event.error })),
      toolEvents: rows
        .filter((row) => row.hook === "event" && String(row.event.type).startsWith("session.tool."))
        .map((row) => row.event),
      inbox: rows
        .filter((row) => row.hook === "event" && String(row.event.type).startsWith("session.inbox."))
        .map((row) => row.event),
      trace: trace.map(({ event, nativeEvent, toolNativeName, nativeId, turnId }) => ({ event, nativeEvent, toolNativeName, nativeId, turnId })),
      files: {
        executed: await read(join(project, "permission-executed.txt")),
        siblingStarted: await read(join(project, "sibling-started.txt")),
        siblingFinished: await read(join(project, "sibling-finished.txt")),
      },
      records: rows,
    });
  }
  return outcomes;
}
