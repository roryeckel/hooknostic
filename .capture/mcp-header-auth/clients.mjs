// What Claude Code, Codex, pi and GitHub Copilot CLI do when a remote MCP
// server rejects its declared header (issue #374): whether each then looks for
// an OAuth sign-in, and what it reports. The OpenCode half is opencode.mjs.
//
// usage: node .capture/mcp-header-auth/clients.mjs <claude|codex|pi|copilot> [--scratch <dir>] [--out <file>]
//
// - claude:  `claude mcp list`, which health-checks every configured server.
//            HKN_CLAUDE_BINARY, else `claude` on PATH.
// - codex:   `codex mcp list --json`, then one `codex exec` whose model is a
//            loopback listener answering 503, for the session's own connect.
//            HKN_CODEX_BINARY, else `codex` on PATH.
// - pi:      `pi mcp list`, which connects to every enabled server in mcp.json.
//            HKN_PI_SCRATCH_ROOT and HKN_PI_BINARY (../pi/README.md, "Scratch installs").
// - copilot: `copilot mcp list`, recorded for whether it contacts a server at
//            all, then one print-mode session against a loopback model (BYOK).
//            COPILOT_BINARY, else `copilot` on PATH.
//
// No model credential is read and no paid model is called. Each case has a
// loopback peer of its own, so its requests are attributable. The declarations
// go in each harness's own user-level file: a url and its headers, which is
// not the route every project projection takes (pi's registers from an
// extension). Each harness runs in homes of its own
// (scripts/isolated-launch.mjs). A run that did not observe its control case,
// the server whose header the peer accepts, writes no record.
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { resolveExecutable } from "../../scripts/harness-launch.mjs";
import { assertCaseLaunch, caseEnvironment, caseLaunch, reportProfileLimit } from "../../scripts/isolated-launch.mjs";
import { reap, reapOnExit, spawnOwned } from "../opencode-permission/process-tree.mjs";
import { startOAuthMcp } from "../opencode-v2/oauth-mcp.mjs";
import { startHeaderPeer, summarize, TOKEN, WRONG_TOKEN } from "./peer.mjs";

const HARNESSES = ["claude", "codex", "pi", "copilot"];
const args = process.argv.slice(2);
const harness = args[0];
if (!HARNESSES.includes(harness)) throw new Error(`usage: clients.mjs <${HARNESSES.join("|")}> [--scratch <dir>] [--out <file>]`);
const option = (name) => {
  const index = args.indexOf(name);
  if (index === -1) return undefined;
  if (args[index + 1] === undefined || args[index + 1].startsWith("--")) throw new Error(`${name} needs a path`);
  return resolve(args[index + 1]);
};
const scratch = option("--scratch");
const out = option("--out");
if (out !== undefined && existsSync(out)) throw new Error(`${out} exists; a record is never written over`);

if (scratch !== undefined) mkdirSync(scratch, { recursive: true });
const root = mkdtempSync(join(realpathSync(scratch ?? tmpdir()), `hooknostic-header-auth-${harness}-`));
const project = join(root, "project");
mkdirSync(project);
console.log(JSON.stringify({ root }));
// However this run ends, every harness tree it started is stopped first, and
// then a temporary root is removed. A folder the caller named is the caller's
// and stays for inspection.
reapOnExit();
process.on("exit", () => {
  if (scratch !== undefined) return;
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    // Left for the next cleanup: a harness can still hold a file on Windows.
  }
});

// Every case has a peer of its own. `header` is the one its declaration carries.
const peers = {};
const cases = {};
const declarations = {};
for (const [name, description] of Object.entries({
  accepted: { peer: "header-only", header: "Authorization", credential: "accepted" },
  authRejected: { peer: "header-only", header: "Authorization", credential: "rejected" },
  authRejectedChallenge: { peer: "header-only, challenge", header: "Authorization", credential: "rejected" },
  apiKeyRejected: { peer: "header-only", header: "x-api-key", credential: "rejected" },
  noHeaders: { peer: "header-only", header: "none", credential: "none" },
  issuerAuthRejected: { peer: "OAuth issuer", header: "Authorization", credential: "rejected" },
  issuerApiKeyRejected: { peer: "OAuth issuer", header: "x-api-key", credential: "rejected" },
})) {
  const issuer = description.peer === "OAuth issuer";
  peers[name] = issuer ? await startOAuthMcp() : await startHeaderPeer({ challenge: description.peer.endsWith("challenge") });
  cases[name] = description;
  const value = description.credential === "accepted" ? TOKEN : WRONG_TOKEN;
  declarations[name] = {
    url: peers[name].url + (issuer ? "/http" : "/mcp"),
    ...(description.header === "Authorization"
      ? { headers: { Authorization: `Bearer ${value}` } }
      : description.header === "x-api-key"
        ? { headers: { "x-api-key": value } }
        : {}),
  };
}

const home = join(root, "home");
mkdirSync(home);
const state = join(root, "state");
mkdirSync(state);
const set = { HOME: home, USERPROFILE: home };
const extra = {};
/** Text for a TOML basic string. */
const toml = (value) => JSON.stringify(value);

let binary;
let prefix = [];
if (harness === "claude") {
  set.CLAUDE_CONFIG_DIR = state;
  extra.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";
  extra.DISABLE_AUTOUPDATER = "1";
  extra.DISABLE_TELEMETRY = "1";
  writeFileSync(
    join(state, ".claude.json"),
    JSON.stringify({
      hasCompletedOnboarding: true,
      mcpServers: Object.fromEntries(Object.entries(declarations).map(([name, server]) => [name, { type: "http", ...server }])),
    }),
  );
  binary = process.env.HKN_CLAUDE_BINARY ?? "claude";
} else if (harness === "codex") {
  set.CODEX_HOME = state;
  // What the Codex projection writes for `Authorization: Bearer ${NAME}` (docs/project-integration.md).
  peers.bearerEnvRejected = await startHeaderPeer();
  cases.bearerEnvRejected = { peer: "header-only", header: "Authorization (bearer_token_env_var)", credential: "rejected" };
  extra.HKN_HEADER_AUTH_WRONG = WRONG_TOKEN;
  binary = process.env.HKN_CODEX_BINARY ?? "codex";
} else if (harness === "pi") {
  const { scratchPiBinary } = await import("../pi/isolated-pi.mjs");
  const pi = scratchPiBinary();
  set.PI_CODING_AGENT_DIR = state;
  extra.PI_OFFLINE = "1";
  extra.PI_SKIP_VERSION_CHECK = "1";
  writeFileSync(join(state, "mcp.json"), JSON.stringify({ mcpServers: declarations }));
  binary = pi.command;
  prefix = pi.args;
} else {
  set.COPILOT_HOME = state;
  extra.COPILOT_AUTO_UPDATE = "false";
  writeFileSync(
    join(state, "mcp-config.json"),
    JSON.stringify({
      mcpServers: Object.fromEntries(
        Object.entries(declarations).map(([name, server]) => [name, { type: "http", ...server }]),
      ),
    }),
  );
  binary = process.env.COPILOT_BINARY ?? "copilot";
}

// GitHub host and gh configuration are dropped as the playback lane drops them
// for a Copilot child (packages/cli/test/harness-playback.ts): an inherited
// GH_CONFIG_DIR names gh's real configuration, outside the run.
const launch = caseLaunch({
  scratch: root,
  caseRoot: join(root, "launch"),
  set,
  drop: [/^GH_/i, "GITHUB_SERVER_URL", "GITHUB_API_URL"],
});
/** A checked launch's environment: the run's homes, no inherited credential or harness setting. */
function environment(more = {}) {
  const { env, expected } = caseEnvironment(launch, { PWD: project, ...extra, ...more });
  assertCaseLaunch(launch, project, env, expected);
  return env;
}
const file = prefix.length > 0 ? binary : resolveExecutable(binary, { env: environment(), cwd: project });
if (file === undefined) throw new Error(`${binary} resolves to no file`);

/**
 * Starts the harness and waits for it, without blocking this process: the
 * peers answer from its event loop, so a synchronous start would leave every
 * connection unanswered. A Windows .cmd shim runs through cmd.exe.
 */
function run(harnessArgs, { env = environment(), input, timeoutMs = 150000 } = {}) {
  const shim = process.platform === "win32" && /\.(?:cmd|bat)$/i.test(file);
  const command = shim ? (process.env.ComSpec ?? "cmd.exe") : file;
  const commandArgs = shim ? ["/d", "/s", "/c", file, ...prefix, ...harnessArgs] : [...prefix, ...harnessArgs];
  return new Promise((done, fail) => {
    const child = spawnOwned(command, commandArgs, { cwd: project, env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    child.stdout.on("data", (chunk) => (stdout += String(chunk)));
    child.stderr.on("data", (chunk) => (stderr += String(chunk)));
    // The whole tree: a shim's child would otherwise keep these pipes open.
    const timer = setTimeout(() => {
      timedOut = true;
      reap(child);
    }, timeoutMs);
    child.on("error", (error) => {
      clearTimeout(timer);
      reap(child);
      fail(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      reap(child);
      done({ code, stdout, stderr, timedOut });
    });
    child.stdin.end(input ?? "");
  });
}

/** A loopback listener standing in for a model provider; `answer` writes each reply. */
async function startModel(answer) {
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    let body = {};
    try {
      body = JSON.parse(Buffer.concat(chunks).toString() || "{}");
    } catch {
      body = {};
    }
    requests.push({ method: req.method, path: req.url, body });
    answer(req, res, body);
  });
  await new Promise((listening) => server.listen(0, "127.0.0.1", listening));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    requests,
    close: () =>
      new Promise((closed) => {
        server.close(closed);
        server.closeAllConnections();
      }),
  };
}

const portless = (text) => String(text).replace(/127\.0\.0\.1:\d+/g, "127.0.0.1:<port>");
const reported = await run(["--version"], { timeoutMs: 60000 });
const version = /(\d+\.\d+\.\d+\S*?)\.?(?:\s|$)/.exec(`${reported.stdout}${reported.stderr}`)?.[1];
if (version === undefined) throw new Error(`${file} --version printed no version`);
if (harness === "codex") reportProfileLimit("codex", project);

/** Each case's requests since `from`, one line each. */
const since = (from) =>
  Object.fromEntries(Object.keys(cases).map((name) => [name, summarize(peers[name].requests.slice(from[name] ?? 0))]));
const mark = () => Object.fromEntries(Object.keys(cases).map((name) => [name, peers[name].requests.length]));

const record = { harness, version, platform: process.platform };
let statuses = {};
let model;
/** Why this run is no record: a start that timed out, or a control that was not observed. */
const problems = [];
const started = (what, result) => {
  if (result.timedOut) problems.push(`${what} timed out`);
  return result;
};
try {
  if (harness === "claude") {
    record.command = "claude mcp list";
    const listed = started("claude mcp list", await run(["mcp", "list"]));
    record.exitCode = listed.code;
    // `<name>: <url> (HTTP) - <status>`
    for (const line of listed.stdout.split(/\r?\n/)) {
      const match = /^(\w+): \S+ \(HTTP\) - (.*)$/.exec(line.trim());
      if (match) statuses[match[1]] = portless(match[2]);
    }
    record.requests = since({});
  } else if (harness === "pi") {
    record.command = "pi mcp list";
    const listed = started("pi mcp list", await run(["mcp", "list"]));
    record.exitCode = listed.code;
    // `<name>: <state>[, n tools] (<exposure>)`, then indented detail lines.
    const lines = listed.stdout.split(/\r?\n/);
    for (const [index, line] of lines.entries()) {
      const match = /^(\w+): (.*?) \(/.exec(line);
      if (!match) continue;
      const detail = lines
        .slice(index + 1)
        .findLast((next, at, rest) => /^\s+\S/.test(next) && rest.slice(0, at).every((row) => /^\s+\S/.test(row)));
      statuses[match[1]] = match[2] + (detail && !/^\s+(?:https?:|tools:)/.test(detail) ? `: ${portless(detail.trim())}` : "");
    }
    record.requests = since({});
  } else if (harness === "codex") {
    model = await startModel((_req, res) => {
      res.writeHead(503);
      res.end();
    });
    writeFileSync(
      join(state, "config.toml"),
      [
        'model = "synthetic"',
        'model_provider = "synthetic"',
        "[model_providers.synthetic]",
        'name = "Synthetic loopback"',
        `base_url = ${toml(`${model.url}/v1`)}`,
        'wire_api = "responses"',
        "requires_openai_auth = false",
        "request_max_retries = 0",
        "stream_max_retries = 0",
        ...Object.entries(declarations).flatMap(([name, server]) => [
          `[mcp_servers.${name}]`,
          `url = ${toml(server.url)}`,
          ...(server.headers
            ? [`[mcp_servers.${name}.http_headers]`, ...Object.entries(server.headers).map(([key, value]) => `${toml(key)} = ${toml(value)}`)]
            : []),
        ]),
        "[mcp_servers.bearerEnvRejected]",
        `url = ${toml(`${peers.bearerEnvRejected.url}/mcp`)}`,
        'bearer_token_env_var = "HKN_HEADER_AUTH_WRONG"',
        "",
      ].join("\n"),
    );
    record.command = "codex mcp list --json, then codex exec against a loopback model answering 503";
    const listed = started("codex mcp list", await run(["mcp", "list", "--json"]));
    record.exitCode = listed.code;
    for (const server of JSON.parse(listed.stdout)) statuses[server.name] = `auth_status ${server.auth_status}`;
    record.requests = since({});
    const from = mark();
    const session = started(
      "codex exec",
      await run(["exec", "--skip-git-repo-check", "-"], { input: "Synthetic MCP startup probe.\n", timeoutMs: 90000 }),
    );
    record.session = {
      // 1 is expected: the model answers 503.
      exitCode: session.code,
      // What the loopback listener itself received, not what the session printed.
      modelRequests: model.requests.length,
      // Lines of the session's own output that name a case.
      reported: portless(session.stderr)
        .split(/\r?\n/)
        .filter((line) => Object.keys(cases).some((name) => line.includes(name)))
        .map((line) => line.trim().replace(/^\d{4}-\S+Z\s+/, "").slice(0, 300)),
      requests: since(from),
    };
  } else {
    // An OpenAI-compatible chat model that answers DONE and calls no tool.
    model = await startModel((req, res, body) => {
      const base = { id: "chatcmpl-hooknostic", created: 1, model: "hooknostic-playback" };
      const usage = { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 };
      if (req.method === "GET") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ object: "list", data: [{ id: "hooknostic-playback", object: "model" }] }));
      } else if (body.stream) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        const chunk = (choice, more = {}) =>
          res.write(`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, ...choice }], ...more })}\n\n`);
        chunk({ delta: { role: "assistant", content: "DONE" }, finish_reason: null });
        chunk({ delta: {}, finish_reason: "stop" }, { usage });
        res.end("data: [DONE]\n\n");
      } else {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            ...base,
            object: "chat.completion",
            choices: [{ index: 0, message: { role: "assistant", content: "DONE" }, finish_reason: "stop" }],
            usage,
          }),
        );
      }
    });
    record.command = "copilot mcp list, then copilot -p, one print-mode session against a loopback model";
    // Whether the list command contacts a server at all: it decides that a
    // session is needed to observe a connection.
    const listed = started("copilot mcp list", await run(["mcp", "list"], { timeoutMs: 60000 }));
    record.list = {
      exitCode: listed.code,
      requests: Object.values(since({})).reduce((total, requests) => total + requests.length, 0),
    };
    const from = mark();
    const session = started(
      "copilot -p",
      await run(
      ["--trust-folder", "--allow-all-tools", "--disable-client-telemetry", "--no-auto-update", "--disable-builtin-mcps", "-p", "Reply DONE."],
      {
        env: environment({
          COPILOT_PROVIDER_BASE_URL: `${model.url}/v1`,
          COPILOT_PROVIDER_TYPE: "openai",
          COPILOT_PROVIDER_WIRE_API: "completions",
          COPILOT_PROVIDER_API_KEY: "hooknostic-playback",
          COPILOT_MODEL: "hooknostic-playback",
          COPILOT_PROVIDER_MODEL_ID: "gpt-5.4",
          COPILOT_PROVIDER_WIRE_MODEL: "hooknostic-playback",
          COPILOT_PROVIDER_MAX_PROMPT_TOKENS: "128000",
          COPILOT_PROVIDER_MAX_OUTPUT_TOKENS: "8192",
        }),
      },
      ),
    );
    record.exitCode = session.code;
    // Everything the session printed, so the record shows whether it reported
    // any MCP status. The effect stands in for one: which case's tool the model
    // was offered.
    record.printed = portless(session.stdout).trim().slice(0, 400);
    record.modelRequests = model.requests.length;
    if (model.requests.length === 0) problems.push("the loopback model received no request, so nothing was offered or withheld");
    const offered = new Set(
      model.requests.flatMap((request) => (request.body.tools ?? []).map((entry) => entry.function?.name ?? entry.name)),
    );
    for (const name of Object.keys(cases)) {
      statuses[name] = [...offered].some((entry) => String(entry).startsWith(`${name}-`))
        ? "tool offered to the model"
        : "no tool offered to the model";
    }
    record.requests = since(from);
  }
} finally {
  for (const peer of Object.values(peers)) await peer.close();
  await model?.close();
}

record.cases = Object.fromEntries(
  Object.entries(cases).map(([name, description]) => [
    name,
    { ...description, status: statuses[name] ?? "not reported", requests: record.requests[name] },
  ]),
);
delete record.requests;
const text = JSON.stringify(record, null, 2) + "\n";
console.log(text);
// A run is a record only if it observed every case and its control: the server
// whose header the peer accepts connected, by this harness's own report.
// Anything else is a failed run, never a negative observation.
for (const [name, entry] of Object.entries(record.cases)) {
  if (entry.status === "not reported") problems.push(`${name} was not reported`);
}
const control = record.cases.accepted;
const connected =
  harness === "claude"
    ? /Connected/.test(control.status)
    : harness === "pi"
      ? control.status.startsWith("connected")
      : harness === "codex"
        ? record.session.requests.accepted.some((line) => line.includes("tools/list"))
        : control.status === "tool offered to the model";
if (!connected) problems.push(`the control did not connect (accepted: ${control.status})`);
if (problems.length > 0) {
  console.error(`no record written: ${problems.join("; ")}`);
  process.exitCode = 1;
} else if (out !== undefined) {
  writeFileSync(out, text, { flag: "wx" });
}
