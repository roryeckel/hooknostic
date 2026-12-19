// README. Scenarios for the route probes over `serve`: the audit writes the
// probe plugin's control file before each session, drives it through the API,
// and keeps what the session recorded. Constructed loopback replies; the hook
// payloads, permission requests and bus events are the harness's own.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const TERMINAL = ["session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"];

// `writeControl(data)` writes the probe plugin's control file: the drive's
// held-file writer (run-files.mjs, writeOutput), so a file someone swapped in
// at that name is refused before anything is written through it.
export async function auditRoutes({ api, wait, records, model, project, effect, writeControl }) {
  if (typeof writeControl !== "function") throw new Error("auditRoutes needs writeControl, the run's writer for route-control.json");
  const setControl = async (value) => writeControl(JSON.stringify(value));
  const executed = async () =>
    (await readFile(join(project, "permission-executed.txt"), "utf8").catch(() => "")).split("\n").filter(Boolean).length;
  const create = async (permissions) =>
    (await api("/session", {
      location: { directory: project },
      model: { id: "hooknostic-playback", providerID: "playback" },
      permissions,
    })).data.id;
  const mine = (id) => (row) => JSON.stringify(row).includes(id);
  const terminals = async (id, from) =>
    (await records()).slice(from).filter((row) => row.hook === "event" && TERMINAL.includes(row.event.type) && row.event.data?.sessionID === id);
  // Every request since `from`, with where each nonce appears: the message role,
  // or "system", and a snippet. A request with no tools is auxiliary (a title).
  const requestsSince = (from, nonces) =>
    model.requests.slice(from).map((request, index) => ({
      index: from + index,
      agent: Boolean(request.tools?.length),
      roles: (request.messages ?? []).map((message) => message.role),
      found: nonces.flatMap((nonce) =>
        (request.messages ?? []).flatMap((message, at) => {
          const text = typeof message.content === "string" ? message.content : JSON.stringify(message.content ?? "");
          const i = text.indexOf(nonce);
          return i < 0 ? [] : [{ nonce, at, role: message.role, snippet: text.slice(Math.max(0, i - 120), i + nonce.length + 80) }];
        }),
      ),
    }));
  // Prompt a session and answer each pending permission with `decide`, until
  // `count` terminals of the session have arrived (or `settle` passed after the
  // first), then wait `settle` ms more.
  const turn = async (id, { text = "Run the shell probe, then stop.", decide, count = 1, settle = 3000 } = {}) => {
    const from = (await records()).length;
    const requestsFrom = model.requests.length;
    const executedBefore = await executed();
    await api(`/session/${id}/prompt`, { text });
    const answered = [];
    await wait(async () => {
      if (decide)
        for (const pending of (await api(`/session/${id}/permission`)).data ?? []) {
          if (answered.some((seen) => seen.id === pending.id)) continue;
          const decision = decide(pending, answered.length);
          answered.push({ ...pending, reply: decision });
          await api(`/session/${id}/permission/${pending.id}/reply`, decision);
        }
      return (await terminals(id, from)).length >= 1;
    });
    const deadline = Date.now() + 20000;
    while ((await terminals(id, from)).length < count && Date.now() < deadline) await delay(100);
    await delay(settle);
    const rows = (await records()).slice(from).filter(mine(id));
    return {
      answered,
      executions: rows.filter((row) => row.hook === "event" && row.event.type === "session.execution.started").length,
      terminals: rows.filter((row) => row.hook === "event" && TERMINAL.includes(row.event.type)).map((row) => row.event.type + (row.event.data.reason ? `:${row.event.data.reason}` : "")),
      ran: (await executed()) - executedBefore,
      routes: rows.filter((row) => row.hook.startsWith("route.")),
      inbox: rows.filter((row) => row.hook === "event" && String(row.event.type).startsWith("session.inbox.")).map((row) => ({ type: row.event.type, item: row.event.data?.item && { type: row.event.data.item.type, text: row.event.data.item.payload?.text } })),
      toolHooks: rows.filter((row) => row.hook === "execute.before" || row.hook === "execute.after").map((row) => ({ hook: row.hook, id: row.event.id, tool: row.event.tool, status: row.event.status, error: row.event.error?.message })),
      requestsFrom,
      // What the model was told about each tool call in this turn.
      toolMessages: [...new Set(model.requests.slice(requestsFrom).flatMap((request) =>
        (request.messages ?? []).filter((message) => message.role === "tool").map((message) => JSON.stringify(message.content).slice(0, 400))))],
      rows,
    };
  };
  const outcomes = [];
  const scenario = async (name, body) => {
    try {
      outcomes.push({ name, ...(await body()) });
    } catch (error) {
      outcomes.push({ name, error: String(error?.stack ?? error) });
    }
  };
  const allow = [{ action: "*", resource: "*", effect: "allow" }];
  const ask = [{ action: "*", resource: "*", effect: "ask" }];
  const once = () => ({ decision: "once" });

  if (effect === "route-assert") {
    model.setMode("tool");
    await scenario("allow-rules", async () => {
      await setControl({ assert: {} });
      const id = await create(allow);
      return { sessionID: id, ...(await turn(id, { decide: once })) };
    });
    await scenario("allow-rules-forced-once", async () => {
      await setControl({ assert: {}, forceAsk: true });
      const id = await create(allow);
      return { sessionID: id, ...(await turn(id, { decide: once })) };
    });
    await scenario("allow-rules-forced-reject", async () => {
      await setControl({ assert: {}, forceAsk: true });
      const id = await create(allow);
      return { sessionID: id, ...(await turn(id, { decide: () => ({ decision: "reject" }) })) };
    });
    await scenario("allow-rules-forced-reject-feedback", async () => {
      await setControl({ assert: {}, forceAsk: true });
      const id = await create(allow);
      return { sessionID: id, ...(await turn(id, { decide: () => ({ decision: "reject", message: "hooknostic-reject-feedback" }) })) };
    });
    await scenario("ask-rules-own-action", async () => {
      await setControl({ assert: {} });
      const id = await create(ask);
      return { sessionID: id, ...(await turn(id, { decide: once })) };
    });
    await scenario("ask-rules-shell-action", async () => {
      await setControl({ assert: { action: "shell" } });
      const id = await create(ask);
      return { sessionID: id, ...(await turn(id, { decide: once })) };
    });
    await scenario("deny-rule", async () => {
      await setControl({ assert: {}, forceAsk: true });
      const id = await create([...allow, { action: "hooknostic-approval", resource: "*", effect: "deny" }]);
      return { sessionID: id, ...(await turn(id, { decide: once })) };
    });
    await scenario("forced-always-then-again", async () => {
      model.setMode("tool-each-turn");
      await setControl({ assert: {}, forceAsk: true });
      const id = await create(allow);
      const first = await turn(id, { decide: () => ({ decision: "always" }) });
      const second = await turn(id, { decide: once, text: "Run the shell probe again, then stop." });
      model.setMode("tool");
      return { sessionID: id, first, second };
    });
    await scenario("ask-rules-always-then-again", async () => {
      model.setMode("tool-each-turn");
      await setControl({ assert: {} });
      const id = await create(ask);
      const first = await turn(id, { decide: () => ({ decision: "always" }) });
      const second = await turn(id, { decide: once, text: "Run the shell probe again, then stop." });
      model.setMode("tool");
      return { sessionID: id, first, second };
    });
  }

  if (effect === "route-idle") {
    const idleTurn = async (control, mode, options = {}) => {
      model.setMode(mode);
      await setControl(control);
      const id = await create(allow);
      return { sessionID: id, ...(await turn(id, options)) };
    };
    await scenario("no-admit", () => idleTurn({ idle: {} }, "tool"));
    await scenario("admit-once", () => idleTurn({ idle: { admit: true, max: 1 } }, "tool"));
    await scenario("admit-once-resume-false", () => idleTurn({ idle: { admit: true, max: 1, resume: false } }, "tool"));
    await scenario("admit-five", () => idleTurn({ idle: { admit: true, max: 5 } }, "tool", { settle: 5000 }));
    await scenario("fail", () => idleTurn({ idle: { admit: true, max: 1 } }, "fail"));
    await scenario("interrupt", async () => {
      model.setMode("hang");
      await setControl({ idle: { admit: true, max: 1 } });
      const id = await create(allow);
      const from = model.requests.length;
      const pending = turn(id, { settle: 3000 });
      await wait(() => model.requests.slice(from).some((request) => request.tools?.length));
      await api(`/session/${id}/interrupt`, {});
      return { sessionID: id, ...(await pending) };
    });
    await scenario("subagent-late", async () => {
      model.setMode("subagent");
      process.env.HKN_CHILD_DELAY_MS = "4000";
      try {
        await setControl({ idle: {} });
        const id = await create(allow);
        return { sessionID: id, ...(await turn(id, { count: 2, settle: 6000 })) };
      } finally {
        delete process.env.HKN_CHILD_DELAY_MS;
      }
    });
    await scenario("subagent-late-admit", async () => {
      model.setMode("subagent");
      process.env.HKN_CHILD_DELAY_MS = "4000";
      try {
        await setControl({ idle: { admit: true, max: 1 } });
        const id = await create(allow);
        return { sessionID: id, ...(await turn(id, { count: 2, settle: 6000 })) };
      } finally {
        delete process.env.HKN_CHILD_DELAY_MS;
      }
    });
  }

  if (effect === "route-instructions") {
    const nonce = (name) => `hooknostic-instr-${name}`;
    await scenario("prompt-put-persist-remove", async () => {
      model.setMode("tool");
      const key = "hooknostic-probe";
      await setControl({ instructions: { put: "prompt", key, value: nonce("A") } });
      const id = await create(allow);
      const first = await turn(id);
      await setControl({});
      model.setMode("text");
      const second = await turn(id, { text: "Say anything." });
      await setControl({ instructions: { remove: "prompt", key } });
      const third = await turn(id, { text: "Say anything again." });
      await setControl({});
      const fourth = await turn(id, { text: "And once more." });
      return {
        sessionID: id,
        turns: [first, second, third, fourth].map((t) => ({ ...t, requests: requestsSince(t.requestsFrom, [nonce("A"), key]) })),
      };
    });
    await scenario("created-put", async () => {
      model.setMode("text");
      await setControl({ instructions: { put: "created", key: "hooknostic-created", value: nonce("B") } });
      const id = await create(allow);
      await delay(1000);
      const first = await turn(id, { text: "Say anything." });
      return { sessionID: id, first: { ...first, requests: requestsSince(first.requestsFrom, [nonce("B")]) } };
    });
    await scenario("after-tool-put", async () => {
      model.setMode("tool");
      await setControl({ instructions: { put: "execute.after", key: "hooknostic-after", value: nonce("C") } });
      const id = await create(allow);
      const first = await turn(id);
      return { sessionID: id, first: { ...first, requests: requestsSince(first.requestsFrom, [nonce("C")]) } };
    });
    await scenario("compaction", async () => {
      model.setMode("text");
      await setControl({ instructions: { put: "prompt", key: "hooknostic-compact", value: nonce("D") } });
      const id = await create(allow);
      const first = await turn(id, { text: "Say anything." });
      await setControl({});
      model.setMode("summary");
      const before = model.requests.length;
      const from = (await records()).length;
      const response = await api(`/session/${id}/compact`, {});
      await wait(async () => (await records()).slice(from).some((row) => row.hook === "event" && ["session.compaction.ended", "session.compaction.failed"].includes(row.event.type) && row.event.data?.sessionID === id));
      await delay(1500);
      const compaction = {
        response,
        events: (await records()).slice(from).filter((row) => row.hook === "event" && String(row.event.type).startsWith("session.compaction.") && row.event.data?.sessionID === id).map((row) => row.event.type),
        requests: requestsSince(before, [nonce("D")]),
      };
      model.setMode("text");
      const after = await turn(id, { text: "After compaction." });
      return {
        sessionID: id,
        first: { ...first, requests: requestsSince(first.requestsFrom, [nonce("D")]) },
        compaction,
        after: { ...after, requests: requestsSince(after.requestsFrom, [nonce("D")]) },
      };
    });
  }

  if (effect === "route-instructions-more") {
    // Where a put lands after the session's first request, what an update to a
    // key announces, how markup in a value is rendered, and whether a put at
    // session.created races a prompt sent at once.
    const special = 'hooknostic-instr-E <tag attr="1"> & done';
    const turns = async (id, plans, nonces) => {
      const out = [];
      for (const [index, plan] of plans.entries()) {
        await setControl(plan.control ?? {});
        model.setMode(plan.mode ?? "text");
        const t = await turn(id, { text: `Turn ${index + 1}.` });
        out.push({ ...t, requests: requestsSince(t.requestsFrom, nonces) });
      }
      await setControl({});
      return out;
    };
    await scenario("later-put", async () => {
      const id = await create(allow);
      const key = "hooknostic-later";
      return {
        sessionID: id,
        turns: await turns(id, [{}, { control: { instructions: { put: "prompt", key, value: special } } }, {}], ["hooknostic-instr-E", key]),
      };
    });
    await scenario("update", async () => {
      const id = await create(allow);
      const key = "hooknostic-update";
      return {
        sessionID: id,
        turns: await turns(id, [
          { control: { instructions: { put: "prompt", key, value: "hooknostic-instr-F1" } } },
          { control: { instructions: { put: "prompt", key, value: "hooknostic-instr-F2" } } },
          {},
        ], ["hooknostic-instr-F1", "hooknostic-instr-F2"]),
      };
    });
    await scenario("after-tool-then-turn", async () => {
      const id = await create(allow);
      return {
        sessionID: id,
        turns: await turns(id, [
          { mode: "tool", control: { instructions: { put: "execute.after", key: "hooknostic-after-2", value: "hooknostic-instr-G" } } },
          {},
        ], ["hooknostic-instr-G"]),
      };
    });
    await scenario("later-put-compaction", async () => {
      // An entry first announced as a system update (put after the session's
      // first request): does compaction keep it, and where?
      const id = await create(allow);
      const key = "hooknostic-later-compact";
      const before = await turns(id, [{}, { control: { instructions: { put: "prompt", key, value: "hooknostic-instr-J" } } }], ["hooknostic-instr-J"]);
      model.setMode("summary");
      const from = (await records()).length;
      const requestsFrom = model.requests.length;
      await api(`/session/${id}/compact`, {});
      await wait(async () => (await records()).slice(from).some((row) => row.hook === "event" && ["session.compaction.ended", "session.compaction.failed"].includes(row.event.type) && row.event.data?.sessionID === id));
      await delay(1500);
      const compaction = requestsSince(requestsFrom, ["hooknostic-instr-J"]);
      const after = await turns(id, [{}], ["hooknostic-instr-J"]);
      return { sessionID: id, turns: [...before, ...after], compaction };
    });
    await scenario("created-race", async () => {
      model.setMode("text");
      await setControl({ instructions: { put: "created", key: "hooknostic-race", value: "hooknostic-instr-H" } });
      const id = await create(allow);
      const first = await turn(id, { text: "Say anything at once." });
      await setControl({});
      return { sessionID: id, first: { ...first, requests: requestsSince(first.requestsFrom, ["hooknostic-instr-H"]) } };
    });
  }

  if (effect === "route-instructions-keys") {
    // Which keys a put accepts: one session per key, put at the prompt hook.
    for (const key of ["hooknostic-plain", "hooknostic_under", "hooknostic-Upper", "hooknostic.dot", "hooknostic:colon", "hooknostic-prompt-msg_2595f73b4001ovifhToplveqYp"]) {
      await scenario(`key ${key}`, async () => {
        model.setMode("text");
        await setControl({ instructions: { put: "prompt", key, value: `hooknostic-instr-key ${key}` } });
        const id = await create(allow);
        const first = await turn(id, { text: "Say anything." });
        await setControl({});
        return { sessionID: id, first: { ...first, requests: requestsSince(first.requestsFrom, [`hooknostic-instr-key ${key}`]) } };
      });
    }
  }

  if (effect === "route-form") {
    await scenario("form-after-turn", async () => {
      model.setMode("text");
      const title = "hooknostic-form-notice";
      await setControl({ form: { create: "succeeded", title, fields: [{ key: "ack", type: "string", title: "Acknowledge", required: false }] } });
      const id = await create(allow);
      const first = await turn(id, { text: "Say anything.", settle: 4000 });
      await setControl({});
      const listed = (await api(`/session/${id}/form`)).data ?? (await api(`/session/${id}/form`));
      const second = await turn(id, { text: "Say anything again." });
      const listedAfter = await api(`/session/${id}/form`);
      return {
        sessionID: id,
        first: { ...first, requests: requestsSince(first.requestsFrom, [title, "Acknowledge"]) },
        listed,
        second: { ...second, requests: requestsSince(second.requestsFrom, [title, "Acknowledge"]) },
        listedAfter,
        formEvents: (await records()).filter((row) => row.hook === "event" && /form/i.test(String(row.event.type))).map((row) => ({ type: row.event.type, data: row.event.data })),
      };
    });
  }
  return outcomes;
}
