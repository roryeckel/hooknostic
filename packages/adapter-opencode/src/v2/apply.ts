import type { HookResult } from "@hooknostic/sdk";

export interface OpenCodeV2Application {
  throwMessage?: string;
  input?: unknown;
  content?: unknown;
  system?: { type: "text"; text: string }[];
  /**
   * Stop messages for `session.synthetic`, in order. `resume: false` is a
   * notice that starts no execution; `resume: true` is stop prevention. At most
   * one entry resumes and it is last, so every notice is admitted before the
   * instruction that keeps the agent working. Planned for both stop events;
   * the shim decides whether to post, and posts only for a turn.stop.
   */
  synthetic?: { text: string; resume: boolean }[];
  /**
   * A tool.before hook asked the user to approve the call: the shim asks
   * through `ctx.permission.assert` (2.0.29 and later) after applying any input
   * rewrite an earlier hook made, so the user approves the call that will run.
   */
  approval?: { reason?: string };
}
export function planOpenCodeV2Application(result: HookResult): OpenCodeV2Application {
  const application: OpenCodeV2Application = {};
  const terminal = result.terminatedBy ? result.effects.at(-1)?.effect : undefined;
  if (terminal?.kind === "block") return { throwMessage: terminal.reason };
  if (terminal?.kind === "requestApproval" && result.event === "tool.before")
    application.approval = terminal.reason === undefined ? {} : { reason: terminal.reason };
  for (const { effect } of result.effects) {
    if (effect.kind === "replaceInput") application.input = effect.input;
    if (effect.kind === "replaceOutput")
      application.content = typeof effect.output === "string" ? effect.output : JSON.stringify(effect.output);
    if (effect.kind === "addContext") (application.system ??= []).push({ type: "text", text: effect.context });
  }
  if (result.event === "turn.stop" || result.event === "agent.stop") {
    const synthetic = result.effects.flatMap(({ effect }) =>
      effect.kind === "notify" ? [{ text: effect.message, resume: false }] : [],
    );
    if (terminal?.kind === "preventStop")
      synthetic.push({ text: terminal.reason ?? "hooknostic: continue working", resume: true });
    if (synthetic.length > 0) application.synthetic = synthetic;
  }
  return application;
}
