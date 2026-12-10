import { describe, expect, it } from "vitest";

import type { Effect, HookEvent } from "@hooknostic/sdk";

import { codexAdapter } from "./index.js";

describe("Codex effect validation", () => {
  // `hooknostic dispatch` reaches the validator through the runtime adapter;
  // the generated shim passes it to dispatch itself (reply-acceptance.test.ts).
  const validate = (effect: Effect) => codexAdapter().runtime.validateEffect?.(effect, {} as HookEvent);

  it.each([null, [], "ls", 7, true])("refuses a rewrite to %j, which Codex cannot apply", (input) => {
    expect(validate({ kind: "replaceInput", input })).toMatch(/JSON object of tool arguments/);
  });

  it("accepts an object rewrite and other effects", () => {
    expect(validate({ kind: "replaceInput", input: { command: "ls" } })).toBeUndefined();
    expect(validate({ kind: "block", reason: "" })).toBeUndefined();
  });
});
