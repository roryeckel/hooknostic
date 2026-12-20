import { readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

import type { SessionBridgePlans } from "@hooknostic/core";
import { hostStandardSession, hostStandardStop, standardText } from "@hooknostic/runtime/agent-plugins-host";

export async function runSessionBridge(plans: SessionBridgePlans, packageRoot: string): Promise<void> {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.on("SIGINT", cancel);
  process.on("SIGTERM", cancel);
  try {
    const event = JSON.parse(standardText(readFileSync(0)));
    const name = event?.hook_event_name;
    if ((name !== "SessionStart" && name !== "Stop") || event.agent_id !== undefined) return;
    const plan = name === "Stop" ? plans.Stop : plans.SessionStart;
    if (!plan) return;
    // --resume reuses the id, --resume --fork-session creates a new one.
    if (name === "SessionStart" && event.source !== "startup" && event.source !== "fork") return;
    const { session_id: id, cwd } = event;
    if (typeof id !== "string" || typeof cwd !== "string" || /[\ud800-\udfff]/u.test(id + "\n" + cwd))
      throw new Error("Invalid Claude session id or cwd.");
    const { CLAUDE_PLUGIN_ROOT: installation, CLAUDE_PLUGIN_DATA: data } = process.env;
    const wrapper = resolve(import.meta.dirname, "..");
    if (!installation || !isAbsolute(installation) || realpathSync(installation) !== wrapper || !data)
      throw new Error("Expected native Claude plugin installation bindings.");
    const binding = { root: join(wrapper, packageRoot), data };
    const { signal } = controller;
    const result =
      name === "Stop"
        ? await hostStandardStop(plan, { id, cwd, continuationActive: event.stop_hook_active }, binding, signal)
        : await hostStandardSession(plan, { id, cwd }, binding, signal);
    for (const { index, reason } of result.failures)
      console.error(`hooknostic: hooks.json#/hooks/${name}/${index}: ${reason}`);
    if (signal.aborted) return;
    if ("reasons" in result) {
      if (result.limited) console.error("hooknostic: Stop request suppressed: one follow-up per chain.");
      if (!result.reasons.length) return;
      const reason = result.reasons.map((text) => `[\n${text}\n]`).join("\n");
      process.stdout.write(JSON.stringify({ decision: "block", reason }));
      return;
    }
    if (!result.contexts.length) return;
    const additionalContext = result.contexts.join("\n");
    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext } }));
  } catch (error) {
    console.error(`hooknostic: hookBridge failed: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
  }
}
