// Shared pieces of the interrupt capture drives (claude-pty.mjs, codex-pty.mjs,
// copilot-pty.mjs).
//
// - A holding proxy in front of the loopback playback model, so a turn can be
//   caught with its model request still pending.
// - The probe hook every native event under test runs: it logs its stdin and
//   answers with what the drive put in control.json for that event.
// - Screen helpers for a TUI driven under node-pty.
// - The shared capture conventions (.capture/README.md): `--scratch <dir>`, the
//   folder the harness runs in, and the environment a runner hands it.
import { randomBytes } from "node:crypto";
import { createServer, request as httpRequest } from "node:http";
import { resolve } from "node:path";

import { withoutNames } from "../../scripts/environment-names.mjs";

/**
 * The runner's `--scratch <dir>`, resolved against the runner's own working
 * folder, or undefined when not given (.capture/README.md).
 *
 * @param {string[]} argv the arguments after the script's path
 */
export function scratchOption(argv) {
  const at = argv.indexOf("--scratch");
  if (at === -1) return undefined;
  const value = argv[at + 1];
  if (value === undefined || value.startsWith("--")) throw new Error("--scratch needs a folder");
  return resolve(value);
}

/**
 * `base` with `overrides` laid over it. Every spelling of each overridden name
 * leaves `base` first, so a child on Windows, which reads names in any case,
 * sees only the runner's value: an inherited `hkn_capture_dir` never reaches
 * the probe beside the runner's HKN_CAPTURE_DIR.
 *
 * @param {Record<string, string | undefined>} base
 * @param {Record<string, string>} overrides
 */
export function withOverrides(base, overrides) {
  return { ...withoutNames(base, Object.keys(overrides)), ...overrides };
}

export const NONCE = randomBytes(4).toString("hex");
export const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));

/** Strip ANSI control sequences from a raw PTY stream. */
export const plain = (text) =>
  text
    .replace(/\u001b\[[0-9;?<>=]*[ -/]*[@-~]/g, "")
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, "")
    .replace(/\u001b[@-_]/g, "");
/** The screen with all whitespace removed, which survives redraws and wrapping. */
export const compact = (text) => plain(text).replace(/\s+/g, "");

export async function until(predicate, timeoutMs, what) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await sleep(250);
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** The text of the last user-role item of an Anthropic Messages or OpenAI Responses request. */
function lastUserText(body) {
  const items = Array.isArray(body.messages) ? body.messages : Array.isArray(body.input) ? body.input : [];
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (item && item.role === "user") return JSON.stringify(item.content ?? item);
  }
  return "";
}

const hasTools = (body) => Array.isArray(body.tools) && body.tools.length > 0;

/**
 * An HTTP proxy in front of `upstream` (the playback model). An agent-turn
 * request whose last user message carries `HKN-HOLD-<case>` is held, once per
 * case: it is never forwarded, and the proxy records when the client gave up
 * on it. Every other request is forwarded unchanged, after `beforeForward`
 * has seen the parsed body (a drive uses it to point a scripted tool call at
 * the request's live tool schema).
 */
export async function startHoldProxy(upstream, { beforeForward } = {}) {
  const held = [];
  const log = [];
  const heldCases = new Set();
  const server = createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      const raw = Buffer.concat(chunks);
      let body = {};
      try {
        body = raw.length > 0 ? JSON.parse(raw.toString("utf8")) : {};
      } catch {
        body = {};
      }
      // The last marker: Claude Code puts an interrupted prompt back in the
      // input, so the next prompt can arrive with the previous one before it.
      const marker = [...lastUserText(body).matchAll(/HKN-HOLD-([a-z0-9-]+)/g)].at(-1)?.[1];
      const entry = { t: Date.now(), method: request.method, url: request.url, agentTurn: hasTools(body) };
      log.push(entry);
      if (marker !== undefined && hasTools(body) && !heldCases.has(marker)) {
        heldCases.add(marker);
        const record = { case: marker, heldAt: Date.now(), clientClosedAt: null };
        held.push(record);
        entry.held = marker;
        // Never answered: the harness either gives up (the interrupt) or the
        // drive's process ends. Either way the close is the observation.
        response.on("close", () => {
          record.clientClosedAt = Date.now();
        });
        return;
      }
      beforeForward?.(body, request.url);
      const target = new URL(request.url ?? "/", upstream);
      const forwarded = httpRequest(
        target,
        { method: request.method, headers: { ...request.headers, host: target.host, "content-length": raw.length } },
        (upstreamResponse) => {
          response.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.headers);
          upstreamResponse.pipe(response);
        },
      );
      forwarded.on("error", (error) => {
        entry.error = String(error);
        if (!response.headersSent) response.writeHead(502);
        response.end();
      });
      forwarded.end(raw);
    });
  });
  const sockets = new Set();
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const { port } = server.address();
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    held,
    log,
    close: () =>
      new Promise((resolveClose) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolveClose());
      }),
  };
}

/**
 * The probe hook, a tee. Logs `{ t, event, received }` to hooks.jsonl in
 * HKN_CAPTURE_DIR, then prints whatever control.json there holds for its event
 * (nothing when absent). Without HKN_CAPTURE_DIR it uses `captured/` beside
 * itself, as the other tees do; the runners always set it to a folder they
 * built (.capture/README.md). Written into each runner's own temporary folder.
 */
export const PROBE = `import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
let raw = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) raw += chunk;
let received = {};
try { received = raw ? JSON.parse(raw) : {}; } catch { received = { unparsed: raw }; }
const event = received.hook_event_name ?? process.argv[2] ?? "unknown";
const dir = process.env.HKN_CAPTURE_DIR || join(dirname(fileURLToPath(import.meta.url)), "captured");
mkdirSync(dir, { recursive: true });
const control = existsSync(join(dir, "control.json")) ? JSON.parse(readFileSync(join(dir, "control.json"), "utf8")) : {};
const reply = control[event];
appendFileSync(join(dir, "hooks.jsonl"), JSON.stringify({ t: Date.now(), event, received, replied: reply ?? null }) + "\\n");
if (reply !== undefined) process.stdout.write(JSON.stringify(reply));
`;

/** A long-running shell command, the same in Git Bash and PowerShell. */
export const SLOW_COMMAND = `node -e "setTimeout(() => require('fs').writeFileSync('hkn-tool-finished.txt', 'x'), 45000)"`;

/** The shell tool a request advertises and the key its schema takes the command under. */
export function shellToolOf(tools) {
  const tool = tools.find((candidate) => /^(bash|shell|shell_command|exec_command|powershell)$/i.test(candidate.name));
  if (tool === undefined) return undefined;
  const key = ["command", "cmd"].find((candidate) => tool.properties.includes(candidate));
  return key === undefined ? undefined : { name: tool.name, key, description: tool.properties.includes("description") };
}
