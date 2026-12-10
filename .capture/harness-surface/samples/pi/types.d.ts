// Sample for scripts/harness-surface.test.mjs: the shape of pi's
// dist/core/extensions/types.d.ts, cut down to three events.
export interface ExtensionContext {
    cwd: string;
}
export interface SessionStartEvent {
    type: "session_start";
    reason: "startup" | "reload";
}
export interface BashToolCallEvent {
    type: "tool_call";
    toolCallId: string;
    toolName: "bash";
    input: {
        command: string;
        timeout?: number;
    };
}
export interface CustomToolCallEvent {
    type: "tool_call";
    toolCallId: string;
    toolName: string;
    input: Record<string, unknown>;
}
export type ToolCallEvent = BashToolCallEvent | CustomToolCallEvent;
export interface ToolCallEventResult {
    block?: boolean;
    reason?: string;
}
export interface InputEvent {
    type: "input";
    text: string;
}
export type InputEventResult = {
    action: "continue";
} | {
    action: "transform";
    text: string;
};
export type ExtensionHandler<E, R = undefined> = (event: E, ctx: ExtensionContext) => Promise<R | void> | R | void;
export interface ExtensionAPI {
    on(event: "session_start", handler: ExtensionHandler<SessionStartEvent>): () => void;
    on(event: "tool_call", handler: ExtensionHandler<ToolCallEvent, ToolCallEventResult>): () => void;
    on(event: "input", handler: ExtensionHandler<InputEvent, InputEventResult>): () => void;
    registerTool(tool: unknown): void;
    sendMessage(text: string): void;
}
