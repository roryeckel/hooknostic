// The optional event fields a harness produces only on part of its validated
// builds, for docs/harness-support.md (scripts/generate-harness-support.mjs).
//
// Each harness's "Optional event fields" table resolves the recommended range,
// which keeps a field only where every build in that range produces it. A
// field rated on later builds alone, such as Copilot's toolCallId from
// 1.0.106, was left out of that table, under a line saying that a field not
// listed is never produced. These rows list each such field with the ranges
// that rate it. `model` and `tool.cwd` are left to their own sections, which
// already list their ranges.
import { tableCell } from "./markdown-table.mjs";

/**
 * The adapters the page has a section for: one per harness family, each
 * resolved at its family's recommended range.
 */
export function supportPageAdapters(registry) {
  return Object.values(registry).flatMap((adapter) =>
    adapter.harnessFamilies
      ? adapter.harnessFamilies.map(
          (harness) =>
            adapter.resolveTarget({
              id: adapter.id,
              version: harness.recommendedRange,
              delivery: "project",
              output: ".",
            }).adapter,
        )
      : [adapter],
  );
}

/** A field id whose section of its own lists its ranges: `model` (ADR-0049) and `tool.cwd` (ADR-0045). */
export function hasOwnSection(field) {
  return /\.model\.(id|provider)$/.test(field) || /\.tool\.cwd$/.test(field);
}

/**
 * Every profile `adapter` declares, once, keyed by range: what each of its
 * validated ranges resolves to, as the "Reported model" section reads them.
 */
export function declaredProfiles(adapter) {
  const profiles = new Map();
  for (const range of adapter.supportedHarnessVersions()) {
    const resolved = adapter.capabilities({ id: adapter.id, version: range, delivery: "project", output: "." });
    for (const profile of resolved.profilesUsed) profiles.set(profile.range, profile);
  }
  return [...profiles.values()];
}

/**
 * One table row per field that some profile rates above `unsupported` and
 * `listed` (the recommended range's table) omits, with every range that rates
 * it at that level and rationale. A field's own range inside its profile, where
 * it has one, is the range shown.
 */
export function narrowerFieldRows(adapter, listed) {
  const rows = new Map();
  for (const profile of declaredProfiles(adapter)) {
    for (const [field, entry] of Object.entries(profile.fields ?? {})) {
      if (entry.level === "unsupported" || listed.has(field) || hasOwnSection(field)) continue;
      const rationale = entry.rationale ?? "—";
      const key = JSON.stringify([field, entry.level, rationale]);
      const row = rows.get(key) ?? { field, level: entry.level, rationale, ranges: [] };
      const range = entry.range ?? profile.range;
      if (!row.ranges.includes(range)) row.ranges.push(range);
      rows.set(key, row);
    }
  }
  return [...rows.values()].map(
    (row) =>
      `| ${row.ranges.map((range) => "`" + tableCell(range) + "`").join(", ")} | \`${row.field}\` | ${row.level} | ` +
      `${tableCell(row.rationale)} |`,
  );
}
