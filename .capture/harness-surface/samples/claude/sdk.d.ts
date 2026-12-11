// Sample for scripts/harness-surface.test.mjs: the shape of the Claude Agent
// SDK's sdk.d.ts (hook names, input/output types), cut down to two events.
export declare type BaseHookInput = {
    session_id: string;
    transcript_path: string;
    cwd: string;
    permission_mode?: string;
};

export declare const HOOK_EVENTS: readonly ['PreToolUse', 'Stop'];

export declare const BUILTIN_TOOL_NAMES: readonly ['Bash', 'Edit', 'Read'];

export declare type HookPermissionDecision = 'allow' | 'deny' | 'ask';

export declare type McpServerProvenance = {
    name: string;
    built_in?: true;
};

export declare type PreToolUseHookInput = BaseHookInput & {
    hook_event_name: 'PreToolUse';
    tool_name: string;
    tool_input: unknown;
    tool_use_id: string;
    mcp_server?: McpServerProvenance;
};

export declare type PreToolUseHookSpecificOutput = {
    hookEventName: 'PreToolUse';
    permissionDecision?: HookPermissionDecision;
    updatedInput?: Record<string, unknown>;
};

export declare type StopHookInput = BaseHookInput & {
    hook_event_name: 'Stop';
    stop_hook_active: boolean;
};

/** Declared, but no HOOK_EVENTS entry names it. */
export declare type TeammateIdleHookInput = BaseHookInput & {
    hook_event_name: 'TeammateIdle';
};

export declare type SyncHookJSONOutput = {
    continue?: boolean;
    decision?: 'approve' | 'block';
    systemMessage?: string;
    hookSpecificOutput?: PreToolUseHookSpecificOutput;
};

export declare type AsyncHookJSONOutput = {
    async: true;
    asyncTimeout?: number;
};

export declare type HookCallback = (input: unknown, toolUseID: string | undefined) => Promise<SyncHookJSONOutput>;

export declare interface HookCallbackMatcher {
    matcher?: string;
    hooks: HookCallback[];
    onFailure?: 'continue' | 'block';
}
