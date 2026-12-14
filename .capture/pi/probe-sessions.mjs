// Model-free Pi sessions for the lifecycle, shell, error, compaction, and
// continuation payloads the feature and completion probes do not produce.
// Each session uses a disposable home, agent directory, and project with a
// repository boundary, the scripted loopback model, and the passive tee (or
// one of its probe modes). Raw JSONL stays in ignored captured-sessions/.
// Run with Node's type stripping, after `pnpm run bundle`:
//   node --experimental-strip-types .capture/pi/probe-sessions.mjs [--scratch <dir>] [session...] [--runs <n>] [--evidence]
// With `--scratch <dir>` every case, the version check, the git check, and
// the generated extension's build run in a new folder of their own under it,
// and are left there; without it, in temporary folders that are removed. Every
// child starts in such a folder with isolatedPiEnvironment, no secret
// (withoutSecrets), and nothing inherited from the PI_*, HKN_*, HOOKNOSTIC_*,
// GIT_* or NODE_* families; the evidence check reads no git configuration of
// the checkout's (checkoutState) and writes nothing; the bundler loads from
// the template's folder; the TUI's PTY
// lives in the shared PTY host (scripts/pty-host.mjs); and the runner refuses a home or state location
// outside that folder once links are resolved (probe-sessions-runner.mjs,
// .capture/README.md).
//
// The stop-prevent-* sessions run only when named. Each loads the generated
// extension as project delivery, built for the build under test with Pi
// playback's turn.stop hook, which prevents the first stop of a session
// (prevent-stop-once). The run it stops finished normally. Each session asks
// whether pi continues: does the hook's reason reach a later model request?
// One session per surface: print mode, RPC, and the interactive TUI under
// node-pty. They need `--scratch`. `--runs <n>` repeats each named session. `--evidence` records a
// build that has no record yet: it writes their redacted summary to
// stop-prevent-evidence/<version>.json, refuses while that file exists, and
// refuses a working tree where anything that decides the hook, the extension or
// the observation differs from HEAD (EVIDENCE_SOURCES, the built dist folders,
// and every file the run loaded: evidenceRevision). A session whose pi exits
// before the runner's teardown, or a print session whose exit is not the
// orderly one, fails and records nothing.
//
// `HKN_PI_BINARY` names a scratch install under `HKN_PI_SCRATCH_ROOT`
// (isolated-pi.mjs): every pi start, `--version` included, clears a quarantine
// folder in its own install's node_modules on Windows.
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { homedir, userInfo } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { MessageChannel, receiveMessageOnPort } from "node:worker_threads";

import { createRedaction } from "../shell-dialects/redaction.mjs";

register(new URL("../../scripts/ts-resolve-hook.mjs", import.meta.url).href);
// Every module resolved from here on, for --evidence's coverage check
// (load-recorder.mjs). Registered after the TypeScript hook, so it sees the
// URL that hook resolves to.
const { port1: loadPort, port2: recorderPort } = new MessageChannel();
register(new URL("./load-recorder.mjs", import.meta.url).href, {
  data: { port: recorderPort },
  transferList: [recorderPort],
});
const recordedUrls = new Set();
/** The files this process has loaded since the recorder was registered. */
function loadedFiles() {
  for (let entry = receiveMessageOnPort(loadPort); entry !== undefined; entry = receiveMessageOnPort(loadPort)) {
    recordedUrls.add(entry.message);
  }
  return [...recordedUrls].filter((url) => url.startsWith("file:")).map((url) => fileURLToPath(url));
}
const repo = fileURLToPath(new URL("../../", import.meta.url));
// A scratch install only, every pi started without inherited PI_* variables
// and with a disposable home (isolated-pi.mjs). Neither module loads the
// bundler: harness-playback.ts and the adapter load below, once the runner
// knows its scratch folder.
const { caseRoot, removeCaseRoot, scratchPiBinary } = await import("./isolated-pi.mjs");
const {
  assertInside,
  bundledModules,
  checkoutState,
  childEnvironment,
  distPackages,
  EVIDENCE_SOURCES,
  loadInFolder,
  observePty,
  parseSessionArguments,
  piVersion,
  printModeExitProblem,
  recordedLoads,
  strayManifests,
  runnerBaseEnvironment,
  sessionEnvironment,
  startPty,
  stopPty,
  uncoveredLoads,
  verifyDist,
  withProcessEnvironment,
  writeNewRecord,
} = await import("./probe-sessions-runner.mjs");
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

// `--scratch` and `--runs` and their operands are taken out before any
// argument names a session (probe-sessions-runner.mjs).
const { scratch, runs, evidence: writeEvidence, selected } = parseSessionArguments(process.argv.slice(2), SESSIONS);
const pi = scratchPiBinary();
/**
 * No credential, credential-shaped name or enclosing Claude session's name,
 * and no inherited PI_*, HKN_*, HOOKNOSTIC_* or GIT_* name, reaches any child
 * (runnerBaseEnvironment: the shared names in scripts/environment-names.mjs).
 */
const baseEnv = runnerBaseEnvironment(process.env);

/** A child's case folder, with its environment checked against the boundary before it starts. */
function childRoot(label, prefix) {
  const root = caseRoot(scratch, prefix, label);
  const env = childEnvironment(baseEnv, root);
  assertInside(scratch ?? root, env, [root]);
  return { root, env };
}

// The generated extension's build starts esbuild's service, in the folder the
// runner was in when esbuild loaded (loadInFolder). So a run that builds it
// loads the bundler from the template's own scratch folder.
const builds = selected.some(([, config]) => config.hook !== undefined);
const templateRoot = builds ? childRoot("template", "hkn-pi-sessions-template-") : undefined;
const loadModules = async () => ({
  ...(await import("../../packages/cli/test/harness-playback.ts")),
  ...(await import("../../packages/adapter-pi/src/harness.ts")),
  ...(await import("../../packages/adapter-pi/src/index.ts")),
});
const { buildPlaybackArtifact, runProcess, spawnIntact, startModelPlayback, writePiProviderExtension, piHarness, piAdapter } =
  templateRoot === undefined ? await loadModules() : await loadInFolder(templateRoot.root, loadModules);

/**
 * The revision `--evidence` records, once the checkout is shown to be what it
 * names. Run after the extension is built, so everything that went into it has
 * been loaded:
 * - every EVIDENCE_SOURCES file equals HEAD (checkoutState, which reads no git
 *   configuration of the checkout's);
 * - every package dist folder the process loaded or the bundle contains is
 *   what its sources build to (verifyDist; git cannot say, dist is untracked);
 * - every file the process loaded since the recorder was registered, and every
 *   module the bundle names, is covered by one of those, node_modules (pinned
 *   by pnpm-lock.yaml) or the scratch folder (uncoveredLoads). The runner's
 *   own static imports load before the recorder; EVIDENCE_SOURCES names them.
 */
function evidenceRevision() {
  const { root } = childRoot("evidence", "hkn-pi-sessions-evidence-");
  try {
    const { revision, differing } = checkoutState(repo, EVIDENCE_SOURCES, { root, baseEnv });
    if (differing.length > 0) throw new Error(`Evidence sources differ from HEAD:\n${differing.join("\n")}`);
    // esbuild's own input list (its metafile), not the bundle's path comments.
    const bundled = bundledModules(template);
    const files = [...recordedLoads(repo, loadedFiles()), ...bundled];
    // Files the build reads with fs rather than import or bundle, such as a
    // package.json or Plug'n'Play manifest above the scratch folder.
    const stray = strayManifests(repo, scratch);
    if (stray.length > 0) throw new Error(`Manifests outside the checked sources would shape the build:\n${stray.join("\n")}`);
    const dists = distPackages(repo, files);
    for (const name of dists) {
      const stale = verifyDist(repo, name, { root, baseEnv });
      if (stale.length > 0) {
        throw new Error(`packages/${name}/dist is not what its sources build to (run pnpm run bundle):\n${stale.join("\n")}`);
      }
    }
    const uncovered = uncoveredLoads(repo, files, { root: scratch, verifiedDists: dists });
    if (uncovered.length > 0) {
      throw new Error(`The run loaded files the evidence check does not cover:\n${uncovered.join("\n")}`);
    }
    return revision;
  } finally {
    removeCaseRoot(scratch, root, { maxRetries: 10, retryDelay: 200 });
  }
}

mkdirSync(out, { recursive: true });
// `--version` in its own case folder, in the environment a session gets
// (piVersion): pi reads settings and runs install cleanup before it prints.
const version = (() => {
  const { root } = childRoot("version", "hkn-pi-sessions-version-");
  try {
    return piVersion(pi, { root, baseEnv });
  } finally {
    removeCaseRoot(scratch, root, { maxRetries: 10, retryDelay: 200 });
  }
})();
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
  const { root, env } = templateRoot;
  // The bundler starts esbuild's service with the process environment.
  const build = await withProcessEnvironment(env, () =>
    buildPlaybackArtifact(piAdapter(), join(root, "project"), { version }),
  );
  const hash = createHash("sha256");
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const child = join(dir, entry.name);
      if (entry.isDirectory()) walk(child);
      else hash.update(entry.name).update(readFileSync(child));
    }
  };
  walk(join(build.artifactDir, ".pi", "extensions"));
  template = { root, artifactDir: build.artifactDir, sha256: hash.digest("hex"), bundleInputs: build.bundleInputs };
  return template;
}

// --evidence checks the checkout before any session runs, against everything
// the extension's build loaded.
if (writeEvidence) await generatedExtension();
const revision = writeEvidence ? evidenceRevision() : undefined;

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
  const child = spawnIntact(pi.command, [...pi.args, "--mode", "rpc", ...args], {
    ...options,
    stdio: ["pipe", "pipe", "pipe"],
  });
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
  child.on("close", (code, signal) => Object.assign(state, { code, signal, closed: true }));
  // pi in RPC mode runs until the runner closes its stdin: an exit before that
  // is a crash, never an observation, so it fails the session.
  const exitedEarly = (label) =>
    new Error(
      `${label}: pi exited during the observation (exit code ${state.code ?? "none"}, signal ${state.signal ?? "none"}); nothing was recorded: ${state.stderr}`,
    );
  const waitFor = async (predicate, label) => {
    const deadline = Date.now() + 60000;
    while (Date.now() < deadline) {
      const hit = rows.find(predicate);
      if (hit) return hit;
      if (state.closed) throw exitedEarly(label);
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
  else {
    const end = Date.now() + WATCH_MS;
    while (Date.now() < end) {
      if (state.closed) throw exitedEarly("watch");
      await delay(Math.min(100, end - Date.now()));
    }
  }
  if (state.closed) throw exitedEarly("watch");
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
 * The interactive TUI under node-pty, run in the project from the shared PTY
 * host started in the case folder with the session's environment (startPty,
 * scripts/pty-host.mjs), so the console host and node-pty's teardown helper
 * start there too: type the prompt
 * once the session has started, wait for the run to settle, watch, then kill.
 * The exit code is the kill's, so it is not recorded. pi must stay up until
 * that kill: an exit before it, at any point in the session, fails the session
 * with its exit code and signal (observePty), so a crash after the first
 * settle cannot be recorded as "no continuation".
 */
async function runTui(args, options) {
  // Both folders are checked against this case's own root before the host starts.
  const child = startPty(pi.command, [...pi.args, ...args], {
    cwd: options.cwd,
    env: options.env,
    hostCwd: options.root,
    root: options.root,
  });
  let stderr = "";
  /** `delay(ms)` that fails as soon as the PTY's process has exited. */
  const watch = async (ms, check) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      check();
      await delay(Math.min(100, end - Date.now()));
    }
  };
  try {
    await child.ready;
    await observePty(child, async (check) => {
      // The tee recorded `file`; check() first, so an exit fails the wait.
      const recorded = (file) => () => (check(), lines(join(options.capture, file)).length > 0);
      await until(recorded("session_start.jsonl"), "tui session_start");
      await watch(1500, check);
      child.write(options.prompt);
      await watch(300, check);
      child.write("\r");
      await until(recorded("agent_settled.jsonl"), "tui settled");
      await watch(WATCH_MS, check);
    });
  } catch (error) {
    stderr = String(error);
  } finally {
    // node-pty's kill, in the host: on Windows it forks its console-list
    // helper there, with the host's environment and folder. Only the host's
    // report of pi's exit confirms it; without one, pi's own tree is ended by
    // its pid (taskkill isolated too), and the session fails if pi is still
    // running after that (stopPty). A pi that never started is not killed.
    try {
      const stopped = await stopPty(child, {
        killTree: async (pid) => {
          if (process.platform === "win32") {
            await runProcess("taskkill", ["/pid", String(pid), "/T", "/F"], {
              cwd: options.root,
              env: childEnvironment(baseEnv, options.root),
              timeoutMs: 5000,
            }).catch(() => {});
          } else {
            // The PTY's program leads its own process group.
            for (const target of [-pid, pid]) {
              try {
                process.kill(target, "SIGKILL");
                break;
              } catch {}
            }
          }
        },
      });
      if (!stopped.confirmed && stopped.pid !== undefined)
        console.error(`tui: pi's exit was not reported after the kill; its tree was ended and pid ${stopped.pid} is gone`);
    } catch (error) {
      stderr = stderr === "" ? String(error) : `${stderr}\n${String(error)}`;
    }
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
    const root = caseRoot(scratch, "hkn-pi-sessions-", runs === 1 ? label : `${label}-${run}`);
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
      // Every name the session sets goes through `set`, so no inherited
      // spelling of one sits beside it; isolatedPiEnvironment also keeps pi
      // offline, so the loopback model is its only traffic (.capture/README.md).
      const env = sessionEnvironment(baseEnv, root, {
        HKN_CAPTURE_DIR: capture,
        HKN_PI_PROBE: config.probe ?? "tee",
        ...(config.hook === undefined
          ? {}
          : { HOOKNOSTIC_PLAYBACK_TRACE: tracePath, HOOKNOSTIC_PLAYBACK_EFFECTS: config.hook.join(",") }),
      });
      // Against this case's own root, not the whole --scratch folder: a
      // project that leads into another case's folder is refused.
      assertInside(root, env, [project]);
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
            ? await runTui(args, { cwd: project, env, prompt: config.prompt, capture, root })
            : await runProcess(pi.command, [...pi.args, ...args, "--no-session", "-p", config.prompt], {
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
      // In print mode the exit is the observation: only the orderly one counts.
      if (surface === "print" && config.hook !== undefined) {
        // Whichever reply the loopback served last: one request and the first
        // reply, or two and the continuation's, are both orderly outcomes.
        const problem = printModeExitProblem(result, { turns: config.turns, served: server.turnCount, events });
        if (problem !== undefined) throw new Error(`${label}: ${problem}; nothing was recorded: ${result.stderr}`);
      }
      if (config.hook !== undefined) (records[label] ??= []).push(observation);
    } finally {
      removeCaseRoot(scratch, root, { maxRetries: 10, retryDelay: 200 });
    }
  }
}
if (template !== undefined) removeCaseRoot(scratch, template.root, { maxRetries: 10, retryDelay: 200 });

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
  // Whole or not at all, and never over an existing record.
  writeNewRecord(evidencePath, redaction.published(JSON.stringify(redaction.redact(summary), null, 2) + "\n"));
  console.log(`wrote ${evidencePath}`);
}
// node-pty can keep the event loop alive after the TUI session.
process.exit(0);
