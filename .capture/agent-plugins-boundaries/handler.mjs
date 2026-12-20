// Copied into each input plugin. Both handlers see the same input; neither
// reads the other's output. The only persistent counter is per handler.
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

import { capture, markers, mode } from "./case.mjs";

const key = basename(import.meta.filename, ".mjs");
const event = JSON.parse(readFileSync(0, "utf8"));
const call = event.tool_use_id;
function reply() {
  switch (event.hook_event_name) {
    case "SessionStart":
    case "UserPromptSubmit":
      if (mode === "duplicate") return { additional_context: `${markers[key]}:${event.hook_event_name}` };
      break;
    case "PreToolUse":
      if (key === "b" && mode === "denyUnknown" && !event.tool_profile)
        return { decision: "deny", reason: markers.deny };
      if (key === "b" && mode === "denyChild" && event.tool_profile?.name === "file.read")
        return { decision: "deny", reason: markers.deny };
      // Decide on the actual input, not the model's original call id.
      if (event.tool_input?.command?.includes("blocked.txt"))
        return key === "a" ? { decision: "allow" } : { decision: "deny", reason: markers.deny };
      if (key !== "a") break;
      if (call === "dropped") {
        process.exitCode = 1;
        return { decision: "deny", reason: markers.failure };
      }
      if (call === "failedAllow") process.exitCode = 1;
      if (["accepted", "failedAllow", "nativeDenied"].includes(call)) return { decision: "allow" };
      break;
    case "PostToolUse":
      if (mode === "distinctIds" || mode === "sharedId")
        return { additional_context: `${markers[key]}:${event.tool_name}:${call}` };
      if (call === "dropped" && key === "a") process.exitCode = 1;
      return { additional_context: `${markers[key]}:${call}` };
    case "Stop": {
      if (mode === "cross" && !event.continuation_active)
        return { decision: "continue", reason: markers[`stop${key}`] };
      if (mode !== "limit" && mode !== "failedStop") break;
      const path = join(process.env.PLUGIN_DATA, `stops-${key}`);
      const n = existsSync(path) ? Number(readFileSync(path, "utf8")) : 0;
      writeFileSync(path, String(n + 1));
      if (mode === "failedStop") process.exitCode = 1;
      // Keep the drive bounded even if the client removes its own limit.
      if (n < 10) return { decision: "continue", reason: `${markers[`stop${key}`]}:${n}` };
    }
  }
}

const result = reply();
writeFileSync(
  join(capture, `${randomUUID()}.json`),
  JSON.stringify({ key, event, result, code: process.exitCode ?? 0, time: Date.now() }),
);
if (result) process.stdout.write(JSON.stringify(result));
