// Model-free probe: does the generated pi extension restart a run that did not
// complete, or post a stale prevention? It builds the real generated extension
// with Pi playback's turn.stop hook, which prevents the first stop of a session
// (`prevent-stop-once`) and, for the stale cases, first waits (`slow-stop`). It
// loads the extension as project delivery beside the passive tee, an observer
// that logs each run's own events, and a tool that waits until pi aborts it,
// then drives pi against a loopback chat server and records what follows:
// model requests, the observer's events, agent_settled payloads, custom-message
// before_agent_start events, the playback trace's turn.stop dispatches, and the
// persisted session's messages.
//
// Cases, each in a disposable home, agent directory and project:
//   control              the request is answered, so the run completes
//   rpc-abort            `abort` while the model request is held
//   rpc-abort-tool       the model calls the wait tool; `abort` while it runs
//   rpc-error            the request fails with HTTP 400 (not retried)
//   rpc-retry-abort      HTTP 503, then `abort_retry` during the backoff
//   rpc-retry-exhausted  HTTP 503 on the attempt and its one retry
//   queued-bash-abort    RPC `bash` while the request is held, then `abort`
//   queued-bash-error    RPC `bash` while the request is held, then HTTP 400
//   stale-prompt         a completed run; a new prompt while its stop hook waits
//   stale-error          a failed run; a new prompt while its stop hook waits
//   stale-tree           a completed run; /hkn-tree (navigateTree) while it waits
//   stale-session        a completed run; `new_session` while it waits
//   held-settles         HTTP 400; a project extension loaded first holds the
//                        first settle 2 s and the second 3 s, and a second
//                        prompt runs meanwhile, so the failed run's settle
//                        reaches the generated extension after the second
//                        run's reply
//   tui-esc              the interactive TUI under a ConPTY; Esc while held
// Every case but tui-esc runs `--mode rpc`.
//
// Capture: after `pnpm run bundle`, with HKN_PI_SCRATCH_ROOT and HKN_PI_BINARY
// naming a scratch install (isolated-pi.mjs) and HKN_PI_EXPECTED_VERSION when it
// is not the reference build:
//   node --experimental-strip-types .capture/pi/probe-abort-prevent.mjs \
//     --phase <before|reviewed|after> [--revision <rev>] [case...] [--scratch <dir>]
// `--scratch <dir>` (.capture/README.md) runs the version check, the
// extension build and each case in a new subdirectory of it, left in place;
// without it, each runs in a temporary directory removed afterwards.
// The probe refuses to run unless the extension's sources in the working tree
// equal <rev> (default HEAD). A run of every case writes one redacted summary to
// .capture/pi/abort-prevent-evidence/<phase>-<rev>/<version>.json and refuses to
// replace one; a run of named cases only prints its records.
//
// Playback (`--playback --output <file>`): Pi playback drives the RPC cases
// against the lane's installed pi, as it does probe-completion, expecting
// HOOKNOSTIC_PLAYBACK_VERSION, and writes every record to <file>.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire, register } from "node:module";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

register(new URL("../../scripts/ts-resolve-hook.mjs", import.meta.url).href);
const { buildPlaybackArtifact, runProcess, spawnIntact, writePiProviderExtension } =
  await import("../../packages/cli/test/harness-playback.ts");
const { assertCaseLaunch, caseEnvironment, caseLaunch, toolEnvironment, toolFolder } = await import(
  "../../scripts/isolated-launch.mjs"
);

/**
 * The environment a Pi child of this probe starts from: a checked launch's in
 * `root` (scripts/isolated-launch.mjs), with no credential, harness setting,
 * GIT_*, NODE_* or proxy inherited, and its own application data, temp, git and
 * XDG folders there. `set` holds the values isolatedPiEnvironment gives, so the
 * result is that environment, built and checked by the launch.
 */
function piLaunchEnvironment(root, project, set = {}) {
  const launch = caseLaunch({
    scratch: root,
    caseRoot: join(root, "launch"),
    set: { HOME: root, USERPROFILE: root, PI_CODING_AGENT_DIR: join(root, "agent") },
    roots: [root],
  });
  const { env, expected } = caseEnvironment(launch, { PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1", ...set });
  assertCaseLaunch(launch, project, env, expected, project);
  return env;
}
const { piAdapter } = await import("../../packages/adapter-pi/src/index.ts");
const { piHarness } = await import("../../packages/adapter-pi/src/harness.ts");
const { caseRoot, isolatedPiVersion, removeCaseRoot, scratchOption, scratchPiBinary } =
  await import("./isolated-pi.mjs");
const repo = fileURLToPath(new URL("../../", import.meta.url));

const { scratch, rest: argv } = scratchOption(process.argv.slice(2));
const VALUED = new Set(["--output", "--phase", "--revision"]);
const option = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
const named = argv.filter((value, index) => !value.startsWith("--") && !VALUED.has(argv[index - 1]));
const playback = argv.includes("--playback");
const output = option("--output") === undefined ? undefined : resolve(option("--output"));
if (playback && output === undefined) throw new Error("--playback needs --output <file>");
// The caller's file: an earlier result there is never replaced.
if (output !== undefined && existsSync(output)) throw new Error(`Refusing to replace ${output}`);
const phase = option("--phase");
if (!playback && !/^[a-z][a-z-]*$/.test(phase ?? "")) throw new Error("--phase <name> is required");

/** The sources the generated extension is built from; tests excluded. */
const SOURCES = [":(glob)packages/*/src/**", ":(exclude,glob)**/*.test.ts"];
// The checkout is read by `-C`, from a scratch folder, with only what git needs
// to run: no inherited GIT_DIR or other setting can point it elsewhere.
const git = (args) =>
  execFileSync("git", ["-C", repo, ...args], { cwd: toolFolder(), env: toolEnvironment(), encoding: "utf8" }).trim();
/** `rev` as a short commit, once the working tree's extension sources are shown to equal it. */
function checkedRevision(rev) {
  const commit = git(["rev-parse", "--short", `${rev}^{commit}`]);
  const differing = [
    git(["diff", "--name-only", commit, "--", ...SOURCES]),
    git(["ls-files", "--others", "--exclude-standard", "--", ...SOURCES]),
  ].filter(Boolean);
  if (differing.length > 0) throw new Error(`Extension sources differ from ${commit}:\n${differing.join("\n")}`);
  return commit;
}
const revision = playback ? undefined : checkedRevision(option("--revision") ?? "HEAD");

// Playback drives the lane's own pi, as probe-completion does; a capture
// drives only a scratch build (isolated-pi.mjs).
const pi = playback ? { command: process.env.HKN_PI_BINARY ?? "pi", args: [] } : scratchPiBinary();
// The version probe's base, from a launch in a scratch folder; isolatedPiVersion adds its home.
mkdirSync(join(toolFolder(), "pi-version"), { recursive: true });
const version = await isolatedPiVersion(
  runProcess,
  pi,
  caseEnvironment(caseLaunch({ scratch: toolFolder(), caseRoot: join(toolFolder(), "pi-version", "launch") })).env,
  scratch,
);
const expected =
  (playback ? process.env.HOOKNOSTIC_PLAYBACK_VERSION : process.env.HKN_PI_EXPECTED_VERSION) ??
  piHarness.referenceVersion;
if (version !== expected) throw new Error(`Expected build ${expected}, found ${version}`);
const evidence =
  playback || named.length > 0
    ? undefined
    : join(repo, ".capture/pi/abort-prevent-evidence", `${phase}-${revision}`, `${version}.json`);
if (evidence !== undefined && existsSync(evidence)) throw new Error(`Refusing to replace ${evidence}`);

/**
 * How long the probe watches for a continuation after the run settles. The
 * control case records how long the continuation actually took to start: 0 to
 * 4 ms on 0.84.4, 1.3.0 and 1.8.0 (Windows), so playback watches less.
 */
const QUIET_MS = playback ? 2500 : 8000;
/** How long `slow-stop` holds the stop hook; the stale cases act inside it. */
const STOP_DELAY_MS = 2000;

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
 * The observer: each run's own events as pi emits them, and at agent_settled
 * whether pi reports the agent idle and which message ends the branch. Its
 * /hkn-tree command moves the leaf with navigateTree, as /tree does.
 */
const observerExtension = `import { appendFileSync } from "node:fs";
const file = process.env.HKN_OBSERVE_FILE;
const log = (row) => appendFileSync(file, JSON.stringify({ at: Date.now(), ...row }) + "\\n");
const describe = (message) =>
  message === undefined
    ? "none"
    : message.role === "assistant"
      ? "assistant:" + message.stopReason
      : message.role === "toolResult"
        ? message.isError ? "toolResult:error" : "toolResult"
        : String(message.role);
const read = (get) => {
  try {
    return get();
  } catch {
    return "unreadable";
  }
};
export default function (pi) {
  pi.on("session_start", (event) => log({ type: "session_start", reason: event.reason }));
  pi.on("agent_start", () => log({ type: "agent_start" }));
  pi.on("message_end", (event) => log({ type: "message_end", message: describe(event.message) }));
  pi.on("agent_end", (event) => log({ type: "agent_end", messages: (event.messages ?? []).map(describe) }));
  pi.on("agent_settled", (event, ctx) =>
    log({
      type: "agent_settled",
      aborted: event.aborted,
      idle: read(() => ctx.isIdle()),
      tip: read(() => describe(ctx.sessionManager.getBranch().filter((entry) => entry.type === "message").at(-1)?.message)),
    }),
  );
  pi.registerCommand("hkn-tree", {
    description: "Navigate to the first user message.",
    handler: async (_args, ctx) => {
      const target = ctx.sessionManager.getBranch().find((entry) => entry.type === "message" && entry.message.role === "user");
      const result = target === undefined ? { cancelled: true } : await ctx.navigateTree(target.id, { summarize: false });
      log({ type: "navigated", cancelled: result.cancelled });
    },
  });
}
`;

/**
 * A chat-completions server. `plan[n]` answers the n-th agent request (from 0):
 * "hold" keeps it open until `release`, "tool" calls the wait tool, a number
 * fails it with that HTTP status, and anything else answers with text.
 */
async function startModel(plan = []) {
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
      const step = agentTurn ? plan[requests.filter((entry) => entry.agentTurn).length] : undefined;
      requests.push({ at: Date.now(), agentTurn });
      if (step === "hold") {
        held.push(response);
        return;
      }
      if (typeof step === "number") {
        response.writeHead(step, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: { message: `abort-prevent probe status ${step}` } }));
        return;
      }
      const base = { id: `chatcmpl-abort-${requests.length}`, object: "chat.completion.chunk", created: 0, model: "m" };
      response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      const call = { index: 0, id: "call_hkn_wait", type: "function", function: { name: WAIT_TOOL, arguments: "{}" } };
      const choices =
        step === "tool"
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
    /** Answer every held request with HTTP `status`. */
    release(status) {
      for (const response of held.splice(0)) {
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: { message: `abort-prevent probe status ${status}` } }));
      }
    },
    close: async () => {
      for (const response of held) response.destroy();
      server.closeAllConnections();
      await new Promise((done) => server.close(done));
    },
  };
}

/** The generated extension files' digest: what the case ran, whatever the revision. */
function extensionDigest(project) {
  const dir = join(project, ".pi", "extensions");
  const hash = createHash("sha256");
  const walk = (path) => {
    for (const entry of readdirSync(path, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const child = join(path, entry.name);
      if (entry.isDirectory()) walk(child);
      else hash.update(entry.name).update(readFileSync(child));
    }
  };
  walk(dir);
  return hash.digest("hex");
}

/**
 * The generated extension, built once per run: every case copies it, and the
 * digest each case records shows they ran the same files.
 */
const templateRoot = caseRoot(scratch, "hkn-pi-abort-template-", "template");
const template = await buildPlaybackArtifact(piAdapter(), join(templateRoot, "project"));

/**
 * held-settles: a project extension that pi loads before the generated one (it
 * sorts first in .pi/extensions, which pi reads in directory order and before
 * -e paths) and that holds its n-th agent_settled for the n-th of HKN_HOLDS
 * milliseconds, as a slow native extension does.
 */
const HOLDER = "000-hold-settles.js";
const holderExtension = `import { appendFileSync } from "node:fs";
const holds = (process.env.HKN_HOLDS ?? "").split(",").filter(Boolean).map(Number);
const log = (type) => appendFileSync(process.env.HKN_OBSERVE_FILE, JSON.stringify({ at: Date.now(), type }) + "\\n");
let settles = 0;
export default function (pi) {
  pi.on("agent_settled", async () => {
    const settle = ++settles;
    const ms = holds[settle - 1];
    if (!ms) return;
    log("holding settle " + settle);
    await new Promise((done) => setTimeout(done, ms));
    log("released settle " + settle);
  });
}
`;

/** A project holding the generated extension, the provider, the tee, the observer and the wait tool. */
async function workspace(label, model, { settings = {}, effects = ["prevent-stop-once"], holds } = {}) {
  const root = caseRoot(scratch, "hkn-pi-abort-", label);
  const project = join(root, "project");
  cpSync(template.artifactDir, project, { recursive: true });
  const build = { tracePath: join(project, "hook-trace.jsonl") };
  rmSync(build.tracePath, { force: true });
  const capture = join(root, "captured");
  for (const path of [capture, join(root, "agent"), join(project, ".git"), join(project, ".pi")])
    mkdirSync(path, { recursive: true });
  const settingsPath = join(project, ".pi/settings.json");
  const existing = existsSync(settingsPath) ? JSON.parse(readFileSync(settingsPath, "utf8")) : {};
  writeFileSync(settingsPath, JSON.stringify({ ...existing, ...settings }));
  const digest = extensionDigest(project);
  if (holds !== undefined) writeFileSync(join(project, ".pi", "extensions", HOLDER), holderExtension);
  cpSync(join(repo, ".capture/pi/hooknostic-capture.ts"), join(project, "capture.ts"));
  writeFileSync(join(project, "wait-tool.js"), waitToolExtension);
  writeFileSync(join(project, "observer.js"), observerExtension);
  const provider = await writePiProviderExtension(project, model.baseUrl);
  // The tee's folder and mode and every other name the probe sets go through
  // `set`, so no inherited spelling of one sits beside the probe's value
  // (.capture/README.md).
  const env = piLaunchEnvironment(root, project, {
    HKN_CAPTURE_DIR: capture,
    HKN_PI_PROBE: "tee",
    HKN_OBSERVE_FILE: join(root, "observed.jsonl"),
    HOOKNOSTIC_PLAYBACK_TRACE: build.tracePath,
    HOOKNOSTIC_PLAYBACK_EFFECTS: effects.join(","),
    HOOKNOSTIC_PLAYBACK_STOP_DELAY_MS: String(STOP_DELAY_MS),
    HKN_HOLDS: holds ?? "",
  });
  const args = ["--provider", "hooknostic-playback", "--model", "hooknostic-playback", "-e", provider];
  for (const extension of ["capture.ts", "observer.js", "wait-tool.js"]) args.push("-e", join(project, extension));
  args.push("--no-skills", "--approve");
  return { root, project, capture, env, args, digest, tracePath: build.tracePath, observed: env.HKN_OBSERVE_FILE };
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

/**
 * The observer's log as one line per event, with the slow stop hook's resumption
 * from the trace. Each line after the first agent_settled is prefixed with the
 * milliseconds since it, so a stale case shows what happened while its stop
 * hook waited.
 */
function observedSequence(path, tracePath) {
  const resumed = lines(tracePath)
    .filter((entry) => entry.event === "slow-stop.resumed")
    .map((entry) => ({ at: entry.at, type: "stop hook resumed" }));
  const rows = [...lines(path), ...resumed].sort((a, b) => a.at - b.at);
  const settled = rows.find((row) => row.type === "agent_settled")?.at;
  return rows.map((row) => {
    const text =
      row.type === "message_end"
        ? `message_end ${row.message}`
        : row.type === "agent_end"
          ? `agent_end [${row.messages.join(", ")}]`
          : row.type === "agent_settled"
            ? `agent_settled aborted=${row.aborted} idle=${row.idle} tip=${row.tip}`
            : row.type === "session_start"
              ? `session_start ${row.reason}`
              : row.type === "navigated"
                ? `navigated cancelled=${row.cancelled}`
                : row.type;
    return settled !== undefined && row.at > settled ? `+${row.at - settled} ${text}` : text;
  });
}

/** Text from pi or the case, without this machine's paths. */
function redact(text, ws) {
  let value = String(text).slice(0, 300);
  for (const [path, name] of [
    [ws.root, "<case>"],
    [repo, "<repo>"],
    [homedir(), "<home>"],
  ])
    value = value.split(path).join(name).split(path.replaceAll("\\", "/")).join(name);
  return value;
}

function observe(label, ws, model, extra) {
  const starts = lines(join(ws.capture, "before_agent_start.jsonl")).map((row) => row.payload.event);
  const trace = existsSync(ws.tracePath) ? lines(ws.tracePath) : [];
  const messages = sessionMessages(ws.root);
  return {
    label,
    extensionSha256: ws.digest,
    agentRequests: model.requests.filter((entry) => entry.agentTurn).length,
    turnStopDispatches: trace.filter((entry) => entry.event === "turn.stop").length,
    beforeAgentStart: starts.map((event) => event.messageType ?? "(none)"),
    assistantStopReasons: messages.filter((message) => message.role === "assistant").map((message) => message.stopReason),
    messages: messages.map(describeMessage),
    observed: observedSequence(ws.observed, ws.tracePath),
    ...extra,
  };
}

async function killTree(child) {
  if (process.platform === "win32" && child.pid) {
    await runProcess("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
      cwd: toolFolder(),
      env: toolEnvironment(),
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
  /** Send a command and return pi's response row, whatever it says. */
  state.send = async (type, extra = {}) => {
    const id = String(++state.id);
    child.stdin.write(JSON.stringify({ id, type, ...extra }) + "\n");
    return until(() => state.rows.find((row) => row.type === "response" && row.id === id), type);
  };
  /** Send a command that must succeed. */
  state.command = async (type, extra = {}) => {
    const response = await state.send(type, extra);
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

/**
 * One RPC prompt. `during` acts, if at all, after the prompt is accepted; its
 * return value is recorded as `action`. The case then waits for the first
 * settle and watches for what follows.
 */
async function rpcCase(label, { plan, settings, effects, holds, during } = {}) {
  const model = await startModel(plan);
  const ws = await workspace(label, model, { settings, effects, holds });
  const client = rpc(ws);
  try {
    await client.command("prompt", { message: "Reply once." });
    const action = await during?.(client, model, ws);
    // The observer, not the RPC stream: when `new_session` ran during the
    // first settle, stdout carried no agent_settled row on 0.84.4, 1.3.0 or
    // 1.8.0 (stale-session).
    await until(() => lines(ws.observed).some((row) => row.type === "agent_settled"), "settled");
    // Every held settle is let go before the watch starts.
    const held = holds === undefined ? 0 : holds.split(",").length;
    await until(
      () => lines(ws.observed).filter((row) => String(row.type).startsWith("released settle")).length === held,
      "held settles released",
      60000,
    );
    await delay(QUIET_MS + (effects?.includes("slow-stop") ? STOP_DELAY_MS : 0));
    return observe(label, ws, model, {
      ...(holds === undefined ? {} : { extensionLoadDirectory: readdirSync(join(ws.project, ".pi", "extensions")) }),
      rpcRetryStarts: client.rows.filter((row) => row.type === "auto_retry_start").length,
      rpcSettled: client.rows.filter((row) => row.type === "agent_settled").map((row) => ({ aborted: row.aborted })),
      continuationAfterMs: client.continuationAfterMs(),
      ...(action === undefined ? {} : { action: redact(JSON.stringify(action), ws) }),
    });
  } finally {
    await client.stop();
    await model.close();
    removeCaseRoot(scratch, ws.root, { maxRetries: 10, retryDelay: 200 });
  }
}

const heldRequest = (model) => until(() => model.requests.some((entry) => entry.agentTurn), "held request");
/** Queue a shell result: RPC `bash` while the run streams, as `!` does in the TUI. */
async function queueBash(client) {
  const response = await client.command("bash", { command: "echo hkn-queued-bash" });
  return { bash: response.success };
}
/** Wait until the slow stop hook is running, then act. */
async function whileStopHookRuns(client, ws, act) {
  await until(() => lines(ws.tracePath).some((entry) => entry.event === "turn.stop"), "stop hook running");
  const response = await act();
  return {
    success: response.success,
    ...(response.error === undefined ? {} : { error: response.error }),
    hookStillRunning: !lines(ws.tracePath).some((entry) => entry.event === "slow-stop.resumed"),
  };
}
const SLOW = ["slow-stop", "prevent-stop-once"];
const RETRY = (maxRetries, baseDelayMs) => ({ retry: { enabled: true, maxRetries, baseDelayMs } });

const CASES = {
  // The run completes: the prevention the hook asks for is expected here.
  control: () => rpcCase("control"),
  "rpc-abort": () =>
    rpcCase("rpc-abort", {
      plan: ["hold"],
      async during(client, model) {
        await heldRequest(model);
        await client.command("abort");
      },
    }),
  "rpc-abort-tool": () =>
    rpcCase("rpc-abort-tool", {
      plan: ["tool"],
      async during(client) {
        await until(
          () => client.rows.some((row) => row.type === "tool_execution_start" && row.toolName === WAIT_TOOL),
          "wait tool running",
        );
        await client.command("abort");
      },
    }),
  "rpc-error": () => rpcCase("rpc-error", { plan: [400] }),
  // The user cancels the retry during its backoff (Esc in the TUI).
  "rpc-retry-abort": () =>
    rpcCase("rpc-retry-abort", {
      plan: [503],
      settings: RETRY(3, 3000),
      async during(client) {
        await until(() => client.rows.some((row) => row.type === "auto_retry_start"), "retry backoff");
        await client.command("abort_retry");
      },
    }),
  "rpc-retry-exhausted": () => rpcCase("rpc-retry-exhausted", { plan: [503, 503], settings: RETRY(1, 25) }),
  "queued-bash-abort": () =>
    rpcCase("queued-bash-abort", {
      plan: ["hold"],
      async during(client, model) {
        await heldRequest(model);
        const queued = await queueBash(client);
        await client.command("abort");
        return queued;
      },
    }),
  "queued-bash-error": () =>
    rpcCase("queued-bash-error", {
      plan: ["hold"],
      async during(client, model) {
        await heldRequest(model);
        const queued = await queueBash(client);
        model.release(400);
        return queued;
      },
    }),
  "stale-prompt": () =>
    rpcCase("stale-prompt", {
      effects: SLOW,
      during: (client, _model, ws) =>
        whileStopHookRuns(client, ws, () => client.send("prompt", { message: "A second prompt." })),
    }),
  "stale-error": () =>
    rpcCase("stale-error", {
      plan: [400],
      effects: SLOW,
      during: (client, _model, ws) =>
        whileStopHookRuns(client, ws, () => client.send("prompt", { message: "A second prompt." })),
    }),
  "stale-tree": () =>
    rpcCase("stale-tree", {
      effects: SLOW,
      during: (client, _model, ws) => whileStopHookRuns(client, ws, () => client.send("prompt", { message: "/hkn-tree" })),
    }),
  // A slow project extension, loaded before the generated one, holds both
  // settles and lets the failed run's go first, after the second run's reply.
  "held-settles": () =>
    rpcCase("held-settles", {
      plan: [400],
      holds: "2000,3000",
      async during(client, _model, ws) {
        await until(() => lines(ws.observed).some((row) => row.type === "holding settle 1"), "first settle held");
        const response = await client.send("prompt", { message: "A second prompt." });
        return { secondPrompt: response.success };
      },
    }),
  "stale-session": () =>
    rpcCase("stale-session", {
      effects: SLOW,
      during: (client, _model, ws) => whileStopHookRuns(client, ws, () => client.send("new_session")),
    }),
  // Playback does not drive the TUI.
  async "tui-esc"() {
    if (playback) return undefined;
    const pty = createRequire(join(repo, "packages/cli/package.json"))("node-pty");
    const model = await startModel(["hold"]);
    const ws = await workspace("tui-esc", model);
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
      await heldRequest(model);
      await delay(500);
      child.write("\u001b");
      await until(() => lines(ws.observed).some((row) => row.type === "agent_settled"), "settled");
      await delay(QUIET_MS);
      return observe("tui-esc", ws, model, {});
    } finally {
      try {
        child.kill();
      } catch {}
      await model.close();
      await delay(500);
      try {
        removeCaseRoot(scratch, ws.root, { maxRetries: 20, retryDelay: 250 });
      } catch (error) {
        console.warn(`Left ${ws.root}: ${error.code}`);
      }
    }
  },
};

for (const label of named) if (!(label in CASES)) throw new Error("Unknown case: " + label);
const selected = Object.entries(CASES).filter(([label]) => named.length === 0 || named.includes(label));
const records = {};
// A capture runs one case at a time, so its timings are its own; playback runs
// three, to keep the lane short. Every case has its own pi, server and project.
const pending = [...selected];
const worker = async () => {
  for (let next = pending.shift(); next !== undefined; next = pending.shift()) {
    const [label, run] = next;
    const record = await run();
    if (record === undefined) continue;
    records[label] = record;
    console.log(JSON.stringify(record));
  }
};
try {
  await Promise.all(Array.from({ length: playback ? 3 : 1 }, worker));
} finally {
  removeCaseRoot(scratch, templateRoot, { maxRetries: 10, retryDelay: 200 });
}
const ordered = Object.fromEntries(selected.filter(([label]) => label in records).map(([label]) => [label, records[label]]));
const digests = new Set(Object.values(ordered).map((record) => record.extensionSha256));
if (digests.size !== 1) throw new Error(`The cases ran ${digests.size} different extensions`);
const summary = {
  probe: "probe-abort-prevent",
  ...(phase === undefined ? {} : { phase }),
  ...(revision === undefined ? {} : { revision }),
  version,
  platform: process.platform,
  date: new Date().toISOString().slice(0, 10),
  extensionSha256: [...digests][0],
  cases: Object.fromEntries(
    Object.entries(ordered).map(([label, { extensionSha256: _digest, label: _label, ...record }]) => [label, record]),
  ),
};
for (const path of [evidence, output]) {
  if (path === undefined) continue;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(summary, null, 2) + "\n");
}
// node-pty keeps the event loop alive after the TUI case.
process.exit(0);
