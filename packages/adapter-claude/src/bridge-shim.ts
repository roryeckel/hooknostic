import { readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

import type { SessionBridgePlans } from "@hooknostic/core";
import { hostStandardSession, standardText } from "@hooknostic/runtime/agent-plugins-host";

export async function runSessionBridge(plans: SessionBridgePlans, packageRoot: string): Promise<void> {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.on("SIGINT", cancel);
  process.on("SIGTERM", cancel);
  try {
    const event = JSON.parse(standardText(readFileSync(0)));
    if (event?.hook_event_name !== "SessionStart" || event.agent_id !== undefined || !plans.SessionStart) return;
    // --resume reuses the id, --resume --fork-session creates a new one.
    if (event.source !== "startup" && event.source !== "fork") return;
    const { session_id: id, cwd } = event;
    if (typeof id !== "string" || typeof cwd !== "string" || /[\ud800-\udfff]/u.test(id + "\n" + cwd))
      throw new Error("Invalid Claude session id or cwd.");
    const { CLAUDE_PLUGIN_ROOT: installation, CLAUDE_PLUGIN_DATA: data } = process.env;
    const wrapper = resolve(import.meta.dirname, "..");
    if (!installation || !isAbsolute(installation) || realpathSync(installation) !== wrapper || !data)
      throw new Error("Expected native Claude plugin installation bindings.");
    const result = await hostStandardSession(
      plans.SessionStart,
      { id, cwd },
      { root: join(wrapper, packageRoot), data },
      controller.signal,
    );
    for (const { index, reason } of result.failures)
      console.error(`hooknostic: hooks.json#/hooks/SessionStart/${index}: ${reason}`);
    if (controller.signal.aborted || !result.contexts.length) return;
    const additionalContext = result.contexts.join("\n");
    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext } }));
  } catch (error) {
    console.error(`hooknostic: hookBridge failed: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
  }
}
