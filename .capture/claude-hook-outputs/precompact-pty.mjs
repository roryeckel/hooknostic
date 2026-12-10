#!/usr/bin/env node
// Interactive companion of precompact.mjs, for builds whose headless `-p`
// refuses to compact a short session (2.1.238: "Not enough messages to
// compact." after four resumed exchanges). Starts the TUI under node-pty
// against the loopback model, walks the first-run dialogs (a reduced copy of
// the playback lane's walk), sends three prompts, then `/compact` (or
// `/compact <instructions>`), and reads the requests served from then on.
//
//   HOOKNOSTIC_CLAUDE_BIN=<claude> node --experimental-strip-types .capture/claude-hook-outputs/precompact-pty.mjs [--scratch <dir>] [variant...]
//
// Writes <out>/precompact-pty/<version>/<variant>/summary.json (with an
// `observation`), the compaction requests and the tee records.
import { randomBytes } from "node:crypto";
import { cpSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

import { claudeBinary, claudeVersion, cleanEnv, outDir, prepareRun, probeEnv, readLabel, redact, REPO, runnerArgs, scratchRoot, startModelPlayback, writeJson } from "./common.mjs";

const requireCli = createRequire(join(REPO, "packages/cli/package.json"));
const pty = requireCli("node-pty");
const { Terminal } = requireCli("@xterm/headless");

// The children before Claude Code (discovery, --version, git init) run in the
// inherited environment minus credentials and session variables, not an
// isolated home: this runner does not isolate one (README.md).
const childEnv = cleanEnv();
const binary = claudeBinary(childEnv);
const version = claudeVersion(binary, childEnv);
const SETTLE_MS = 600;

const { applyClaude } = await import("../../packages/adapter-claude/src/apply.ts");
/** The stdout the Claude adapter's apply step emits for one PreCompact addContext. */
async function encodedContext(context) {
  const result = { schemaVersion: 1, event: "context.compact.before", effects: [{ hookId: "probe", effect: { kind: "addContext", context } }], errors: [] };
  return (await applyClaude(result, {}, { targetId: "claude" })).stdout;
}
const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));

const VARIANTS = {
  "stdout-text": { answer: (n) => ({ $stdout: `HKN-PRECOMPACT-${n}` }) },
  "json-context": { answer: (n) => ({ hookSpecificOutput: { hookEventName: "PreCompact", additionalContext: `HKN-PRECOMPACT-${n}` } }) },
  "stdout-decision-block": { answer: (n) => ({ $stdout: JSON.stringify({ decision: "block", reason: `HKN-PRECOMPACT-${n}` }) }) },
  "stdout-decision-block-spaced": { answer: (n) => ({ $stdout: `  \n${JSON.stringify({ decision: "block", reason: `HKN-PRECOMPACT-${n}` })}` }) },
  "stdout-and-stderr": { answer: (n) => ({ $stdout: `HKN-PRECOMPACT-${n}`, $stderr: `HKN-PRECOMPACT-STDERR-${n}` }) },
  "encoded-decision-block": { answer: async (n) => ({ $stdout: await encodedContext(JSON.stringify({ decision: "block", reason: `HKN-PRECOMPACT-${n}` })) }) },
  "custom-only": { answer: () => null, custom: (n) => `HKN-CUSTOM-${n}` },
  "custom-and-stdout": { answer: (n) => ({ $stdout: `HKN-PRECOMPACT-${n}` }), custom: (n) => `HKN-CUSTOM-${n}` },
};
const { cases: variants, scratch } = runnerArgs(Object.keys(VARIANTS));

const flat = (text) => text.replace(/\s+/g, "");

function createScreen() {
  const terminal = new Terminal({ cols: 110, rows: 34, allowProposedApi: true });
  return {
    write: (data) => new Promise((resolveWrite) => terminal.write(data, resolveWrite)),
    read: () => {
      const buffer = terminal.buffer.active;
      return Array.from({ length: terminal.rows }, (_, row) => buffer.getLine(buffer.baseY + row)?.translateToString(true) ?? "").join("\n");
    },
    dispose: () => terminal.dispose(),
  };
}

function mainPromptVisible(screen) {
  const current = flat(screen).slice(-2500);
  const marker = Math.max(current.lastIndexOf("❯"), current.lastIndexOf(">"));
  if (marker === -1) return false;
  return !/^(?:\d+\.?)?(?:Yes|No|Claudeaccount|AnthropicConsoleaccount|3rd-partyplatform)/.test(current.slice(marker + 1));
}

async function select(term, screen, wanted) {
  const selectedNow = () => {
    const current = flat(screen()).slice(-2500);
    const marker = Math.max(current.lastIndexOf("❯"), current.lastIndexOf(">"));
    return marker !== -1 && current.slice(marker + 1).replace(/^[0-9]*\.?/, "").startsWith(wanted);
  };
  for (let attempt = 0; attempt < 6 && !selectedNow(); attempt += 1) {
    term.write("\u001b[A");
    await sleep(SETTLE_MS);
  }
  if (!selectedNow()) throw new Error(`could not select ${wanted}`);
  term.write("\r");
  await sleep(SETTLE_MS);
}

async function walk(term, screen, timeoutMs = 60_000) {
  const handled = new Set();
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const current = flat(screen());
    const once = (key) => !handled.has(key) && handled.add(key);
    if (!handled.has("theme") && current.includes("Choosethetextstyle") && once("theme")) term.write("\r");
    else if (!handled.has("api-key") && current.includes("DoyouwanttousethisAPIkey") && once("api-key")) await select(term, screen, "Yes");
    else if (current.includes("Selectloginmethod:")) throw new Error("reached login onboarding");
    else if (!handled.has("security") && current.includes("PressEnte") && once("security")) term.write("\r");
    else if (!handled.has("terminal-setup") && current.includes("terminalsetup?") && once("terminal-setup")) term.write("\r");
    else if (!handled.has("trust") && current.includes("Quicksafetycheck") && once("trust")) await select(term, screen, "Yes,Itrustthisfolder");
    else if (mainPromptVisible(screen())) return;
    await sleep(400);
  }
  throw new Error("first-run walk timed out");
}

async function until(predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await sleep(250);
  }
  return false;
}

function where(requests, needle) {
  return requests.flatMap((body, index) => {
    const text = JSON.stringify(body);
    if (!text.includes(needle)) return [];
    const places = [];
    if (JSON.stringify(body.system ?? "").includes(needle)) places.push("system");
    (body.messages ?? []).forEach((message, at) => {
      if (JSON.stringify(message.content ?? "").includes(needle)) places.push(`${message.role}#${at}`);
    });
    return [{ request: index, where: places.length > 0 ? places : ["elsewhere"] }];
  });
}

for (const variant of variants) {
  const spec = VARIANTS[variant];
  const nonce = randomBytes(4).toString("hex");
  const answer = await spec.answer(nonce);
  const r = prepareRun(scratchRoot(scratch), `precompact-pty-${variant}`, { PreCompact: [{ label: "PreCompact" }], PostCompact: [{ label: "PostCompact" }] }, { PreCompact: answer }, {}, { env: childEnv });
  const server = await startModelPlayback("anthropic-messages", "rewrite", [{ kind: "text", text: "ready" }]);
  const screen = createScreen();
  const argv = ["--model", "hooknostic-playback"];
  const options = { name: "xterm-256color", cols: 110, rows: 34, cwd: r.project, env: probeEnv(server.baseUrl, r.configDir) };
  const term =
    process.platform === "win32" && /\.(?:cmd|bat)$/i.test(binary)
      ? pty.spawn(process.env["ComSpec"] ?? "cmd.exe", ["/d", "/c", binary, ...argv], options)
      : pty.spawn(binary, argv, options);
  term.onData((data) => void screen.write(data));
  const custom = spec.custom?.(nonce);
  let compactFrom = -1;
  let error;
  try {
    await walk(term, screen.read);
    await sleep(1_500);
    for (let prompt = 0; prompt < 3; prompt += 1) {
      const from = server.requests.length;
      term.write("Reply with the single word ready.");
      await sleep(SETTLE_MS * 2);
      term.write("\r");
      await until(() => server.requests.length > from, 45_000);
      await sleep(3_000);
    }
    compactFrom = server.requests.length;
    term.write(custom === undefined ? "/compact" : `/compact ${custom}`);
    await sleep(SETTLE_MS * 2);
    term.write("\r");
    await until(() => readLabel(r.captured, "PreCompact").length > 0, 45_000);
    await until(() => server.requests.length > compactFrom, 45_000);
    await sleep(8_000);
  } catch (caught) {
    error = String(caught?.message ?? caught);
  } finally {
    try {
      term.kill();
    } catch {
      // already gone
    }
    await server.close();
  }
  const compactRequests = compactFrom < 0 ? [] : server.requests.slice(compactFrom);
  const pre = readLabel(r.captured, "PreCompact");
  const needles = { hook: `HKN-PRECOMPACT-${nonce}`, custom: `HKN-CUSTOM-${nonce}`, stderr: `HKN-PRECOMPACT-STDERR-${nonce}` };
  const observation = {
    surface: "interactive pty",
    emitted: answer,
    customInstructions: custom ?? null,
    preCompact: pre.map(({ received }) => ({ trigger: received?.trigger, custom_instructions: received?.custom_instructions, keys: Object.keys(received ?? {}) })),
    postCompactFired: readLabel(r.captured, "PostCompact").length,
    compactRequests: compactRequests.map((body, index) => ({ index, tools: Array.isArray(body.tools) ? body.tools.length : 0, messages: (body.messages ?? []).length, additionalInstructions: JSON.stringify(body).includes("Additional Instructions") })),
    found: Object.fromEntries(Object.entries(needles).map(([key, needle]) => [key, where(compactRequests, needle)])),
    ...(error ? { error } : {}),
  };
  const dest = outDir("precompact-pty", version, variant);
  writeJson(join(dest, "summary.json"), { harness: "claude", version, platform: process.platform, variant, nonce, observation });
  try {
    writeJson(join(dest, "compact-requests.json"), compactRequests);
  } catch {
    // Diagnostics only, like the screen below: kept out when unredactable.
  }
  // A path the TUI wraps across lines is one the fail-closed redaction refuses
  // to guess about; the screen is diagnostics only, so it is then left out.
  try {
    writeFileSync(join(dest, "screen.txt"), redact(screen.read()), "utf8");
  } catch {
    writeFileSync(join(dest, "screen.txt"), "(screen omitted: it holds a path the redaction cannot place)\n", "utf8");
  }
  cpSync(r.captured, join(dest, "captured"), { recursive: true });
  screen.dispose();
  const brief = (key) => observation.found[key].map((match) => `${match.request}:${match.where.join("+")}`).join(",") || "-";
  console.log(
    `[${version} ${variant}] PreCompact=${pre.length} postCompact=${observation.postCompactFired} requests=${compactRequests.length} hook=${brief("hook")} custom=${brief("custom")}${error ? ` error=${error}` : ""}`,
  );
}
