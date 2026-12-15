import type { BaseHookEvent } from "./events.js";

/**
 * For each rated model field of a target's range, as a full field id
 * (`"tool.before.model.id"`, `"prompt.before.model.provider"`), the
 * `harness.nativeEvent` values whose own payload fills it (ADR-0049, decision
 * 6). An adapter settles it from the range's field ratings at build time; a
 * field or native event it does not list is never filled.
 */
export type ModelSources = Readonly<Record<string, readonly string[]>>;

/**
 * `event` with the model its native payload stated, for an adapter's decoder
 * (ADR-0049). `stated` is the payload's own id and provider, read from the
 * harness's keys and nothing else. Each part is set only where `sources`
 * lists the event's emitted native event for that field, and only as the
 * harness's string, verbatim. A provider without an id sets nothing. The event
 * comes back unchanged otherwise, and `raw` is never touched.
 */
export function withReportedModel<E extends BaseHookEvent>(
  event: E,
  sources: ModelSources | undefined,
  stated: { id?: unknown; provider?: unknown } | undefined,
): E {
  if (sources === undefined || stated === undefined) return event;
  const filledFrom = (path: string) => sources[`${event.event}.${path}`]?.includes(event.harness.nativeEvent) === true;
  const { id, provider } = stated;
  if (typeof id !== "string" || !filledFrom("model.id")) return event;
  const model = { id, ...(typeof provider === "string" && filledFrom("model.provider") ? { provider } : {}) };
  const { raw, ...rest } = event;
  return { ...rest, model, raw } as E;
}
