// Sample for scripts/harness-surface.test.mjs: the shape of @opencode/plugin's
// dist/promise/tool.d.ts. Mutable payload members are what a hook may change.
type SessionID = string & {
    readonly "~brand": "SessionID";
};
export type Hooks<T> = {
    readonly [K in keyof T]: (handler: (payload: T[K]) => void) => void;
};
export interface ToolHooks {
    readonly "execute.before": {
        tool: string;
        readonly sessionID: SessionID;
        input: unknown;
    };
    readonly "execute.after": {
        readonly tool: string;
        readonly sessionID: SessionID;
    } & ({
        readonly status: "completed";
        result: string;
    } | {
        readonly status: "error";
        error: Error;
    });
}
export interface ToolDomain {
    readonly reload: () => Promise<void>;
    readonly hook: Hooks<ToolHooks>;
}
