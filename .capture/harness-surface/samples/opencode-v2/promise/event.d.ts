// Sample for scripts/harness-surface.test.mjs: the shape of @opencode/plugin's
// dist/promise/event.d.ts, with the client's event union declared inline.
type OpenCodeEvent = {
    type: "server.connected";
} | {
    type: "session.created";
} | {
    type: "session.idle";
} | {
    type: `rpc.${string}`;
};
type EventType = Exclude<OpenCodeEvent["type"], "server.connected">;
export interface EventDomain {
    readonly subscribe: <Type extends EventType = EventType>(options?: { types?: Type[] }) => AsyncIterable<OpenCodeEvent>;
}
export {};
