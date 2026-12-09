#!/usr/bin/env node
// Hook-surface re-probe for GitHub Copilot CLI builds after 1.0.101, with no
// model spend. Every mode runs the real binary against the loopback playback
// model (packages/cli/test/harness-playback.ts) through the BYOK variables the
// playback lane uses, with a private COPILOT_HOME and a disposable git
// repository per session. No GitHub login or provider credential is involved.
//
//   node --experimental-strip-types .capture/copilot/surface-probe.mjs <mode> [args...]
//
// Modes (each writes .capture/copilot/captured/surface/<build>/<mode>/, git-ignored):
//   discover [modelId...]   advertised tools and live argument keys per model id
//                           and wire API (completions, responses)
//   tools                   camelCase and PascalCase tool-event payloads for the
//                           tools discovery found that the adapter does not map
//   progress                hook progress lines on sessionStart, agentStop and
//                           subagentStop: -p stdout/stderr, the events log and
//                           every model request (the TUI half is
//                           surface-probe-pty.mjs)
//   prompt-context          userPromptSubmitted additionalContext, beside and
//                           without modifiedPrompt, and two hooks' context
//   subagent-stop           how many consecutive subagentStop blocks run
//   subagent-response       subagentStop modifiedResponse: does the parent see it
//   plugin-env              a --plugin-dir hook's environment and data-directory
//                           writes, with and without the sandbox flag
//
// COPILOT_BINARY selects the build (default: probe.mjs's resolution). Every run
// sets COPILOT_AUTO_UPDATE=false and records `--version` under it.
import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { register } from "node:module";
import { tmpdir, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { resolveCopilotBinary } from "./probe.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "../..");
register(new URL("../../scripts/ts-resolve-hook.mjs", import.meta.url).href);
const { describeTools, runProcess, startModelPlayback } = await import(
  pathToFileURL(join(REPO, "packages/cli/test/harness-playback.ts")).href
);
const { withoutCredentials } = await import(pathToFileURL(join(REPO, "scripts/drive-capture-session.mjs")).href);

for (const name of Object.keys(process.env)) if (/^CLAUDE/.test(name) || name === "AI_AGENT") delete process.env[name];

export const BIN = process.env.COPILOT_BINARY ?? resolveCopilotBinary();
export const NONCE = randomBytes(4).toString("hex");
const TEE = join(HERE, "tee.mjs");
const PROBE_LOCALAPPDATA = join(tmpdir(), "hkn-copilot-surface-localappdata");
mkdirSync(PROBE_LOCALAPPDATA, { recursive: true });

export function copilotVersion() {
  const env = { ...process.env, COPILOT_AUTO_UPDATE: "false" };
  return execFileSync(BIN, ["--version"], { env, encoding: "utf8" }).split(/\r?\n/)[0].trim();
}

export const BUILD = copilotVersion();
export const OUT_ROOT = join(HERE, "captured", "surface", BUILD.match(/\d+\.\d+\.\d+/)?.[0] ?? "unknown");

/** BYOK environment for the loopback model; `modelId` picks Copilot's per-model agent configuration. */
export function copilotEnv(baseUrl, home, { modelId = "gpt-5.4", wire = "completions", extra = {} } = {}) {
  // An account's own BYOK configuration (COPILOT_MODEL, which wins over
  // COPILOT_PROVIDER_MODEL_ID; COPILOT_PROVIDER_API_KEY_COMMAND, which Copilot
  // runs per request) must not reach a probe: drop every inherited COPILOT_*.
  const inherited = Object.fromEntries(Object.entries(withoutCredentials()).filter(([name]) => !/^COPILOT_/i.test(name)));
  return {
    ...inherited,
    // The binary keeps search-index and experiment caches under
    // %LOCALAPPDATA%\copilot whatever COPILOT_HOME says; a probe must not write
    // the account's own copy.
    ...(process.platform === "win32" ? { LOCALAPPDATA: PROBE_LOCALAPPDATA } : {}),
    COPILOT_HOME: home,
    COPILOT_AUTO_UPDATE: "false",
    COPILOT_ALLOW_ALL: "true",
    COPILOT_PROVIDER_BASE_URL: `${baseUrl}/v1`,
    COPILOT_PROVIDER_TYPE: "openai",
    COPILOT_PROVIDER_WIRE_API: wire,
    COPILOT_PROVIDER_API_KEY: "hooknostic-playback",
    COPILOT_PROVIDER_MODEL_ID: modelId,
    COPILOT_PROVIDER_WIRE_MODEL: "hooknostic-playback",
    COPILOT_PROVIDER_MAX_PROMPT_TOKENS: "128000",
    COPILOT_PROVIDER_MAX_OUTPUT_TOKENS: "8192",
    ...extra,
  };
}

/** A tee entry: appends stdin to <captured>/<label>.jsonl, prints `output`, exits `exitCode`. */
export function tee(captured, label, output, exitCode = 0) {
  return {
    type: "command",
    exec: process.execPath,
    args: [TEE, captured, label, output === undefined ? "" : typeof output === "string" ? output : JSON.stringify(output), String(exitCode)],
    timeoutSec: 30,
  };
}

/** An entry running a hook script with node, its environment carrying the probe's variables. */
export function script(path, env = {}) {
  return { type: "command", exec: process.execPath, args: [path], env, timeoutSec: 30 };
}

/** A disposable git project with a hook file, a private COPILOT_HOME and a capture directory. */
export function prepareProject(label, { hooks = {}, files = {} } = {}) {
  const root = mkdtempSync(join(tmpdir(), `hkn-copilot-surface-${label}-`));
  const project = join(root, "project");
  const home = join(root, "copilot-home");
  const captured = join(root, "captured");
  mkdirSync(join(project, ".github", "hooks"), { recursive: true });
  mkdirSync(home, { recursive: true });
  mkdirSync(captured, { recursive: true });
  writeFileSync(join(project, "README.md"), "# copilot surface probe\n");
  writeFileSync(join(project, "seed.txt"), "alpha\nbeta\n");
  for (const [path, contents] of Object.entries(typeof files === "function" ? files({ root, project, captured }) : files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), contents);
  }
  const hookDoc = typeof hooks === "function" ? hooks({ root, project, captured }) : hooks;
  if (Object.keys(hookDoc).length > 0) {
    writeFileSync(join(project, ".github", "hooks", "probe.json"), JSON.stringify({ version: 1, hooks: hookDoc }, null, 2));
  }
  execFileSync("git", ["init", "-q"], { cwd: project });
  execFileSync("git", ["config", "core.autocrlf", "false"], { cwd: project });
  execFileSync("git", ["add", "-A"], { cwd: project });
  execFileSync("git", ["-c", "user.email=capture@example.invalid", "-c", "user.name=capture", "commit", "-qm", "probe"], {
    cwd: project,
  });
  return { root, project, home, captured };
}

/** Read every <label>.jsonl the tee wrote, as parsed payloads. */
export function readCaptured(captured) {
  if (!existsSync(captured)) return {};
  return Object.fromEntries(
    readdirSync(captured)
      .filter((name) => name.endsWith(".jsonl"))
      .map((name) => [
        name.slice(0, -".jsonl".length),
        readFileSync(join(captured, name), "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => {
            const record = JSON.parse(line);
            try {
              return { at: record.at, input: JSON.parse(record.input) };
            } catch {
              return record;
            }
          }),
      ]),
  );
}

/** Every events.jsonl / log line under COPILOT_HOME that mentions `needle`. */
export function inHome(home, needle) {
  const walk = (dir) =>
    existsSync(dir)
      ? readdirSync(dir).flatMap((name) => {
          const path = join(dir, name);
          return statSync(path).isDirectory() ? walk(path) : [path];
        })
      : [];
  return walk(home).flatMap((file) => {
    let text;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      return [];
    }
    return text
      .split("\n")
      .filter((line) => line.includes(needle))
      .map((line) => {
        let type;
        try {
          type = JSON.parse(line).type;
        } catch {
          type = undefined;
        }
        return { file: file.slice(home.length + 1), type, excerpt: line.slice(0, 600) };
      });
  });
}

/** The session events log records, in order. */
export function sessionEvents(home) {
  const dir = join(home, "session-state");
  if (!existsSync(dir)) return [];
  const walk = (d) =>
    readdirSync(d).flatMap((name) => {
      const path = join(d, name);
      return statSync(path).isDirectory() ? walk(path) : [path];
    });
  return walk(dir)
    .filter((file) => file.endsWith("events.jsonl"))
    .flatMap((file) =>
      readFileSync(file, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line)),
    );
}

/** Where in each recorded request `needle` appears, by message role. */
export function inRequests(requests, needle) {
  return requests.flatMap((body, index) => {
    if (!JSON.stringify(body).includes(needle)) return [];
    const messages = body.messages ?? body.input ?? [];
    const where = messages
      .filter((message) => JSON.stringify(message).includes(needle))
      .map((message) => message.role ?? message.type ?? "unknown");
    return [{ request: index, where: where.length > 0 ? where : ["elsewhere"] }];
  });
}

/**
 * A Responses-API loopback model for Copilot. The shared playback server's
 * Responses stream follows Codex, whose client assembles items from the
 * stream; Copilot 1.0.123 reported "The model returned an empty response" for
 * it, text and tool turns alike, because its client reads the finished
 * `response.output` of `response.completed`. This one states each item in both
 * places. Turns: { kind: "text", text } or { kind: "tool", toolName,
 * freeformInput } (a custom tool call) or { kind: "tool", toolName, arguments }
 * (a function call). Requests without tools (titling) get the last text turn.
 */
export async function startResponsesPlayback(turns) {
  const requests = [];
  const errors = [];
  let turn = 0;
  const sockets = new Set();
  const server = createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      const path = (request.url ?? "").split("?")[0];
      if (/\/models$/.test(path)) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ object: "list", data: [{ id: "hooknostic-playback", object: "model", owned_by: "hooknostic" }] }));
        return;
      }
      const body = Buffer.concat(chunks).toString("utf8");
      const parsed = body === "" ? {} : JSON.parse(body);
      requests.push(parsed);
      const agentTurn = Array.isArray(parsed.tools) && parsed.tools.length > 0;
      if (agentTurn) turn += 1;
      const fallback = [...turns].reverse().find((action) => action.kind === "text") ?? { kind: "text", text: "done" };
      const action = agentTurn ? (turns[Math.min(turn, turns.length) - 1] ?? fallback) : fallback;
      const id = `resp_probe_${turn}_${requests.length}`;
      let item;
      if (action.kind === "tool" && action.freeformInput !== undefined) {
        item = { id: `ctc_${id}`, type: "custom_tool_call", call_id: `call_${id}`, name: action.toolName, input: action.freeformInput, status: "completed" };
      } else if (action.kind === "tool") {
        item = { id: `fc_${id}`, type: "function_call", call_id: `call_${id}`, name: action.toolName, arguments: JSON.stringify(action.arguments ?? {}), status: "completed" };
      } else {
        item = { id: `msg_${id}`, type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: action.text ?? "done", annotations: [] }] };
      }
      const usage = { input_tokens: 10, input_tokens_details: { cached_tokens: 0 }, output_tokens: 3, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 13 };
      const base = { id, object: "response", created_at: 0, model: "hooknostic-playback" };
      let sequence = 0;
      const events = [
        { type: "response.created", response: { ...base, status: "in_progress", output: [] } },
        { type: "response.in_progress", response: { ...base, status: "in_progress", output: [] } },
        { type: "response.output_item.added", output_index: 0, item: item.type === "message" ? { ...item, status: "in_progress", content: [] } : item },
      ];
      if (item.type === "message") {
        const text = item.content[0].text;
        events.push(
          { type: "response.content_part.added", item_id: item.id, output_index: 0, content_index: 0, part: { type: "output_text", text: "", annotations: [] } },
          { type: "response.output_text.delta", item_id: item.id, output_index: 0, content_index: 0, delta: text },
          { type: "response.output_text.done", item_id: item.id, output_index: 0, content_index: 0, text },
          { type: "response.content_part.done", item_id: item.id, output_index: 0, content_index: 0, part: item.content[0] },
        );
      } else if (item.type === "custom_tool_call") {
        events.push(
          { type: "response.custom_tool_call_input.delta", item_id: item.id, output_index: 0, delta: item.input },
          { type: "response.custom_tool_call_input.done", item_id: item.id, output_index: 0, input: item.input },
        );
      } else {
        events.push(
          { type: "response.function_call_arguments.delta", item_id: item.id, output_index: 0, delta: item.arguments },
          { type: "response.function_call_arguments.done", item_id: item.id, output_index: 0, arguments: item.arguments },
        );
      }
      events.push(
        { type: "response.output_item.done", output_index: 0, item },
        { type: "response.completed", response: { ...base, status: "completed", output: [item], usage } },
      );
      response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
      for (const event of events) response.write(`event: ${event.type}\ndata: ${JSON.stringify({ ...event, sequence_number: sequence++ })}\n\n`);
      response.end();
    });
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  await new Promise((done, fail) => {
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => done());
  });
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    requests,
    errors,
    close: () =>
      new Promise((done) => {
        server.close(() => done());
        for (const socket of sockets) socket.destroy();
      }),
  };
}

/** One headless session. */
export async function headless(paths, { script: turns, prompt = "Do the scripted step, then stop.", args = [], modelId, wire, extra, protocol }) {
  const playback =
    wire === "responses" ? await startResponsesPlayback(turns) : await startModelPlayback(protocol ?? "openai-chat", "rewrite", turns);
  let result;
  try {
    result = await runProcess(
      BIN,
      ["--trust-folder", "--allow-all-tools", "--disable-client-telemetry", "--no-auto-update", ...args, "-p", prompt],
      { cwd: paths.project, timeoutMs: 240_000, env: copilotEnv(playback.baseUrl, paths.home, { modelId, wire, extra }) },
    );
  } catch (error) {
    result = { code: "timeout", stdout: "", stderr: String(error).slice(0, 4000) };
  } finally {
    await playback.close();
  }
  return { result, requests: playback.requests, errors: playback.errors };
}

export function save(mode, name, value) {
  const dest = join(OUT_ROOT, mode);
  mkdirSync(dest, { recursive: true });
  const path = join(dest, name);
  writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value, null, 2) + "\n", "utf8");
  return path;
}

// ---------------------------------------------------------------- discover

const DEFAULT_MODEL_IDS = ["gpt-5.4", "gpt-4.1", "claude-sonnet-4.5", "gemini-2.5-pro", "hooknostic-unknown"];

async function discover(argv) {
  const wires = argv.includes("--responses") ? ["completions", "responses"] : ["completions"];
  const experimental = argv.includes("--experimental");
  const modelIds = argv.filter((arg) => !arg.startsWith("--"));
  const ids = modelIds.length > 0 ? modelIds : DEFAULT_MODEL_IDS;
  const summary = existsSync(join(OUT_ROOT, "discover", "discovery.json"))
    ? JSON.parse(readFileSync(join(OUT_ROOT, "discover", "discovery.json"), "utf8")).summary
    : {};
  for (const modelId of ids) {
    for (const wire of wires) {
      const paths = prepareProject(`discover`);
      const run = await headless(paths, {
        script: [{ kind: "text", text: "discovery complete" }],
        modelId,
        wire,
        args: experimental ? ["--experimental"] : [],
      });
      const request = run.requests.find((entry) => describeTools(entry).length > 0);
      const tools = request === undefined ? [] : describeTools(request);
      const label = `${modelId}@${wire}${experimental ? "+experimental" : ""}`;
      summary[label] = { exit: run.result.code, errors: run.errors, tools };
      // Keep the full schema of every tool so key choice is never remembered.
      save("discover", `${label}.request.json`, request ?? {});
      console.log(`[discover ${label}] exit=${run.result.code} tools=${tools.map((t) => (t.type && t.type !== "function" ? `${t.name}(${t.type})` : t.name)).join(", ")}`);
      if (run.result.code !== 0) console.log(run.result.stderr.slice(-1500));
    }
  }
  console.log(`-> ${save("discover", "discovery.json", { build: BUILD, binary: BIN, summary })}`);
}

// ---------------------------------------------------------------- tools

/** Every tool event in both spellings, each teed under its own label. */
function toolHooks({ captured }) {
  const events = [
    ["preToolUse", "PreToolUse"],
    ["postToolUse", "PostToolUse"],
    ["postToolUseFailure", "PostToolUseFailure"],
    ["permissionRequest", "PermissionRequest"],
  ];
  return Object.fromEntries(
    events.flatMap(([camel, pascal]) => [
      [camel, [tee(captured, `camel-${camel}`)]],
      [pascal, [tee(captured, `pascal-${pascal}`)]],
    ]),
  );
}

const PATCHES = {
  "patch-add": "*** Begin Patch\n*** Add File: added.txt\n+hooknostic probe\n*** End Patch\n",
  "patch-update": "*** Begin Patch\n*** Update File: seed.txt\n@@\n-alpha\n+gamma\n*** End Patch\n",
  "patch-update-move": "*** Begin Patch\n*** Update File: seed.txt\n*** Move to: moved.txt\n@@\n-alpha\n+beta\n*** End Patch\n",
  "patch-delete": "*** Begin Patch\n*** Delete File: doomed.txt\n*** End Patch\n",
  "patch-multi": "*** Begin Patch\n*** Add File: one.txt\n+one\n*** Update File: seed.txt\n@@\n-alpha\n+delta\n*** End Patch\n",
};

async function tools(argv) {
  const only = argv.filter((arg) => !arg.startsWith("--"));
  const cases = {
    ...Object.fromEntries(
      Object.entries(PATCHES).map(([name, patch]) => [
        name,
        {
          wire: "responses",
          script: () => [{ kind: "tool", toolName: "apply_patch", freeformInput: patch }, { kind: "text", text: "done" }],
        },
      ]),
    ),
    // An absolute path in the patch, as a model given an absolute cwd may write.
    "patch-absolute": {
      wire: "responses",
      script: ({ project }) => [
        {
          kind: "tool",
          toolName: "apply_patch",
          freeformInput: `*** Begin Patch\n*** Add File: ${join(project, "absolute.txt")}\n+absolute\n*** End Patch\n`,
        },
        { kind: "text", text: "done" },
      ],
    },
    // The non-GPT tool set's create and edit, for the permissionRequest shape
    // their calls carry beside apply_patch's.
    "create-claude": {
      wire: "completions",
      modelId: "claude-sonnet-4.5",
      script: ({ project }) => [
        { kind: "tool", toolName: "create", arguments: { path: join(project, "created.txt"), file_text: "created\n" } },
        { kind: "text", text: "done" },
      ],
    },
    "edit-claude": {
      wire: "completions",
      modelId: "claude-sonnet-4.5",
      script: ({ project }) => [
        { kind: "tool", toolName: "edit", arguments: { path: join(project, "seed.txt"), old_str: "alpha", new_str: "omega" } },
        { kind: "text", text: "done" },
      ],
    },
    rg: {
      wire: "completions",
      script: ({ project }) => [
        { kind: "tool", toolName: "rg", arguments: { pattern: "alpha", paths: project, output_mode: "content" } },
        { kind: "text", text: "done" },
      ],
    },
  };
  const summary = {};
  for (const [name, spec] of Object.entries(cases)) {
    if (only.length > 0 && !only.includes(name)) continue;
    const paths = prepareProject(name, {
      hooks: toolHooks,
      files: { "project/doomed.txt": "goodbye\n" },
    });
    const run = await headless(paths, { script: spec.script(paths), modelId: spec.modelId ?? "gpt-5.4", wire: spec.wire });
    const captured = readCaptured(paths.captured);
    const files = readdirSync(paths.project).filter((entry) => !entry.startsWith("."));
    summary[name] = {
      exit: run.result.code,
      errors: run.errors,
      labels: Object.fromEntries(Object.entries(captured).map(([label, records]) => [label, records.length])),
      projectFiles: files,
      seed: existsSync(join(paths.project, "seed.txt")) ? readFileSync(join(paths.project, "seed.txt"), "utf8") : null,
    };
    save(`tools/${name}`, "captured.json", captured);
    save(`tools/${name}`, "drive.json", { ...summary[name], tail: (run.result.stdout + run.result.stderr).slice(-3000) });
    console.log(`[tools ${name}] exit=${run.result.code} errors=${run.errors.length} labels=${Object.keys(captured).join(",")} files=${files.join(",")}`);
  }
  save("tools", "summary.json", { build: BUILD, summary });
}

// ---------------------------------------------------------------- promote

/** The account segment to redact, and nothing else about a path (as make-fixtures.mjs). */
const ACCOUNT = process.env.HOOKNOSTIC_CAPTURE_ACCOUNT ?? userInfo().username;

function redact(value) {
  if (typeof value === "string") return value.replaceAll(ACCOUNT, "user");
  if (Array.isArray(value)) return value.map(redact);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [redact(key), redact(entry)]));
  }
  return value;
}

/**
 * Reviewed captures -> fixtures/copilot/1.0 input (+ hint) files. Writes only
 * the stems listed here and never removes a fixture; canonical files come from
 * the adapter's generate-canonical test afterwards.
 */
const PROMOTIONS = {
  "tool-before-apply-patch": { from: "tools/patch-multi", label: "camel-preToolUse", hint: "preToolUse" },
  "tool-before-pascal-apply-patch": { from: "tools/patch-multi", label: "pascal-PreToolUse" },
  "permission-request-apply-patch": { from: "tools/patch-multi", label: "camel-permissionRequest", hint: "permissionRequest" },
  "permission-request-create": { from: "tools/create-claude", label: "camel-permissionRequest", hint: "permissionRequest" },
  "tool-before-rg": { from: "tools/rg", label: "camel-preToolUse", hint: "preToolUse" },
  "tool-before-pascal-rg": { from: "tools/rg", label: "pascal-PreToolUse" },
};

function promote(argv) {
  const fixtures = join(REPO, "fixtures", "copilot", "1.0");
  const only = argv.filter((arg) => !arg.startsWith("--"));
  for (const [stem, spec] of Object.entries(PROMOTIONS)) {
    if (only.length > 0 && !only.includes(stem)) continue;
    const captured = JSON.parse(readFileSync(join(OUT_ROOT, spec.from, "captured.json"), "utf8"));
    const record = captured[spec.label]?.[spec.index ?? 0];
    if (record === undefined) throw new Error(`${spec.from} has no ${spec.label}[${spec.index ?? 0}]`);
    writeFileSync(join(fixtures, `${stem}.input.json`), `${JSON.stringify(redact(record.input), null, 2)}\n`);
    if (spec.hint !== undefined) {
      writeFileSync(join(fixtures, `${stem}.enrichment.json`), `${JSON.stringify({ nativeEvent: spec.hint }, null, 2)}\n`);
    }
    console.log(`wrote ${stem} from ${spec.from}/${spec.label}`);
  }
}

// ---------------------------------------------------------------- main

const MODES = { discover, tools, promote };

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [mode, ...rest] = process.argv.slice(2);
  console.log(`${BUILD} (${BIN}) nonce ${NONCE}`);
  if (!(mode in MODES)) {
    console.error(`unknown mode ${mode}; known: ${Object.keys(MODES).join(", ")}`);
    process.exit(2);
  }
  await MODES[mode](rest);
  process.exit(0);
}
