import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { tableCell } from "./markdown-table.mjs";
import { declaredProfiles, hasOwnSection, narrowerFieldRows, supportPageAdapters } from "./narrower-field-rows.mjs";

const { defaultAdapterRegistry } = await import("../packages/cli/dist/index.js");

/** An adapter with these profiles, each resolved by its own range as the page resolves it. */
const fakeAdapter = (profiles) => ({
  id: "fake",
  supportedHarnessVersions: () => profiles.map((profile) => profile.range),
  capabilities: ({ version }) => ({ profilesUsed: profiles.filter((profile) => profile.range === version) }),
});

describe("narrowerFieldRows", () => {
  it("lists a field only part of the builds rate, with every range that rates it", () => {
    const rows = narrowerFieldRows(
      fakeAdapter([
        { range: ">=1 <1.5", fields: { everywhere: { level: "exact" } } },
        {
          range: ">=1.5 <2",
          fields: {
            everywhere: { level: "exact" },
            later: { level: "exact", rationale: "from 1.5" },
            "tool.before.model.id": { level: "exact", range: ">=1.6 <2" },
            "tool.before.tool.cwd": { level: "exact" },
            never: { level: "unsupported" },
          },
        },
        {
          range: ">=2 <3",
          fields: { everywhere: { level: "exact" }, later: { level: "exact", rationale: "from 1.5" } },
        },
      ]),
      new Set(["everywhere"]),
    );
    expect(rows).toEqual(["| `>=1.5 <2`, `>=2 <3` | `later` | exact | from 1.5 |"]);
  });

  it("gives a field's own range inside its profile, and a pipe in a range does not end the cell", () => {
    const rows = narrowerFieldRows(
      fakeAdapter([
        {
          range: ">=1 <2 || >=3 <4",
          fields: { a: { level: "approximate", range: ">=1.5 <2" }, b: { level: "exact" } },
        },
      ]),
      new Set(),
    );
    expect(rows).toEqual(["| `>=1.5 <2` | `a` | approximate | — |", "| `>=1 <2 \\|\\| >=3 <4` | `b` | exact | — |"]);
  });
});

describe("docs/harness-support.md", () => {
  const doc = readFileSync(new URL("../docs/harness-support.md", import.meta.url), "utf8");
  // One "### <harness>" section per adapter, under "## Validation evidence".
  const sections = new Map(
    doc
      .slice(doc.indexOf("\n## Validation evidence\n"))
      .split(/\n(?=### )/)
      .slice(1)
      .map((section) => [section.slice(4, section.indexOf("\n")), section]),
  );
  const adapters = supportPageAdapters(defaultAdapterRegistry());

  // Review finding: Copilot rates toolCallId from 1.0.106, its recommended
  // range starts at 1.0.101, and the page listed it nowhere while saying a
  // field not listed is never produced.
  it.each(adapters.map((adapter) => [adapter.harness.displayName, adapter]))(
    "lists, in the %s section, every field a profile rates, with the range and level that rate it",
    (_name, adapter) => {
      const section = sections.get(adapter.harness.displayName);
      expect(section, adapter.harness.displayName).toBeDefined();
      const rows = section.split("\n").filter((line) => line.startsWith("| "));
      const toolCwd = section.split(/\n(?=#### )/).find((part) => part.startsWith("#### Tool working directory")) ?? "";
      const recommended = adapter.capabilities({
        id: adapter.id,
        version: adapter.harness.recommendedRange,
        delivery: "project",
        output: ".",
      }).fields;
      const missing = [];
      for (const profile of declaredProfiles(adapter)) {
        for (const [field, entry] of Object.entries(profile.fields ?? {})) {
          if (entry.level === "unsupported") continue;
          const name = `\`${field}\``;
          let shown;
          if (/\.tool\.cwd$/.test(field)) {
            // tool.cwd's own paragraph names the ranges that rate it.
            shown = toolCwd.includes("`tool.cwd` comes from") && toolCwd.includes(`\`${profile.range}\``);
          } else if (!hasOwnSection(field) && recommended?.[field] !== undefined) {
            // Every build of the recommended range produces it: the first table.
            shown = rows.some((row) => row.startsWith(`| ${name} | ${recommended[field].level} |`));
          } else {
            // A narrower field's row, or a model row: its range and its level.
            const range = `\`${tableCell(entry.range ?? profile.range)}\``;
            shown = rows.some((row) => row.includes(range) && row.includes(` ${name} | ${entry.level} |`));
          }
          if (!shown) missing.push(`${field} (${entry.level}) on ${entry.range ?? profile.range}`);
        }
      }
      expect(missing).toEqual([]);
    },
  );
});
