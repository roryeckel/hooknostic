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
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtempSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  flattenCaptured,
  isEntrypoint,
  listCaptured,
  openCodeV2Drive,
  openCodeV2Run,
} from "./drive-capture-session-utils.mjs";
import { CREDENTIAL_NAMES, deleteNames, withoutNames } from "./environment-names.mjs";
import { harnessFixtureDirs } from "./harness-fixture-dirs.mjs";
import { checkHarnessLaunch, launchHarness } from "./harness-launch.mjs";

const REPO = resolve(fileURLToPath(new URL("..", import.meta.url)));

// ---------------------------------------------------------------------------
// Workspace loader hooks: import unbuilt TS + shadow vitest so the driver can
// reuse startModelPlayback from packages/cli/test/harness-playback.ts without
// vitest (the hook lives in ts-resolve-hook.mjs, the stub in vitest-stub.mjs).
// ---------------------------------------------------------------------------

const hookUrl = new URL("ts-resolve-hook.mjs", import.meta.url).href;
register(hookUrl);

const {
  assertScratchFolder,
  checkedEnvValue,
  assertScratchSubfolder,
  codexPlaybackEnv,
  copyIntoScratch,
  createCodexLocations,
  codexWindowsAccountRefusal,
  copilotPlaybackEnv,
  helperProcessEnv,
  openCodeV1HomeEnv,
  openCodePlaybackConfigHome,
  prepareClaudeConfigDir,
  prepareOpenCodePluginDependency,
  startModelPlayback,
  runProcess,
  withOwnSettings,
  withoutCredentials: playbackWithoutCredentials,
  scratchSubfolder,
  writeCodexAccountSkillRules,
  writeScratchFile,
  writePiProviderExtension,
} = await import(pathToFileURL(join(REPO, "packages/cli/test/harness-playback.ts")).href);

const DRIVE_PROMPT = "Use the shell tool exactly once to print the word drift-probe, then stop.";
const DRIVE_TIMEOUT_MS = 120_000;

/**
 * The inherited environment every drive starts from: the playback lane's own
 * strip (packages/cli/test/harness-playback.ts), so no inherited harness
 * configuration -- a model, a provider, a key command, a token, the llm
 * transport's HARNESS_LLM_API_KEY and HARNESS_LLM_PROXY_KEY -- reaches a
 * harness. Every spelling goes, on every platform: a Windows child reads an
 * inherited `Openai_Api_Key` as OPENAI_API_KEY, and on POSIX the twin is a
 * variable no harness needs (withoutNames, ./environment-names.mjs, with
 * caseInsensitive). `base` and `platform` are this process's unless a test
 * gives others. Each drive then sets what it needs: the Codex llm
 * drive restores the proxy credential for its provider, and the Claude drive
 * names a scratch CLAUDE_CONFIG_DIR, since without one Claude reads the
 * account's ~/.claude.
 */
export function withoutCredentials({ base = process.env, platform = process.platform } = {}) {
  // CREDENTIAL_NAMES too, which the playback strip's patterns already cover,
  // so that list stays this function's own (scripts/environment-names.mjs).
  return withoutNames(playbackWithoutCredentials(base, { platform }), CREDENTIAL_NAMES, {
    platform,
    caseInsensitive: true,
  });
}

/**
 * A drive session's environment: no credentials, and no inherited
 * HKN_CAPTURE_DIR. The driver owns its run, and the Claude, Codex and OpenCode
 * tees record beside themselves in the scratch folder, where it reads them; an
 * inherited value would move their records (.capture/README.md). Clearing
 * rather than setting it leaves a default session's environment as it was.
 */
export function driveEnvironment(options = {}) {
  // Every spelling, on every platform: a Windows child would read
  // `hkn_capture_dir` as HKN_CAPTURE_DIR.
  return deleteNames(withoutCredentials(options), ["HKN_CAPTURE_DIR"], {
    platform: options.platform ?? process.platform,
    caseInsensitive: true,
  });
}

/**
 * A scratch account home for a drive, outside its project, as the playback
 * lane gives each one (scratchHomeEnv): the developer's own home holds each
 * harness's user skills, instructions and settings, and OpenCode snapshots
 * the project into its data directory. Like the scratch project, it is left
 * for inspection.
 */
function driveHome(harness) {
  return mkdtempSync(join(tmpdir(), `hkn-drift-${harness}-home-`));
}

/**
 * A drive's home: a new folder's path in `homeRoot`, which the caller
 * authorizes, left for the environment builder to check and create; or, with
 * no root, a new folder in the system temporary folder.
 */
function ownHome(homeRoot, harness) {
  return homeRoot === undefined ? driveHome(harness) : join(homeRoot, `${harness}-home-${randomUUID()}`);
}

/**
 * Starts the harness `harness` (its binary's name) as runProcess would, after
 * checkHarnessLaunch has resolved the exact file a launch with `options.env` in
 * `options.cwd` starts and allowed it (scripts/harness-launch.mjs): under a
 * test runner a marked stand-in, or the real one a case granted in an isolated
 * lane. It starts that file, as launchHarness decides immediately before the
 * spawn: a registered stand-in with its prefix, still the file approved.
 * Every drive here starts its harness through this.
 */
function runHarness(harness, args, options) {
  const file = checkHarnessLaunch(harness, harness, { env: options.env, cwd: options.cwd });
  const launch = launchHarness(file, args);
  return runProcess(launch.command, launch.args, options);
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

/**
 * Prepares a drive's project folder `scratchOverride` (by default a new
 * temporary one) for `harness`. `root` is the folder its caller authorized,
 * which holds the project, and is required for a named one. Every folder this
 * creates, clears or writes into, the project included, is checked against
 * `root` first (scratchSubfolder, copyIntoScratch, writeScratchFile), so a
 * link planted in a reused scratch folder cannot move a reset or a write out of
 * it. On a reused folder each record folder is cleared.
 */
export function prepareScratch(repo, harness, scratchOverride, { root } = {}) {
  // A Codex drive on Windows outside CI's lane account refuses here, before its
  // scratch folder's previous records or hooks are cleared or overwritten, and
  // so before any Codex process starts (codexWindowsAccountRefusal).
  if (harness === "codex") {
    const refusal = codexWindowsAccountRefusal();
    if (refusal !== undefined) throw new Error(refusal);
  }
  if (scratchOverride !== undefined && root === undefined) {
    throw new Error(
      "prepareScratch needs the caller's root for a named scratch folder: every folder it uses is checked against it.",
    );
  }
  const scratch = resolve(scratchOverride ?? join(mkdtempSync(join(tmpdir(), "hkn-drift-")), harness));
  // The new temporary folder it made, when it was named none.
  const authorized = root ?? dirname(scratch);
  scratchSubfolder(scratch, authorized);
  // The project's Git folder, which git init (Codex, OpenCode) or this
  // function (Pi) creates.
  assertScratchSubfolder(join(scratch, ".git"), authorized);
  if (harness === "pi") {
    // Copy only the passive tee, never ignored captures or user settings.
    // Stop Pi's project skill discovery before it reaches ancestor directories.
    scratchSubfolder(join(scratch, ".git"), authorized);
    // Pi's PI_CODING_AGENT_DIR (drivePi), which Pi itself creates and writes.
    assertScratchSubfolder(join(scratch, "pi-home"), authorized);
    copyIntoScratch(
      join(repo, ".capture/pi/hooknostic-capture.ts"),
      join(scratch, "hooknostic-capture.ts"),
      authorized,
    );
    scratchSubfolder(join(scratch, "captured"), authorized, { reset: true });
    return scratch;
  }
  if (harness === "copilot") {
    // Copilot loads repository hooks from the session's working directory and
    // gates them on folder trust. The tee writes to an absolute capture path so
    // no project-directory variable is needed in a hook argument (Copilot
    // expands none there).
    scratchSubfolder(join(scratch, ".github"), authorized);
    scratchSubfolder(join(scratch, ".github", "hooks"), authorized);
    scratchSubfolder(join(scratch, "captured"), authorized, { reset: true });
    scratchSubfolder(join(scratch, ".copilot-home"), authorized);
    copyIntoScratch(join(repo, ".capture/copilot/tee.mjs"), join(scratch, "capture-tee.mjs"), authorized);
    const tee = (event) => ({
      type: "command",
      exec: "node",
      args: [join(scratch, "capture-tee.mjs"), join(scratch, "captured"), event, "", "0"],
      timeoutSec: 30,
    });
    writeScratchFile(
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
      authorized,
    );
    return scratch;
  }
  const template = join(repo, TEE_TEMPLATE_DIRS[harness]);
  copyIntoScratch(template, scratch, authorized);
  scratchSubfolder(join(scratch, "captured"), authorized, { reset: true });
  if (harness === "codex") {
    // Instantiate the hooks template with the scratch path (the
    // ${CAPTURE_DIR} placeholder pattern; codex hook commands carry no
    // project-dir variable, so the absolute path must be baked in here).
    const tpl = readFileSync(join(scratch, ".codex", "hooks.json.template"), "utf8");
    writeScratchFile(
      join(scratch, ".codex", "hooks.json"),
      tpl.replaceAll("${CAPTURE_DIR}", scratch.replaceAll("\\", "/")),
      authorized,
    );
  }
  if (harness === "opencode") {
    // OpenCode auto-loads plugins from .opencode/plugins/ only — the template
    // root copy is documentation; the loadable copy goes where the harness
    // looks (smoke-proven layout from the step-6 template README). The plugin
    // tees relative to its own directory (driveEnvironment clears
    // HKN_CAPTURE_DIR), so its records, which the comparator reads, go to
    // .opencode/plugins/captured: cleared here on a reused folder. Its config
    // home is in the project too (openCodePlaybackConfigHome).
    scratchSubfolder(join(scratch, ".opencode"), authorized);
    scratchSubfolder(join(scratch, ".opencode", "plugins"), authorized);
    scratchSubfolder(join(scratch, ".opencode", "plugins", "captured"), authorized, { reset: true });
    scratchSubfolder(openCodePlaybackConfigHome(scratch), authorized);
    copyIntoScratch(
      join(scratch, "hooknostic-capture.js"),
      join(scratch, ".opencode", "plugins", "hooknostic-capture.js"),
      authorized,
    );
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
 * `scratchRoot` in driveClaude's options is the folder its caller authorized,
 * which holds the project (the project itself by default).
 *
 * `settings` in each drive's options are the caller's own variables for this
 * session, such as a capture case's host configuration
 * (.capture/shell-dialects/drive.mjs): they apply after the strip and after the
 * drive's own settings, replacing every inherited spelling, and `null` unsets a
 * name (withOwnSettings). A case that sets CLAUDE_CODE_SHELL runs with it,
 * though the strip removes every inherited CLAUDE* name.
 */
export async function driveClaude(
  scratch,
  model,
  prompt = DRIVE_PROMPT,
  { settings = {}, scratchRoot = scratch } = {},
) {
  // Its own config directory: the strip drops an inherited CLAUDE_CONFIG_DIR,
  // and without one Claude would load the account's settings and hooks. Both
  // folders are checked against the caller's root first (scratchSubfolder).
  const drift = scratchSubfolder(join(scratch, ".hkn-drift"), scratchRoot);
  scratchSubfolder(join(drift, "claude-config"), scratchRoot);
  const configDir = await prepareClaudeConfigDir(drift, model.key ?? "hooknostic-drift");
  return runHarness(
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
      env: withOwnSettings(
        driveEnvironment(),
        {
          CLAUDE_CONFIG_DIR: configDir,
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
        settings,
      ),
    },
  );
}

async function drivePi(scratch, model, toolName) {
  const provider = await writePiProviderExtension(scratch, model.baseUrl, {
    provider: model.provider,
    model: model.name,
    apiKey: model.key,
  });
  return runHarness(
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
 * A Codex drive's plan: every path it will write or give Codex, checked against
 * `scratchRoot`, which the caller supplies and which contains the project
 * `scratch`. Writes and creates nothing. The drive's own homes are planned in a
 * new folder in `scratchRoot`; `codexHome` names a scratch CODEX_HOME the caller
 * prepared instead (a capture's own config.toml). An inherited CODEX_HOME, which
 * may be the developer's, is never used. `settings` as for driveClaude, applied
 * before the check (codexPlaybackEnv), so a setting that moves a home out of
 * `scratchRoot` is refused rather than applied after the check.
 */
export function planCodexDrive(scratch, model, { scratchRoot, codexHome, settings = {} } = {}) {
  if (typeof scratchRoot !== "string" || scratchRoot === "") {
    throw new Error(
      "Refusing a Codex drive without its caller's scratchRoot: every path it writes or gives Codex is checked against that folder.",
    );
  }
  assertScratchFolder(scratch, scratchRoot);
  const home = join(scratchRoot, `hkn-drift-codex-${randomUUID()}`);
  const env = codexPlaybackEnv(
    {
      scratch: scratchRoot,
      codexHome: codexHome ?? join(home, "codex-home"),
      home: join(home, "home"),
      base: driveEnvironment(),
      settings,
      create: false,
    },
    model.key !== undefined ? { HARNESS_LLM_PROXY_KEY: model.key } : {},
  );
  return {
    scratch,
    scratchRoot,
    env,
    codexHome: checkedEnvValue(env, "CODEX_HOME"),
    args: codexExecArgs(scratch, model),
  };
}

/**
 * What a checked plan writes (planCodexDrive): its homes, a Git repository in
 * the project, and the rules disabling the account's skills in its CODEX_HOME.
 * `accountProfile` names the profile whose ~/.agents skills those rules disable
 * (writeCodexAccountSkillRules): the operating system's by default, a simulated
 * one in a test.
 */
export async function applyCodexDrivePlan(plan, { accountProfile } = {}) {
  createCodexLocations(plan.env);
  // Codex refuses to run outside a git repo ("Not inside a trusted directory")
  // — git init in the scratch dir is a capture-skill trap, same as the
  // playback lane (harness-playback.test.ts:296).
  await runProcess("git", ["init"], {
    cwd: plan.scratch,
    env: helperProcessEnv({ scratch: plan.scratch }),
    timeoutMs: 30_000,
  });
  // Its own CODEX_HOME and home: without CODEX_HOME, Codex reads the account's
  // ~/.codex whatever HOME says. On Windows neither moves the profile's
  // ~/.agents skills, so the drive's config disables each one: in the config,
  // not on the command line, which a .cmd launcher caps.
  writeCodexAccountSkillRules({
    codexHome: plan.codexHome,
    projectDir: plan.scratch,
    profile: accountProfile,
    root: plan.scratchRoot,
  });
}

/**
 * The drive: its plan is checked first (planCodexDrive), then the Windows
 * account refusal, and only then is anything written (applyCodexDrivePlan)
 * and Codex started. Options as for planCodexDrive and applyCodexDrivePlan.
 */
export async function driveCodex(
  scratch,
  model,
  prompt = DRIVE_PROMPT,
  { scratchRoot, codexHome, accountProfile, settings = {} } = {},
) {
  const plan = planCodexDrive(scratch, model, { scratchRoot, codexHome, settings });
  // On Windows only as CI's disposable lane account: anywhere else Codex would
  // read the real profile's ~/.agents/skills (codexWindowsAccountRefusal).
  const refusal = codexWindowsAccountRefusal();
  if (refusal !== undefined) throw new Error(refusal);
  await applyCodexDrivePlan(plan, { accountProfile });
  return runHarness("codex", plan.args, { cwd: scratch, input: prompt, timeoutMs: DRIVE_TIMEOUT_MS, env: plan.env });
}

/** The arguments of a Codex drive's `codex exec`, which reads its prompt from stdin. */
export function codexExecArgs(scratch, model) {
  const q = tomlLiteral;
  return [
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
  ];
}

/**
 * `settings` as for driveClaude. `homeRoot`: a folder the caller authorizes,
 * outside the project `scratch`, for the drive's home; without one the drive
 * makes a new folder in the system temporary folder.
 */
export async function driveOpencode(scratch, modelLabel, prompt = DRIVE_PROMPT, { settings = {}, homeRoot } = {}) {
  // The PWD-precedence trap: OpenCode trusts inherited PWD over the spawn cwd,
  // so plugins/config resolve against the scratch dir only if PWD says so.
  await runProcess("git", ["init"], { cwd: scratch, env: helperProcessEnv({ scratch }), timeoutMs: 30_000 });
  return runHarness(
    "opencode",
    ["run", prompt, "--model", `drift/${modelLabel}`, "--print-logs", "--log-level", "DEBUG"],
    {
      cwd: scratch,
      timeoutMs: DRIVE_TIMEOUT_MS,
      // PWD, a scratch home, and XDG directories of its own (openCodeV1HomeEnv),
      // each replacing every inherited spelling of its name.
      env: withOwnSettings(driveEnvironment(), openCodeV1HomeEnv(scratch, ownHome(homeRoot, "opencode")), settings),
    },
  );
}

/** `settings` and `homeRoot` as for driveOpencode. */
export async function driveCopilot(scratch, model, prompt = DRIVE_PROMPT, { settings = {}, homeRoot } = {}) {
  // Without --no-auto-update a run can download a newer build into the shared
  // update cache, so the evidence would come from a build other than the one
  // installed (.capture/copilot/README.md).
  const args = ["--trust-folder", "--allow-all-tools", "--disable-client-telemetry", "--no-auto-update", "-p", prompt];
  const accountHome = ownHome(homeRoot, "copilot");
  return runHarness("copilot", args, {
    cwd: scratch,
    timeoutMs: DRIVE_TIMEOUT_MS,
    // The playback lane's own Copilot environment over this drive's: a scratch
    // home with Copilot's Windows application data in it, no inherited XDG_*
    // directory, and BYOK chat completions against the loopback or proxy, so
    // no GitHub login is involved (copilotPlaybackEnv).
    env: copilotPlaybackEnv({
      // COPILOT_HOME in the drive's project, and the account home in a scratch
      // folder of its own.
      scratch: [scratch, homeRoot ?? accountHome],
      base: driveEnvironment(),
      baseUrl: model.baseUrl,
      home: join(scratch, ".copilot-home"),
      accountHome,
      apiKey: model.key ?? "hooknostic-drift",
      model: model.name,
      extra: settings,
    }),
  });
}

export function writeOpencodeConfig(scratch, baseUrl, apiKey, modelLabel) {
  writeScratchFile(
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
    scratch,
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
    // The drive's case root is single-use: each run gets a fresh one under
    // the scratch folder, checked against it before the drive starts.
    scratchSubfolder(drive.scratch, drive.scratch);
    const run = openCodeV2Run(drive);
    assertScratchSubfolder(run.root, drive.scratch);
    console.log(`opencode-v2 case root: ${run.root}`);
    const result = await runProcess(process.execPath, drive.args, {
      cwd: drive.cwd,
      env: run.env,
      timeoutMs: DRIVE_TIMEOUT_MS,
    });
    console.log(result.stdout + result.stderr);
    const path = join(run.root, "captured/events.jsonl");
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
  // The folder --scratch names, or a new one, is all this drive may use: the
  // project in its project/ folder, and every home a drive makes in a sibling
  // folder there, outside the project (OpenCode snapshots its project, and
  // Codex's state must not join its working tree). Nothing goes beside it.
  const root = resolve(opts.scratch ?? mkdtempSync(join(tmpdir(), "hkn-drift-")));
  const scratch = prepareScratch(REPO, opts.harness, join(root, "project"), { root });
  console.log(`[drift] harness=${opts.harness} transport=${opts.transport} scratch=${root} project=${scratch}`);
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
      result = await driveClaude(scratch, url, undefined, { scratchRoot: root });
    } else if (opts.harness === "codex") {
      const wired =
        opts.transport === "playback"
          ? { baseUrl: `${server.baseUrl}/v1`, name: "hooknostic-playback", key: undefined }
          : {
              baseUrl: `${modelSide.config.proxyUrl}/v1`,
              name: modelSide.config.model,
              key: modelSide.config.proxyKey,
            };
      result = await driveCodex(scratch, wired, undefined, { scratchRoot: root });
    } else if (opts.harness === "copilot") {
      const base = opts.transport === "playback" ? server.baseUrl : modelSide.config.proxyUrl;
      result = await driveCopilot(
        scratch,
        {
          baseUrl: base,
          name: opts.transport === "playback" ? "hooknostic-playback" : modelSide.config.model,
          key: opts.transport === "playback" ? "playback" : modelSide.config.proxyKey,
        },
        undefined,
        { homeRoot: root },
      );
    } else {
      const base = opts.transport === "playback" ? server.baseUrl : modelSide.config.proxyUrl;
      const key = opts.transport === "playback" ? "hooknostic-playback" : modelSide.config.proxyKey;
      const modelLabel = opts.transport === "playback" ? "hooknostic-playback" : modelSide.config.model;
      writeOpencodeConfig(scratch, base, key, modelLabel);
      result = await driveOpencode(scratch, modelLabel, undefined, { homeRoot: root });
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
  // The comparator's copy beside the records, checked against the root before
  // flattenCaptured clears and refills it.
  assertScratchSubfolder(capturedDir, root);
  assertScratchSubfolder(`${capturedDir}-json`, root);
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
