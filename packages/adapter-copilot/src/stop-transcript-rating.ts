import type { CapabilityProfile } from "@hooknostic/core";
import { resolveCapabilityMatrix } from "@hooknostic/core";

/**
 * Whether a shim built for a target range may read the session event log a
 * stop names, to produce `turn.stop.lastMessage`: where the range's resolved
 * rating claims the field, through the same resolution a build uses. A range
 * that reaches a profile that does not rate it resolves the field absent, and
 * a shim that read the file there would hand that target a field its build
 * calls never produced. Without a range, no: nothing says which builds the
 * target holds. A hook must still declare the field (ADR-0027 §7).
 *
 * Today every Copilot profile rates the field, so for the adapter's own
 * profiles this is false only without a range or for one they do not cover;
 * `profiles` is a parameter so the gate is tested against a set where one does
 * not.
 */
export function ratesStopLastMessage(range: string | undefined, profiles: CapabilityProfile[]): boolean {
  if (range === undefined) return false;
  const fields = resolveCapabilityMatrix("copilot", profiles, range).fields ?? {};
  const level = fields["turn.stop.lastMessage"]?.level;
  return level !== undefined && level !== "unsupported";
}
