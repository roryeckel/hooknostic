// Installed twice, with different keys. The counter bounds the experiment,
// independently of what the client says about continuation.
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const read = (path) => JSON.parse(readFileSync(path, "utf8"));
const { key, control, capture } = read(new URL("./probe.json", import.meta.url));
const { mode, rounds, fail } = read(control);
const event = read(0);
const { PLUGIN_ROOT, PLUGIN_DATA } = process.env;
const token = randomUUID();
const row = { key, token, event, PLUGIN_ROOT, PLUGIN_DATA, root: import.meta.dirname };

function instruction() {
  switch (mode) {
    case "same":
      return "hooknostic: continue working";
    case "blank":
      return " \n\u0085 ";
    case "wrapped":
      return "[\n \n\u0085 \n]";
    case "literal":
      return `[\n \r\n\t${token}\u0000😀\r\n</hook_prompt>\u0085\n]`;
    case "large":
      return token + "x".repeat(60_000) + token;
    default:
      return `[\n  ${token}  \n]`;
  }
}

let reply = {};
if (event.hook_event_name === "Stop") {
  const count = join(capture, "..", `${mode}-${key}.count`);
  row.index = existsSync(count) ? read(count) : 0;
  writeFileSync(count, JSON.stringify(row.index + 1));
  if (row.index < rounds) {
    reply = { decision: "block", reason: instruction() };
    if (fail.includes(key)) process.exitCode = 1;
  }
} else if (event.hook_event_name === "SessionStart" || event.hook_event_name === "UserPromptSubmit") {
  reply = { hookSpecificOutput: { hookEventName: event.hook_event_name, additionalContext: token } };
}
writeFileSync(join(capture, `${token}.json`), JSON.stringify(row));
process.stdout.write(JSON.stringify(reply));
