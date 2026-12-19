// Sample for scripts/harness-surface.test.mjs: the shape of the Copilot CLI's
// bundled copilot-sdk/types.d.ts, cut down to two handlers.
export interface ToolResultObject {
    textResultForLlm: string;
    resultType: "success" | "failure";
}
export interface BaseHookInput {
    sessionId: string;
    timestamp: Date;
    workingDirectory: string;
}
export interface PreToolUseHookInput extends BaseHookInput {
    toolCallId?: string;
    toolName: string;
    toolArgs: unknown;
}
export interface PreToolUseHookOutput {
    permissionDecision?: "allow" | "deny" | "ask";
    modifiedArgs?: unknown;
}
export type PreToolUseHandler = (input: PreToolUseHookInput, invocation: {
    sessionId: string;
}) => Promise<PreToolUseHookOutput | void> | PreToolUseHookOutput | void;
export interface PostToolUseHookInput extends BaseHookInput {
    toolName: string;
    toolResult: ToolResultObject;
}
export type PostToolUseHandler = (input: PostToolUseHookInput, invocation: {
    sessionId: string;
}) => Promise<void> | void;
export interface SessionHooks {
    onPreToolUse?: PreToolUseHandler;
    onPostToolUse?: PostToolUseHandler;
}
