import semver from "semver";

import type { RuntimePolicy } from "@hooknostic/sdk";
import { hookAppliesToTarget } from "@hooknostic/sdk";

import type { HookIR } from "./ir.js";
import { covers, profileSpans, readingOf, targetSpans } from "./version-spans.js";

/**
 * Group a plugin's hooks by the native event that will dispatch them.
 *
 * Both command-hook generators need this twice — once to decide which native
 * events to emit, once to size each one's timeout — and computing it here keeps
 * one copy of the reachability rule instead of one per adapter. Events the
 * target has no name for are dropped, so a returned entry always has at least
 * one hook: "no reaching hooks" stops being a case a caller has to defend
 * against.
 */
export function hooksByNativeEvent(
  hooks: HookIR[],
  targetId: string,
  nativeEventOf: (event: HookIR["event"]) => string | undefined,
): Map<string, HookIR[]> {
  const grouped = new Map<string, HookIR[]>();
  for (const hook of hooks) {
    if (!hookAppliesToTarget(hook, targetId)) continue;
    const nativeEvent = nativeEventOf(hook.event);
    if (nativeEvent === undefined) continue;
    const existing = grouped.get(nativeEvent);
    if (existing) existing.push(hook);
    else grouped.set(nativeEvent, [hook]);
  }
  return grouped;
}

/**
 * The handler half of one native event's deadline: the budget of every hook
 * that reaches it, each its own `timeoutMs` or `runtime.timeoutMs` when it
 * declares none, summed because one dispatcher runs them in turn. The process
 * allowance is the other half (ADR-0039).
 */
export function handlerBudgetMs(reaching: readonly HookIR[], runtime: Required<RuntimePolicy>): number {
  return reaching.reduce((sum, hook) => sum + (hook.timeoutMs ?? runtime.timeoutMs), 0);
}

/**
 * The native per-event timeout a command-hook harness should be given.
 *
 * The harness's timeout bounds the whole dispatcher process, but the dispatcher
 * runs *every* matching hook, sequentially, each under its own budget. Sizing
 * the native value from a single hook's budget under-counts as soon as an event
 * has more than one hook: the dispatcher believes it has N budgets and the
 * harness kills the process after one. The result is not a partial response —
 * it is no response at all, and which hooks ran depends on declaration order.
 *
 * So sum the budgets of the hooks that reach this event. Deliberately
 * conservative: `ToolMatch` disjointness means two hooks on one event often
 * cannot both fire, so the true worst case is usually smaller. Over-estimating
 * costs a longer ceiling on a path that already has per-handler timeouts.
 *
 * The process allowance (`runtime.processAllowanceMs`) is the other half of the
 * harness's deadline: process start, stdin read, decode and stdout flush, none
 * of which sit inside a handler budget. It is added once per native event, not
 * once per hook, because one dispatcher process serves them all (ADR-0039).
 *
 * Some native events carry a cap the harness enforces regardless of the ask
 * (`ceilingSeconds`). There the allowance is the policy's, or less when the cap
 * leaves less room: taking all the headroom would turn the deadline into the cap
 * itself, holding a wedged process for the harness's maximum instead of the
 * budget we chose. Shrinking the allowance still leaves the handler budgets
 * fitting, so nothing is hidden; what remains over the cap is a real overrun,
 * and `assertNativeTimeoutFits` refuses it.
 *
 * `gatherMs` is a wait an adapter's dispatcher makes before the first handler
 * runs, for something the payload does not carry (Copilot's read of the stop
 * transcript, ADR-0027). It is budgeted as a handler is: added to the total,
 * so it is not taken from the allowance, and under a cap it is part of what
 * must fit.
 *
 * Note what this deliberately does *not* do: clamp the result up to
 * `runtime.timeoutMs`. That looks like a harmless zero-guard and is in fact a
 * floor that silently discards every budget smaller than the global — a guard
 * declaring 50ms under a 900s default would still emit a 901s ceiling, making
 * per-hook budgets inert in the lowering direction, which is the direction they
 * exist for. The schema keeps budgets positive, so no clamp is needed.
 */
export function nativeTimeoutSeconds(
  reaching: HookIR[],
  runtime: Required<RuntimePolicy>,
  options: { ceilingSeconds?: number; gatherMs?: number } = {},
): number {
  const totalMs = handlerBudgetMs(reaching, runtime) + (options.gatherMs ?? 0);
  const allowanceMs =
    options.ceilingSeconds === undefined
      ? runtime.processAllowanceMs
      : Math.min(runtime.processAllowanceMs, Math.max(0, options.ceilingSeconds * 1000 - totalMs));
  return Math.ceil((totalMs + allowanceMs) / 1000);
}

/**
 * Fail a build whose budgets exceed what the harness will actually grant.
 *
 * Some native events carry a hard cap the harness enforces regardless of the
 * configured timeout — Codex clamps `SessionEnd` to 3 seconds, Claude to 60 —
 * and a dispatcher that believes it has longer is killed mid-dispatch, which
 * produces no response at all rather than a partial one. That is the same
 * failure `nativeTimeoutSeconds` exists to prevent, arriving from the other
 * direction, so it gets the same treatment: refuse at build time rather than
 * emit an artifact that cannot work.
 *
 * Clamping instead would be the silent option. The budget the dispatcher uses
 * lives in the bundle, not in the manifest, so lowering only the manifest value
 * leaves the mismatch in place and hides it.
 *
 * The one value that may be reduced to fit is the process allowance, because it
 * is not part of what the dispatcher needs: `nativeTimeoutSeconds` takes what
 * the cap leaves, and only an overrun of the handler budgets themselves reaches
 * this refusal.
 */
export function assertNativeTimeoutFits(
  nativeEvent: string,
  seconds: number,
  ceilings: Record<string, number | undefined>,
  targetLabel: string,
): void {
  const ceiling = ceilings[nativeEvent];
  if (ceiling === undefined || seconds <= ceiling) return;
  throw new Error(
    `hooks on "${nativeEvent}" need ${seconds}s but ${targetLabel} grants at most ${ceiling}s ` +
      `for that event, so the dispatch would be killed before it answers. ` +
      `Lower the hooks' timeoutMs (or runtime.timeoutMs) so the total fits, or move the work ` +
      `to an event without that cap.`,
  );
}

/**
 * Whether every version a target could resolve to is inside `supported`.
 *
 * `semver.intersects` is the wrong test for declining an unestablished shape: a
 * target range that merely OVERLAPS the supported one still admits versions
 * outside it, and the build would then emit an artifact for a version nobody has
 * watched work. Subset is the honest question.
 *
 * It is asked of builds as capability resolution reads them (ADR-0043,
 * amendment of 2026-12-15), not by node-semver's `subset`: a target that names
 * a prerelease holds every build in its bounds, and is within wherever
 * `supported` holds those builds, so `1.2.0-beta.1` is within `>=1.0.0`. A
 * prerelease of the build `supported` starts at comes before it, outside the
 * evidence, and is not. A target that holds no build is not within anything:
 * there is nothing for the evidence to establish.
 */
export function rangeWithin(target: string, supported: string): boolean {
  if (semver.validRange(target) === null || semver.validRange(supported) === null) return false;
  const reading = readingOf(target);
  const builds = targetSpans(target, reading);
  return builds.length > 0 && covers(builds, profileSpans([supported], reading).flat());
}
