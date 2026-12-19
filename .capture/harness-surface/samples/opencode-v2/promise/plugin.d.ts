// Sample for scripts/harness-surface.test.mjs: the shape of @opencode/plugin's
// dist/promise/plugin.d.ts, cut down to three domains.
import type { EventDomain } from "./event.js";
import type { ToolDomain } from "./tool.js";
export interface Context {
    readonly event: EventDomain;
    readonly tool: ToolDomain;
    readonly options: Readonly<Record<string, unknown>>;
}
export interface Plugin {
    readonly id: string;
    readonly setup: (context: Context) => Promise<void> | void;
}
