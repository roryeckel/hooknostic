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
// pi is started as `node <package>/dist/bundle/cli.js`, so no cmd.exe shim is
// attached to the console. Each build gets a disposable home, agent directory,
// and project, and the loopback model; no prompt is sent.
// Run with Node's type stripping, after `pnpm run bundle`, naming each
// installed package prefix (the directory holding node_modules/):
//   node --experimental-strip-types .capture/pi/probe-console-close.mjs <prefix>...
// Writes .capture/pi/captured-console-close/<version>.json (git-ignored).
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire, register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

if (process.platform !== "win32") throw new Error("This probe closes a Windows pseudoconsole; run it on Windows.");
register(new URL("../../scripts/ts-resolve-hook.mjs", import.meta.url).href);
const { startModelPlayback, writePiProviderExtension } = await import("../../packages/cli/test/harness-playback.ts");
const { withoutCredentials } = await import("../../scripts/drive-capture-session.mjs");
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

for (const prefix of process.argv.slice(2)) {
  const pkg = join(prefix, "node_modules/@earendil-works/pi-coding-agent");
  const version = JSON.parse(readFileSync(join(pkg, "package.json"), "utf8")).version;
  const root = mkdtempSync(join(tmpdir(), "hkn-pi-close-"));
  const project = join(root, "project");
  const capture = join(root, "captured");
  for (const path of [project, capture, join(root, "agent"), join(project, ".git"), join(project, ".pi")])
    mkdirSync(path, { recursive: true });
  writeFileSync(join(project, ".pi/settings.json"), "{}");
  cpSync(join(repo, ".capture/pi/hooknostic-capture.ts"), join(project, "capture.ts"));
  const server = await startModelPlayback("openai-chat", "rewrite", [{ kind: "text", text: "UNUSED" }]);
  const provider = await writePiProviderExtension(project, server.baseUrl);
  const env = {
    ...withoutCredentials(),
    HOME: root,
    USERPROFILE: root,
    PI_CODING_AGENT_DIR: join(root, "agent"),
    PI_OFFLINE: "1",
    PI_SKIP_VERSION_CHECK: "1",
    HKN_CAPTURE_DIR: capture,
    HKN_PI_PROBE: "tee",
  };
  const argv = [
    join(pkg, "dist/bundle/cli.js"),
    "--provider",
    "hooknostic-playback",
    "--model",
    "hooknostic-playback",
    "-e",
    provider,
    "-e",
    join(project, "capture.ts"),
    "--no-skills",
    "--approve",
  ];
  const child = pty.spawn(process.execPath, argv, { name: "xterm-256color", cols: 120, rows: 40, cwd: project, env });
  let exit;
  child.onExit((value) => (exit = value));
  child.onData(() => {});
  const started = await until(() => rows(join(capture, "session_start.jsonl")).length > 0, 30000);
  await delay(2000);
  const closedAt = Date.now();
  // ClosePseudoConsole only; see the header comment.
  child._agent._ptyNative.kill(child._agent._pty, child._agent._useConptyDll);
  await until(() => exit !== undefined, 10000);
  const exitedAfterMs = exit === undefined ? null : Date.now() - closedAt;
  await delay(500);
  let alive = false;
  try {
    process.kill(child.pid, 0);
    alive = true;
  } catch {}
  if (alive) process.kill(child.pid);
  const record = {
    version,
    platform: process.platform,
    date: new Date().toISOString(),
    started,
    exit: exit ?? null,
    exitedAfterMs,
    aliveAfterClose: alive,
    sessionShutdown: rows(join(capture, "session_shutdown.jsonl")).map((row) => row.payload.event),
    events: ["session_start", "session_shutdown", "agent_start"].map((name) => [
      name,
      rows(join(capture, `${name}.jsonl`)).length,
    ]),
  };
  writeFileSync(join(out, `${version}.json`), JSON.stringify(record, null, 2) + "\n");
  console.log(JSON.stringify(record));
  await server.close();
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  } catch (error) {
    console.warn(`Left ${root}: ${error.code}`);
  }
}
// node-pty's console connection keeps the event loop alive after the close.
process.exit(0);
