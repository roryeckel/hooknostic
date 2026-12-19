// The tee: probe.mjs copies it into the plugin, and every stdio server runs it.
// It writes one record per start to HKN_CAPTURE_DIR, which the runner sets, or
// with no runner to captured/ beside itself (.capture/README.md), then answers
// the MCP handshake so `claude mcp list` reports the server connected.
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** Every spelling a server reads, looked up the way Windows looks names up. */
const LOOKUPS = [
  "PLUGIN_ROOT",
  "plugin_root",
  "PLUGIN_DATA",
  "HKN_CASE_PROBE",
  "Hkn_Case_Probe",
  "HKN_CASE_UPPER",
  "hkn_case_upper",
  "HKN_CASE_É",
  "Hkn_Case_é",
  "HKN_CASE_I",
  "HKN_CASE_ı",
];

/** Where a server's home, state and temporary files would go. */
const LOCATIONS = ["HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP", "TMPDIR"];

const [label] = process.argv.slice(2);
const dir = process.env.HKN_CAPTURE_DIR || join(dirname(fileURLToPath(import.meta.url)), "captured");
mkdirSync(dir, { recursive: true });
appendFileSync(join(dir, "records.jsonl"), JSON.stringify({
  label,
  // Every spelling present in the server's environment block, as Node lists it.
  names: Object.keys(process.env).filter((name) => /^(plug|hkn_case_)/i.test(name)).sort(),
  // What the server reads for each spelling; Windows looks a name up by its own rule.
  values: Object.fromEntries(LOOKUPS.map((name) => [name, process.env[name] ?? null])),
  locations: Object.fromEntries(LOCATIONS.map((name) => [name, process.env[name] ?? null])),
}) + "\n", "utf8");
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
    try { message = JSON.parse(line); } catch { continue; }
    if (message.id === undefined) continue;
    // A legacy (MCP 2025-11-25 or earlier) server: a request it does not
    // serve, `server/discover` included, gets JSON-RPC error -32601, so a
    // client that probes for MCP 2026-07-28 falls back to `initialize`.
    const result = message.method === "initialize"
      ? { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "env-spelling-recorder", version: "1.0.0" } }
      : message.method === "tools/list" ? { tools: [] }
      : message.method === "ping" ? {} : undefined;
    process.stdout.write(JSON.stringify(result === undefined
      ? { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } }
      : { jsonrpc: "2.0", id: message.id, result }) + "\n");
  }
});
