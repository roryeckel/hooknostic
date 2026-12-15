// What a target range resolves to, apart from ADR-0049's model ratings, as a
// short digest: the profiles used, every capability cell (level, rationale,
// evidence), every other field rating, and the diagnostics. model-scope.test.ts
// compares today's digests with those of the commit before ADR-0049 landed
// (capability-baseline.json), so a change to how model is rated cannot move
// any capability, as a profile split did.
import { createHash } from "node:crypto";

/** JSON with object keys sorted, so a digest does not depend on key order. */
function stable(value) {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .filter((key) => value[key] !== undefined)
      .map((key) => `${JSON.stringify(key)}:${stable(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

const isModelField = (id) => /\.model\.(id|provider)$/.test(id);

/** The digest of one resolution, model ratings left out. */
export function digestResolution(resolved) {
  const fields = Object.fromEntries(Object.entries(resolved.fields ?? {}).filter(([id]) => !isModelField(id)));
  const text = stable({
    profiles: resolved.profilesUsed.map((profile) => profile.range),
    matrix: resolved.matrix ?? null,
    fields,
    diagnostics: resolved.diagnostics,
  });
  return createHash("sha256").update(text).digest("hex").slice(0, 32);
}

/**
 * The ranges a family is resolved at: each profile's range, their union, and
 * for every build a record names, the build and a prerelease-bounded range
 * around it (the kind a split could no longer prove covered).
 */
export function sweepRanges(profiles) {
  const versions = [
    ...new Set(profiles.flatMap((profile) => profile.source.validatedOn.map((record) => record.version))),
  ];
  return [
    ...new Set([
      ...profiles.map((profile) => profile.range),
      profiles.map((profile) => profile.range).join(" || "),
      ...versions,
      ...versions.map((version) => {
        const [major, minor, patch] = version.split(/[.-]/).map((part) => Number.parseInt(part, 10));
        return `>=${major}.${minor}.${Math.max(patch - 1, 0)}-beta.1 <${major}.${minor + 1}.0`;
      }),
    ]),
  ];
}
