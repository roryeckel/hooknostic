#!/usr/bin/env node
// Does Claude Code or GitHub Copilot CLI accept a hook reply that carries an
// unpaired surrogate escape (`\ud83d` with no low half)? Codex refuses one
// (.capture/codex-reply-acceptance). Each case registers one PreToolUse probe
// that prints an exact reply, written with JSON.stringify, which escapes a lone
// surrogate as `\ud83d`. The scripted model makes one shell call that writes a
// marker. Observed by effect, over the loopback model, no model spend:
// whether the call ran, and whether the reply's text reached the model, with
// the surrogate as sent, replaced by U+FFFD, or not at all.
//
//   node .capture/reply-surrogates/drive.mjs --harness claude|copilot --bin <exe>
//
// Writes captured/<harness>/<version>/<case>/ (git-ignored) and results-<harness>-<version>.json beside this script.
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { launchedEnvironment } from "../../scripts/isolated-launch.mjs";
import { claudeLaunch, claudeQuery } from "../claude-launch.mjs";
import { copilotSurrogateEnvironment, copilotSurrogateLaunch } from "./copilot-env.mjs";
import { SURROGATE_DROP, surrogateSettings } from "./environment.mjs";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const REPO = resolve(HERE, "../..");
register(new URL("../../scripts/ts-resolve-hook.mjs", import.meta.url).href);
const { runProcess, startModelPlayback } = await import(pathToFileURL(join(REPO, "packages/cli/test/harness-playback.ts")).href);
const { copilotVersion, runInLaunch } = await import(
  pathToFileURL(join(REPO, ".capture/copilot/isolation.mjs")).href
);

const argv = process.argv.slice(2);
const option = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
const HARNESS = option("--harness");
const BIN = option("--bin") ? resolve(option("--bin")) : undefined;
if ((HARNESS !== "claude" && HARNESS !== "copilot") || BIN === undefined) {
  console.error("usage: drive.mjs --harness claude|copilot --bin <exe> [--scratch <dir>]");
  process.exit(2);
}
// Where each case's own folder is made (.capture/README.md): under --scratch,
// resolved against this process's working folder, or else the system temp
// folder. Every case gets a fresh subfolder there, and the harness runs in its
// project/ folder.
if (argv.includes("--scratch") && !option("--scratch")) {
  console.error("--scratch needs a folder");
  process.exit(2);
}
const SCRATCH = option("--scratch") ? resolve(option("--scratch")) : tmpdir();
mkdirSync(SCRATCH, { recursive: true });
// The version in a scratch folder of its own: Copilot's in a Copilot launch
// of its own (isolation.mjs), Claude's in a Claude launch of its own with its
// config folder made (claudeQuery). Both drop an enclosing session's AI_AGENT
// and TRACEPARENT.
function claudeVersion() {
  return claudeQuery(BIN, ["--version"], { parent: SCRATCH, prefix: "hkn-surrogate-version-", drop: [...SURROGATE_DROP] });
}
const VERSION =
  /\d+\.\d+\.\d+/.exec(
    HARNESS === "copilot" ? copilotVersion(BIN, SCRATCH, { drop: [...SURROGATE_DROP] }) : claudeVersion(),
  )?.[0] ?? "unknown";
const OUT = join(HERE, "captured", HARNESS, VERSION);
const MARKER = "hkn-surrogate-marker.txt";
const HIGH = "\ud83d";

/** PreToolUse replies, in each harness's own output shape. */
const CASES =
  HARNESS === "claude"
    ? [
        { id: "context-lone", reply: { hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: `HKN-CTX${HIGH}` } } },
        { id: "context-pair", reply: { hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: "HKN-CTX👋" } } },
        {
          id: "deny-lone",
          reply: { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: `HKN-DENY${HIGH}` } },
        },
      ]
    : [
        { id: "context-lone", reply: { additionalContext: `HKN-CTX${HIGH}` } },
        { id: "context-pair", reply: { additionalContext: "HKN-CTX👋" } },
        { id: "deny-lone", reply: { permissionDecision: "deny", permissionDecisionReason: `HKN-DENY${HIGH}` } },
      ];

const probeSource = (reply) => `import { appendFileSync } from "node:fs";
let raw = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) raw += chunk;
appendFileSync(process.env.HKN_SURROGATE_LOG, raw.length + "\\n");
process.stdout.write(${JSON.stringify(JSON.stringify(reply))});
`;

/** Where a marker string shows up in the model requests, and what follows it. */
function seenAs(requests, marker) {
  const found = new Set();
  const walk = (value) => {
    if (typeof value === "string") {
      for (let at = value.indexOf(marker); at !== -1; at = value.indexOf(marker, at + 1)) {
        const next = value.charCodeAt(at + marker.length);
        const after = value.charCodeAt(at + marker.length + 1);
        if (next >= 0xd800 && next <= 0xdbff && after >= 0xdc00 && after <= 0xdfff) found.add("pair");
        else if (next >= 0xd800 && next <= 0xdfff) found.add("lone surrogate");
        else if (next === 0xfffd) found.add("U+FFFD");
        else found.add("other");
      }
    } else if (Array.isArray(value)) value.forEach(walk);
    else if (value && typeof value === "object") Object.values(value).forEach(walk);
  };
  walk(requests);
  return [...found];
}

/**
 * The case's environment for a start in its project. A Claude case: its
 * Claude launch (claudeLaunch, in the case's root, CLAUDE_CONFIG_DIR its home),
 * checked for the project, with the case's settings over it, and none of the
 * driver's own inherited families (SURROGATE_DROP: every GH_*, GITHUB_*,
 * CODEX_* and COPILOT_* name), as its --version read. A Copilot case: its
 * Copilot launch (copilot-env.mjs: COPILOT_HOME its home, the launch's own
 * folders in <root>/tmp, the same families dropped), checked for the project.
 */
function environment(root, home, project, baseUrl) {
  return HARNESS === "copilot"
    ? copilotSurrogateEnvironment({ root, home, project, baseUrl })
    : launchedEnvironment(
        claudeLaunch(root, home, { drop: [...SURROGATE_DROP] }),
        project,
        surrogateSettings({ harness: HARNESS, root, home, baseUrl }),
      );
}

const results = [];
for (const c of CASES) {
  const root = mkdtempSync(join(SCRATCH, `hkn-surrogate-${HARNESS}-`));
  const project = join(root, "project");
  const home = join(root, "home");
  mkdirSync(project);
  mkdirSync(home);
  // Every case's Git setup in the case's own launch, checked for the project
  // as it starts (isolation.mjs, runInLaunch).
  const launch =
    HARNESS === "copilot" ? copilotSurrogateLaunch({ root, home }) : claudeLaunch(root, home, { drop: [...SURROGATE_DROP] });
  runInLaunch(launch, "git", ["init", "-q"], { cwd: project });
  const probe = join(root, "probe.mjs");
  writeFileSync(probe, probeSource(c.reply), "utf8");
  if (HARNESS === "claude") {
    mkdirSync(join(project, ".claude"));
    const hooks = { PreToolUse: [{ hooks: [{ type: "command", command: "node", args: [probe], timeout: 30 }] }] };
    writeFileSync(join(project, ".claude", "settings.json"), JSON.stringify({ hooks }, null, 2));
    writeFileSync(
      join(home, ".claude.json"),
      JSON.stringify({ hasCompletedOnboarding: true, customApiKeyResponses: { approved: ["hkn-surrogate"], rejected: [] } }),
    );
  } else {
    mkdirSync(join(project, ".github", "hooks"), { recursive: true });
    const hooks = { preToolUse: [{ type: "command", exec: "node", args: [probe], timeoutSec: 30 }] };
    writeFileSync(join(project, ".github", "hooks", "probe.json"), JSON.stringify({ version: 1, hooks }, null, 2));
  }
  const command = `node -e "require('node:fs').writeFileSync('${MARKER}','ran')"`;
  const playback = await startModelPlayback(HARNESS === "claude" ? "anthropic-messages" : "openai-chat", "rewrite", [
    HARNESS === "claude"
      ? { kind: "tool", toolName: "Bash", arguments: { command, description: "surrogate probe" } }
      : { kind: "tool", arguments: { command, description: "surrogate probe" } },
    { kind: "text", text: "done" },
  ]);
  let result;
  let error;
  try {
    const prompt = "Use the shell tool once to write the marker file, then stop.";
    const args =
      HARNESS === "claude"
        ? ["-p", prompt, "--model", "hooknostic-playback", "--dangerously-skip-permissions", "--max-turns", "4", "--output-format", "stream-json", "--verbose"]
        : ["--trust-folder", "--allow-all-tools", "--disable-client-telemetry", "--no-auto-update", "-p", prompt];
    result = await runProcess(BIN, args, { cwd: project, env: environment(root, home, project, playback.baseUrl), timeoutMs: 120_000 });
  } catch (caught) {
    error = String(caught?.message ?? caught).slice(0, 2000);
  } finally {
    await playback.close();
  }
  const marker = c.id.startsWith("deny") ? "HKN-DENY" : "HKN-CTX";
  const summary = {
    harness: HARNESS,
    version: VERSION,
    case: c.id,
    exit: result?.code ?? null,
    ...(error ? { error } : {}),
    hookRan: existsSync(join(root, "probe.log")),
    callRan: existsSync(join(project, MARKER)),
    agentRequests: playback.requests.filter((r) => Array.isArray(r?.tools) && r.tools.length > 0).length,
    textReachedModelAs: seenAs(playback.requests, marker),
    // What the harness itself said about the hook: Claude's tool result, as its
    // stream-json prints it (escapes kept), and Copilot's denial line.
    harnessSaid: [
      ...new Set(
        [
          ...`${result?.stdout ?? ""}\n${result?.stderr ?? ""}`.matchAll(
            /PreToolUse:\w+ hook error: (?:[^"\\]|\\.)*|Denied by preToolUse hook: [^\r\n]*|[^\r\n"]*hook[^\r\n"]*(?:invalid|failed|parse)[^\r\n"]*/gi,
          ),
        ].map((match) => match[0].trim().slice(0, 200)),
      ),
    ],
  };
  mkdirSync(join(OUT, c.id), { recursive: true });
  writeFileSync(join(OUT, c.id, "stdout.txt"), result?.stdout ?? "", "utf8");
  writeFileSync(join(OUT, c.id, "stderr.txt"), result?.stderr ?? "", "utf8");
  writeFileSync(join(OUT, c.id, "requests.json"), JSON.stringify(playback.requests, null, 2) + "\n");
  results.push(summary);
  console.log(
    `[${HARNESS} ${VERSION} ${c.id}] exit=${summary.exit} hookRan=${summary.hookRan} callRan=${summary.callRan} ` +
      `agentRequests=${summary.agentRequests} textReachedModelAs=${summary.textReachedModelAs.join(",") || "-"}${error ? " ERROR" : ""}`,
  );
}
writeFileSync(join(HERE, `results-${HARNESS}-${VERSION}.json`), JSON.stringify(results, null, 2) + "\n");
