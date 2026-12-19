import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { OPENCODE_WILDCARD_NOTICE, skillPermissionSource } from "./skill-policy.js";

describe("the copied OpenCode matcher's notice", () => {
  it("travels with the matcher in every module that holds it", () => {
    // Both the project and the package projections emit this source.
    const source = skillPermissionSource({ review: false });
    expect(source).toContain(OPENCODE_WILDCARD_NOTICE);
    expect(source.indexOf("Copyright (c) 2025 opencode")).toBeLessThan(source.indexOf('replaceAll("*", ".*")'));
    expect(skillPermissionSource({})).toBe("");
  });

  it("is the licence text this package's NOTICE carries", () => {
    const licence = (text: string) =>
      text.slice(text.indexOf("MIT License"), text.indexOf("SOFTWARE.", text.lastIndexOf("THE")) + "SOFTWARE.".length);
    const emitted = OPENCODE_WILDCARD_NOTICE.split("\n")
      .map((line) => line.replace(/^\s*\* ?/, ""))
      .join("\n");
    const notice = readFileSync(new URL("../NOTICE", import.meta.url), "utf8").replaceAll("\r\n", "\n");
    expect(licence(emitted)).toBe(licence(notice));
    expect(licence(notice)).toContain("Permission is hereby granted");
  });
});
