import type { FieldMatrix } from "@hooknostic/core";
import type { EventFieldId } from "@hooknostic/sdk";

/**
 * Whether a resolved field matrix says the decoder produces a field: an entry
 * that is not `unsupported` (ADR-0027). An absent entry and an explicitly
 * unsupported one mean the same, as `hooknostic dispatch` and the build read
 * them.
 */
export function producesField(fields: FieldMatrix, id: EventFieldId): boolean {
  const entry = fields[id];
  return entry !== undefined && entry.level !== "unsupported";
}
