// Copied into a scratch package. Both the authored commands and the
// generated TypeScript group record the actual event they receive.
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { capture, control, key } from "./probe.mjs";

export function record(input, kind, root, client) {
  const { PLUGIN_ROOT, PLUGIN_DATA: data } = process.env;
  const mode = readFileSync(control, "utf8");
  const token = randomUUID();
  const release = JSON.parse(readFileSync("plugin.json", "utf8")).version;
  const state = join(data, "owner");
  const previous = existsSync(state) ? readFileSync(state, "utf8") : null;
  if (kind === "typed" && !previous) writeFileSync(state, key, { flag: "wx" });
  writeFileSync(
    join(capture, token + ".json"),
    JSON.stringify({
      key,
      token,
      mode,
      input,
      kind,
      root,
      data,
      PLUGIN_ROOT,
      cwd: process.cwd(),
      client,
      release,
      previous,
    }),
  );
  if (kind === "start") return token;
  if (kind === "late" && mode !== "failed") return;
  if (mode === "failed" && !["exit", "invalid", "late", "overflow"].includes(kind)) return;
  if (mode === "resume" && key === "a" && !input.continuation_active) return;
  if (input.continuation_active) {
    // Request again even on a continuation. Bound the drive independently
    // if the bridge ever passes that request through.
    if (kind !== "typed") return;
    const marker = join(data, mode + "-repeated");
    if (existsSync(marker)) return;
    writeFileSync(marker, token);
  }
  if (kind === "space") return " \n\u0085 ";
  if (kind === "silent") return;
  return `  ${token}\n`;
}

export function main() {
  const [kind] = process.argv.slice(2);
  const input = JSON.parse(readFileSync(0, "utf8"));
  const reason = record(input, kind, import.meta.dirname);
  if (reason) {
    const result = kind === "start" ? { additional_context: reason } : { decision: "continue", reason };
    const text = JSON.stringify(result);
    process.stdout.write(kind === "invalid" ? text + text : text);
    if (kind === "overflow") process.stderr.write("x".repeat(1048576));
    if (kind === "exit") process.exitCode = 1;
    if (kind === "late") setTimeout(() => {}, 30000);
  }
}
