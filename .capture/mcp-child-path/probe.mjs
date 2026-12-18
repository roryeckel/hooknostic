import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// The allowlist below passes the account's homes; every harness call gets a
// launch of its own over it (scripts/isolated-launch.mjs).
import { assertCaseLaunch, caseEnvironment, caseLaunch, toolEnvironment, toolFolder } from "../../scripts/isolated-launch.mjs";


import { writeNewFile } from "../../scripts/caller-outputs.mjs";
import { reportProfileLimit } from "../../scripts/isolated-launch.mjs";
import { placeRecorder, readRecord } from "./recording.mjs";
const captureRoot = dirname(fileURLToPath(import.meta.url));
// `--out <dir>`: where the observations go. Without it they replace the
// committed environment-observations.json, as a capture that promotes does.
const outIndex = process.argv.indexOf("--out");
if (outIndex !== -1 && !process.argv[outIndex + 1]) throw new Error("--out needs a folder");
const outDir = outIndex === -1 ? captureRoot : resolve(process.argv[outIndex + 1]);
const repoRoot = resolve(captureRoot, "../..");
const probeRoot = join(captureRoot, "probe");
const marker = "synthetic-marker";
const variants = ["undeclared", "declared"];
// cross-spawn, not a shell: a Windows .cmd harness gets its arguments quoted,
// so a plugin folder under a temporary folder with a space in its path (a
// profile named "Jane Doe") reaches the harness whole. Node's shell option
// joins the arguments unquoted.
const { spawn: crossSpawn, spawnSync: crossSpawnSync } = createRequire(join(repoRoot, "packages/core/package.json"))(
  "cross-spawn",
);

// The capture's assertion only needs platform process state and the synthetic
// marker below.  Start from a small allowlist rather than trying to recognize
// every spelling a credential-bearing variable might have.
const captureEnvironmentNames = new Set([
  "APPDATA",
  "COMSPEC",
  "HOME",
  "HOMEDRIVE",
  "HOMEPATH",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "LOCALAPPDATA",
  "LOGNAME",
  "OS",
  "PATH",
  "PATHEXT",
  "PROCESSOR_ARCHITECTURE",
  "PROCESSOR_IDENTIFIER",
  "PROCESSOR_LEVEL",
  "PROCESSOR_REVISION",
  "PROGRAMDATA",
  "PROGRAMFILES",
  "PROGRAMFILES(X86)",
  "SHELL",
  "SYSTEMDRIVE",
  "SYSTEMROOT",
  "TEMP",
  "TERM",
  "TMP",
  "TMPDIR",
  "USER",
  "USERDOMAIN",
  "USERDOMAIN_ROAMINGPROFILE",
  "USERNAME",
  "USERPROFILE",
  "WINDIR",
]);

function captureEnvironment(source = process.env) {
  return Object.fromEntries(
    Object.entries(source).filter(([key]) => captureEnvironmentNames.has(key.toUpperCase())),
  );
}


function localDate(date = new Date()) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

/**
 * A synchronous child with the working folder and environment the caller names:
 * no default, so no call starts in the checkout with this process's environment
 * by accident. A harness call passes its launch's (launchIn); the repository's
 * own build passes the checkout and this environment on purpose (buildVariants).
 */
function checked(command, args, options) {
  if (!options?.cwd || !options.env) throw new Error(`: a child needs its working folder and environment named`);
  const result = crossSpawnSync(command, args, {
    cwd: options.cwd,
    env: options.env,
    encoding: "utf8",
    timeout: options.timeout ?? 60_000,
    input: options.input,
  });
  assert.equal(
    result.status,
    0,
    `${command} ${args.join(" ")} failed (${result.status}):\n${result.stdout ?? ""}\n${result.stderr ?? ""}`,
  );
  return result;
}

/**
 * A harness call's launch in `<scratch>/<label>`, over the allowlisted
 * environment: its own home, application data, temp, git and XDG folders,
 * `own` state folders, `set` values and `extra` settings, checked with its
 * working folder (`cwd`, by default the case's `work` folder) before it
 * starts.
 */
function launchIn(scratch, label, { own = {}, set = {}, extra = {}, cwd } = {}) {
  const caseRoot = join(scratch, label);
  const launch = caseLaunch({ scratch, caseRoot, own, set });
  const work = cwd ?? join(caseRoot, "work");
  mkdirSync(work, { recursive: true });
  const { env, expected } = caseEnvironment(launch, extra, captureEnvironment());
  assertCaseLaunch(launch, work, env, expected);
  return { env, cwd: work, values: launch.values };
}

/** `<command> --version` in a launch of its own. */
function version(command, launch) {
  return checked(command, ["--version"], { cwd: launch.cwd, env: launch.env }).stdout.trim();
}

function buildVariants() {
  for (const variant of variants) {
    // The repository's own build of the probe's artifacts, in the checkout and
    // this environment on purpose: it starts no harness.
    checked("node", ["packages/cli/bin/hooknostic.mjs", "build", "--config", join(probeRoot, "hooknostic.config.ts")], {
      cwd: repoRoot,
      env: {
        ...process.env,
        HOOKNOSTIC_CAPTURE_DECLARE_ENVIRONMENT: variant === "declared" ? "1" : "0",
      },
    });
  }
}

/**
 * The case's own copy of the built plugin, in `<caseRoot>/plugin`, with its
 * recorder told to write to `<caseRoot>/records/path-recorder.jsonl`
 * (recording.mjs): `{ plugin, destination }`.
 */
function casePlugin(variant, harness, caseRoot) {
  const plugin = join(caseRoot, "plugin");
  const destination = join(caseRoot, "records", "path-recorder.jsonl");
  cpSync(join(probeRoot, "dist", variant, harness), plugin, { recursive: true });
  placeRecorder(plugin, destination);
  return { plugin, destination };
}

/** The record the case's recorder wrote, read from where the probe told it to write. */
function readObservation(label, destination) {
  const observed = readRecord(destination);
  console.error(`mcp-child-path: ${label}: record read from ${destination}`);
  return observed;
}

function summarize(harness, harnessVersion, variant, observed) {
  return {
    harness,
    version: harnessVersion,
    variant,
    syntheticMarker: observed.syntheticMarker,
    envKeyCount: observed.envKeyCount,
  };
}

function captureClaude(results, scratch) {
  const harnessVersion = version("claude", launchIn(scratch, "claude-version", { own: { CLAUDE_CONFIG_DIR: "config" } }));
  for (const variant of variants) {
    const { plugin, destination } = casePlugin(variant, "claude", join(scratch, `claude-${variant}`));
    const launch = launchIn(scratch, `claude-${variant}`, {
      own: { CLAUDE_CONFIG_DIR: "config" },
      extra: {
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        DISABLE_AUTOUPDATER: "1",
        DISABLE_TELEMETRY: "1",
        SYNTHETIC_MARKER: marker,
      },
    });
    const configDir = launch.values.CLAUDE_CONFIG_DIR;
    writeFileSync(
      join(configDir, ".claude.json"),
      JSON.stringify({
        hasCompletedOnboarding: true,
        customApiKeyResponses: { approved: ["hooknostic-playback"], rejected: [] },
      }),
    );
    checked("claude", ["--plugin-dir", plugin, "mcp", "list"], { cwd: launch.cwd, env: launch.env });
    const observed = readObservation(`claude ${variant}`, destination);
    results.push(summarize("claude", harnessVersion, variant, observed));
  }
}

function captureOpenCode(results, scratch) {
  // In homes of its own: `--version` alone makes OpenCode's folders in whatever
  // homes it is given.
  const harnessVersion = version("opencode", launchIn(scratch, "opencode-version"));
  for (const variant of variants) {
    // Config and cache homes in the project, as before; data and state in the
    // launch's own XDG folders, or OpenCode keeps them in the real home of the
    // user running the probe.
    const project = join(scratch, `opencode-${variant}`, "project");
    const { plugin, destination } = casePlugin(variant, "opencode", join(scratch, `opencode-${variant}`));
    const xdgConfig = join(project, "xdg-config");
    const xdgCache = join(project, "xdg-cache");
    mkdirSync(xdgConfig, { recursive: true });
    mkdirSync(xdgCache, { recursive: true });
    const launch = launchIn(scratch, `opencode-${variant}`, {
      set: { XDG_CONFIG_HOME: xdgConfig, XDG_CACHE_HOME: xdgCache },
      extra: { SYNTHETIC_MARKER: marker },
      cwd: project,
    });
    writeFileSync(
      join(project, "opencode.json"),
      `${JSON.stringify({ plugin: [plugin] }, null, 2)}\n`,
    );
    reportProfileLimit("opencode", project);
    checked("opencode", ["mcp", "list"], { cwd: project, env: launch.env });
    const observed = readObservation(`opencode ${variant}`, destination);
    results.push(summarize("opencode", harnessVersion, variant, observed));
  }
}

function asyncRun(command, args, options) {
  return new Promise((resolvePromise, reject) => {
    const child = crossSpawn(command, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    const timeout = setTimeout(() => {
      if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { cwd: toolFolder(), env: toolEnvironment() });
      else child.kill("SIGKILL");
      reject(new Error(`${command} exceeded ${options.timeout}ms`));
    }, options.timeout);
    child.on("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timeout);
      resolvePromise({ code, stdout, stderr });
    });
    child.stdin.end(options.input ?? "");
  });
}

/**
 * One `--codex` binary's cases. `invocation` (1, 2, ...) is this binary's place
 * in the run: its case folders are keyed on it, not on the version it reports,
 * since two binaries can report the same version, and a second binary's case
 * must never find the first's record.
 */
async function captureCodex(results, scratch, command, loopbackBase, invocation) {
  const codexState = { CODEX_HOME: "codex-home", CODEX_SQLITE_HOME: "codex-sqlite" };
  const harnessVersion = version(command, launchIn(scratch, `codex-${invocation}-version`, { own: codexState }));
  for (const variant of variants) {
    const label = `codex-${invocation}-${harnessVersion.replaceAll(/[^A-Za-z0-9.-]/g, "-")}-${variant}`;
    const caseRoot = join(scratch, label);
    const project = join(caseRoot, "project");
    const market = join(caseRoot, "market");
    const plugin = join(market, "plugins", "path-recorder");
    mkdirSync(project, { recursive: true });
    const launch = launchIn(scratch, label, { own: codexState, extra: { SYNTHETIC_MARKER: marker }, cwd: project });
    const home = launch.values.CODEX_HOME;
    const env = launch.env;
    mkdirSync(join(market, ".agents", "plugins"), { recursive: true });
    cpSync(join(probeRoot, "dist", variant, "codex"), plugin, { recursive: true });
    // Codex installs the plugin from here: the destination travels with it.
    const destination = join(caseRoot, "records", "path-recorder.jsonl");
    placeRecorder(plugin, destination);
    writeFileSync(
      join(market, ".agents", "plugins", "marketplace.json"),
      `${JSON.stringify(
        {
          name: "path-probe-market",
          plugins: [{ name: "path-recorder", source: { source: "local", path: "./plugins/path-recorder" } }],
        },
        null,
        2,
      )}\n`,
    );
    checked("git", ["init"], { cwd: project, env });
    writeFileSync(
      join(home, "config.toml"),
      `model = "synthetic"\nmodel_provider = "synthetic"\n[model_providers.synthetic]\nname = "Synthetic loopback"\nbase_url = "${loopbackBase}/v1"\nwire_api = "responses"\nrequires_openai_auth = false\nrequest_max_retries = 0\nstream_max_retries = 0\n[projects.${JSON.stringify(project)}]\ntrust_level = "trusted"\n[windows]\nsandbox = "unelevated"\n`,
    );
    reportProfileLimit("codex", project);
    checked(command, ["plugin", "marketplace", "add", market], { cwd: project, env });
    checked(command, ["plugin", "add", "path-recorder@path-probe-market"], { cwd: project, env });
    const execution = await asyncRun(
      command,
      ["exec", "--skip-git-repo-check", "--dangerously-bypass-hook-trust", "-"],
      { cwd: project, env, input: "Synthetic packaged MCP environment probe.\n", timeout: 40_000 },
    );
    assert.ok(execution.stderr.includes("503"), `Codex did not reach the loopback model: ${execution.stderr}`);
    const observed = readObservation(`codex ${invocation} ${harnessVersion} ${variant}`, destination);
    results.push({
      ...summarize("codex", harnessVersion, variant, observed),
      loopbackModelFailure: true,
    });
  }
}

function codexCommands() {
  const commands = ["codex"];
  for (let index = 2; index < process.argv.length; index += 1) {
    if (process.argv[index - 1] !== "--codex") continue;
    const candidate = process.argv[index];
    if (!candidate || (!isAbsolute(candidate) && candidate !== "codex")) {
      throw new Error("--codex requires an absolute binary path or 'codex'");
    }
    if (!commands.includes(candidate)) commands.push(candidate);
  }
  return commands;
}

const scratch = mkdtempSync(join(tmpdir(), "hooknostic-mcp-environment-"));
const requests = [];
const server = createServer(async (request, response) => {
  let body = "";
  for await (const chunk of request) body += chunk;
  requests.push({ path: request.url, method: body ? JSON.parse(body).method : undefined });
  response.writeHead(503);
  response.end();
});

try {
  await new Promise((resolvePromise) => server.listen(0, "127.0.0.1", resolvePromise));
  const base = `http://127.0.0.1:${server.address().port}`;
  buildVariants();
  const results = [];
  captureClaude(results, scratch);
  captureOpenCode(results, scratch);
  for (const [index, command] of codexCommands().entries()) {
    await captureCodex(results, scratch, command, base, index + 1);
  }

  for (const result of results) {
    const expectedMarker = result.harness !== "codex" || result.variant === "declared" ? marker : null;
    assert.equal(
      result.syntheticMarker,
      expectedMarker,
      `${result.harness} ${result.version} ${result.variant} marker mismatch`,
    );
  }
  const output = {
    capturedOn: localDate(),
    platform: process.platform,
    cases: results,
  };
  mkdirSync(outDir, { recursive: true });
  // With --out the folder is the caller's: an earlier run's observations there are never replaced.
(outIndex === -1 ? writeFileSync : writeNewFile)(join(outDir, "environment-observations.json"), `${JSON.stringify(output, null, 2)}\n`);
  console.log(JSON.stringify(output, null, 2));
} finally {
  server.closeAllConnections();
  await new Promise((resolvePromise) => server.close(resolvePromise));
  // Retried: a harness that just exited can hold a file in it a moment longer,
  // which rmSync gives up on at once (EPERM on Windows).
  await rm(scratch, { recursive: true, force: true, maxRetries: 30, retryDelay: 250 });
}
