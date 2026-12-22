import { isDeepStrictEqual } from "node:util";

import { hookAppliesToTarget, type HookDefinition } from "@hooknostic/sdk";

type Metadata = Omit<HookDefinition, "run">;
export type StandardDeclaration = Omit<Metadata, "targets">;

export class StandardDeclarationError extends Error {}

// Matchers test membership. Their spelling and order don't change coverage.
function members<T extends string>(value: T | readonly T[]): T[] {
  return [...new Set(typeof value === "string" ? [value] : value)].sort();
}

function declaration(hook: Metadata): StandardDeclaration {
  const { event, id, capabilities, fields, match, timeoutMs } = hook;
  const result: StandardDeclaration = { event, id, capabilities: { ...capabilities } };
  if (fields?.length) result.fields = [...fields].sort();
  if (timeoutMs !== undefined) result.timeoutMs = timeoutMs;
  if (match?.kind !== undefined || match?.nativeName !== undefined) {
    result.match = {};
    if (match.kind !== undefined) result.match.kind = members(match.kind);
    if (match.nativeName !== undefined) result.match.nativeName = members(match.nativeName);
  }
  return result;
}

/** Capture the target's declarations while the analyzed entry is still loaded. */
export function standardDeclarations(hooks: readonly Metadata[], targetId: string): StandardDeclaration[] {
  return hooks.filter((hook) => hookAppliesToTarget(hook, targetId)).map(declaration);
}

/** Check the whole invoked group before matching or running its first hook. */
export function checkedStandardGroup(
  hooks: readonly HookDefinition[],
  event: HookDefinition["event"],
  wire: string,
  targetId: string,
  declarations: readonly StandardDeclaration[],
): HookDefinition[] {
  const expected = declarations.filter((hook) => hook.event === event);
  const loaded = hooks.filter((hook) => hook.event === event && hookAppliesToTarget(hook, targetId));
  const changed = (detail: string) =>
    new StandardDeclarationError(
      `${wire} hook declarations changed for target ${JSON.stringify(targetId)}: ${detail}. Keep declarations stable and put dynamic policy in run().`,
    );
  const group: HookDefinition[] = [];
  for (let i = 0; i < Math.max(expected.length, loaded.length); i++) {
    const plan = expected[i];
    const hook = loaded[i];
    if (!plan) throw changed(`unexpected hook ${JSON.stringify(hook!.id)}`);
    const id = JSON.stringify(plan.id);
    if (!hook) throw changed(`missing hook ${id}`);
    const actual = declaration(hook);
    if (actual.id !== plan.id)
      throw changed(`expected hook ${id} at position ${i + 1}, got ${JSON.stringify(actual.id)}`);
    for (const key of ["match", "capabilities", "fields", "timeoutMs"] as const) {
      if (!isDeepStrictEqual(actual[key], plan[key])) throw changed(`hook ${id} changed ${key}`);
    }
    const run = hook.run;
    if (typeof run !== "function") throw changed(`hook ${id} has no run function`);
    // Use the checked settings, not a second read after an earlier handler ran.
    group.push({ ...plan, run: run.bind(hook) });
  }
  return group;
}
