// Records the environment this stdio child was spawned with, then behaves as a
// minimal MCP server so the harness completes its handshake rather than
// reporting a failed connection.
//
// The record is written before anything else: if the handshake is what fails,
// the measurement has already survived.
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { delimiter, resolve } from "node:path";

// Where to write: PATH_RECORDER_OUT when a caller that starts this directly
// sets it (mcp-peers.test.ts), else the record-destination.json the probe put
// beside this file (../recording.mjs). Never from a declared `env` value, nor
// from the temporary folder: what the harness puts in the child's environment
// is the thing being measured, and the launch redirects the temporary folder,
// so a path computed from it is not the one the probe reads. With neither,
// nothing is written.
function destination() {
  if (process.env["PATH_RECORDER_OUT"]) return process.env["PATH_RECORDER_OUT"];
  const named = new URL("./record-destination.json", import.meta.url);
  if (existsSync(named)) return JSON.parse(readFileSync(named, "utf8")).path;
  process.stderr.write("path-recorder: no destination: set PATH_RECORDER_OUT or place record-destination.json\n");
  process.exit(1);
}
const OUT = destination();

/** PATH-only approximation: PATH order plus PATHEXT, without launcher-cwd precedence. */
function resolveOnPath(command, env) {
  const directories = (env["PATH"] ?? env["Path"] ?? "").split(delimiter).filter(Boolean);
  const suffixes =
    process.platform === "win32"
      ? ["", ...(env["PATHEXT"] ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean)]
      : [""];
  for (const directory of directories) {
    for (const suffix of suffixes) {
      const candidate = resolve(directory, command + suffix);
      try {
        if (existsSync(candidate)) return candidate;
      } catch {
        // An unreadable PATH entry is not a resolution.
      }
    }
  }
  return null;
}

const path = process.env["PATH"] ?? process.env["Path"] ?? "";
const record = {
  at: new Date().toISOString(),
  label: process.env["PATH_RECORDER_LABEL"] ?? "unlabelled",
  cwd: process.cwd(),
  platform: process.platform,
  pathPresent: path.length > 0,
  pathEntryCount: path === "" ? 0 : path.split(delimiter).filter(Boolean).length,
  path,
  pathextPresent: process.env["PATHEXT"] !== undefined,
  // The question the runner-command strategy actually turns on: can the child
  // find the tools a non-Node server would be declared as?
  resolved: Object.fromEntries(
    ["node", "npx", "uvx", "uv", "docker", "python3", "python"].map((command) => [
      command,
      resolveOnPath(command, process.env),
    ]),
  ),
  // Placeholders the Agent Plugins contract may or may not bind.
  pluginRoot: process.env["PLUGIN_ROOT"] ?? null,
  pluginData: process.env["PLUGIN_DATA"] ?? null,
  syntheticMarker: process.env["SYNTHETIC_MARKER"] ?? null,
  envKeyCount: Object.keys(process.env).length,
};

appendFileSync(OUT, JSON.stringify(record) + "\n", "utf8");

// A minimal stdio MCP server: answer `initialize`, `ping` and `tools/list`.
// Nothing is written to stdout but JSON-RPC frames. It is a legacy (MCP
// 2025-11-25 or earlier) server: a request it does not serve,
// `server/discover` included, gets JSON-RPC error -32601, so a client that
// probes for MCP 2026-07-28 falls back to `initialize`.
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let newline;
  while ((newline = buffer.indexOf("\n")) !== -1) {
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    if (line === "") continue;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      continue;
    }
    if (message.id === undefined) continue;
    const result =
      message.method === "initialize"
        ? {
            protocolVersion: "2024-11-05",
            capabilities: { tools: {} },
            serverInfo: { name: "path-recorder", version: "1.0.0" },
          }
        : message.method === "tools/list"
          ? { tools: [] }
          : message.method === "ping"
            ? {}
            : undefined;
    const answer =
      result === undefined
        ? { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } }
        : { jsonrpc: "2.0", id: message.id, result };
    process.stdout.write(JSON.stringify(answer) + "\n");
  }
});
