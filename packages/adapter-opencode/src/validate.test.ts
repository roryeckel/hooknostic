import { describe, expect, it } from "vitest";

import { block, replaceInput } from "@hooknostic/sdk";

import { validateOpenCodeRewrite } from "./validate.js";

describe("validateOpenCodeRewrite", () => {
  const rewrite = replaceInput({ command: "echo rewritten" });

  it("writes only into a plain object, of the plain prototype or none", () => {
    expect(validateOpenCodeRewrite(rewrite, { command: "echo original" })).toBeUndefined();
    expect(
      validateOpenCodeRewrite(rewrite, Object.assign(Object.create(null), { command: "echo original" })),
    ).toBeUndefined();
    // An array stays one whatever its prototype.
    const disguised = Object.setPrototypeOf(["echo original"], Object.prototype) as unknown;
    for (const live of [
      undefined,
      null,
      "echo original",
      ["echo original"],
      disguised,
      new (class Args {})(),
      new Map(),
    ])
      expect(validateOpenCodeRewrite(rewrite, live)).toBe(
        "OpenCode cannot apply a rewrite because the live tool input is not a plain object",
      );
  });

  it("checks the replacement once the live input can take it", () => {
    expect(validateOpenCodeRewrite(replaceInput(["echo rewritten"]), { command: "echo original" })).toBe(
      "OpenCode cannot apply a replacement that is not a plain object",
    );
  });

  it("leaves every other effect alone", () => {
    expect(validateOpenCodeRewrite(block("no"), null)).toBeUndefined();
  });
});
