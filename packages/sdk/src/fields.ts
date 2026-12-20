import type { HookEventName, ToolScopedEventName } from "./events.js";
import { HOOK_EVENT_NAMES, isToolScopedEvent } from "./events.js";

/**
 * The model the harness reports on an event (ADR-0049), an envelope field
 * every event may carry. Each event rates it apart, because each native event
 * carries it or not.
 */
export const MODEL_FIELDS = ["model.id", "model.provider"] as const;

/**
 * Each event's own optional fields, as paths into the event (ADR-0027). The
 * correlation ids are added per event below. Required fields are not listed:
 * every decoder must supply them, so there is nothing to rate.
 */
export const OPTIONAL_EVENT_FIELDS = {
  "session.start": ["how", ...MODEL_FIELDS],
  "session.end": ["reason", ...MODEL_FIELDS],
  "prompt.before": [...MODEL_FIELDS],
  "model.request.before": [...MODEL_FIELDS],
  // tool.cwd: the call's working directory, where established (ADR-0045).
  // tool.profile: the client's optional Agent Plugins projection (ADR-0051).
  "tool.before": ["tool.cwd", "tool.profile", ...MODEL_FIELDS],
  "tool.after": ["tool.cwd", "tool.profile", ...MODEL_FIELDS],
  "tool.error": ["error.message", "tool.cwd", ...MODEL_FIELDS],
  "permission.request": ["tool.cwd", ...MODEL_FIELDS],
  "context.compact.before": ["trigger", ...MODEL_FIELDS],
  "context.compact.after": [...MODEL_FIELDS],
  "agent.start": ["agent.id", "agent.type", ...MODEL_FIELDS],
  "agent.stop": ["agent.id", "agent.type", "lastMessage", ...MODEL_FIELDS],
  "turn.stop": ["lastMessage", "continuationActive", ...MODEL_FIELDS],
} as const satisfies Record<HookEventName, readonly string[]>;

/** Whether an event-relative path or a full field id is one of the model's (ADR-0049). */
export function isModelField(pathOrId: string): boolean {
  return MODEL_FIELDS.some((path) => pathOrId === path || pathOrId.endsWith(`.${path}`));
}

/** Correlation ids every event may carry; `toolCallId` only where there is a tool. */
const CORRELATION_FIELDS = ["correlation.turnId", "correlation.agentId", "correlation.parentAgentId"] as const;
const TOOL_CORRELATION_FIELD = "correlation.toolCallId";

/** An optional field of event `E`, spelled as a path relative to the event. */
export type EventField<E extends HookEventName> =
  | (typeof OPTIONAL_EVENT_FIELDS)[E][number]
  | (typeof CORRELATION_FIELDS)[number]
  | (E extends ToolScopedEventName ? typeof TOOL_CORRELATION_FIELD : never);

/** The full, event-scoped id of an optional field, e.g. `"turn.stop.lastMessage"`. */
export type EventFieldId = { [E in HookEventName]: `${E}.${EventField<E>}` }[HookEventName];

/** The fields of event `E`, as full ids. */
export type EventFieldIdForEvent<E extends HookEventName> = `${E}.${EventField<E>}` & EventFieldId;

/**
 * How a hook may name one of its event's fields: event-relative
 * (`"lastMessage"`) or in full (`"turn.stop.lastMessage"`). `hook()` stores
 * the full id either way.
 */
export type FieldKey<E extends HookEventName> = EventField<E> | EventFieldIdForEvent<E>;

/** The event-relative paths of an event's optional fields. */
export function fieldsForEvent(event: HookEventName): string[] {
  return [
    ...OPTIONAL_EVENT_FIELDS[event],
    ...CORRELATION_FIELDS,
    ...(isToolScopedEvent(event) ? [TOOL_CORRELATION_FIELD] : []),
  ];
}

/** Every registered field id, grouped by event in vocabulary order. */
export const ALL_EVENT_FIELD_IDS: readonly EventFieldId[] = HOOK_EVENT_NAMES.flatMap((event) =>
  fieldsForEvent(event).map((path) => `${event}.${path}` as EventFieldId),
);

const FIELD_SET: ReadonlySet<string> = new Set(ALL_EVENT_FIELD_IDS);

export function isEventFieldId(value: string): value is EventFieldId {
  return FIELD_SET.has(value);
}

/**
 * Resolve an authored field key to a full id at `event`. A registered id passes
 * through, even one of another event, so the compiler's scope check still
 * reports it by its real name. No event-relative path starts with an event
 * name, so the two spellings cannot collide.
 */
export function canonicalField(event: HookEventName, key: string): string {
  return isEventFieldId(key) ? key : `${event}.${key}`;
}

/** The event-relative path of a field id, e.g. `"correlation.turnId"`. */
export function fieldPath(id: EventFieldId): string {
  const event = HOOK_EVENT_NAMES.find(
    (name) => id.startsWith(`${name}.`) && fieldsForEvent(name).includes(id.slice(name.length + 1)),
  );
  if (event === undefined) throw new Error(`unregistered field id "${id}"`);
  return id.slice(event.length + 1);
}

/** The event a field id is scoped to. */
export function fieldEvent(id: EventFieldId): HookEventName {
  const path = fieldPath(id);
  return id.slice(0, id.length - path.length - 1) as HookEventName;
}

/** The value at a field's path in an event, or `undefined` when absent. */
export function readEventField(event: object, path: string): unknown {
  let value: unknown = event;
  for (const segment of path.split(".")) {
    if (value === null || typeof value !== "object" || !Object.hasOwn(value, segment)) return undefined;
    value = (value as Record<string, unknown>)[segment];
  }
  return value;
}
