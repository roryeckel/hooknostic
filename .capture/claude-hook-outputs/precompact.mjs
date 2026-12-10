#!/usr/bin/env node
// Item: does a PreCompact hook's stdout (or hookSpecificOutput.additionalContext)
// reach the compaction request as instructions for the summary? See README.md.
//
//   HOOKNOSTIC_CLAUDE_BIN=<claude> node --experimental-strip-types .capture/claude-hook-outputs/precompact.mjs [--scratch <dir>] [variant...]
//
// Every child (binary discovery, --version, git init, the CLI build, Claude
// Code and its hooks) runs with HOME, USERPROFILE, APPDATA, LOCALAPPDATA, TEMP
// and TMP inside the scratch folder, asserted before Claude Code starts.
//
// Per variant, one project and five headless -p runs: a prompt, three more
// with --resume, then `/compact` (or `/compact <instructions>`) with --resume,
// the way .capture/claude-output/session-start.mjs compacts. The
// PreCompact hook answers per variant with a per-run nonce; the requests the
// loopback served during the compact run show where it went.
// Writes <out>/precompact/<version>/<variant>/summary.json (with an
// `observation` the promote script keeps) and the tee records.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  assertInsideScratch,
  claudeBinary,
  claudeVersion,
  cleanEnv,
  isolatedHome,
  outDir,
  prepareRun,
  probeEnv,
  readLabel,
  redact,
  REPO,
  runProcess,
  runnerArgs,
  scratchRoot,
  startModelPlayback,
  withValues,
  writeJson,
} from "./common.mjs";

const { claudeHarness } = await import("../../packages/adapter-claude/src/harness.ts");

const PROMPTS = 4;

const { applyClaude } = await import("../../packages/adapter-claude/src/apply.ts");
/** The stdout the Claude adapter's apply step emits for one PreCompact addContext. */
async function encodedContext(context) {
  const result = { schemaVersion: 1, event: "context.compact.before", effects: [{ hookId: "probe", effect: { kind: "addContext", context } }], errors: [] };
  return (await applyClaude(result, {}, { targetId: "claude" })).stdout;
}

const VARIANTS = {
  // Plain stdout: what the hooks reference calls instructions for the summary.
  "stdout-text": { answer: (n) => ({ $stdout: `HKN-PRECOMPACT-${n}` }) },
  // The JSON context field other events take.
  "json-context": { answer: (n) => ({ hookSpecificOutput: { hookEventName: "PreCompact", additionalContext: `HKN-PRECOMPACT-${n}` } }) },
  // Over the 10,000-character cap (2.1.314): is the tail cut?
  "stdout-long": { answer: (n) => ({ $stdout: `HKN-PRECOMPACT-HEAD-${n} ${"x".repeat(12_000)} HKN-PRECOMPACT-TAIL-${n}` }) },
  // Plain text that happens to parse as JSON: read as instructions, or as a JSON answer?
  "stdout-json-shaped": { answer: (n) => ({ $stdout: JSON.stringify({ note: `HKN-PRECOMPACT-${n}` }) }) },
  // Plain text that parses as a hook object with a control field: instructions,
  // or a decision that blocks the compaction? With leading whitespace: does
  // the runner trim before it decides the text is JSON?
  "stdout-decision-block": { answer: (n) => ({ $stdout: JSON.stringify({ decision: "block", reason: `HKN-PRECOMPACT-${n}` }) }) },
  "stdout-decision-block-spaced": { answer: (n) => ({ $stdout: `  \n${JSON.stringify({ decision: "block", reason: `HKN-PRECOMPACT-${n}` })}` }) },
  // Stderr beside stdout on exit 0: instructions too, or not? (The shim
  // reports handler errors there.)
  "stdout-and-stderr": { answer: (n) => ({ $stdout: `HKN-PRECOMPACT-${n}`, $stderr: `HKN-PRECOMPACT-STDERR-${n}` }) },
  // The same text as hooknostic context: what the adapter's apply step emits for it.
  "encoded-decision-block": { answer: async (n) => ({ $stdout: await encodedContext(JSON.stringify({ decision: "block", reason: `HKN-PRECOMPACT-${n}` })) }) },
  // Control: the user's own /compact instructions, and nothing from the hook.
  "custom-only": { answer: () => null, custom: (n) => `HKN-CUSTOM-${n}` },
  // Both together.
  "custom-and-stdout": { answer: (n) => ({ $stdout: `HKN-PRECOMPACT-${n}` }), custom: (n) => `HKN-CUSTOM-${n}` },
  // The generated PreCompact entry, built by the CLI with runtime.onHookError
  // "block", so it carries onFailure "block": does Claude take the adapter's
  // plain-stdout context as a success under that switch, or as a failure?
  "generated-block-context": { generated: "context" },
  // Control for the same build: its runtime replaced by one that exits 1, the
  // failure the switch must turn into a block (.capture/hook-on-failure).
  "generated-block-exit1": { generated: "exit1" },
};
const { cases: variants, scratch } = runnerArgs(Object.keys(VARIANTS));

// One home for this invocation, inside the scratch folder. Every child of this
// runner gets it: binary discovery, --version, each project's git init, the
// CLI build, and Claude Code with its hooks. So none reads or writes the real
// home, its application data or its temp folder.
const HOME_ENV = isolatedHome(mkdtempSync(join(scratchRoot(scratch), "home-")));
for (const folder of new Set(Object.values(HOME_ENV))) mkdirSync(folder, { recursive: true });
const childEnv = withValues(cleanEnv(), { ...HOME_ENV, DISABLE_AUTOUPDATER: "1" });
assertInsideScratch(childEnv, scratch, Object.keys(HOME_ENV));
const binary = claudeBinary(childEnv);
const version = claudeVersion(binary, childEnv);

/** The portable hook the generated cases build: one context addition, marked. */
const pluginSource = (context) => `import { addContext, definePlugin, hook } from "@hooknostic/sdk";

export default definePlugin({
  name: "precompact-onfailure",
  version: "0.0.0",
  hooks: [
    hook("context.compact.before", {
      id: "context",
      capabilities: { "context.add": "required" },
      run() {
        return addContext(${JSON.stringify(context)});
      },
    }),
  ],
});
`;

/**
 * Build the plugin with the CLI as a package, under onHookError "block", and
 * return its folder and generated PreCompact entry. Refuses an entry without
 * onFailure "block". For the exit1 control, the built runtime is then replaced
 * by one that exits 1 before Hooknostic loads, as the playback lane breaks it.
 */
function buildGenerated(r, context, failing) {
  const dir = mkdtempSync(join(r.dir, "plugin-"));
  mkdirSync(join(dir, "node_modules/@hooknostic"), { recursive: true });
  symlinkSync(join(REPO, "packages/sdk"), join(dir, "node_modules/@hooknostic/sdk"), "junction");
  writeFileSync(join(dir, "hooks.ts"), pluginSource(context), "utf8");
  const config = {
    entry: "./hooks.ts",
    runtime: { onHookError: "block" },
    targets: { claude: { version: claudeHarness.recommendedRange, delivery: "package", output: "./dist/claude" } },
  };
  writeFileSync(join(dir, "hooknostic.config.mjs"), `export default ${JSON.stringify(config, null, 2)};\n`, "utf8");
  execFileSync(process.execPath, [join(REPO, "packages/cli/bin/hooknostic.mjs"), "build", "--config", join(dir, "hooknostic.config.mjs")], { cwd: dir, env: childEnv, stdio: "pipe" });
  const pluginDir = join(dir, "dist/claude");
  const entry = JSON.parse(readFileSync(join(pluginDir, "hooks/hooks.json"), "utf8")).hooks?.PreCompact;
  if (entry?.[0]?.hooks?.[0]?.onFailure !== "block") throw new Error(`the generated PreCompact entry lacks onFailure "block": ${JSON.stringify(entry)}`);
  if (failing) writeFileSync(join(pluginDir, "runtime/hooknostic.mjs"), "process.exit(1);\n", "utf8");
  return { pluginDir, entry };
}

/** Where in each request the needle appears: system, a message role, or elsewhere. */
function where(requests, needle) {
  return requests.flatMap((body, index) => {
    const text = JSON.stringify(body);
    if (!text.includes(needle)) return [];
    const places = [];
    if (JSON.stringify(body.system ?? "").includes(needle)) places.push("system");
    (body.messages ?? []).forEach((message, at) => {
      if (JSON.stringify(message.content ?? "").includes(needle)) places.push(`${message.role}#${at}`);
    });
    const at = text.indexOf(needle);
    return [{ request: index, where: places.length > 0 ? places : ["elsewhere"], excerpt: redact(text.slice(Math.max(0, at - 200), at + needle.length + 60)) }];
  });
}

async function run(r, args, argv = []) {
  const server = await startModelPlayback("anthropic-messages", "rewrite", [{ kind: "text", text: "ready" }]);
  let result;
  try {
    const env = probeEnv(server.baseUrl, r.configDir, HOME_ENV);
    assertInsideScratch(env, scratch);
    result = await runProcess(
      binary,
      ["-p", ...args, "--model", "hooknostic-playback", "--dangerously-skip-permissions", "--output-format", "stream-json", "--verbose", "--max-turns", "2", ...argv],
      { cwd: r.project, env, timeoutMs: 180_000 },
    ).catch((error) => ({ code: "timeout", stdout: String(error.message), stderr: "" }));
  } finally {
    await server.close();
  }
  const records = result.stdout
    .split("\n")
    .filter((line) => line.trim().startsWith("{"))
    .map((line) => JSON.parse(line));
  return { result, records, requests: server.requests, sessionId: records.find((record) => record.type === "system" && record.subtype === "init")?.session_id };
}

for (const variant of variants) {
  const spec = VARIANTS[variant];
  const nonce = randomBytes(4).toString("hex");
  const answer = spec.generated === undefined ? await spec.answer(nonce) : null;
  // A generated case's PreCompact hook is the built entry, not the tee; the tee
  // still records PostCompact.
  const hooks = spec.generated === undefined ? { PreCompact: [{ label: "PreCompact" }], PostCompact: [{ label: "PostCompact" }] } : { PostCompact: [{ label: "PostCompact" }] };
  const r = prepareRun(scratchRoot(scratch), `precompact-${variant}`, hooks, { PreCompact: answer }, {}, { env: childEnv });
  const generated = spec.generated === undefined ? undefined : buildGenerated(r, `HKN-PRECOMPACT-${nonce}`, spec.generated === "exit1");
  const argv = generated === undefined ? [] : ["--plugin-dir", generated.pluginDir];
  // 2.1.238 refuses to compact a session this short ("Not enough messages to
  // compact.") after two exchanges, so every variant sends four first.
  const first = await run(r, ["Reply with the single word ready."], argv);
  const more = [];
  for (let prompt = 1; prompt < PROMPTS && first.sessionId !== undefined; prompt += 1) {
    more.push(await run(r, ["Reply with the single word ready.", "--resume", first.sessionId], argv));
  }
  const custom = spec.custom?.(nonce);
  const compact = first.sessionId === undefined ? undefined : await run(r, [custom === undefined ? "/compact" : `/compact ${custom}`, "--resume", first.sessionId], argv);
  const pre = readLabel(r.captured, "PreCompact");
  const post = readLabel(r.captured, "PostCompact");
  const needles = { hook: `HKN-PRECOMPACT-${nonce}`, head: `HKN-PRECOMPACT-HEAD-${nonce}`, tail: `HKN-PRECOMPACT-TAIL-${nonce}`, custom: `HKN-CUSTOM-${nonce}`, stderr: `HKN-PRECOMPACT-STDERR-${nonce}` };
  const found = Object.fromEntries(Object.entries(needles).map(([key, needle]) => [key, where(compact?.requests ?? [], needle)]));
  const observation = {
    emitted: generated !== undefined ? (spec.generated === "exit1" ? { runtime: "process.exit(1)" } : { addContext: `HKN-PRECOMPACT-${nonce}` }) : answer === null ? null : answer.$stdout !== undefined ? { stdout: `${answer.$stdout.slice(0, 60)}… (${answer.$stdout.length} chars)` } : answer,
    ...(generated === undefined
      ? {}
      : {
          // The built entry as Claude Code read it from hooks/hooks.json.
          generatedPreCompact: JSON.parse(redact(JSON.stringify(generated.entry))),
          // Every line of the compact run's stream and stderr that mentions a
          // hook, a failure or compaction: where a failure would be reported.
          hookReports: [...(compact?.result.stdout ?? "").split("\n"), ...(compact?.result.stderr ?? "").split("\n")]
            .filter((line) => /hook|onFailure|fail|block|compact/i.test(line))
            .map((line) => redact(line).slice(0, 600)),
          compactStderr: redact(compact?.result.stderr ?? "").slice(-800),
        }),
    customInstructions: custom ?? null,
    exits: [first.result.code, ...more.map((entry) => entry.result.code), compact?.result.code],
    preCompact: pre.map(({ received }) => ({ trigger: received?.trigger, custom_instructions: received?.custom_instructions, keys: Object.keys(received ?? {}) })),
    postCompactFired: post.length,
    compactRequests: (compact?.requests ?? []).map((body, index) => ({ index, tools: Array.isArray(body.tools) ? body.tools.length : 0, messages: (body.messages ?? []).length })),
    found: Object.fromEntries(Object.entries(found).map(([key, matches]) => [key, matches.map(({ request, where: places }) => ({ request, where: places }))])),
    compactResult: compact?.records.filter((record) => record.type === "result").map((record) => ({ subtype: record.subtype, result: String(record.result ?? "").slice(0, 200) })),
  };
  const dest = outDir("precompact", version, variant);
  writeJson(join(dest, "summary.json"), { harness: "claude", version, platform: process.platform, variant, nonce, observation, excerpts: found });
  if (compact !== undefined) {
    writeFileSync(join(dest, "compact-stream.jsonl"), redact(compact.result.stdout), "utf8");
    writeJson(join(dest, "compact-requests.json"), compact.requests);
  }
  cpSync(r.captured, join(dest, "captured"), { recursive: true });
  const brief = (key) => observation.found[key].map((match) => `${match.request}:${match.where.join("+")}`).join(",") || "-";
  console.log(
    `[${version} ${variant}] exits=${observation.exits} PreCompact=${pre.length} trigger=${pre[0]?.received?.trigger} hook=${brief("hook")} head=${brief("head")} tail=${brief("tail")} custom=${brief("custom")} PostCompact=${post.length} result=${JSON.stringify(observation.compactResult)}`,
  );
}
