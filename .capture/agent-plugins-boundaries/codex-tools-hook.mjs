// Installed in two local marketplaces. Each invocation records its own
// decision, so the verifier can distinguish a rewrite from its application.
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const { key, capture, control } = JSON.parse(readFileSync(join(import.meta.dirname, "probe.json"), "utf8"));
const { rewrite, deny, replacement } = JSON.parse(readFileSync(control, "utf8"));
const event = JSON.parse(readFileSync(0, "utf8"));
const token = randomUUID();
const name = event.hook_event_name;
const out = { hookEventName: name };
if (name === "PreToolUse") {
  if (key === rewrite) {
    out.permissionDecision = "allow";
    out.updatedInput = { ...event.tool_input, command: replacement };
  } else if (key === deny) {
    out.permissionDecision = "deny";
    out.permissionDecisionReason = token;
  }
} else if (name === "PostToolUse") out.additionalContext = token;
writeFileSync(join(capture, token + ".json"), JSON.stringify({ token, key, event, out }));
if (Object.keys(out).length > 1) process.stdout.write(JSON.stringify({ hookSpecificOutput: out }));
