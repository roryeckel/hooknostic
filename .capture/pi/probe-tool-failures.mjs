// Model-free probe: which extension events a failing tool call reaches. pi's
// agent loop answers some failures before the tool runs (argument errors, an
// unknown tool, an aborted run, a block) with an "immediate" result that
// skips the afterToolCall hook, which is what fires tool_result. This drives
// each such failure, plus an executed failure as the control, and records
// every event the passive tee saw and the text the next model request carried.
//
// The shared playback server refuses a tool name the request does not
// declare, so this probe serves its own scripted chat completions: each turn
// lists the calls one assistant message makes, with their raw argument text.
// Each session uses a disposable home, agent directory, and project with a
// repository boundary. Raw results stay in ignored captured-tool-failures/.
// Run with Node's type stripping, after `pnpm run bundle`:
//   node --experimental-strip-types .capture/pi/probe-tool-failures.mjs [case] [--scratch <dir>]
// --scratch names the folder pi runs in (.capture/README.md): each case, and
// the version check, gets its own new subdirectory there, left in place
// afterwards. Without it, each gets a temporary directory, removed afterwards.
// HKN_PI_SCRATCH_ROOT and HKN_PI_BINARY must name a build installed with
// npm install --prefix under that root (isolated-pi.mjs);
// HKN_PI_EXPECTED_VERSION accepts a build other than the reference one. The
// version check runs in its own disposable home.
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { register } from "node:module";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

register(new URL("../../scripts/ts-resolve-hook.mjs", import.meta.url).href);
const { runProcess, writePiProviderExtension } = await import("../../packages/cli/test/harness-playback.ts");
const { withoutCredentials } = await import("../../scripts/drive-capture-session.mjs");
const { piHarness } = await import("../../packages/adapter-pi/src/harness.ts");
const { caseRoot, isolatedPiEnvironment, isolatedPiVersion, removeCaseRoot, scratchOption, scratchPiBinary } =
  await import("./isolated-pi.mjs");
const repo = fileURLToPath(new URL("../../", import.meta.url));
const pi = scratchPiBinary();

const call = (name, args) => ({ name, arguments: typeof args === "string" ? args : JSON.stringify(args) });
const reply = (text) => ({ text });

/** Each case: the tee probe mode and one entry per model turn. */
const CASES = {
  // Control: the bash tool runs and exits 7.
  "executed-error": { turns: [{ calls: [call("bash", { command: "echo hkn-executed; exit 7" })] }, reply("DONE")] },
  // Schema validation fails: bash without its required command.
  "invalid-arguments": { turns: [{ calls: [call("bash", { cmd: "echo hkn-invalid" })] }, reply("DONE")] },
  // The argument text is not JSON.
  "malformed-arguments": { turns: [{ calls: [call("bash", '{"command": "echo hkn-malformed"')] }, reply("DONE")] },
  // A tool the session does not have.
  "unknown-tool": { turns: [{ calls: [call("hkn_no_such_tool", { command: "echo hkn-unknown" })] }, reply("DONE")] },
  // Another tool_call handler blocks the call (the tee's block-bash probe).
  blocked: { probe: "block-bash", turns: [{ calls: [call("bash", { command: "echo hkn-blocked" })] }, reply("DONE")] },
  // The first tool_call handler aborts the run while a two-call batch is
  // being prepared; the second call then meets the aborted signal.
  aborted: {
    probe: "abort-on-tool-call",
    turns: [
      {
        calls: [call("bash", { command: "echo hkn-aborted-first" }), call("bash", { command: "echo hkn-aborted-second" })],
      },
      reply("DONE"),
    ],
  },
};

function chunk(turn, choice) {
  return { id: `chatcmpl-failures-${turn}`, object: "chat.completion.chunk", created: 0, model: "m", choices: [choice] };
}

async function startModel(turns) {
  const requests = [];
  let turn = 0;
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
      requests.push(parsed);
      const agentTurn = Array.isArray(parsed.tools) && parsed.tools.length > 0;
      const step = agentTurn ? (turns[Math.min(++turn, turns.length) - 1] ?? reply("DONE")) : reply("TITLE");
      const events = [];
      if (step.calls) {
        step.calls.forEach((entry, index) => {
          events.push(
            chunk(turn, {
              index: 0,
              delta: {
                ...(index === 0 ? { role: "assistant" } : {}),
                tool_calls: [
                  { index, id: `call_failure_${turn}_${index}`, type: "function", function: { name: entry.name, arguments: "" } },
                ],
              },
              finish_reason: null,
            }),
            chunk(turn, {
              index: 0,
              delta: { tool_calls: [{ index, function: { arguments: entry.arguments } }] },
              finish_reason: null,
            }),
          );
        });
        events.push(chunk(turn, { index: 0, delta: {}, finish_reason: "tool_calls" }));
      } else {
        events.push(
          chunk(turn, { index: 0, delta: { role: "assistant", content: step.text }, finish_reason: null }),
          chunk(turn, { index: 0, delta: {}, finish_reason: "stop" }),
        );
      }
      response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      for (const event of events) response.write(`data: ${JSON.stringify(event)}\n\n`);
      response.end("data: [DONE]\n\n");
    });
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    requests,
    close: () => new Promise((done) => server.close(done)),
  };
}

const { scratch, rest } = scratchOption(process.argv.slice(2));
const only = rest[0];
if (only !== undefined && !(only in CASES)) throw new Error("Unknown case: " + only);
const version = await isolatedPiVersion(runProcess, pi, withoutCredentials(), scratch);
const expected = process.env.HKN_PI_EXPECTED_VERSION ?? piHarness.referenceVersion;
if (version !== expected) throw new Error(`Expected build ${expected}, found ${version}`);
const out = resolve(
  process.env.HKN_PI_FAILURE_OUTPUT ?? join(repo, ".capture/pi/captured-tool-failures", version, process.platform),
);
mkdirSync(out, { recursive: true });

const lines = (path) =>
  existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse) : [];
const summary = {};

for (const [label, config] of Object.entries(CASES)) {
  if (only && label !== only) continue;
  const root = caseRoot(scratch, "hkn-pi-failures-", label);
  try {
    const project = join(root, "project");
    const capture = join(root, "captured");
    for (const path of [project, capture, join(root, "agent"), join(project, ".git"), join(project, ".pi")])
      mkdirSync(path, { recursive: true });
    writeFileSync(join(project, ".pi/settings.json"), "{}");
    cpSync(join(repo, ".capture/pi/hooknostic-capture.ts"), join(project, "capture.ts"));
    const env = {
      ...isolatedPiEnvironment(withoutCredentials(), root),
      HKN_CAPTURE_DIR: capture,
      HKN_PI_PROBE: config.probe ?? "tee",
    };
    const model = await startModel(config.turns);
    let result;
    try {
      const provider = await writePiProviderExtension(project, model.baseUrl);
      result = await runProcess(
        pi.command,
        [
          ...pi.args,
          "--provider",
          "hooknostic-playback",
          "--model",
          "hooknostic-playback",
          "-e",
          provider,
          "-e",
          join(project, "capture.ts"),
          "--no-skills",
          "--approve",
          "--no-session",
          "-p",
          "Run the probe tool calls, then reply.",
        ],
        { cwd: project, env, timeoutMs: 60000 },
      );
    } finally {
      await model.close();
    }
    const target = join(out, label);
    rmSync(target, { recursive: true, force: true });
    mkdirSync(target, { recursive: true });
    cpSync(capture, join(target, "events"), { recursive: true });
    const events = Object.fromEntries(
      readdirSync(capture).map((file) => [file.replace(/\.jsonl$/, ""), lines(join(capture, file))]),
    );
    const pick = (name, map) => (events[name] ?? []).map(({ payload }) => map(payload.event));
    // The tool results the model received in the request after the calls.
    const toolMessages = model.requests.flatMap((request) =>
      (request.messages ?? [])
        .filter((message) => message.role === "tool")
        .map((message) => ({ id: message.tool_call_id, content: message.content })),
    );
    const observation = {
      label,
      version,
      platform: process.platform,
      date: new Date().toISOString(),
      exitCode: result.code,
      stderr: result.stderr.trim().slice(-1000),
      modelRequests: model.requests.length,
      counts: Object.fromEntries(Object.entries(events).map(([name, rows]) => [name, rows.length])),
      toolExecutionStart: pick("tool_execution_start", (e) => ({ toolCallId: e.toolCallId, toolName: e.toolName })),
      toolCall: pick("tool_call", (e) => ({ toolCallId: e.toolCallId, toolName: e.toolName, input: e.input })),
      toolResult: pick("tool_result", (e) => ({ toolCallId: e.toolCallId, isError: e.isError, content: e.content })),
      toolExecutionEnd: pick("tool_execution_end", (e) => ({
        toolCallId: e.toolCallId,
        toolName: e.toolName,
        isError: e.isError,
        text: e.result?.content?.map((part) => part.text).join(""),
      })),
      lastToolMessages: [...new Map(toolMessages.map((entry) => [entry.id, entry])).values()],
    };
    writeFileSync(join(target, "observation.json"), JSON.stringify(observation, null, 2) + "\n");
    summary[label] = {
      exitCode: observation.exitCode,
      tool_execution_start: observation.toolExecutionStart.length,
      tool_call: observation.toolCall.length,
      tool_result: observation.toolResult.length,
      tool_execution_end: observation.toolExecutionEnd.map((e) => `${e.isError ? "error" : "ok"}: ${e.text}`),
    };
    console.log(JSON.stringify({ label, ...summary[label] }));
  } finally {
    removeCaseRoot(scratch, root);
  }
}
writeFileSync(join(out, "summary.json"), JSON.stringify({ version, platform: process.platform, summary }, null, 2) + "\n");
