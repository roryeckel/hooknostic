import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { laterBuild, laterSuffix, writeNewFiles } from "../.capture/pi/promote-later.mjs";

// Illustrative builds, not real pi facts: a reference build and its line.
const LINE = { referenceVersion: "3.4.0", range: ">=3 <4" };

describe("promote-sessions --later", () => {
  it("accepts a release newer than the reference build inside the profile range", () => {
    expect(laterBuild("3.10.0", LINE)).toBe("3.10.0");
    expect(laterBuild("3.4.1", LINE)).toBe("3.4.1");
    expect(laterSuffix("3.10.2")).toBe("-3.10");
  });

  it.each([
    ["an older build", "3.2.0", /not newer/],
    ["the reference build", "3.4.0", /not newer/],
    ["a build of another major line", "4.0.0", /outside the profile range/],
    ["a prerelease", "3.11.0-beta.1", /release version/],
    ["a malformed version", "3.10", /release version/],
    ["no version", undefined, /release version/],
  ])("refuses %s", (_label, version, message) => {
    expect(() => laterBuild(version, LINE)).toThrow(message);
  });

  describe("writing", () => {
    let dir;
    afterEach(() => {
      if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
      dir = undefined;
    });

    it("writes every new file", () => {
      dir = mkdtempSync(join(tmpdir(), "hkn-pi-promote-later-"));
      writeNewFiles(
        new Map([
          [join(dir, "a-3.10.input.json"), "a\n"],
          [join(dir, "a-3.10.enrichment.json"), "b\n"],
        ]),
      );
      expect(readFileSync(join(dir, "a-3.10.input.json"), "utf8")).toBe("a\n");
      expect(readFileSync(join(dir, "a-3.10.enrichment.json"), "utf8")).toBe("b\n");
    });

    it("replaces no existing file, and writes none of the set when one exists", () => {
      // A 3.10.1 promotion shares the -3.10 suffix with a committed 3.10.0 capture.
      dir = mkdtempSync(join(tmpdir(), "hkn-pi-promote-later-"));
      const existing = join(dir, "a-3.10.input.json");
      writeFileSync(existing, "3.10.0 evidence\n");
      const fresh = join(dir, "a-3.10.enrichment.json");
      expect(() =>
        writeNewFiles(
          new Map([
            [fresh, "new\n"],
            [existing, "3.10.1 capture\n"],
          ]),
        ),
      ).toThrow(/Refusing to replace/);
      expect(readFileSync(existing, "utf8")).toBe("3.10.0 evidence\n");
      expect(existsSync(fresh)).toBe(false);
    });
  });
});
