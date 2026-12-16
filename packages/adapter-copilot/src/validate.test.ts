import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import type { Effect, HookEvent } from "@hooknostic/sdk";

import { decodeCopilot } from "./decode.js";
import { copilotAdapter } from "./index.js";

const FIXTURES = resolve(fileURLToPath(new URL(".", import.meta.url)), "../../../fixtures/copilot/1.0");

/** A captured preToolUse payload, decoded as the shim decodes it. */
function captured(name: string, hint = "preToolUse"): HookEvent {
  const payload: unknown = JSON.parse(readFileSync(join(FIXTURES, name), "utf8"));
  return decodeCopilot(payload, { targetId: "copilot" }, hint);
}

// What .capture/copilot/README.md ("Rewriting apply_patch") observed Copilot
// do with each modifiedArgs form, on 1.0.101, 1.0.110 and 1.0.126: the
// input's own form runs; every other reply failed the call, or (null, on
// 1.0.110 and 1.0.126) was ignored. A string holding the arguments' JSON text
// ran in place of an object, and is refused as outside the adapter's contract.
const PATCH = "*** Begin Patch\n*** Add File: rewritten.txt\n+rewritten\n*** End Patch\n";
const SHELL = { command: "Write-Output rewritten", description: "rewritten" };

describe("Copilot effect validation", () => {
  // `hooknostic dispatch` reaches the validator through the runtime adapter;
  // the generated shim passes it to dispatch itself (shim.test.ts).
  const validate = (effect: Effect, event: HookEvent) => copilotAdapter().runtime.validateEffect?.(effect, event);

  describe("apply_patch, whose input is the bare patch text", () => {
    const events = [
      captured("tool-before-apply-patch.input.json"),
      captured("tool-before-pascal-apply-patch.input.json"),
    ];

    it.each(events.map((event) => [event.harness.nativeEvent, event] as const))(
      "accepts a patch string in place of the patch (%s)",
      (_name, event) => {
        expect(validate({ kind: "replaceInput", input: PATCH }, event)).toBeUndefined();
      },
    );

    it.each([
      ["an object under input", { input: PATCH }],
      ["an object under patch", { patch: PATCH }],
      ["null", null],
      ["an array", [PATCH]],
      ["a number", 42],
      ["a boolean", true],
    ])("refuses %s, which Copilot JSON-encodes into the patch or ignores", (_form, input) => {
      for (const event of events) {
        expect(validate({ kind: "replaceInput", input }, event)).toMatch(/must be patch text \(a string\)/);
      }
    });
  });

  describe("a tool that takes an object of arguments", () => {
    const event = captured("tool-before.input.json");

    it.each([
      ["the same keys", SHELL],
      ["other keys", { command: "Write-Output other" }],
      ["no prototype", Object.assign(Object.create(null) as object, SHELL)],
    ])("accepts an object rewrite with %s", (_label, input) => {
      expect(validate({ kind: "replaceInput", input }, event)).toBeUndefined();
    });

    it.each([
      ["a bare command string", SHELL.command],
      ["the arguments' JSON text", JSON.stringify(SHELL)],
      ["null", null],
      ["an array", [SHELL]],
      ["a number", 42],
      ["a boolean", true],
    ])("refuses %s, which fails the call, is ignored, or is outside the contract", (_form, input) => {
      expect(validate({ kind: "replaceInput", input }, event)).toMatch(/must be an object of tool arguments/);
    });
  });

  it("refuses any rewrite of a call whose input is in neither form", () => {
    const event = captured("tool-before.input.json");
    const shapeless = { ...event, tool: { ...(event as { tool: object }).tool, input: undefined } } as HookEvent;
    expect(validate({ kind: "replaceInput", input: SHELL }, shapeless)).toMatch(/neither patch text nor an object/);
    expect(validate({ kind: "replaceInput", input: PATCH }, shapeless)).toMatch(/neither patch text nor an object/);
  });

  it("judges no other effect", () => {
    const event = captured("tool-before-apply-patch.input.json");
    expect(validate({ kind: "block", reason: "no" }, event)).toBeUndefined();
    expect(validate({ kind: "addContext", context: "note" }, event)).toBeUndefined();
  });
});
