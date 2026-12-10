import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";

// Probe plugin for the newer v2 plugin routes (README). It exercises each route
// only as the current scenario asks: the audit writes HKN_ROUTE_CONTROL before
// each session, and every callback reads it again, so one server process runs
// every scenario. Records go to the capture plugin's events.jsonl under
// "route.*" names. Constructed probe code; what the host does is the evidence.
const control = () => {
  try {
    return JSON.parse(readFileSync(process.env.HKN_ROUTE_CONTROL, "utf8"));
  } catch {
    return {};
  }
};
// One counter for everything this plugin observes, so the order in which an
// assertion resolved and its permission events arrived on the subscription can
// be read off the records, whatever their timestamps.
let seq = 0;
const errorFacts = (error) => ({
  name: error?.name,
  tag: error?._tag,
  message: String(error?.message ?? error),
  cause: error?.cause === undefined ? undefined : { tag: error.cause?._tag, name: error.cause?.name, message: String(error.cause?.message ?? error.cause) },
  keys: error && typeof error === "object" ? Object.keys(error) : [],
});

export default {
  id: "hooknostic.capture.routes",
  async setup(ctx) {
    const root = process.env.HKN_CAPTURE_DIR;
    const record = (hook, event) =>
      appendFileSync(join(root, "events.jsonl"), JSON.stringify({ hook, directory: ctx.location.directory, at: Date.now(), event }) + "\n");
    record("route.setup", {
      permissionAssert: typeof ctx.permission?.assert,
      instructions: typeof ctx.session?.instructions?.entry?.put,
      form: typeof ctx.session?.form?.create,
      push: typeof ctx.experimental?.push?.send,
    });

    // 1. ctx.permission.assert from execute.before, and an evaluate hook that
    //    can force our own assertion to ask.
    await ctx.tool.hook("execute.before", async (event) => {
      const assert = control().assert;
      if (!assert || event.tool !== "shell") return;
      const input = {
        sessionID: event.sessionID,
        ...(event.agent ? { agent: event.agent } : {}),
        action: assert.action ?? "hooknostic-approval",
        resources: assert.resources ?? [String(event.input?.command ?? "")],
        ...(assert.source === false ? {} : { source: { type: "tool", messageID: event.messageID, id: event.id } }),
        metadata: { hooknostic: "approval", request: `probe-${event.id}-${seq}`, ...(assert.metadata ?? {}) },
      };
      record("route.assert.start", { callID: event.id, input, seq: ++seq });
      try {
        await ctx.permission.assert(input);
        record("route.assert.resolved", { sessionID: event.sessionID, callID: event.id, request: input.metadata.request, seq: ++seq });
      } catch (error) {
        record("route.assert.rejected", { sessionID: event.sessionID, callID: event.id, request: input.metadata.request, seq: ++seq, error: errorFacts(error) });
        if (assert.rethrow !== false) throw error;
      }
    });
    await ctx.permission.hook("evaluate", (event) => {
      const forced = control().forceAsk && event.metadata?.hooknostic === "approval" && event.effect === "allow";
      record("route.evaluate", { ...event, forced });
      if (forced) event.effect = "ask";
    });

    // 2. experimental.idle: record every call; admit a synthetic message while
    //    the scenario's budget lasts.
    const admitted = new Map();
    try {
      await ctx.session.hook("experimental.idle", async (event) => {
        const idle = control().idle;
        const n = admitted.get(event.sessionID) ?? 0;
        record("route.idle", { ...event, n });
        if (!idle?.admit || n >= (idle.max ?? 1)) return;
        admitted.set(event.sessionID, n + 1);
        try {
          await ctx.session.synthetic({ sessionID: event.sessionID, text: `${idle.text ?? "hooknostic-idle-continue"} #${n + 1}`, resume: idle.resume ?? true });
          record("route.idle.admitted", { sessionID: event.sessionID, n: n + 1 });
        } catch (error) {
          record("route.idle.admit-failed", { sessionID: event.sessionID, error: errorFacts(error) });
        }
      });
      record("route.idle.registered", {});
    } catch (error) {
      record("route.idle.unregistered", { error: errorFacts(error) });
    }

    // 3 and 4. Instruction entries and forms, at the points the scenario names.
    const instructions = async (when, sessionID) => {
      const plan = control().instructions;
      if (!plan || !sessionID) return;
      try {
        if (plan.put === when) {
          await ctx.session.instructions.entry.put({ sessionID, key: plan.key, value: plan.value });
          record("route.instructions.put", { when, sessionID, key: plan.key });
        }
        if (plan.remove === when) {
          await ctx.session.instructions.entry.remove({ sessionID, key: plan.key });
          record("route.instructions.removed", { when, sessionID, key: plan.key });
        }
        if (plan.put === when || plan.remove === when)
          record("route.instructions.list", { when, sessionID, entries: await ctx.session.instructions.entry.list({ sessionID }) });
      } catch (error) {
        record("route.instructions.failed", { when, sessionID, error: errorFacts(error) });
      }
    };
    const form = async (when, sessionID) => {
      const plan = control().form;
      if (!plan || plan.create !== when || !sessionID) return;
      try {
        const created = await ctx.session.form.create({ sessionID, title: plan.title, fields: plan.fields });
        record("route.form.created", { when, sessionID, created });
      } catch (error) {
        record("route.form.failed", { when, sessionID, error: errorFacts(error) });
      }
    };
    await ctx.session.hook("prompt", async (event) => {
      await instructions("prompt", event.sessionID);
      await form("prompt", event.sessionID);
    });
    await ctx.tool.hook("execute.after", async (event) => {
      await instructions("execute.after", event.sessionID);
    });
    const controller = new AbortController();
    void (async () => {
      try {
        for await (const event of ctx.event.subscribe({ signal: controller.signal })) {
          const sessionID = event.data?.sessionID;
          if (event.type === "permission.asked" || event.type === "permission.replied")
            record("route.permission", { type: event.type, seq: ++seq, data: event.data });
          if (event.type === "session.created") await instructions("created", sessionID);
          if (event.type === "session.execution.succeeded") {
            await instructions("succeeded", sessionID);
            await form("succeeded", sessionID);
          }
        }
      } catch (error) {
        if (!controller.signal.aborted) record("route.subscription.error", errorFacts(error));
      }
    })();
    return () => controller.abort();
  },
};
