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
 * Where a decoder reads the model in its native payload: one reader per part,
 * each reading the harness's own key and nothing else.
 */
export interface ModelReaders {
  id: () => unknown;
  provider?: () => unknown;
}

/**
 * `event` with the model its native payload stated, for an adapter's decoder
 * (ADR-0049). A reader runs only once `sources` lists the event's emitted
 * native event for its part, so an event or range that is not rated never
 * touches the native model path, which on an in-process harness is a live
 * object. Each part is the harness's string, verbatim; a provider without an
 * id sets nothing. The event comes back unchanged otherwise, and `raw` is
 * never touched.
 */
export function withReportedModel<E extends BaseHookEvent>(
  event: E,
  sources: ModelSources | undefined,
  read: ModelReaders,
): E {
  if (sources === undefined) return event;
  const filledFrom = (path: string) => sources[`${event.event}.${path}`]?.includes(event.harness.nativeEvent) === true;
  if (!filledFrom("model.id")) return event;
  const id = read.id();
  if (typeof id !== "string") return event;
  const provider = read.provider !== undefined && filledFrom("model.provider") ? read.provider() : undefined;
  const model = { id, ...(typeof provider === "string" ? { provider } : {}) };
  const { raw, ...rest } = event;
  return { ...rest, model, raw } as E;
}
