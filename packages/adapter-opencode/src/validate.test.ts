import { describe, expect, it } from "vitest";

import { block, replaceInput } from "@hooknostic/sdk";

import { isPlainRecord, validateOpenCodeEffect, validateOpenCodeRewrite } from "./validate.js";

describe("isPlainRecord", () => {
  it("accepts a record of the plain prototype or none", () => {
    expect(isPlainRecord({ command: "echo original" })).toBe(true);
    expect(isPlainRecord(Object.assign(Object.create(null), { command: "echo original" }))).toBe(true);
  });

  it("refuses an array or a buffer view, whatever its prototype", () => {
    for (const make of [() => [], () => new Uint8Array(1), () => new DataView(new ArrayBuffer(1))])
      expect(isPlainRecord(Object.setPrototypeOf(make(), Object.prototype))).toBe(false);
  });

  it("refuses anything else that is not a record of the plain prototype", () => {
    for (const value of [undefined, null, "echo original", 7, new (class Args {})(), new Map(), () => undefined])
      expect(isPlainRecord(value)).toBe(false);
  });
});

describe("validateOpenCodeEffect", () => {
  // Dispatch hands this its frozen copy of the hook's value, never the value
  // itself: the shared JSON walk has refused anything that is not a JSON
  // value, an object with an internal slot behind Object.prototype included
  // (json.test.ts, and through both shims in shim.test.ts and
  // v2/adapter.test.ts). What is left to refuse is a JSON value that is not a
  // record.
  it.each([
    ["null", null],
    ["a string", "echo rewritten"],
    ["a number", 7],
    ["an array", ["echo rewritten"]],
  ] as const)("refuses %s", (_name, value) => {
    expect(validateOpenCodeEffect(replaceInput(value))).toBe(
      "OpenCode cannot apply a replacement that is not a plain object",
    );
  });

  it("accepts a plain record, of the plain prototype or none", () => {
    expect(validateOpenCodeEffect(replaceInput({ command: "echo rewritten" }))).toBeUndefined();
    const bare = Object.assign(Object.create(null) as Record<string, unknown>, { command: "echo rewritten" });
    expect(validateOpenCodeEffect(replaceInput(bare))).toBeUndefined();
  });
});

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
