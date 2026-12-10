#!/usr/bin/env node
// Drift-lane session driver (issue #1 plan §6): drive one real harness session
// with the committed tee-capture templates attached, then structurally compare
// the captured native payloads against committed fixtures via
// scripts/compare-capture-shapes.mjs.
//
//   node --experimental-strip-types scripts/drive-capture-session.mjs \
//     <claude|codex|opencode|pi> [--transport playback|llm] [--scratch <dir>]
//     [--pi-tool powershell]  # alternate-tool capture, not a baseline verdict
//
// Exit codes (propagated from the comparator):
//   0 clean            4 drift            5 inconclusive
//   2 usage/unknown harness               6 drive failure (harness crash,
//                                            empty capture, sidecar probe fail)
// The workflow treats 4 and 5 as reportable outcomes, never job failures.
// ADVISORY ONLY: this script never writes fixtures and never upgrades
// provenance — "clean" is a confidence note; drift routes humans to the
// harness-capture skill.
//
// Transports (review round 5):
// - playback (default, free): the loopback model server from
//   packages/cli/test/harness-playback.ts drives the model side. The harness
//   is real and its hook payloads are real native output; no secrets.
// - llm (paid, explicit dispatch only): same session shape, model side is the
//   owner's OpenAI-compatible endpoint; claude and codex reach it through a
//   LiteLLM sidecar (/v1/messages, /v1/responses, and /v1/chat/completions).
//   What only this adds: real model tool-call emission patterns through the
//   real provider path. Probe failure → exit 5, never a false verdict.
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { mkdtempSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  flattenCaptured,
  isEntrypoint,
  listCaptured,
  openCodeV2Drive,
  resetCaptureDir,
} from "./drive-capture-session-utils.mjs";
import { CREDENTIAL_NAMES, deleteNames, withoutNames } from "./environment-names.mjs";
import { harnessFixtureDirs } from "./harness-fixture-dirs.mjs";

const REPO = resolve(fileURLToPath(new URL("..", import.meta.url)));

// ---------------------------------------------------------------------------
// Workspace loader hooks: import unbuilt TS + shadow vitest so the driver can
// reuse startModelPlayback from packages/cli/test/harness-playback.ts without
// vitest (the hook lives in ts-resolve-hook.mjs, the stub in vitest-stub.mjs).
// ---------------------------------------------------------------------------

const hookUrl = new URL("ts-resolve-hook.mjs", import.meta.url).href;
register(hookUrl);

const {
  openCodePlaybackHomes,
  withoutOpenCodeHostConfig,
  prepareOpenCodePluginDependency,
  startModelPlayback,
  runProcess,
  writePiProviderExtension,
} = await import(pathToFileURL(join(REPO, "packages/cli/test/harness-playback.ts")).href);

const DRIVE_PROMPT = "Use the shell tool exactly once to print the word drift-probe, then stop.";
const DRIVE_TIMEOUT_MS = 120_000;

/**
 * Credential-scrubbed environment: the drive must never see model tokens. On
 * Windows every spelling goes, since a child reads an inherited
 * `Openai_Api_Key` as OPENAI_API_KEY.
 */
export function withoutCredentials() {
  return withoutNames(process.env, CREDENTIAL_NAMES);
}

/**
 * A drive session's environment: no credentials, and no inherited
 * HKN_CAPTURE_DIR. The driver owns its run, and the Claude, Codex and OpenCode
 * tees record beside themselves in the scratch folder, where it reads them; an
 * inherited value would move their records (.capture/README.md). Clearing
 * rather than setting it leaves a default session's environment as it was.
 *
 * `homes` names the drive's own homes, each set after any inherited spelling of
 * its name is cleared: a harness otherwise keeps its account state, sessions
 * included, in the home of the user running the drive.
 */
export function driveEnvironment(homes = {}, outer = undefined) {
  // Every home the drive does not name points into `outer`, its sentinel.
  const all = outer === undefined ? homes : { ...outerHomes(outer), ...homes };
  // Every spelling on Windows, whose names are case-insensitive: a child would
  // read `hkn_capture_dir` as HKN_CAPTURE_DIR, and an inherited
  // `claude_config_dir` could shadow the drive's own CLAUDE_CONFIG_DIR.
  return { ...deleteNames(withoutCredentials(), ["HKN_CAPTURE_DIR", ...Object.keys(all)]), ...all };
}

/**
 * The sentinel that stands in for the account during a drive: beside the
 * scratch folder, `<scratch>.outer-home`. A drive names its harness's own homes;
 * every other home (HOME, USERPROFILE, APPDATA, LOCALAPPDATA, each XDG home)
 * points in here, and a file the harness writes here fails the drive
 * (expectNoOuterWrites): without it, such a write lands in the account.
 */
export function outerHome(scratch) {
  return join(dirname(scratch), `${basename(scratch)}.outer-home`);
}

function outerHomes(outer, platform = process.platform) {
  const home = join(outer, "home");
  const homes = {
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(outer, "appdata"),
    LOCALAPPDATA: join(outer, "localappdata"),
    XDG_CONFIG_HOME: join(outer, "xdg-config"),
    XDG_DATA_HOME: join(outer, "xdg-data"),
    XDG_STATE_HOME: join(outer, "xdg-state"),
    XDG_CACHE_HOME: join(outer, "xdg-cache"),
  };
  for (const dir of Object.values(homes)) mkdirSync(dir, { recursive: true });
  return platform === "win32" ? { ...homes, HOMEDRIVE: home.slice(0, 2), HOMEPATH: home.slice(2) } : homes;
}

/** Every file under `root`, relative to it. */
function filesUnder(root) {
  if (!existsSync(root)) return [];
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => relative(root, join(entry.parentPath, entry.name)))
    .sort();
}

/**
 * Throws if `harness` wrote a file into the drive's sentinel (outerHome), that
 * is somewhere the account would have received it. A folder it only made, such
 * as the empty AppData\Roaming Codex and Copilot make in HOME, holds no state.
 */
export function expectNoOuterWrites(harness, outer) {
  const written = filesUnder(outer);
  if (written.length > 0) {
    throw new Error(`${harness} wrote outside its own homes, into ${outer}: ${written.slice(0, 10).join(", ")}`);
  }
}

/**
 * The sessions this run's own hooks reported: each session id, and the
 * transcript path where the harness names one, from the records its tee wrote
 * in `capturedDir`. Claude and Codex report `session_id` and
 * `transcript_path` (fixtures/claude/2.1, fixtures/codex/0.148), Copilot
 * `sessionId` (fixtures/copilot/1.0/session-start.input.json), and OpenCode's
 * plugin `input.sessionID` (fixtures/opencode). Copilot's tee keeps each
 * payload as a string in `input`.
 */
export function reportedSessions(capturedDir) {
  const sessions = [];
  if (!existsSync(capturedDir)) return sessions;
  for (const file of readdirSync(capturedDir).filter((name) => name.endsWith(".jsonl"))) {
    for (const line of readFileSync(join(capturedDir, file), "utf8").split("\n")) {
      if (line.trim() === "") continue;
      let payload;
      try {
        payload = JSON.parse(line);
        if (typeof payload.input === "string") payload = JSON.parse(payload.input);
      } catch {
        continue;
      }
      const id = payload.session_id ?? payload.sessionId ?? payload.input?.sessionID;
      if (typeof id !== "string" || id === "") continue;
      sessions.push({
        id,
        transcript: typeof payload.transcript_path === "string" ? payload.transcript_path : undefined,
      });
    }
  }
  return sessions;
}

const within = (dir, path) => {
  const inside = relative(dir, path);
  return inside !== "" && !inside.startsWith("..") && !isAbsolute(inside);
};
const nonEmptyFile = (path) => {
  try {
    const stat = statSync(path);
    return stat.isFile() && stat.size > 0;
  } catch {
    return false;
  }
};

/** The ids this run's hooks reported, or a throw: a run that reported none cannot be found anywhere. */
function reportedIds(harness, capturedDir) {
  const ids = [...new Set(reportedSessions(capturedDir).map((session) => session.id))];
  if (ids.length === 0) throw new Error(`${harness}'s hooks reported no session in ${capturedDir}`);
  return ids;
}

/**
 * Throws unless every transcript this run's hooks named is a non-empty file in
 * `home`, the drive's own: a transcript elsewhere went to another home, and an
 * earlier session's file there says nothing about this run.
 */
export function expectTranscriptsIn(harness, capturedDir, home) {
  reportedIds(harness, capturedDir);
  const transcripts = [
    ...new Set(
      reportedSessions(capturedDir)
        .map((session) => session.transcript)
        .filter(Boolean),
    ),
  ];
  if (transcripts.length === 0) throw new Error(`${harness}'s hooks named no transcript in ${capturedDir}`);
  for (const transcript of transcripts) {
    if (!within(home, resolve(transcript)) || !nonEmptyFile(transcript)) {
      throw new Error(`${harness} kept this run's transcript ${transcript} outside ${home}, or left it empty`);
    }
  }
}

/** Throws unless OpenCode's store at `store` holds a session row for every id this run's hooks reported. */
export async function expectOpenCodeSessionsIn(capturedDir, store) {
  const ids = reportedIds("OpenCode", capturedDir);
  if (!nonEmptyFile(store)) throw new Error(`OpenCode kept no session store at ${store}`);
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(store, { readOnly: true });
  try {
    // Whichever table keeps sessions: one with an `id` column holding the id.
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((row) => String(row.name))
      .filter((table) =>
        db.prepare(`SELECT 1 FROM pragma_table_info('${table.replaceAll("'", "''")}') WHERE name = 'id'`).get(),
      );
    for (const id of ids) {
      const found = tables.some((table) =>
        db.prepare(`SELECT 1 FROM "${table.replaceAll('"', '""')}" WHERE id = ?`).get(id),
      );
      if (!found) throw new Error(`OpenCode's store at ${store} holds no session ${id}, so this run kept it elsewhere`);
    }
  } finally {
    db.close();
  }
}

function tomlLiteral(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

// Tee template source per harness, mirroring .capture/ layout (plan §5).
const TEE_TEMPLATE_DIRS = {
  claude: ".capture/claude",
  codex: ".capture/codex-capture",
  opencode: ".capture/opencode-capture",
};

export function prepareScratch(repo, harness, scratchOverride) {
  const scratch = resolve(scratchOverride ?? join(mkdtempSync(join(tmpdir(), "hkn-drift-")), harness));
  if (harness === "pi") {
    // Copy only the passive tee, never ignored captures or user settings.
    mkdirSync(scratch, { recursive: true });
    // Stop Pi's project skill discovery before it reaches ancestor directories.
    mkdirSync(join(scratch, ".git"), { recursive: true });
    cpSync(join(repo, ".capture/pi/hooknostic-capture.ts"), join(scratch, "hooknostic-capture.ts"));
    rmSync(join(scratch, "captured"), { recursive: true, force: true });
    mkdirSync(join(scratch, "captured"), { recursive: true });
    return scratch;
  }
  if (harness === "copilot") {
    // Copilot loads repository hooks from the session's working directory and
    // gates them on folder trust. The tee writes to an absolute capture path so
    // no project-directory variable is needed in a hook argument (Copilot
    // expands none there).
    mkdirSync(join(scratch, ".github", "hooks"), { recursive: true });
    resetCaptureDir(join(scratch, "captured"));
    mkdirSync(join(scratch, ".copilot-home"), { recursive: true });
    cpSync(join(repo, ".capture/copilot/tee.mjs"), join(scratch, "capture-tee.mjs"));
    const tee = (event) => ({
      type: "command",
      exec: "node",
      args: [join(scratch, "capture-tee.mjs"), join(scratch, "captured"), event, "", "0"],
      timeoutSec: 30,
    });
    writeFileSync(
      join(scratch, ".github", "hooks", "drift.json"),
      `${JSON.stringify(
        {
          version: 1,
          hooks: {
            sessionStart: [tee("sessionStart")],
            sessionEnd: [tee("sessionEnd")],
            userPromptSubmitted: [tee("userPromptSubmitted")],
            preToolUse: [tee("preToolUse")],
            permissionRequest: [tee("permissionRequest")],
            postToolUse: [tee("postToolUse")],
            postToolUseFailure: [tee("postToolUseFailure")],
            agentStop: [tee("agentStop")],
            subagentStart: [tee("subagentStart")],
            subagentStop: [tee("subagentStop")],
          },
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
    return scratch;
  }
  const template = join(repo, TEE_TEMPLATE_DIRS[harness]);
  cpSync(template, scratch, { recursive: true });
  rmSync(join(scratch, "captured"), { recursive: true, force: true });
  mkdirSync(join(scratch, "captured"), { recursive: true });
  if (harness === "codex") {
    // Instantiate the hooks template with the scratch path (the
    // ${CAPTURE_DIR} placeholder pattern; codex hook commands carry no
    // project-dir variable, so the absolute path must be baked in here).
    const tpl = readFileSync(join(scratch, ".codex", "hooks.json.template"), "utf8");
    writeFileSync(
      join(scratch, ".codex", "hooks.json"),
      tpl.replaceAll("${CAPTURE_DIR}", scratch.replaceAll("\\", "/")),
      "utf8",
    );
  }
  if (harness === "opencode") {
    // OpenCode auto-loads plugins from .opencode/plugins/ only — the template
    // root copy is documentation; the loadable copy goes where the harness
    // looks (smoke-proven layout from the step-6 template README). The plugin
    // tees relative to its own directory (driveEnvironment clears
    // HKN_CAPTURE_DIR), so point the comparator at the load location's
    // captured/ dir.
    mkdirSync(join(scratch, ".opencode", "plugins"), { recursive: true });
    cpSync(join(scratch, "hooknostic-capture.js"), join(scratch, ".opencode", "plugins", "hooknostic-capture.js"));
  }
  return scratch;
}

// ---------------------------------------------------------------------------
// Transport: playback (free). Loopback model server per protocol.
// ---------------------------------------------------------------------------

const PLAYBACK_PROTOCOLS = {
  pi: "openai-chat",
  claude: "anthropic-messages",
  codex: "openai-responses",
  opencode: "openai-chat",
  copilot: "openai-chat",
};

// ---------------------------------------------------------------------------
// Transport: llm (paid). All harnesses use the credential-isolating sidecar.
// ---------------------------------------------------------------------------

/**
 * The driver does not start the sidecar: the workflow owns it (pinned version,
 * container/service step). The driver receives
 * HARNESS_LLM_MODEL, HARNESS_LLM_PROXY_URL (the local LiteLLM sidecar), and
 * HARNESS_LLM_PROXY_KEY (a disposable local proxy credential). The upstream
 * API key stays in LiteLLM and is never inherited by a harness process.
 * Probe-before-drive: a failing endpoint exits 5 (inconclusive), never a
 * fabricated verdict.
 */
function llmConfig() {
  const model = process.env["HARNESS_LLM_MODEL"];
  const proxyUrl = process.env["HARNESS_LLM_PROXY_URL"]?.replace(/\/$/, "");
  if (model === undefined || proxyUrl === undefined) {
    throw new Error("llm transport requires HARNESS_LLM_MODEL and HARNESS_LLM_PROXY_URL");
  }
  return {
    model,
    proxyUrl,
    proxyKey: process.env["HARNESS_LLM_PROXY_KEY"] ?? "hooknostic-drift",
  };
}

async function probeEndpoint(url, headers, body) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) {
    const text = await response.text();
    throw new Error(`endpoint ${url} responded ${response.status}: ${text.slice(0, 200)}`);
  }
  await response.text();
}

/** Per-harness probe of the model path this transport will actually use. */
async function probeLlmPath(harness, config) {
  if (harness === "claude") {
    // LiteLLM /v1/messages: Anthropic Messages → upstream chat completions.
    await probeEndpoint(
      `${config.proxyUrl}/v1/messages`,
      {
        "x-api-key": config.proxyKey,
        "anthropic-version": "2023-06-01",
      },
      {
        model: config.model,
        max_tokens: 1,
        messages: [{ role: "user", content: "ping" }],
      },
    );
    return;
  }
  if (harness === "codex") {
    // LiteLLM /v1/responses: Responses API → upstream chat completions.
    await probeEndpoint(
      `${config.proxyUrl}/v1/responses`,
      {
        authorization: `Bearer ${config.proxyKey}`,
      },
      { model: config.model, input: "ping", max_output_tokens: 16 },
    );
    return;
  }
  // pi and opencode use OpenAI-compatible chat completions.
  await probeEndpoint(
    `${config.proxyUrl}/v1/chat/completions`,
    {
      authorization: `Bearer ${config.proxyKey}`,
    },
    {
      model: config.model,
      messages: [{ role: "user", content: "ping" }],
      max_tokens: 16,
    },
  );
}

// ---------------------------------------------------------------------------
// Per-harness drives. Wiring mirrors packages/cli/test/harness-playback.test.ts
// (the capture-skill traps: codex trust + responses wire, opencode PWD).
// ---------------------------------------------------------------------------

/**
 * `configDir` names a Claude config directory the caller prepared; without one
 * the drive makes its own in the scratch folder. An inherited CLAUDE_CONFIG_DIR,
 * which may be the developer's, is never used.
 */
export async function driveClaude(
  scratch,
  model,
  prompt = DRIVE_PROMPT,
  { configDir = join(scratch, ".claude-config") } = {},
) {
  // Its own config directory: without one Claude keeps its account state and
  // each session's transcript in ~/.claude, and loads the account's settings
  // and hooks from there. An empty one is enough for `-p` with a key.
  mkdirSync(configDir, { recursive: true });
  const outer = outerHome(scratch);
  const result = await runProcess(
    "claude",
    [
      "-p",
      prompt,
      "--model",
      // The loopback accepts any name; the LiteLLM sidecar only serves the
      // configured upstream model, so the llm transport must send that name.
      model.name ?? "hooknostic-drift",
      "--settings",
      join(scratch, ".claude", "settings.json"),
      "--dangerously-skip-permissions",
      "--max-turns",
      "6",
    ],
    {
      cwd: scratch,
      timeoutMs: DRIVE_TIMEOUT_MS,
      env: {
        ...driveEnvironment({ CLAUDE_CONFIG_DIR: configDir }, outer),
        // Claude always needs a nonempty proxy-facing key (playback parity:
        // harness-playback.test.ts:84). This is only the disposable local
        // LiteLLM credential, never the upstream API key.
        ANTHROPIC_API_KEY: model.key ?? "hooknostic-drift",
        ANTHROPIC_BASE_URL: model.url,
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        CLAUDE_CODE_DISABLE_UNKNOWN_MODEL_WINDOW_ENFORCEMENT: "1",
        DISABLE_AUTOUPDATER: "1",
        DISABLE_TELEMETRY: "1",
      },
    },
  );
  // After a session that ran: the transcript its hooks named is in the drive's
  // own config directory, and nothing went to the homes it stood in for.
  if (result.code === 0) {
    expectTranscriptsIn("Claude", join(scratch, "captured"), configDir);
    expectNoOuterWrites("Claude", outer);
  }
  return result;
}

async function drivePi(scratch, model, toolName) {
  const provider = await writePiProviderExtension(scratch, model.baseUrl, {
    provider: model.provider,
    model: model.name,
    apiKey: model.key,
  });
  return runProcess(
    "pi",
    [
      "--provider",
      model.provider,
      "--model",
      model.name,
      "-e",
      provider,
      "-e",
      join(scratch, "hooknostic-capture.ts"),
      ...(toolName === undefined ? [] : ["--tools", toolName]),
      "--approve",
      "--no-session",
      "-p",
      DRIVE_PROMPT,
    ],
    {
      cwd: scratch,
      timeoutMs: DRIVE_TIMEOUT_MS,
      env: {
        ...withoutCredentials(),
        HOME: scratch,
        USERPROFILE: scratch,
        PI_CODING_AGENT_DIR: join(scratch, "pi-home"),
        HKN_CAPTURE_DIR: join(scratch, "captured"),
        HKN_PI_PROBE: "tee",
      },
    },
  );
}

/**
 * `codexHome` names a CODEX_HOME the caller prepared (a capture's own
 * config.toml); without one the drive makes its own in the scratch folder. An
 * inherited CODEX_HOME, which may be the developer's, is never used.
 */
export async function driveCodex(
  scratch,
  model,
  prompt = DRIVE_PROMPT,
  { codexHome = join(scratch, ".codex-home") } = {},
) {
  const q = tomlLiteral;
  // Codex refuses to run outside a git repo ("Not inside a trusted directory")
  // — git init in the scratch dir is a capture-skill trap, same as the
  // playback lane (harness-playback.test.ts:296).
  await runProcess("git", ["init"], { cwd: scratch, env: process.env, timeoutMs: 30_000 });
  // Its own CODEX_HOME: without one Codex keeps its account state, its session
  // rollouts and state databases included, in ~/.codex, and loads the account's
  // config from there.
  mkdirSync(codexHome, { recursive: true });
  const outer = outerHome(scratch);
  const result = await runProcess(
    "codex",
    [
      "exec",
      "-",
      "--dangerously-bypass-hook-trust",
      "--color",
      "never",
      "-c",
      `model="${model.name}"`,
      "-c",
      'model_provider="hooknostic_drift"',
      "-c",
      'approval_policy="never"',
      "-c",
      'sandbox_mode="danger-full-access"',
      "-c",
      'model_providers.hooknostic_drift.name="Hooknostic Drift"',
      "-c",
      `model_providers.hooknostic_drift.base_url=${q(model.baseUrl)}`,
      "-c",
      'model_providers.hooknostic_drift.wire_api="responses"',
      // env_key names the env var carrying the disposable local proxy
      // credential; an empty env_key with requires_openai_auth=false is how the
      // loopback lane runs.
      ...(model.key !== undefined
        ? ["-c", 'model_providers.hooknostic_drift.env_key="HARNESS_LLM_PROXY_KEY"']
        : ["-c", "model_providers.hooknostic_drift.requires_openai_auth=false"]),
      "-c",
      "model_providers.hooknostic_drift.request_max_retries=0",
      "-c",
      "model_providers.hooknostic_drift.stream_max_retries=0",
      "-c",
      `projects={${q(scratch)}={trust_level=${q("trusted")}}}`,
    ],
    {
      cwd: scratch,
      input: prompt,
      timeoutMs: DRIVE_TIMEOUT_MS,
      env: {
        ...driveEnvironment({ CODEX_HOME: codexHome }, outer),
        ...(model.key !== undefined ? { HARNESS_LLM_PROXY_KEY: model.key } : {}),
      },
    },
  );
  // After a session that ran: the rollout its hooks named as the transcript
  // (sessions/<yyyy>/<mm>/<dd>/rollout-*.jsonl, fixtures/codex/0.148) is in the
  // drive's own CODEX_HOME, and nothing went to the homes it stood in for.
  if (result.code === 0) {
    expectTranscriptsIn("Codex", join(scratch, "captured"), codexHome);
    expectNoOuterWrites("Codex", outer);
  }
  return result;
}

export async function driveOpencode(scratch, modelLabel, prompt = DRIVE_PROMPT) {
  // The PWD-precedence trap: OpenCode trusts inherited PWD over the spawn cwd,
  // so plugins/config resolve against the scratch dir only if PWD says so.
  await runProcess("git", ["init"], { cwd: scratch, env: process.env, timeoutMs: 30_000 });
  const homes = openCodePlaybackHomes(scratch);
  const outer = outerHome(scratch);
  const result = await runProcess(
    "opencode",
    ["run", prompt, "--model", `drift/${modelLabel}`, "--print-logs", "--log-level", "DEBUG"],
    {
      cwd: scratch,
      timeoutMs: DRIVE_TIMEOUT_MS,
      env: withoutOpenCodeHostConfig(driveEnvironment({ PWD: scratch, ...homes }, outer)),
    },
  );
  // After a session that ran: the store in the drive's own data home holds the
  // session its plugin reported (otherwise the session went into another store,
  // by default the user's own), and nothing went to the homes it stood in for.
  if (result.code === 0) {
    await expectOpenCodeSessionsIn(
      join(scratch, ".opencode", "plugins", "captured"),
      join(homes.XDG_DATA_HOME, "opencode", "opencode.db"),
    );
    expectNoOuterWrites("OpenCode", outer);
  }
  return result;
}

export async function driveCopilot(scratch, model, prompt = DRIVE_PROMPT) {
  // Without --no-auto-update a run can download a newer build into the shared
  // update cache, so the evidence would come from a build other than the one
  // installed (.capture/copilot/README.md).
  const args = ["--trust-folder", "--allow-all-tools", "--disable-client-telemetry", "--no-auto-update", "-p", prompt];
  // Its own COPILOT_HOME, and on Windows its own LOCALAPPDATA: Copilot keeps a
  // user cache, managed settings, marketplaces and an unpacked runtime (about
  // 200 MB on 1.0.101) under %LOCALAPPDATA%\copilot whatever COPILOT_HOME says.
  const copilotHome = join(scratch, ".copilot-home");
  const localAppData = process.platform === "win32" ? join(scratch, ".localappdata") : undefined;
  if (localAppData) mkdirSync(localAppData, { recursive: true });
  const outer = outerHome(scratch);
  const result = await runProcess("copilot", args, {
    cwd: scratch,
    timeoutMs: DRIVE_TIMEOUT_MS,
    env: {
      ...driveEnvironment(
        { COPILOT_HOME: copilotHome, ...(localAppData ? { LOCALAPPDATA: localAppData } : {}) },
        outer,
      ),
      // BYOK: no GitHub login; chat completions against the loopback or proxy.
      COPILOT_PROVIDER_BASE_URL: `${model.baseUrl.replace(/\/$/, "")}/v1`,
      COPILOT_PROVIDER_TYPE: "openai",
      COPILOT_PROVIDER_WIRE_API: "completions",
      COPILOT_PROVIDER_API_KEY: model.key ?? "hooknostic-drift",
      COPILOT_MODEL: model.name,
      COPILOT_PROVIDER_MODEL_ID: "gpt-5.4",
      COPILOT_PROVIDER_WIRE_MODEL: model.name,
      COPILOT_PROVIDER_MAX_PROMPT_TOKENS: "128000",
      COPILOT_PROVIDER_MAX_OUTPUT_TOKENS: "8192",
    },
  });
  // After a session that ran: Copilot keeps each session its hooks reported in
  // COPILOT_HOME's session-state/<id>/, and on Windows its cache in
  // LOCALAPPDATA's copilot/; nothing went to the homes the drive stood in for.
  if (result.code === 0) {
    for (const id of reportedIds("Copilot", join(scratch, "captured"))) {
      const session = join(copilotHome, "session-state", id);
      if (!filesUnder(session).some((file) => nonEmptyFile(join(session, file))))
        throw new Error(
          `Copilot kept nothing of this run's session ${id} in ${session}, so it used another COPILOT_HOME`,
        );
    }
    const cache = localAppData && join(localAppData, "copilot");
    if (cache && filesUnder(cache).length === 0)
      throw new Error(`Copilot kept no cache in ${cache}, so it used another LOCALAPPDATA`);
    expectNoOuterWrites("Copilot", outer);
  }
  return result;
}

export function writeOpencodeConfig(scratch, baseUrl, apiKey, modelLabel) {
  writeFileSync(
    join(scratch, "opencode.json"),
    JSON.stringify(
      {
        $schema: "https://opencode.ai/config.json",
        model: `drift/${modelLabel}`,
        enabled_providers: ["drift"],
        provider: {
          drift: {
            npm: "@ai-sdk/openai-compatible",
            name: "Hooknostic Drift",
            options: { baseURL: `${baseUrl}/v1`, apiKey },
            models: {
              [modelLabel]: {
                name: modelLabel,
                limit: { context: 32768, output: 4096 },
              },
            },
          },
        },
      },
      null,
      2,
    ),
    "utf8",
  );
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const opts = { harness: undefined, transport: "playback", scratch: undefined, piTool: undefined };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--transport") {
      opts.transport = argv[i + 1];
      i += 1;
    } else if (argv[i] === "--scratch") {
      opts.scratch = argv[i + 1];
      i += 1;
    } else if (argv[i] === "--pi-tool") {
      opts.piTool = argv[i + 1];
      i += 1;
    } else {
      opts.harness = argv[i];
    }
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.harness === "opencode-v1") opts.harness = "opencode";
  if (opts.harness === "opencode-v2") {
    if (opts.transport !== "playback") {
      console.error("v2 paid drift capture is not established; use the offline playback transport");
      process.exit(5);
    }
    const drive = openCodeV2Drive(
      REPO,
      opts.scratch ?? mkdtempSync(join(tmpdir(), "hkn-drift-v2-")),
      withoutCredentials(),
    );
    mkdirSync(drive.scratch, { recursive: true });
    const result = await runProcess(process.execPath, drive.args, {
      cwd: drive.cwd,
      env: drive.env,
      timeoutMs: DRIVE_TIMEOUT_MS,
    });
    console.log(result.stdout + result.stderr);
    const path = join(drive.scratch, "captured/events.jsonl");
    if (result.code !== 0) process.exit(6);
    const captured = readFileSync(path, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    const { compareCaptures, EXPECTED_VARIANTS, readJsonDir } = await import("./compare-capture-shapes.mjs");
    const comparison = compareCaptures({
      harness: "opencode-v2",
      captured,
      fixtures: readJsonDir(join(REPO, "fixtures/opencode/2.0"), { suffix: ".input.json" }),
      expectedVariants: EXPECTED_VARIANTS["opencode-v2"],
    });
    console.log(comparison.report);
    process.exit(comparison.verdict === "clean" ? 0 : comparison.verdict === "drift" ? 4 : 5);
  }
  if (opts.harness === undefined || !["claude", "codex", "copilot", "opencode", "pi"].includes(opts.harness)) {
    process.stderr.write(
      `usage: node --experimental-strip-types ${process.argv[1]} <claude|codex|copilot|opencode|pi> [--transport playback|llm] [--scratch <dir>] [--pi-tool powershell]\n`,
    );
    process.exit(2);
  }
  if (opts.transport !== "playback" && opts.transport !== "llm") {
    process.stderr.write(`unknown transport: ${opts.transport}\n`);
    process.exit(2);
  }
  if (
    opts.piTool !== undefined &&
    (opts.harness !== "pi" || opts.transport !== "playback" || opts.piTool !== "powershell")
  ) {
    process.stderr.write("--pi-tool currently supports only pi playback with powershell\n");
    process.exit(2);
  }
  const scratch = prepareScratch(REPO, opts.harness, opts.scratch);
  console.log(`[drift] harness=${opts.harness} transport=${opts.transport} scratch=${scratch}`);
  if (opts.harness === "opencode") {
    const harnessVersion = process.env.HOOKNOSTIC_PLAYBACK_VERSION;
    if (harnessVersion === undefined || harnessVersion === "") {
      console.error("[drift] HOOKNOSTIC_PLAYBACK_VERSION is required for OpenCode");
      process.exit(6);
    }
    try {
      await prepareOpenCodePluginDependency(scratch, harnessVersion);
      console.log(`[drift] prepared @opencode-ai/plugin@${harnessVersion} in the scratch project`);
    } catch (error) {
      console.error(`[drift] OpenCode project dependency bootstrap failed: ${String(error)}`);
      process.exit(6);
    }
  }

  let modelSide;
  if (opts.transport === "playback") {
    modelSide = { kind: "playback" };
  } else {
    const config = llmConfig();
    try {
      await probeLlmPath(opts.harness, config);
    } catch (error) {
      console.error(`[drift] LLM endpoint probe failed: ${error.message}`);
      process.exit(5);
    }
    modelSide = { kind: "llm", config };
  }

  // Per-harness model wiring happens inside the drive functions; start the
  // loopback server for the playback transport first.
  let server;
  if (opts.transport === "playback") {
    server = await startModelPlayback(
      PLAYBACK_PROTOCOLS[opts.harness],
      "rewrite",
      opts.piTool === undefined ? undefined : [{ kind: "tool", toolName: opts.piTool }, { kind: "text" }],
    );
    console.log(`[drift] loopback model at ${server.baseUrl}`);
  }

  let result;
  try {
    if (opts.harness === "pi") {
      result = await drivePi(
        scratch,
        opts.transport === "playback"
          ? { baseUrl: server.baseUrl, provider: "hooknostic-playback", name: "hooknostic-playback", key: "playback" }
          : {
              baseUrl: `${modelSide.config.proxyUrl}/v1`,
              provider: "hooknostic-drift",
              name: modelSide.config.model,
              key: modelSide.config.proxyKey,
            },
        opts.piTool,
      );
    } else if (opts.harness === "claude") {
      const url =
        opts.transport === "playback"
          ? { url: server.baseUrl }
          : {
              url: modelSide.config.proxyUrl,
              key: modelSide.config.proxyKey,
              name: modelSide.config.model,
            };
      result = await driveClaude(scratch, url);
    } else if (opts.harness === "codex") {
      const wired =
        opts.transport === "playback"
          ? { baseUrl: `${server.baseUrl}/v1`, name: "hooknostic-playback", key: undefined }
          : {
              baseUrl: `${modelSide.config.proxyUrl}/v1`,
              name: modelSide.config.model,
              key: modelSide.config.proxyKey,
            };
      result = await driveCodex(scratch, wired);
    } else if (opts.harness === "copilot") {
      const base = opts.transport === "playback" ? server.baseUrl : modelSide.config.proxyUrl;
      result = await driveCopilot(scratch, {
        baseUrl: base,
        name: opts.transport === "playback" ? "hooknostic-playback" : modelSide.config.model,
        key: opts.transport === "playback" ? "playback" : modelSide.config.proxyKey,
      });
    } else {
      const base = opts.transport === "playback" ? server.baseUrl : modelSide.config.proxyUrl;
      const key = opts.transport === "playback" ? "hooknostic-playback" : modelSide.config.proxyKey;
      const modelLabel = opts.transport === "playback" ? "hooknostic-playback" : modelSide.config.model;
      writeOpencodeConfig(scratch, base, key, modelLabel);
      result = await driveOpencode(scratch, modelLabel);
    }
  } catch (error) {
    console.error(`[drift] harness drive failed: ${error.message}`);
    process.exitCode = 6;
    return;
  } finally {
    if (server !== undefined) await server.close();
  }

  console.log(`[drift] harness exit ${result.code}`);
  if ((result.stdout + result.stderr).trim() !== "") {
    const tail = (result.stdout + result.stderr).slice(-1200);
    console.log(`[drift] harness output tail:\n${tail}`);
  }
  if (result.code !== 0) {
    console.error("[drift] harness did not complete successfully");
    process.exit(6);
  }

  // The capture sink differs per tee: claude/codex hook commands write to
  // <scratch>/captured (import.meta.dirname-relative), the opencode plugin
  // tees next to its load location (.opencode/plugins/captured).
  const capturedDir =
    opts.harness === "opencode" ? join(scratch, ".opencode", "plugins", "captured") : join(scratch, "captured");
  const files = listCaptured(capturedDir);
  console.log(`[drift] captured files: ${files.join(", ") || "(NONE)"}`);
  if (files.length === 0) {
    console.error("[drift] no capture produced — the tee did not fire");
    process.exit(6);
  }
  const { dst, count } = flattenCaptured(capturedDir, opts.harness);
  console.log(`[drift] flattened ${count} payloads`);

  // Import the comparator as a module instead of spawning it: on Windows the
  // playback runProcess wraps spawns in shell:true, which mangles an unquoted
  // process.execPath containing spaces ("C:\Program Files\..."). Importing
  // keeps one exit contract — main() exits with the comparator's verdict code.
  const { compareCaptures, EXPECTED_VARIANTS, readJsonDir } = await import(
    new URL("compare-capture-shapes.mjs", import.meta.url).href
  );
  const captured = readJsonDir(dst);
  const fixtures = readJsonDir(join(REPO, (await harnessFixtureDirs())[opts.harness]), {
    suffix: ".input.json",
  });
  const { verdict, report } = compareCaptures({
    harness: opts.harness,
    captured,
    fixtures,
    expectedVariants: EXPECTED_VARIANTS[opts.harness] ?? [],
  });
  process.stdout.write(`${report}\n`);
  process.exit(verdict === "clean" ? 0 : verdict === "drift" ? 4 : 5);
}

if (isEntrypoint(import.meta.url, process.argv[1])) {
  await main();
}
