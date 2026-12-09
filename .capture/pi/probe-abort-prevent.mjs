// Model-free probe: does the generated pi extension restart a run the user
// aborted? It builds the real generated extension with Pi playback's turn.stop
// hook, which prevents the stop once per session (`prevent-stop-once`), loads
// it as project delivery, and drives pi against a loopback chat server that
// holds the first model request open. The run is then cancelled in flight and
// the probe records what follows: model requests, agent_start events, the
// tee's agent_settled payloads (`aborted`) and custom-message
// before_agent_start events, and the playback trace's turn.stop dispatches.
//
// Cases, each in a disposable home, agent directory and project:
//   rpc-abort        --mode rpc; `prompt`, then `abort` once the request is held
//   control          --mode rpc; the request is answered, so the run completes
//   rpc-error        --mode rpc; the request fails with HTTP 400 (not retried)
//   rpc-retry-abort  --mode rpc; HTTP 503, then `abort_retry` during the backoff
//   rpc-retry-exhausted  --mode rpc; HTTP 503 on the attempt and its one retry
//   rpc-abort-tool   --mode rpc; the model calls a tool that waits, then `abort`
//   tui-esc          the interactive TUI under a ConPTY; the prompt, then Esc
//
// Capture: run with Node's type stripping, after `pnpm run bundle`, with
// HKN_PI_SCRATCH_ROOT and HKN_PI_BINARY naming a scratch install
// (isolated-pi.mjs), and HKN_PI_EXPECTED_VERSION when it is not the reference:
//   node --experimental-strip-types .capture/pi/probe-abort-prevent.mjs [case]
// Writes .capture/pi/captured-abort-prevent/<version>/<case>.json (ignored).
//
// Playback (`--playback --output <file>`): Pi playback drives the RPC cases
// against the lane's installed pi, as it does probe-completion, expecting
// HOOKNOSTIC_PLAYBACK_VERSION, and writes every record to <file>.
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire, register } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

register(new URL("../../scripts/ts-resolve-hook.mjs", import.meta.url).href);
const { buildPlaybackArtifact, runProcess, spawnIntact, writePiProviderExtension } =
  await import("../../packages/cli/test/harness-playback.ts");
const { withoutCredentials } = await import("../../scripts/drive-capture-session.mjs");
const { piAdapter } = await import("../../packages/adapter-pi/src/index.ts");
const { piHarness } = await import("../../packages/adapter-pi/src/harness.ts");
const { isolatedPiEnvironment, isolatedPiVersion, scratchPiBinary } = await import("./isolated-pi.mjs");
const repo = fileURLToPath(new URL("../../", import.meta.url));
const argv = process.argv.slice(2);
const playback = argv.includes("--playback");
const outputIndex = argv.indexOf("--output");
const output = outputIndex >= 0 ? resolve(argv[outputIndex + 1]) : undefined;
const only = argv.find((value, index) => !value.startsWith("--") && (outputIndex < 0 || index !== outputIndex + 1));
if (playback && output === undefined) throw new Error("--playback needs --output <file>");
// Playback drives the lane's own pi, as probe-completion does; a capture
// drives only a scratch build (isolated-pi.mjs).
const pi = playback ? { command: process.env.HKN_PI_BINARY ?? "pi", args: [] } : scratchPiBinary();
const version = await isolatedPiVersion(runProcess, pi, withoutCredentials());
const expected =
  (playback ? process.env.HOOKNOSTIC_PLAYBACK_VERSION : process.env.HKN_PI_EXPECTED_VERSION) ??
  piHarness.referenceVersion;
if (version !== expected) throw new Error(`Expected build ${expected}, found ${version}`);
/**
 * How long the probe watches for a continuation after the run settles. The
 * control case records how long the continuation actually took to start: 0 to
 * 4 ms on 0.84.4, 1.3.0 and 1.8.0 (Windows), so playback watches less.
 */
const QUIET_MS = playback ? 3000 : 8000;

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

/** The probe's slow tool: it settles only when pi aborts it (or after 60 s). */
const WAIT_TOOL = "hkn_wait";
const waitToolExtension = `export default function (pi) {
  pi.registerTool({
    name: ${JSON.stringify(WAIT_TOOL)},
    label: "wait",
    description: "Waits until cancelled.",
    parameters: { type: "object", properties: {} },
    async execute(_id, _params, signal) {
      await new Promise((done, fail) => {
        const timer = setTimeout(done, 60000);
        signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          fail(new Error("hkn_wait aborted"));
        });
      });
      return { content: [{ type: "text", text: "waited" }], details: {} };
    },
  });
}
`;

/**
 * A chat-completions server. The first agent request is held open when `hold`
 * is true, or answered with a call to the wait tool when `tool` is true; the
 * first `failCount` agent requests are answered with HTTP `fail` (a status)
 * when it is set. Every other request is answered with text.
 */
async function startModel(hold, fail, { failCount = 1, tool = false } = {}) {
  const requests = [];
  const held = [];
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
      const agentTurn = Array.isArray(parsed.tools) && parsed.tools.length > 0;
      requests.push({ at: Date.now(), agentTurn });
      const ordinal = agentTurn ? requests.filter((entry) => entry.agentTurn).length : 0;
      if (hold && ordinal === 1) {
        held.push(response);
        return;
      }
      if (fail !== undefined && ordinal >= 1 && ordinal <= failCount) {
        response.writeHead(fail, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: { message: `abort-prevent probe status ${fail}` } }));
        return;
      }
      const base = { id: `chatcmpl-abort-${requests.length}`, object: "chat.completion.chunk", created: 0, model: "m" };
      response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      const call = { index: 0, id: "call_hkn_wait", type: "function", function: { name: WAIT_TOOL, arguments: "{}" } };
      const choices =
        tool && ordinal === 1
          ? [
              { index: 0, delta: { role: "assistant", tool_calls: [call] }, finish_reason: null },
              { index: 0, delta: {}, finish_reason: "tool_calls" },
            ]
          : [
              { index: 0, delta: { role: "assistant", content: `REPLY_${requests.length}` }, finish_reason: null },
              { index: 0, delta: {}, finish_reason: "stop" },
            ];
      for (const choice of choices) response.write(`data: ${JSON.stringify({ ...base, choices: [choice] })}\n\n`);
      response.end("data: [DONE]\n\n");
    });
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    requests,
    close: async () => {
      for (const response of held) response.destroy();
      server.closeAllConnections();
      await new Promise((done) => server.close(done));
    },
  };
}

/** A project holding the generated extension, the provider, and the passive tee. */
async function workspace(model, settings = {}) {
  const root = mkdtempSync(join(tmpdir(), "hkn-pi-abort-"));
  const build = await buildPlaybackArtifact(piAdapter(), join(root, "project"));
  const project = build.artifactDir;
  const capture = join(root, "captured");
  for (const path of [capture, join(root, "agent"), join(project, ".git"), join(project, ".pi")])
    mkdirSync(path, { recursive: true });
  const settingsPath = join(project, ".pi/settings.json");
  const existing = existsSync(settingsPath) ? JSON.parse(readFileSync(settingsPath, "utf8")) : {};
  writeFileSync(settingsPath, JSON.stringify({ ...existing, ...settings }));
  cpSync(join(repo, ".capture/pi/hooknostic-capture.ts"), join(project, "capture.ts"));
  writeFileSync(join(project, "wait-tool.js"), waitToolExtension);
  const provider = await writePiProviderExtension(project, model.baseUrl);
  const env = {
    ...isolatedPiEnvironment(withoutCredentials(), root),
    HKN_CAPTURE_DIR: capture,
    HKN_PI_PROBE: "tee",
    HOOKNOSTIC_PLAYBACK_TRACE: build.tracePath,
    HOOKNOSTIC_PLAYBACK_EFFECTS: "prevent-stop-once",
  };
  const args = [
    "--provider",
    "hooknostic-playback",
    "--model",
    "hooknostic-playback",
    "-e",
    provider,
    "-e",
    join(project, "capture.ts"),
    "-e",
    join(project, "wait-tool.js"),
    "--no-skills",
    "--approve",
  ];
  return { root, project, capture, env, args, tracePath: build.tracePath };
}

/** Every message in the persisted session files, in order. */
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
  return messages;
}

/** `role`, with an assistant's stopReason or a failed tool result's isError: the branch tips the shim reads. */
function describeMessage(message) {
  if (message.role === "assistant") return `assistant:${message.stopReason}`;
  if (message.role === "toolResult") return message.isError ? "toolResult:error" : "toolResult";
  return message.role;
}

function observe(label, ws, model, extra) {
  const settled = lines(join(ws.capture, "agent_settled.jsonl")).map((row) => row.payload.event);
  const starts = lines(join(ws.capture, "before_agent_start.jsonl")).map((row) => row.payload.event);
  const trace = existsSync(ws.tracePath) ? lines(ws.tracePath) : [];
  return {
    label,
    version,
    platform: process.platform,
    date: new Date().toISOString(),
    agentRequests: model.requests.filter((entry) => entry.agentTurn).length,
    agentStarts: lines(join(ws.capture, "agent_start.jsonl")).length,
    agentSettled: settled.map((event) => ({ aborted: event.aborted })),
    beforeAgentStart: starts.map((event) => event.messageType ?? "(none)"),
    turnStopDispatches: trace.filter((entry) => entry.event === "turn.stop").length,
    assistantStopReasons: sessionMessages(ws.root)
      .filter((message) => message.role === "assistant")
      .map((message) => message.stopReason),
    messages: sessionMessages(ws.root).map(describeMessage),
    ...extra,
  };
}

async function killTree(child) {
  if (process.platform === "win32" && child.pid) {
    await runProcess("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
      cwd: tmpdir(),
      env: withoutCredentials(),
      timeoutMs: 5000,
    });
  } else child.kill("SIGKILL");
}

function rpc(ws) {
  const child = spawnIntact(pi.command, [...pi.args, ...ws.args, "--mode", "rpc"], {
    cwd: ws.project,
    env: ws.env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const state = { rows: [], times: [], stderr: "", closed: false, id: 0 };
  let pending = "";
  child.stdout.on("data", (data) => {
    pending += data;
    const parts = pending.split("\n");
    pending = parts.pop();
    for (const line of parts.filter(Boolean)) {
      state.rows.push(JSON.parse(line));
      state.times.push(Date.now());
    }
  });
  child.stderr.on("data", (data) => (state.stderr += data));
  child.on("close", () => (state.closed = true));
  state.command = async (type, extra = {}) => {
    const id = String(++state.id);
    child.stdin.write(JSON.stringify({ id, type, ...extra }) + "\n");
    const response = await until(() => state.rows.find((row) => row.type === "response" && row.id === id), type);
    if (!response.success) throw new Error(`${type}: ${response.error}; ${state.stderr}`);
    return response;
  };
  /** Milliseconds from the first agent_settled to the next agent_start, if one came. */
  state.continuationAfterMs = () => {
    const settled = state.rows.findIndex((row) => row.type === "agent_settled");
    const next = state.rows.findIndex((row, index) => index > settled && row.type === "agent_start");
    return settled >= 0 && next >= 0 ? state.times[next] - state.times[settled] : undefined;
  };
  state.stop = async () => {
    child.stdin.end();
    await until(() => state.closed, "rpc exit", 5000).catch(() => killTree(child));
  };
  return state;
}

/** One RPC prompt; `during` interrupts it, if at all, before the run settles. */
async function rpcCase(label, { hold = false, fail, failCount, tool, settings, during } = {}) {
  const model = await startModel(hold, fail, { failCount, tool });
  const ws = await workspace(model, settings);
  const client = rpc(ws);
  try {
    await client.command("prompt", { message: "Reply once." });
    await during?.(client, model);
    await until(() => client.rows.some((row) => row.type === "agent_settled"), "settled");
    await delay(QUIET_MS);
    return observe(label, ws, model, {
      rpcAgentStarts: client.rows.filter((row) => row.type === "agent_start").length,
      rpcRetryStarts: client.rows.filter((row) => row.type === "auto_retry_start").length,
      rpcSettled: client.rows.filter((row) => row.type === "agent_settled").map((row) => ({ aborted: row.aborted })),
      continuationAfterMs: client.continuationAfterMs(),
    });
  } finally {
    await client.stop();
    await model.close();
    rmSync(ws.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

const CASES = {
  // The run is cancelled while its model request is in flight.
  "rpc-abort": () =>
    rpcCase("rpc-abort", {
      hold: true,
      async during(client, model) {
        await until(() => model.requests.some((entry) => entry.agentTurn), "held request");
        await client.command("abort");
      },
    }),
  // The run completes: the prevention the hook asks for is expected here.
  control: () => rpcCase("control"),
  // The model request fails with a status pi does not retry.
  "rpc-error": () => rpcCase("rpc-error", { fail: 400 }),
  // The request fails with a retryable status, and the user cancels the
  // retry during its backoff (Esc in the TUI), as probe-completion does.
  "rpc-retry-abort": () =>
    rpcCase("rpc-retry-abort", {
      fail: 503,
      settings: { retry: { enabled: true, maxRetries: 3, baseDelayMs: 3000 } },
      async during(client) {
        await until(() => client.rows.some((row) => row.type === "auto_retry_start"), "retry backoff");
        await client.command("abort_retry");
      },
    }),
  // Every attempt fails with a retryable status until pi gives up.
  "rpc-retry-exhausted": () =>
    rpcCase("rpc-retry-exhausted", {
      fail: 503,
      failCount: 2,
      settings: { retry: { enabled: true, maxRetries: 1, baseDelayMs: 25 } },
    }),
  // The run is cancelled while a tool it called is still executing.
  "rpc-abort-tool": () =>
    rpcCase("rpc-abort-tool", {
      tool: true,
      async during(client) {
        await until(
          () => client.rows.some((row) => row.type === "tool_execution_start" && row.toolName === WAIT_TOOL),
          "wait tool running",
        );
        await client.command("abort");
      },
    }),
  // Playback does not drive the TUI.
  async "tui-esc"() {
    if (playback) return undefined;
    const pty = createRequire(join(repo, "packages/cli/package.json"))("node-pty");
    const model = await startModel(true);
    const ws = await workspace(model);
    const child = pty.spawn(pi.command, [...pi.args, ...ws.args], {
      name: "xterm-256color",
      cols: 120,
      rows: 40,
      cwd: ws.project,
      env: ws.env,
    });
    child.onData(() => {});
    try {
      await until(() => lines(join(ws.capture, "session_start.jsonl")).length > 0, "tui session_start");
      await delay(1500);
      child.write("Reply once.");
      await delay(300);
      child.write("\r");
      await until(() => model.requests.some((entry) => entry.agentTurn), "held request");
      await delay(500);
      child.write("\u001b");
      await until(() => lines(join(ws.capture, "agent_settled.jsonl")).length > 0, "settled");
      await delay(QUIET_MS);
      return observe("tui-esc", ws, model, {});
    } finally {
      try {
        child.kill();
      } catch {}
      await model.close();
      await delay(500);
      try {
        rmSync(ws.root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
      } catch (error) {
        console.warn(`Left ${ws.root}: ${error.code}`);
      }
    }
  },
};

if (only !== undefined && !(only in CASES)) throw new Error("Unknown case: " + only);
const records = {};
for (const [label, run] of Object.entries(CASES)) {
  if (only && label !== only) continue;
  const record = await run();
  if (record === undefined) continue;
  records[label] = record;
  if (!playback) {
    const out = join(repo, ".capture/pi/captured-abort-prevent", version);
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, `${label}.json`), JSON.stringify(record, null, 2) + "\n");
  }
  console.log(JSON.stringify(record));
}
if (output !== undefined) {
  mkdirSync(dirname(output), { recursive: true });
  writeFileSync(output, JSON.stringify({ version, cases: records }, null, 2) + "\n");
}
// node-pty keeps the event loop alive after the TUI case.
process.exit(0);
