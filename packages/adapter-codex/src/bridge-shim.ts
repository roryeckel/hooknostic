import { readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";

import type { SessionBridgePlans } from "@hooknostic/core";
import { hostStandardSession, hostStandardStop, standardText } from "@hooknostic/runtime/agent-plugins-host";

import { wellFormed } from "./well-formed.js";

/** Only root startup and normal root completion have portable meanings.
 * The same installed shim can own either or both registrations. */
export async function runSessionBridge(plans: SessionBridgePlans, packageRoot: string): Promise<void> {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.on("SIGINT", cancel);
  process.on("SIGTERM", cancel);
  try {
    const event = JSON.parse(standardText(readFileSync(0)));
    const name = event?.hook_event_name;
    if (name !== "SessionStart" && name !== "Stop") return;
    if (event.agent_id !== undefined || (name === "SessionStart" && event.source !== "startup")) return;
    const plan = name === "Stop" ? plans.Stop : plans.SessionStart;
    if (!plan) return;
    const { session_id: id, cwd } = event;
    if (typeof id !== "string" || typeof cwd !== "string" || wellFormed(id) !== id || wellFormed(cwd) !== cwd)
      throw new Error("Invalid Codex session id or cwd.");
    const { PLUGIN_ROOT: installation, PLUGIN_DATA: data } = process.env;
    const wrapper = resolve(import.meta.dirname, "..");
    if (!installation || !isAbsolute(installation) || realpathSync(installation) !== wrapper || !data)
      throw new Error("Expected native plugin installation bindings.");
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
      // Codex trims a bare reason and rejects whitespace-only text. Bracket
      // each contribution on separate lines, including duplicate reasons.
      const reason = wellFormed(result.reasons.map((text) => `[\n${text}\n]`).join("\n"));
      process.stdout.write(JSON.stringify({ decision: "block", reason }));
      return;
    }
    if (!result.contexts.length) return;
    const additionalContext = wellFormed(result.contexts.join("\n"));
    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext } }));
  } catch (error) {
    console.error(`hooknostic: hookBridge failed: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
  }
}
