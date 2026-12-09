#!/usr/bin/env node
// Model-request and compaction hook probe for Codex CLI, with no model spend.
//
//   HOOKNOSTIC_CODEX_BIN=<codex.exe> node --experimental-strip-types \
//     .capture/codex-model-request/drive.mjs [scenario...]
//
// Each scenario gets a fresh scratch project and CODEX_HOME (config.toml with
// the playback provider, a project trust entry and `[windows] sandbox =
// "unelevated"`), a `.codex/hooks.json` of teeing hooks, and one `codex exec`.
// The model is the loopback playback server behind a small proxy that can fail
// a chosen sampling request (HTTP 500) or report a large token usage for one,
// so retries and auto-compaction are induced without a real model. Every hook
// appends its label and stdin payload to a log, and answers as the scenario
// says. Writes .capture/codex-model-request/captured/<codex-version>/<scenario>/
// (git-ignored).
import { execFileSync, execSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO = resolve(fileURLToPath(new URL("../..", import.meta.url)));
register(new URL("../../scripts/ts-resolve-hook.mjs", import.meta.url).href);
const { runProcess, startModelPlayback } = await import(
  pathToFileURL(join(REPO, "packages/cli/test/harness-playback.ts")).href
);

const NONCE = randomBytes(4).toString("hex");
const MODEL = "hooknostic-playback";

function codexBinary() {
  if (process.env["HOOKNOSTIC_CODEX_BIN"]) return resolve(process.env["HOOKNOSTIC_CODEX_BIN"]);
  const found = execSync(process.platform === "win32" ? "where codex" : "which codex", { encoding: "utf8" })
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => (process.platform === "win32" ? /\.(?:exe|cmd)$/i.test(line) : line !== ""));
  if (!found) throw new Error("codex binary not found: set HOOKNOSTIC_CODEX_BIN");
  return found;
}

/**
 * Inherited settings a probe must not hand Codex or the hooks it starts: other
 * harnesses' configuration, an enclosing agent session's markers, every
 * CODEX_* name (the probe sets CODEX_HOME itself) and any credential. Matched
 * case-insensitively, as Windows matches environment names.
 */
const STRIP = [
  /^COPILOT_/i,
  /^ANTHROPIC_/i,
  /^CLAUDE/i,
  /^OPENAI_/i,
  /^OPENCODE(?:_|$)/i,
  /^PI_/i,
  /^CODEX_/i,
  /^AI_AGENT$/i,
  /^HARNESS_LLM_/i,
  /API_KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL|ACCESS_KEY/i,
];
function probeEnvironment(extra) {
  const env = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (/^(?:HKN|HOOKNOSTIC)_/i.test(name) || !STRIP.some((pattern) => pattern.test(name))) env[name] = value;
  }
  return { ...env, ...extra };
}

const BIN = codexBinary();
const VERSION = execFileSync(BIN, ["--version"], { encoding: "utf8", env: probeEnvironment({}) })
  .trim()
  .replace(/^codex-cli\s+/, "");
const OUT = join(REPO, ".capture/codex-model-request/captured", VERSION);

/** The teeing hook: `node tee.mjs <label>` logs its stdin, then answers as answers.json says for the label. */
const TEE = `import { appendFileSync, readFileSync } from "node:fs";
const label = process.argv[2];
let raw = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) raw += chunk;
let received;
try { received = JSON.parse(raw); } catch { received = raw; }
appendFileSync(process.env.HKN_TEE_LOG, JSON.stringify({ label, at: Date.now(), received }) + "\\n");
const answer = JSON.parse(readFileSync(process.env.HKN_TEE_ANSWERS, "utf8"))[label] ?? {};
if (answer.stdout !== undefined) process.stdout.write(typeof answer.stdout === "string" ? answer.stdout : JSON.stringify(answer.stdout));
if (answer.stderr !== undefined) process.stderr.write(answer.stderr);
process.exit(answer.exit ?? 0);
`;

const marker = (name) => `HKN-${NONCE}-${name}`;

/**
 * Scenarios. `hooks`: one handler each {event, label, matcher?, extra?, answer?}.
 * `fail`: sampling-request ordinals the proxy answers with HTTP 500.
 * `bigUsage`: sampling-request ordinals whose reported usage the proxy inflates.
 * `config`: extra top-level config.toml lines; `provider`: provider table lines.
 */
const tee = (event, label = event, more = {}) => ({ event, label, ...more });
const SCENARIOS = {
  // Cadence of the two events against a turn with one tool call, and whether
  // a matcher on PreModelRequest filters anything.
  cadence: {
    hooks: [
      tee("UserPromptSubmit"),
      tee("PreModelRequest"),
      tee("PreModelRequest", "PreModelRequest-matcher", { matcher: "NoSuchMatcher" }),
      tee("PostModelRequest"),
      tee("PreToolUse"),
      tee("PostToolUse"),
      tee("Stop"),
    ],
  },
  // A failed first attempt: the proxy answers the first sampling request with
  // a 500. Transport recovery inside one attempt is off, so a retry is a new
  // attempt (codex-rs hook_runtime/sampling.rs).
  retry: {
    hooks: [tee("PreModelRequest"), tee("PostModelRequest"), tee("Stop")],
    fail: [1],
    provider: ["request_max_retries = 0", "stream_max_retries = 2"],
  },
  // Auto-compaction: the first sampling response reports a usage above the
  // configured limit, so Codex compacts before its next request.
  compact: {
    hooks: [tee("PreModelRequest"), tee("PostModelRequest"), tee("PreCompact"), tee("PostCompact"), tee("Stop")],
    bigUsage: [1],
    config: ["model_auto_compact_token_limit = 10000", "model_context_window = 32768"],
  },
  // The same, with PreCompact answering continue:false.
  "compact-stop": {
    hooks: [
      tee("PreModelRequest"),
      tee("PostModelRequest"),
      tee("PreCompact", "PreCompact", { answer: { stdout: { continue: false, stopReason: marker("compact-stop") } } }),
      tee("PostCompact"),
      tee("Stop"),
    ],
    bigUsage: [1],
    config: ["model_auto_compact_token_limit = 10000", "model_context_window = 32768"],
  },
  // Control directives from PreModelRequest, each from its own handler.
  directives: {
    hooks: [
      tee("PreModelRequest", "pre-block", { answer: { stdout: { decision: "block", reason: marker("block") } } }),
      tee("PreModelRequest", "pre-continue", { answer: { stdout: { continue: false, stopReason: marker("continue") } } }),
      tee("PreModelRequest", "pre-context", {
        answer: { stdout: { hookSpecificOutput: { hookEventName: "PreModelRequest", additionalContext: marker("context") } } },
      }),
      tee("PreModelRequest", "pre-system", { answer: { stdout: { systemMessage: marker("system") } } }),
      tee("PreModelRequest", "pre-exit2", { answer: { stderr: marker("exit2"), exit: 2 } }),
      tee("PostModelRequest", "post-block", { answer: { stdout: { decision: "block", reason: marker("post-block") } } }),
      tee("Stop"),
    ],
  },
  // Handler keys: which entries load on PreModelRequest.
  keys: {
    hooks: [
      tee("PreModelRequest", "key-plain"),
      tee("PreModelRequest", "key-onfailure-block", { extra: { onFailure: "block" } }),
      tee("PreModelRequest", "key-async", { extra: { async: true } }),
      tee("UserPromptSubmit", "key-control"),
    ],
  },
};

function prepare(name, scenario) {
  const root = mkdtempSync(join(tmpdir(), `hkn-codex-model-request-${name}-`));
  const project = join(root, "project");
  const home = join(root, "codex-home");
  mkdirSync(join(project, ".codex"), { recursive: true });
  mkdirSync(home, { recursive: true });
  writeFileSync(join(project, "README.md"), "# model request probe\n");
  writeFileSync(join(root, "tee.mjs"), TEE, "utf8");
  const teePath = join(root, "tee.mjs").replaceAll("\\", "/");
  const answers = Object.fromEntries(scenario.hooks.filter((hook) => hook.answer).map((hook) => [hook.label, hook.answer]));
  writeFileSync(join(root, "answers.json"), JSON.stringify(answers), "utf8");
  const hooks = {};
  for (const hook of scenario.hooks) {
    (hooks[hook.event] ??= []).push({
      ...(hook.matcher === undefined ? {} : { matcher: hook.matcher }),
      hooks: [{ type: "command", command: `node "${teePath}" ${hook.label}`, timeout: 30, ...hook.extra }],
    });
  }
  writeFileSync(join(project, ".codex", "hooks.json"), JSON.stringify({ hooks }, null, 2));
  execFileSync("git", ["init", "-q"], { cwd: project });
  return { root, project, home, log: join(root, "tee.jsonl"), answers: join(root, "answers.json") };
}

const toml = (value) => `'${String(value).replaceAll("'", "''")}'`;

function writeConfig(scratch, baseUrl, scenario) {
  writeFileSync(
    join(scratch.home, "config.toml"),
    [
      `model = "${MODEL}"`,
      'model_provider = "hooknostic_playback"',
      'approval_policy = "never"',
      'sandbox_mode = "danger-full-access"',
      "check_for_update_on_startup = false",
      ...(scenario.config ?? []),
      "",
      "[analytics]",
      "enabled = false",
      "",
      "[model_providers.hooknostic_playback]",
      'name = "Hooknostic Playback"',
      `base_url = ${toml(`${baseUrl}/v1`)}`,
      'wire_api = "responses"',
      "requires_openai_auth = false",
      ...(scenario.provider ?? ["request_max_retries = 0", "stream_max_retries = 0"]),
      "",
      `[projects.${toml(scratch.project)}]`,
      'trust_level = "trusted"',
      "",
      "[windows]",
      'sandbox = "unelevated"',
      "",
    ].join("\n"),
  );
}

/** A proxy in front of the playback server that can fail or inflate chosen sampling requests. */
async function startProxy(target, scenario) {
  let sampling = 0;
  const log = [];
  const server = createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", async () => {
      const body = Buffer.concat(chunks);
      let parsed = {};
      try {
        parsed = body.length > 0 ? JSON.parse(body.toString("utf8")) : {};
      } catch {
        parsed = {};
      }
      const isSampling = Array.isArray(parsed.tools) && parsed.tools.length > 0;
      const ordinal = isSampling ? ++sampling : undefined;
      const entry = { method: request.method, url: request.url, sampling: isSampling, ordinal, at: Date.now() };
      log.push(entry);
      if (ordinal !== undefined && scenario.fail?.includes(ordinal)) {
        entry.injected = "500";
        response.writeHead(500, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: { message: "hooknostic injected failure", type: "server_error" } }));
        return;
      }
      try {
        const upstream = await fetch(`${target}${request.url}`, {
          method: request.method,
          headers: { "content-type": request.headers["content-type"] ?? "application/json" },
          body: request.method === "GET" || request.method === "HEAD" ? undefined : body,
        });
        let text = await upstream.text();
        if (ordinal !== undefined && scenario.bigUsage?.includes(ordinal)) {
          entry.injected = "usage";
          text = text.replace('"input_tokens":10,', '"input_tokens":20000,').replace('"total_tokens":13', '"total_tokens":20003');
        }
        response.writeHead(upstream.status, { "content-type": upstream.headers.get("content-type") ?? "application/json" });
        response.end(text);
      } catch (error) {
        entry.error = String(error);
        response.writeHead(502);
        response.end();
      }
    });
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    log,
    close: () => new Promise((done) => server.close(done)),
  };
}

function teeLog(scratch) {
  if (!existsSync(scratch.log)) return [];
  return readFileSync(scratch.log, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

async function run(name) {
  const scenario = SCENARIOS[name];
  if (scenario === undefined) throw new Error(`unknown scenario ${name}`);
  const scratch = prepare(name, scenario);
  const playback = await startModelPlayback("openai-responses", "rewrite");
  const proxy = await startProxy(playback.baseUrl, scenario);
  writeConfig(scratch, proxy.baseUrl, scenario);
  let result;
  try {
    result = await runProcess(
      BIN,
      ["exec", "Run the shell command, then reply.", "--dangerously-bypass-hook-trust", "--skip-git-repo-check", "--color", "never"],
      {
        cwd: scratch.project,
        timeoutMs: 180_000,
        input: "",
        env: probeEnvironment({ CODEX_HOME: scratch.home, HKN_TEE_LOG: scratch.log, HKN_TEE_ANSWERS: scratch.answers }),
      },
    );
  } finally {
    await proxy.close();
    await playback.close();
  }
  const fired = teeLog(scratch);
  const output = `${result.stdout}\n${result.stderr}`;
  const markers = [...output.matchAll(new RegExp(`HKN-${NONCE}-[\\w-]+`, "g"))].map((match) => match[0]);
  const inRequests = [...JSON.stringify(playback.requests).matchAll(new RegExp(`HKN-${NONCE}-[\\w-]+`, "g"))].map(
    (match) => match[0],
  );
  const dest = join(OUT, name);
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(dest, { recursive: true });
  writeFileSync(join(dest, "hooks.json"), readFileSync(join(scratch.project, ".codex", "hooks.json")));
  writeFileSync(join(dest, "tee.json"), JSON.stringify(fired, null, 2) + "\n");
  writeFileSync(join(dest, "proxy.json"), JSON.stringify(proxy.log, null, 2) + "\n");
  writeFileSync(join(dest, "requests.json"), JSON.stringify(playback.requests, null, 2) + "\n");
  writeFileSync(join(dest, "stdout.txt"), result.stdout);
  writeFileSync(join(dest, "stderr.txt"), result.stderr);
  const summary = {
    scenario: name,
    codex: VERSION,
    nonce: NONCE,
    exit: result.code,
    playbackErrors: playback.errors,
    proxy: proxy.log.map((entry) => `${entry.method} ${entry.url}${entry.sampling ? ` #${entry.ordinal}` : ""}${entry.injected ? ` (${entry.injected})` : ""}`),
    fired: fired.map((entry) => {
      const r = entry.received ?? {};
      const fields = ["kind", "attempt_number", "status", "trigger", "error", "response_id"]
        .filter((key) => r[key] !== undefined && r[key] !== null)
        .map((key) => `${key}=${typeof r[key] === "string" ? r[key].slice(0, 60) : JSON.stringify(r[key])}`);
      return `${entry.label}${fields.length > 0 ? ` {${fields.join(", ")}}` : ""}`;
    }),
    markersInOutput: [...new Set(markers)],
    markersInRequests: [...new Set(inRequests)],
    hookLines: output
      .split(/\r?\n/)
      .filter((line) => /hook|compact|abort|interrupt|error/i.test(line))
      .slice(0, 40),
  };
  writeFileSync(join(dest, "summary.json"), JSON.stringify(summary, null, 2) + "\n");
  console.log(JSON.stringify(summary, null, 2));
}

const names = process.argv.slice(2);
for (const name of names.length > 0 ? names : Object.keys(SCENARIOS)) await run(name);
