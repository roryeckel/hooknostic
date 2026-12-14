import { describe, expect, it } from "vitest";

import { producesField } from "./field-rating.js";

describe("producesField", () => {
  it("counts a rated entry, and neither an absent one nor an explicitly unsupported one", () => {
    expect(producesField({ "tool.before.tool.cwd": { level: "exact" } }, "tool.before.tool.cwd")).toBe(true);
    expect(
      producesField({ "tool.before.tool.cwd": { level: "approximate", rationale: "r" } }, "tool.before.tool.cwd"),
    ).toBe(true);
    expect(producesField({}, "tool.before.tool.cwd")).toBe(false);
    expect(
      producesField({ "tool.before.tool.cwd": { level: "unsupported", rationale: "never" } }, "tool.before.tool.cwd"),
    ).toBe(false);
  });
});
