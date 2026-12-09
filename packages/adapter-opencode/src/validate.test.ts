import { describe, expect, it } from "vitest";

import { block, replaceInput } from "@hooknostic/sdk";

import { isPlainRecord, validateOpenCodeEffect, validateOpenCodeRewrite } from "./validate.js";

// Each with an internal slot (a brand), here behind Object.prototype, so a
// prototype check alone takes it for a plain record.
const posing = (make: () => object): object =>
  Object.assign(Object.setPrototypeOf(make(), Object.prototype) as object, { command: "echo rewritten" });
const branded: (readonly [string, () => object])[] = [
  ["a typed array", () => new Uint8Array(2)],
  ["a DataView", () => new DataView(new ArrayBuffer(1))],
  ["an ArrayBuffer", () => new ArrayBuffer(1)],
  ["a Date", () => new Date(0)],
  ["a RegExp", () => /rewritten/],
  ["a Map", () => new Map()],
  ["a Set", () => new Set()],
  ["an Error", () => new Error("rewritten")],
  ["a Boolean wrapper", () => Object(false) as object],
  ["a Number wrapper", () => Object(1) as object],
  ["a String wrapper", () => Object("ab") as object],
  ["a BigInt wrapper", () => Object(1n) as object],
  ...(typeof Blob === "function" ? [["a Blob", () => new Blob(["x"])] as const] : []),
];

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
  // Any value a hook returns, of any type or shape, is refused unless it is
  // and copies as a plain record: the copy is what gets written.
  it.each(branded)("refuses %s returned behind Object.prototype", (_name, make) => {
    expect(validateOpenCodeEffect(replaceInput(posing(make)))).toBe(
      "OpenCode cannot apply a replacement that is not a plain object",
    );
  });

  it("refuses what cannot be copied, and accepts a plain record", () => {
    expect(validateOpenCodeEffect(replaceInput({ run: () => undefined }))).toBe(
      "OpenCode cannot apply a replacement that is not a plain object",
    );
    expect(validateOpenCodeEffect(replaceInput({ command: "echo rewritten" }))).toBeUndefined();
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
