#!/usr/bin/env node
// Item: does `hookSpecificOutput.additionalContext` from a PermissionRequest
// hook reach the model? See README.md.
//
//   HOOKNOSTIC_CLAUDE_BIN=<claude> node --experimental-strip-types .capture/claude-hook-surface/permission-context-pty.mjs [variant...]
//   variant: allow-context | deny-context | context-only   (default: all three)
//
// Starts the interactive TUI under node-pty in the prompting mode
// (`--permission-mode manual`, as the playback pty lane does), walks the
// first-run dialogs (a reduced copy of the lane's walk), sends a prompt whose
// scripted Bash call trips a permission prompt, and answers it as the variant
// says. Each string a hook emits carries a per-run nonce, so a match in a
// recorded model request names the channel that delivered it. Two controls ride
// along: UserPromptSubmit and PreToolUse each return their own
// additionalContext, so a run shows the search finds a delivered context. After
// the turn ends a second prompt is sent, so a context queued for a later turn
// would be seen too.
//
// Writes <out>/permission-context-pty/<version>/<variant>/ (summary.json, the
// tee records, the recorded model requests and the final rendered screen).
import { randomBytes } from "node:crypto";
import { cpSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

import {
  claudeBinary,
  claudeVersion,
  outDir,
  prepareRun,
  probeEnv,
  readLabel,
  readMarker,
  redact,
  REPO,
  requestsCarrying,
  scratchRoot,
  startModelPlayback,
  writeJson,
} from "./common.mjs";
import { parseRunnerArgs } from "./args.mjs";

// Read before anything starts Claude: the version probe below comes first.
const VARIANT_NAMES = ["allow-context", "deny-context", "context-only"];
const { scratch, cases: variants } = parseRunnerArgs(process.argv.slice(2), VARIANT_NAMES);

const requireCli = createRequire(join(REPO, "packages/cli/package.json"));
const pty = requireCli("node-pty");
const { Terminal } = requireCli("@xterm/headless");

const binary = claudeBinary();
const version = claudeVersion(binary);
const MARKER = "hkn-pty-marker.txt";
const SETTLE_MS = 600;
const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));

const VARIANTS = {
  "allow-context": (n) => ({
    hookSpecificOutput: {
      hookEventName: "PermissionRequest",
      decision: { behavior: "allow" },
      additionalContext: `HKN-PR-CONTEXT-${n}`,
    },
  }),
  "deny-context": (n) => ({
    hookSpecificOutput: {
      hookEventName: "PermissionRequest",
      decision: { behavior: "deny", message: `HKN-PR-DENY-${n}` },
      additionalContext: `HKN-PR-CONTEXT-${n}`,
    },
  }),
  // What the adapter emits for a portable addContext alone on this event: no
  // decision, so the native prompt stays and the drive approves it.
  "context-only": (n) => ({
    hookSpecificOutput: { hookEventName: "PermissionRequest", additionalContext: `HKN-PR-CONTEXT-${n}` },
  }),
};
if (JSON.stringify(Object.keys(VARIANTS)) !== JSON.stringify(VARIANT_NAMES)) throw new Error("VARIANT_NAMES must list VARIANTS");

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

const flat = (text) => text.replace(/\s+/g, "");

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
    else if (mainPromptVisible(screen())) return [...handled];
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

async function run(variant) {
  const nonce = randomBytes(4).toString("hex");
  const permissionAnswer = VARIANTS[variant](nonce);
  const controls = {
    UserPromptSubmit: { hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: `HKN-UPS-CONTEXT-${nonce}` } },
    PreToolUse: { hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: `HKN-PTU-CONTEXT-${nonce}` } },
  };
  const r = prepareRun(
    scratchRoot(scratch),
    `pty-${variant}`,
    {
      UserPromptSubmit: [{ label: "UserPromptSubmit" }],
      PreToolUse: [{ label: "PreToolUse" }],
      PermissionRequest: [{ label: "PermissionRequest" }],
      PostToolUse: [{ label: "PostToolUse" }],
    },
    { ...controls, PermissionRequest: permissionAnswer },
  );
  const server = await startModelPlayback("anthropic-messages", "rewrite", [
    { kind: "tool", disposition: "rewrite", marker: MARKER },
    { kind: "text", text: "first turn complete" },
    { kind: "text", text: "second turn complete" },
  ]);
  const screen = createScreen();
  const argv = ["--permission-mode", "manual", "--model", "hooknostic-playback"];
  const options = { name: "xterm-256color", cols: 110, rows: 34, cwd: r.project, env: probeEnv(server.baseUrl, r.configDir) };
  const term =
    process.platform === "win32" && /\.(?:cmd|bat)$/i.test(binary)
      ? pty.spawn(process.env["ComSpec"] ?? "cmd.exe", ["/d", "/c", binary, ...argv], options)
      : pty.spawn(binary, argv, options);
  let raw = "";
  term.onData((data) => {
    raw += data;
    void screen.write(data);
  });
  const summary = { harness: "claude", version, platform: process.platform, variant, nonce, emitted: permissionAnswer, steps: [] };
  const note = (step) => {
    summary.steps.push({ ...step, at: server.requests.length });
  };
  try {
    summary.firstRunDialogs = await walk(term, screen.read);
    await sleep(1_500);
    term.write("Use the shell tool once to create the marker file.\r");
    note({ step: "prompt-1" });
    let prompted = false;
    const turnOne = await until(() => {
      if (!prompted && flat(screen.read()).includes("Doyouwanttoproceed")) prompted = true;
      return server.turnCount >= 2 || (prompted && variant === "context-only");
    }, 60_000);
    if (variant === "context-only") {
      note({ step: "native-prompt", rendered: prompted });
      if (prompted) {
        await sleep(SETTLE_MS * 2);
        await select(term, screen.read, "Yes");
        note({ step: "approved-native-prompt" });
      }
      await until(() => server.turnCount >= 2, 45_000);
    }
    note({ step: "turn-1-done", completed: server.turnCount >= 2, turnOne });
    await sleep(3_000);
    // A second turn, so a context the harness queued for a later turn shows up.
    term.write("Reply with the single word ready.\r");
    note({ step: "prompt-2" });
    await until(() => server.requests.length > summary.steps.at(-1).at && server.turnCount >= 3, 45_000);
    await sleep(3_000);
    note({ step: "done" });
  } catch (error) {
    summary.error = String(error?.message ?? error);
  } finally {
    try {
      term.kill();
    } catch {
      // already gone
    }
    await server.close();
  }
  const permission = readLabel(r.captured, "PermissionRequest");
  const flatRaw = flat(screen.read());
  summary.permissionRequestFired = permission.length;
  summary.permissionRequestKeys = permission.map(({ received }) => Object.keys(received ?? {}));
  summary.permissionMode = permission[0]?.received?.permission_mode;
  summary.marker = readMarker(r.project, MARKER);
  summary.modelRequests = server.requests.length;
  summary.agentTurns = server.turnCount;
  summary.playbackErrors = server.errors;
  summary.delivered = {
    permissionRequestContext: requestsCarrying(server.requests, `HKN-PR-CONTEXT-${nonce}`),
    permissionRequestDenyMessage: requestsCarrying(server.requests, `HKN-PR-DENY-${nonce}`),
    controlUserPromptSubmitContext: requestsCarrying(server.requests, `HKN-UPS-CONTEXT-${nonce}`),
    controlPreToolUseContext: requestsCarrying(server.requests, `HKN-PTU-CONTEXT-${nonce}`),
  };
  summary.contextOnScreen = flatRaw.includes(`HKN-PR-CONTEXT-${nonce}`) || flat(raw).includes(`HKN-PR-CONTEXT-${nonce}`);
  summary.hookErrorOnScreen = /hook.{0,40}(?:error|invalid|validation)/i.test(raw.replace(/\u001b\[[0-9;?>]*[ -/]*[@-~]/g, ""));
  const dest = outDir("permission-context-pty", version, variant);
  writeJson(join(dest, "summary.json"), summary);
  // The rendered screen only: the raw terminal stream splits paths with escape
  // sequences, which the fail-closed redaction rightly refuses to guess about.
  writeFileSync(join(dest, "screen.txt"), redact(screen.read()), "utf8");
  writeJson(join(dest, "requests.json"), server.requests);
  cpSync(r.captured, join(dest, "captured"), { recursive: true });
  screen.dispose();
  const d = summary.delivered;
  console.log(
    `[${version} ${variant}] PR=${permission.length} mode=${summary.permissionMode} marker=${summary.marker} turns=${server.turnCount} ` +
      `PRctx=${d.permissionRequestContext.map((m) => m.index)} deny=${d.permissionRequestDenyMessage.map((m) => m.index)} ` +
      `UPS=${d.controlUserPromptSubmitContext.map((m) => m.index)} PTU=${d.controlPreToolUseContext.map((m) => m.index)} ` +
      `hookError=${summary.hookErrorOnScreen}${summary.error ? ` error=${summary.error}` : ""}`,
  );
}

for (const variant of variants) await run(variant);
