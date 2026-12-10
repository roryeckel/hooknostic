import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { isDatedRecord, matchesDeclaredRanges } from "./check-version-literals.mjs";

describe("dated records", () => {
  const file = "docs/decisions/0043-capability-evidence.md";
  const audited = "- Claude Code `>=2.0 <3`: `permission.request.context.add` (the drive asserts";

  const auditedCodex = "- Codex CLI `>=0.140 <1`: `tool.before.requestApproval` (inconclusive),";

  it("exempts the audit lines an accepted record reports from a past commit", () => {
    expect(isDatedRecord(file, audited)).toBe(true);
    expect(isDatedRecord(file, auditedCodex)).toBe(true);
    // Each exemption names a line the record really contains.
    const lines = readFileSync(new URL(`../${file}`, import.meta.url), "utf8").split(/\r?\n/);
    expect(lines.filter((line) => isDatedRecord(file, line))).toEqual([audited, auditedCodex]);
  });

  it("still checks the same range anywhere else", () => {
    expect(isDatedRecord("docs/concepts.md", audited)).toBe(false);
    expect(isDatedRecord("docs/concepts.md", auditedCodex)).toBe(false);
    expect(isDatedRecord(file, "Claude Code `>=2.0 <3` is supported.")).toBe(false);
    expect(isDatedRecord(file, "Codex CLI `>=0.140 <1` is supported.")).toBe(false);
    expect(isDatedRecord(file, "- Pi `>=0.84 <1`: `turn.stop.prevent` (emulated). Its only probe counted two")).toBe(
      false,
    );
  });
});

describe("documented version ranges", () => {
  const split = new Set([">=1.2 <2 <1.3.4", ">=1.2 <2 >=1.3.4"]);

  it.each([">=1.2 <2", ">=1.2.0 <2.0.0-0"])("retains the complete declared profile union %s", (range) => {
    expect(matchesDeclaredRanges(range, split)).toBe(true);
  });

  it.each([">=1.1 <2", ">=1.2 <3", ">=1.3 <2", ">=1.3.5 <2", ">=invalid"])(
    "rejects undeclared coverage or arbitrary new boundaries %s",
    (range) => expect(matchesDeclaredRanges(range, split)).toBe(false),
  );

  it("rejects a union with a gap between declared profiles", () => {
    expect(matchesDeclaredRanges(">=1.2 <2", new Set([">=1.2 <1.3", ">=1.4 <2"]))).toBe(false);
  });

  it("retains each authored profile range", () => {
    for (const range of split) expect(matchesDeclaredRanges(range, split)).toBe(true);
  });
});
