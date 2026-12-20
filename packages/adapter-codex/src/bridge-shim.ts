import { readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

import { hostStandardSession, type StandardSessionPlan, standardText } from "@hooknostic/runtime/agent-plugins-host";

import { wellFormed } from "./well-formed.js";

/** A native SessionStart also arrives on resume, with the same session id.
 * Only the captured startup envelope establishes a new root session. */
export async function runSessionBridge(plan: StandardSessionPlan, packageRoot: string): Promise<void> {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.on("SIGINT", cancel);
  process.on("SIGTERM", cancel);
  try {
    const event = JSON.parse(standardText(readFileSync(0)));
    if (event?.hook_event_name !== "SessionStart" || event.source !== "startup") return;
    const { session_id: id, cwd } = event;
    if (typeof id !== "string" || typeof cwd !== "string" || wellFormed(id) !== id || wellFormed(cwd) !== cwd)
      throw new Error("Invalid Codex session id or cwd.");
    const { PLUGIN_ROOT: installation, PLUGIN_DATA: data } = process.env;
    const wrapper = resolve(import.meta.dirname, "..");
    if (!installation || !isAbsolute(installation) || realpathSync(installation) !== wrapper || !data)
      throw new Error("Expected native plugin installation bindings.");
    const result = await hostStandardSession(
      plan,
      { id, cwd },
      { root: join(wrapper, packageRoot), data },
      controller.signal,
    );
    for (const { index, reason } of result.failures)
      console.error(`hooknostic: hooks.json#/hooks/SessionStart/${index}: ${reason}`);
    if (controller.signal.aborted || !result.contexts.length) return;
    const additionalContext = wellFormed(result.contexts.join("\n"));
    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext } }));
  } catch (error) {
    console.error(`hooknostic: SessionStart bridge failed: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
  }
}
