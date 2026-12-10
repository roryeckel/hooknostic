// Model-free Pi sessions for the lifecycle, shell, error, compaction, and
// continuation payloads the feature and completion probes do not produce.
// Each session uses a disposable home, agent directory, and project with a
// repository boundary, the scripted loopback model, and the passive tee (or
// one of its probe modes). Raw JSONL stays in ignored captured-sessions/.
// Run with Node's type stripping, after `pnpm run bundle`:
//   node --experimental-strip-types .capture/pi/probe-sessions.mjs [session...] [--runs <n>] [--evidence]
//
// The stop-prevent-* sessions run only when named. Each loads the generated
// extension as project delivery, built for the build under test with Pi
// playback's turn.stop hook, which prevents the first stop of a session
// (prevent-stop-once). The run it stops finished normally. Each session asks
// whether pi continues: does the hook's reason reach a later model request?
// One session per surface: print mode, RPC, and the interactive TUI under
// node-pty. `--runs <n>` repeats each named session. `--evidence` records a
// build that has no record yet: it writes their redacted summary to
// stop-prevent-evidence/<version>.json, refuses while that file exists, and
// refuses a working tree whose extension sources differ from HEAD, because the
// profile's rating is built into the extension.
//
// `HKN_PI_BINARY` names the build; without it, `pi` on PATH runs. Every pi
// start, `--version` included, clears a quarantine folder in its own install's
// node_modules on Windows, so a run that must leave the global install alone
// names a scratch install (.capture/pi/README.md, "Stop prevention on 0.84.4").
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire, register } from "node:module";
import { homedir, tmpdir, userInfo } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { createRedaction } from "../shell-dialects/redaction.mjs";

register(new URL("../../scripts/ts-resolve-hook.mjs", import.meta.url).href);
const { buildPlaybackArtifact, runProcess, spawnIntact, startModelPlayback, writePiProviderExtension } =
  await import("../../packages/cli/test/harness-playback.ts");
const { withoutCredentials } = await import("../../scripts/drive-capture-session.mjs");
const { piHarness } = await import("../../packages/adapter-pi/src/harness.ts");
const { piAdapter } = await import("../../packages/adapter-pi/src/index.ts");
const repo = fileURLToPath(new URL("../../", import.meta.url));
const executable = process.env.HKN_PI_BINARY ?? "pi";
const out = resolve(process.env.HKN_PI_SESSION_OUTPUT ?? join(repo, ".capture/pi/captured-sessions", process.platform));

const bash = (command) => ({ kind: "tool", toolName: "bash", arguments: { command } });
const SMALL_COMPACTION = { compaction: { keepRecentTokens: 1 } };

/** The reason Pi playback's prevent-stop-once hook gives (harness-playback.ts). */
const PLAYBACK_STOP_REASON = "stop prevented once by harness playback";
/**
 * How long a stop-prevent session watches for a continuation once the first
 * run settles. probe-abort-prevent measured 0 to 10 ms from that settle to the
 * continuation's agent_start on 0.84.4, 1.3.0 and 1.8.0 (Windows).
 */
const WATCH_MS = 8000;
const STOP_PREVENT = {
  hook: ["prevent-stop-once"],
  marker: PLAYBACK_STOP_REASON,
  named: true,
  turns: [
    { kind: "text", text: "FIRST_REPLY" },
    { kind: "text", text: "CONTINUED_REPLY" },
  ],
  prompt: "Reply once, then stop.",
};

/**
 * `rpc: "compact"` sessions send one prompt, wait for it to settle, then issue
 * `compact`; `rpc: "watch"` sessions send one prompt and watch after it
 * settles; `tui` sessions type one prompt into the interactive TUI and watch
 * after it settles; print sessions run one `-p` prompt. A summary turn follows
 * when pi compacts.
 */
const SESSIONS = {
  // Lifecycle and the bash pair in an isolated project (no skills, no context files).
  basic: {
    turns: [bash("echo hooknostic-original"), { kind: "text", text: "BASIC_REPLY" }],
    prompt: "Run the probe command once, then reply.",
  },
  // The Windows PowerShell tool, forced as the only tool.
  powershell: {
    platforms: ["win32"],
    tools: "powershell",
    turns: [
      { kind: "tool", toolName: "powershell", arguments: { command: "Write-Output hooknostic-original" } },
      { kind: "text", text: "POWERSHELL_REPLY" },
    ],
    prompt: "Run the probe command once, then reply.",
  },
  // A project context file and a project skill reach before_agent_start; the
  // bash command fails with exit 7.
  populated: {
    skills: true,
    setup(project) {
      writeFileSync(join(project, "AGENTS.md"), "# Probe project\n\nContext file for the hooknostic capture probe.\n");
      mkdirSync(join(project, ".pi/skills/probe-skill"), { recursive: true });
      writeFileSync(
        join(project, ".pi/skills/probe-skill/SKILL.md"),
        "---\nname: probe-skill\ndescription: Probe skill for the hooknostic capture session.\n---\n\nProbe skill body.\n",
      );
    },
    turns: [bash("echo hooknostic-error; exit 7"), { kind: "text", text: "POPULATED_REPLY" }],
    prompt: "Run the failing probe command once, then reply.",
  },
  // RPC `compact` after one tool exchange: session_before_compact, session_compact.
  "compact-run": {
    rpc: "compact",
    settings: SMALL_COMPACTION,
    turns: [
      bash("echo hooknostic-compact-probe"),
      { kind: "text", text: "BEFORE_COMPACT_REPLY" },
      { kind: "text", text: "## Summary\nThe user asked for one probe command; it ran and the agent replied." },
    ],
    prompt: "Run the probe command once, then reply.",
  },
  // The tee's compact-cancel probe: ctx.compact() at agent_end, {cancel: true}
  // at session_before_compact, then session_compact_failed.
  "compact-cancel": {
    probe: "compact-cancel",
    settings: SMALL_COMPACTION,
    turns: [bash("echo hooknostic-compact-probe"), { kind: "text", text: "BEFORE_COMPACT_REPLY" }],
    prompt: "Run the probe command once, then reply.",
  },
  // The tee's prevent-stop probe: sendMessage({triggerTurn: true}) from
  // agent_settled starts a continuation run.
  continuation: {
    probe: "prevent-stop",
    marker: "prevent-stop-injected hooknostic-marker",
    turns: [
      { kind: "text", text: "FIRST_REPLY" },
      { kind: "text", text: "CONTINUED_REPLY" },
    ],
    prompt: "Reply once, then stop.",
  },
  "stop-prevent-print": STOP_PREVENT,
  "stop-prevent-rpc": { ...STOP_PREVENT, rpc: "watch" },
  "stop-prevent-tui": { ...STOP_PREVENT, tui: true },
};

const argv = process.argv.slice(2);
const runsAt = argv.indexOf("--runs");
const runs = runsAt === -1 ? 1 : Number(argv[runsAt + 1]);
if (!Number.isInteger(runs) || runs < 1) throw new Error("--runs takes a positive integer");
const writeEvidence = argv.includes("--evidence");
const named = argv.filter((value, index) => !value.startsWith("--") && argv[index - 1] !== "--runs");
for (const label of named) if (!(label in SESSIONS)) throw new Error("Unknown session: " + label);
const selected = Object.entries(SESSIONS).filter(([label, config]) =>
  named.length > 0 ? named.includes(label) : config.named !== true,
);
const stopPreventLabels = selected.filter(([, config]) => config.hook !== undefined).map(([label]) => label);
if (writeEvidence && stopPreventLabels.length === 0) throw new Error("--evidence needs a stop-prevent-* session");

const git = (args) => execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
/** HEAD, once the working tree's extension sources are shown to equal it. */
function cleanRevision() {
  const sources = [":(glob)packages/*/src/**", ":(exclude,glob)**/*.test.ts"];
  const differing = [
    git(["diff", "--name-only", "HEAD", "--", ...sources]),
    git(["ls-files", "--others", "--exclude-standard", "--", ...sources]),
  ].filter(Boolean);
  if (differing.length > 0) throw new Error(`Extension sources differ from HEAD:\n${differing.join("\n")}`);
  return git(["rev-parse", "--short", "HEAD"]);
}
const revision = writeEvidence ? cleanRevision() : undefined;

/**
 * `pi --version`, isolated as a session is. Before it prints, pi 0.84.4 reads
 * global settings from its agent directory and project settings from its
 * working folder, and runs its install cleanup (installed `dist/main.js`,
 * schema-derived). So it gets its own disposable home, agent directory, and
 * project with a repository boundary, no inherited `PI_*` variable (the managed
 * install cleanup acts only when PI_MANAGED_INSTALL_ROOT is set), and no
 * network. A disposable working folder also keeps cross-spawn from finding a
 * `pi` in the checkout (.capture/README.md). The Windows quarantine cleanup
 * acts on the running install's own node_modules, which only a scratch install
 * (HKN_PI_BINARY, README) keeps away from the global one.
 */
async function detectVersion() {
  const root = mkdtempSync(join(tmpdir(), "hkn-pi-sessions-version-"));
  try {
    const project = join(root, "project");
    for (const path of [join(root, "agent"), join(project, ".git"), join(project, ".pi")])
      mkdirSync(path, { recursive: true });
    writeFileSync(join(project, ".pi/settings.json"), "{}");
    const env = { ...isolatedEnvironment(root), PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1" };
    const detected = await runProcess(executable, ["--version"], { cwd: project, env, timeoutMs: 60000 });
    if (detected.code !== 0) throw new Error(`pi --version exited ${detected.code}: ${detected.stderr}`);
    return detected.stdout.trim();
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

mkdirSync(out, { recursive: true });
const version = await detectVersion();
const expected = process.env.HKN_PI_EXPECTED_VERSION ?? piHarness.referenceVersion;
if (version !== expected) throw new Error(`Expected build ${expected}, found ${version}`);
const evidencePath = join(repo, ".capture/pi/stop-prevent-evidence", `${version}.json`);
if (writeEvidence && existsSync(evidencePath)) throw new Error(`Refusing to replace ${evidencePath}`);
const metadata = {
  version,
  platform: process.platform,
  date: new Date().toISOString(),
  account: userInfo().username,
  home: homedir(),
};
writeFileSync(join(out, "metadata.json"), JSON.stringify(metadata, null, 2) + "\n");

/**
 * The generated extension, built once for the detected build (so the shim
 * carries that line's profile), and copied into each hook session's project.
 */
let template;
async function generatedExtension() {
  if (template !== undefined) return template;
  const root = mkdtempSync(join(tmpdir(), "hkn-pi-sessions-template-"));
  const build = await buildPlaybackArtifact(piAdapter(), join(root, "project"), { version });
  const hash = createHash("sha256");
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const child = join(dir, entry.name);
      if (entry.isDirectory()) walk(child);
      else hash.update(entry.name).update(readFileSync(child));
    }
  };
  walk(join(build.artifactDir, ".pi", "extensions"));
  template = { root, artifactDir: build.artifactDir, sha256: hash.digest("hex") };
  return template;
}

/** An environment with no inherited Pi or capture variable: the session sets its own. */
function isolatedEnvironment(root) {
  const env = withoutCredentials();
  for (const name of Object.keys(env)) if (/^(?:PI_|HKN_|HOOKNOSTIC_)/i.test(name)) delete env[name];
  return { ...env, HOME: root, USERPROFILE: root, PI_CODING_AGENT_DIR: join(root, "agent") };
}

const lines = (path) =>
  existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];

async function until(predicate, label, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = predicate();
    if (value) return value;
    await delay(25);
  }
  throw new Error(`Timed out: ${label}`);
}

async function runRpc(args, options) {
  const child = spawnIntact(executable, ["--mode", "rpc", ...args], { ...options, stdio: ["pipe", "pipe", "pipe"] });
  const rows = [];
  const times = [];
  const state = { stderr: "", closed: false, code: null };
  let pending = "";
  child.stdout.on("data", (data) => {
    pending += data;
    const lines = pending.split("\n");
    pending = lines.pop();
    for (const line of lines.filter(Boolean)) {
      rows.push(JSON.parse(line));
      times.push(Date.now());
    }
  });
  child.stderr.on("data", (data) => (state.stderr += data));
  child.on("close", (code) => Object.assign(state, { code, closed: true }));
  const waitFor = async (predicate, label) => {
    const deadline = Date.now() + 60000;
    while (Date.now() < deadline) {
      const hit = rows.find(predicate);
      if (hit) return hit;
      if (state.closed) throw new Error(`${label}: Pi exited ${state.code}: ${state.stderr}`);
      await delay(25);
    }
    throw new Error(`Timed out: ${label}; ${state.stderr}`);
  };
  let id = 0;
  const command = async (type, extra = {}) => {
    const n = String(++id);
    child.stdin.write(JSON.stringify({ id: n, type, ...extra }) + "\n");
    const response = await waitFor((row) => row.type === "response" && row.id === n, type);
    if (!response.success) throw new Error(`${type}: ${response.error}`);
    return response.data;
  };
  await command("prompt", { message: options.prompt });
  await waitFor((row) => row.type === "agent_settled", "settled");
  if (options.after === "compact") await command("compact");
  else await delay(WATCH_MS);
  // What the RPC stream showed: agent runs, and how long after the first
  // settle the next run started, if one did.
  const settled = rows.findIndex((row) => row.type === "agent_settled");
  const next = rows.findIndex((row, index) => index > settled && row.type === "agent_start");
  const stream = {
    agentStarts: rows.filter((row) => row.type === "agent_start").length,
    agentSettles: rows.filter((row) => row.type === "agent_settled").length,
    ...(next === -1 ? {} : { continuationAfterMs: times[next] - times[settled] }),
  };
  child.stdin.end();
  const deadline = Date.now() + 5000;
  while (!state.closed && Date.now() < deadline) await delay(25);
  if (!state.closed) child.kill();
  return { code: state.code, stdout: "", stderr: state.stderr, stream };
}

/**
 * The interactive TUI under node-pty: type the prompt once the session has
 * started, wait for the run to settle, watch, then end the process tree. The
 * exit code is the kill's, so it is not recorded.
 */
async function runTui(args, options) {
  const pty = createRequire(join(repo, "packages/cli/package.json"))("node-pty");
  const spawnOptions = { name: "xterm-256color", cols: 120, rows: 40, cwd: options.cwd, env: options.env };
  // A bare name or an npm .cmd shim needs cmd.exe to resolve it, as cross-spawn
  // does for print and RPC sessions.
  const child =
    process.platform === "win32" && !/\.exe$/i.test(executable)
      ? pty.spawn(process.env.ComSpec ?? "cmd.exe", ["/d", "/c", executable, ...args], spawnOptions)
      : pty.spawn(executable, args, spawnOptions);
  let stderr = "";
  child.onData(() => {});
  try {
    await until(() => lines(join(options.capture, "session_start.jsonl")).length > 0, "tui session_start");
    await delay(1500);
    child.write(options.prompt);
    await delay(300);
    child.write("\r");
    await until(() => lines(join(options.capture, "agent_settled.jsonl")).length > 0, "tui settled");
    await delay(WATCH_MS);
  } catch (error) {
    stderr = String(error);
  } finally {
    if (process.platform === "win32" && child.pid) {
      await runProcess("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
        cwd: tmpdir(),
        env: withoutCredentials(),
        timeoutMs: 5000,
      }).catch(() => {});
    }
    try {
      child.kill();
    } catch {}
    await delay(500);
  }
  if (stderr !== "") throw new Error(stderr);
  return { code: 0, stdout: "", stderr: "" };
}

/** Whether `text` appears anywhere in a model request's body. */
const carries = (request, text) => JSON.stringify(request).includes(text);
/** The roles of a chat request's messages whose content holds `text`. */
const rolesCarrying = (request, text) =>
  (Array.isArray(request?.messages) ? request.messages : [])
    .filter((message) => JSON.stringify(message.content ?? "").includes(text))
    .map((message) => message.role);
const isAgentTurn = (request) => Array.isArray(request?.tools) && request.tools.length > 0;
/** The tee's `event` records whose message holds `text`, by role. */
const messagesCarrying = (capture, event, text) =>
  lines(join(capture, `${event}.jsonl`))
    .map((row) => row.payload.event.message)
    .filter((message) => JSON.stringify(message?.content ?? "").includes(text))
    .map((message) => message.role);
/** This machine's calendar date, as the session's records give it. */
const localDate = (date) =>
  [date.getFullYear(), date.getMonth() + 1, date.getDate()].map((part) => String(part).padStart(2, "0")).join("-");

const records = {};
for (const [label, config] of selected) {
  if (config.platforms && !config.platforms.includes(process.platform)) continue;
  for (let run = 1; run <= runs; run++) {
    const root = mkdtempSync(join(tmpdir(), "hkn-pi-sessions-"));
    try {
      const project = join(root, "project");
      const capture = join(root, "captured");
      const extension = config.hook === undefined ? undefined : await generatedExtension();
      if (extension !== undefined) cpSync(extension.artifactDir, project, { recursive: true });
      const tracePath = join(project, "hook-trace.jsonl");
      rmSync(tracePath, { force: true });
      for (const path of [project, capture, join(root, "agent"), join(project, ".git"), join(project, ".pi")])
        mkdirSync(path, { recursive: true });
      const settingsPath = join(project, ".pi/settings.json");
      const existing = existsSync(settingsPath) ? JSON.parse(readFileSync(settingsPath, "utf8")) : {};
      writeFileSync(settingsPath, JSON.stringify({ ...existing, ...config.settings }));
      cpSync(join(repo, ".capture/pi/hooknostic-capture.ts"), join(project, "capture.ts"));
      config.setup?.(project);
      const env = {
        ...isolatedEnvironment(root),
        HKN_CAPTURE_DIR: capture,
        HKN_PI_PROBE: config.probe ?? "tee",
        // A hook session also keeps pi off the network, so the loopback model
        // is its only traffic (both variables are read by 0.84.4 and 1.x).
        ...(config.hook === undefined
          ? {}
          : {
              HOOKNOSTIC_PLAYBACK_TRACE: tracePath,
              HOOKNOSTIC_PLAYBACK_EFFECTS: config.hook.join(","),
              PI_OFFLINE: "1",
              PI_SKIP_VERSION_CHECK: "1",
            }),
      };
      const server = await startModelPlayback("openai-chat", "rewrite", config.turns);
      let result;
      try {
        const provider = await writePiProviderExtension(project, server.baseUrl);
        const args = [
          "--provider",
          "hooknostic-playback",
          "--model",
          "hooknostic-playback",
          "-e",
          provider,
          "-e",
          join(project, "capture.ts"),
          ...(config.skills ? [] : ["--no-skills"]),
          ...(config.tools ? ["--tools", config.tools] : []),
          "--approve",
        ];
        result = config.rpc
          ? await runRpc(args, { cwd: project, env, prompt: config.prompt, after: config.rpc })
          : config.tui
            ? await runTui(args, { cwd: project, env, prompt: config.prompt, capture })
            : await runProcess(executable, [...args, "--no-session", "-p", config.prompt], {
                cwd: project,
                env,
                timeoutMs: 60000,
              });
      } finally {
        await server.close();
      }
      const target = join(out, runs === 1 ? label : `${label}-${run}`);
      rmSync(target, { recursive: true, force: true });
      mkdirSync(target, { recursive: true });
      cpSync(capture, join(target, "events"), { recursive: true });
      const events = Object.fromEntries(
        readdirSync(capture).map((file) => [
          file.replace(/\.jsonl$/, ""),
          readFileSync(join(capture, file), "utf8").trim().split("\n").filter(Boolean).length,
        ]),
      );
      const surface = config.rpc ? "rpc" : config.tui ? "tui" : "print";
      const observation = {
        label,
        version,
        date: new Date().toISOString(),
        surface,
        ...(config.tui ? {} : { exitCode: result.code }),
        modelRequests: server.requests.length,
        ...(config.marker === undefined
          ? {}
          : {
              marker: config.marker,
              requests: server.requests.map((request) => ({
                agentTurn: isAgentTurn(request),
                carriesMarker: carries(request, config.marker),
                markerRoles: rolesCarrying(request, config.marker),
              })),
              // The posted message as pi handled it: message_start when pi
              // took it, message_end once its run went on.
              markerMessages: {
                started: messagesCarrying(capture, "message_start", config.marker),
                ended: messagesCarrying(capture, "message_end", config.marker),
              },
            }),
        ...(config.hook === undefined
          ? {}
          : {
              extensionSha256: extension.sha256,
              turnStopDispatches: lines(tracePath).filter((entry) => entry.event === "turn.stop").length,
            }),
        ...(surface === "print" ? { printed: result.stdout.trim().slice(0, 200) } : {}),
        ...(result.stream === undefined ? {} : { rpcStream: result.stream }),
        ...(surface === "print" || result.stderr === "" ? {} : { stderr: result.stderr.slice(0, 500) }),
        events,
      };
      writeFileSync(join(target, "observation.json"), JSON.stringify(observation, null, 2) + "\n");
      console.log(
        JSON.stringify({
          label,
          run,
          exitCode: observation.exitCode,
          modelRequests: server.requests.length,
          ...(observation.requests === undefined
            ? {}
            : { carriesMarker: observation.requests.map((request) => request.carriesMarker) }),
          ...(observation.turnStopDispatches === undefined ? {} : { turnStopDispatches: observation.turnStopDispatches }),
          ...(observation.printed === undefined ? {} : { printed: observation.printed }),
        }),
      );
      if (!config.tui && result.code !== 0) throw new Error(`${label}: Pi exited ${result.code}: ${result.stderr}`);
      if (config.hook !== undefined) (records[label] ??= []).push(observation);
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  }
}
if (template !== undefined) rmSync(template.root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });

if (writeEvidence) {
  const redaction = createRedaction(metadata.account);
  redaction.recordCapture(metadata);
  const digests = new Set(Object.values(records).flatMap((list) => list.map((record) => record.extensionSha256)));
  if (digests.size !== 1) throw new Error(`The sessions ran ${digests.size} different extensions`);
  const summary = {
    probe: "probe-sessions stop-prevent",
    version,
    platform: process.platform,
    date: localDate(new Date(metadata.date)),
    revision,
    extensionSha256: [...digests][0],
    hook: `Pi playback's turn.stop hook (prevent-stop-once): preventStop("${PLAYBACK_STOP_REASON}") on the session's first stop`,
    watchMs: WATCH_MS,
    sessions: Object.fromEntries(
      Object.entries(records).map(([label, list]) => [
        label,
        list.map(({ label: _label, version: _version, extensionSha256: _digest, marker: _marker, ...record }) => record),
      ]),
    ),
  };
  mkdirSync(join(repo, ".capture/pi/stop-prevent-evidence"), { recursive: true });
  writeFileSync(evidencePath, redaction.published(JSON.stringify(redaction.redact(summary), null, 2) + "\n"));
  console.log(`wrote ${evidencePath}`);
}
// node-pty can keep the event loop alive after the TUI session.
process.exit(0);
