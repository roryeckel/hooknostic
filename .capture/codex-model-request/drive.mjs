#!/usr/bin/env node
// Model-request and compaction hook probe for Codex CLI, with no model spend.
//
//   node --experimental-strip-types .capture/codex-model-request/drive.mjs \
//     [--bin <codex.exe>] [--expect-version <x.y.z>] [--out <dir>] [--scratch <dir>] [scenario...]
//
// `--bin` names the build (else HOOKNOSTIC_CODEX_BIN, else `codex` on PATH);
// `--expect-version` refuses any other. The precompact-* scenarios require
// both, and --scratch: they never take a build from PATH.
//
// Each scenario gets a fresh scratch folder, in --scratch or the OS temp
// folder, holding the project Codex runs in, the tee's records
// (HKN_CAPTURE_DIR, which the runner sets), a home, a temp folder and Codex's
// SQLite folder (every child, `--version` and `git` included, runs with HOME,
// USERPROFILE, APPDATA, LOCALAPPDATA, TEMP and TMP there; runner.mjs
// isolatedHome), and a CODEX_HOME (config.toml with
// the playback provider, a project trust entry and `[windows] sandbox =
// "unelevated"`), a `.codex/hooks.json` of teeing hooks, and one `codex exec`.
// The model is the loopback playback server behind a small proxy that can fail
// a chosen sampling request (HTTP 500) or report a large token usage for one,
// so retries and auto-compaction are induced without a real model. Every hook
// appends its label and stdin payload to a log, and answers as the scenario
// says. Writes <out>/<codex-version>/<scenario>/, by default
// .capture/codex-model-request/captured/ (git-ignored).
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { claimEmptyFolder } from "../../scripts/caller-outputs.mjs";
import { reportProfileLimit } from "../../scripts/isolated-launch.mjs";

import {
  assertIsolated,
  assertLaunch,
  codexConfig,
  isolatedHome,
  makeFolderInside,
  probeEnvironment,
  scratchOption,
  writeFileInside,
} from "./runner.mjs";

const REPO = resolve(fileURLToPath(new URL("../..", import.meta.url)));
register(new URL("../../scripts/ts-resolve-hook.mjs", import.meta.url).href);
const { runProcess, startModelPlayback } = await import(
  pathToFileURL(join(REPO, "packages/cli/test/harness-playback.ts")).href
);

const { scratch: SCRATCH, rest: REST } = scratchOption(process.argv.slice(2));
/** Removes `--name <value>` from REST, returning the value. */
function takeOption(name) {
  const at = REST.indexOf(name);
  if (at === -1) return undefined;
  const value = REST[at + 1];
  if (value === undefined || value.startsWith("--")) throw new Error(`${name} needs a value`);
  REST.splice(at, 2);
  return value;
}
const BIN_OPTION = takeOption("--bin");
const EXPECT_VERSION = takeOption("--expect-version");
const OUT_OPTION = takeOption("--out");
const ARGS = REST;
const NONCE = randomBytes(4).toString("hex");
const MODEL = "hooknostic-playback";
/** The folder every case's own folder is made in. */
const PARENT = SCRATCH ?? tmpdir();
mkdirSync(PARENT, { recursive: true });

/**
 * A case folder `root`'s environment: credentials and inherited settings
 * removed, and the case's own home, temp and Codex folders (isolatedHome) as
 * `expected`, which every launch from it is checked against.
 */
function caseEnvironment(root, extra = {}) {
  // What the launch sets, `extra` included (the tee's HKN_CAPTURE_DIR among
  // them): a record location the case names itself is its own, not inherited.
  const expected = { ...isolatedHome(root, PARENT), ...extra };
  const env = probeEnvironment(process.env, expected);
  assertIsolated(env, PARENT, expected);
  return { env, expected };
}

/** A folder of its own for a child that needs no project: a working folder, and its environment. */
function utilityChild(prefix) {
  const root = mkdtempSync(join(PARENT, prefix));
  const cwd = join(root, "work");
  makeFolderInside(cwd, PARENT);
  return { cwd, ...caseEnvironment(root) };
}

/** execFileSync, refused unless the child has a scratch working folder and the case's environment. */
function runChecked(file, args, { cwd, env, expected, ...options }) {
  assertLaunch({ cwd, env, scratch: PARENT, expected });
  return execFileSync(file, args, { ...options, cwd, env });
}

function codexBinary() {
  if (BIN_OPTION !== undefined) return resolve(BIN_OPTION);
  if (process.env["HOOKNOSTIC_CODEX_BIN"]) return resolve(process.env["HOOKNOSTIC_CODEX_BIN"]);
  // where.exe and which run from an empty scratch folder, with the scrubbed
  // environment, so a `codex` in the checkout is never found first.
  const found = runChecked(process.platform === "win32" ? "where" : "which", ["codex"], {
    ...utilityChild("hkn-codex-lookup-"),
    encoding: "utf8",
  })
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => (process.platform === "win32" ? /\.(?:exe|cmd)$/i.test(line) : line !== ""));
  if (!found) throw new Error("codex binary not found: set HOOKNOSTIC_CODEX_BIN");
  return found;
}

const requested = ARGS.length > 0 ? ARGS : null;
if ((requested ?? []).some((name) => name.startsWith("precompact-"))) {
  if (BIN_OPTION === undefined || EXPECT_VERSION === undefined || SCRATCH === undefined) {
    throw new Error("the precompact-* scenarios need --bin, --expect-version and --scratch");
  }
}
const BIN = codexBinary();
const VERSION = runChecked(BIN, ["--version"], { ...utilityChild("hkn-codex-version-"), encoding: "utf8" })
  .trim()
  .replace(/^codex-cli\s+/, "");
if (EXPECT_VERSION !== undefined && VERSION !== EXPECT_VERSION) {
  throw new Error(`${BIN} is ${VERSION}, not ${EXPECT_VERSION}`);
}
const OUT = join(resolve(OUT_OPTION ?? join(REPO, ".capture/codex-model-request/captured")), VERSION);

/** The teeing hook: `node tee.mjs <label>` logs its stdin, then answers as answers.json says for the label. */
const TEE = `import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
const label = process.argv[2];
let raw = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) raw += chunk;
let received;
try { received = JSON.parse(raw); } catch { received = raw; }
appendFileSync(join(process.env.HKN_CAPTURE_DIR, "tee.jsonl"), JSON.stringify({ label, at: Date.now(), received }) + "\\n");
const answer = JSON.parse(readFileSync(process.env.HKN_TEE_ANSWERS, "utf8"))[label] ?? {};
if (answer.stdout !== undefined) process.stdout.write(typeof answer.stdout === "string" ? answer.stdout : JSON.stringify(answer.stdout));
if (answer.stderr !== undefined) process.stderr.write(answer.stderr);
// hang: outlive the entry's own timeout, then leave quietly.
if (answer.hang !== undefined) setTimeout(() => process.exit(0), answer.hang);
else process.exit(answer.exit ?? 0);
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
  ...precompactFailures(),
};

/**
 * PreCompact process failure under native onFailure, on an auto-compaction:
 * the hook exits 1, or outlives its 3 s timeout, under `onFailure: "block"`,
 * unset, or `"continue"`; and a hook that succeeds under "block". `onFailure`
 * names the value the PreCompact entry must carry ("unset": no key), which the
 * run checks on disk before it starts Codex.
 */
function precompactFailures() {
  const modes = {
    exit1: { answer: { stderr: "HKN-FAIL exit1 from PreCompact", exit: 1 }, timeout: 30 },
    timeout: { answer: { hang: 60_000 }, timeout: 3 },
    ok: { answer: {}, timeout: 30 },
  };
  const arms = [
    ["exit1", "block"],
    ["exit1", "unset"],
    ["exit1", "continue"],
    ["timeout", "block"],
    ["timeout", "unset"],
    ["timeout", "continue"],
    ["ok", "block"],
  ];
  return Object.fromEntries(
    arms.map(([mode, onFailure]) => [
      `precompact-${mode}-${onFailure}`,
      {
        hooks: [
          tee("PreCompact", "PreCompact", {
            answer: modes[mode].answer,
            timeout: modes[mode].timeout,
            onFailure,
            ...(onFailure === "unset" ? {} : { extra: { onFailure } }),
          }),
          tee("PostCompact"),
          tee("Stop"),
        ],
        bigUsage: [1],
        config: ["model_auto_compact_token_limit = 10000", "model_context_window = 32768"],
      },
    ]),
  );
}

/**
 * Throws unless every handler in hooks.json at `path` whose scenario entry names
 * an `onFailure` carries exactly that value, or no key for "unset".
 */
function assertOnFailure(path, scenario) {
  const written = JSON.parse(readFileSync(path, "utf8")).hooks;
  for (const hook of scenario.hooks.filter((entry) => entry.onFailure !== undefined)) {
    const handlers = (written[hook.event] ?? [])
      .flatMap((group) => group.hooks)
      .filter((handler) => handler.command.endsWith(` ${hook.label}`));
    if (handlers.length !== 1) throw new Error(`${hook.event} ${hook.label}: ${handlers.length} handlers on disk`);
    const actual = Object.hasOwn(handlers[0], "onFailure") ? handlers[0].onFailure : "unset";
    if (actual !== hook.onFailure) {
      throw new Error(`${hook.event} ${hook.label} carries onFailure ${actual}, but the case names ${hook.onFailure}`);
    }
  }
}

function prepare(name, scenario) {
  const root = mkdtempSync(join(PARENT, `hkn-codex-model-request-${name}-`));
  const project = join(root, "project");
  const answersPath = join(root, "answers.json");
  const { env, expected } = caseEnvironment(root, { HKN_CAPTURE_DIR: root, HKN_TEE_ANSWERS: answersPath });
  const home = env.CODEX_HOME;
  makeFolderInside(join(project, ".codex"), PARENT);
  writeFileInside(join(project, "README.md"), "# model request probe\n", PARENT);
  writeFileInside(join(root, "tee.mjs"), TEE, PARENT, "utf8");
  const teePath = join(root, "tee.mjs").replaceAll("\\", "/");
  const answers = Object.fromEntries(scenario.hooks.filter((hook) => hook.answer).map((hook) => [hook.label, hook.answer]));
  writeFileInside(answersPath, JSON.stringify(answers), PARENT, "utf8");
  const hooks = {};
  for (const hook of scenario.hooks) {
    (hooks[hook.event] ??= []).push({
      ...(hook.matcher === undefined ? {} : { matcher: hook.matcher }),
      hooks: [{ type: "command", command: `node "${teePath}" ${hook.label}`, timeout: hook.timeout ?? 30, ...hook.extra }],
    });
  }
  writeFileInside(join(project, ".codex", "hooks.json"), JSON.stringify({ hooks }, null, 2), PARENT);
  runChecked("git", ["init", "-q"], { cwd: project, env, expected });
  return { root, project, home, env, expected, log: join(root, "tee.jsonl"), answers: answersPath };
}

function writeConfig(scratch, baseUrl, scenario) {
  writeFileInside(
    join(scratch.home, "config.toml"),
    codexConfig({
      model: MODEL,
      baseUrl,
      project: scratch.project,
      settings: scenario.config,
      provider: scenario.provider,
    }),
    PARENT,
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
  // OUT is the caller's (--out) or the checkout's: an earlier run's records there are never replaced.
  const dest = claimEmptyFolder(join(OUT, name), "move the earlier run's records first, or pass --out <dir>");
  const scratch = prepare(name, scenario);
  const playback = await startModelPlayback("openai-responses", "rewrite");
  const proxy = await startProxy(playback.baseUrl, scenario);
  writeConfig(scratch, proxy.baseUrl, scenario);
  let result;
  try {
    // Refuse to start Codex unless each entry under test carries the
    // onFailure value its case names, and the home is still the scratch one.
    assertOnFailure(join(scratch.project, ".codex", "hooks.json"), scenario);
    reportProfileLimit("codex", scratch.project);
    assertLaunch({ cwd: scratch.project, env: scratch.env, scratch: PARENT, expected: scratch.expected });
    result = await runProcess(
      BIN,
      ["exec", "Run the shell command, then reply.", "--dangerously-bypass-hook-trust", "--skip-git-repo-check", "--color", "never"],
      { cwd: scratch.project, timeoutMs: 180_000, input: "", env: scratch.env },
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
  writeFileSync(join(dest, "hooks.json"), readFileSync(join(scratch.project, ".codex", "hooks.json")));
  writeFileSync(join(dest, "tee.json"), JSON.stringify(fired, null, 2) + "\n");
  writeFileSync(join(dest, "proxy.json"), JSON.stringify(proxy.log, null, 2) + "\n");
  writeFileSync(join(dest, "requests.json"), JSON.stringify(playback.requests, null, 2) + "\n");
  writeFileSync(join(dest, "stdout.txt"), result.stdout);
  writeFileSync(join(dest, "stderr.txt"), result.stderr);
  const summary = {
    scenario: name,
    codex: VERSION,
    // For redaction on promotion (promote-precompact-failure.mjs).
    scratch: scratch.root,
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
    ...compactionSummary(fired, proxy.log),
    hookLines: output
      .split(/\r?\n/)
      .filter((line) => /hook|compact|abort|interrupt|error/i.test(line))
      .slice(0, 40),
  };
  writeFileSync(join(dest, "summary.json"), JSON.stringify(summary, null, 2) + "\n");
  console.log(JSON.stringify(summary, null, 2));
}

/**
 * What a compaction arm shows: the PreCompact runs, the compaction requests
 * (model requests that offer no tools), PostCompact, the model requests sent
 * after PreCompact first started, and Stop.
 */
function compactionSummary(fired, proxyLog) {
  const runs = (label) => fired.filter((entry) => entry.label === label);
  const preCompact = runs("PreCompact");
  const requests = proxyLog.filter((entry) => entry.method === "POST");
  const kind = (entry) => (entry.sampling ? `sampling #${entry.ordinal}` : "compaction");
  return {
    preCompactRuns: preCompact.length,
    compactionRequests: requests.filter((entry) => !entry.sampling).length,
    postCompactRuns: runs("PostCompact").length,
    requestsAfterPreCompact:
      preCompact.length === 0 ? null : requests.filter((entry) => entry.at >= preCompact[0].at).map(kind),
    stopRuns: runs("Stop").length,
  };
}

// The precompact-* set runs only when named.
const defaults = Object.keys(SCENARIOS).filter((name) => !name.startsWith("precompact-"));
for (const name of requested ?? defaults) await run(name);
