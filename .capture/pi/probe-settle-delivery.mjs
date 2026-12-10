// Model-free probe of how pi delivers agent_settled to extensions, and what an
// extension can do about a continuation it posts from one. Plain pi only; no
// generated extension. Two questions:
//
// Delivery: can a later extension tell which run a settle ends? A holding
// extension loads before a later one that logs every before_agent_start,
// agent_start, assistant message_end and agent_settled (with isIdle() and the
// branch tip).
//   late-settle     the first settle is held 2 s; a second prompt meanwhile
//   held-both       the first settle is held 2 s and the second 3 s, so the
//                   first is released after the second run's reply; a
//                   second prompt meanwhile
//   held-triggered  a third extension, loaded first, continues the first run
//                   at once with sendMessage({triggerTurn: true}), as a
//                   stop-preventing extension does; the first settle is held 2 s
//
// The other cases: can an extension drop a stop-prevention continuation that
// pi 1.x held behind another prompt, when the continuation finally runs?
// pi 1.3.0 and 1.8.0 hold a prompt sent while agent_settled handlers run, and
// a sendMessage({triggerTurn: true}) made during them, and run both afterwards
// in arrival order (README, "Prevention after an incomplete or stale run"). So
// a continuation decided for one run can run after another run, even one that
// was cancelled or failed. This probe asks whether the continuation can be
// revalidated where it starts. Its extension holds the first settle 2 s, the
// probe sends a second prompt meanwhile, and the extension then posts a hidden
// continuation (`hkn-continuation`). When that run starts, the extension:
//   none          does nothing (the continuation's fate without revalidation)
//   none-fail     does nothing, and the second prompt's request fails (HTTP 400)
//   throw         throws from the continuation's before_agent_start
//   abort-before  calls ctx.abort() from the continuation's before_agent_start
//   abort-start   calls ctx.abort() from the agent_start that follows it
// A third prompt follows, to see whether the continuation's hidden message
// reaches the model in the user's next turn. The record per case: every model
// request (and whether its messages carried the continuation), the
// extension's log (before_agent_start, agent_start, message_end,
// agent_settled), pi's extension_error rows, and the persisted messages.
//
// After `pnpm run bundle`, with HKN_PI_SCRATCH_ROOT and HKN_PI_BINARY naming a
// scratch install (isolated-pi.mjs) and HKN_PI_EXPECTED_VERSION:
//   node --experimental-strip-types .capture/pi/probe-settle-delivery.mjs [case...] [--scratch <dir>]
// A run of every case writes a redacted summary to
// .capture/pi/settle-delivery-evidence/<version>.json, refusing to replace
// one; a run of named cases only prints. `--scratch <dir>` (.capture/README.md)
// runs the version check and each case in a new subdirectory of it, left in
// place; without it, each runs in a temporary directory removed afterwards.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { register } from "node:module";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

register(new URL("../../scripts/ts-resolve-hook.mjs", import.meta.url).href);
const { runProcess, spawnIntact, writePiProviderExtension } = await import("../../packages/cli/test/harness-playback.ts");
const { withoutCredentials } = await import("../../scripts/drive-capture-session.mjs");
const { piHarness } = await import("../../packages/adapter-pi/src/harness.ts");
const { caseRoot, isolatedPiEnvironment, isolatedPiVersion, removeCaseRoot, scratchOption, scratchPiBinary } =
  await import("./isolated-pi.mjs");
const repo = fileURLToPath(new URL("../../", import.meta.url));

const { scratch, rest: named } = scratchOption(process.argv.slice(2));
const pi = scratchPiBinary();
const version = await isolatedPiVersion(runProcess, pi, withoutCredentials(), scratch);
const expected = process.env.HKN_PI_EXPECTED_VERSION ?? piHarness.referenceVersion;
if (version !== expected) throw new Error(`Expected build ${expected}, found ${version}`);
const evidence =
  named.length > 0 ? undefined : join(repo, ".capture/pi/settle-delivery-evidence", `${version}.json`);
if (evidence !== undefined && existsSync(evidence)) throw new Error(`Refusing to replace ${evidence}`);

const MARKER = "hkn-continuation-marker";
const CASES = ["late-settle", "held-both", "held-triggered", "none", "none-fail", "throw", "abort-before", "abort-start"];
for (const label of named) if (!CASES.includes(label)) throw new Error("Unknown case: " + label);

const lines = (path) =>
  existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];

async function until(predicate, label, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = predicate();
    if (value) return value;
    await delay(25);
  }
  throw new Error(`Timed out: ${label}`);
}

const extension = `import { appendFileSync } from "node:fs";
const file = process.env.HKN_LOG;
const mode = process.env.HKN_MODE;
const log = (row) => appendFileSync(file, JSON.stringify({ at: Date.now(), ...row }) + "\\n");
let settles = 0;
let continuing = false;
export default function (pi) {
  pi.on("before_agent_start", (event, ctx) => {
    const ours = event.messageType === "custom" && event.message?.customType === "hkn-continuation";
    log({ type: "before_agent_start", messageType: event.messageType ?? null, ours });
    if (!ours) return undefined;
    continuing = true;
    if (mode === "throw") throw new Error("hkn revalidation refused the continuation");
    if (mode === "abort-before") {
      log({ type: "abort called", where: "before_agent_start" });
      ctx.abort();
    }
    return undefined;
  });
  pi.on("agent_start", (_event, ctx) => {
    log({ type: "agent_start", continuing });
    if (continuing && mode === "abort-start") {
      log({ type: "abort called", where: "agent_start" });
      ctx.abort();
    }
  });
  pi.on("message_end", (event) =>
    log({ type: "message_end", role: event.message?.role ?? null, stopReason: event.message?.stopReason ?? null }),
  );
  pi.on("agent_settled", async (event) => {
    settles += 1;
    continuing = false;
    log({ type: "agent_settled", aborted: event.aborted });
    if (settles !== 1) return;
    log({ type: "holding" });
    await new Promise((done) => setTimeout(done, 2000));
    pi.sendMessage({ customType: "hkn-continuation", content: ${JSON.stringify(MARKER)}, display: false }, { triggerTurn: true });
    log({ type: "posted" });
  });
}
`;

/**
 * Loaded before the later extension: holds its n-th agent_settled for the
 * n-th of HKN_HOLDS (milliseconds, comma-separated); the rest pass at once.
 */
const delayer = `import { appendFileSync } from "node:fs";
const log = (row) => appendFileSync(process.env.HKN_LOG, JSON.stringify({ at: Date.now(), ...row }) + "\\n");
const holds = (process.env.HKN_HOLDS ?? "").split(",").filter(Boolean).map(Number);
let settles = 0;
export default function (pi) {
  pi.on("agent_settled", async () => {
    settles += 1;
    const settle = settles;
    const ms = holds[settle - 1];
    if (!ms) return;
    log({ type: "holding", by: "holding extension", settle });
    await new Promise((done) => setTimeout(done, ms));
    log({ type: "released", by: "holding extension", settle });
  });
}
`;

/** held-triggered, loaded first: continues the first run at once, as a stop-preventing extension does. */
const trigger = `import { appendFileSync } from "node:fs";
const log = (row) => appendFileSync(process.env.HKN_LOG, JSON.stringify({ at: Date.now(), ...row }) + "\\n");
let settles = 0;
export default function (pi) {
  pi.on("agent_settled", () => {
    settles += 1;
    if (settles !== 1) return;
    pi.sendMessage({ customType: "hkn-trigger", content: "Keep going.", display: false }, { triggerTurn: true });
    log({ type: "triggered", by: "triggering extension" });
  });
}
`;

/** Loaded last: what a later extension (such as hooknostic) is handed, in order. */
const later = `import { appendFileSync } from "node:fs";
const log = (row) => appendFileSync(process.env.HKN_LOG, JSON.stringify({ at: Date.now(), ...row }) + "\\n");
const read = (get) => {
  try {
    return get();
  } catch {
    return "unreadable";
  }
};
export default function (pi) {
  pi.on("before_agent_start", (event) =>
    log({ type: "before_agent_start", by: "later extension", messageType: event.messageType ?? "none" }),
  );
  pi.on("agent_start", () => log({ type: "agent_start", by: "later extension" }));
  pi.on("message_end", (event) => {
    if (event.message?.role === "assistant")
      log({ type: "message_end", by: "later extension", stopReason: event.message.stopReason });
  });
  pi.on("agent_settled", (event, ctx) => {
    const tip = read(() => ctx.sessionManager.getBranch().filter((entry) => entry.type === "message").at(-1)?.message);
    log({
      type: "agent_settled",
      by: "later extension",
      aborted: event.aborted,
      idle: read(() => ctx.isIdle()),
      tip: typeof tip === "object" && tip !== null ? tip.role + ":" + (tip.stopReason ?? "") + ":" + JSON.stringify(tip.content).slice(0, 40) : tip,
    });
  });
}
`;

/** Text replies; agent request `failAt` (from 0) fails with HTTP 400. */
async function startModel(failAt) {
  const requests = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (data) => (body += data));
    request.on("end", () => {
      if (/\/models$/.test(request.url?.split("?")[0] ?? "")) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ object: "list", data: [{ id: "hooknostic-playback", object: "model" }] }));
        return;
      }
      const parsed = body === "" ? {} : JSON.parse(body);
      if (!(Array.isArray(parsed.tools) && parsed.tools.length > 0)) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ choices: [{ index: 0, message: { role: "assistant", content: "" } }] }));
        return;
      }
      const index = requests.length;
      requests.push({ continuation: body.includes(MARKER) });
      if (index === failAt) {
        response.writeHead(400, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: { message: "continuation probe status 400" } }));
        return;
      }
      const base = { id: `chatcmpl-cc-${index}`, object: "chat.completion.chunk", created: 0, model: "m" };
      response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      for (const choice of [
        { index: 0, delta: { role: "assistant", content: `REPLY_${index + 1}` }, finish_reason: null },
        { index: 0, delta: {}, finish_reason: "stop" },
      ])
        response.write(`data: ${JSON.stringify({ ...base, choices: [choice] })}\n\n`);
      response.end("data: [DONE]\n\n");
    });
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    requests,
    close: async () => {
      server.closeAllConnections();
      await new Promise((done) => server.close(done));
    },
  };
}

function sessionMessages(root) {
  const messages = [];
  const walk = (dir) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith(".jsonl"))
        for (const row of lines(path)) if (row.type === "message" && row.message) messages.push(row.message);
    }
  };
  walk(join(root, "agent", "sessions"));
  return messages.map((message) =>
    message.role === "assistant"
      ? `assistant:${message.stopReason}`
      : message.role === "custom"
        ? `custom:${message.customType}`
        : message.role,
  );
}

async function run(mode) {
  const model = await startModel(mode === "none-fail" ? 1 : -1);
  const root = caseRoot(scratch, "hkn-pi-settle-", mode);
  const project = join(root, "project");
  for (const path of [project, join(project, ".git"), join(root, "agent")]) mkdirSync(path, { recursive: true });
  // Delivery cases: extensions in load order, and the settles the holding one holds.
  const delivery = {
    "late-settle": { files: { "delayer.js": delayer, "later.js": later }, holds: "2000", secondPrompt: true },
    "held-both": { files: { "delayer.js": delayer, "later.js": later }, holds: "2000,3000", secondPrompt: true },
    "held-triggered": {
      files: { "trigger.js": trigger, "delayer.js": delayer, "later.js": later },
      holds: "2000",
      secondPrompt: false,
    },
  }[mode];
  const files = delivery?.files ?? { "revalidate.js": extension };
  for (const [name, source] of Object.entries(files)) writeFileSync(join(project, name), source);
  const provider = await writePiProviderExtension(project, model.baseUrl);
  const log = join(root, "log.jsonl");
  const child = spawnIntact(
    pi.command,
    [
      ...pi.args,
      "--provider",
      "hooknostic-playback",
      "--model",
      "hooknostic-playback",
      "-e",
      provider,
      ...Object.keys(files).flatMap((name) => ["-e", join(project, name)]),
      "--no-skills",
      "--approve",
      "--mode",
      "rpc",
    ],
    {
      cwd: project,
      // Every name the probe sets goes through `set`, so no inherited
      // spelling of it sits beside the probe's value (.capture/README.md).
      env: isolatedPiEnvironment(withoutCredentials(), root, {
        set: { HKN_LOG: log, HKN_MODE: mode, HKN_HOLDS: delivery?.holds ?? "" },
      }),
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  const rows = [];
  let pending = "";
  let closed = false;
  child.stdout.on("data", (data) => {
    pending += data;
    const parts = pending.split("\n");
    pending = parts.pop();
    for (const line of parts.filter(Boolean)) rows.push(JSON.parse(line));
  });
  child.stderr.on("data", () => {});
  child.on("close", () => (closed = true));
  let id = 0;
  const send = async (type, extra = {}) => {
    const key = String(++id);
    child.stdin.write(JSON.stringify({ id: key, type, ...extra }) + "\n");
    return until(() => rows.find((row) => row.type === "response" && row.id === key), type);
  };
  try {
    await send("prompt", { message: "First prompt." });
    await until(() => lines(log).some((row) => row.type === "holding"), "first settle held");
    const second =
      delivery?.secondPrompt === false ? undefined : await send("prompt", { message: "Second prompt." });
    if (delivery !== undefined) {
      const held = delivery.holds.split(",").length;
      await until(() => lines(log).filter((row) => row.type === "released").length === held, "settles released", 60000);
      await until(
        () => lines(log).filter((row) => row.type === "agent_settled").length >= 2,
        "two settles handed on",
        30000,
      );
      await delay(2000);
    } else {
      await until(() => lines(log).some((row) => row.type === "posted"), "continuation posted");
      // Quiet: whatever the continuation does, it does within this.
      await delay(6000);
      // A later prompt: does the continuation's hidden message reach the model
      // in the user's next turn, whatever became of its own run?
      const before = model.requests.length;
      await send("prompt", { message: "Third prompt." });
      await until(() => model.requests.length > before, "third prompt's request");
      await delay(1000);
    }
    const logged = lines(log);
    const start = logged[0]?.at ?? 0;
    return {
      mode,
      secondPrompt:
        second === undefined ? "none" : second.success ? "accepted" : `refused: ${String(second.error).slice(0, 120)}`,
      // "carries continuation": the request's messages include the hidden continuation.
      requests: model.requests.map((entry) => (entry.continuation ? "carries continuation" : "prompt only")),
      log: logged.map((row) => {
        const { at, type, ...rest } = row;
        const detail = Object.entries(rest)
          .map(([key, value]) => `${key}=${value}`)
          .join(" ");
        return `+${at - start} ${type}${detail ? " " + detail : ""}`;
      }),
      extensionErrors: rows.filter((row) => row.type === "extension_error").map((row) => String(row.error).slice(0, 120)),
      messages: sessionMessages(root),
    };
  } finally {
    child.stdin.end();
    await until(() => closed, "rpc exit", 5000).catch(() => child.kill());
    await model.close();
    removeCaseRoot(scratch, root, { maxRetries: 10, retryDelay: 200 });
  }
}

const cases = {};
for (const mode of CASES) {
  if (named.length > 0 && !named.includes(mode)) continue;
  cases[mode] = await run(mode);
  console.log(JSON.stringify(cases[mode]));
}
if (evidence !== undefined) {
  mkdirSync(dirname(evidence), { recursive: true });
  const summary = { probe: "probe-continuation-cancel", version, platform: process.platform, date: new Date().toISOString().slice(0, 10), cases };
  writeFileSync(evidence, JSON.stringify(summary, null, 2) + "\n");
}
