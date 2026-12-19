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
//   patch-rewrite [case...] what runs when preToolUse answers modifiedArgs for
//                           apply_patch (a string, two objects) and for a shell
//                           call (the control), judged by the files on disk;
//                           every start, --version included, with
//                           COPILOT_OFFLINE=true; each session's process log
//                           must show no account and report offline mode
//                           before it is judged. Naming cases replaces only
//                           those in the build's summary.
//   progress [exec|shell]   hook progress lines on sessionStart, preToolUse,
//                           subagentStop and agentStop: -p stdout/stderr, the
//                           events log and every model request (the TUI half is
//                           surface-probe-pty.mjs)
//   prompt-context [v...]   userPromptSubmitted additionalContext, beside and
//                           without modifiedPrompt, and two hooks' context
//   subagent-stop [scope]   how many consecutive subagentStop blocks run, for a
//                           session-scoped hook and a custom agent's own Stop
//   subagent-response       subagentStop modifiedResponse: does the parent see it
//   plugin-env [plain|sandbox]  a --plugin-dir hook's environment and writes
//   trust                   repository and --plugin-dir hooks in an untrusted folder
//   promote                 reviewed captures -> fixtures/copilot/1.0
//
// --scratch <dir> (any mode, and in surface-probe-pty.mjs and
// claude-settings-probe.mjs) names where the sessions run: each case gets its
// own new folder in it, and the scratch LOCALAPPDATA goes there too. Without
// it they go in the temporary folder (.capture/README.md).
//
// COPILOT_BINARY selects the build (default: probe.mjs's resolution). Every run
// sets COPILOT_AUTO_UPDATE=false and records `--version` under it.
import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { register } from "node:module";
import { tmpdir, userInfo } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { assertNoCopilotAccount } from "../../scripts/copilot-account-check.mjs";
import { deleteClaudeNames } from "../../scripts/environment-names.mjs";
import { posixCommand, powershellCommand, scopedStopAgentFile } from "./hook-files.mjs";
import { copilotEnvironment, copilotLaunch, copilotVersion as isolatedVersion, runInLaunch } from "./isolation.mjs";
import { resolveCopilotBinary } from "./probe.mjs";
import { takeScratch } from "./scratch-option.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "../..");
register(new URL("../../scripts/ts-resolve-hook.mjs", import.meta.url).href);
const { describeTools, runProcess, startModelPlayback } = await import(
  pathToFileURL(join(REPO, "packages/cli/test/harness-playback.ts")).href
);

// An enclosing Claude Code session's variables, in every spelling on every
// platform (.capture/README.md); the Git Bash locator stays on Windows.
deleteClaudeNames(process.env, ["AI_AGENT"], { caseInsensitive: true });

// `--scratch <dir>`, read as every Copilot capture runner reads it.
export { takeScratch };

const { scratch: SCRATCH, rest } = takeScratch(process.argv.slice(2));
/** This process's arguments without `--scratch <dir>`, for every runner that imports this module. */
export const PROBE_ARGS = rest;
/** Where each case's own folder is made: `--scratch`, or the temporary folder. */
const SCRATCH_ROOT = SCRATCH ?? tmpdir();
mkdirSync(SCRATCH_ROOT, { recursive: true });

export const BIN = process.env.COPILOT_BINARY ?? resolveCopilotBinary();
export const NONCE = randomBytes(4).toString("hex");
const TEE = join(HERE, "tee.mjs");

/**
 * What `patch-rewrite` adds to every Copilot start, `--version` included:
 * Copilot's offline mode, so it attempts no GitHub authentication, even where
 * the machine holds a stored login (README, "Account isolation").
 */
const PATCH_REWRITE_OFFLINE = Object.freeze({ COPILOT_OFFLINE: "true" });

/** `--version` under a session's isolation, in a scratch folder of its own (isolation.mjs). */
export function copilotVersion() {
  return isolatedVersion(BIN, SCRATCH_ROOT, rest[0] === "patch-rewrite" ? { extra: { ...PATCH_REWRITE_OFFLINE } } : {});
}

export const BUILD = copilotVersion();
export const OUT_ROOT = join(HERE, "captured", "surface", BUILD.match(/\d+\.\d+\.\d+/)?.[0] ?? "unknown");

/**
 * BYOK environment for the loopback model, for a start in the case's project;
 * `modelId` picks Copilot's per-model agent configuration. `paths` is what
 * prepareProject returned: the case's launch (COPILOT_HOME
 * `<root>/copilot-home`, the launch's own folders in `<root>/tmp`) and its
 * project, the start's working folder, where the environment is checked.
 */
export function copilotEnv(baseUrl, paths, { modelId = "gpt-5.4", wire = "completions", extra = {} } = {}) {
  // An account's own BYOK configuration (a COPILOT_MODEL that replaces the wire
  // model and catalog id; COPILOT_PROVIDER_API_KEY_COMMAND, which Copilot runs
  // per request) must not reach a probe, and neither may its home, application
  // data, temp or XDG directories: the case's Copilot launch (isolation.mjs)
  // has its own, Copilot's caches included, and refuses a start or location
  // that would leave the case's folder.
  return copilotEnvironment(paths.launch, paths.project, {
    extra: {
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
    },
  });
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

/**
 * The answering hook. `node answer.mjs <log> <label> <specs.json>` appends
 * {label, received, env?, writes?} to <log>, then prints the label's lines and
 * exits with its code. A spec: { lines: [string|object], exit, env: [names to
 * record], writes: {name: path with ${VAR}}, firstN, then: [lines after N] }.
 */
const ANSWER = `import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
const [log, label, specPath] = process.argv.slice(2);
let raw = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) raw += chunk;
const spec = JSON.parse(readFileSync(specPath, "utf8"))[label] ?? {};
let received;
try { received = JSON.parse(raw); } catch { received = raw; }
const record = { label, at: new Date().toISOString(), cwd: process.cwd(), received };
if (spec.env) record.env = Object.fromEntries(spec.env.map((name) => [name, process.env[name] ?? null]));
if (spec.writes) {
  record.writes = {};
  for (const [name, template] of Object.entries(spec.writes)) {
    const path = template.replace(/\\$\\{([A-Z_]+)\\}/g, (_, v) => process.env[v] ?? "<unset:" + v + ">");
    try { writeFileSync(path, "written by " + label + "\\n"); record.writes[name] = { path, ok: true }; }
    catch (error) { record.writes[name] = { path, ok: false, error: String(error.code ?? error.message) }; }
  }
}
const seen = existsSync(log) ? readFileSync(log, "utf8").split("\\n").filter((line) => line.includes('"label":' + JSON.stringify(label))).length : 0;
appendFileSync(log, JSON.stringify(record) + "\\n");
const lines = (spec.firstN !== undefined && seen >= spec.firstN ? (spec.then ?? []) : (spec.lines ?? [])).map((line) =>
  typeof line === "string" ? line : JSON.stringify(line),
);
// sleepMs holds the final answer back, so lines printed before it (progress)
// stay on a live screen long enough to be seen. eol picks the line ending.
const eol = spec.eol ?? "\\n";
if (spec.sleepMs && lines.length > 1) {
  process.stdout.write(lines.slice(0, -1).join(eol) + eol);
  await new Promise((done) => setTimeout(done, spec.sleepMs));
  process.stdout.write(lines.at(-1) + eol);
} else if (lines.length > 0) process.stdout.write(lines.join(eol) + eol);
process.exit(spec.exit ?? 0);
`;

/** Write the answering hook and its specs into a project root; returns the entry for a label. */
export function answering(root, specs) {
  const hook = join(root, "answer.mjs");
  const specPath = join(root, "answer-specs.json");
  const log = join(root, "answer-log.jsonl");
  writeFileSync(hook, ANSWER, "utf8");
  writeFileSync(specPath, JSON.stringify(specs, null, 2), "utf8");
  return {
    log,
    entry: (label, extra = {}) => ({ type: "command", exec: process.execPath, args: [hook, log, label, specPath], timeoutSec: 30, ...extra }),
    read: () =>
      existsSync(log)
        ? readFileSync(log, "utf8")
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line))
        : [],
  };
}

/**
 * A disposable git project with a hook file, a private COPILOT_HOME, a capture
 * directory, and the case's Copilot launch (isolation.mjs), its own folders in
 * `<root>/tmp`, beside the project.
 */
export function prepareProject(label, { hooks = {}, files = {} } = {}) {
  // Each case its own new folder, in --scratch when given.
  const root = mkdtempSync(join(SCRATCH_ROOT, `hkn-copilot-surface-${label}-`));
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
  const launch = copilotLaunch(root, { home });
  runInLaunch(launch, "git", ["init", "-q"], { cwd: project });
  runInLaunch(launch, "git", ["config", "core.autocrlf", "false"], { cwd: project });
  runInLaunch(launch, "git", ["add", "-A"], { cwd: project });
  runInLaunch(launch, "git", ["-c", "user.email=capture@example.invalid", "-c", "user.name=capture", "commit", "-qm", "probe"], { cwd: project });
  return { root, project, home, captured, launch };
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
      { cwd: paths.project, timeoutMs: 240_000, env: copilotEnv(playback.baseUrl, paths, { modelId, wire, extra }) },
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
    // Two calls in one turn, each with its own model call id: whether each
    // tool event carries its own call's id, the same before and after.
    "call-ids": {
      wire: "completions",
      script: ({ project }) => [
        { kind: "tool", toolName: "view", arguments: { path: join(project, "seed.txt") }, callId: "call_hkn_first" },
        { kind: "tool", toolName: "view", arguments: { path: join(project, "README.md") }, callId: "call_hkn_second" },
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

// ---------------------------------------------------------------- patch-rewrite

/**
 * The harmless call each case scripts, and the distinguishable one its
 * preToolUse rewrite names: each writes its own file, so the files on disk say
 * which ran.
 */
const ORIGINAL_PATCH = "*** Begin Patch\n*** Add File: original.txt\n+original\n*** End Patch\n";
const REWRITTEN_PATCH = "*** Begin Patch\n*** Add File: rewritten.txt\n+rewritten\n*** End Patch\n";
const ORIGINAL_SHELL = { command: "Set-Content -Path original.txt -Value original", description: "Write original.txt" };
const REWRITTEN_SHELL = { command: "Set-Content -Path rewritten.txt -Value rewritten", description: "Write rewritten.txt" };

/**
 * `patch-rewrite [case...]`: what Copilot runs when a preToolUse hook answers
 * modifiedArgs, judged by the files on disk. The hook answers exactly as the
 * adapter encodes a rewrite (apply.ts: `{modifiedArgs}` alone, camelCase, no
 * permissionDecision). `answer` undefined answers nothing: the unrewritten
 * control.
 */
const PATCH_REWRITE_CASES = {
  // The control: a shell call's object rewrite, the channel captured on 1.0.101.
  "shell-rewrite": {
    call: { kind: "tool", toolName: "powershell", arguments: ORIGINAL_SHELL },
    answer: { modifiedArgs: REWRITTEN_SHELL },
  },
  // The reverse mismatch: a shell call's object input replaced by a string
  // (the rewritten command alone).
  "shell-string": {
    call: { kind: "tool", toolName: "powershell", arguments: ORIGINAL_SHELL },
    answer: { modifiedArgs: REWRITTEN_SHELL.command },
  },
  // A string again, but the JSON text of the rewritten arguments: does
  // Copilot parse a string it is given for an object?
  "shell-json-string": {
    call: { kind: "tool", toolName: "powershell", arguments: ORIGINAL_SHELL },
    answer: { modifiedArgs: JSON.stringify(REWRITTEN_SHELL) },
  },
  // The patch alone, with the same hooks answering nothing: it must apply.
  "patch-none": { call: { kind: "tool", toolName: "apply_patch", freeformInput: ORIGINAL_PATCH }, answer: undefined },
  // The patch string replaced by another patch string: the form the hook
  // received (toolArgs is the bare patch).
  "patch-string": {
    call: { kind: "tool", toolName: "apply_patch", freeformInput: ORIGINAL_PATCH },
    answer: { modifiedArgs: REWRITTEN_PATCH },
  },
  // Object replies: the patch under the Responses custom tool call's field
  // name, and under `patch`.
  "patch-object-input": {
    call: { kind: "tool", toolName: "apply_patch", freeformInput: ORIGINAL_PATCH },
    answer: { modifiedArgs: { input: REWRITTEN_PATCH } },
  },
  "patch-object-patch": {
    call: { kind: "tool", toolName: "apply_patch", freeformInput: ORIGINAL_PATCH },
    answer: { modifiedArgs: { patch: REWRITTEN_PATCH } },
  },
  // The other JSON values a portable rewrite can be, for each input form: is
  // any of them taken as "no rewrite" (the original runs), or applied? An
  // array wraps that tool's own rewrite, so an unwrapped one would show.
  ...Object.fromEntries(
    [
      ["null", null, null],
      ["array", [REWRITTEN_SHELL], [REWRITTEN_PATCH]],
      ["number", 42, 42],
      ["boolean", true, true],
    ].flatMap(([form, shell, patch]) => [
      [
        `shell-${form}`,
        { call: { kind: "tool", toolName: "powershell", arguments: ORIGINAL_SHELL }, answer: { modifiedArgs: shell } },
      ],
      [
        `patch-${form}`,
        { call: { kind: "tool", toolName: "apply_patch", freeformInput: ORIGINAL_PATCH }, answer: { modifiedArgs: patch } },
      ],
    ]),
  ),
};

/**
 * The tool call and its output as the last request replayed them to the model
 * (Responses input items), by the model's call id: the hook's toolCallId is
 * not always that id (a custom tool call's carries a `custom_` prefix).
 */
function replayedCall(requests) {
  const items = requests.flatMap((request) => (Array.isArray(request.input) ? request.input : []));
  const call = items.findLast((item) => /^(function|custom_tool)_call$/.test(String(item?.type)));
  if (call === undefined) return null;
  const output = items.findLast((item) => item?.call_id === call.call_id && /_output$/.test(String(item?.type)));
  return {
    callId: call.call_id,
    type: call.type,
    input: call.input ?? call.arguments ?? null,
    output: output === undefined ? null : typeof output.output === "string" ? output.output : JSON.stringify(output.output),
  };
}

/** A project file's contents, or null when it does not exist. */
function projectFile(paths, name) {
  const path = join(paths.project, name);
  return existsSync(path) ? readFileSync(path, "utf8") : null;
}

/**
 * What a session's Copilot process logs say about its offline mode, as
 * booleans: every log reported offline mode, every log skipped the server
 * policy for want of an authenticated GitHub host, and every effective policy
 * it resolved had no source.
 */
function offlineIndicators(home) {
  const dir = join(home, "logs");
  const logs = existsSync(dir)
    ? readdirSync(dir)
        .filter((name) => /^process-.*\.log$/.test(name))
        .map((name) => readFileSync(join(dir, name), "utf8"))
    : [];
  const every = (test) => logs.length > 0 && logs.every(test);
  return {
    offlineMode: every((text) => text.includes("Running in offline mode")),
    noAuthenticatedHost: every((text) => text.includes("no authenticated GitHub host available")),
    policySourceNone: every((text) => {
      const sources = [...text.matchAll(/effective policy resolved: source=(\w+)/g)].map((match) => match[1]);
      return sources.length > 0 && sources.every((source) => source === "none");
    }),
  };
}

async function patchRewrite(argv) {
  const only = argv.filter((arg) => !arg.startsWith("--"));
  const unknown = only.filter((name) => !Object.hasOwn(PATCH_REWRITE_CASES, name));
  if (unknown.length > 0) {
    console.error(`unknown patch-rewrite case ${unknown.join(", ")}; known: ${Object.keys(PATCH_REWRITE_CASES).join(", ")}`);
    process.exit(2);
  }
  // A run of some cases replaces only those in this build's summary.
  const kept = join(OUT_ROOT, "patch-rewrite", "summary.json");
  const summary = existsSync(kept) ? JSON.parse(readFileSync(kept, "utf8")).summary : {};
  for (const [name, spec] of Object.entries(PATCH_REWRITE_CASES)) {
    if (only.length > 0 && !only.includes(name)) continue;
    let hooks;
    const paths = prepareProject(`patch-rewrite-${name}`, {
      hooks: ({ root }) => {
        hooks = answering(root, {
          preToolUse: { lines: spec.answer === undefined ? [] : [spec.answer] },
          permissionRequest: { lines: [] },
          postToolUse: { lines: [] },
          postToolUseFailure: { lines: [] },
        });
        return {
          preToolUse: [hooks.entry("preToolUse")],
          permissionRequest: [hooks.entry("permissionRequest")],
          postToolUse: [hooks.entry("postToolUse")],
          postToolUseFailure: [hooks.entry("postToolUseFailure")],
        };
      },
    });
    const run = await headless(paths, {
      script: [spec.call, { kind: "text", text: "done" }],
      modelId: "gpt-5.4",
      wire: "responses",
      extra: PATCH_REWRITE_OFFLINE,
    });
    // Before anything is judged: the session's own process log must show no
    // sign-in and no account or policy fetch (README, "Account isolation").
    let accountCheck;
    try {
      accountCheck = assertNoCopilotAccount(paths.home, `patch-rewrite ${name}`);
    } catch (error) {
      console.error(`ACCOUNT CHECK FAILED: ${error.message}`);
      save("patch-rewrite", `${name}.account-check.txt`, String(error.message));
      process.exit(5);
    }
    // And it must say so itself: no account seen is not enough.
    const offline = offlineIndicators(paths.home);
    if (!offline.offlineMode) {
      console.error(`OFFLINE CHECK FAILED: a process log of patch-rewrite ${name} does not report offline mode`);
      process.exit(5);
    }
    const agentRequest = run.requests.find((request) => describeTools(request).length > 0);
    const advertised = agentRequest === undefined ? [] : describeTools(agentRequest).map((tool) => tool.name);
    const records = hooks.read();
    const files = {
      "original.txt": projectFile(paths, "original.txt"),
      "rewritten.txt": projectFile(paths, "rewritten.txt"),
    };
    const ran =
      files["original.txt"] !== null && files["rewritten.txt"] !== null
        ? "both"
        : files["rewritten.txt"] !== null
          ? "rewritten"
          : files["original.txt"] !== null
            ? "original"
            : "neither";
    const events = sessionEvents(paths.home)
      .filter((event) => /^(tool\.|hook\.|permission\.)/.test(String(event.type)))
      .map((event) => ({ type: event.type, data: event.data }));
    summary[name] = {
      exit: run.result.code,
      errors: run.errors,
      advertisedApplyPatch: advertised.includes("apply_patch"),
      answer: spec.answer ?? null,
      ran,
      files,
      hooks: records.map((record) => ({
        label: record.label,
        toolCallId: record.received?.toolCallId,
        toolName: record.received?.toolName,
        toolArgs: record.received?.toolArgs,
        toolInput: record.received?.toolInput,
        toolResult: record.received?.toolResult,
        error: record.received?.error,
      })),
      replayed: replayedCall(run.requests),
      accountCheck,
      offline,
    };
    save(`patch-rewrite/${name}`, "requests.json", run.requests);
    save(`patch-rewrite/${name}`, "hooks.json", records);
    save(`patch-rewrite/${name}`, "events.json", events);
    save(`patch-rewrite/${name}`, "drive.json", { ...summary[name], folder: paths.root, tail: (run.result.stdout + run.result.stderr).slice(-3000) });
    console.log(
      `[patch-rewrite ${name}] exit=${run.result.code} errors=${run.errors.length} apply_patch=${summary[name].advertisedApplyPatch} ran=${ran} hooks=${records.map((record) => record.label).join(",")} logs=${accountCheck.logs} offline=${JSON.stringify(offline)}`,
    );
    console.log(`  replayed to the model: ${JSON.stringify(summary[name].replayed)?.slice(0, 500)}`);
  }
  save("patch-rewrite", "summary.json", { build: BUILD, binary: BIN, offline: PATCH_REWRITE_OFFLINE, summary });
}

// ---------------------------------------------------------------- progress

/** Where a marker appears across the surfaces a headless run has. */
export function surfaces(marker, { stdout = "", stderr = "", home, requests = [] }) {
  return {
    stdout: stdout.split(/\r?\n/).filter((line) => line.includes(marker)).map((line) => line.slice(0, 300)),
    stderr: stderr.split(/\r?\n/).filter((line) => line.includes(marker)).map((line) => line.slice(0, 300)),
    home: home === undefined ? [] : inHome(home, marker),
    requests: inRequests(requests, marker),
  };
}

export function brief(found) {
  const parts = [
    found.stdout.length ? "stdout" : "",
    found.stderr.length ? "stderr" : "",
    found.home.length ? `home(${[...new Set(found.home.map((h) => `${h.file.split(/[\\/]/).at(-1)}:${h.type ?? "-"}`))].join("+")})` : "",
    found.requests.length ? `model(${[...new Set(found.requests.flatMap((r) => r.where))].join("+")})` : "",
    found.screen?.length ? "screen" : "",
  ].filter(Boolean);
  return parts.join(",") || "nowhere";
}

/** The progress lines a label prints: one kept, one temporary, then an empty answer. */
export function progressLines(label, final = {}) {
  return [
    { type: "progress", message: `HKN-PROG-${NONCE}-${label}-keep` },
    { type: "progress", message: `HKN-PROG-${NONCE}-${label}-temp`, temporary: true },
    final,
  ];
}

export const PROGRESS_LABELS = ["sessionStart", "preToolUse", "subagentStop", "agentStop"];

/** A parent turn that runs an explore subagent (which answers with text), then completes. */
export const SUBAGENT_SCRIPT = [
  {
    kind: "tool",
    toolName: "task",
    arguments: { name: "probe", agent_type: "explore", description: "Probe subagent run", prompt: "Reply with the word ready.", mode: "sync" },
  },
  { kind: "text", text: "subagent ready" },
  { kind: "text", text: "done" },
];

/**
 * An exec entry rewritten to the shell form: the same command through
 * `powershell`/`bash`, each word quoted for that shell (hook-files.mjs), so a
 * scratch path holding a quote stays one word.
 */
export function shellForm(entry) {
  const parts = [entry.exec, ...entry.args];
  return { type: "command", powershell: powershellCommand(parts), bash: posixCommand(parts), timeoutSec: entry.timeoutSec };
}

/**
 * `progress [exec|shell]`: camelCase and PascalCase runs, in the generated
 * `exec` form or the shell-form control. sessionStart's final answer carries
 * an additionalContext marker after the progress lines.
 */
async function progress([form = "exec"] = []) {
  const summary = {};
  for (const variant of ["camel", "pascal"]) {
    const names = variant === "camel" ? PROGRESS_LABELS : ["SessionStart", "PreToolUse", "SubagentStop", "Stop"];
    let hooks;
    const paths = prepareProject(`progress-${variant}`, {
      hooks: ({ root }) => {
        hooks = answering(
          root,
          Object.fromEntries(
            names.map((name) => [
              name,
              { lines: progressLines(name, /^[sS]essionStart$/.test(name) ? { additionalContext: `HKN-PCTX-${NONCE}` } : {}) },
            ]),
          ),
        );
        return Object.fromEntries(names.map((name) => [name, [form === "shell" ? shellForm(hooks.entry(name)) : hooks.entry(name)]]));
      },
    });
    const run = await headless(paths, { script: SUBAGENT_SCRIPT, modelId: "claude-sonnet-4.5" });
    const found = {};
    for (const name of names) {
      for (const kind of ["keep", "temp"]) {
        found[`${name}-${kind}`] = surfaces(`HKN-PROG-${NONCE}-${name}-${kind}`, { ...run.result, home: paths.home, requests: run.requests });
      }
    }
    found["sessionStart-final-additionalContext"] = surfaces(`HKN-PCTX-${NONCE}`, { ...run.result, home: paths.home, requests: run.requests });
    const fired = hooks.read().map((record) => record.label);
    const mode = form === "exec" ? "progress" : `progress-${form}`;
    summary[variant] = { exit: run.result.code, errors: run.errors, fired, found };
    save(mode, `${variant}.stdout.txt`, run.result.stdout);
    save(mode, `${variant}.stderr.txt`, run.result.stderr);
    save(mode, `${variant}.requests.json`, run.requests);
    console.log(`[${mode} ${variant}] exit=${run.result.code} errors=${run.errors.length} fired=${fired.join(",")}`);
    for (const [key, where] of Object.entries(found)) console.log(`  ${key}: ${brief(where)}`);
    if (variant === "pascal") save(mode, "summary.json", { build: BUILD, nonce: NONCE, form, summary });
  }
}

// ---------------------------------------------------------------- prompt-context

/**
 * userPromptSubmitted output variants. Each marker names its field, so a hit
 * says which channel delivered it; the model is scripted to answer with text,
 * and the first request is the one the prompt hook shaped.
 */
const PROMPT_VARIANTS = {
  context: { userPromptSubmitted: [{ additionalContext: "CTX-A" }] },
  "context-two": { userPromptSubmitted: [{ additionalContext: "CTX-A" }, { additionalContext: "CTX-B" }] },
  modified: { userPromptSubmitted: [{ modifiedPrompt: "PROMPT MOD-A" }] },
  "context-and-modified": { userPromptSubmitted: [{ additionalContext: "CTX-A", modifiedPrompt: "PROMPT MOD-A" }] },
  "pascal-context": { UserPromptSubmit: [{ additionalContext: "CTX-A" }] },
  "pascal-hso-context": {
    UserPromptSubmit: [{ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: "HSO-A" } }],
  },
};

const PROMPT = "Reply with the word ready.";

/** Replace marker stems with nonced markers; `PROMPT` in a modifiedPrompt stands for the typed prompt. */
function nonced(value) {
  return JSON.parse(
    JSON.stringify(value)
      .replace(/\b(CTX|MOD|HSO)-([AB])\b/g, (_, kind, which) => `HKN-${kind}-${NONCE}-${which}`)
      .replaceAll("PROMPT ", `${PROMPT} `),
  );
}

async function promptContext(argv) {
  const only = argv.filter((arg) => !arg.startsWith("--"));
  const summary = {};
  for (const [variant, events] of Object.entries(PROMPT_VARIANTS)) {
    if (only.length > 0 && !only.includes(variant)) continue;
    let hooks;
    const paths = prepareProject(`prompt-${variant}`, {
      hooks: ({ root }) => {
        const specs = {};
        const doc = {};
        for (const [event, answers] of Object.entries(events)) {
          doc[event] = answers.map((answer, index) => {
            specs[`${event}-${index}`] = { lines: [nonced(answer)] };
            return `${event}-${index}`;
          });
        }
        hooks = answering(root, specs);
        return Object.fromEntries(Object.entries(doc).map(([event, labels]) => [event, labels.map((label) => hooks.entry(label))]));
      },
    });
    const run = await headless(paths, { script: [{ kind: "text", text: "ready" }], prompt: PROMPT, modelId: "claude-sonnet-4.5" });
    const markers = [...new Set(JSON.stringify(nonced(events)).match(new RegExp(`HKN-[A-Z]+-${NONCE}-[AB]`, "g")))];
    const first = run.requests.find((request) => Array.isArray(request.messages) && request.tools?.length > 0) ?? {};
    // The user-side messages of the shaped request, in order, so placement is visible.
    const userMessages = (first.messages ?? [])
      .filter((message) => message.role === "user")
      .map((message) => (typeof message.content === "string" ? message.content : JSON.stringify(message.content)));
    const events_ = sessionEvents(paths.home).filter((event) => /user\.message|hook\.end/.test(event.type));
    summary[variant] = {
      exit: run.result.code,
      errors: run.errors,
      fired: hooks.read().map((record) => record.label),
      found: Object.fromEntries(markers.map((marker) => [marker, surfaces(marker, { ...run.result, home: paths.home, requests: run.requests })])),
      userMessages: userMessages.map((text) => text.slice(-400)),
      log: events_.map((event) => ({ type: event.type, data: JSON.stringify(event.data).slice(0, 600) })),
    };
    console.log(`[prompt ${variant}] exit=${run.result.code} fired=${summary[variant].fired.join(",")} requests=${run.requests.length}`);
    for (const marker of markers) console.log(`  ${marker.replace(`-${NONCE}`, "")}: ${brief(summary[variant].found[marker])}`);
    console.log(`  user messages: ${JSON.stringify(userMessages.map((text) => text.slice(-160)))}`);
  }
  save("prompt-context", "summary.json", { build: BUILD, nonce: NONCE, summary });
}

// ---------------------------------------------------------------- subagent-stop

/**
 * How many consecutive subagentStop blocks run, for a session-scoped
 * (repository) hook and for a custom agent's own scoped Stop hook. Each hook
 * blocks its first 40 calls and then allows, so a run without a guard still
 * ends; the count of calls and subagent model requests shows where it stopped.
 */
async function subagentStop(argv) {
  const scopes = argv.length > 0 ? argv : ["session", "agent-scoped"];
  const summary = {};
  for (const scope of scopes) {
    let hooks;
    const label = scope === "session" ? "subagentStop" : "scoped-Stop";
    const paths = prepareProject(`substop-${scope}`, {
      hooks: ({ root }) => {
        hooks = answering(root, {
          [label]: { lines: [{ decision: "block", reason: `Continue working (HKN-BLOCK-${NONCE}).` }], firstN: 40, then: [{}] },
          agentStop: { lines: [{}] },
        });
        return scope === "session"
          ? { subagentStop: [hooks.entry(label)], agentStop: [hooks.entry("agentStop")] }
          : { agentStop: [hooks.entry("agentStop")] };
      },
      files: ({ root }) => {
        if (scope !== "agent-scoped") return {};
        return {
          "project/.github/agents/probe.agent.md": scopedStopAgentFile([
            "node",
            join(root, "answer.mjs"),
            join(root, "answer-log.jsonl"),
            label,
            join(root, "answer-specs.json"),
          ]),
        };
      },
    });
    const script = [
      {
        kind: "tool",
        toolName: "task",
        arguments: {
          name: "probe",
          agent_type: scope === "session" ? "explore" : "probe",
          description: "Probe subagent run",
          prompt: "Reply with the word ready.",
          mode: "sync",
        },
      },
      { kind: "text", text: "subagent ready" },
    ];
    const run = await headless(paths, { script, modelId: "claude-sonnet-4.5" });
    const records = hooks.read();
    const calls = records.filter((record) => record.label === label);
    // Subagent requests carry the subagent's own prompt; count the requests that
    // answer a block reason.
    const continued = run.requests.filter((request) => JSON.stringify(request.messages ?? []).includes(`HKN-BLOCK-${NONCE}`)).length;
    summary[scope] = {
      exit: run.result.code,
      errors: run.errors,
      calls: calls.length,
      stopHookActive: calls.map((record) => record.received?.stop_hook_active ?? record.received?.stopHookActive ?? null),
      events: [...new Set(calls.map((record) => record.received?.hook_event_name ?? "camel"))],
      requests: run.requests.length,
      requestsAfterABlock: continued,
      agentStops: records.filter((record) => record.label === "agentStop").length,
      tail: (run.result.stdout + run.result.stderr).slice(-1500),
    };
    console.log(
      `[subagent-stop ${scope}] exit=${run.result.code} calls=${calls.length} requests=${run.requests.length} requestsAfterABlock=${continued} stop_hook_active=${JSON.stringify(summary[scope].stopHookActive)}`,
    );
  }
  save("subagent-stop", "summary.json", { build: BUILD, nonce: NONCE, summary });
}

// ---------------------------------------------------------------- subagent-response

/** subagentStop {modifiedResponse}: does the parent's next request carry it instead of the subagent's text? */
async function subagentResponse() {
  let hooks;
  const marker = `HKN-MODRESP-${NONCE}`;
  const paths = prepareProject("subresp", {
    hooks: ({ root }) => {
      hooks = answering(root, { subagentStop: { lines: [{ modifiedResponse: marker }] } });
      return { subagentStop: [hooks.entry("subagentStop")] };
    },
  });
  const script = [
    SUBAGENT_SCRIPT[0],
    { kind: "text", text: `subagent original ${NONCE}` },
    { kind: "text", text: "done" },
  ];
  const run = await headless(paths, { script, modelId: "claude-sonnet-4.5" });
  const parentAfter = run.requests.slice(2);
  const summary = {
    exit: run.result.code,
    fired: hooks.read().map((record) => record.label),
    response: hooks.read()[0]?.received?.response ?? null,
    modified: surfaces(marker, { ...run.result, home: paths.home, requests: run.requests }),
    originalInParentRequest: parentAfter.some((request) => JSON.stringify(request).includes(`subagent original ${NONCE}`)),
    modifiedInParentRequest: parentAfter.some((request) => JSON.stringify(request).includes(marker)),
  };
  save("subagent-response", "summary.json", { build: BUILD, nonce: NONCE, summary });
  save("subagent-response", "requests.json", run.requests);
  console.log(
    `[subagent-response] exit=${run.result.code} fired=${summary.fired.join(",")} modified=${brief(summary.modified)} parentSeesOriginal=${summary.originalInParentRequest} parentSeesModified=${summary.modifiedInParentRequest}`,
  );
}

// ---------------------------------------------------------------- plugin-env

const PLUGIN_ENV_NAMES = [
  "PLUGIN_ROOT",
  "PLUGIN_DATA",
  "COPILOT_PLUGIN_ROOT",
  "COPILOT_PLUGIN_DATA",
  "CLAUDE_PLUGIN_ROOT",
  "CLAUDE_PLUGIN_DATA",
  "COPILOT_PROJECT_DIR",
  "CLAUDE_PROJECT_DIR",
  "COPILOT_HOOK_DIR",
  "COPILOT_HOOK_DEPTH",
  "COPILOT_CLI",
];

/**
 * A --plugin-dir package laid out as Hooknostic generates one: an Agent
 * Plugins 1.0 plugin.json and com.github.copilot/hooks/hooks.json running
 * `exec: "node"` with `${PLUGIN_ROOT}/runtime/<script>`. The script records its
 * environment and tries writes in the data directory, the plugin root, the
 * project, the temp directory and a directory outside all of them. Its record
 * also rides back as sessionStart additionalContext, so a sandbox that blocks
 * the log write still leaves the result in the model request.
 */
async function pluginEnv(argv) {
  const variants = argv.length > 0 ? argv : ["plain", "sandbox"];
  const outside = join(OUT_ROOT, "plugin-env", "outside");
  mkdirSync(outside, { recursive: true });
  const summary = {};
  for (const variant of variants) {
    const marker = `HKN-ENV-${NONCE}-${variant}`;
    const paths = prepareProject(`plugin-env-${variant}`);
    const plugin = join(paths.root, "plugin");
    const runtime = join(plugin, "runtime");
    mkdirSync(join(plugin, "com.github.copilot", "hooks"), { recursive: true });
    mkdirSync(runtime, { recursive: true });
    const log = join(paths.project, "plugin-hook-log.jsonl");
    writeFileSync(
      join(plugin, "plugin.json"),
      JSON.stringify({ $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json", name: `hkn-env-probe`, version: "1.0.0", description: "Probe" }, null, 2),
    );
    writeFileSync(
      join(runtime, "env-probe.mjs"),
      `import { appendFileSync, writeFileSync } from "node:fs";
let raw = ""; for await (const c of process.stdin) raw += c;
const env = Object.fromEntries(${JSON.stringify(PLUGIN_ENV_NAMES)}.map((n) => [n, process.env[n] ?? null]));
const targets = {
  data: process.env.COPILOT_PLUGIN_DATA ?? process.env.PLUGIN_DATA,
  root: process.env.COPILOT_PLUGIN_ROOT ?? process.env.PLUGIN_ROOT,
  project: ${JSON.stringify(paths.project)},
  temp: process.env.TEMP ?? process.env.TMPDIR ?? "/tmp",
  outside: ${JSON.stringify(outside)},
};
const writes = {};
for (const [name, dir] of Object.entries(targets)) {
  if (!dir) { writes[name] = "no directory"; continue; }
  try { writeFileSync(dir + "/hkn-plugin-write-${variant}.txt", "x"); writes[name] = "ok"; }
  catch (error) { writes[name] = String(error.code ?? error.message); }
}
const record = { event: process.argv[2], cwd: process.cwd(), env, writes };
try { appendFileSync(${JSON.stringify(log)}, JSON.stringify(record) + "\\n"); } catch (error) { record.logWrite = String(error.code ?? error.message); }
process.stdout.write(JSON.stringify(process.argv[2] === "sessionStart" ? { additionalContext: ${JSON.stringify(marker)} + " " + JSON.stringify(record) } : {}));
`,
    );
    const entry = (event) => ({ type: "command", exec: "node", args: ["${PLUGIN_ROOT}/runtime/env-probe.mjs", event], timeoutSec: 30 });
    writeFileSync(
      join(plugin, "com.github.copilot", "hooks", "hooks.json"),
      JSON.stringify({ version: 1, hooks: { sessionStart: [entry("sessionStart")], preToolUse: [entry("preToolUse")] } }, null, 2),
    );
    const script = [{ kind: "tool", toolName: "powershell", arguments: { command: "Write-Output plugin-env-probe", description: "probe" } }, { kind: "text", text: "done" }];
    const run = await headless(paths, {
      script,
      modelId: "claude-sonnet-4.5",
      args: ["--plugin-dir", plugin, ...(variant === "sandbox" ? ["--sandbox"] : [])],
    });
    const records = existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
    // The sessionStart record, as the model received it.
    const texts = run.requests.flatMap((request) =>
      (request.messages ?? []).flatMap((message) =>
        typeof message.content === "string"
          ? [message.content]
          : (message.content ?? []).map((part) => part?.text).filter((text) => typeof text === "string"),
      ),
    );
    const carrying = texts.find((text) => text.includes(marker));
    let fromModel;
    if (carrying !== undefined) {
      const start = carrying.indexOf("{", carrying.indexOf(marker));
      const end = carrying.lastIndexOf("}");
      try {
        fromModel = JSON.parse(carrying.slice(start, end + 1));
      } catch {
        fromModel = carrying.slice(start, end + 1);
      }
    }
    summary[variant] = {
      exit: run.result.code,
      errors: run.errors,
      records,
      fromModel,
      dataDirFiles: (() => {
        const env = records[0]?.env ?? fromModel?.env;
        const dir = env?.COPILOT_PLUGIN_DATA ?? env?.PLUGIN_DATA;
        return dir && existsSync(dir) ? readdirSync(dir) : null;
      })(),
      tail: (run.result.stdout + run.result.stderr).slice(-2000),
    };
    console.log(`[plugin-env ${variant}] exit=${run.result.code} records=${records.length} viaModel=${fromModel !== undefined}`);
    console.log(`  ${JSON.stringify(records[0] ?? fromModel)}`);
  }
  save("plugin-env", "summary.json", { build: BUILD, nonce: NONCE, summary });
}

// ---------------------------------------------------------------- trust

/**
 * Which hook sources run in an untrusted folder: a repository hook and a
 * --plugin-dir hook on sessionStart, with and without folder trust. Untrusted
 * runs pass neither --trust-folder nor COPILOT_ALLOW_ALL=true (the variable is
 * set to "1", which approves tools without trusting the folder).
 */
async function trust() {
  const summary = {};
  for (const trusted of [true, false]) {
    let hooks;
    const paths = prepareProject(`trust-${trusted ? "trusted" : "untrusted"}`, {
      hooks: ({ root }) => {
        hooks = answering(root, { repo: { lines: [{}] }, plugin: { lines: [{}] } });
        return { sessionStart: [hooks.entry("repo")] };
      },
    });
    const plugin = join(paths.root, "plugin");
    mkdirSync(join(plugin, "com.github.copilot", "hooks"), { recursive: true });
    writeFileSync(
      join(plugin, "plugin.json"),
      JSON.stringify({ $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json", name: "hkn-trust-probe", version: "1.0.0", description: "Probe" }),
    );
    writeFileSync(join(plugin, "com.github.copilot", "hooks", "hooks.json"), JSON.stringify({ version: 1, hooks: { sessionStart: [hooks.entry("plugin")] } }));
    const playback = await startModelPlayback("openai-chat", "rewrite", [{ kind: "text", text: "ready" }]);
    let result;
    try {
      result = await runProcess(
        BIN,
        [...(trusted ? ["--trust-folder"] : []), "--allow-all-tools", "--disable-client-telemetry", "--no-auto-update", "--plugin-dir", plugin, "-p", "Reply ready."],
        {
          cwd: paths.project,
          timeoutMs: 180_000,
          env: copilotEnv(playback.baseUrl, paths, { modelId: "claude-sonnet-4.5", extra: { COPILOT_ALLOW_ALL: trusted ? "true" : "1" } }),
        },
      );
    } finally {
      await playback.close();
    }
    const fired = hooks.read().map((record) => record.label);
    summary[trusted ? "trusted" : "untrusted"] = { exit: result.code, fired, tail: (result.stdout + result.stderr).slice(-1200) };
    console.log(`[trust ${trusted ? "trusted" : "untrusted"}] exit=${result.code} fired=${fired.join(",") || "none"}`);
  }
  save("trust", "summary.json", { build: BUILD, summary });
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
 * Reviewed captures -> fixtures/copilot/1.0 input and enrichment files: the
 * hint, and the build the captures came from (OUT_ROOT is that build's, unless
 * a spec names its own `build`), which canonical generation and the decode
 * test decode them as. Writes only the stems listed here and never removes a
 * fixture; canonical files come from the adapter's generate-canonical test
 * afterwards.
 */
const PROMOTIONS = {
  "tool-before-apply-patch": { from: "tools/patch-multi", label: "camel-preToolUse", hint: "preToolUse" },
  "tool-before-pascal-apply-patch": { from: "tools/patch-multi", label: "pascal-PreToolUse" },
  "permission-request-apply-patch": { from: "tools/patch-multi", label: "camel-permissionRequest", hint: "permissionRequest" },
  "permission-request-create": { from: "tools/create-claude", label: "camel-permissionRequest", hint: "permissionRequest" },
  "tool-before-rg": { from: "tools/rg", label: "camel-preToolUse", hint: "preToolUse" },
  "tool-before-pascal-rg": { from: "tools/rg", label: "pascal-PreToolUse" },
  "tool-after-rg": { from: "tools/rg", label: "camel-postToolUse", hint: "postToolUse" },
  "tool-after-pascal-rg": { from: "tools/rg", label: "pascal-PostToolUse" },
  // The first of two calls in one turn on 1.0.110, each with its own call id.
  "tool-before-view": { build: "1.0.110", from: "tools/call-ids", label: "camel-preToolUse", hint: "preToolUse" },
  "tool-after-view": { build: "1.0.110", from: "tools/call-ids", label: "camel-postToolUse", hint: "postToolUse" },
  // The drift lane's own session on Linux (drift-session-probe.mjs), both spellings.
  "tool-before-watch-linux": { build: "1.0.123", from: "drift-session", label: "preToolUse", hint: "preToolUse" },
  "tool-after-watch-linux": { build: "1.0.123", from: "drift-session", label: "postToolUse", hint: "postToolUse" },
  "tool-before-pascal-watch-linux": { build: "1.0.123", from: "drift-session", label: "pascal-PreToolUse" },
  "tool-after-pascal-watch-linux": { build: "1.0.123", from: "drift-session", label: "pascal-PostToolUse" },
};

function promote(argv) {
  const fixtures = join(REPO, "fixtures", "copilot", "1.0");
  const only = argv.filter((arg) => !arg.startsWith("--"));
  for (const [stem, spec] of Object.entries(PROMOTIONS)) {
    if (only.length > 0 && !only.includes(stem)) continue;
    const root = spec.build === undefined ? OUT_ROOT : join(HERE, "captured", "surface", spec.build);
    const captured = JSON.parse(readFileSync(join(root, spec.from, "captured.json"), "utf8"));
    const record = captured[spec.label]?.[spec.index ?? 0];
    if (record === undefined) throw new Error(`${spec.from} has no ${spec.label}[${spec.index ?? 0}]`);
    writeFileSync(join(fixtures, `${stem}.input.json`), `${JSON.stringify(redact(record.input), null, 2)}\n`);
    const enrichment = { ...(spec.hint === undefined ? {} : { nativeEvent: spec.hint }), harnessVersion: basename(root) };
    writeFileSync(join(fixtures, `${stem}.enrichment.json`), `${JSON.stringify(enrichment, null, 2)}\n`);
    console.log(`wrote ${stem} from ${spec.from}/${spec.label}`);
  }
}

// ---------------------------------------------------------------- main

const MODES = {
  discover,
  tools,
  "patch-rewrite": patchRewrite,
  progress,
  "prompt-context": promptContext,
  "subagent-stop": subagentStop,
  "subagent-response": subagentResponse,
  "plugin-env": pluginEnv,
  trust,
  promote,
};

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [mode, ...rest] = PROBE_ARGS;
  console.log(`${BUILD} (${BIN}) nonce ${NONCE}`);
  if (!(mode in MODES)) {
    console.error(`unknown mode ${mode}; known: ${Object.keys(MODES).join(", ")}`);
    process.exit(2);
  }
  await MODES[mode](rest);
  process.exit(0);
}
