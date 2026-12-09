import { describe, expect, it } from "vitest";

import { block, replaceInput } from "@hooknostic/sdk";

import { clonesAsOrdinary, isOrdinaryRecord, validateOpenCodeRewrite } from "./validate.js";

// Each with an internal slot (a brand), here behind Object.prototype, so a
// prototype check alone would take it for a plain object.
const posing = (make: () => object): object => Object.setPrototypeOf(make(), Object.prototype) as object;
const slotted: (readonly [string, () => object])[] = [
  ["an array", () => []],
  ["a typed array", () => new Uint8Array(2)],
  ["a DataView", () => new DataView(new ArrayBuffer(1))],
  ["an ArrayBuffer", () => new ArrayBuffer(1)],
  ...(typeof SharedArrayBuffer === "function"
    ? [["a SharedArrayBuffer", () => new SharedArrayBuffer(1)] as const]
    : []),
  ["a Date", () => new Date(0)],
  ["a RegExp", () => /original/],
  ["a Map", () => new Map()],
  ["a Set", () => new Set()],
  ["an Error", () => new Error("original")],
  ["a Boolean wrapper", () => Object(false) as object],
  ["a Number wrapper", () => Object(1) as object],
  ["a String wrapper", () => Object("ab") as object],
  ["a BigInt wrapper", () => Object(1n) as object],
  // Node clones these to undefined, not to a Blob.
  ...(typeof Blob === "function" ? [["a Blob", () => new Blob(["x"])] as const] : []),
  ...(typeof File === "function" ? [["a File", () => new File(["x"], "f")] as const] : []),
];

describe("isOrdinaryRecord", () => {
  it("accepts an ordinary object of the plain prototype or none", () => {
    expect(isOrdinaryRecord({ command: "echo original" })).toBe(true);
    expect(isOrdinaryRecord(Object.assign(Object.create(null), { command: "echo original" }))).toBe(true);
  });

  it.each(slotted)("refuses %s behind Object.prototype by its brand", (_name, make) => {
    expect(isOrdinaryRecord(posing(make))).toBe(false);
  });
});

describe("clonesAsOrdinary", () => {
  it("accepts an ordinary object", () => {
    expect(clonesAsOrdinary({ command: "echo original" })).toBe(true);
    expect(clonesAsOrdinary(Object.assign(Object.create(null), { command: "echo original" }))).toBe(true);
  });

  // The backstop for a brand no check names: the clone keeps it.
  it.each(slotted)("refuses %s behind Object.prototype by its clone", (_name, make) => {
    expect(clonesAsOrdinary(posing(make))).toBe(false);
  });

  it("refuses what cannot be cloned", () => {
    expect(clonesAsOrdinary(new Proxy({}, {}))).toBe(false);
    expect(clonesAsOrdinary({ run: () => undefined })).toBe(false);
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

  // Validation also clones the input: the backstop for a brand no check names.
  it("refuses a live input that does not clone as an ordinary object", () => {
    expect(validateOpenCodeRewrite(rewrite, { command: "echo original", run: () => undefined })).toBe(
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
