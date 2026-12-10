// Sample for scripts/harness-surface.test.mjs: the shape of pi's
// dist/core/tools/index.d.ts, with the input types declared inline.
export type BashToolInput = {
    command: string;
    timeout?: number;
};
export type ReadToolInput = {
    path: string;
    offset?: number;
    limit?: number;
};
export type ToolName = "read" | "bash";
