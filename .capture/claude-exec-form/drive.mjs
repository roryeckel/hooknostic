#!/usr/bin/env node
// From which Claude Code build do exec-form hook entries (`command` plus
// `args`, the form this adapter generates) reach their process? Observed by
// effect, over the loopback playback model, no model spend.
//
// One `claude -p` run per route (project `.claude/settings.json`, and plugin
// `hooks/hooks.json` through --plugin-dir where the build has it). Each route
// registers, on SessionStart, UserPromptSubmit and PreToolUse, two entries:
//   exec   { command: "node", args: [<probe>, <event>, "exec"] }
//   shell  { command: "node \"<probe>\" <event> shell" }     (the control)
// The probe writes markers/<event>-<form>.json with the argv it received and
// the keys of the stdin payload. A marker for the exec entry means the args
// reached the process; the shell marker shows hooks ran at all. The scripted
// model makes one Bash call so PreToolUse has a call to fire on.
//
//   node .capture/claude-exec-form/drive.mjs --bin <claude.exe|cli.js> [--generated] [--out <dir>]
//
// --generated swaps the hand-written entries for the ones Hooknostic emits: a
// real `hooknostic build` of examples/context-injection (SessionStart and
// PreToolUse) gives the plugin's hooks/hooks.json, args through
// ${CLAUDE_PLUGIN_ROOT}; the adapter's own projectIntegration turns that into
// the project's .claude/settings.json entries, args through
// ${CLAUDE_PROJECT_DIR} and the non-numeric timeoutSec. Only the runtime file
// is replaced, by a probe that records the event, the script path the
// placeholder expanded to, and its cwd. No shell-form control is added, so
// the settings file is exactly what sync writes.
//
// Writes <out>/<version>/<route>/, or <out>/<version>-generated/<route>/
// (default .capture/claude-exec-form/captured, git-ignored).
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { launchedEnvironment } from "../../scripts/isolated-launch.mjs";
import { claudeLaunch, claudeQuery } from "../claude-launch.mjs";
import { EXEC_FORM_KEY, execFormSettings } from "./environment.mjs";

const REPO = resolve(fileURLToPath(new URL("../..", import.meta.url)));
register(new URL("../../scripts/ts-resolve-hook.mjs", import.meta.url).href);
const { runProcess, startModelPlayback } = await import(pathToFileURL(join(REPO, "packages/cli/test/harness-playback.ts")).href);

const argv = process.argv.slice(2);
const option = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
const BIN = option("--bin") ? resolve(option("--bin")) : undefined;
if (BIN === undefined) {
  console.error("usage: drive.mjs --bin <claude.exe|cli.js> [--out <dir>]");
  process.exit(2);
}
// Builds before the native packages ship cli.js, which runs under Node.
const invoke = (args) => (/\.m?js$/i.test(BIN) ? [process.execPath, [BIN, ...args]] : [BIN, args]);
// The version and help reads start Claude too: each in a run folder and
// Claude launch of its own, with its config folder made (claudeQuery).
const query = (args) => claudeQuery(...invoke(args), { parent: tmpdir(), prefix: "hkn-exec-form-query-" });
const VERSION = query(["--version"]).trim().split(" ")[0];
const HELP = query(["--help"]);
const GENERATED = argv.includes("--generated");
const OUT = join(
  resolve(option("--out") ?? join(REPO, ".capture/claude-exec-form/captured")),
  GENERATED ? `${VERSION}-generated` : VERSION,
);
const EVENTS = GENERATED ? ["SessionStart", "PreToolUse"] : ["SessionStart", "UserPromptSubmit", "PreToolUse"];

// The generated runtime's stand-in: the entry passes no event or form, so the
// probe reads the event from the payload and records what it was started as.
const GENERATED_PROBE = `import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
let raw = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) raw += chunk;
let payload = {};
try { payload = JSON.parse(raw); } catch {}
const dir = join(dirname(fileURLToPath(import.meta.url)), "markers");
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, payload.hook_event_name + "-generated.json"), JSON.stringify({
  event: payload.hook_event_name, form: "generated", argv: process.argv.slice(2),
  script: process.argv[1], cwd: process.cwd(), payloadKeys: Object.keys(payload).sort(),
}));
`;

/** A real build's Claude package: hooks/hooks.json and runtime/, from the CLI. */
function buildGenerated() {
  const { claudeHarness } = REPO_MODULES;
  const root = mkdtempSync(join(tmpdir(), "hkn-exec-form-build-"));
  const output = join(root, "claude").replaceAll("\\", "/");
  const config = join(root, "hooknostic.config.mjs");
  const entry = join(REPO, "examples/context-injection/src/hooks.ts").replaceAll("\\", "/");
  writeFileSync(
    config,
    `export default ${JSON.stringify({ entry, targets: { claude: { version: claudeHarness.recommendedRange, delivery: "package", output } } })};\n`,
  );
  execFileSync(process.execPath, [join(REPO, "packages/cli/bin/hooknostic.mjs"), "build", "--config", config], {
    cwd: REPO,
    stdio: ["ignore", "ignore", "inherit"],
  });
  return output;
}

const REPO_MODULES = GENERATED
  ? {
      ...(await import(pathToFileURL(join(REPO, "packages/adapter-claude/src/harness.ts")).href)),
      ...(await import(pathToFileURL(join(REPO, "packages/adapter-claude/src/project.ts")).href)),
    }
  : {};
const BUILT = GENERATED ? buildGenerated() : undefined;

/**
 * Lay out one route's generated entries; returns the runtime directory, where
 * the probe writes its markers.
 */
function placeGenerated(route, root, project) {
  const runtimeFile = (dir) => {
    writeFileSync(join(dir, "runtime", "hooknostic.mjs"), GENERATED_PROBE, "utf8");
    return join(dir, "runtime");
  };
  if (route === "plugin") {
    const plugin = join(root, "plugin");
    cpSync(BUILT, plugin, { recursive: true });
    return { runtime: runtimeFile(plugin), extra: ["--plugin-dir", plugin], entries: readFileSync(join(plugin, "hooks/hooks.json"), "utf8") };
  }
  const output = ".hooknostic/artifacts/claude";
  const manifest = readFileSync(join(BUILT, "hooks/hooks.json"), "utf8");
  // What sync writes: the adapter's own integration entries, merged by key.
  const integration = REPO_MODULES.projectIntegration([{ path: "hooks/hooks.json", contents: manifest }], output);
  const hooks = {};
  for (const entry of integration.entries.filter((candidate) => candidate.path === ".claude/settings.json")) {
    hooks[entry.key[1]] = [entry.value];
  }
  const settings = JSON.stringify({ hooks }, null, 2);
  mkdirSync(join(project, ".claude"), { recursive: true });
  writeFileSync(join(project, ".claude", "settings.json"), settings);
  const artifacts = join(project, output);
  mkdirSync(artifacts, { recursive: true });
  cpSync(join(BUILT, "runtime"), join(artifacts, "runtime"), { recursive: true });
  return { runtime: runtimeFile(artifacts), extra: [], entries: settings };
}

const PROBE = `import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const [event, form] = process.argv.slice(2);
let raw = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) raw += chunk;
let keys = [];
try { keys = Object.keys(JSON.parse(raw)).sort(); } catch {}
const dir = join(dirname(fileURLToPath(import.meta.url)), "markers");
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, event + "-" + form + ".json"), JSON.stringify({ event, form, argv: process.argv.slice(2), payloadKeys: keys }));
`;

function hooksFor(probe) {
  const posix = probe.replaceAll("\\", "/");
  return Object.fromEntries(
    EVENTS.map((event) => [
      event,
      [
        {
          hooks: [
            { type: "command", command: "node", args: [probe, event, "exec"], timeout: 30 },
            { type: "command", command: `node "${posix}" ${event} shell`, timeout: 30 },
          ],
        },
      ],
    ]),
  );
}

// A drive started from inside an agent session must not look like a child of
// it: the route's Claude launch (claudeLaunch) removes the session's variables
// in every spelling, and is checked for the project as the session starts.
function environment(launch, project, baseUrl) {
  return launchedEnvironment(launch, project, execFormSettings(baseUrl));
}

async function probeRoute(route) {
  const root = mkdtempSync(join(tmpdir(), `hkn-exec-form-${route}-`));
  const project = join(root, "project");
  const configDir = join(root, "config");
  const launch = claudeLaunch(root, configDir);
  mkdirSync(project, { recursive: true });
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(project, "README.md"), "# exec-form probe\n");
  writeFileSync(
    join(configDir, ".claude.json"),
    JSON.stringify({ hasCompletedOnboarding: true, customApiKeyResponses: { approved: [EXEC_FORM_KEY], rejected: [] } }),
  );
  let probeDir = join(root, "probe");
  mkdirSync(probeDir, { recursive: true });
  const probe = join(probeDir, "probe.mjs");
  writeFileSync(probe, PROBE, "utf8");
  const hooks = hooksFor(probe);
  const extra = [];
  let entries;
  if (GENERATED) {
    const placed = placeGenerated(route, root, project);
    probeDir = placed.runtime;
    extra.push(...placed.extra);
    entries = placed.entries;
  } else if (route === "plugin") {
    const plugin = join(root, "plugin");
    mkdirSync(join(plugin, ".claude-plugin"), { recursive: true });
    mkdirSync(join(plugin, "hooks"), { recursive: true });
    writeFileSync(join(plugin, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "hkn-exec-form" }));
    writeFileSync(join(plugin, "hooks", "hooks.json"), JSON.stringify({ hooks }, null, 2));
    extra.push("--plugin-dir", plugin);
  } else {
    mkdirSync(join(project, ".claude"), { recursive: true });
    writeFileSync(join(project, ".claude", "settings.json"), JSON.stringify({ hooks }, null, 2));
  }
  const playback = await startModelPlayback("anthropic-messages", "rewrite", [
    { kind: "tool", toolName: "Bash", arguments: { command: "node -e \"process.stdout.write('ok')\"", description: "exec-form probe" } },
    { kind: "text", text: "done" },
  ]);
  let result;
  let error;
  try {
    result = await runProcess(
      ...invoke([
        "-p",
        "Use the Bash tool once, then stop.",
        "--model",
        "hooknostic-playback",
        "--dangerously-skip-permissions",
        "--max-turns",
        "4",
        "--output-format",
        "stream-json",
        "--verbose",
        ...extra,
      ]),
      { cwd: project, env: environment(launch, project, playback.baseUrl), timeoutMs: 120_000 },
    );
  } catch (caught) {
    error = String(caught?.message ?? caught).slice(0, 2000);
  } finally {
    await playback.close();
  }
  const markersDir = join(probeDir, "markers");
  const markers = existsSync(markersDir)
    ? readdirSync(markersDir)
        .sort()
        .map((name) => JSON.parse(readFileSync(join(markersDir, name), "utf8")))
    : [];
  const ran = (event, form) => markers.some((marker) => marker.event === event && marker.form === form);
  // Claude's stream-json reports hook failures as hook_response lines on some builds.
  const hookErrors = `${result?.stdout ?? ""}`
    .split(/\r?\n/)
    .filter((line) => line.includes('"hook_response"') && /stderr":"[^"]/.test(line))
    .map((line) => /"stderr":"((?:[^"\\]|\\.){0,160})/.exec(line)?.[1] ?? "")
    .map((text) => text.replace(/[A-Z]:\\\\[^\s"]*/g, "<path>"));
  const forms = GENERATED ? ["generated"] : ["exec", "shell"];
  // The generated probe reports the script path the placeholder expanded to;
  // the scratch root is replaced so the record holds no machine path.
  const scrub = (value) => value?.replaceAll(root, "<scratch>").replaceAll(root.replaceAll("\\", "/"), "<scratch>");
  const summary = {
    version: VERSION,
    route,
    exit: result?.code ?? null,
    ...(error ? { error } : {}),
    ...Object.fromEntries(forms.map((form) => [form, Object.fromEntries(EVENTS.map((event) => [event, ran(event, form)]))])),
    ...(GENERATED
      ? {
          generatedScripts: [...new Set(markers.map((marker) => scrub(marker.script)))],
          generatedCwd: [...new Set(markers.map((marker) => scrub(marker.cwd)))],
          generatedArgv: markers[0]?.argv ?? null,
        }
      : { execArgv: markers.find((marker) => marker.form === "exec")?.argv.slice(1) ?? null }),
    payloadKeys: markers.find((marker) => marker.event === "PreToolUse")?.payloadKeys ?? null,
    agentRequests: playback.requests.filter((r) => Array.isArray(r?.tools) && r.tools.length > 0).length,
    hookErrors: [...new Set(hookErrors)].slice(0, 4),
  };
  const dest = join(OUT, route);
  mkdirSync(dest, { recursive: true });
  writeFileSync(join(dest, "stdout.txt"), result?.stdout ?? "", "utf8");
  writeFileSync(join(dest, "stderr.txt"), result?.stderr ?? "", "utf8");
  if (entries !== undefined) writeFileSync(join(dest, "entries.json"), scrub(entries), "utf8");
  writeFileSync(join(dest, "summary.json"), JSON.stringify(summary, null, 2) + "\n");
  const row = (form) =>
    EVENTS.map((event) => `${event}=${summary[form][event] ? "ran" : "-"}`).join(" ");
  console.log(`[claude ${VERSION} ${route}] ${forms.map((form) => `${form}: ${row(form)}`).join(" | ")}${error ? " ERROR" : ""}`);
  return summary;
}

const routes = ["project", ...(HELP.includes("--plugin-dir") ? ["plugin"] : [])];
const results = [];
for (const route of routes) results.push(await probeRoute(route));
mkdirSync(OUT, { recursive: true });
writeFileSync(
  join(OUT, "results.json"),
  JSON.stringify({ version: VERSION, generated: GENERATED, pluginDirFlag: HELP.includes("--plugin-dir"), results }, null, 2) + "\n",
);
if (!HELP.includes("--plugin-dir")) console.log(`[claude ${VERSION}] no --plugin-dir flag`);
