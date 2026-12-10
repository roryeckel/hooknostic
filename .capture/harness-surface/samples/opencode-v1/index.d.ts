// Sample for scripts/harness-surface.test.mjs: the shape of @opencode-ai/plugin's
// dist/index.d.ts, with the SDK's Event union declared inline.
export type EventSessionIdle = {
    type: "session.idle";
    properties: {
        sessionID: string;
    };
};
export type EventFileEdited = {
    type: "file.edited";
    properties: {
        file: string;
    };
};
export type Event = EventSessionIdle | EventFileEdited;
export type Config = {
    model?: string;
    share?: "manual" | "auto" | "disabled";
};
export type Permission = {
    id: string;
    type: string;
    pattern?: string | Array<string>;
};
export type PluginInput = {
    directory: string;
    worktree: string;
    serverUrl: URL;
};
export interface Hooks {
    event?: (input: {
        event: Event;
    }) => Promise<void>;
    config?: (input: Config) => Promise<void>;
    tool?: {
        [key: string]: {
            description: string;
        };
    };
    "permission.ask"?: (input: Permission, output: {
        status: "ask" | "deny" | "allow";
    }) => Promise<void>;
    "tool.execute.before"?: (input: {
        tool: string;
        sessionID: string;
        callID: string;
    }, output: {
        args: any;
    }) => Promise<void>;
}
