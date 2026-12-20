import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const { run, key } = JSON.parse(readFileSync(new URL("./probe.json", import.meta.url)));
const { label, rewrite, replace, deny, changed, replacement } = JSON.parse(readFileSync(join(run, "plan.json")));
const event = JSON.parse(readFileSync(0, "utf8"));
const token = randomUUID();
const out = { hookEventName: event.hook_event_name };
switch (event.hook_event_name) {
  case "PreToolUse":
    if (key === rewrite) out.updatedInput = { file_path: changed };
    if (key === deny) {
      out.permissionDecision = "deny";
      out.permissionDecisionReason = token;
    }
    break;
  case "PostToolUse":
  case "PostToolUseFailure":
    out.additionalContext = token;
    if (key === replace) {
      const response = event.tool_response;
      out.updatedToolOutput = { ...response, file: { ...response.file, content: replacement } };
    }
    break;
}
writeFileSync(join(run, "captured", token + ".json"), JSON.stringify({ label, key, token, event, out }), {
  flag: "wx",
});
if (Object.keys(out).length > 1) process.stdout.write(JSON.stringify({ hookSpecificOutput: out }));
