import { readFileSync } from "node:fs";

import semver from "semver";
import { describe, expect, it } from "vitest";

import { codexAdapter } from "../packages/adapter-codex/src/index.js";
import { declaredCoverage, isDatedRecord, matchesDeclaredRanges } from "./check-version-literals.mjs";

const ADR_0043 = "docs/decisions/0043-capability-evidence.md";
const adrLines = () => readFileSync(new URL(`../${ADR_0043}`, import.meta.url), "utf8").split(/\r?\n/);

describe("dated records", () => {
  const file = ADR_0043;
  const audited = "- Claude Code `>=2.0 <3`: `permission.request.context.add` (the drive asserts";

  it("exempts the audit line an accepted record reports from a past commit", () => {
    expect(isDatedRecord(file, audited)).toBe(true);
    // The exemption names a line the record really contains.
    expect(adrLines().filter((line) => isDatedRecord(file, line))).toEqual([audited]);
  });

  it("still checks the same range anywhere else", () => {
    expect(isDatedRecord("docs/concepts.md", audited)).toBe(false);
    expect(isDatedRecord(file, "Claude Code `>=2.0 <3` is supported.")).toBe(false);
    expect(isDatedRecord(file, "- Codex CLI `>=0.140 <1`: `tool.before.requestApproval` (inconclusive),")).toBe(false);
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

  describe("profiles that split a build line, each written as a tight range", () => {
    // `<1.5` is `<1.5.0-0` and `>=1.5` is `>=1.5.0`: no stable build between.
    const adjacent = new Set([">=1.2 <1.5", ">=1.5 <2"]);

    it.each([">=1.2 <2", ">=1.2.0 <2.0.0-0"])("accepts their complete union %s", (range) => {
      expect(matchesDeclaredRanges(range, adjacent)).toBe(true);
    });

    it("accepts the union of three, in any order, and each profile spelled out", () => {
      const three = new Set([">=1.8 <2", ">=1.2 <1.5", ">=1.5 <1.8"]);
      expect(matchesDeclaredRanges(">=1.2 <2", three)).toBe(true);
      expect(matchesDeclaredRanges(">=1.2.0 <1.5.0-0", three)).toBe(true);
      expect(matchesDeclaredRanges(">=1.5.0 <1.8.0-0", three)).toBe(true);
    });

    it("accepts bounds that meet exactly", () => {
      expect(matchesDeclaredRanges(">=1.2.0 <2.0.0", new Set([">=1.2.0 <1.5.0", ">=1.5.0 <2.0.0"]))).toBe(true);
      expect(matchesDeclaredRanges(">1.2.0 <=2.0.0", new Set([">1.2.0 <=1.5.0", ">1.5.0 <=2.0.0"]))).toBe(true);
    });

    it.each([">=1.3 <2", ">=1.2 <1.8", ">=1.1 <2", ">=1.2 <3", ">=1.4 <1.6"])(
      "rejects an arbitrary new boundary or undeclared coverage %s",
      (range) => expect(matchesDeclaredRanges(range, adjacent)).toBe(false),
    );

    it("rejects the union across a gap, however small", () => {
      expect(matchesDeclaredRanges(">=1.2 <2", new Set([">=1.2 <1.5", ">=1.6 <2"]))).toBe(false);
      expect(matchesDeclaredRanges(">=1.2 <2", new Set([">=1.2 <1.5", ">=1.5.1 <2"]))).toBe(false);
      expect(matchesDeclaredRanges(">=1.2 <2", new Set([">=1.2 <1.5", ">1.5.0 <2"]))).toBe(false);
    });

    it.each([[[">=1.2 <1.5", ">=1.5 <2", ">=1.5 <1.8"]], [[">=1.2 <1.5", ">=1.5 <1.8", ">=1.5 <2"]]])(
      "finds the union whichever profile sharing a bound comes first: %j",
      (ranges) => {
        // Joining >=1.2 <1.5 to >=1.5 <1.8 first must leave it free to join >=1.5 <2.
        expect(matchesDeclaredRanges(">=1.2 <2", new Set(ranges))).toBe(true);
      },
    );

    /** Every order of `items`. */
    const orders = (items) =>
      items.length <= 1
        ? [items]
        : items.flatMap((item, index) =>
            orders([...items.slice(0, index), ...items.slice(index + 1)]).map((rest) => [item, ...rest]),
          );

    it.each([
      [">=1.2 <2", [">=1.2 <1.5", ">=1.5 <2", ">=1.5 <1.8"], true],
      [">=1.2 <2", [">=1.2 <1.5", ">=1.5 <1.8", ">=1.8 <2", ">=1.5 <2"], true],
      [">=1.2 <2", [">=1.2 <1.5", ">=1.6 <2", ">=1.5 <1.6", ">=1.5 <1.55"], true],
      [">=1.2 <2", [">=1.2 <1.5", ">=1.6 <2", ">=1.5 <1.55"], false],
      [">=1.2 <2", [">=1.2 <2 <1.3.4", ">=1.2 <2 >=1.3.4", ">=1.5 <3"], true],
      [">=1.3 <2", [">=1.2 <1.5", ">=1.5 <2", ">=1.5 <1.8"], false],
    ])("gives %s the same answer for every order of %j", (range, ranges, expected) => {
      for (const order of orders(ranges)) {
        expect(matchesDeclaredRanges(range, new Set(order)), JSON.stringify(order)).toBe(expected);
      }
    });

    it.each([
      [">=1 <2.0.0-beta", [">=1 <2", ">=2.0.0 <2.0.0-beta"]],
      [">=1 <2.0.0-rc.1", [">=1 <2", ">=2.0.0 <2.0.0-rc.1"]],
      [">=1 <1.5.0-beta", [">=1 <1.5.0", ">=1.5.0 <1.5.0-beta"]],
    ])("joins no range to an empty clause, so %s stays undeclared", (range, ranges) => {
      // The empty clause admits nothing, but its upper bound would carry the
      // join over prereleases neither range admits (2.0.0-alpha, 1.5.0-alpha).
      expect(matchesDeclaredRanges(range, new Set(ranges))).toBe(false);
    });

    it("leaves every unsatisfiable declared clause out of the coverage", () => {
      expect(declaredCoverage([">=2.0.0 <2.0.0-beta", ">=1.0.0 <1.0.0", ">2.0.0 <2.0.1-0", "<1.0.0 >1.0.0"])).toEqual(
        [],
      );
      expect(declaredCoverage([">=1 <2", ">=2.0.0 <2.0.0-beta"])).toEqual([">=1.0.0 <2.0.0-0"]);
    });

    it("admits, in every joined clause, only versions some declared range admits", () => {
      // A small seeded generator: the same sets on every run.
      let seed = 0x2f6e2b1;
      const next = () => {
        seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
        return seed / 2 ** 32;
      };
      const pick = (items) => items[Math.floor(next() * items.length)];
      const versions = [
        "1.0.0",
        "1.0.0-beta",
        "1.2.0",
        "1.5.0-0",
        "1.5.0-alpha",
        "1.5.0",
        "1.8.0",
        "2.0.0-0",
        "2.0.0-alpha",
        "2.0.0-beta",
        "2.0.0",
        "2.0.1-0",
        "2.0.1",
      ];
      const bound = () => pick(["1", "1.2", "1.5", "1.5.0", "1.5.0-beta", "2", "2.0.0", "2.0.0-beta", "2.0.1-0"]);
      const range = () => `${pick([">=", ">"])}${bound()} ${pick(["<", "<="])}${bound()}`;
      for (let round = 0; round < 400; round++) {
        const declared = Array.from({ length: 1 + Math.floor(next() * 4) }, range);
        for (const candidate of declaredCoverage(declared)) {
          for (const version of versions) {
            if (!semver.satisfies(version, candidate)) continue;
            expect(
              declared.some((value) => semver.satisfies(version, value)),
              `${version} is admitted by ${candidate}, joined from ${JSON.stringify(declared)}, and by none of them`,
            ).toBe(true);
          }
        }
      }
    });

    it("joins only at the tight prerelease bound a partial version is written in", () => {
      // `<1.5.0-beta` leaves 1.5.0-beta.x out: a boundary no profile wrote as `<1.5`.
      expect(matchesDeclaredRanges(">=1.2 <2", new Set([">=1.2 <1.5.0-beta", ">=1.5 <2"]))).toBe(false);
      expect(matchesDeclaredRanges(">=1.2 <2", new Set([">=1.2 <1.5.1-0", ">=1.5 <2"]))).toBe(false);
    });
  });

  it("accepts ADR-0043's Codex audit line against Codex's declared ranges", () => {
    const adapter = codexAdapter();
    const declared = new Set([
      adapter.harness.recommendedRange,
      ...adapter.supportedHarnessVersions(),
      ...(adapter.agentPluginProjector?.profiles ?? []).map((profile) => profile.range),
    ]);
    const line = adrLines().find((entry) => entry.startsWith("- Codex CLI `"));
    const range = /`(>=[^`]+)`/.exec(line)[1];
    expect(matchesDeclaredRanges(range, declared), `${range} against ${[...declared].join(", ")}`).toBe(true);
  });
});
