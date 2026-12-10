// Windows-only, model-free probe: does pi emit session_shutdown when its
// terminal goes away? The interactive TUI runs under a ConPTY (node-pty) with
// the passive tee loaded. Once session_start has fired, the probe closes the
// pseudoconsole and nothing else -- node-pty's own kill() also terminates
// every console process, which no terminal does when a tab or window closes.
// Closing the pseudoconsole is what a terminal host does when its tab closes:
// the console sends its clients CTRL_CLOSE_EVENT, which Node reports as
// SIGHUP. The probe records whether the tee saw session_shutdown and with
// which payload, and how the process exited.
//
// pi is started as this process's Node running the validated package's own
// bin.pi entry (isolated-pi.mjs), so no cmd.exe shim is attached to the
// console and no launcher can point elsewhere. Each build gets a disposable home, agent directory,
// and project, and the loopback model, and runs with --no-session so an
// inherited PI_CODING_AGENT_SESSION_DIR cannot place a session elsewhere; no
// prompt is sent.
// Run with Node's type stripping, after `pnpm run bundle`, with
// HKN_PI_SCRATCH_ROOT set, naming each package prefix a pi build was
// installed into with npm install --prefix under that root (the directory
// holding node_modules/); relative prefixes resolve against the current
// directory:
//   node --experimental-strip-types .capture/pi/probe-console-close.mjs <prefix>... [--scratch <dir>]
// --scratch names the folder pi runs in (.capture/README.md): each build gets
// its own new subdirectory there, left in place afterwards. Without it, each
// gets a temporary directory, removed afterwards.
// Writes .capture/pi/captured-console-close/<version>.json (git-ignored) for
// each conclusive run. A run whose session never started, or whose process
// had to be killed after the close, writes no result: the probe reports it
// and exits 1.
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire, register } from "node:module";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

if (process.platform !== "win32") throw new Error("This probe closes a Windows pseudoconsole; run it on Windows.");
register(new URL("../../scripts/ts-resolve-hook.mjs", import.meta.url).href);
const { startModelPlayback, writePiProviderExtension } = await import("../../packages/cli/test/harness-playback.ts");
const { withoutCredentials } = await import("../../scripts/drive-capture-session.mjs");
const { caseRoot, isolatedPiEnvironment, scratchOption, scratchPiPrefix } = await import("./isolated-pi.mjs");
const repo = fileURLToPath(new URL("../../", import.meta.url));
const pty = createRequire(join(repo, "packages/cli/package.json"))("node-pty");
const out = join(repo, ".capture/pi/captured-console-close");
mkdirSync(out, { recursive: true });

const rows = (path) =>
  existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];

async function until(predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await delay(50);
  }
  return false;
}

const isAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

// Resolved and checked before anything spawns: the child starts in the
// scratch project, where a relative prefix would name something else, and
// every build must be a scratch install (isolated-pi.mjs).
const { scratch, rest } = scratchOption(process.argv.slice(2));
const installs = rest.map((prefix) => scratchPiPrefix(resolve(prefix)));
if (installs.length === 0) throw new Error("Name at least one npm --prefix directory holding a pi build.");
const rejected = [];

for (const pi of installs) {
  const { version } = pi;
  const result = join(out, `${version}.json`);
  // A rejected run must not leave an earlier result looking current.
  rmSync(result, { force: true });
  const root = caseRoot(scratch, "hkn-pi-close-", version);
  const project = join(root, "project");
  const capture = join(root, "captured");
  let server;
  let child;
  try {
    for (const path of [project, capture, join(root, "agent"), join(project, ".git"), join(project, ".pi")])
      mkdirSync(path, { recursive: true });
    writeFileSync(join(project, ".pi/settings.json"), "{}");
    cpSync(join(repo, ".capture/pi/hooknostic-capture.ts"), join(project, "capture.ts"));
    server = await startModelPlayback("openai-chat", "rewrite", [{ kind: "text", text: "UNUSED" }]);
    const provider = await writePiProviderExtension(project, server.baseUrl);
    const env = { ...isolatedPiEnvironment(withoutCredentials(), root), HKN_CAPTURE_DIR: capture, HKN_PI_PROBE: "tee" };
    const argv = [
      ...pi.args,
      "--provider",
      "hooknostic-playback",
      "--model",
      "hooknostic-playback",
      "-e",
      provider,
      "-e",
      join(project, "capture.ts"),
      "--no-skills",
      "--no-session",
      "--approve",
    ];
    child = pty.spawn(pi.command, argv, { name: "xterm-256color", cols: 120, rows: 40, cwd: project, env });
    let exit;
    child.onExit((value) => (exit = value));
    child.onData(() => {});
    const started = await until(() => rows(join(capture, "session_start.jsonl")).length > 0, 30000);
    if (!started) {
      rejected.push({ version, reason: "session_start never fired within 30 s" });
      continue;
    }
    await delay(2000);
    const closedAt = Date.now();
    // ClosePseudoConsole only; see the header comment.
    child._agent._ptyNative.kill(child._agent._pty, child._agent._useConptyDll);
    const exited = await until(() => exit !== undefined && !isAlive(child.pid), 10000);
    if (!exited) {
      rejected.push({ version, reason: "pi was still running 10 s after the close" });
      continue;
    }
    const record = {
      version,
      platform: process.platform,
      date: new Date().toISOString(),
      exit,
      exitedAfterMs: Date.now() - closedAt,
      sessionShutdown: rows(join(capture, "session_shutdown.jsonl")).map((row) => row.payload.event),
      events: ["session_start", "session_shutdown", "agent_start"].map((name) => [
        name,
        rows(join(capture, `${name}.jsonl`)).length,
      ]),
    };
    writeFileSync(result, JSON.stringify(record, null, 2) + "\n");
    console.log(JSON.stringify(record));
  } finally {
    if (child !== undefined && isAlive(child.pid)) {
      try {
        process.kill(child.pid);
      } catch {}
    }
    await server?.close();
    // A folder under --scratch is left for inspection.
    if (scratch === undefined) {
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
      } catch (error) {
        console.warn(`Left ${root}: ${error.code}`);
      }
    }
  }
}
for (const entry of rejected) console.error(`Rejected ${entry.version}: ${entry.reason}; no result written.`);
// node-pty's console connection keeps the event loop alive after the close.
process.exit(rejected.length === 0 ? 0 : 1);
