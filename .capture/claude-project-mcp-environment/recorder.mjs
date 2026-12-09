import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const [label, ...argv] = process.argv.slice(2);
appendFileSync(new URL("./records.jsonl", import.meta.url), JSON.stringify({
  label, argv, cwd: process.cwd(),
  env: Object.fromEntries(["CAPTURE_ENV", "PLUGIN_ROOT", "CLAUDE_PROJECT_DIR"].map((name) => [name, process.env[name] ?? null])),
}) + "\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  let message; try { message = JSON.parse(line); } catch { return; }
  if (message.id === undefined) return;
  const result = message.method === "initialize"
    ? { protocolVersion: message.params?.protocolVersion ?? "2025-06-18", capabilities: {}, serverInfo: { name: "hooknostic-stdio-probe", version: "1.0.0" } }
    : message.method === "tools/list" ? { tools: [] } : {};
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }) + "\n");
});
