// Interactive approval capture for GitHub Copilot CLI.
//
// usage: node [--experimental-strip-types] .capture/copilot/interactive-approval-probe.mjs allow|deny|no|esc [--loopback] [--pass NAME[,NAME...]] [--no-plan PLAN]
//
// --no-plan (the no mode only) names the keys No is answered with
// (approval-dialog.mjs NO_PLANS; down-enter by default). A plan other than the
// default is named in both of its folders: its run folder
// (hkn-copilot-approval-no-<plan>-XXXXXX in the temporary folder, new for
// every run) and captured/interactive-approval-no-<plan>[-loopback].
//
// A preToolUse hook returns permissionDecision "ask". The probe drives the
// real TUI under node-pty, answers the native "Hook permission request"
// dialog, and asserts the structured session log: an approved ask runs the
// command, a denied ask does not. `allow` selects Yes; `no` selects No;
// `esc` presses Esc on the dialog; `deny` (the 1.0.101 run) selects No and
// then presses Esc. Each run also records how many model requests followed
// the answer, which shows whether the agent kept going.
//
// Every key goes only once the screen shows the dialog ready for it (the
// cursor ❯ on the choice it answers; approval-dialog.mjs). After No and Enter
// the probe waits for the dialog to close or a reason/feedback input to
// appear, and confirms a close only by the session log's denial of that very
// request; a visible reason input takes precedence. It records the answer in
// evidence.json and after-no.txt the moment it is known, and types no reason.
// On Windows the whole run is created inside a named Job Object, atomically
// (job-launch.mjs), through an entry point that verifies the job before it
// does anything, so Copilot's tree is in it from birth; when the run exits the job is ended and must report no active process within a
// bound. Inside the run, teardown runs on every path, after the evidence
// writes even if one fails: /exit only when the dialog is known resolved,
// then the terminal, bounded. A teardown that times out exits 3, labelled.
// A No that shows a reason input, recorded and left unanswered, exits 4, but
// only with every evidence write done and a clean teardown; a failed write is 1.
// A second Enter for the prompt goes only on positive evidence that it is
// still unsubmitted. The probe's folder is cleared with retries, and a
// folder still held fails with the likely cause.
//
// Without --loopback the session uses the model provider the variables named
// with --pass configure; the 1.0.101 capture, before this isolation, used the
// one the shell configured. Either way the session runs under a scratch account
// (isolation.mjs) and gets nothing else from the shell. With --loopback the model
// is the loopback playback server, which scripts the shell call, every
// inherited COPILOT_* variable is dropped and nothing is spent; it needs
// --experimental-strip-types. COPILOT_BINARY selects the build.
// The terminal is owned by a host process of its own (scripts/pty-host.mjs,
// started by startPtyHost in scripts/pty-process.mjs),
// started with the session's checked environment in its folder, so nothing it
// starts, node-pty's Windows teardown helper included, inherits this runner's.
//
// This module only defines runApproval; nothing runs when it is loaded. It is
// started by interactive-approval-probe.mjs (off Windows) or by
// interactive-approval-inner.mjs (on Windows, inside the run's Job Object,
// after that entry has verified the job).
import { startPtyHost } from "../../scripts/pty-process.mjs";
import { createRequire, register } from "node:module";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { stripVTControlCharacters } from "node:util";

import {
  answerNo,
  clearProbeRoot,
  DIALOG,
  endSession,
  finishRun,
  keyWhenCursor,
  NO_PLANS,
  reasonPromptResult,
  reconcileSession,
  retrySubmit,
  TEARDOWN_TIMEOUT_EXIT,
} from "./approval-dialog.mjs";
import { copilotEnvironment, copilotLaunch, takePass } from "./isolation.mjs";
import { resolveCopilotBinary } from "./probe.mjs";

/** One probe run, `argv` being its arguments after the script; resolves to its exit code. */
export async function runApproval(argv) {
const REPO = resolve(import.meta.dirname, "../..");
const requireFromCli = createRequire(resolve(REPO, "packages/cli/package.json"));
const { Terminal } = requireFromCli("@xterm/headless");
const BIN = process.env.COPILOT_BINARY ?? resolveCopilotBinary();
const TEE = resolve(import.meta.dirname, "tee.mjs");

const { pass: PASS, rest: ARGS } = takePass(argv);
const mode = ARGS[0];
const loopback = ARGS.includes("--loopback");
const usage =
  "usage: node .capture/copilot/interactive-approval-probe.mjs allow|deny|no|esc [--loopback] [--no-plan <plan>]";
if (!["allow", "deny", "no", "esc"].includes(mode)) {
  console.error(usage);
  return 2;
}
// The keys the no mode answers the dialog with (approval-dialog.mjs NO_PLANS).
const planAt = ARGS.indexOf("--no-plan");
const plan = planAt === -1 ? "down-enter" : ARGS[planAt + 1];
if (planAt !== -1 && (mode !== "no" || !Object.hasOwn(NO_PLANS, plan ?? ""))) {
  console.error(`${usage}\n--no-plan goes with the no mode only, and names one of: ${Object.keys(NO_PLANS).join(", ")}`);
  return 2;
}
// A plan other than the default gets folders of its own, so one plan's run
// never clears another's.
const suffix = mode === "no" && plan !== "down-enter" ? `-${plan}` : "";

// A run folder of its own, made for this run: the project, and beside it the
// Copilot launch's own folders (isolation.mjs). A plan other than the default
// names it too (suffix).
const ROOT = mkdtempSync(join(tmpdir(), `hkn-copilot-approval-${mode}${suffix}-`));
const SCRATCH = join(ROOT, "project");
const OUT = join(REPO, ".capture/copilot/captured", `interactive-approval-${mode}${suffix}${loopback ? "-loopback" : ""}`);

// The loopback model: one scripted shell call that writes approval.txt, then
// text. Loaded only for --loopback, which also supplies the environment.
if (loopback) register(new URL("../../scripts/ts-resolve-hook.mjs", import.meta.url).href);
const playback = loopback
  ? await (async () => {
      const { startModelPlayback } = await import(pathToFileURL(join(REPO, "packages/cli/test/harness-playback.ts")).href);
      const shell = process.platform === "win32" ? "powershell" : "bash";
      return startModelPlayback("openai-chat", "rewrite", [
        {
          kind: "tool",
          toolName: shell,
          arguments: { command: `node -e "require('fs').writeFileSync('approval.txt','approval-ok')"`, description: "approval probe" },
        },
        { kind: "text", text: "DONE" },
      ]);
    })()
  : undefined;
const loopbackEnv = loopback
  ? await (async () => {
      const { copilotEnv } = await import(pathToFileURL(join(import.meta.dirname, "surface-probe.mjs")).href);
      return (paths, extra) => copilotEnv(playback.baseUrl, paths, { modelId: "claude-sonnet-4.5", extra });
    })()
  : undefined;

function screenReader() {
  const terminal = new Terminal({ cols: 120, rows: 40, allowProposedApi: true });
  return {
    write: (data) => new Promise((done) => terminal.write(data, done)),
    read() {
      const buffer = terminal.buffer.active;
      return Array.from({ length: terminal.rows }, (_, row) =>
        buffer.getLine(buffer.baseY + row)?.translateToString(true) ?? "",
      ).join("\n");
    },
    plain() {
      return stripVTControlCharacters(this.read());
    },
  };
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
async function waitFor(read, predicate, timeout, label) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (predicate(read())) return;
    await sleep(250);
  }
  throw new Error(`timed out waiting for ${label}\n${read()}`);
}

function findEventLogs(directory) {
  const found = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) found.push(...findEventLogs(path));
    else if (entry.name === "events.jsonl") found.push(path);
  }
  return found;
}

function readEvents(home) {
  const root = join(home, "session-state");
  if (!existsSync(root)) throw new Error(`no session state under ${root}`);
  return findEventLogs(root).flatMap((path) =>
    readFileSync(path, "utf8")
      .split(/\r?\n/)
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line)),
  );
}

function permissionEvidence(home, toolCallId) {
  const events = readEvents(home);
  const requested = events.find(
    (event) =>
      event.type === "permission.requested" &&
      (event.data?.toolCallId === toolCallId || event.data?.permissionRequest?.toolCallId === toolCallId),
  );
  const completed = events.find(
    (event) => event.type === "permission.completed" && event.data?.toolCallId === toolCallId,
  );
  const tool = events.find((event) => event.type === "tool.execution_complete" && event.data?.toolCallId === toolCallId);
  if (requested === undefined) throw new Error("no permission.requested event");
  if (completed === undefined) throw new Error("no permission.completed event");
  // Esc may end the turn before the call is completed; that absence is data.
  if (tool === undefined && mode !== "esc") throw new Error("no tool.execution_complete event");
  return { requested: requested.data, completed: completed.data, tool: tool?.data ?? null };
}

// Retried while Windows still holds a folder; a clear failure otherwise.
clearProbeRoot(OUT);
// COPILOT_HOME where the probe has always had it, in the project.
const LAUNCH = copilotLaunch(ROOT, { home: join(SCRATCH, ".copilot-home") });
console.log(`run folder: ${ROOT}`);
mkdirSync(join(SCRATCH, ".github", "hooks"), { recursive: true });
mkdirSync(OUT, { recursive: true });
writeFileSync(
  join(SCRATCH, ".copilot-home", "config.json"),
  `${JSON.stringify(
    {
      firstLaunchAt: new Date().toISOString(),
      appTipShown: true,
      reasoningSummariesCleanupDone: true,
      askedSetupTerminals: ["windows-terminal"],
    },
    null,
    2,
  )}\n`,
);
writeFileSync(join(SCRATCH, "README.md"), "# interactive approval probe\n");
writeFileSync(
  join(SCRATCH, ".github", "hooks", "hooknostic.json"),
  `${JSON.stringify(
    {
      version: 1,
      hooks: {
        preToolUse: [
          {
            type: "command",
            exec: process.execPath,
            args: [
              TEE,
              join(OUT, "hooks"),
              "preToolUse",
              JSON.stringify({ permissionDecision: "ask", permissionDecisionReason: "approval probe" }),
              "0",
            ],
            timeoutSec: 30,
          },
        ],
      },
    },
    null,
    2,
  )}\n`,
);

const home = join(SCRATCH, ".copilot-home");
const PROMPT = "Run the shell command: echo approval-ok > approval.txt. Then reply DONE.";

/** The toolCallId of the newest permission request in the session log, if any. */
function requestedCallId() {
  let events;
  try {
    events = readEvents(home);
  } catch {
    return undefined;
  }
  const requested = events.filter((event) => event.type === "permission.requested").at(-1);
  return requested?.data?.toolCallId ?? requested?.data?.permissionRequest?.toolCallId;
}

/** Whether the session log holds the denial of the request the dialog shows. */
function deniedInLog(callId) {
  if (callId === undefined) return false;
  try {
    return readEvents(home).some(
      (event) =>
        event.type === "permission.completed" &&
        event.data?.toolCallId === callId &&
        /^denied/.test(event.data?.result?.kind ?? ""),
    );
  } catch {
    return false;
  }
}

/**
 * The session log's permission events for `callId`: whether it was requested,
 * and its completion verbatim (null when there is none yet, or the log cannot
 * be read).
 */
function permissionInLog(callId) {
  if (callId === undefined) return { requested: false, completed: null };
  try {
    const events = readEvents(home);
    return {
      requested: events.some(
        (event) =>
          event.type === "permission.requested" &&
          (event.data?.toolCallId === callId || event.data?.permissionRequest?.toolCallId === callId),
      ),
      completed: events.find((event) => event.type === "permission.completed" && event.data?.toolCallId === callId)?.data ?? null,
    };
  } catch (error) {
    return { requested: false, completed: null, unreadable: String(error?.message ?? error) };
  }
}

const child = startPtyHost(BIN, ["--disable-client-telemetry", "--no-auto-update", "--allow-all-tools"], {
  name: "xterm-256color",
  cols: 120,
  rows: 40,
  cwd: SCRATCH,
  env: (() => {
    const own = { COPILOT_ALLOW_ALL: "true", COPILOT_AUTO_UPDATE: "false", TERM: "xterm-256color" };
    return loopbackEnv !== undefined
      ? loopbackEnv({ launch: LAUNCH, project: SCRATCH }, own)
      : copilotEnvironment(LAUNCH, SCRATCH, { pass: PASS, extra: own });
  })(),
});
const terminal = screenReader();
const chunks = [];
let exited = false;
child.onData((data) => {
  chunks.push(data);
  void terminal.write(data);
});
child.onExit(() => {
  exited = true;
});

let answer = null;
let evidence = { mode, loopback, ...(mode === "no" ? { plan } : {}) };
const writeEvidence = () => writeFileSync(join(OUT, "evidence.json"), `${JSON.stringify(evidence, null, 2)}\n`);
// Whether the dialog is known to be resolved, so /exit cannot answer it.
let resolved = false;
let failure;
try {
  await waitFor(
    () => terminal.plain(),
    (text) => text.split("\n").some((line) => line.trim() === "❯") && !text.slice(-2000).includes("Loading:"),
    120_000,
    "main prompt",
  );
  await sleep(1500);
  child.write(PROMPT);
  await sleep(400);
  child.write("\r");
  // A second Enter only on positive evidence that the prompt is still
  // unsubmitted (on the input line, not sent, no turn begun). A redraw, or
  // the dialog's title missing, is not evidence: an Enter into the dialog
  // would select Yes before the mode's own answer.
  evidence.submit = await retrySubmit({ read: () => terminal.plain(), write: (data) => child.write(data), typed: PROMPT });
  await waitFor(() => terminal.plain(), (text) => DIALOG.test(text), 120_000, "native approval prompt");
  writeFileSync(join(OUT, "prompt.txt"), terminal.plain());
  const requestsAtDialog = playback?.requests.length;
  // alive: the terminal's process has not exited (onExit). A dead terminal
  // keeps its last frame, so No's settling needs it alive to the end.
  const screen = { write: (data) => child.write(data), read: () => terminal.plain(), alive: () => !exited };
  // Each key goes only once the screen shows the dialog ready for it: an Enter
  // or Esc sent before the dialog takes input is lost (a 1.0.106 `no` run on
  // 2026-12-12 left the cursor on No with the dialog still open).
  if (mode === "allow") {
    await keyWhenCursor(screen, "\r", "yes", 30_000);
    await waitFor(
      () => existsSync(join(SCRATCH, "approval.txt")),
      (exists) => exists,
      60_000,
      "approved command to run",
    );
  } else if (mode === "esc") {
    // Esc on the dialog itself, with nothing selected.
    await keyWhenCursor(screen, "\u001b", "yes", 30_000);
    await sleep(5000);
  } else {
    // Down, then Enter once the cursor is on No. Closure is confirmed only by
    // the session log's denial of this request with the dialog gone; a
    // visible reason input takes precedence. The answer is written the moment
    // it is known. No reason is typed and no other key is sent.
    let callId;
    answer = await answerNo(screen, {
      plan,
      denied: () => deniedInLog((callId ??= requestedCallId())),
      record: (known) => {
        callId ??= requestedCallId();
        evidence = {
          ...evidence,
          answer: {
            plan: known.plan,
            outcome: known.outcome,
            prompt: known.prompt,
            confirmed: known.confirmed,
            cursorAfter: known.cursorAfter,
            toolCallId: callId ?? null,
            // What the session log held when the answer settled, whatever the
            // screen showed: an "unchanged" dialog with no completion here
            // took no answer at all.
            log: permissionInLog(callId),
          },
        };
        writeFileSync(join(OUT, "after-no.txt"), known.after);
        writeEvidence();
      },
    });
    // A reason input is an inspection result with its own exit code
    // (REASON_PROMPT_EXIT); anything else unconfirmed is a failure.
    if (answer.outcome === "reason-prompt") throw reasonPromptResult(answer.prompt);
    if (!answer.confirmed) {
      throw new Error(`after the No plan ${plan}: ${answer.outcome}${answer.prompt ? ` (${answer.prompt})` : ""}; no reason typed, no /exit sent`);
    }
    resolved = true;
    // "No (Esc to stop)" is the native stop path for a denied hook ask; the
    // `no` mode stops at No to see what No alone does. Sent only after the
    // denial is confirmed.
    if (mode === "deny") child.write("\u001b");
    await sleep(5000);
  }
  await waitFor(() => terminal.plain(), (text) => !DIALOG.test(text), 30_000, "approval dialog to close");
  await waitFor(
    () => readEvents(home),
    (events) => events.some((event) => event.type === (mode === "esc" ? "permission.completed" : "tool.execution_complete")),
    30_000,
    "tool completion event",
  );
  resolved = true;
  // Long enough for a continuing agent's next request to reach the loopback.
  await sleep(6000);
  const toolCallId = (() => {
    const events = readEvents(home);
    const start = events.find((event) => event.type === "tool.execution_start");
    if (start === undefined) throw new Error("no tool.execution_start event");
    return start.data.toolCallId;
  })();
  const permission = permissionEvidence(home, toolCallId);
  const exists = existsSync(join(SCRATCH, "approval.txt"));
  const after = readEvents(home);
  const sinceAnswer = after.slice(after.findIndex((event) => event.type === "permission.completed"));
  const continuation = {
    // Model requests after the dialog opened: 1 means the agent made one more
    // request with the result; 0 means the turn ended there.
    modelRequestsAfterAnswer: playback === undefined ? null : playback.requests.length - requestsAtDialog,
    eventTypesAfterAnswer: [...new Set(sinceAnswer.map((event) => event.type))],
    assistantMessagesAfterAnswer: sinceAnswer.filter((event) => event.type === "assistant.message").length,
  };
  evidence = { ...evidence, approvalFile: exists, ...permission, continuation };
  if (mode === "allow") {
    if (permission.completed.result?.kind !== "approved") throw new Error("ask was not approved");
    if (permission.tool.success !== true) throw new Error("approved tool did not succeed");
    if (!exists) throw new Error("approved command did not create approval.txt");
  } else {
    // 1.0.123 records Esc as a cancelled permission and an aborted turn.
    const refused = mode === "esc" ? /^(denied|cancelled)/ : /^denied/;
    if (!refused.test(permission.completed.result?.kind ?? "")) throw new Error("ask was not denied");
    if (permission.tool !== null && permission.tool.success !== false) throw new Error("denied tool unexpectedly succeeded");
    if (exists) throw new Error("denied command created approval.txt");
  }
  console.log(
    `mode=${mode} approvalFile=${exists} permission=${JSON.stringify(permission.completed.result)} tool=${JSON.stringify(permission.tool?.error ?? permission.tool?.success ?? null)} continuation=${JSON.stringify(continuation)}`,
  );
  console.log(terminal.plain().slice(-2500));
} catch (error) {
  failure = error;
  // Its first line only: the rest is a screen, kept in final.txt.
  evidence = { ...evidence, failure: String(error?.message ?? error).split("\n")[0] };
}

// Every write runs even if one fails, and teardown always runs after them: a
// failed write must not leave the session running. /exit only into a
// resolved session; otherwise straight to the terminal's end, and the job
// ends the rest once this run exits. A teardown that times out fails the run
// with its own exit code.
const done = await finishRun({
  failure,
  writes: [
    ["evidence.json", () => writeEvidence()],
    ["final.ansi", () => writeFileSync(join(OUT, "final.ansi"), chunks.join(""))],
    ["final.txt", () => writeFileSync(join(OUT, "final.txt"), terminal.plain())],
    ["requests.json", () => playback && writeFileSync(join(OUT, "requests.json"), `${JSON.stringify(playback.requests, null, 2)}\n`)],
  ],
  teardown: async () => {
    const ended = await endSession(child, () => exited, { confirmed: resolved });
    await playback?.close().catch((error) => console.error(`playback close: ${error?.message ?? error}`));
    console.log(`teardown: ${JSON.stringify(ended)}`);
    return ended;
  },
});
for (const message of done.messages) console.error(message);
// After teardown, on every path: the marker file and the session log as they
// were left, each permission event with its request and call ids, and the
// build the session reported (reconcileSession). A result is attributed from
// this, not from what the screen showed; final.json that cannot be written
// fails the run.
let events;
let unreadable = null;
try {
  events = readEvents(home);
} catch (error) {
  events = [];
  unreadable = String(error?.message ?? error).split("\n")[0];
}
try {
  const final = {
    mode,
    ...(mode === "no" ? { plan } : {}),
    exitCode: done.exitCode,
    unreadable,
    ...reconcileSession(events, { approvalFile: existsSync(join(SCRATCH, "approval.txt")) }),
  };
  writeFileSync(join(OUT, "final.json"), `${JSON.stringify(final, null, 2)}\n`);
} catch (error) {
  console.error(`WRITE FAILED (final.json): ${error?.message ?? error}`);
  return done.exitCode === TEARDOWN_TIMEOUT_EXIT ? done.exitCode : 1;
}
return done.exitCode;
}
