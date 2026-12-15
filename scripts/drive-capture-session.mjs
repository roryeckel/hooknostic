#!/usr/bin/env node
// Drift-lane session driver (issue #1 plan §6): drive one real harness session
// with the committed tee-capture templates attached, then structurally compare
// the captured native payloads against committed fixtures via
// scripts/compare-capture-shapes.mjs.
//
//   node --experimental-strip-types scripts/drive-capture-session.mjs \
//     <claude|codex|opencode|pi> [--transport playback|llm] [--scratch <dir>] [--capture-manifest <file>]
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
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { mkdtempSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  captureSink,
  claimCaptureManifest,
  flattenCaptured,
  freshRunFolder,
  isEntrypoint,
  listCaptured,
  openCodeV2Drive,
  resetCaptureDir,
  runV2Drive,
  writeCaptureManifest,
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
  openCodeLaunch,
  playbackLaunch,
  prepareOpenCodePluginDependency,
  profileReadLimit,
  launchEnvironment,
  runLaunched,
  startModelPlayback,
  runProcess,
  writeCodexAccountSkillRules,
  writePiProviderExtension,
} = await import(pathToFileURL(join(REPO, "packages/cli/test/harness-playback.ts")).href);

const DRIVE_PROMPT = "Use the shell tool exactly once to print the word drift-probe, then stop.";
const DRIVE_TIMEOUT_MS = 120_000;

/**
 * Starts the harness `harness` (its binary's name) in `launch`, as
 * runLaunched would, after checkHarnessLaunch has resolved the exact file a
 * launch with the launch's environment in its working folder starts and
 * allowed it (scripts/harness-launch.mjs): under a test runner a registered
 * stand-in, or the real one a case granted while its playback lane is
 * selected. It starts what launchHarness decides immediately before the spawn:
 * a registered stand-in with its prefix, still the file approved. Every drive
 * here starts its harness through this.
 */
function runHarness(launch, harness, args, options = {}) {
  const cwd = options.cwd ?? launch.project;
  const { env } = launchEnvironment(launch, options.extra);
  const file = checkHarnessLaunch(harness, harness, { env, cwd });
  const started = launchHarness(file, args);
  return runLaunched(launch, started.command, started.args, options);
}

/**
 * Credential-scrubbed environment: the drive must never see model tokens.
 * Every spelling goes, under every platform's rules, whatever host this runs
 * on: a Windows child reads an inherited `Openai_Api_Key` as OPENAI_API_KEY,
 * and on POSIX the other spellings are variables no harness needs.
 * `platform` names whose rules apply (this host's by default); every
 * spelling goes under each.
 *
 * @param {{ platform?: string }} [options]
 */
export function withoutCredentials({ platform = process.platform } = {}) {
  return withoutNames(process.env, CREDENTIAL_NAMES, { platform, caseInsensitive: true });
}

/**
 * A capture session's environment for a runner that builds its own: no
 * credentials, and no inherited HKN_CAPTURE_DIR (the tees record beside
 * themselves; an inherited value would move their records, .capture/README.md),
 * with `homes` set after any inherited spelling of each name is cleared. The
 * drift drives themselves run in a launch (driveLaunch).
 */
export function driveEnvironment(homes = {}) {
  // Every spelling on Windows, whose names are case-insensitive: a child would
  // read `hkn_capture_dir` as HKN_CAPTURE_DIR, and an inherited
  // `claude_config_dir` could shadow a drive's own CLAUDE_CONFIG_DIR.
  return { ...deleteNames(withoutCredentials(), ["HKN_CAPTURE_DIR", ...Object.keys(homes)]), ...homes };
}

/**
 * A drift drive's launch (playbackLaunch in packages/cli/test/harness-playback.ts,
 * over scripts/isolated-launch.mjs), the lanes' builder: every home, application
 * data, temp, git's global config and XDG folder in `<scratch>.homes/<harness>`,
 * the harness's `own` state folders there too, and credentials, every harness's
 * and host's settings, GIT_*, NODE_*, XDG_* and proxies removed. `prepared`
 * names state folders the caller made (a capture's own CLAUDE_CONFIG_DIR or
 * CODEX_HOME), which the launch then allows where they are.
 */
export function driveLaunch(scratch, harness, { own = {}, prepared = {}, set = {}, roots = [], keep = [] } = {}) {
  const given = Object.fromEntries(Object.entries(prepared).filter((entry) => entry[1] !== undefined));
  return playbackLaunch(scratch, harness, {
    own: Object.fromEntries(Object.entries(own).filter(([name]) => !(name in given))),
    set: { ...given, ...set },
    roots: [...Object.values(given), ...roots],
    keep,
  });
}

/**
 * The launch's folders that stand in for the account: its home (application
 * data included) and XDG folders, which no drive names as its harness's own. A
 * file the harness writes there fails the drive (expectNoOuterWrites): without
 * the launch, such a write lands in the account. OpenCode's home and XDG folders
 * are its own (openCodeLaunch), so for it only the home's application data is.
 */
export function sentinelFolders(launch) {
  const home = join(launch.caseRoot, "home");
  return launch.harness === "opencode" ? [join(home, "AppData")] : [home, join(launch.caseRoot, "xdg")];
}

/** Prints a launch-level limit the drive ran with (profileReadLimit), so its output says so. */
function reportLimit(harness, scratch) {
  const limit = profileReadLimit(harness, scratch);
  if (limit !== undefined) console.log(`[drift] ${limit}`);
}

/**
 * Every entry under `root` that is not a folder, relative to it, found without
 * following a link: a link (a junction included) is listed as itself and never
 * entered. Node's recursive readdir is no substitute: on Windows it entered a
 * junction and listed its target's files as if they were under `root`. `root`
 * itself is read only if it is a real folder.
 */
function entriesUnder(root) {
  const found = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory() && !entry.isSymbolicLink()) walk(path);
      else found.push({ file: relative(root, path), link: entry.isSymbolicLink(), regular: entry.isFile() });
    }
  };
  if (isRealFolder(root)) walk(root);
  return found.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
}

/** Every file under `root`, relative to it, found without following a link (entriesUnder). */
function filesUnder(root) {
  return entriesUnder(root)
    .filter((entry) => entry.regular)
    .map((entry) => entry.file);
}

/** Whether `path` is a folder itself, not a link to one. */
function isRealFolder(path) {
  try {
    return lstatSync(path).isDirectory();
  } catch {
    return false;
  }
}

// Windows paths compare without case; elsewhere a differently spelled name is another file.
const pathKey = (path) => (process.platform === "win32" ? resolve(path).toLowerCase() : resolve(path));

/**
 * Whether `path` really is where it is spelled from `base`: its real location
 * is `base`'s real location joined with the path from `base` to it, so no link
 * between them (or at it) leads elsewhere. A path that does not resolve is not.
 */
function inPlace(path, base) {
  try {
    return pathKey(realpathSync.native(path)) === pathKey(join(realpathSync.native(base), relative(base, path)));
  } catch {
    return false;
  }
}

/**
 * Throws unless `folder`, a harness's own folder in the drive's launch
 * (copilotCacheFolder), is where it is spelled from `base`, which holds it (no
 * link at it or between them), and every link under it resolves inside it.
 * Otherwise its files could be another folder's, and counting them as its
 * cache, or leaving them out of the sentinel, would credit the harness with
 * files kept elsewhere. A folder that is absent passes: the caller says so.
 */
export function expectOwnFolderInPlace(harness, folder, base) {
  let present = true;
  try {
    lstatSync(folder);
  } catch {
    present = false;
  }
  if (!present) return;
  if (!isRealFolder(folder) || !inPlace(folder, base)) {
    throw new Error(`${harness}'s own folder ${folder} is not a folder there: it resolves elsewhere, through a link`);
  }
  const real = pathKey(realpathSync.native(folder));
  for (const entry of entriesUnder(folder).filter((found) => found.link)) {
    const path = join(folder, entry.file);
    let target;
    try {
      target = pathKey(realpathSync.native(path));
    } catch {
      target = undefined;
    }
    if (target === undefined || (target !== real && !within(real, target))) {
      throw new Error(`${harness} linked ${path} out of its own folder ${folder}`);
    }
  }
}

/**
 * What a shell the harness starts writes in the home it is given, which is no
 * state of the harness's: PowerShell's startup cache,
 * `StartupProfileData-NonInteractive` (and `-Interactive`), at exactly
 * `<LOCALAPPDATA>\Microsoft\Windows\PowerShell\` of the launch, measured
 * from OpenCode 1.18.18's shell tool in a shell-dialects drive. Any other file,
 * beside it or elsewhere, is still a write the account would have received.
 */
export function shellStateFiles(launch) {
  const folder = join(launch.values.LOCALAPPDATA, "Microsoft", "Windows", "PowerShell");
  return ["StartupProfileData-NonInteractive", "StartupProfileData-Interactive"].map((name) => join(folder, name));
}

/**
 * Copilot's own cache folder in `launch` under `platform`'s rule, where it
 * keeps its unpacked runtime (`pkg/<platform>-<arch>/<version>/`), its
 * marketplaces and its locks whatever COPILOT_HOME says. Windows:
 * `%LOCALAPPDATA%\copilot`, the drive's own LOCALAPPDATA (driveCopilot), whose
 * contents the Windows runs recorded (.capture/copilot/README.md, "Shared
 * caches"). Linux: `$XDG_CACHE_HOME/copilot`, the launch's XDG cache folder,
 * from the native binary's own loader in @github/copilot-linux-x64 1.0.122 and
 * 1.0.126 (published package source), and written there by 1.0.126 in drift run
 * 49413878041 (.capture/copilot/README.md, "Linux cache folder"). macOS
 * (`~/Library/Caches/copilot` in that loader) has no drive run, so none: a
 * write there is still the account's.
 */
export function copilotCacheFolder(launch, platform = process.platform) {
  if (platform === "win32") return join(launch.values.LOCALAPPDATA, "copilot");
  if (platform === "linux") return join(launch.values.XDG_CACHE_HOME, "copilot");
  return undefined;
}

/**
 * The device id Copilot writes on Linux, which is no cache of Copilot's own:
 * exactly `$XDG_CACHE_HOME/Microsoft/DeveloperTools/deviceid` of the launch,
 * written by 1.0.126 in drift run 49413878041. The path is
 * `@vscode/deviceid`'s rule on Linux (0.1.6, published package source:
 * weaker provenance for what writes it). The owner decided on 2026-12-14 that
 * the drive allows this one file (.capture/copilot/README.md, "Linux cache
 * folder"). Nothing else in that folder, and nothing on another platform:
 * macOS has no drive run, and on Windows that package keeps the id in the
 * registry, which the drive does not see.
 */
export function copilotDeviceIdFiles(launch, platform = process.platform) {
  return platform === "linux" ? [join(launch.values.XDG_CACHE_HOME, "Microsoft", "DeveloperTools", "deviceid")] : [];
}

/**
 * Throws unless the sentinel folder `folder`, which the launch made, can be
 * checked: it is still there, still a folder and not a link (or junction) to
 * another one, where it is spelled from `base` (the launch's case folder), and
 * readable. A folder that cannot be inspected is no evidence that nothing was
 * written: a link in its place could send writes elsewhere, and a file in its
 * place, or no folder at all, means the harness replaced it.
 */
export function expectSentinelRoot(harness, folder, base) {
  const fail = (reason) => {
    throw new Error(`${harness}'s drive cannot check ${folder}, a home the launch made for the account: ${reason}`);
  };
  let stat;
  try {
    stat = lstatSync(folder);
  } catch (error) {
    fail(error.code === "ENOENT" ? "it is gone" : `it cannot be read (${error.code ?? error.message})`);
  }
  if (stat.isSymbolicLink()) fail("it is a link (or junction) in place of the folder");
  if (!stat.isDirectory()) fail("it is no longer a folder");
  if (!inPlace(folder, base)) fail("it resolves elsewhere, through a link");
  try {
    readdirSync(folder);
  } catch (error) {
    fail(`it cannot be read (${error.code ?? error.message})`);
  }
}

/**
 * Throws if `harness` wrote a file into a sentinel folder (sentinelFolders),
 * that is somewhere the account would have received it, other than the exact
 * files `allowed` names (shellStateFiles, copilotDeviceIdFiles), each only as
 * a regular file where it is spelled, and files inside the folders `own`
 * names, the harness's own folders inside a sentinel (copilotCacheFolder),
 * each first checked to be where it is spelled (expectOwnFolderInPlace). A
 * link it made there is a write too, listed as itself and never followed;
 * the own folder itself as a link is one. A folder it only made, such as the
 * empty AppData\Roaming Codex and Copilot make in HOME, holds no state. The
 * error names the first ten entries, and how many more there were in which
 * folders. Each sentinel folder is checked first (expectSentinelRoot) against
 * `base`, the launch's case folder (by default the folder's parent): one that
 * is gone, replaced or unreadable fails, never counts as empty.
 */
export function expectNoOuterWrites(harness, folders, allowed = [], own = [], { base } = {}) {
  const exempt = new Set(allowed.map(pathKey));
  const owned = own.map(pathKey);
  const ownsEntry = (path) => owned.some((folder) => within(folder, pathKey(path)));
  for (const folder of [folders].flat()) {
    expectSentinelRoot(harness, folder, base ?? dirname(folder));
    for (const ownFolder of own)
      if (within(pathKey(folder), pathKey(ownFolder))) expectOwnFolderInPlace(harness, ownFolder, folder);
    // An allowed name is exempt only as a regular file that resolves where it
    // is spelled: a link of that name is a write, and so is a folder of that
    // name, even an empty one, which the listing (folders being no entry)
    // would otherwise pass over.
    const written = entriesUnder(folder)
      .filter((entry) => {
        const path = join(folder, entry.file);
        if (ownsEntry(path)) return false;
        return !(exempt.has(pathKey(path)) && entry.regular && inPlace(path, folder));
      })
      .map((entry) => entry.file);
    for (const path of allowed) {
      if (within(pathKey(folder), pathKey(path)) && isRealFolder(path)) written.push(relative(folder, path));
    }
    written.sort();
    if (written.length > 0) {
      const rest = written.slice(10);
      const restFolders = [...new Set(rest.map((file) => file.split(/[\\/]/).slice(0, 2).join("/")))];
      const more = rest.length > 0 ? `, and ${rest.length} more under ${restFolders.join(", ")}` : "";
      throw new Error(
        `${harness} wrote outside its own homes, into ${folder}: ${written.slice(0, 10).join(", ")}${more}`,
      );
    }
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
    // tees relative to its own directory (the launch clears an inherited
    // HKN_CAPTURE_DIR), so point the comparator at the load location's
    // captured/ dir, emptied for this run: a reused scratch keeps an earlier
    // run's records there, whose sessions its store beside the scratch still
    // holds, so they would pass for this run's (captureSink).
    mkdirSync(join(scratch, ".opencode", "plugins"), { recursive: true });
    cpSync(join(scratch, "hooknostic-capture.js"), join(scratch, ".opencode", "plugins", "hooknostic-capture.js"));
    resetCaptureDir(captureSink("opencode", scratch));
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
 * the drive's launch makes its own. An inherited CLAUDE_CONFIG_DIR, which may
 * be the developer's, is never used. `keep` names inherited settings a caller
 * sets on purpose (a shell-dialects case's CLAUDE_CODE_SHELL), which the launch
 * would otherwise remove; never a credential.
 */
export async function driveClaude(scratch, model, prompt = DRIVE_PROMPT, { configDir, keep = [] } = {}) {
  // Its own config directory: without one Claude keeps its account state and
  // each session's transcript in ~/.claude, and loads the account's settings
  // and hooks from there. An empty one is enough for `-p` with a key. The
  // Windows shell locator stays: it locates the shell, not a session.
  const launch = driveLaunch(scratch, "claude", {
    own: { CLAUDE_CONFIG_DIR: "claude-config" },
    prepared: { CLAUDE_CONFIG_DIR: configDir },
    keep: ["CLAUDE_CODE_GIT_BASH_PATH", ...keep],
  });
  const result = await runHarness(
    launch,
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
      timeoutMs: DRIVE_TIMEOUT_MS,
      extra: {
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
    expectTranscriptsIn("Claude", join(scratch, "captured"), launch.values.CLAUDE_CONFIG_DIR);
    expectNoOuterWrites("Claude", sentinelFolders(launch), shellStateFiles(launch), [], { base: launch.caseRoot });
  }
  return result;
}

async function drivePi(scratch, model, toolName) {
  const provider = await writePiProviderExtension(scratch, model.baseUrl, {
    provider: model.provider,
    model: model.name,
    apiKey: model.key,
  });
  // Pi's home is the scratch folder, as before: Pi walks ancestor folders for
  // skills, and its home stops the walk (prepareScratch makes it a repository).
  const launch = driveLaunch(scratch, "pi", {
    own: { PI_CODING_AGENT_DIR: "agent" },
    set: { HOME: scratch, USERPROFILE: scratch },
    roots: [scratch],
  });
  return runHarness(
    launch,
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
      timeoutMs: DRIVE_TIMEOUT_MS,
      extra: {
        HKN_CAPTURE_DIR: join(scratch, "captured"),
        HKN_PI_PROBE: "tee",
      },
    },
  );
}

/**
 * `codexHome` names a CODEX_HOME the caller prepared (a capture's own
 * config.toml); without one the drive's launch makes its own. An inherited
 * CODEX_HOME or CODEX_SQLITE_HOME, which may be the developer's, is never used.
 * `keep` as for driveClaude.
 */
export async function driveCodex(scratch, model, prompt = DRIVE_PROMPT, { codexHome, keep = [] } = {}) {
  const q = tomlLiteral;
  // Its own CODEX_HOME and CODEX_SQLITE_HOME: without them Codex keeps its
  // account state, its session rollouts and state databases included, in
  // ~/.codex, and loads the account's config from there.
  const launch = driveLaunch(scratch, "codex", {
    own: { CODEX_HOME: "codex-home", CODEX_SQLITE_HOME: "codex-sqlite" },
    prepared: { CODEX_HOME: codexHome },
    keep,
  });
  reportLimit("codex", scratch);
  // On Windows the account's own skills, disabled by rule in the drive's
  // CODEX_HOME/config.toml (writeCodexAccountSkillRules): the limit above says
  // Codex reads them; the rules keep them out of the session.
  writeCodexAccountSkillRules({
    codexHome: codexHome ?? launch.values.CODEX_HOME,
    projectDir: scratch,
    root: codexHome === undefined ? launch.root : [launch.root, codexHome],
  });
  // Codex refuses to run outside a git repo ("Not inside a trusted directory")
  // — git init in the scratch dir is a capture-skill trap, same as the
  // playback lane. In the launch: git reads no global or system config.
  await runLaunched(launch, "git", ["init"], { timeoutMs: 30_000 });
  const result = await runHarness(
    launch,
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
      input: prompt,
      timeoutMs: DRIVE_TIMEOUT_MS,
      extra: {
        ...(model.key !== undefined ? { HARNESS_LLM_PROXY_KEY: model.key } : {}),
      },
    },
  );
  // After a session that ran: the rollout its hooks named as the transcript
  // (sessions/<yyyy>/<mm>/<dd>/rollout-*.jsonl, fixtures/codex/0.148) is in the
  // drive's own CODEX_HOME, and nothing went to the homes it stood in for.
  if (result.code === 0) {
    expectTranscriptsIn("Codex", join(scratch, "captured"), launch.values.CODEX_HOME);
    expectNoOuterWrites("Codex", sentinelFolders(launch), shellStateFiles(launch), [], { base: launch.caseRoot });
  }
  return result;
}

export async function driveOpencode(scratch, modelLabel, prompt = DRIVE_PROMPT, { keep = [] } = {}) {
  // The PWD-precedence trap: OpenCode trusts inherited PWD over the spawn cwd,
  // so plugins/config resolve against the scratch dir only if PWD says so.
  const launch = openCodeLaunch(scratch, { keep });
  await runLaunched(launch, "git", ["init"], { timeoutMs: 30_000 });
  reportLimit("opencode-v1", scratch);
  const result = await runHarness(
    launch,
    "opencode",
    ["run", prompt, "--model", `drift/${modelLabel}`, "--print-logs", "--log-level", "DEBUG"],
    { timeoutMs: DRIVE_TIMEOUT_MS, extra: { PWD: scratch } },
  );
  // After a session that ran: the store in the drive's own data home holds the
  // session its plugin reported (otherwise the session went into another store,
  // by default the user's own), and nothing went to the homes it stood in for.
  if (result.code === 0) {
    await expectOpenCodeSessionsIn(
      captureSink("opencode", scratch),
      join(launch.values.XDG_DATA_HOME, "opencode", "opencode.db"),
    );
    expectNoOuterWrites("OpenCode", sentinelFolders(launch), shellStateFiles(launch), [], { base: launch.caseRoot });
  }
  return result;
}

export async function driveCopilot(
  scratch,
  model,
  prompt = DRIVE_PROMPT,
  { keep = [], platform = process.platform } = {},
) {
  // Without --no-auto-update a run can download a newer build into the shared
  // update cache, so the evidence would come from a build other than the one
  // installed (.capture/copilot/README.md).
  const args = ["--trust-folder", "--allow-all-tools", "--disable-client-telemetry", "--no-auto-update", "-p", prompt];
  // Its own COPILOT_HOME, and on Windows its own LOCALAPPDATA: Copilot keeps a
  // user cache, managed settings, marketplaces and an unpacked runtime (about
  // 200 MB on 1.0.101) under %LOCALAPPDATA%\copilot whatever COPILOT_HOME says.
  // Elsewhere LOCALAPPDATA is the launch's, inside its home, which the sentinel
  // watches: a Copilot writing there fails the drive. On Linux the same cache
  // is $XDG_CACHE_HOME/copilot, inside the launch's XDG folder, which the
  // sentinel watches apart from that one folder (copilotCacheFolder).
  // `platform` is injectable so a test can run each rule on any host.
  const launch = driveLaunch(scratch, "copilot", {
    own: {
      COPILOT_HOME: "copilot-home",
      ...(platform === "win32" ? { LOCALAPPDATA: "localappdata" } : {}),
    },
    keep,
  });
  const copilotHome = launch.values.COPILOT_HOME;
  const cache = copilotCacheFolder(launch, platform);
  const result = await runHarness(launch, "copilot", args, {
    timeoutMs: DRIVE_TIMEOUT_MS,
    extra: {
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
  // COPILOT_HOME's session-state/<id>/, and its cache in copilotCacheFolder
  // (Windows and Linux); nothing else went to the homes the drive stood in for.
  if (result.code === 0) {
    for (const id of reportedIds("Copilot", join(scratch, "captured"))) {
      const session = join(copilotHome, "session-state", id);
      if (!filesUnder(session).some((file) => nonEmptyFile(join(session, file))))
        throw new Error(
          `Copilot kept nothing of this run's session ${id} in ${session}, so it used another COPILOT_HOME`,
        );
    }
    // The cache folder is where it is spelled, with no link out of it, before
    // its files are counted or left out of the sentinel; then a write the
    // account would have received, which says where the cache went.
    if (cache) expectOwnFolderInPlace("Copilot", cache, launch.caseRoot);
    expectNoOuterWrites(
      "Copilot",
      sentinelFolders(launch),
      [...shellStateFiles(launch), ...copilotDeviceIdFiles(launch, platform)],
      cache ? [cache] : [],
      { base: launch.caseRoot },
    );
    if (cache && filesUnder(cache).length === 0)
      throw new Error(`Copilot kept no cache in ${cache}, the folder the drive gave it for one: it is empty or absent`);
  }
  return result;
}

/**
 * Reports a drive's harness run: its exit, the tail of what it printed, and,
 * when it did not exit 0, that it did not complete (on stderr). Returns
 * whether it exited 0. A drive's caller reports with this, so a harness that
 * failed is never a silent exit: the drives themselves return its result
 * unreported, and check their sessions only after a harness that exited 0.
 */
export function reportHarnessExit(result) {
  console.log(`[drift] harness exit ${result.code}`);
  if ((result.stdout + result.stderr).trim() !== "") {
    const tail = (result.stdout + result.stderr).slice(-1200);
    console.log(`[drift] harness output tail:\n${tail}`);
  }
  if (result.code === 0) return true;
  console.error("[drift] harness did not complete successfully");
  return false;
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
    } else if (argv[i] === "--capture-manifest") {
      opts.captureManifest = argv[i + 1];
      i++;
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
  // This invocation's capture folder goes in the manifest its caller names
  // (--capture-manifest), claimed before anything runs: an existing file is
  // refused, and none is written without the option.
  let manifest;
  if (opts.captureManifest !== undefined) {
    try {
      manifest = claimCaptureManifest(opts.captureManifest);
    } catch (error) {
      console.error(`[drift] ${error.message}`);
      process.exit(2);
    }
  }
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
    // The drive starts in a folder inside its own root, not the checkout, with
    // its sink emptied first (runV2Drive).
    const {
      result,
      root,
      events: captured,
    } = await runV2Drive(drive, (started) =>
      runProcess(process.execPath, started.args, { cwd: started.cwd, env: started.env, timeoutMs: DRIVE_TIMEOUT_MS }),
    );
    if (manifest !== undefined && root !== undefined) {
      writeCaptureManifest(manifest, "opencode-v2", captureSink("opencode-v2", root));
    }
    console.log(result.stdout + result.stderr);
    if (result.code !== 0) process.exit(6);
    if (captured.length === 0) {
      console.error("[drift] no capture produced — the tee did not fire");
      process.exit(6);
    }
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
      `usage: node --experimental-strip-types ${process.argv[1]} <claude|codex|copilot|opencode|pi> [--transport playback|llm] [--scratch <dir>] [--capture-manifest <file>] [--pi-tool powershell]\n`,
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
  // A given --scratch is the caller's: each run works in a fresh folder under it
  // (freshRunFolder), printed below, so nothing the caller placed is emptied.
  const scratch = prepareScratch(
    REPO,
    opts.harness,
    opts.scratch === undefined ? undefined : freshRunFolder(opts.scratch, opts.harness),
  );
  console.log(`[drift] harness=${opts.harness} transport=${opts.transport} scratch=${scratch}`);
  if (manifest !== undefined) writeCaptureManifest(manifest, opts.harness, captureSink(opts.harness, scratch));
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

  if (!reportHarnessExit(result)) process.exit(6);

  // The capture sink differs per tee: claude/codex hook commands write to
  // <scratch>/captured (import.meta.dirname-relative), the opencode plugin
  // tees next to its load location (.opencode/plugins/captured).
  const capturedDir = captureSink(opts.harness, scratch);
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
