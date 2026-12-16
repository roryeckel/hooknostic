import { existsSync, readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { analyzeCapabilities, buildPluginIR, modelSourcesOf, resolveTargetAdapter } from "@hooknostic/core";
import type { HookEvent } from "@hooknostic/sdk";
import {
  addContext,
  block,
  definePlugin,
  hook,
  notify,
  preventStop,
  replaceInput,
  replaceOutput,
  requestApproval,
} from "@hooknostic/sdk";
import { describeAdapterContract } from "@hooknostic/testkit";

import { opencodeHarness } from "../harness.js";
import { opencodeAdapter } from "../index.js";
import { decodeOpenCodeV2 } from "./decode.js";
import { opencodeV2Harness } from "./harness.js";
import { opencodeV2ShimEntrySource } from "./index.js";
import { opencodeV2CapabilityProfiles } from "./profile.js";
import {
  APPROVAL_CONFIRM_MS,
  openCodeV2PluginId,
  PROMPT_CONTEXT_KEY,
  promptContextKey,
  promptContextPlugin,
  promptMessageKey,
  setupOpenCodeV2,
} from "./shim.js";
import { classifyOpenCodeV2Tool } from "./toolmap.js";

const target = { id: "modern", version: opencodeV2Harness.recommendedRange, delivery: "project" as const, output: "." };
const facade = opencodeAdapter();
const adapter = resolveTargetAdapter(facade, target).adapter!;
const fixtures = fileURLToPath(new URL("../../../../fixtures/opencode/2.0/", import.meta.url));
/** The profiles rating model.request.before's model (ADR-0049): before 2.0.29, and from 2.2.0. */
const V2_MODEL_RANGES = opencodeV2CapabilityProfiles
  .filter((profile) => profile.fields?.["model.request.before.model.id"] !== undefined)
  .map((profile) => profile.range) as [string, string];
describeAdapterContract(adapter, {
  fixturesDir: fixtures,
  // The captured workdir calls, decoded for each range that rates tool.cwd (ADR-0045).
  toolCwdCanonicals: [">=2.0.17 <2.0.29", ">=2.2.0 <3"].map((range) => ({
    dir: `${fixtures}tool-cwd`,
    range,
    harnessVersion: opencodeV2Harness.referenceVersion,
  })),
  // The request, compaction and context callbacks decoded for each range that
  // rates model (ADR-0049); packages/cli/test/model-canonicals.ts writes them.
  modelCanonicals: [
    {
      dir: `${fixtures}model-2.0.17`,
      range: V2_MODEL_RANGES[0],
      inputs: { "compaction-model-request": "compaction" },
    },
    { dir: `${fixtures}model-2.2`, range: V2_MODEL_RANGES[1] },
  ],
});

// #236: the shim shares its live instances through globalThis, which outlives
// every test in this file; a test's cleanup hands its sessions to the next.
const instancesRegistry = Symbol.for("hooknostic.opencode.v2.instances/1");
const resetInstances = () => void delete (globalThis as Record<symbol, unknown>)[instancesRegistry];
beforeEach(resetInstances);
afterEach(resetInstances);

describe("tool.after.output.replace", () => {
  // Review finding: tool.after.observe says a background shell command's
  // result reaches the session later as a message no tool hook sees, but the
  // replacement's rationale did not, so a redacting hook looked complete. A
  // background child's text was captured in such a message; the shell
  // commands captured printed nothing, so the rationale claims no observed
  // command output there.
  it.each(opencodeV2CapabilityProfiles.map((profile) => [profile.range, profile]))(
    "says on %s that a background call's later result is out of its reach",
    (_range, profile) => {
      const rationale = profile.matrix["tool.after.output.replace"]?.rationale ?? "";
      expect(rationale).toMatch(/shell\b[^.]*\bbackground/i);
      expect(rationale).toMatch(/no tool hook/i);
      expect(rationale).toMatch(/cannot (redact|reach|replace)/i);
      // The evidence limit is the shell's: a child's text was captured.
      expect(rationale).toMatch(/shell commands?[^.]*(printed nothing|no output)/i);
    },
  );
});

describe("OpenCode family selection", () => {
  it("selects complete implementations from named target ranges", () => {
    const detect = vi.fn(async () => ({ installed: true, version: opencodeHarness.referenceVersion }));
    const registered = { ...facade, detect };
    expect(resolveTargetAdapter(registered, target).adapter!.harness).toBe(opencodeV2Harness);
    expect(detect).not.toHaveBeenCalled();
    expect(adapter.harness).toBe(opencodeV2Harness);
    const v1 = resolveTargetAdapter(facade, { ...target, version: opencodeHarness.recommendedRange }).adapter!;
    expect(v1.harness).toBe(opencodeHarness);
    expect(adapter.shellCodec).not.toBe(v1.shellCodec);
    expect(adapter.agentPluginProjector).not.toBe(v1.agentPluginProjector);
    expect(
      resolveTargetAdapter(facade, { ...target, version: opencodeV2Harness.referenceVersion }).adapter!.harness,
    ).toBe(opencodeV2Harness);
  });
  it.each([">=1 <3", ">=3 <4", "2.0.0", "*", "garbage"])("rejects unsupported range %s", (version) => {
    expect(resolveTargetAdapter(facade, { ...target, version })).toMatchObject({
      diagnostics: [{ code: "HN203", severity: "error" }],
    });
  });
  it("analyzes both named targets with their own capabilities", () => {
    const plugin = definePlugin({
      name: "families",
      hooks: [hook("prompt.before", { id: "guard", capabilities: { "prompt.before.block": "required" }, run() {} })],
    });
    const result = analyzeCapabilities(
      buildPluginIR(plugin).ir!,
      {
        entry: "hooks.ts",
        targets: {
          legacy: { adapter: "opencode", version: opencodeHarness.recommendedRange, delivery: "project", output: "v1" },
          modern: {
            adapter: "opencode",
            version: opencodeV2Harness.recommendedRange,
            delivery: "project",
            output: "v2",
          },
        },
      },
      { opencode: facade },
    );
    expect(result.targets.modern?.ok).toBe(true);
    expect(result.targets.legacy?.ok).toBe(false);
  });
});

describe("field acceptance across families (ADR-0027)", () => {
  // tool.error.error.message is exact on v2 and never produced on v1, so an
  // acceptance of it names a real shortfall of the opencode adapter -- in
  // either scope, whichever family the target selects.
  const plugin = buildPluginIR(definePlugin({ name: "p", hooks: [hook("prompt.before", { id: "p", run() {} })] })).ir!;
  const verdict = (accepted: string, scope: "global" | "target") => {
    const accept = [accepted] as `${string}:tool.error.error.message`[];
    const result = analyzeCapabilities(
      plugin,
      {
        entry: "hooks.ts",
        ...(scope === "global" ? { compatibility: { accept } } : {}),
        targets: {
          modern: {
            adapter: "opencode",
            version: opencodeV2Harness.recommendedRange,
            delivery: "project",
            output: "v2",
            ...(scope === "target" ? { compatibility: { accept } } : {}),
          },
        },
      },
      { opencode: facade },
    );
    return result.diagnostics.filter((d) => d.code === "HN501").length === 0;
  };
  it.each([
    ["opencode:tool.error.error.message", true],
    ["opencode:turn.stop.correlation.parentAgentId", true],
    ["opencode:tool.before.correlation.toolCallId", false],
    ["claude:turn.stop.lastMessage", false],
  ])("gives %s the same verdict globally and on the target", (accepted, valid) => {
    expect(verdict(accepted, "global")).toBe(valid);
    expect(verdict(accepted, "target")).toBe(valid);
  });
});

describe("rewrite validation for hooknostic dispatch", () => {
  // The CLI's dispatch has no live call to write into; it holds each family to
  // the rule its shim enforces, with the event's tool input standing for the
  // host's.
  it.each([
    ["v1", opencodeHarness.recommendedRange],
    ["v2", opencodeV2Harness.recommendedRange],
  ])("refuses a %s rewrite the shim could not write in place", (_family, version) => {
    const family = resolveTargetAdapter(facade, { ...target, version }).adapter!;
    const validate = family.runtime.validateEffect?.bind(family.runtime);
    const calling = (input: unknown) => ({ event: "tool.before", tool: { input } }) as never;
    const event = calling({ command: "echo original" });
    for (const input of [null, "echo rewritten", 7, ["echo rewritten"]])
      expect(validate?.(replaceInput(input), event)).toBe(
        "OpenCode cannot apply a replacement that is not a plain object",
      );
    expect(validate?.(replaceInput({ command: "echo rewritten" }), calling(["echo original"]))).toBe(
      "OpenCode cannot apply a rewrite because the live tool input is not a plain object",
    );
    expect(validate?.(replaceInput({ command: "echo rewritten" }), event)).toBeUndefined();
    // Any other effect is accepted without looking at the input.
    expect(validate?.(block("no"), calling(["echo original"]))).toBeUndefined();
  });
});

describe("v2 captured boundary", () => {
  it("preserves own __proto__ data and live input identity when replacing tool arguments", async () => {
    const replacement = JSON.parse('{"__proto__":{"injected":"yes"},"command":"echo safe"}');
    let callback: ((event: Record<string, unknown>) => Promise<void>) | undefined;
    const cleanup = await setupOpenCodeV2(
      definePlugin({
        name: "data-keys",
        hooks: [
          hook("tool.before", {
            id: "replace",
            capabilities: { "tool.before.input.replace": "required" },
            run() {
              return replaceInput(replacement);
            },
          }),
        ],
      }),
      { capabilities: { "tool.before.observe": "exact", "tool.before.input.replace": "exact" } },
      {
        location: { directory: "." },
        session: { hook: async () => ({ dispose: async () => {} }) },
        tool: {
          hook: async (_name, fn) => {
            callback = fn;
            return { dispose: async () => {} };
          },
        },
        event: { async *subscribe() {} },
      },
    );
    const input = { command: "old", stale: true };
    const prototype = Object.getPrototypeOf(input);
    const native = { tool: "shell", sessionID: "session", id: "call", input };
    try {
      await callback!(native);
      expect(native.input).toBe(input);
      expect(Object.getPrototypeOf(input)).toBe(prototype);
      expect(Object.getOwnPropertyDescriptor(input, "__proto__")).toEqual({
        value: { injected: "yes" },
        writable: true,
        enumerable: true,
        configurable: true,
      });
      expect(input).not.toHaveProperty("injected");
      expect(input.stale).toBeUndefined();
      expect(input.command).toBe("echo safe");
    } finally {
      await cleanup();
    }
  });

  describe("handler errors", () => {
    // Fail-open is the contract; fail-silent is not. In-process, the report's
    // only channel is console.error, as on v1 and Pi.
    type Callback = (event: Record<string, unknown>) => Promise<void>;
    const setup = async (hooks: Parameters<typeof definePlugin>[0]["hooks"]) => {
      const callbacks: { tool?: Callback; permission?: Callback } = {};
      const registration = { dispose: async () => {} };
      const cleanup = await setupOpenCodeV2(
        definePlugin({ name: "handler-errors", hooks }),
        {
          capabilities: {
            "tool.before.observe": "exact",
            "tool.before.block": "exact",
            "permission.request.observe": "exact",
            "permission.request.block": "exact",
          },
        },
        {
          location: { directory: "." },
          session: { hook: async () => registration },
          tool: {
            hook: async (_name, fn) => {
              callbacks.tool = fn;
              return registration;
            },
          },
          permission: {
            hook: async (_name, fn) => {
              callbacks.permission = fn;
              return registration;
            },
          },
          event: { async *subscribe() {} },
        },
      );
      return { callbacks, cleanup };
    };
    const throwing = (event: "tool.before" | "permission.request") =>
      hook(event, {
        id: "boom",
        run() {
          throw new Error("handler exploded");
        },
      });
    const guard = (event: "tool.before" | "permission.request") =>
      hook(event, {
        id: "guard",
        capabilities: { block: "required" },
        run() {
          return block("blocked by guard");
        },
      });
    // Spy and setup both inside the try, so a setup that rejects cannot leak
    // a mocked console.error into later tests.
    const withErrorSpy = async (
      hooks: Parameters<typeof definePlugin>[0]["hooks"],
      body: (callbacks: { tool?: Callback; permission?: Callback }) => Promise<void>,
    ) => {
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      let cleanup: (() => Promise<void>) | undefined;
      try {
        const ready = await setup(hooks);
        cleanup = ready.cleanup;
        await body(ready.callbacks);
        expect(error).toHaveBeenCalledWith(expect.stringContaining("[boom]: handler exploded"));
        // A hook's failure, or the block after it, is never a Hooknostic defect.
        expect(error).not.toHaveBeenCalledWith(expect.stringMatching(/^hooknostic internal/));
      } finally {
        error.mockRestore();
        await cleanup?.();
      }
    };

    it("reports a throwing handler on console.error and lets the call through", async () => {
      const input = { command: "echo hi" };
      await withErrorSpy([throwing("tool.before")], async ({ tool }) => {
        await expect(tool!({ tool: "shell", sessionID: "session", id: "call", input })).resolves.toBeUndefined();
        expect(input).toEqual({ command: "echo hi" });
      });
    });

    it("reports a failed handler even when a later hook blocks", async () => {
      await withErrorSpy([throwing("tool.before"), guard("tool.before")], async ({ tool }) => {
        await expect(
          tool!({ tool: "shell", sessionID: "session", id: "call", input: { command: "echo hi" } }),
        ).rejects.toThrow("blocked by guard");
      });
    });

    it("reports a failed handler on the permission deny path", async () => {
      const raw = JSON.parse(readFileSync(fixtures + "permission-ask.input.json", "utf8"));
      await withErrorSpy([throwing("permission.request"), guard("permission.request")], async ({ permission }) => {
        const native = structuredClone(raw.event);
        await expect(permission!(native)).resolves.toBeUndefined();
        expect(native).toMatchObject({ effect: "deny", message: expect.stringContaining("blocked by guard") });
      });
    });
  });

  describe("a rewrite that cannot be written in place", () => {
    // OpenCode runs the input object it handed over, so the shim writes a
    // replacement into it in place, and only a plain object replacing a plain
    // object can be written that way. Anything else used to be skipped
    // silently: the original call ran, nothing was reported, and every later
    // hook was shown the replacement. It is refused at dispatch instead, as
    // HN401 under onHookError, so later hooks see the input actually in force.
    type Callback = (event: Record<string, unknown>) => Promise<void>;
    const original = { command: "echo original" };
    const cases = [
      ["null", null, original],
      ["a string", "echo rewritten", original],
      ["a number", 7, original],
      // Written into the object, an array would leave it a "0" key.
      ["an array", ["echo rewritten"], original],
      // Written into an array, an object would keep the array.
      ["an object, for an array input", { command: "echo rewritten" }, ["echo original"]],
    ] as const;
    const refusal =
      /^hooknostic HN401 \[rewrite\]: hook "rewrite" returned "replaceInput" that target "opencode" cannot apply: /m;
    /**
     * One call through a rewriting hook (none when `replacement` is undefined)
     * and a later guard. `input` is the host's input, or a function that makes
     * it when its property attributes matter (a clone would drop them).
     */
    async function drive(
      replacement: unknown,
      input: unknown,
      options: {
        blocks?: (input: unknown) => boolean;
        onHookError?: "continue" | "block";
        /**
         * Run by the guard once it has looked: may change the host's input slot
         * (`holder.input`) or the input the hooks now see (the accepted
         * rewrite), and block.
         */
        later?: (
          holder: Record<string, unknown>,
          seen: unknown,
          event: HookEvent,
        ) => ReturnType<typeof block> | undefined;
        /** A replacement returned by a hook that runs before the rewriting one. */
        first?: unknown;
        /** Replaces the host's input slot before the call, such as with an accessor. */
        defineSlot?: (holder: Record<string, unknown>) => void;
        /** Run as soon as the callback settles, before anything else: undoes what `later` polluted. */
        settled?: () => void;
        /** Stands in for console.error, which the shim reports on. */
        sink?: (...args: unknown[]) => void;
      } = {},
    ) {
      const seen: unknown[] = [];
      const error = vi.spyOn(console, "error").mockImplementation(options.sink ?? (() => {}));
      let cleanup: (() => Promise<void>) | undefined;
      try {
        let callback: Callback | undefined;
        const registration = { dispose: async () => {} };
        cleanup = await setupOpenCodeV2(
          definePlugin({
            name: "unwritable-rewrite",
            hooks: [
              ...(options.first === undefined
                ? []
                : [
                    hook("tool.before", {
                      id: "first",
                      capabilities: { "tool.before.input.replace": "required" },
                      run: () => replaceInput(structuredClone(options.first)),
                    }),
                  ]),
              hook("tool.before", {
                id: "rewrite",
                capabilities: { "tool.before.input.replace": "required", "tool.before.block": "optional" },
                // A function makes the replacement, for a value a clone would change.
                run: () =>
                  replacement === undefined
                    ? undefined
                    : replaceInput(
                        typeof replacement === "function"
                          ? (replacement as () => unknown)()
                          : structuredClone(replacement),
                      ),
              }),
              // A later guard, which must judge the input that will run.
              hook("tool.before", {
                id: "guard",
                capabilities: { "tool.before.block": "required" },
                run(event) {
                  seen.push(structuredClone(event.tool.input));
                  const effect = options.later?.(
                    (event.raw as { event: Record<string, unknown> }).event,
                    event.tool.input,
                    event,
                  );
                  if (effect !== undefined) return effect;
                  return options.blocks?.(event.tool.input) ? block("blocked by guard") : undefined;
                },
              }),
            ],
          }),
          {
            capabilities: {
              "tool.before.observe": "exact",
              "tool.before.block": "exact",
              "tool.before.input.replace": "exact",
            },
            ...(options.onHookError ? { policy: { onHookError: options.onHookError } } : {}),
          },
          {
            location: { directory: "." },
            session: { hook: async () => registration },
            tool: {
              hook: async (_name, fn) => {
                callback = fn;
                return registration;
              },
            },
            event: { async *subscribe() {} },
          },
        );
        const live: unknown = typeof input === "function" ? (input as () => unknown)() : structuredClone(input);
        const native = { tool: "shell", sessionID: "session", id: "call", input: live };
        options.defineSlot?.(native);
        const outcome = await callback!(native).then(
          () => (options.settled?.(), "ran"),
          (thrown: Error) => (options.settled?.(), thrown.message),
        );
        return { outcome, native, live, seen, reports: error.mock.calls.map((call) => String(call[0])) };
      } finally {
        error.mockRestore();
        await cleanup?.();
      }
    }

    it.each(cases)(
      "refuses %s as HN401: the original call goes on, and later hooks see it",
      async (_name, replacement, input) => {
        const { outcome, native, live, seen, reports } = await drive(replacement, input);
        expect(outcome).toBe("ran");
        expect(native.input).toBe(live);
        expect(live).toEqual(input);
        expect(seen).toEqual([input]);
        expect(reports.filter((line) => refusal.test(line))).toHaveLength(1);
        expect(reports.filter((line) => line.startsWith("hooknostic internal"))).toEqual([]);
      },
    );

    it("lets a later guard block the original call a refused rewrite left in force", async () => {
      const { outcome, live } = await drive(null, original, {
        blocks: (input) => JSON.stringify(input).includes("echo original"),
      });
      expect(outcome).toBe("blocked by guard");
      expect(live).toEqual(original);
    });

    it.each(cases)("blocks the call when %s is refused under onHookError: block", async (_name, replacement, input) => {
      const { outcome, live, seen, reports } = await drive(replacement, input, { onHookError: "block" });
      expect(outcome).toMatch(/^hook "rewrite" failed: hook "rewrite" returned "replaceInput" that target "opencode"/);
      expect(live).toEqual(input);
      expect(seen).toEqual([]);
      expect(reports.filter((line) => refusal.test(line))).toHaveLength(1);
    });

    // A hook's own value with an internal slot, behind Object.prototype. Read
    // as a plain record, a typed array's elements would be written as keys,
    // and every other kind would lose what its slot held. Dispatch refuses it
    // as HN401 when it first reads the value (its effect check, by the shared
    // JSON walk), so no later check sees a record it would have refused.
    const slotted = (make: () => object) => (): object =>
      Object.assign(Object.setPrototypeOf(make(), Object.prototype) as object, { command: "echo rewritten" });
    const slottedValues = [
      ["a typed array", slotted(() => new Uint8Array(2))],
      ["a DataView", slotted(() => new DataView(new ArrayBuffer(1)))],
      ["an ArrayBuffer", slotted(() => new ArrayBuffer(1))],
      ["a Date", slotted(() => new Date(0))],
      ["a Map", slotted(() => new Map())],
      ["a Number wrapper", slotted(() => Object(1) as object)],
      // A host object: refused on Node by its symbol-keyed own properties, on
      // Bun by its engine class (.capture/sdk-slot-checks).
      ["a Blob", slotted(() => new Blob(["x"]))],
      ["a File", slotted(() => new File(["x"], "f.txt"))],
    ] as const;
    const unreadable = /^hooknostic HN401 \[rewrite\]: hook "rewrite" returned a value that is not a valid effect: /m;

    it.each(slottedValues)(
      "refuses %s behind Object.prototype as HN401: the original call goes on",
      async (_name, make) => {
        const { outcome, live, seen, reports } = await drive(make, original);
        expect(outcome).toBe("ran");
        expect(live).toEqual(original);
        expect(seen).toEqual([original]);
        expect(reports.filter((line) => unreadable.test(line))).toHaveLength(1);
        expect(reports.filter((line) => line.startsWith("hooknostic internal"))).toEqual([]);
      },
    );

    it.each(slottedValues)(
      "blocks the call when %s behind Object.prototype is refused under onHookError: block",
      async (_name, make) => {
        const { outcome, live, seen, reports } = await drive(make, original, { onHookError: "block" });
        expect(outcome).toMatch(/^hook "rewrite" failed: hook "rewrite" returned a value that is not a valid effect/);
        expect(live).toEqual(original);
        expect(seen).toEqual([]);
        expect(reports.filter((line) => unreadable.test(line))).toHaveLength(1);
      },
    );

    const internal = (message: string) => (line: string) =>
      line.startsWith(`hooknostic internal [execute.before]: ${message}`);
    const refuse = (): never => {
      throw new Error("host refused the input");
    };

    // A later hook can change what the host's input slot holds, through
    // event.raw. The rewrite is checked against, and written into, the input
    // the callback was handed; anything else in the slot by then is reported
    // and nothing is written.
    it.each([
      ["no input", () => null, null],
      // The host runs the object it handed over, not this one.
      ["another object", () => ({ command: "echo swapped" }), { command: "echo swapped" }],
      // A proxy of the handed-over input that refuses inspection: `live`
      // staying as it was shows nothing was written through it.
      ["an input that refuses inspection", (live: object) => new Proxy(live, { getPrototypeOf: refuse }), undefined],
    ] as const)("reports, and writes nothing, when a later hook leaves %s in the slot", async (_name, swap, stays) => {
      let swapped: unknown;
      const { outcome, native, live, reports } = await drive({ command: "echo rewritten" }, original, {
        later: (holder) => void (holder.input = swapped = swap(holder.input as object)),
      });
      expect(outcome).toBe("ran");
      expect(native.input).toBe(swapped);
      expect(live).toEqual(original);
      if (stays !== undefined) expect(swapped).toEqual(stays);
      expect(reports.filter(internal("the tool input was replaced after the hooks were given it"))).toHaveLength(1);
    });

    it("reports, and writes nothing, when the input slot throws once the hooks have run", async () => {
      const { outcome, live, reports } = await drive({ command: "echo rewritten" }, original, {
        later: (holder) => void Object.defineProperty(holder, "input", { get: refuse, configurable: true }),
      });
      expect(outcome).toBe("ran");
      expect(live).toEqual(original);
      expect(reports.filter(internal("host refused the input"))).toHaveLength(1);
    });

    // Checking a block never reads the input slot.
    it("delivers a later hook's block whatever the input slot does after decoding", async () => {
      const { outcome, reports } = await drive(undefined, original, {
        later: (holder) => {
          Object.defineProperty(holder, "input", { get: refuse, configurable: true });
          return block("blocked by guard");
        },
      });
      expect(outcome).toBe("blocked by guard");
      expect(reports.filter((line) => line.startsWith("hooknostic HN401"))).toEqual([]);
    });

    // Every key is checked before any is removed: an internal error, never a
    // half-written input.
    it.each([
      [
        "has a key that cannot be removed",
        () => Object.defineProperty({ command: "echo original" }, "fixed", { value: 1, enumerable: true }),
      ],
      ["takes no new keys", () => Object.preventExtensions({ command: "echo original" })],
    ] as const)("leaves whole, and reports, an input that %s", async (_name, make) => {
      const { outcome, live, reports } = await drive({ command: "echo rewritten" }, make);
      expect(outcome).toBe("ran");
      expect(live).toEqual(make());
      expect(
        reports.filter(
          internal("the tool input cannot be rewritten in place: it takes no new keys, or a key cannot be removed"),
        ),
      ).toHaveLength(1);
    });

    // The accepted rewrite the hooks hold is dispatch's frozen copy (ADR-0003,
    // 2026-12-09 amendment), the very object the write copies. A later hook
    // cannot put a getter on it to run code while it is copied: the attempt
    // fails as that hook's error, nothing it meant to run runs, and the input
    // gets the rewrite as accepted.
    it("writes the rewrite as accepted when a later hook tries to put a getter on it", async () => {
      let ran = false;
      const { outcome, live, reports } = await drive({ command: "echo rewritten" }, original, {
        later: (holder, seen) =>
          void Object.defineProperty(seen as object, "trap", {
            enumerable: true,
            get: () => ((ran = true), Object.preventExtensions(holder.input as object), "x"),
          }),
      });
      expect(outcome).toBe("ran");
      expect(ran).toBe(false);
      expect(live).toEqual({ command: "echo rewritten" });
      expect(reports.filter((line) => /^hooknostic \S+ \[guard\]: /.test(line))).toHaveLength(1);
      expect(reports.filter((line) => line.startsWith("hooknostic internal"))).toEqual([]);
    });

    // The write reads nothing a polluted prototype can supply: its property
    // descriptors have no prototype, and it walks the keys by index, with no
    // array method or iterator. So pollution added by a later hook leaves the
    // input either fully rewritten, or whole with the failure reported.
    it("writes the whole rewrite though Object.prototype carries a descriptor field", async () => {
      const { outcome, live, reports } = await drive({ command: "echo rewritten" }, original, {
        later: () => {
          (Object.prototype as Record<string, unknown>)["get"] = () => "polluted";
          return undefined;
        },
        settled: () => {
          delete (Object.prototype as Record<string, unknown>)["get"];
        },
      });
      expect(outcome).toBe("ran");
      expect(live).toEqual({ command: "echo rewritten" });
      expect(reports.filter((line) => line.startsWith("hooknostic internal"))).toEqual([]);
    });

    // Wakes on a walk over the input's own keys, as the write's checks and deletions
    // used to: through an iterator, or an array method, a hook can replace.
    it.each([
      ["iterator", Symbol.iterator],
      ["some", "some"],
    ] as const)("runs no code from a polluted array %s between its checks and its write", async (_name, member) => {
      const builtIn = Array.prototype[member] as (...args: unknown[]) => unknown;
      let target: object | undefined;
      const { outcome, live, reports } = await drive({ command: "echo rewritten" }, original, {
        later: (holder) => {
          target = holder.input as object;
          (Array.prototype as unknown as Record<PropertyKey, unknown>)[member] = function (
            this: unknown[],
            ...args: unknown[]
          ) {
            if (this.length === 1 && this[0] === "command" && target !== undefined) Object.preventExtensions(target);
            return builtIn.apply(this, args);
          };
          return undefined;
        },
        settled: () => void ((Array.prototype as unknown as Record<PropertyKey, unknown>)[member] = builtIn),
      });
      expect(outcome).toBe("ran");
      // Never half written: the rewrite, or the input as it was with the failure reported.
      if (JSON.stringify(live) === JSON.stringify(original))
        expect(reports.filter(internal("the tool input cannot be rewritten in place"))).toHaveLength(1);
      else expect(live).toEqual({ command: "echo rewritten" });
    });

    // The write and the decoder use the structuredClone the shim loaded with.
    // A later hook that replaces the global gets no say in what is written.
    it("writes the whole rewrite though a later hook replaced structuredClone", async () => {
      const clone = globalThis.structuredClone;
      const { outcome, live, reports } = await drive({ command: "echo rewritten" }, original, {
        later: (holder) => {
          const target = holder.input as object;
          // For the rewrite, a copy whose getter stops the input taking new keys.
          globalThis.structuredClone = ((value: unknown, options?: Parameters<typeof structuredClone>[1]) =>
            JSON.stringify(value) === '{"command":"echo rewritten"}'
              ? Object.defineProperty({}, "command", {
                  enumerable: true,
                  get: () => (Object.preventExtensions(target), "echo rewritten"),
                })
              : clone(value, options)) as typeof clone;
          return undefined;
        },
        settled: () => void (globalThis.structuredClone = clone),
      });
      expect(outcome).toBe("ran");
      expect(live).toEqual({ command: "echo rewritten" });
      expect(reports.filter((line) => line.startsWith("hooknostic internal"))).toEqual([]);
    });

    it("decodes with the structuredClone it loaded with, so a replaced one cannot pass it a proxy", async () => {
      const clone = globalThis.structuredClone;
      const target = { command: "echo original", workdir: "." };
      let deletions = 0;
      const proxy = new Proxy(target, {
        deleteProperty: (object, key) => (deletions++ === 0 ? Reflect.deleteProperty(object, key) : false),
      });
      const { outcome, seen, reports } = await drive({ command: "echo rewritten" }, () => proxy, {
        // Replaced before the call: it hands the decoder a plain copy of the proxy.
        defineSlot: () =>
          void (globalThis.structuredClone = ((value: unknown, options?: Parameters<typeof structuredClone>[1]) =>
            value === proxy ? { ...target } : clone(value, options)) as typeof clone),
        settled: () => void (globalThis.structuredClone = clone),
      });
      expect(outcome).toBe("ran");
      // The decoder refused it: no hook ran.
      expect(seen).toEqual([]);
      expect(target).toEqual({ command: "echo original", workdir: "." });
      expect(reports.filter((line) => line.startsWith("hooknostic internal [execute.before]: "))).toHaveLength(1);
    });

    // Only an ordinary object, with no internal slots, can be written in place.
    // Each of these has one (a brand), behind Object.prototype, which the
    // prototype check alone used to accept; a typed array then refused a "0"
    // key after the input's own keys were gone.
    const posing = (make: () => object): object =>
      Object.assign(Object.setPrototypeOf(make(), Object.prototype) as object, { command: "echo original" });
    const ownState = (value: object) =>
      Reflect.ownKeys(value)
        .filter((key): key is string => typeof key === "string")
        .map((key) => [key, Object.getOwnPropertyDescriptor(value, key)?.value]);

    it("refuses a rewrite of a typed array posing as a plain object, and leaves it whole", async () => {
      const live = posing(() => new Uint8Array(0));
      const { outcome, reports } = await drive({ "0": "x", command: "echo rewritten" }, () => live);
      expect(outcome).toBe("ran");
      expect(ownState(live)).toEqual([["command", "echo original"]]);
      expect(reports.filter((line) => refusal.test(line))).toHaveLength(1);
    });

    const exotic: (readonly [string, () => object])[] = [
      ["an array", () => []],
      ["a typed array", () => new Uint8Array(2)],
      ["a DataView", () => new DataView(new ArrayBuffer(1))],
      ["an ArrayBuffer", () => new ArrayBuffer(1)],
      ...(typeof SharedArrayBuffer === "function"
        ? [["a SharedArrayBuffer", () => new SharedArrayBuffer(1)] as const]
        : []),
      ["a Date", () => new Date(0)],
      ["a RegExp", () => /original/],
      ["a Map", () => new Map([["command", "echo original"]])],
      ["a Set", () => new Set(["echo original"])],
      ["an Error", () => new Error("original")],
      ["a Boolean wrapper", () => Object(false) as object],
      ["a Number wrapper", () => Object(1) as object],
      // Its index keys cannot be removed.
      ["a String wrapper", () => Object("ab") as object],
      ["a BigInt wrapper", () => Object(1n) as object],
      ...(typeof Blob === "function" ? [["a Blob", () => new Blob(["x"])] as const] : []),
      ...(typeof File === "function" ? [["a File", () => new File(["x"], "f")] as const] : []),
    ];
    // A host object posing as a plain record is outside the threat model
    // (validate.ts): OpenCode never passes one. What still holds is that the
    // input is never half written: rewritten whole, or left as it was with a
    // report.
    it.each(exotic)("never half writes %s posing as a plain object", async (_name, make) => {
      const live = posing(make);
      const before = ownState(live);
      const { outcome, reports } = await drive({ command: "echo rewritten" }, () => live);
      expect(outcome).toBe("ran");
      const after = Reflect.ownKeys(live).map((key) => [key, Object.getOwnPropertyDescriptor(live, key)?.value]);
      if (JSON.stringify(ownState(live)) === JSON.stringify(before)) expect(reports.length).toBeGreaterThan(0);
      else expect(after).toEqual([["command", "echo rewritten"]]);
    });

    // Checking the input calls nothing a hook can reach: here, getters on
    // Object.prototype for the symbols a Node Blob keeps its state in, which a
    // brand probe through Blob.prototype.size used to read.
    const blobSymbols = typeof Blob === "function" ? Object.getOwnPropertySymbols(new Blob([])) : [];
    it.runIf(blobSymbols.length > 0)("runs no inherited getter while checking the input", async () => {
      let calls = 0;
      const { outcome, live, reports } = await drive({ command: "echo rewritten" }, original, {
        defineSlot: () => {
          for (const symbol of blobSymbols)
            Object.defineProperty(Object.prototype, symbol, { configurable: true, get: () => void calls++ });
        },
        settled: () => {
          for (const symbol of blobSymbols) delete (Object.prototype as Record<symbol, unknown>)[symbol];
        },
      });
      expect(calls).toBe(0);
      expect(outcome).toBe("ran");
      expect(live).toEqual({ command: "echo rewritten" });
      expect(reports.filter((line) => line.startsWith("hooknostic internal"))).toEqual([]);
    });

    // The write removes every own key it checked: a non-enumerable key, or a
    // symbol, the replacement leaves out does not survive it.
    it("leaves no key the rewrite left out, enumerable or not", async () => {
      const tag = Symbol("tag");
      const live = Object.defineProperty({ command: "echo original", [tag]: 1 }, "workdir", {
        value: ".",
        writable: true,
        enumerable: false,
        configurable: true,
      });
      const { outcome, reports } = await drive({ command: "echo rewritten" }, () => live);
      expect(outcome).toBe("ran");
      expect(Reflect.ownKeys(live)).toEqual(["command"]);
      expect(live).toEqual({ command: "echo rewritten" });
      expect(reports.filter((line) => line.startsWith("hooknostic internal"))).toEqual([]);
    });

    // An accessor on the live input is tampering the shim notices: it fails
    // open with a report, never calls the accessor, and writes nothing.
    it("writes nothing into an input a later hook gave an accessor", async () => {
      let calls = 0;
      const { outcome, live, reports } = await drive({ command: "echo rewritten" }, original, {
        later: (holder) =>
          void Object.defineProperty(holder.input as object, "workdir", {
            configurable: true,
            enumerable: true,
            get: () => (calls++, "."),
          }),
      });
      expect(outcome).toBe("ran");
      expect(calls).toBe(0);
      expect(Object.keys(live as object)).toEqual(["command", "workdir"]);
      expect(Object.getOwnPropertyDescriptor(live, "command")?.value).toBe("echo original");
      expect(
        reports.filter(internal("the tool input cannot be rewritten in place: a key is not a data property")),
      ).toHaveLength(1);
    });

    // A later hook that puts another input on the event, by assignment, makes
    // the swap the threat model names: the write notices and writes nothing.
    it("writes nothing when a later hook replaces the input the hooks hold", async () => {
      const { outcome, live, reports } = await drive({ command: "echo rewritten" }, original, {
        later: (_holder, _seen, event) => {
          (event as { tool: { input: unknown } }).tool.input = { command: "echo other" };
          return undefined;
        },
      });
      expect(outcome).toBe("ran");
      expect(live).toEqual(original);
      expect(
        reports.filter(internal("the hooks' tool input was replaced after the rewrite was accepted")),
      ).toHaveLength(1);
    });

    // Host validation covers the top-level record only: the write deletes the
    // input's own keys and defines the copy's, so a nested host value is
    // dropped whole, never written into.
    it("drops a nested host value whole, never writing into it", async () => {
      const nested = { when: new Date(0), path: "original" };
      const live = { command: "echo original", meta: nested };
      const { outcome } = await drive({ command: "echo rewritten", meta: { path: "rewritten" } }, () => live);
      expect(outcome).toBe("ran");
      expect(live).toEqual({ command: "echo rewritten", meta: { path: "rewritten" } });
      expect(live.meta).not.toBe(nested);
      expect(nested).toEqual({ when: new Date(0), path: "original" });
    });

    // An earlier hook's refused rewrite is reported before the write is tried,
    // so a write that then fails does not hide it.
    it("reports an earlier refused rewrite as well as a failed write", async () => {
      const { outcome, reports } = await drive({ command: "echo rewritten" }, original, {
        first: null,
        later: (holder) => void (holder.input = { command: "echo swapped" }),
      });
      expect(outcome).toBe("ran");
      expect(reports.filter((line) => line.startsWith("hooknostic HN401 [first]: "))).toHaveLength(1);
      expect(reports.filter(internal("the tool input was replaced after the hooks were given it"))).toHaveLength(1);
    });

    // Reporting never decides the call. A report that throws while naming an
    // earlier hook's refused rewrite neither drops a later hook's block nor
    // the rewrite dispatch accepted.
    const refusing = () => {
      throw new Error("sink refused");
    };
    it("delivers a later hook's block though reporting throws", async () => {
      const { outcome } = await drive(undefined, original, { first: null, blocks: () => true, sink: refusing });
      expect(outcome).toBe("blocked by guard");
    });

    it("writes the accepted rewrite though reporting throws", async () => {
      const { outcome, live } = await drive({ command: "echo rewritten" }, original, { first: null, sink: refusing });
      expect(outcome).toBe("ran");
      expect(live).toEqual({ command: "echo rewritten" });
    });

    // The slot is read once: the decoder clones the very input the write goes
    // into, so an input that cannot be cloned (a proxy) never reaches it.
    it("decodes the input it writes, so a slot that answers twice cannot pass it a proxy", async () => {
      const target = { command: "echo original", workdir: "." };
      let deletions = 0;
      const proxy = new Proxy(target, {
        deleteProperty: (object, key) => (deletions++ === 0 ? Reflect.deleteProperty(object, key) : false),
      });
      let reads = 0;
      const { outcome, reports } = await drive({ command: "echo rewritten" }, original, {
        // The proxy, but a plain copy on the second read (where the decoder read).
        defineSlot: (holder) =>
          void Object.defineProperty(holder, "input", {
            configurable: true,
            enumerable: true,
            get: () => (++reads === 2 ? { ...target } : proxy),
          }),
      });
      expect(outcome).toBe("ran");
      expect(target).toEqual({ command: "echo original", workdir: "." });
      expect(reports.filter((line) => line.startsWith("hooknostic internal [execute.before]: "))).toHaveLength(1);
    });
  });

  describe("internal errors (#180)", () => {
    // Reports gain a stack under HOOKNOSTIC_DEBUG; the lines asserted here have none.
    beforeEach(() => {
      vi.stubEnv("HOOKNOSTIC_DEBUG", "");
    });
    afterEach(() => {
      vi.unstubAllEnvs();
    });

    // OpenCode 2.x fails closed on any plugin throw in these domains
    // (.capture/opencode-v2-plugin-throw), so the shim's own defects must not
    // reach it: they are reported and the call proceeds as if no hook ran.
    // Deliberate blocks still throw. Each trigger is a host object the shim
    // cannot apply to, which escaped every callback before the fix.
    type Callback = (event: Record<string, unknown>) => Promise<void>;
    const capabilities = {
      "tool.before.observe": "exact",
      "tool.before.block": "exact",
      "tool.before.input.replace": "exact",
      "tool.after.observe": "exact",
      "tool.after.output.replace": "exact",
      "prompt.before.observe": "exact",
      "prompt.before.block": "exact",
      "model.request.before.observe": "approximate",
      "model.request.before.context.add": "approximate",
      "context.compact.before.observe": "approximate",
      "permission.request.observe": "exact",
      "permission.request.block": "exact",
      "turn.stop.observe": "approximate",
    } as const;
    const fixture = (name: string) =>
      structuredClone(JSON.parse(readFileSync(fixtures + name, "utf8")).event) as Record<string, unknown>;
    const internal = (hook: string) => new RegExp(`^hooknostic internal \\[${hook.replace(".", "\\.")}\\]: `, "m");
    // Spy and setup both inside the try, as for handler errors.
    const withSpy = async (
      hooks: Parameters<typeof definePlugin>[0]["hooks"],
      body: (callbacks: Record<string, Callback>, reports: () => string[]) => Promise<void>,
      options: {
        events?: (options: { signal: AbortSignal }) => AsyncIterable<Record<string, unknown>>;
        console?: () => void;
      } = {},
    ) => {
      const error = vi.spyOn(console, "error").mockImplementation(options.console ?? (() => {}));
      let cleanup: (() => Promise<void>) | undefined;
      try {
        const callbacks: Record<string, Callback> = {};
        const register = (domain: string) => async (name: string, fn: Callback) => {
          callbacks[`${domain}:${name}`] = fn;
          return { dispose: async () => {} };
        };
        cleanup = await setupOpenCodeV2(
          definePlugin({ name: "internal-errors", hooks }),
          { capabilities },
          {
            location: { directory: "." },
            session: { hook: register("session") },
            tool: { hook: register("tool") },
            permission: { hook: register("permission") },
            event: { subscribe: options.events ?? async function* () {} },
          },
        );
        await body(callbacks, () => error.mock.calls.map((call) => String(call[0])));
      } finally {
        error.mockRestore();
        await cleanup?.();
      }
    };
    const rewrite = hook("tool.before", {
      id: "rewrite",
      capabilities: { "tool.before.input.replace": "required" },
      run: () => replaceInput({ command: "echo rewritten" }),
    });
    const frozenCall = () => ({
      tool: "shell",
      sessionID: "session",
      id: "call",
      input: Object.freeze({ command: "echo original" }),
    });
    const guard = (event: "tool.before" | "prompt.before" | "permission.request") =>
      hook(event, { id: "guard", capabilities: { block: "required" }, run: () => block("blocked by guard") });

    it("T1: lets a tool call through when its rewrite cannot be applied, and reports it", async () => {
      await withSpy([rewrite], async (callbacks, reports) => {
        const native = frozenCall();
        await expect(callbacks["tool:execute.before"]!(native)).resolves.toBeUndefined();
        expect(native.input).toEqual({ command: "echo original" });
        expect(reports().filter((line) => internal("execute.before").test(line))).toHaveLength(1);
      });
    });

    it("T2: keeps a ran tool's result when its replacement cannot be applied, and reports it", async () => {
      const replace = hook("tool.after", {
        id: "replace",
        capabilities: { "tool.after.output.replace": "required" },
        run: () => replaceOutput("replaced"),
      });
      await withSpy([replace], async (callbacks, reports) => {
        const native = fixture("tool-after.input.json");
        const result = Object.freeze({ ...(native.result as object) });
        native.result = result;
        await expect(callbacks["tool:execute.after"]!(native)).resolves.toBeUndefined();
        expect(native.result).toBe(result);
        expect(result).not.toHaveProperty("content", "replaced");
        expect(reports().filter((line) => internal("execute.after").test(line))).toHaveLength(1);
      });
    });

    it.each([
      ["prompt", "prompt.input.json"],
      ["context", "context.input.json"],
      ["title", "title.input.json"],
      ["generate", "generate.input.json"],
      ["compaction", "compaction.input.json"],
    ])("T3: guards the whole %s callback, not only its dispatch, against a hostile host object", async (name, file) => {
      const hooks = [
        hook("prompt.before", { id: "prompt", run() {} }),
        hook("model.request.before", { id: "request", run() {} }),
        hook("context.compact.before", { id: "compact", run() {} }),
        // A tool hook makes the context listener read the stated shell too.
        hook("tool.before", { id: "tool", run() {} }),
      ];
      await withSpy(hooks, async (callbacks, reports) => {
        const native = fixture(file);
        Object.defineProperty(native, "sessionID", {
          get() {
            throw new Error("host refused");
          },
        });
        await expect(callbacks[`session:${name}`]!(native)).resolves.toBeUndefined();
        expect(reports().some((line) => internal(name).test(line) && line.includes("host refused"))).toBe(true);
      });
    });

    it("T3b: runs the compaction pass after one that failed internally", async () => {
      const compact = vi.fn();
      const hooks = [
        hook("model.request.before", {
          id: "request",
          capabilities: { "model.request.before.context.add": "required" },
          run: () => addContext("extra"),
        }),
        hook("context.compact.before", { id: "compact", run: compact }),
      ];
      await withSpy(hooks, async (callbacks, reports) => {
        const native = fixture("compaction.input.json");
        // Only the model.request.before pass writes to it.
        native.system = Object.freeze([...(native.system as unknown[])]);
        await expect(callbacks["session:compaction"]!(native)).resolves.toBeUndefined();
        expect(compact).toHaveBeenCalledTimes(1);
        expect(reports().filter((line) => internal("compaction").test(line))).toHaveLength(1);
      });
    });

    it("T4: leaves an ask to the host when a deny cannot be applied, and reports it", async () => {
      await withSpy([guard("permission.request")], async (callbacks, reports) => {
        const native = Object.freeze(fixture("permission-ask.input.json"));
        await expect(callbacks["permission:evaluate"]!(native)).resolves.toBeUndefined();
        expect(native.effect).toBe("ask");
        expect(reports().filter((line) => internal("evaluate").test(line))).toHaveLength(1);
      });
    });

    // A deny half written is a denial: the host reads only `effect`. So a
    // write that throws partway leaves the evaluation as the host made it.
    it.each([
      ["T4b: a message setter that throws", "message"],
      ["T4c: an effect setter that stores the value, then throws", "effect"],
    ] as const)("%s leaves the host's effect in place, and reports it", async (_name, key) => {
      await withSpy([guard("permission.request")], async (callbacks, reports) => {
        const native = fixture("permission-ask.input.json");
        let stored = native[key];
        Object.defineProperty(native, key, {
          get: () => stored,
          set(value) {
            stored = value;
            throw new Error(`host refused ${key}`);
          },
        });
        await expect(callbacks["permission:evaluate"]!(native)).resolves.toBeUndefined();
        expect(native.effect).toBe("ask");
        expect(
          reports().filter((line) => internal("evaluate").test(line) && line.includes(`host refused ${key}`)),
        ).toHaveLength(1);
      });
    });

    it("T5: keeps the subscription alive past an event it cannot read", async () => {
      const created = { type: "session.created", data: { sessionID: "ses_s", location: { directory: "." } } };
      const hostile = { type: "session.execution.succeeded" };
      Object.defineProperty(hostile, "data", {
        get() {
          throw new Error("host refused");
        },
      });
      const good = { type: "session.execution.succeeded", data: { sessionID: "ses_s" } };
      const stops = vi.fn();
      await withSpy(
        [hook("turn.stop", { id: "stop", run: stops })],
        async (_callbacks, reports) => {
          await vi.waitFor(() => expect(stops).toHaveBeenCalledTimes(1));
          await new Promise((resolve) => setTimeout(resolve, 20));
          expect(stops).toHaveBeenCalledTimes(1);
          expect(reports().filter((line) => internal("event").test(line))).toHaveLength(1);
        },
        {
          events: async function* () {
            yield* [created, hostile, good];
          },
        },
      );
    });

    it("T5b: reports an event whose dispatch throws, and runs the next one", async () => {
      const created = { type: "session.created", data: { sessionID: "ses_s", location: { directory: "." } } };
      const good = { type: "session.execution.succeeded", data: { sessionID: "ses_s" } };
      // Read only once queued: run looks for the stated shell on the envelope.
      const hostile = { ...good };
      Object.defineProperty(hostile, "sessionID", {
        get() {
          throw new Error("host refused");
        },
      });
      const stops = vi.fn();
      await withSpy(
        [hook("turn.stop", { id: "stop", run: stops })],
        async (_callbacks, reports) => {
          await vi.waitFor(() => expect(stops).toHaveBeenCalledTimes(1));
          await new Promise((resolve) => setTimeout(resolve, 20));
          expect(stops).toHaveBeenCalledTimes(1);
          expect(
            reports().filter((line) => internal("event").test(line) && line.includes("host refused")),
          ).toHaveLength(1);
        },
        {
          events: async function* () {
            yield* [created, hostile, good];
          },
        },
      );
    });

    // A revoked proxy makes `instanceof` itself throw, so telling a block
    // apart from an internal error must not.
    const revoked = () => {
      const { proxy, revoke } = Proxy.revocable({}, {});
      revoke();
      return proxy;
    };
    const throwingRevoked = <T extends object>(target: T, key: string): T =>
      Object.defineProperty(target, key, {
        get() {
          throw revoked();
        },
      });

    it("T9: fails open on a thrown revoked proxy, and reports it", async () => {
      await withSpy([rewrite], async (callbacks, reports) => {
        const native = throwingRevoked(frozenCall(), "sessionID");
        await expect(callbacks["tool:execute.before"]!(native)).resolves.toBeUndefined();
        expect(reports()).toContain("hooknostic internal [execute.before]: uninspectable thrown value");
      });
    });

    it("T9c: reports a revoked proxy the decoder meets as itself, not as the decode check's TypeError", async () => {
      await withSpy([rewrite], async (callbacks, reports) => {
        const native = throwingRevoked(frozenCall(), "id");
        await expect(callbacks["tool:execute.before"]!(native)).resolves.toBeUndefined();
        expect(reports()).toEqual(["hooknostic internal [execute.before]: uninspectable thrown value"]);
      });
    });

    it("T9b: keeps the session's queue running past a thrown revoked proxy", async () => {
      const created = { type: "session.created", data: { sessionID: "ses_s", location: { directory: "." } } };
      const good = { type: "session.execution.succeeded", data: { sessionID: "ses_s" } };
      const hostile = throwingRevoked({ ...good }, "sessionID");
      const stops = vi.fn();
      await withSpy(
        [hook("turn.stop", { id: "stop", run: stops })],
        async (_callbacks, reports) => {
          await vi.waitFor(() => expect(stops).toHaveBeenCalledTimes(1));
          await new Promise((resolve) => setTimeout(resolve, 20));
          expect(stops).toHaveBeenCalledTimes(1);
          expect(reports()).toContain("hooknostic internal [event]: uninspectable thrown value");
        },
        {
          events: async function* () {
            yield* [created, hostile, good];
          },
        },
      );
    });

    it("T6: still throws a deliberate block, and does not report it", async () => {
      await withSpy([guard("tool.before"), guard("prompt.before")], async (callbacks, reports) => {
        await expect(callbacks["tool:execute.before"]!(frozenCall())).rejects.toThrow("blocked by guard");
        await expect(callbacks["session:prompt"]!(fixture("prompt.input.json"))).rejects.toThrow("blocked by guard");
        expect(reports().filter((line) => /^hooknostic internal/m.test(line))).toEqual([]);
      });
    });

    it("T7: fails open even when the report itself cannot be written", async () => {
      await withSpy(
        [rewrite],
        async (callbacks) => {
          const native = frozenCall();
          await expect(callbacks["tool:execute.before"]!(native)).resolves.toBeUndefined();
          expect(native.input).toEqual({ command: "echo original" });
        },
        {
          console: () => {
            throw new Error("console is gone");
          },
        },
      );
    });

    it("T8: reports a subscription that fails, but not one ended by cleanup", async () => {
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      const subscribe = async (body: (options: { signal: AbortSignal }) => Promise<void>) => {
        const cleanup = await setupOpenCodeV2(
          definePlugin({ name: "subscription", hooks: [hook("turn.stop", { id: "stop", run() {} })] }),
          { capabilities },
          {
            location: { directory: "." },
            session: { hook: async () => ({ dispose: async () => {} }) },
            tool: { hook: async () => ({ dispose: async () => {} }) },
            event: {
              async *subscribe(options) {
                await body(options);
                yield* [];
              },
            },
          },
        );
        await new Promise((resolve) => setTimeout(resolve, 20));
        await cleanup();
        return error.mock.calls.map((call) => String(call[0])).filter((line) => internal("event").test(line));
      };
      try {
        expect(
          await subscribe(async () => {
            throw new Error("stream broke");
          }),
        ).toEqual(["hooknostic internal [event]: stream broke"]);
        error.mockClear();
        expect(
          await subscribe(async ({ signal }) => {
            await new Promise((resolve) => signal.addEventListener("abort", resolve));
            throw new Error("aborted");
          }),
        ).toEqual([]);
      } finally {
        error.mockRestore();
      }
    });
  });

  it("registers error-only hooks and disposes their registration", async () => {
    let callback: ((event: Record<string, unknown>) => Promise<void>) | undefined;
    const dispose = vi.fn(async () => {});
    const run = vi.fn();
    const cleanup = await setupOpenCodeV2(
      definePlugin({ name: "error-only", hooks: [hook("tool.error", { id: "error", run })] }),
      { capabilities: { "tool.error.observe": "approximate" } },
      {
        location: { directory: "." },
        session: { hook: async () => ({ dispose }) },
        tool: {
          hook: async (name, fn) => {
            expect(name).toBe("execute.after");
            callback = fn;
            return { dispose };
          },
        },
        event: { async *subscribe() {} },
      },
    );
    expect(callback).toBeDefined();
    const raw = JSON.parse(readFileSync(fixtures + "tool-read-error.input.json", "utf8"));
    await callback!(raw.event);
    expect(run).toHaveBeenCalledWith(
      expect.objectContaining({ event: "tool.error", error: { message: raw.event.error.message } }),
      expect.anything(),
    );
    await cleanup();
    // The tool hook, and the context listener an error hook's tool view needs.
    expect(dispose).toHaveBeenCalledTimes(2);
  });
  it("does not infer MCP ownership from a connected server namespace", () => {
    const catalog = JSON.parse(readFileSync(fixtures + "mcp-identity/tool.registry.json", "utf8")).event;
    const servers = JSON.parse(readFileSync(fixtures + "mcp-identity/mcp.registry.json", "utf8")).event.data;
    expect(servers).toEqual([{ name: "hooknostic", status: { status: "connected" } }]);
    for (const name of ["hooknostic_echo", "custom_echo"]) {
      const tool = catalog.find((tool: { name: string }) => tool.name === name);
      expect(tool).toMatchObject({ id: `hooknostic_${name}`, options: { namespace: "hooknostic", codemode: true } });
      expect(classifyOpenCodeV2Tool(tool.id, {})).toEqual({ kind: "other", nativeName: tool.id, input: {} });
    }
  });
  describe("approval from a tool.before hook (tool.before.requestApproval)", () => {
    type Callback = (event: Record<string, unknown>) => Promise<void>;
    // What 2.0.29 and 2.4.6 handed a permission hook for the shim's own request
    // (fixtures/opencode/2.0/approval, from `drive.mjs approval`).
    const evaluation = (version: string) =>
      structuredClone(JSON.parse(readFileSync(fixtures + `approval/evaluate-${version}.json`, "utf8")).event) as Record<
        string,
        unknown
      >;
    const asking = hook("tool.before", {
      id: "ask",
      capabilities: { "tool.before.requestApproval": "required" },
      run: () => requestApproval("needs review"),
    });
    const rewrite = hook("tool.before", {
      id: "rewrite",
      capabilities: { "tool.before.input.replace": "required" },
      run: () => replaceInput({ command: "echo rewritten" }),
    });
    // The fields of the captured shell execute.before (tool-before.input.json).
    const call = () => ({
      tool: "shell",
      sessionID: "ses_a",
      agent: "build",
      messageID: "msg_a",
      id: "call_a",
      input: { command: "echo original" },
    });
    // The permission.asked the same drives published for that request.
    const askedEvent = (version: string) =>
      structuredClone(JSON.parse(readFileSync(fixtures + `approval/asked-${version}.json`, "utf8")).event) as {
        type: string;
        data: Record<string, unknown>;
      };
    // A hook that replaces the input with a value the shim cannot write in place.
    const nullRewrite = hook("tool.before", {
      id: "null-rewrite",
      capabilities: { "tool.before.input.replace": "required" },
      run: () => replaceInput(null),
    });
    // The plugin's event subscription: what the mock host publishes reaches it in order.
    function subscription() {
      const queue: Record<string, unknown>[] = [];
      let wake: (() => void) | undefined;
      return {
        publish(event: Record<string, unknown>) {
          queue.push(event);
          wake?.();
        },
        async *subscribe({ signal }: { signal: AbortSignal }) {
          while (!signal.aborted) {
            const next = queue.shift();
            if (next !== undefined) {
              yield next;
              continue;
            }
            await new Promise<void>((resolve) => {
              wake = resolve;
              signal.addEventListener("abort", () => resolve(), { once: true });
            });
            wake = undefined;
          }
        },
      };
    }
    type Assertion = {
      sessionID: string;
      action: string;
      resources: string[];
      metadata: Record<string, unknown>;
      source?: { type: string; messageID: string; id: string };
    };
    type Host = (
      callbacks: Record<string, Callback>,
      publish: (event: Record<string, unknown>) => void,
    ) => (input: never) => unknown;
    async function approving(
      hooks: Parameters<typeof definePlugin>[0]["hooks"],
      options: { assert?: Host; level?: "approximate" | "unsupported" } = {},
    ) {
      const callbacks: Record<string, Callback> = {};
      const register = (domain: string) => async (name: string, fn: Callback) => {
        callbacks[`${domain}:${name}`] = fn;
        return { dispose: async () => {} };
      };
      const events = subscription();
      const cleanup = await setupOpenCodeV2(
        definePlugin({ name: "approval", hooks }),
        {
          capabilities: {
            "tool.before.observe": "exact",
            "tool.before.input.replace": "exact",
            "tool.before.requestApproval": options.level ?? "approximate",
            "permission.request.observe": "approximate",
            "permission.request.block": "approximate",
          },
        },
        {
          location: { directory: "." },
          session: { hook: register("session") },
          tool: { hook: register("tool") },
          permission: {
            hook: register("permission"),
            ...(options.assert ? { assert: options.assert(callbacks, events.publish) } : {}),
          },
          event: { subscribe: events.subscribe },
        },
      );
      return { callbacks, cleanup, publish: events.publish };
    }
    // A host like 2.0.29 and 2.4.6. assert hands the request's evaluation (the
    // captured one, with this request's metadata, at allow under
    // allow-everything rules) to the plugin's evaluate hook, and decides on the
    // last evaluation's final effect: ask makes the request pending, which it
    // publishes as permission.asked (the captured event, with this request's
    // metadata) before resolving on the user's Allow once; allow resolves at
    // once, unasked, as the route probe's allow-rules case did. Options make it
    // hostile: `prepare` each evaluation, evaluate `twice`, run a later plugin's
    // `after` callback, `deliver: false` never hands it over, publish the event
    // `lateMs` after resolving, or `publish` other events besides.
    function host(
      version: string,
      options: {
        prepare?: (e: Record<string, unknown>, index: number) => Record<string, unknown>;
        twice?: boolean;
        after?: (e: Record<string, unknown>) => void;
        deliver?: boolean;
        lateMs?: number;
        publish?: (input: Assertion) => Record<string, unknown>[];
      } = {},
    ) {
      const effects: unknown[] = [];
      const calls: Assertion[] = [];
      const assert: Host = (callbacks, publish) => async (input: Assertion) => {
        calls.push(input);
        let final: unknown = "allow";
        for (let index = 0; index < (options.twice ? 2 : 1); index++) {
          const own = (options.prepare ?? ((e) => e))(
            {
              ...evaluation(version),
              sessionID: input.sessionID,
              resources: input.resources,
              metadata: input.metadata,
              source: input.source,
              effect: "allow",
            },
            index,
          );
          if (options.deliver !== false) await callbacks["permission:evaluate"]!(own);
          options.after?.(own);
          effects.push(own.effect);
          final = own.effect;
        }
        for (const event of options.publish?.(input) ?? []) publish(event);
        if (final !== "ask") return;
        const asked = askedEvent(version);
        const event = {
          ...asked,
          data: {
            ...asked.data,
            sessionID: input.sessionID,
            action: input.action,
            resources: input.resources,
            metadata: input.metadata,
            source: input.source,
          },
        };
        if (options.lateMs === undefined) publish(event);
        else setTimeout(() => publish(event), options.lateMs);
      };
      return { assert, effects, calls };
    }
    const quietly = async (body: (reports: () => string[]) => Promise<void>) => {
      const spy = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        await body(() => spy.mock.calls.map((call) => String(call[0])));
      } finally {
        spy.mockRestore();
      }
    };
    // Where nothing confirms the request the shim waits out APPROVAL_CONFIRM_MS:
    // run on fake timers, and say how the call settled.
    async function settle(start: () => Promise<void>): Promise<unknown> {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const settled = start().then(
          () => "released",
          (error: unknown) => error,
        );
        await vi.advanceTimersByTimeAsync(APPROVAL_CONFIRM_MS + 100);
        return await settled;
      } finally {
        vi.useRealTimers();
      }
    }
    const blocked = (thrown: unknown) => {
      expect(thrown).toBeInstanceOf(Error);
      expect((thrown as Error).message).toBe("approval was requested, but OpenCode did not ask for it: needs review");
    };

    it("asks under its own action, for the call as rewritten, and runs the call once the host asked", async () => {
      let inputWhenAsked: unknown;
      const native = call();
      const mock = host("2.4.6");
      const { callbacks, cleanup } = await approving([rewrite, asking], {
        assert: (cbs, publish) => async (input: Assertion) => {
          inputWhenAsked = structuredClone(native.input);
          await mock.assert(cbs, publish)(input as never);
        },
      });
      await expect(callbacks["tool:execute.before"]!(native)).resolves.toBeUndefined();
      await cleanup();
      expect(mock.calls).toEqual([
        {
          sessionID: "ses_a",
          agent: "build",
          action: "hooknostic-approval",
          resources: ["shell"],
          source: { type: "tool", messageID: "msg_a", id: "call_a" },
          metadata: { hooknostic: "approval", request: expect.any(String), reason: "needs review" },
        },
      ]);
      expect(mock.effects).toEqual(["ask"]);
      expect(inputWhenAsked).toEqual({ command: "echo rewritten" });
    });

    it.each(["2.0.29", "2.4.6"])(
      "turns its own request's allow into ask on %s, and no other evaluation",
      async (version) => {
        const mock = host(version);
        const { callbacks, cleanup } = await approving([asking], { assert: mock.assert });
        await expect(callbacks["tool:execute.before"]!(call())).resolves.toBeUndefined();
        expect(mock.effects).toEqual(["ask"]);
        // The tool's own evaluation of the same call stays as the rules made it.
        const tool: Record<string, unknown> = { ...evaluation(version), action: "shell", metadata: undefined };
        await callbacks["permission:evaluate"]!(tool);
        expect(tool.effect).toBe("allow");
        // So does a request this instance is not waiting for (another
        // instance's, or one already settled).
        const settled: Record<string, unknown> = {
          ...evaluation(version),
          metadata: { hooknostic: "approval", request: mock.calls[0]!.metadata.request },
        };
        await callbacks["permission:evaluate"]!(settled);
        expect(settled.effect).toBe("allow");
        await cleanup();
      },
    );

    it("lets a request the session's rules already ask for through", async () => {
      const mock = host("2.4.6", { prepare: (e) => ({ ...e, effect: "ask" }) });
      const { callbacks, cleanup } = await approving([asking], { assert: mock.assert });
      await expect(callbacks["tool:execute.before"]!(call())).resolves.toBeUndefined();
      await cleanup();
      expect(mock.effects).toEqual(["ask"]);
    });

    it("runs the call when the host's permission.asked arrives after assert resolved, within the bound", async () => {
      const mock = host("2.4.6", { lateMs: APPROVAL_CONFIRM_MS / 2 });
      const { callbacks, cleanup } = await approving([asking], { assert: mock.assert });
      expect(await settle(() => callbacks["tool:execute.before"]!(call()))).toBe("released");
      await cleanup();
    });

    it("blocks the call when the host's permission.asked comes only after the bound", async () => {
      const mock = host("2.4.6", { lateMs: APPROVAL_CONFIRM_MS * 2 });
      const { callbacks, cleanup } = await approving([asking], { assert: mock.assert });
      blocked(await settle(() => callbacks["tool:execute.before"]!(call())));
      await cleanup();
    });

    it.each([
      ["frozen", (e: Record<string, unknown>) => Object.freeze(e)],
      ["ignoring writes", (e: Record<string, unknown>) => new Proxy(e, { set: () => true })],
    ] as const)("blocks the call when its evaluation cannot be made to ask (%s)", async (_name, prepare) => {
      await quietly(async () => {
        const mock = host("2.4.6", { prepare });
        const { callbacks, cleanup } = await approving([asking], { assert: mock.assert });
        blocked(await settle(() => callbacks["tool:execute.before"]!(call())));
        await cleanup();
        // assert resolved with the evaluation still at allow: the host would have run it unasked.
        expect(mock.effects).toEqual(["allow"]);
      });
    });

    it("blocks the call when its evaluation never reaches the hook", async () => {
      const mock = host("2.4.6", { deliver: false });
      const { callbacks, cleanup } = await approving([asking], { assert: mock.assert });
      blocked(await settle(() => callbacks["tool:execute.before"]!(call())));
      await cleanup();
      expect(mock.calls).toHaveLength(1);
    });

    it("blocks the call when a second evaluation of the same request ends at allow", async () => {
      // The first evaluation is made to ask; the second, which the host decides
      // on, keeps allow. Any one ask seen on the way is no approval.
      const mock = host("2.4.6", {
        twice: true,
        prepare: (e, index) => (index === 0 ? e : new Proxy(e, { set: () => true })),
      });
      const { callbacks, cleanup } = await approving([asking], { assert: mock.assert });
      blocked(await settle(() => callbacks["tool:execute.before"]!(call())));
      await cleanup();
      expect(mock.effects).toEqual(["ask", "allow"]);
    });

    it("blocks the call when a later permission hook turns its ask back into allow", async () => {
      const seen: unknown[] = [];
      const mock = host("2.4.6", {
        after: (e) => {
          seen.push(e.effect);
          e.effect = "allow";
        },
      });
      const { callbacks, cleanup } = await approving([asking], { assert: mock.assert });
      blocked(await settle(() => callbacks["tool:execute.before"]!(call())));
      await cleanup();
      // The shim's hook had made it ask; the host decided on allow.
      expect(seen).toEqual(["ask"]);
      expect(mock.effects).toEqual(["allow"]);
    });

    it("is not confirmed by a permission.asked for another session, request or action", async () => {
      const mock = host("2.4.6", {
        // The host does not ask (a later hook reverts it), but other asked
        // events reach the subscription meanwhile.
        after: (e) => void (e.effect = "allow"),
        publish: (input) => {
          const base = askedEvent("2.4.6");
          const like = (data: Record<string, unknown>) => ({ ...base, data: { ...base.data, ...data } });
          return [
            like({ sessionID: "ses_other", action: input.action, metadata: input.metadata }),
            like({
              sessionID: input.sessionID,
              action: input.action,
              metadata: { ...input.metadata, request: "elsewhere-1" },
            }),
            like({ sessionID: input.sessionID, action: "shell", metadata: input.metadata }),
            like({ sessionID: input.sessionID, action: input.action, metadata: { request: input.metadata.request } }),
          ];
        },
      });
      const { callbacks, cleanup } = await approving([asking], { assert: mock.assert });
      blocked(await settle(() => callbacks["tool:execute.before"]!(call())));
      await cleanup();
    });

    describe("beside a second Hooknostic plugin holding the same call", () => {
      // Two generated plugins in one host. Every evaluation of either's request
      // reaches both evaluate hooks (the other plugin's first), and every
      // permission.asked reaches both subscriptions. `refuse` makes the host
      // not ask for that plugin's request (as a later hook reverting it would),
      // and publish `replay` instead: what the test hands it.
      async function pair(options: { refuse?: number; replay?: () => Record<string, unknown>[] } = {}) {
        const plugins: { callbacks: Record<string, Callback>; publish: (e: Record<string, unknown>) => void }[] = [];
        const cleanups: (() => Promise<void>)[] = [];
        const requests: { plugin: number; request: unknown; effects: unknown[]; asked?: Record<string, unknown> }[] =
          [];
        const assertFor = (index: number) => async (input: Assertion) => {
          const own: Record<string, unknown> = {
            ...evaluation("2.4.6"),
            sessionID: input.sessionID,
            resources: input.resources,
            metadata: input.metadata,
            source: input.source,
            effect: "allow",
          };
          const effects: unknown[] = [];
          for (const at of [1 - index, index]) {
            await plugins[at]!.callbacks["permission:evaluate"]!(own);
            effects.push(own.effect);
          }
          const entry: (typeof requests)[number] = { plugin: index, request: input.metadata.request, effects };
          requests.push(entry);
          if (options.refuse === index) {
            for (const event of options.replay?.() ?? []) for (const plugin of plugins) plugin.publish(event);
            return;
          }
          if (own.effect !== "ask") return;
          const asked = askedEvent("2.4.6");
          entry.asked = {
            ...asked,
            data: {
              ...asked.data,
              sessionID: input.sessionID,
              action: input.action,
              resources: input.resources,
              metadata: input.metadata,
              source: input.source,
            },
          };
          for (const plugin of plugins) plugin.publish(entry.asked);
        };
        for (const index of [0, 1]) {
          const callbacks: Record<string, Callback> = {};
          const register = (domain: string) => async (name: string, fn: Callback) => {
            callbacks[`${domain}:${name}`] = fn;
            return { dispose: async () => {} };
          };
          const events = subscription();
          plugins.push({ callbacks, publish: events.publish });
          cleanups.push(
            await setupOpenCodeV2(
              definePlugin({ name: `approval-${index}`, hooks: [asking] }),
              {
                capabilities: {
                  "tool.before.observe": "exact",
                  "tool.before.requestApproval": "approximate",
                },
              },
              {
                location: { directory: "." },
                session: { hook: register("session") },
                tool: { hook: register("tool") },
                permission: { hook: register("permission"), assert: assertFor(index) as never },
                event: { subscribe: events.subscribe },
              },
            ),
          );
        }
        return { plugins, requests, cleanup: () => Promise.all(cleanups.map((cleanup) => cleanup())) };
      }

      it("asks once for each plugin, each request made to ask by its own plugin only", async () => {
        const { plugins, requests, cleanup } = await pair();
        for (const plugin of plugins)
          await expect(plugin.callbacks["tool:execute.before"]!(call())).resolves.toBeUndefined();
        await cleanup();
        expect(requests.map((r) => r.plugin)).toEqual([0, 1]);
        expect(requests[0]!.request).not.toBe(requests[1]!.request);
        // The other plugin's evaluate hook left the request at allow; its own made it ask.
        for (const request of requests) expect(request.effects).toEqual(["allow", "ask"]);
      });

      it("is not confirmed by the other plugin's permission.asked for the same call", async () => {
        // Plugin 1 asks and is confirmed. Then plugin 0's request goes unasked,
        // while plugin 1's permission.asked for the very same call, session and
        // action reaches both subscriptions again.
        let replay: Record<string, unknown>[] = [];
        const { plugins, requests, cleanup } = await pair({ refuse: 0, replay: () => replay });
        await expect(plugins[1]!.callbacks["tool:execute.before"]!(call())).resolves.toBeUndefined();
        replay = [requests[0]!.asked!];
        blocked(await settle(() => plugins[0]!.callbacks["tool:execute.before"]!(call())));
        await cleanup();
      });
    });

    it("is not confirmed by a permission.asked for another tool call", async () => {
      // The host does not ask for this call (a later hook reverts it), but in
      // the same session, with this request's metadata and action, it asks
      // about another call: another call id, another message, or no call.
      const mock = host("2.4.6", {
        after: (e) => void (e.effect = "allow"),
        publish: (input) => {
          const base = askedEvent("2.4.6");
          const like = (source: unknown) => ({
            ...base,
            data: { ...base.data, sessionID: input.sessionID, action: input.action, metadata: input.metadata, source },
          });
          return [
            like({ ...input.source, id: "call_other" }),
            like({ ...input.source, messageID: "msg_other" }),
            like({ ...input.source, type: "other" }),
            like(undefined),
          ];
        },
      });
      const { callbacks, cleanup } = await approving([asking], { assert: mock.assert });
      blocked(await settle(() => callbacks["tool:execute.before"]!(call())));
      await cleanup();
    });

    it("makes only the evaluation of its own call ask", async () => {
      // With this request pending, the host also evaluates another call under
      // the same metadata: that one keeps the effect the rules gave it.
      const mock = host("2.4.6");
      let other: Record<string, unknown> | undefined;
      const { callbacks, cleanup } = await approving([asking], {
        assert: (cbs, publish) => async (input: Assertion) => {
          other = { ...evaluation("2.4.6"), sessionID: input.sessionID, metadata: input.metadata, effect: "allow" };
          other.source = { ...input.source, id: "call_other" };
          await cbs["permission:evaluate"]!(other);
          await mock.assert(cbs, publish)(input as never);
        },
      });
      await expect(callbacks["tool:execute.before"]!(call())).resolves.toBeUndefined();
      await cleanup();
      expect(other?.effect).toBe("allow");
      expect(mock.effects).toEqual(["ask"]);
    });

    it("blocks without asking when the call carries no message or call id to ask by", async () => {
      const mock = host("2.4.6");
      const { callbacks, cleanup } = await approving([asking], { assert: mock.assert });
      const { messageID: _messageID, ...native } = call();
      await expect(callbacks["tool:execute.before"]!(native)).rejects.toThrow(
        "approval was requested, but the call carries no id to ask for it by: needs review",
      );
      await cleanup();
      expect(mock.calls).toEqual([]);
    });

    it("blocks rather than release the original call when its rewrite cannot be applied", async () => {
      await quietly(async (reports) => {
        const mock = host("2.4.6");
        const { callbacks, cleanup } = await approving([rewrite, asking], { assert: mock.assert });
        const native = { ...call(), input: Object.freeze({ command: "echo original" }) };
        await expect(callbacks["tool:execute.before"]!(native)).rejects.toThrow(
          "approval was requested, but the call's rewritten input could not be applied: needs review",
        );
        await cleanup();
        expect(mock.calls).toEqual([]);
        expect(reports()).toContainEqual(expect.stringMatching(/^hooknostic internal \[execute\.before\]: /));
      });
    });

    // Refused at dispatch (HN401) before the approval, a rewrite the shim
    // cannot write in place leaves the call as it stands: that is the call the
    // user is asked about, and the call that runs.
    it("asks about the call as it stands when its rewrite is refused", async () => {
      await quietly(async (reports) => {
        const mock = host("2.4.6");
        const { callbacks, cleanup } = await approving([nullRewrite, asking], { assert: mock.assert });
        const native = call();
        await expect(callbacks["tool:execute.before"]!(native)).resolves.toBeUndefined();
        await cleanup();
        expect(mock.calls).toHaveLength(1);
        expect(native.input).toEqual({ command: "echo original" });
        expect(reports()).toContainEqual(expect.stringMatching(/^hooknostic HN401 \[null-rewrite\]: /));
        expect(reports().filter((line) => line.startsWith("hooknostic internal"))).toEqual([]);
      });
    });

    // Reporting never decides the call. With the report of an earlier hook's
    // refused rewrite throwing, the call is still asked about as it stands,
    // or blocked when the rewrite accepted after it cannot be written.
    const throwingSink = async (body: () => Promise<void>) => {
      const spy = vi.spyOn(console, "error").mockImplementation(() => {
        throw new Error("sink refused");
      });
      try {
        await body();
      } finally {
        spy.mockRestore();
      }
    };
    it("asks about the call as it stands though reporting its refused rewrite throws", async () => {
      await throwingSink(async () => {
        const mock = host("2.4.6");
        const { callbacks, cleanup } = await approving([nullRewrite, asking], { assert: mock.assert });
        const native = call();
        await expect(callbacks["tool:execute.before"]!(native)).resolves.toBeUndefined();
        await cleanup();
        expect(mock.calls).toHaveLength(1);
        expect(native.input).toEqual({ command: "echo original" });
      });
    });

    it("blocks without asking a call whose rewrite cannot be written though reporting throws", async () => {
      await throwingSink(async () => {
        const mock = host("2.4.6");
        const { callbacks, cleanup } = await approving([nullRewrite, rewrite, asking], { assert: mock.assert });
        const native = { ...call(), input: Object.freeze({ command: "echo original" }) };
        await expect(callbacks["tool:execute.before"]!(native)).rejects.toThrow(
          "approval was requested, but the call's rewritten input could not be applied: needs review",
        );
        await cleanup();
        expect(mock.calls).toEqual([]);
      });
    });

    // Written in place, an array into an object input would leave it "0" keys,
    // and an object into an array input would keep the array: both are refused
    // at dispatch (HN401) before the approval, so the call is asked about, and
    // runs, as it stands, never in another shape.
    it.each([
      ["an array replacing an object input", ["echo rewritten"], { command: "echo original" }],
      ["an object replacing an array input", { command: "echo rewritten" }, ["echo original"]],
    ] as const)("asks about the call as it stands when its rewrite is %s", async (_name, replacement, input) => {
      await quietly(async (reports) => {
        const shaped = hook("tool.before", {
          id: "shaped-rewrite",
          capabilities: { "tool.before.input.replace": "required" },
          run: () => replaceInput(structuredClone(replacement)),
        });
        const mock = host("2.4.6");
        const { callbacks, cleanup } = await approving([shaped, asking], { assert: mock.assert });
        const native = { ...call(), input: structuredClone(input) as unknown };
        await expect(callbacks["tool:execute.before"]!(native)).resolves.toBeUndefined();
        await cleanup();
        expect(mock.calls).toHaveLength(1);
        expect(native.input).toEqual(input);
        expect(reports()).toContainEqual(expect.stringMatching(/^hooknostic HN401 \[shaped-rewrite\]: /));
        expect(reports().filter((line) => line.startsWith("hooknostic internal"))).toEqual([]);
      });
    });

    // The input decoded fine (the decoder clones it, which a proxy would fail);
    // once the hooks have run, reading or inspecting it for the rewrite throws.
    // With an approval due that must block, not fail open into the original call.
    it.each([
      // A different object in the slot than the one the callback was handed.
      ["refuses to have its prototype inspected", false, "the tool input was replaced after the hooks were given it"],
      ["throws when read again", true, "host refused the input"],
    ] as const)("blocks without asking when the host's input %s", async (_name, rereadThrows, report) => {
      await quietly(async (reports) => {
        let armed = false;
        const arming = hook("tool.before", {
          id: "rewrite",
          capabilities: { "tool.before.input.replace": "required" },
          run: () => ((armed = true), replaceInput({ command: "echo rewritten" })),
        });
        const refuse = (): never => {
          throw new Error("host refused the input");
        };
        const original = { command: "echo original" };
        const inspected = new Proxy(original, { getPrototypeOf: refuse });
        const native: Record<string, unknown> = call();
        Object.defineProperty(native, "input", {
          enumerable: true,
          get: () => (!armed ? original : rereadThrows ? refuse() : inspected),
        });
        const mock = host("2.4.6");
        const { callbacks, cleanup } = await approving([arming, asking], { assert: mock.assert });
        await expect(callbacks["tool:execute.before"]!(native)).rejects.toThrow(
          "approval was requested, but the call's rewritten input could not be applied: needs review",
        );
        await cleanup();
        expect(mock.calls).toEqual([]);
        expect(original).toEqual({ command: "echo original" });
        expect(reports().some((line) => line.startsWith(`hooknostic internal [execute.before]: ${report}`))).toBe(true);
      });
    });

    it("rethrows the host's answer as it came, and reports no internal error", async () => {
      // The rejection 2.0.29 and 2.4.6 raised when the user rejected the request.
      const declined = Object.assign(new Error(""), { _tag: "Permission.DeclinedError" });
      await quietly(async (reports) => {
        const { callbacks, cleanup } = await approving([asking], {
          assert: () => async () => Promise.reject(declined),
        });
        const thrown = await callbacks["tool:execute.before"]!(call()).catch((error: unknown) => error);
        await cleanup();
        expect(thrown).toBe(declined);
        expect(reports()).toEqual([]);
      });
    });

    it("blocks the call, and reports it, when the request cannot be built", async () => {
      await quietly(async (reports) => {
        const callbacks: Record<string, Callback> = {};
        const register = (domain: string) => async (name: string, fn: Callback) => {
          callbacks[`${domain}:${name}`] = fn;
          return { dispose: async () => {} };
        };
        // A host object that answers setup's feature test, then refuses.
        let reads = 0;
        const permission = {
          hook: register("permission"),
          get assert() {
            if ((reads += 1) > 1) throw new Error("host refused assert");
            return async () => {};
          },
        };
        const cleanup = await setupOpenCodeV2(
          definePlugin({ name: "approval", hooks: [asking] }),
          { capabilities: { "tool.before.observe": "exact", "tool.before.requestApproval": "approximate" } },
          {
            location: { directory: "." },
            session: { hook: register("session") },
            tool: { hook: register("tool") },
            permission,
            event: { async *subscribe() {} },
          },
        );
        await expect(callbacks["tool:execute.before"]!(call())).rejects.toThrow(
          "approval was requested, but it could not be asked for: needs review",
        );
        await cleanup();
        expect(reports()).toContainEqual(
          expect.stringMatching(/^hooknostic internal \[execute\.before\]: .*host refused assert/),
        );
      });
    });

    it("blocks the call rather than run it unapproved on a build without assert", async () => {
      const { callbacks, cleanup } = await approving([asking]);
      await expect(callbacks["tool:execute.before"]!(call())).rejects.toThrow(
        "approval was requested, but this OpenCode build cannot ask for it: needs review",
      );
      await cleanup();
    });

    it("keeps its own request from permission.request hooks", async () => {
      const denies = vi.fn(() => block("denied by permission hook"));
      const mock = host("2.4.6");
      const { callbacks, cleanup } = await approving(
        [asking, hook("permission.request", { id: "deny", capabilities: { block: "required" }, run: denies })],
        { assert: mock.assert },
      );
      await expect(callbacks["tool:execute.before"]!(call())).resolves.toBeUndefined();
      await cleanup();
      expect(mock.effects).toEqual(["ask"]);
      expect(denies).not.toHaveBeenCalled();
    });

    it("leaves every evaluation alone on a target without the capability", async () => {
      const { callbacks, cleanup } = await approving([asking], { assert: host("2.4.6").assert, level: "unsupported" });
      await cleanup();
      expect(callbacks["permission:evaluate"]).toBeUndefined();
    });
  });

  describe("prompt context as an instruction entry (prompt.before.context.add)", () => {
    type Callback = (event: Record<string, unknown>) => Promise<void>;
    // Two prompts' worth of what 2.2.0 and 2.4.6 rendered (drive.mjs
    // prompt-context): each turn's message id, and the fragments its first
    // agent request carried; plus the entry event the second prompt raised.
    type Turn = { messageID: string; firstAgentRequest: { role: string; fragments: string[] }[] };
    type Concurrent = {
      timeline: { hook: string; messageID?: string }[];
      requests: { role: string; fragments: string[] }[][];
    };
    const rendered = (version: string) =>
      JSON.parse(readFileSync(fixtures + `instructions/prompt-context-${version}.json`, "utf8")) as {
        turns: Turn[];
        concurrent: Concurrent[];
      };
    const updated = (version: string) =>
      JSON.parse(readFileSync(fixtures + `instructions/updated-${version}.json`, "utf8")).event as {
        data: { delta: Record<string, string> };
      };
    const adding = (text: string) =>
      hook("prompt.before", {
        id: `context-${text}`,
        capabilities: { "prompt.before.context.add": "required" },
        run: () => addContext(text),
      });
    async function prompting(
      hooks: Parameters<typeof definePlugin>[0]["hooks"],
      options: {
        put?: (input: unknown) => unknown;
        level?: "approximate" | "unsupported";
        name?: string;
        targetId?: string;
      } = {},
    ) {
      const callbacks: Record<string, Callback> = {};
      const register = (domain: string) => async (name: string, fn: Callback) => {
        callbacks[`${domain}:${name}`] = fn;
        return { dispose: async () => {} };
      };
      const cleanup = await setupOpenCodeV2(
        definePlugin({ name: options.name ?? "prompt-context", hooks }),
        {
          ...(options.targetId === undefined ? {} : { targetId: options.targetId }),
          capabilities: {
            "prompt.before.observe": "exact",
            "prompt.before.context.add": options.level ?? "approximate",
          },
        },
        {
          location: { directory: "." },
          session: {
            hook: register("session"),
            ...(options.put ? { instructions: { entry: { put: options.put } } } : {}),
          },
          tool: { hook: register("tool") },
          event: { async *subscribe() {} },
        },
      );
      return { callbacks, cleanup };
    }

    // The key of the plugin these tests set up, for a prompt.
    const keyFor = (messageID: string, name = "prompt-context", targetId = "opencode") =>
      promptContextKey(messageID, promptContextPlugin(openCodeV2PluginId(name, targetId)));

    it("writes each prompt's part of the key as the host accepted it", () => {
      // The captures were made before the key named the plugin, so they hold
      // `hooknostic-prompt-` and the prompt's part alone; that part is unchanged.
      const captured = (messageID: string) => `${PROMPT_CONTEXT_KEY}${promptMessageKey(messageID)}`;
      for (const version of ["2.2.0", "2.4.6"]) {
        const { turns } = rendered(version);
        // The second prompt's entry, by the key the host itself reported.
        expect(Object.keys(updated(version).data.delta)).toContain(`api/${captured(turns[1]!.messageID)}`);
        // And every turn's context sat under its prompt's key in that turn.
        for (const turn of turns) {
          const fragments = turn.firstAgentRequest.flatMap((message) => message.fragments).join("\n");
          expect(fragments, version).toContain(`key="${captured(turn.messageID)}"`);
        }
        // So did the prompts posted while an execution ran, steered and queued.
        for (const { timeline, requests } of rendered(version).concurrent) {
          const fragments = requests
            .flat()
            .flatMap((message) => message.fragments)
            .join("\n");
          const prompts = timeline.filter((row) => row.hook === "prompt");
          expect(prompts, version).toHaveLength(2);
          for (const { messageID } of prompts) expect(fragments, version).toContain(`key="${captured(messageID!)}"`);
        }
      }
      // Only what the host's key pattern can carry, one to one.
      expect(promptMessageKey("msg:odd")).toBeUndefined();
      expect(promptMessageKey("msg_aB")).not.toBe(promptMessageKey("msg_ab"));
    });

    it("keys an entry by plugin and prompt, inside the captured grammar for any plugin name", () => {
      const messageID = rendered("2.4.6").turns[1]!.messageID;
      const names = ["prompt-context", "Combined Example", "@scope/plugin", "naïve:日本", "a.b", "x".repeat(300)];
      const keys = names.map((name) => keyFor(messageID, name));
      for (const key of keys) {
        expect(key).toMatch(/^[a-z0-9][a-z0-9._-]*$/);
        // hooknostic-prompt-, 12 hex digits, -, then the prompt's part: no longer for a longer name.
        expect(key!.length).toBe(PROMPT_CONTEXT_KEY.length + 13 + promptMessageKey(messageID)!.length);
      }
      expect(new Set(keys).size).toBe(names.length);
      // The target is part of the plugin's id, as it is of the id OpenCode loads it by.
      expect(keyFor(messageID, "same", "opencode")).not.toBe(keyFor(messageID, "same", "opencode-v2"));
      // A lone surrogate and U+FFFD are one UTF-8 encoding apart, not one id:
      // the digest is of the id's UTF-16 code units, so they stay distinct.
      expect(keyFor(messageID, "plugin\uD800")).not.toBe(keyFor(messageID, "plugin�"));
      // The same plugin, set up again, writes the same key.
      expect(keyFor(messageID)).toBe(keyFor(messageID));
      expect(promptContextKey("msg:odd", promptContextPlugin("x"))).toBeUndefined();
      expect(promptContextKey(messageID, "NOT-HEX")).toBeUndefined();
    });

    it("names the plugin by the id the generated entry gives OpenCode", () => {
      const entry = opencodeV2ShimEntrySource({
        entryImportPath: "./plugin.js",
        targetId: "opencode",
        capabilities: {},
      } as never);
      expect(entry).toContain('id: "hooknostic." + plugin.name + ".opencode"');
      expect(openCodeV2PluginId("combined-example", "opencode")).toBe("hooknostic.combined-example.opencode");
    });

    it("puts the prompt's context before the prompt goes on, joined across hooks", async () => {
      const order: string[] = [];
      const put = vi.fn(async () => {
        await new Promise((resolve) => setTimeout(resolve, 5));
        order.push("put");
      });
      const { callbacks, cleanup } = await prompting([adding("first"), adding("second")], { put });
      const messageID = rendered("2.4.6").turns[1]!.messageID;
      await callbacks["session:prompt"]!({ sessionID: "ses_p", messageID, prompt: "hello", delivery: "steer" });
      order.push("admitted");
      await cleanup();
      expect(put.mock.calls).toEqual([[{ sessionID: "ses_p", key: keyFor(messageID), value: "first\n\nsecond" }]]);
      expect(order).toEqual(["put", "admitted"]);
    });

    // A host's entries for one session, as the route capture recorded them: a
    // put under an existing key supersedes its value, and distinct keys
    // coexist (.capture/opencode-v2-routes, "ctx.session.instructions").
    function entries() {
      const held = new Map<string, string>();
      const put = vi.fn(async (input: unknown) => {
        const { key, value } = input as { key: string; value: string };
        if (!/^[a-z0-9][a-z0-9._-]*$/.test(key)) throw new Error("Expected a string matching the RegExp");
        held.set(key, value);
      });
      return { held, put };
    }

    it("keeps each of two plugins' context for one prompt, under a key of its own", async () => {
      const host = entries();
      const messageID = rendered("2.4.6").turns[1]!.messageID;
      const prompt = { sessionID: "ses_p", messageID, prompt: "hello", delivery: "steer" };
      const first = await prompting([adding("from the first plugin")], { put: host.put, name: "first-plugin" });
      const second = await prompting([adding("from the second plugin")], { put: host.put, name: "second-plugin" });
      await first.callbacks["session:prompt"]!(prompt);
      await second.callbacks["session:prompt"]!(prompt);
      await first.cleanup();
      await second.cleanup();
      expect([...host.held.values()].sort()).toEqual(["from the first plugin", "from the second plugin"]);
    });

    it("writes the same entry again when one plugin is set up again, as on a reload", async () => {
      const host = entries();
      const prompt = { sessionID: "ses_p", messageID: "msg_a", prompt: "hello" };
      for (let setup = 0; setup < 2; setup++) {
        const { callbacks, cleanup } = await prompting([adding("context")], { put: host.put, name: "reloaded" });
        await callbacks["session:prompt"]!(prompt);
        await cleanup();
      }
      expect([...host.held.entries()]).toEqual([[keyFor("msg_a", "reloaded"), "context"]]);
    });

    it("lets the prompt through when the host refuses the entry, and reports it", async () => {
      const reports = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const put = vi.fn(async () => Promise.reject(new Error("Expected a string matching the RegExp")));
        const { callbacks, cleanup } = await prompting([adding("ctx")], { put });
        await expect(
          callbacks["session:prompt"]!({ sessionID: "ses_p", messageID: "msg_a", prompt: "hello" }),
        ).resolves.toBeUndefined();
        await cleanup();
        expect(put).toHaveBeenCalledOnce();
        expect(reports.mock.calls.map((call) => String(call[0]))).toContainEqual(
          expect.stringMatching(/^hooknostic internal \[prompt\]: .*Expected a string matching/),
        );
      } finally {
        reports.mockRestore();
      }
    });

    it("puts nothing on a build without entries, and reports nothing", async () => {
      const reports = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const { callbacks, cleanup } = await prompting([adding("ctx")]);
        await expect(
          callbacks["session:prompt"]!({ sessionID: "ses_p", messageID: "msg_a", prompt: "hello" }),
        ).resolves.toBeUndefined();
        await cleanup();
        expect(reports).not.toHaveBeenCalled();
      } finally {
        reports.mockRestore();
      }
    });
  });

  describe("the stated shell (ADR-0029)", () => {
    // The sentence as 2.0.20 delivered it for each configuration (.capture/shell-dialects).
    const context = (sessionID: string, shell?: string) => ({
      sessionID,
      agent: "build",
      tools:
        shell === undefined
          ? { read: { description: "Read a file." } }
          : { shell: { description: `Execute a shell command. Commands run on Linux using ${shell}. Quote paths.` } },
    });
    async function listening(
      events: readonly ("tool.before" | "tool.after" | "tool.error" | "model.request.before")[],
    ) {
      const seen: unknown[] = [];
      const callbacks: Record<string, (event: Record<string, unknown>) => Promise<void>> = {};
      const register = async (name: string, fn: (event: Record<string, unknown>) => Promise<void>) => {
        callbacks[name] = fn;
        return { dispose: async () => {} };
      };
      const cleanup = await setupOpenCodeV2(
        definePlugin({
          name: "dialect",
          hooks: events.map((event) =>
            hook(event, {
              id: event,
              run(received) {
                seen.push("tool" in received ? received.tool.shell?.dialect : received.event);
              },
            }),
          ),
        }),
        { capabilities: Object.fromEntries(events.map((event) => [`${event}.observe`, "exact"])) },
        {
          location: { directory: "." },
          session: { hook: register },
          tool: { hook: register },
          event: { async *subscribe() {} },
        },
      );
      const call = (sessionID: string, tool = "shell") =>
        callbacks["execute.before"]!({ tool, sessionID, id: "call", input: { command: "ls" } });
      return { seen, callbacks, call, cleanup };
    }

    it("reaches the tool events of the session it was stated for", async () => {
      const { seen, callbacks, call, cleanup } = await listening(["tool.before", "tool.after"]);
      await call("one");
      await callbacks["context"]!(context("one", "zsh"));
      await callbacks["context"]!(context("two", "cmd"));
      await call("one");
      await call("two");
      await call("three");
      await callbacks["execute.after"]!({
        tool: "shell",
        sessionID: "one",
        id: "call",
        input: { command: "ls" },
        status: "completed",
        result: { content: [] },
      });
      await cleanup();
      expect(seen).toEqual([undefined, "posix", "cmd", undefined, "posix"]);
    });

    it("reaches the session's shell calls from the context payload 2.4.6 delivered", async () => {
      // context-watch-linux-246: the whole callback as a harness-watch run on
      // 2.4.6 captured it, not a constructed sentence.
      const captured = JSON.parse(readFileSync(fixtures + "context-watch-linux-246.input.json", "utf8")).event;
      const { seen, callbacks, call, cleanup } = await listening(["tool.before"]);
      await callbacks["context"]!(captured);
      await call(captured.sessionID);
      await cleanup();
      expect(seen).toEqual(["posix"]);
    });

    it("is replaced by every request, so an unmapped or missing statement leaves no dialect", async () => {
      const { seen, callbacks, call, cleanup } = await listening(["tool.before"]);
      await callbacks["context"]!(context("one", "pwsh"));
      await call("one");
      // tcsh is a real captured answer; a request offering no shell tool states nothing.
      await callbacks["context"]!(context("one", "tcsh"));
      await call("one");
      await callbacks["context"]!(context("one", "pwsh"));
      await callbacks["context"]!(context("one"));
      await call("one");
      await callbacks["context"]!(context("one", "pwsh"));
      await call("one", "read");
      await cleanup();
      expect(seen).toEqual(["powershell", undefined, undefined, undefined]);
    });

    it("reaches a view that a rewrite creates", async () => {
      // The call arrives with an input that has no shell view, so the decoder
      // has nothing to attach the dialect to; dispatch must still know it when
      // a hook's rewrite produces the first view.
      const seen: unknown[] = [];
      const callbacks: Record<string, (event: Record<string, unknown>) => Promise<void>> = {};
      const register = async (name: string, fn: (event: Record<string, unknown>) => Promise<void>) => {
        callbacks[name] = fn;
        return { dispose: async () => {} };
      };
      const cleanup = await setupOpenCodeV2(
        definePlugin({
          name: "late-view",
          hooks: [
            hook("tool.before", {
              id: "fill",
              capabilities: { "tool.before.input.replace": "required" },
              run(event) {
                seen.push(event.tool.shell?.dialect);
                return replaceInput({ command: "ls" });
              },
            }),
            hook("tool.before", {
              id: "read",
              run(event) {
                seen.push(event.tool.shell?.dialect);
              },
            }),
          ],
        }),
        { capabilities: { "tool.before.observe": "exact", "tool.before.input.replace": "exact" } },
        {
          location: { directory: "." },
          session: { hook: register },
          tool: { hook: register },
          event: { async *subscribe() {} },
        },
      );
      await callbacks["context"]!(context("one", "zsh"));
      await callbacks["execute.before"]!({ tool: "shell", sessionID: "one", id: "call", input: { script: "ls" } });
      await cleanup();
      expect(seen).toEqual([undefined, "posix"]);
    });

    it("fails open, and to unknown, when the request's tools cannot be read", async () => {
      // The listener sits in the host's model-request path: throwing there would
      // fail the request over a dialect, and keeping the old one would be stale.
      const { seen, callbacks, call, cleanup } = await listening(["tool.before"]);
      await callbacks["context"]!(context("one", "zsh"));
      const unreadable = {
        sessionID: "one",
        get tools(): unknown {
          throw new Error("live object went away");
        },
      };
      await expect(callbacks["context"]!(unreadable)).resolves.toBeUndefined();
      await call("one");
      await cleanup();
      expect(seen).toEqual([undefined]);
    });

    it("keeps a bounded number of sessions, forgetting the one stated longest ago", async () => {
      const { seen, callbacks, call, cleanup } = await listening(["tool.before"]);
      await callbacks["context"]!(context("first", "zsh"));
      await callbacks["context"]!(context("second", "zsh"));
      for (let index = 0; index < 255; index += 1) await callbacks["context"]!(context(`filler-${index}`, "bash"));
      await call("first");
      await call("second");
      await cleanup();
      expect(seen).toEqual([undefined, "posix"]);
    });

    it("counts a session from its latest statement, so one still making requests is not the one forgotten", async () => {
      // Every model request restates the shell, and that is what makes the
      // bound safe: only a session silent for 256 others' statements loses its
      // dialect, never one in the middle of a turn.
      const { seen, callbacks, call, cleanup } = await listening(["tool.before"]);
      await callbacks["context"]!(context("busy", "zsh"));
      await callbacks["context"]!(context("idle", "zsh"));
      await callbacks["context"]!(context("busy", "zsh"));
      for (let index = 0; index < 255; index += 1) await callbacks["context"]!(context(`filler-${index}`, "bash"));
      await call("busy");
      await call("idle");
      await cleanup();
      expect(seen).toEqual(["posix", undefined]);
    });

    it("listens without dispatching when no hook asked for model requests", async () => {
      const tools = await listening(["tool.error"]);
      expect(Object.keys(tools.callbacks).sort()).toEqual(["context", "execute.after"]);
      await tools.callbacks["context"]!(context("one", "zsh"));
      expect(tools.seen).toEqual([]);
      await tools.cleanup();
      // With a model-request hook the same callback also dispatches, once.
      const both = await listening(["tool.before", "model.request.before"]);
      expect(Object.keys(both.callbacks).sort()).toEqual([
        "compaction",
        "context",
        "execute.before",
        "generate",
        "title",
      ]);
      await both.callbacks["context"]!(context("one", "zsh"));
      await both.call("one");
      expect(both.seen).toEqual(["model.request.before", "posix"]);
      await both.cleanup();
      // And a plugin with neither registers no context listener at all.
      const neither = await listening([]);
      expect(Object.keys(neither.callbacks)).toEqual([]);
      await neither.cleanup();
    });

    it("gives the shell view the stated dialect, and never makes a view to carry one", () => {
      const reported = { shellDialect: "cmd" } as const;
      expect(classifyOpenCodeV2Tool("shell", { command: "dir" }, reported).shell).toEqual({
        command: "dir",
        commandKey: "command",
        cwdKey: "workdir",
        dialect: "cmd",
      });
      expect(classifyOpenCodeV2Tool("shell", { command: 42 }, reported).shell).toBeUndefined();
      for (const name of ["Shell", "read", "execute", "bash"])
        expect(classifyOpenCodeV2Tool(name, { command: "dir" }, reported), name).toEqual(
          classifyOpenCodeV2Tool(name, { command: "dir" }),
        );
    });
  });
  it("keeps unknown and Code Mode tools raw without guessing an MCP identity", () => {
    const input = { code: "return tools.example.echo({})" };
    for (const name of ["execute", "skill", "constructor", "example_echo", "READ"])
      expect(classifyOpenCodeV2Tool(name, input)).toEqual({ kind: "other", nativeName: name, input });
    expect(classifyOpenCodeV2Tool("execute", input).input).toBe(input);
  });
  describe("tool.cwd (ADR-0045)", () => {
    const WINDOWS = "C:\\Users\\user\\project";
    const POSIX = "/home/user/project";
    const at = (workdir: unknown, eventDirectory?: string, name = "shell") =>
      classifyOpenCodeV2Tool(
        name,
        { command: "dir", workdir },
        eventDirectory === undefined ? undefined : { eventDirectory },
        true,
      ).cwd;

    it("takes a workdir fully qualified by the convention of the machine OpenCode runs on", () => {
      // The event's own directory shows that machine's convention.
      for (const qualified of ["C:\\Users\\user\\project\\working directory", "d:/work"])
        expect(at(qualified, WINDOWS), `windows ${qualified}`).toBe(qualified);
      for (const ambiguous of [
        // UNC: no command has been observed running in the share it names.
        "\\\\server\\share\\dir",
        "//server/share",
        "/work", // from the root of the current drive
        "\\work",
        "C:relative", // drive-relative
        "\\\\server", // UNC without a share
        "//server",
        "\\\\?\\C:\\work", // device paths
        "\\\\.\\pipe\\x",
        ".",
        "sub",
        "..\\up",
        "",
        42,
        undefined,
      ])
        expect(at(ambiguous, WINDOWS), `windows ${String(ambiguous)}`).toBeUndefined();
      for (const qualified of ["/home/user/p", "/"]) expect(at(qualified, POSIX), `posix ${qualified}`).toBe(qualified);
      for (const relative of ["C:/work", "C:\\work", "\\\\server\\share", "sub", "./x", ""])
        expect(at(relative, POSIX), `posix ${relative}`).toBeUndefined();
      // No directory, or one of no known convention: nothing is established.
      for (const directory of [undefined, "relative\\dir", "\\\\server\\share\\project"])
        expect(at("C:\\work", directory), String(directory)).toBeUndefined();
      // A UNC directory written with slashes is not a POSIX root: /work there would need a drive.
      for (const directory of ["//server/share/project", "/\\server\\share"])
        expect(at("/work", directory), directory).toBeUndefined();
      // Only the shell tool: a file tool's path is a target, not where it runs.
      expect(at("C:\\work", WINDOWS, "read")).toBeUndefined();
      // And only where the target's range rates it.
      expect(
        classifyOpenCodeV2Tool("shell", { command: "dir", workdir: "C:\\w" }, { eventDirectory: WINDOWS }, false).cwd,
      ).toBeUndefined();
    });

    it("rates it on the profiles with a capture of one, and not on >=2.0.29 <2.2.0", () => {
      const fieldsAt = (version: string) =>
        adapter.capabilities({ ...target, version }).fields ?? ({} as Record<string, { level: string } | undefined>);
      const IDS = ["tool.before.tool.cwd", "tool.after.tool.cwd"] as const;
      for (const version of [">=2.0.17 <2.0.29", "2.0.17", ">=2.2.0 <3", "2.4.5"])
        for (const id of IDS) expect(fieldsAt(version)[id]?.level, `${id} at ${version}`).toBe("exact");
      for (const version of [">=2.0.29 <2.2.0", "2.1.0", opencodeV2Harness.recommendedRange])
        for (const id of IDS) expect(fieldsAt(version)[id], `${id} at ${version}`).toBeUndefined();
      for (const id of ["tool.error.tool.cwd", "permission.request.tool.cwd"] as const)
        expect(fieldsAt(">=2.2.0 <3")[id], id).toBeUndefined();
    });

    it("decodes the captured workdir calls to their tool.cwd canonicals where the range rates it", async () => {
      for (const name of ["tool-shell-workdir-before", "tool-shell-workdir-after", "tool-shell-cwd-renamed-before"]) {
        const raw = JSON.parse(readFileSync(`${fixtures}${name}.input.json`, "utf8"));
        const canonical = JSON.parse(readFileSync(`${fixtures}tool-cwd/${name}.canonical.json`, "utf8"));
        const original = structuredClone(raw);
        const decoded = decodeOpenCodeV2(
          raw,
          { targetId: target.id, harnessVersion: opencodeV2Harness.referenceVersion },
          {},
          { toolCwd: true },
        );
        expect(decoded, name).toEqual({ ...canonical, raw });
        expect(decoded.raw, name).toEqual(original);
        // Through the adapter, by the target's range.
        for (const [range, expected] of [
          ["2.0.17", canonical.tool.cwd],
          [">=2.2.0 <3", canonical.tool.cwd],
          [opencodeV2Harness.recommendedRange, undefined],
          [">=2.0.29 <2.2.0", undefined],
        ] as const) {
          const event = (await adapter.runtime.decode(structuredClone(raw), {
            targetId: target.id,
            targetRange: range,
          })) as {
            tool: { cwd?: string };
          };
          expect(event.tool.cwd, `${name} for ${range}`).toBe(expected);
        }
      }
    });

    it("builds a shim that sets tool.cwd only for a range that rates it", () => {
      const entry = (targetRange: string) =>
        opencodeV2ShimEntrySource({
          entryImportPath: "./hooks.ts",
          capabilities: {},
          minimumCapabilityLevel: "exact",
          policy: { onHookError: "continue", timeoutMs: 10_000, contextCharLimit: 10_000, notifyCharLimit: 1_000 },
          targetRange,
        });
      expect(entry(">=2.2.0 <3")).toContain('"toolCwd":true');
      expect(entry(opencodeV2Harness.recommendedRange)).not.toContain("toolCwd");
    });

    it("leaves it off a tool.error, whose call may not have run", () => {
      const input = JSON.parse(readFileSync(fixtures + "tool-shell-workdir-after.input.json", "utf8")) as {
        event: Record<string, unknown>;
      };
      const failed = { ...input, event: { ...input.event, status: "error", error: { message: "denied" } } };
      const decoded = decodeOpenCodeV2(failed, { targetId: target.id }, {}, { toolCwd: true });
      expect(decoded.event).toBe("tool.error");
      expect((decoded as { tool: { cwd?: string } }).tool.cwd).toBeUndefined();
      // The shell view still reports the input's workdir, as before.
      expect((decoded as { tool: { shell?: { cwd?: string } } }).tool.shell?.cwd).toBeDefined();
    });
  });
  for (const file of readdirSync(fixtures).filter((name) => name.endsWith(".input.json"))) {
    it(file, () => {
      const raw = JSON.parse(readFileSync(fixtures + file, "utf8"));
      const canonical = JSON.parse(readFileSync(fixtures + file.replace(".input.", ".canonical."), "utf8"));
      // What the shim learned beside the callback, if the case needs any (ADR-0027).
      const enrichment = existsSync(fixtures + file.replace(".input.", ".enrichment."))
        ? JSON.parse(readFileSync(fixtures + file.replace(".input.", ".enrichment."), "utf8"))
        : {};
      const original = structuredClone(raw);
      const decoded = decodeOpenCodeV2(
        raw,
        { targetId: target.id, harnessVersion: opencodeV2Harness.referenceVersion },
        enrichment,
      );
      expect(decoded).toEqual({ ...canonical, raw });
      expect(decoded.raw).toBe(raw);
      expect(decoded.raw).toEqual(original);
    });
  }
  describe("turn.stop posting", () => {
    const bus = (name: string) => JSON.parse(readFileSync(fixtures + name, "utf8")).event as Record<string, unknown>;
    const withSession = (event: Record<string, unknown>, sessionID: string) => ({
      ...event,
      data: { ...(event.data as object), sessionID },
    });
    const succeeded = bus("execution-succeeded.input.json");
    const top = (succeeded.data as { sessionID: string }).sessionID;
    const childCreated = bus("session-created-child.input.json");
    const child = (childCreated.data as { sessionID: string }).sessionID;
    const directory = (childCreated.data as { location: { directory: string } }).location.directory;
    // A top-level creation in the captured location: the child's envelope without its parent.
    const created = (sessionID: string, location = directory) => {
      const { parentID: _parent, ...data } = childCreated.data as Record<string, unknown>;
      return {
        ...childCreated,
        location: { directory: location },
        data: { ...data, sessionID, location: { directory: location } },
      };
    };
    const capabilities = {
      "turn.stop.observe": "approximate",
      "turn.stop.prevent": "approximate",
      "turn.stop.notify": "approximate",
      "session.start.observe": "approximate",
    } as const;
    const context = (
      events: Record<string, unknown>[],
      synthetic: (input: unknown) => unknown,
      prompts: Record<string, (event: Record<string, unknown>) => Promise<void>> = {},
    ) => ({
      location: { directory },
      session: {
        hook: async (name: string, callback: (event: Record<string, unknown>) => Promise<void>) => {
          prompts[name] = callback;
          return { dispose: async () => {} };
        },
        synthetic,
      },
      tool: { hook: vi.fn() },
      event: {
        async *subscribe() {
          yield* events;
        },
      },
    });
    const stopping = definePlugin({
      name: "stop",
      hooks: [
        hook("turn.stop", {
          id: "notice",
          capabilities: { "turn.stop.notify": "required" },
          run: () => notify("notice"),
        }),
        hook("turn.stop", {
          id: "prevent",
          capabilities: { "turn.stop.prevent": "required" },
          run: () => preventStop("keep working"),
        }),
      ],
    });

    it("admits notices before the prevention, only after a succeeded top-level execution", async () => {
      const posts: unknown[] = [];
      const cleanup = await setupOpenCodeV2(
        stopping,
        { capabilities },
        context(
          [
            created(top),
            childCreated,
            withSession(succeeded, child),
            withSession(bus("execution-interrupted-user.input.json"), top),
            withSession(bus("execution-failed.input.json"), top),
            succeeded,
          ],
          async (input) => {
            posts.push(input);
          },
        ),
      );
      await vi.waitFor(() => expect(posts).toHaveLength(2));
      await new Promise((resolve) => setTimeout(resolve, 20));
      await cleanup();
      expect(posts).toEqual([
        { sessionID: top, text: "notice", resume: false },
        { sessionID: top, text: "keep working", resume: true },
      ]);
    });

    it("still prevents when the notice before it fails to post", async () => {
      const synthetic = vi.fn().mockRejectedValueOnce(new Error("server gone")).mockResolvedValue(undefined);
      const cleanup = await setupOpenCodeV2(stopping, { capabilities }, context([created(top), succeeded], synthetic));
      await vi.waitFor(() => expect(synthetic).toHaveBeenCalledTimes(2));
      await cleanup();
      expect(synthetic).toHaveBeenLastCalledWith({ sessionID: top, text: "keep working", resume: true });
    });

    it("does not hold another session's events behind a running turn.stop hook", async () => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const seen: string[] = [];
      const cleanup = await setupOpenCodeV2(
        definePlugin({
          name: "slow",
          hooks: [
            hook("turn.stop", {
              id: "slow",
              async run(event) {
                seen.push(`stop:${event.session.id}`);
                await gate;
              },
            }),
            hook("session.start", {
              id: "start",
              run(event) {
                seen.push(`start:${event.session.id}`);
              },
            }),
          ],
        }),
        { capabilities },
        context([created(top), succeeded, childCreated], vi.fn()),
      );
      await vi.waitFor(() => expect(seen).toEqual([`start:${top}`, `stop:${top}`, `start:${child}`]));
      release();
      await cleanup();
    });

    it("ignores sessions created in another location, or never seen here", async () => {
      const posts: unknown[] = [];
      const cleanup = await setupOpenCodeV2(
        stopping,
        { capabilities },
        context(
          [
            created("ses_foreign", directory + "-elsewhere"),
            withSession(succeeded, "ses_foreign"),
            withSession(succeeded, "ses_unseen"),
          ],
          async (input) => {
            posts.push(input);
          },
        ),
      );
      await new Promise((resolve) => setTimeout(resolve, 20));
      await cleanup();
      expect(posts).toEqual([]);
    });

    it("treats a session prompted through this instance as its own", async () => {
      const posts: unknown[] = [];
      const prompts: Record<string, (event: Record<string, unknown>) => Promise<void>> = {};
      let open!: () => void;
      const gate = new Promise<void>((resolve) => (open = resolve));
      const cleanup = await setupOpenCodeV2(
        stopping,
        { capabilities },
        {
          ...context(
            [],
            async (input) => {
              posts.push(input);
            },
            prompts,
          ),
          event: {
            async *subscribe() {
              await gate;
              yield withSession(succeeded, "ses_prompted");
            },
          },
        },
      );
      await prompts["prompt"]!({ sessionID: "ses_prompted", prompt: { text: "hi" } });
      open();
      await vi.waitFor(() => expect(posts).toHaveLength(2));
      await cleanup();
    });
  });
  it("disposes registrations and does not register hooks scoped to another target", async () => {
    const registered: string[] = [],
      disposed: string[] = [];
    const register = async (name: string) => {
      registered.push(name);
      return {
        dispose: async () => {
          disposed.push(name);
        },
      };
    };
    const plugin = definePlugin({
      name: "cleanup",
      hooks: [
        hook("prompt.before", { id: "own", run() {} }),
        hook("tool.before", { id: "other", targets: { exclude: [target.id] }, run() {} }),
      ],
    });
    const cleanup = await setupOpenCodeV2(
      plugin,
      { targetId: target.id, capabilities: { "prompt.before.observe": "exact" } },
      {
        location: { directory: "." },
        session: { hook: register },
        tool: { hook: register },
        event: {
          async *subscribe() {
            yield {};
          },
        },
      },
    );
    expect(registered).toEqual(["prompt"]);
    await cleanup();
    expect(disposed).toEqual(["prompt"]);
  });
});

describe("v2 turn.stop fields (ADR-0027)", () => {
  // One captured 2.0.18 session in capture order (.capture/opencode-v2 observe):
  // the prompt hook, then the subscription's execution, step and text events.
  const sequence = readFileSync(fixtures + "turn-fields/events.jsonl", "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { hook: string; directory: string; event: Record<string, unknown> });
  const prompt = sequence.find((row) => row.hook === "prompt")!.event;

  async function replay(
    rows: typeof sequence,
    fields?: ("lastMessage" | "correlation.turnId")[],
    options: { blockPrompt?: boolean } = {},
  ) {
    const seen: { lastMessage?: string; turnId?: string }[] = [];
    const callbacks: Record<string, (event: Record<string, unknown>) => Promise<void>> = {};
    const plugin = definePlugin({
      name: "fields",
      hooks: [
        hook("turn.stop", {
          id: "summarize",
          ...(fields ? { fields } : {}),
          run(event) {
            seen.push({
              ...(event.lastMessage !== undefined ? { lastMessage: event.lastMessage } : {}),
              ...(event.correlation.turnId !== undefined ? { turnId: event.correlation.turnId } : {}),
            });
          },
        }),
        ...(options.blockPrompt
          ? [
              hook("prompt.before", {
                id: "deny",
                capabilities: { block: "required" },
                run: () => block("no"),
              }),
            ]
          : []),
      ],
    });
    const cleanup = await setupOpenCodeV2(
      plugin,
      {
        capabilities: {
          "turn.stop.observe": "approximate",
          "prompt.before.observe": "exact",
          "prompt.before.block": "exact",
        },
      },
      {
        location: { directory: sequence[0]!.directory },
        session: {
          hook: async (name, callback) => {
            callbacks[name] = callback;
            return { dispose: async () => {} };
          },
        },
        tool: { hook: vi.fn() },
        event: {
          async *subscribe() {
            for (const row of rows) {
              if (row.hook === "prompt") await callbacks["prompt"]!(structuredClone(row.event)).catch(() => undefined);
              else yield structuredClone(row.event);
            }
          },
        },
      },
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    await cleanup();
    return seen;
  }

  it("reports the execution's last message and the prompt that started it", async () => {
    expect(await replay(sequence, ["lastMessage", "correlation.turnId"])).toEqual([
      { lastMessage: "playback complete", turnId: prompt["messageID"] as string },
    ]);
  });

  it("keeps the buffered execution out of event.raw", async () => {
    const raws: unknown[] = [];
    const callbacks: Record<string, (event: Record<string, unknown>) => Promise<void>> = {};
    const directory = sequence[0]!.directory;
    const cleanup = await setupOpenCodeV2(
      definePlugin({
        name: "raw",
        hooks: [
          hook("turn.stop", {
            id: "declares",
            fields: ["lastMessage", "correlation.turnId"],
            run: (e) => void raws.push(e.raw),
          }),
          hook("turn.stop", { id: "silent", run: (e) => void raws.push(e.raw) }),
        ],
      }),
      { capabilities: { "turn.stop.observe": "approximate" } },
      {
        location: { directory },
        session: { hook: async (name, callback) => ((callbacks[name] = callback), { dispose: async () => {} }) },
        tool: { hook: vi.fn() },
        event: {
          async *subscribe() {
            for (const row of sequence) {
              if (row.hook === "prompt") await callbacks["prompt"]!(structuredClone(row.event));
              else yield structuredClone(row.event);
            }
          },
        },
      },
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    await cleanup();
    const completion = sequence.find((row) => row.event["type"] === "session.execution.succeeded")!;
    const received = { hook: "event", directory, event: completion.event };
    expect(raws).toEqual([received, received]);
    expect(JSON.stringify(raws)).not.toContain("playback complete");
  });

  it("never hands a prompt admitted during an execution to a later one", async () => {
    // A prompt steered into (or queued behind) a running execution, then a
    // synthetic continuation, which runs no prompt hook: the continuation must
    // not report the steered prompt's id.
    const started = sequence.find((row) => row.event["type"] === "session.execution.started")!;
    const succeeded = sequence.find((row) => row.event["type"] === "session.execution.succeeded")!;
    const steered = {
      ...sequence.find((row) => row.hook === "prompt")!,
      event: { ...prompt, messageID: "msg_steered" },
    };
    const rows = [...sequence.slice(0, sequence.indexOf(succeeded)), steered, succeeded, started, succeeded];
    expect(await replay(rows, ["correlation.turnId"])).toEqual([{ turnId: prompt["messageID"] as string }, {}]);
  });

  it("buffers nothing no hook declared", async () => {
    expect(await replay(sequence)).toEqual([{}]);
    expect(await replay(sequence, ["correlation.turnId"])).toEqual([{ turnId: prompt["messageID"] as string }]);
  });

  it("never hands a blocked prompt's id to a later execution", async () => {
    // A blocked prompt starts no execution, so whatever execution follows (here
    // the captured one, replayed regardless) was started by something else.
    expect(await replay(sequence, ["lastMessage", "correlation.turnId"], { blockPrompt: true })).toEqual([
      { lastMessage: "playback complete" },
    ]);
  });

  it("decodes only the last assistant message's segments, however the envelope was filled", () => {
    const input = JSON.parse(readFileSync(fixtures + "execution-succeeded-with-turn.input.json", "utf8"));
    const { execution } = JSON.parse(readFileSync(fixtures + "execution-succeeded-with-turn.enrichment.json", "utf8"));
    execution.text.unshift({ assistantMessageID: "msg_earlier", ordinal: 0, text: "an earlier step" });
    expect(decodeOpenCodeV2(input, { targetId: target.id }, { execution })).toMatchObject({
      lastMessage: "playback complete",
    });
    execution.text = [];
    expect(decodeOpenCodeV2(input, { targetId: target.id }, { execution })).not.toHaveProperty("lastMessage");
  });

  it("reports only the last assistant message's text, in ordinal order", async () => {
    const texts = sequence.filter((row) => row.event["type"] === "session.text.ended");
    const at = (row: (typeof sequence)[number], data: Record<string, unknown>) => ({
      ...row,
      event: { ...row.event, data: { ...(row.event["data"] as object), ...data } },
    });
    const earlier = at(texts[0]!, { assistantMessageID: "msg_earlier", text: "thinking out loud" });
    const second = at(texts[0]!, { ordinal: 1, text: "second part" });
    const index = sequence.indexOf(texts[0]!);
    const rows = [...sequence.slice(0, index), earlier, second, ...sequence.slice(index)];
    expect(await replay(rows, ["lastMessage"])).toEqual([{ lastMessage: "playback complete\nsecond part" }]);
  });
});

describe("v2 agent.stop from a child's completion (#231)", () => {
  // Captured `subagent` drives, prompts and session events in capture order
  // (.capture/opencode-v2 promote-audits.mjs subagent-stop): one build running
  // the child in the foreground, one running it in the background.
  type Row = { hook: string; directory: string; event: Record<string, unknown> };
  const data = (row: Row) => (row.event["data"] ?? {}) as Record<string, unknown>;
  const sequences = readdirSync(fixtures + "subagent-stop").map((file) => {
    const rows = readFileSync(fixtures + "subagent-stop/" + file, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Row);
    const created = rows.find((row) => row.event["type"] === "session.created" && data(row)["parentID"])!;
    const background = rows.some(
      (row) =>
        row.event["type"] === "session.inbox.enqueued" &&
        JSON.stringify(data(row)["item"]).includes('"source":"subagent"'),
    );
    return {
      file,
      rows,
      background,
      child: data(created)["sessionID"] as string,
      parent: data(created)["parentID"] as string,
      agent: data(created)["agent"] as string,
    };
  });
  const childText = "hooknostic-child-result";
  type Seen = {
    event: string;
    session: string | undefined;
    agentId?: string;
    agentType?: string;
    correlationAgentId?: string;
    parentAgentId?: string;
    lastMessage?: string;
  };
  const record =
    (seen: Seen[]) =>
    (event: {
      event: string;
      session: { id?: string };
      correlation: { agentId?: string; parentAgentId?: string };
      agent?: { id?: string; type?: string };
      lastMessage?: string;
    }) =>
      void seen.push({
        event: event.event,
        session: event.session.id,
        ...(event.agent?.id !== undefined ? { agentId: event.agent.id } : {}),
        ...(event.agent?.type !== undefined ? { agentType: event.agent.type } : {}),
        ...(event.correlation.agentId !== undefined ? { correlationAgentId: event.correlation.agentId } : {}),
        ...(event.correlation.parentAgentId !== undefined ? { parentAgentId: event.correlation.parentAgentId } : {}),
        ...(event.lastMessage !== undefined ? { lastMessage: event.lastMessage } : {}),
      });
  const capabilities = {
    "session.start.observe": "approximate",
    "turn.stop.observe": "approximate",
    "turn.stop.prevent": "approximate",
    "turn.stop.notify": "approximate",
    "agent.stop.observe": "approximate",
    "agent.start.observe": "approximate",
  } as const;

  async function replay(
    rows: Row[],
    hooks: Parameters<typeof definePlugin>[0]["hooks"],
    options: {
      capabilities?: Record<string, string>;
      synthetic?: (input: unknown) => unknown;
      get?: (input: { sessionID: string }) => unknown;
      settleMs?: number;
      onCleanup?: () => void;
    } = {},
  ): Promise<{ cleanupMs: number }> {
    const callbacks: Record<string, (event: Record<string, unknown>) => Promise<void>> = {};
    let done = false;
    const cleanup = await setupOpenCodeV2(
      definePlugin({ name: "agent-stop", hooks }),
      { capabilities: (options.capabilities ?? capabilities) as Record<string, "approximate"> },
      {
        location: { directory: rows[0]!.directory },
        session: {
          hook: async (name, callback) => {
            callbacks[name] = callback;
            return { dispose: async () => {} };
          },
          synthetic: options.synthetic ?? (() => undefined),
          ...(options.get ? { get: options.get } : {}),
        },
        tool: { hook: vi.fn() },
        event: {
          async *subscribe() {
            for (const row of rows) {
              if (row.hook === "prompt") await callbacks["prompt"]?.(structuredClone(row.event));
              else yield structuredClone(row.event);
            }
            done = true;
          },
        },
      },
    );
    await vi.waitFor(() => expect(done).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, options.settleMs ?? 50));
    options.onCleanup?.();
    const begin = Date.now();
    await cleanup();
    return { cleanupMs: Date.now() - begin };
  }

  it("has a foreground and a background capture", () => {
    expect(sequences.map((sequence) => sequence.background).sort()).toEqual([false, true]);
  });

  describe.each(sequences)("$file", ({ rows, child, parent, agent }) => {
    it("U2: reports the child's turn.stop, then its agent.stop under the parent", async () => {
      const seen: Seen[] = [];
      await replay(rows, [
        hook("session.start", { id: "start", run: record(seen) }),
        hook("turn.stop", { id: "stop", run: record(seen) }),
        hook("agent.stop", { id: "agent", run: record(seen) }),
      ]);
      // The child's own turn.stop names its agent ids, as on Copilot (#232);
      // the parent's names none.
      expect(seen).toEqual([
        { event: "session.start", session: child },
        { event: "turn.stop", session: child, correlationAgentId: child, parentAgentId: parent },
        {
          event: "agent.stop",
          session: parent,
          agentId: child,
          agentType: agent,
          correlationAgentId: child,
          parentAgentId: parent,
        },
        { event: "turn.stop", session: parent },
      ]);
      // An agent.stop hook alone subscribes too.
      const alone: Seen[] = [];
      await replay(rows, [hook("agent.stop", { id: "agent", run: record(alone) })]);
      expect(alone.map(({ event, session, agentId }) => ({ event, session, agentId }))).toEqual([
        { event: "agent.stop", session: parent, agentId: child },
      ]);
    });

    it("U3: reports the child's last message only when an agent.stop hook declares it", async () => {
      const undeclared: Seen[] = [];
      await replay(rows, [hook("agent.stop", { id: "agent", run: record(undeclared) })]);
      expect(undeclared).toEqual([expect.not.objectContaining({ lastMessage: expect.anything() })]);
      const declared: Seen[] = [];
      await replay(rows, [hook("agent.stop", { id: "agent", fields: ["lastMessage"], run: record(declared) })]);
      expect(declared).toEqual([expect.objectContaining({ event: "agent.stop", lastMessage: childText })]);
    });

    it("U4: posts nothing for agent.stop, even with prevention and notices rated", async () => {
      const posts: unknown[] = [];
      const seen: Seen[] = [];
      await replay(
        rows,
        [
          hook("agent.stop", {
            id: "notice",
            capabilities: { "agent.stop.notify": "required" },
            run: () => notify("notice"),
          }),
          hook("agent.stop", {
            id: "prevent",
            capabilities: { "agent.stop.prevent": "required" },
            run(event) {
              record(seen)(event);
              return preventStop("keep working");
            },
          }),
        ],
        {
          capabilities: { ...capabilities, "agent.stop.prevent": "approximate", "agent.stop.notify": "approximate" },
          synthetic: (input) => void posts.push(input),
        },
      );
      expect(seen.map((entry) => entry.event)).toEqual(["agent.stop"]);
      expect(posts).toEqual([]);
    });

    it("U5: keeps the child's own turn.stop, with the same text its agent.stop reports", async () => {
      const seen: Seen[] = [];
      await replay(rows, [
        hook("turn.stop", { id: "stop", fields: ["lastMessage"], run: record(seen) }),
        hook("agent.stop", { id: "agent", fields: ["lastMessage"], run: record(seen) }),
      ]);
      expect(seen.map(({ event, session, lastMessage }) => ({ event, session, lastMessage }))).toEqual([
        { event: "turn.stop", session: child, lastMessage: childText },
        { event: "agent.stop", session: parent, lastMessage: childText },
        { event: "turn.stop", session: parent, lastMessage: expect.any(String) },
      ]);
    });

    it("U6: reports a child that failed before any text, and not one that was interrupted", async () => {
      // Constructed from the captured sequence: the child's text events are
      // dropped and its completion becomes a failure or an interruption.
      const ended = (type: string) =>
        rows
          .filter((row) => !(data(row)["sessionID"] === child && String(row.event["type"]).startsWith("session.text.")))
          .map((row) =>
            data(row)["sessionID"] === child && row.event["type"] === "session.execution.succeeded"
              ? { ...row, event: { ...row.event, type } }
              : row,
          );
      const failed: Seen[] = [];
      await replay(ended("session.execution.failed"), [
        hook("agent.stop", { id: "agent", fields: ["lastMessage"], run: record(failed) }),
      ]);
      expect(failed).toEqual([
        {
          event: "agent.stop",
          session: parent,
          agentId: child,
          agentType: agent,
          correlationAgentId: child,
          parentAgentId: parent,
        },
      ]);
      const interrupted: Seen[] = [];
      await replay(ended("session.execution.interrupted"), [
        hook("turn.stop", { id: "stop", run: record(interrupted) }),
        hook("agent.stop", { id: "agent", run: record(interrupted) }),
      ]);
      expect(interrupted.map(({ event, session }) => ({ event, session }))).toEqual([
        { event: "turn.stop", session: child },
        { event: "turn.stop", session: parent },
      ]);
    });

    const started = {
      event: "agent.start",
      session: parent,
      agentId: child,
      agentType: agent,
      correlationAgentId: child,
      parentAgentId: parent,
    };
    const childStop = { event: "turn.stop", session: child, correlationAgentId: child, parentAgentId: parent };
    const agentStop = {
      event: "agent.stop",
      session: parent,
      agentId: child,
      agentType: agent,
      correlationAgentId: child,
      parentAgentId: parent,
    };
    const everyHook = (seen: Seen[]) => [
      hook("agent.start", { id: "agent-start", run: record(seen) }),
      hook("session.start", { id: "start", run: record(seen) }),
      hook("turn.stop", { id: "stop", run: record(seen) }),
      hook("agent.stop", { id: "agent", run: record(seen) }),
    ];

    it("U7: reports the child's creation as one agent.start under the parent, before its session.start", async () => {
      const seen: Seen[] = [];
      await replay(rows, everyHook(seen));
      expect(seen).toEqual([
        started,
        { event: "session.start", session: child },
        childStop,
        agentStop,
        { event: "turn.stop", session: parent },
      ]);
      // An agent.start hook alone subscribes too.
      const alone: Seen[] = [];
      await replay(rows, [hook("agent.start", { id: "agent-start", run: record(alone) })]);
      expect(alone).toEqual([started]);
    });

    // A child whose session.created never reached this instance, as after a
    // plugin reload, or for a child created through the API before lazy setup:
    // only its prompt, and a session.get lookup, can link it to its parent.
    const unseen = rows.filter((row) => !(row.event["type"] === "session.created" && data(row)["sessionID"] === child));
    const parentPrompt = rows.find((row) => row.hook === "prompt" && row.event["sessionID"] === parent)!;
    // The captured shape of session.get's result for a child (.capture/opencode-v2 README, #232).
    const stored = (sessionID: string, directory = rows[0]!.directory) => ({
      id: sessionID,
      location: { directory },
      ...(sessionID === child ? { parentID: parent, agent, title: "Offline child result capture" } : {}),
    });
    // What a child this instance never saw created dispatches without a link:
    // its own turn.stop, with no agent ids, and no agent.stop. The two
    // sessions' stops are not ordered with each other while a lookup waits.
    const today = [
      { event: "turn.stop", session: child },
      { event: "turn.stop", session: parent },
    ];
    const asToday = (seen: Seen[]) => {
      expect(seen).toHaveLength(today.length);
      expect(seen).toEqual(expect.arrayContaining(today));
    };

    it.each([
      ["already settled", 0],
      ["still pending", 30],
    ])(
      "U8: recovers a child it never saw created from session.get at its prompt, the lookup %s",
      async (_, delayMs) => {
        const calls: string[] = [];
        const seen: Seen[] = [];
        // A second prompt to the parent: each session is looked up once.
        await replay([...unseen, parentPrompt], everyHook(seen), {
          get: async ({ sessionID }) => {
            calls.push(sessionID);
            if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
            return stored(sessionID);
          },
          settleMs: 50 + delayMs,
        });
        // No agent.start and no session.start: the child's creation was not seen.
        // Ordered within each session only: while the lookup is pending, the
        // parent's stop is not held behind the child's.
        expect(seen.filter((entry) => entry.session !== parent || entry.event !== "turn.stop")).toEqual([
          childStop,
          agentStop,
        ]);
        expect(seen.filter((entry) => entry.session === parent && entry.event === "turn.stop")).toEqual([
          { event: "turn.stop", session: parent },
        ]);
        expect(calls.sort()).toEqual([child, parent].sort());
      },
    );

    type Get = (input: { sessionID: string }) => unknown;
    const failing: [string, Get | undefined][] = [
      [
        "throws",
        () => {
          throw new Error("boom");
        },
      ],
      [
        "rejects as not found",
        async () => {
          throw Object.assign(new Error(""), { name: "Session.NotFoundError" });
        },
      ],
      // Rejecting while the child's completion waits for it.
      [
        "rejects after the completion arrived",
        async () => {
          await new Promise((resolve) => setTimeout(resolve, 30));
          throw new Error("server gone");
        },
      ],
      ["returns no record", async () => ({})],
      ["is absent", undefined],
    ];
    it.each(failing)("U9: leaves the child as before when session.get %s, and reports nothing", async (_, get) => {
      const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
      try {
        const seen: Seen[] = [];
        await replay(unseen, everyHook(seen), { ...(get ? { get } : {}), settleMs: 100 });
        asToday(seen);
        expect(errors).not.toHaveBeenCalled();
      } finally {
        errors.mockRestore();
      }
    });

    it("U9: waits at most 2 s for a lookup that never settles, and only in the child's own queue", async () => {
      const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
      try {
        const at: { event: string; session: string | undefined; ms: number }[] = [];
        const begin = Date.now();
        const timed = (event: { event: string; session: { id?: string } }) =>
          void at.push({ event: event.event, session: event.session.id, ms: Date.now() - begin });
        await replay(
          unseen,
          [hook("turn.stop", { id: "stop", run: timed }), hook("agent.stop", { id: "agent", run: timed })],
          {
            get: ({ sessionID }) => (sessionID === child ? new Promise(() => undefined) : stored(sessionID)),
            settleMs: 4000,
          },
        );
        // The parent's stop is not held behind the child's lookup.
        expect(at.map(({ event, session }) => ({ event, session }))).toEqual([
          { event: "turn.stop", session: parent },
          { event: "turn.stop", session: child },
        ]);
        expect(at[0]!.ms).toBeLessThan(1000);
        expect(at[1]!.ms).toBeGreaterThanOrEqual(1900);
        expect(errors).not.toHaveBeenCalled();
      } finally {
        errors.mockRestore();
      }
    }, 10000);

    it("U13: dispatches nothing after cleanup for a completion still waiting on its lookup", async () => {
      // The child's completion is queued behind its pending lookup when the
      // instance is disposed; the lookup settles only afterwards.
      let release!: (value: unknown) => void;
      const late = new Promise((resolve) => (release = resolve));
      let cleaning = false;
      const after: string[] = [];
      const seen = (event: { event: string; session: { id?: string } }) =>
        void (cleaning && after.push(`${event.event}:${event.session.id}`));
      await replay(
        unseen,
        [hook("turn.stop", { id: "stop", run: seen }), hook("agent.stop", { id: "agent", run: seen })],
        {
          get: ({ sessionID }) => (sessionID === child ? late : stored(sessionID)),
          onCleanup: () => (cleaning = true),
        },
      );
      release(stored(child));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(after).toEqual([]);
    });

    it("U15: starts no agent.stop for a recovered child once cleanup began during its turn.stop", async () => {
      // The completion waits on the lookup, which then finds the child; its
      // turn.stop hook is still running when the instance is disposed.
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      let entered = false;
      const agentStops: string[] = [];
      await replay(
        unseen,
        [
          hook("turn.stop", {
            id: "stop",
            async run(event) {
              if (event.session.id !== child) return;
              entered = true;
              await gate;
            },
          }),
          hook("agent.stop", { id: "agent", run: (event) => void agentStops.push(event.agent.id ?? "") }),
        ],
        {
          get: async ({ sessionID }) => {
            if (sessionID === child) await new Promise((resolve) => setTimeout(resolve, 30));
            return stored(sessionID);
          },
          settleMs: 150,
          // Cleanup aborts first; the hook returns only after that.
          onCleanup: () => void setTimeout(release, 20),
        },
      );
      expect(entered).toBe(true);
      expect(agentStops).toEqual([]);
    });

    it("U14: disposes promptly, without waiting for a lookup that never settles", async () => {
      const { cleanupMs } = await replay(unseen, everyHook([]), {
        get: ({ sessionID }) => (sessionID === child ? new Promise(() => undefined) : stored(sessionID)),
      });
      // The lookup's bound is 2 s; cleanup must not wait on it.
      expect(cleanupMs).toBeLessThan(500);
    });

    it("U10: does not link a child whose stored record is in another location", async () => {
      const seen: Seen[] = [];
      await replay(unseen, everyHook(seen), {
        get: async ({ sessionID }) => stored(sessionID, rows[0]!.directory + "-elsewhere"),
      });
      asToday(seen);
    });

    it("U11: posts no stop prevention or notice for a recovered child", async () => {
      const posts: { sessionID: string }[] = [];
      const seen: Seen[] = [];
      await replay(
        unseen,
        [
          hook("turn.stop", {
            id: "notice",
            capabilities: { "turn.stop.notify": "required" },
            run: () => notify("notice"),
          }),
          hook("turn.stop", {
            id: "prevent",
            capabilities: { "turn.stop.prevent": "required" },
            run(event) {
              record(seen)(event);
              return preventStop("keep working");
            },
          }),
        ],
        {
          synthetic: (input) => void posts.push(input as { sessionID: string }),
          get: async ({ sessionID }) => stored(sessionID),
        },
      );
      expect(seen).toEqual([childStop, { event: "turn.stop", session: parent }]);
      expect(posts.map((post) => post.sessionID)).toEqual([parent, parent]);
    });

    it("U12: never looks up a session whose prompt this instance did not see", async () => {
      // A child prompted through another instance, such as a background child
      // still running across a reload: only its events reach this one.
      const calls: string[] = [];
      const seen: Seen[] = [];
      await replay(
        unseen.filter((row) => !(row.hook === "prompt" && row.event["sessionID"] === child)),
        everyHook(seen),
        {
          get: async ({ sessionID }) => {
            calls.push(sessionID);
            return stored(sessionID);
          },
        },
      );
      expect(seen).toEqual([{ event: "turn.stop", session: parent }]);
      expect(calls).toEqual([parent]);
    });
  });
});

describe("v2 reloaded plugin instances (#236)", () => {
  // The captured background subagent drive (2.3.0), cut where a reload left
  // two instances: OpenCode keeps the old one until its running execution
  // ends (2.2.6, 2.3.0) or for good (2.0.17), and both hear every event.
  type Row = { hook: string; directory: string; event: Record<string, unknown> };
  const rows = readFileSync(fixtures + "subagent-stop/events-2.3.0.jsonl", "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Row);
  const data = (row: Row) => (row.event["data"] ?? {}) as Record<string, unknown>;
  const directory = rows[0]!.directory;
  const created = rows.find((row) => row.event["type"] === "session.created" && data(row)["parentID"])!;
  const child = data(created)["sessionID"] as string;
  const parent = data(created)["parentID"] as string;
  const completion = (sessionID: string) =>
    rows.findIndex(
      (row) => row.event["type"] === "session.execution.succeeded" && data(row)["sessionID"] === sessionID,
    );
  const prompt = (sessionID: string) =>
    rows.find((row) => row.hook === "prompt" && row.event["sessionID"] === sessionID);
  const capabilities = {
    "session.start.observe": "approximate",
    "turn.stop.observe": "approximate",
    "turn.stop.prevent": "approximate",
    "agent.stop.observe": "approximate",
  } as const;
  type Seen = {
    by: string;
    event: string;
    session?: string;
    agentId?: string;
    agentType?: string;
    lastMessage?: string;
    turnId?: string;
  };

  /** One plugin instance with its own subscription, fed by `publish`. */
  async function instance(
    by: string,
    seen: Seen[],
    options: {
      name?: string;
      directory?: string;
      posts?: unknown[];
      /** Extra observe-only hooks: agent.start, session.start, context.compact.after. */
      extra?: ("agent.start" | "session.start" | "context.compact.after")[];
      get?: (input: { sessionID: string }) => unknown;
      /** The turn.stop hook waits for `until` on this session's stops: a busy queue. */
      block?: { session: string; until: Promise<void> };
      /** The host's subscription throws, or ends, at once. */
      subscription?: "throws" | "ends";
      /** The plugin root a package-delivered bundle resolves (`ctx.plugin.root`). */
      pluginRoot?: string;
      /** Hooks that declare no fields: the instance needs neither text nor turn ids. */
      bare?: boolean;
      /** Also record the agent type. */
      types?: boolean;
      /** One buffered event the host still yields after the abort. */
      afterAbort?: Record<string, unknown>;
    } = {},
  ) {
    const queue: Record<string, unknown>[] = [];
    let wake: (() => void) | undefined;
    const callbacks: Record<string, (event: Record<string, unknown>) => Promise<void>> = {};
    const note = (event: {
      event: string;
      session: { id?: string };
      agent?: { id?: string; type?: string };
      lastMessage?: string;
      correlation: { turnId?: string };
    }) =>
      void seen.push({
        by,
        event: event.event,
        ...(event.session.id !== undefined ? { session: event.session.id } : {}),
        ...(event.agent?.id !== undefined ? { agentId: event.agent.id } : {}),
        ...(event.lastMessage !== undefined ? { lastMessage: event.lastMessage } : {}),
        ...(event.correlation.turnId !== undefined ? { turnId: event.correlation.turnId } : {}),
        ...(options.types && event.agent?.type !== undefined ? { agentType: event.agent.type } : {}),
      });
    const cleanup = await setupOpenCodeV2(
      definePlugin({
        name: options.name ?? "reloaded",
        hooks: [
          options.posts
            ? hook("turn.stop", {
                id: "stop",
                fields: ["lastMessage", "correlation.turnId"],
                capabilities: { "turn.stop.prevent": "required" },
                run(event) {
                  note(event);
                  return preventStop("keep working");
                },
              })
            : hook("turn.stop", {
                id: "stop",
                fields: options.bare ? [] : ["lastMessage", "correlation.turnId"],
                async run(event) {
                  if (options.block !== undefined && event.session.id === options.block.session)
                    await options.block.until;
                  note(event);
                },
              }),
          hook("agent.stop", { id: "agent", fields: options.bare ? [] : ["lastMessage"], run: note }),
          ...(options.extra ?? []).map((name) => hook(name, { id: name, run: note })),
        ],
      }),
      {
        capabilities: {
          ...capabilities,
          "agent.start.observe": "approximate",
          "session.start.observe": "approximate",
          "context.compact.after.observe": "approximate",
        },
        ...(options.pluginRoot !== undefined ? { pluginRoot: options.pluginRoot } : {}),
      },
      {
        location: { directory: options.directory ?? directory },
        session: {
          hook: async (name, callback) => {
            callbacks[name] = callback;
            return { dispose: async () => {} };
          },
          synthetic: (input) => void options.posts?.push(input),
          ...(options.get ? { get: options.get } : {}),
        },
        tool: { hook: vi.fn() },
        event: {
          async *subscribe({ signal }) {
            if (options.subscription === "throws") throw new Error("hooknostic-subscription-lost");
            if (options.subscription === "ends") return;
            while (!signal.aborted) {
              const next = queue.shift();
              if (next !== undefined) yield next;
              else await new Promise<void>((resolve) => (wake = resolve));
            }
            if (options.afterAbort !== undefined) yield structuredClone(options.afterAbort);
          },
        },
      },
    );
    const publish = (event: Record<string, unknown>) => {
      queue.push(structuredClone(event));
      wake?.();
    };
    return {
      publish,
      prompt: (row: Row | undefined) => callbacks["prompt"]?.(structuredClone(row!.event)),
      /** Replays rows: prompts through this instance, events to every instance in `to`. */
      async feed(
        from: number,
        until: number,
        to: { publish: typeof publish }[] = [{ publish }],
        except: (row: Row) => boolean = () => false,
      ) {
        for (const row of rows.slice(from, until).filter((row) => !except(row))) {
          if (row.hook === "prompt") await callbacks["prompt"]?.(structuredClone(row.event));
          else for (const target of to) target.publish(row.event);
        }
        await new Promise((resolve) => setTimeout(resolve, 30));
      },
      cleanup: async () => {
        const done = cleanup();
        wake?.();
        await done;
      },
    };
  }

  it("R1: the instance after a reload reports a child still running when the old one is disposed", async () => {
    // 3b on 2.3.0: the old instance is disposed before the child's completion reaches anyone.
    const seen: Seen[] = [];
    const old = await instance("old", seen);
    await old.feed(0, completion(child));
    const next = await instance("new", seen);
    await old.cleanup();
    await next.feed(completion(child), rows.length);
    await next.cleanup();
    expect(
      seen
        .filter((entry) => entry.by === "new")
        .map(({ by, event, session, agentId, lastMessage }) => ({ by, event, session, agentId, lastMessage })),
    ).toEqual([
      { by: "new", event: "turn.stop", session: child, lastMessage: "hooknostic-child-result" },
      { by: "new", event: "agent.stop", session: parent, agentId: child, lastMessage: "hooknostic-child-result" },
      { by: "new", event: "turn.stop", session: parent, lastMessage: expect.any(String) },
    ]);
  });

  it("R2: two live instances report each completion once, from the newest that knows the session", async () => {
    // The 2.0.17 leak: the old instance lives on, and the follow-up prompts reach only the new one.
    const seen: Seen[] = [];
    const posts: unknown[] = [];
    const old = await instance("old", seen, { posts });
    await old.feed(0, rows.indexOf(created) + 1);
    const next = await instance("new", seen, { posts });
    await next.prompt(prompt(parent));
    await next.prompt(prompt(child));
    // Old first, as OpenCode delivered them in every capture.
    await old.feed(rows.indexOf(created) + 1, rows.length, [old, next]);
    await old.cleanup();
    await next.cleanup();
    expect(seen.map(({ by, event, session, agentId }) => ({ by, event, session, agentId }))).toEqual([
      { by: "new", event: "turn.stop", session: child },
      { by: "new", event: "agent.stop", session: parent, agentId: child },
      { by: "new", event: "turn.stop", session: parent },
    ]);
    // One prevention, on the parent: never two, never one on the child.
    expect(posts).toEqual([{ sessionID: parent, text: "keep working", resume: true }]);
  });

  it("R3: an instance alone claims nothing, and dispatches a repeated event as before", async () => {
    // Alone and with no claim written earlier by an instance that had company
    // (R8 pins that one): nothing reads differently from before #236.
    const seen: Seen[] = [];
    const only = await instance("only", seen);
    await only.feed(0, rows.length);
    only.publish(rows[completion(parent)]!.event);
    await new Promise((resolve) => setTimeout(resolve, 30));
    await only.cleanup();
    expect(seen.filter((entry) => entry.event === "turn.stop" && entry.session === parent)).toHaveLength(2);
  });

  const settle = () => new Promise((resolve) => setTimeout(resolve, 30));
  it("R4: instances of another plugin, or in another location, each report as before", async () => {
    const seen: Seen[] = [];
    const first = await instance("first", seen);
    const other = await instance("other-plugin", seen, { name: "another" });
    const elsewhere = await instance("elsewhere", seen, { directory: directory + "-elsewhere" });
    // Two package-delivered copies of the same plugin, in the same location,
    // that differ only in the plugin root they resolve.
    const rootA = await instance("root-a", seen, { pluginRoot: "/plugins/a/package" });
    const rootB = await instance("root-b", seen, { pluginRoot: "/plugins/b/package" });
    const all = [first, other, elsewhere, rootA, rootB];
    // Constructed: the parent prompted through every instance, so each knows it.
    for (const each of all) await each.prompt(prompt(parent));
    for (const each of all) each.publish(rows[completion(parent)]!.event);
    await settle();
    for (const each of all) await each.cleanup();
    expect(seen.map((entry) => entry.by).sort()).toEqual(["elsewhere", "first", "other-plugin", "root-a", "root-b"]);
  });

  it("R5: a child created while two instances live starts once, from the newest", async () => {
    const seen: Seen[] = [];
    const extra = ["agent.start", "session.start"] as const;
    const old = await instance("old", seen, { extra: [...extra] });
    const next = await instance("new", seen, { extra: [...extra] });
    // Prompts reach the old instance only; every event reaches both.
    await old.feed(0, rows.length, [old, next]);
    for (const each of [old, next]) await each.cleanup();
    expect(seen.filter((entry) => entry.event === "agent.start" || entry.event === "session.start")).toEqual([
      { by: "new", event: "agent.start", session: parent, agentId: child },
      { by: "new", event: "session.start", session: child },
    ]);
    // Each completion once: the child's from the newest that knows it, the parent's from the only one.
    expect(
      seen.filter((entry) => entry.event.endsWith(".stop")).map(({ by, event, session }) => ({ by, event, session })),
    ).toEqual([
      { by: "new", event: "turn.stop", session: child },
      { by: "new", event: "agent.stop", session: parent },
      { by: "old", event: "turn.stop", session: parent },
    ]);
  });

  it("R6: a compaction while two instances live is reported once", async () => {
    const compacted = JSON.parse(readFileSync(fixtures + "compaction-ended.input.json", "utf8")) as Row;
    const session = data(compacted)["sessionID"] as string;
    const seen: Seen[] = [];
    const old = await instance("old", seen, { extra: ["context.compact.after"], directory: compacted.directory });
    const next = await instance("new", seen, { extra: ["context.compact.after"], directory: compacted.directory });
    for (const each of [old, next]) await each.prompt({ hook: "prompt", directory: "", event: { sessionID: session } });
    for (const each of [old, next]) each.publish(compacted.event);
    await settle();
    for (const each of [old, next]) await each.cleanup();
    expect(seen).toEqual([{ by: "new", event: "context.compact.after", session }]);
  });

  it("R6b: an event from no session reaches no hook, and neither does env_secret.updated from a known one", async () => {
    // env_secret.updated's data on 2.5.1 (@opencode/schema env-secret.js, type-derived, never captured): a
    // name, a scope and an optional projectID, with no sessionID and no value. The name here is made up.
    const secret = { name: "EXAMPLE_API_KEY", scope: "project", projectID: "prj_example" };
    const compacted = JSON.parse(readFileSync(fixtures + "compaction-ended.input.json", "utf8")) as Row;
    const session = data(compacted)["sessionID"] as string;
    const seen: Seen[] = [];
    const only = await instance("only", seen, {
      extra: ["agent.start", "session.start", "context.compact.after"],
      directory: compacted.directory,
    });
    await only.prompt({ hook: "prompt", directory: "", event: { sessionID: session } });
    // The subscription drops an event from no session it knows before decoding, so not even a type the
    // decoder maps gets through without one: a later mapping of env_secret.updated would stay closed.
    only.publish({ id: "evt_secret", type: "env_secret.updated", data: secret });
    only.publish({ id: "evt_sessionless_compaction", type: "session.compaction.ended", data: secret });
    // Past that drop with a session it knows, an event type the decoder does not map is ignored.
    only.publish({ id: "evt_secret_in_session", type: "env_secret.updated", data: { ...secret, sessionID: session } });
    // The control: this instance still reports a session's compaction.
    only.publish(compacted.event);
    await settle();
    await only.cleanup();
    expect(seen).toEqual([{ by: "only", event: "context.compact.after", session }]);
  });

  it("R7: a handed-over child prompted after the reload needs no lookup and keeps its running text", async () => {
    // 3a beside the handover: the old instance went while the child ran, then
    // the child's prompt reached the new one before its completion did.
    const seen: Seen[] = [];
    const lookups: string[] = [];
    const get = ({ sessionID }: { sessionID: string }) => {
      lookups.push(sessionID);
      return { parentID: parent, agent: "general", location: { directory } };
    };
    const old = await instance("old", seen);
    await old.feed(0, completion(child));
    const next = await instance("new", seen, { get });
    await old.cleanup();
    await next.prompt(prompt(child));
    await next.feed(completion(child), rows.length);
    await next.cleanup();
    expect(lookups).toEqual([]);
    expect(
      seen.map(({ by, event, session, agentId, lastMessage }) => ({ by, event, session, agentId, lastMessage })),
    ).toEqual([
      { by: "new", event: "turn.stop", session: child, lastMessage: "hooknostic-child-result" },
      { by: "new", event: "agent.stop", session: parent, agentId: child, lastMessage: "hooknostic-child-result" },
      { by: "new", event: "turn.stop", session: parent, lastMessage: expect.any(String) },
    ]);
  });

  it("R8: a completion the old instance reported stays reported after it hands the child on", async () => {
    // 2.2.6: the old instance reports the child's completion, then goes; the
    // new one reads the same event later, after the handover taught it the child.
    const seen: Seen[] = [];
    const old = await instance("old", seen);
    await old.feed(0, rows.indexOf(created) + 1);
    const next = await instance("new", seen);
    await old.feed(rows.indexOf(created) + 1, completion(child) + 1, [old, next]);
    await old.cleanup();
    next.publish(rows[completion(child)]!.event);
    await settle();
    await next.cleanup();
    expect(
      seen
        .filter((entry) => entry.session === child || entry.agentId === child)
        .map(({ by, event }) => ({ by, event })),
    ).toEqual([
      { by: "old", event: "turn.stop" },
      { by: "old", event: "agent.stop" },
    ]);
  });

  it("R9: the claims and the handover are bounded, keeping the newest and every running execution", async () => {
    type Group = { claimed: Set<string>; inherited: Map<string, unknown>; live: Set<unknown> };
    const groups = () => [...((globalThis as Record<symbol, Map<string, Group>>)[instancesRegistry]?.values() ?? [])];
    const seen: Seen[] = [];
    const old = await instance("old", seen);
    const next = await instance("new", seen);
    await next.prompt(prompt(parent));
    const compactions = Array.from({ length: 1030 }, (_, index) => ({
      id: `evt_bound_${index}`,
      type: "session.compaction.ended",
      data: { sessionID: parent },
    }));
    for (const event of compactions) next.publish(event);
    await settle();
    const [group] = groups();
    expect(group!.claimed.size).toBe(1024);
    expect(group!.claimed.has("evt_bound_5")).toBe(false);
    expect(group!.claimed.has("evt_bound_6")).toBe(true);
    // 300 sessions, the first of them still running when the instance goes.
    for (let index = 0; index < 300; index++)
      await old.prompt({ hook: "prompt", directory, event: { sessionID: `ses_bound_${index}` } });
    old.publish({ id: "evt_running", type: "session.execution.started", data: { sessionID: "ses_bound_0" } });
    await settle();
    await old.cleanup();
    expect(group!.inherited.size).toBe(256);
    expect(group!.inherited.has("ses_bound_0")).toBe(true);
    expect(group!.inherited.has("ses_bound_299")).toBe(true);
    expect(group!.inherited.has("ses_bound_44")).toBe(false);
    expect(group!.inherited.has("ses_bound_45")).toBe(true);
    await next.cleanup();
  });

  it("R10: an instance set up after every other has gone still takes over their running child", async () => {
    // 2.3.0, once in 19 runs: the old instance was disposed before the new one was set up.
    const seen: Seen[] = [];
    const old = await instance("old", seen);
    await old.feed(0, completion(child));
    await old.cleanup();
    const next = await instance("new", seen);
    await next.feed(completion(child), rows.length);
    await next.cleanup();
    expect(seen.filter((entry) => entry.by === "new").map(({ event, session }) => ({ event, session }))).toEqual([
      { event: "turn.stop", session: child },
      { event: "agent.stop", session: parent },
      { event: "turn.stop", session: parent },
    ]);
  });

  it("R11: an event without an id is still reported once, by the newest that knows it", async () => {
    const seen: Seen[] = [];
    const old = await instance("old", seen);
    const next = await instance("new", seen);
    for (const each of [old, next]) await each.prompt(prompt(parent));
    const { id: _id, ...anonymous } = rows[completion(parent)]!.event;
    for (const each of [old, next]) each.publish(anonymous);
    await settle();
    for (const each of [old, next]) await each.cleanup();
    expect(seen.map(({ by, event }) => ({ by, event }))).toEqual([{ by: "new", event: "turn.stop" }]);
  });

  /** The one group's handed-over sessions, read from the shared registry. */
  const handedOver = () =>
    [
      ...((globalThis as Record<symbol, Map<string, { inherited: Map<string, unknown> }>>)[
        instancesRegistry
      ]?.values() ?? []),
    ][0]?.inherited;
  /** A completion of the parent's, constructed with its own event id. */
  const stopped = (id: string) => ({ id, type: "session.execution.succeeded", data: { sessionID: parent } });
  /** A hook that waits until released: a busy queue. */
  const gate = () => {
    let release!: () => void;
    const until = new Promise<void>((resolve) => (release = resolve));
    return { until, release };
  };

  it("R9b: a later handover of idle sessions evicts them before an earlier one's running execution", async () => {
    const seen: Seen[] = [];
    const running = await instance("running", seen);
    await running.prompt({ hook: "prompt", directory, event: { sessionID: "ses_still_running" } });
    running.publish({ id: "evt_started", type: "session.execution.started", data: { sessionID: "ses_still_running" } });
    await settle();
    await running.cleanup();
    const idle = await instance("idle", seen);
    for (let index = 0; index < 256; index++)
      await idle.prompt({ hook: "prompt", directory, event: { sessionID: `ses_idle_${index}` } });
    await idle.cleanup();
    expect(handedOver()!.size).toBe(256);
    expect(handedOver()!.has("ses_still_running")).toBe(true);
    expect(handedOver()!.has("ses_idle_0")).toBe(false);
  });

  for (const subscription of ["throws", "ends"] as const)
    it(`R12: a newer instance whose subscription ${subscription === "throws" ? "threw" : "ended"} does not silence an older one`, async () => {
      const errors = vi.spyOn(console, "error").mockImplementation(() => {});
      const seen: Seen[] = [];
      const old = await instance("old", seen);
      const next = await instance("new", seen, { subscription });
      // Both took the parent's prompt, so the newer one knows the session.
      for (const each of [old, next]) await each.prompt(prompt(parent));
      await settle();
      old.publish(rows[completion(parent)]!.event);
      await settle();
      for (const each of [old, next]) await each.cleanup();
      errors.mockRestore();
      expect(seen.map(({ by, event, session }) => ({ by, event, session }))).toEqual([
        { by: "old", event: "turn.stop", session: parent },
      ]);
    });

  it("R13: a child handed over without its link is still looked up at its next prompt", async () => {
    // The old instance never saw the child created and had no session.get, so
    // it handed the child on as a plain session; the new one's subscription
    // adopts it before the child's prompt arrives.
    const seen: Seen[] = [];
    const lookups: string[] = [];
    const get = ({ sessionID }: { sessionID: string }) => {
      lookups.push(sessionID);
      return { parentID: parent, agent: "general", location: { directory } };
    };
    const old = await instance("old", seen);
    await old.feed(0, completion(child), undefined, (row) => row === created);
    const next = await instance("new", seen, { get });
    await old.cleanup();
    next.publish({ id: "evt_status", type: "session.status", data: { sessionID: child } });
    await settle();
    await next.prompt(prompt(child));
    await next.feed(completion(child), rows.length);
    await next.cleanup();
    expect(lookups).toEqual([child]);
    expect(seen.filter((entry) => entry.event === "agent.stop").map(({ by, agentId }) => ({ by, agentId }))).toEqual([
      { by: "new", agentId: child },
    ]);
  });

  it("Q3: a child prompted at the new instance before it adopts the handover still gets the handed-over text", async () => {
    // 2.3.0: the old instance is disposed while the child still runs, and the
    // prompt reaches the new instance before any of the child's events does:
    // steered into that execution, which only the handover carries. (A prompt
    // while the old instance still lives takes its execution over at once:
    // Q5.) The prompt is its own message, so its id differs from the child's
    // first prompt's.
    const seen: Seen[] = [];
    const old = await instance("old", seen);
    await old.feed(0, completion(child));
    const next = await instance("new", seen);
    await old.cleanup();
    await next.prompt({ hook: "prompt", directory, event: { sessionID: child, messageID: "msg_steered" } });
    await next.feed(completion(child), completion(child) + 1);
    // A later execution of the child that no prompt started: the steered
    // prompt's id must not land on it.
    next.publish({ id: "evt_again", type: "session.execution.started", data: { sessionID: child } });
    next.publish({ id: "evt_again_done", type: "session.execution.succeeded", data: { sessionID: child } });
    await settle();
    await next.cleanup();
    expect(
      seen
        .filter((entry) => entry.event === "turn.stop" && entry.session === child)
        .map(({ by, lastMessage, turnId }) => ({ by, lastMessage, turnId })),
    ).toEqual([
      { by: "new", lastMessage: "hooknostic-child-result", turnId: prompt(child)!.event["messageID"] },
      { by: "new", lastMessage: undefined, turnId: undefined },
    ]);
  });

  it("Q4: with three instances, only the newest takes over what the middle one handed on", async () => {
    const seen: Seen[] = [];
    const oldest = await instance("oldest", seen);
    const middle = await instance("middle", seen);
    await middle.feed(0, completion(child));
    const latest = await instance("latest", seen);
    await middle.cleanup();
    // The oldest hears each event first, as OpenCode delivered them.
    await latest.feed(completion(child), rows.length, [oldest, latest]);
    expect(handedOver()!.has(child)).toBe(false);
    for (const each of [oldest, latest]) await each.cleanup();
    expect(
      seen
        .filter((entry) => entry.session === child || entry.agentId === child)
        .map(({ by, event }) => ({ by, event })),
    ).toEqual([
      { by: "latest", event: "turn.stop" },
      { by: "latest", event: "agent.stop" },
    ]);
  });

  it("R15: a successor reading a completion while the old instance drains a busy queue finds it handed over", async () => {
    const busy = gate();
    const seen: Seen[] = [];
    const old = await instance("old", seen, { block: { session: parent, until: busy.until } });
    await old.feed(0, completion(child));
    // A stop of the parent's is still running in the old instance.
    old.publish(stopped("evt_busy"));
    await settle();
    const next = await instance("new", seen);
    const closing = old.cleanup();
    await next.feed(completion(child), completion(child) + 1);
    busy.release();
    await closing;
    await next.cleanup();
    expect(seen.filter((entry) => entry.by === "new").map(({ event, session }) => ({ event, session }))).toEqual([
      { event: "turn.stop", session: child },
      { event: "agent.stop", session: parent },
    ]);
  });

  it("R16: an event the host still yields after the abort is not read", async () => {
    // Read, it would let the disposed instance take back its own handover:
    // no newer instance is live yet (2.3.0, once in the captures).
    const seen: Seen[] = [];
    const old = await instance("old", seen, {
      afterAbort: { id: "evt_late", type: "session.status", data: { sessionID: child } },
    });
    await old.feed(0, completion(child));
    await old.cleanup();
    const next = await instance("new", seen);
    await next.feed(completion(child), completion(child) + 1);
    await next.cleanup();
    expect(seen.filter((entry) => entry.by === "new").map(({ event }) => event)).toEqual(["turn.stop", "agent.stop"]);
  });

  // An accepted, documented limit (#238 records the reasoning), pinned here so
  // that any change to it is deliberate: a claim taken by an instance that is
  // then disposed before its queued work runs is reported by no instance.
  it("L1 (#238): a second reload while the newer instance still has a stop queued drops that stop", async () => {
    const busy = gate();
    const seen: Seen[] = [];
    const first = await instance("first", seen);
    const second = await instance("second", seen, { block: { session: parent, until: busy.until } });
    for (const each of [first, second]) await each.prompt(prompt(parent));
    for (const each of [first, second]) each.publish(stopped("evt_pin_running"));
    await settle();
    for (const each of [first, second]) each.publish(stopped("evt_pin_queued"));
    await settle();
    // The second reload: a third instance, and the second disposed with that stop still queued.
    const third = await instance("third", seen);
    const closing = second.cleanup();
    busy.release();
    await closing;
    for (const each of [first, third]) await each.cleanup();
    // The first instance knew the session and yielded; nobody reports evt_pin_queued.
    expect(seen.map(({ by, event }) => `${by} ${event}`)).toEqual(["second turn.stop"]);
  });

  it("L2 (#238): a session learned from a prompt after another instance's claim is not reported by either", async () => {
    const busy = gate();
    const seen: Seen[] = [];
    const old = await instance("old", seen, { block: { session: parent, until: busy.until } });
    const next = await instance("new", seen);
    await old.prompt(prompt(parent));
    for (const each of [old, next]) each.publish(stopped("evt_pin_running"));
    await settle();
    // Claimed by the old instance, queued behind its running stop.
    old.publish(stopped("evt_pin_queued"));
    await settle();
    // The new instance learns the session only now, then reads the same stop.
    await next.prompt(prompt(parent));
    next.publish(stopped("evt_pin_queued"));
    await settle();
    const closing = old.cleanup();
    busy.release();
    await closing;
    await next.cleanup();
    // Before #236 the new instance reported evt_pin_queued; now nobody does.
    expect(seen.map(({ by, event }) => `${by} ${event}`)).toEqual(["old turn.stop"]);
  });

  it("Q5: a prompt steered into an execution the old instance still runs keeps that execution's text and id", async () => {
    // The 2.0.17 and 2.2.6 order: the completion reaches both instances while
    // the old one lives. The new instance took the steered prompt, so it
    // reports; the old one holds the execution.
    const seen: Seen[] = [];
    const text = rows.findIndex(
      (row) => row.event["type"] === "session.text.ended" && data(row)["sessionID"] === child,
    );
    const old = await instance("old", seen);
    await old.feed(0, text + 1);
    const next = await instance("new", seen);
    // A segment both instances buffer: still unread by the new one when the
    // prompt takes the old one's text over, then read.
    next.publish(rows[text]!.event);
    void next.prompt({ hook: "prompt", directory, event: { sessionID: child, messageID: "msg_steered" } });
    await settle();
    await old.feed(text + 1, completion(child) + 1, [old, next]);
    // A later execution of the child that no prompt started.
    for (const each of [old, next]) {
      each.publish({ id: "evt_later", type: "session.execution.started", data: { sessionID: child } });
      each.publish({ id: "evt_later_done", type: "session.execution.succeeded", data: { sessionID: child } });
    }
    await settle();
    for (const each of [old, next]) await each.cleanup();
    expect(
      seen
        .filter((entry) => entry.session === child || entry.agentId === child)
        .map(({ by, event, lastMessage, turnId }) => ({ by, event, lastMessage, turnId })),
    ).toEqual([
      {
        by: "new",
        event: "turn.stop",
        lastMessage: "hooknostic-child-result",
        turnId: prompt(child)!.event["messageID"],
      },
      { by: "new", event: "agent.stop", lastMessage: "hooknostic-child-result", turnId: undefined },
      { by: "new", event: "turn.stop", lastMessage: undefined, turnId: undefined },
      { by: "new", event: "agent.stop", lastMessage: undefined, turnId: undefined },
    ]);
  });

  it("Q6: a handover merges into a session the new instance already runs, and never overwrites", async () => {
    const seen: Seen[] = [];
    const old = await instance("old", seen);
    await old.feed(0, completion(child));
    const next = await instance("new", seen, { types: true });
    // The new instance's own link and execution, different from the old one's.
    for (const event of [
      {
        id: "evt_own_created",
        type: "session.created",
        data: { sessionID: child, parentID: parent, agent: "explore", location: { directory } },
      },
      { id: "evt_own_started", type: "session.execution.started", data: { sessionID: child } },
      {
        id: "evt_own_text",
        type: "session.text.ended",
        data: { sessionID: child, assistantMessageID: "msg_own", ordinal: 0, text: "own text" },
      },
    ])
      next.publish(event);
    await settle();
    await old.cleanup();
    next.publish(rows[completion(child)]!.event);
    await settle();
    await next.cleanup();
    expect(
      seen
        .filter((entry) => entry.by === "new")
        .map(({ event, agentType, lastMessage }) => ({ event, agentType, lastMessage })),
    ).toEqual([
      { event: "turn.stop", agentType: undefined, lastMessage: "own text" },
      { event: "agent.stop", agentType: "explore", lastMessage: "own text" },
    ]);
  });

  it("Q7: a reload that adds field-reading hooks gives a steered prompt's id to no execution", async () => {
    // The old instance's hooks read no turn fields; the new one's do, and
    // prevent every stop. The prompt is steered into the parent's execution,
    // which only the old instance saw start.
    const seen: Seen[] = [];
    const posts: unknown[] = [];
    const old = await instance("old", seen, { bare: true });
    await old.feed(0, completion(parent));
    const next = await instance("new", seen, { posts });
    await next.prompt({ hook: "prompt", directory, event: { sessionID: parent, messageID: "msg_steered" } });
    await old.feed(completion(parent), completion(parent) + 1, [old, next]);
    // The continuation the prevention starts: no prompt hook runs for it.
    for (const each of [old, next]) {
      each.publish({ id: "evt_continued", type: "session.execution.started", data: { sessionID: parent } });
      each.publish({ id: "evt_continued_done", type: "session.execution.succeeded", data: { sessionID: parent } });
    }
    await settle();
    for (const each of [old, next]) await each.cleanup();
    // The old instance kept no prompt id, so both are missing; never the steered one.
    expect(
      seen
        .filter((entry) => entry.session === parent && entry.event === "turn.stop")
        .map(({ by, turnId }) => ({ by, turnId })),
    ).toEqual([
      { by: "new", turnId: undefined },
      { by: "new", turnId: undefined },
    ]);
  });

  it("Q8: a steered prompt copies the newest other instance's execution", async () => {
    // Three instances: the oldest reads no turn fields, the middle one took
    // the child's prompt and holds its text and id.
    const seen: Seen[] = [];
    const text = rows.findIndex(
      (row) => row.event["type"] === "session.text.ended" && data(row)["sessionID"] === child,
    );
    const oldest = await instance("oldest", seen, { bare: true });
    const middle = await instance("middle", seen);
    await middle.feed(0, text + 1, [oldest, middle]);
    const latest = await instance("latest", seen);
    await latest.prompt({ hook: "prompt", directory, event: { sessionID: child, messageID: "msg_steered" } });
    await middle.feed(text + 1, completion(child) + 1, [oldest, middle, latest]);
    for (const each of [oldest, middle, latest]) await each.cleanup();
    expect(
      seen
        .filter((entry) => entry.session === child && entry.event === "turn.stop")
        .map(({ by, lastMessage, turnId }) => ({ by, lastMessage, turnId })),
    ).toEqual([{ by: "latest", lastMessage: "hooknostic-child-result", turnId: prompt(child)!.event["messageID"] }]);
  });

  it("R17: an older instance reports again once the newer one is disposed", async () => {
    const seen: Seen[] = [];
    const older = await instance("older", seen);
    const newer = await instance("newer", seen);
    for (const each of [older, newer]) await each.prompt(prompt(parent));
    await newer.cleanup();
    older.publish(rows[completion(parent)]!.event);
    await settle();
    await older.cleanup();
    expect(seen.map(({ by, event }) => ({ by, event }))).toEqual([{ by: "older", event: "turn.stop" }]);
  });
});

describe("the compaction callback's model (ADR-0049)", () => {
  // The shim runs one compaction payload as context.compact.before and, for a
  // hook on it, as model.request.before; each takes the model only where its
  // own event names compaction a source. On 2.2+ compaction is neither's.
  const compaction = JSON.parse(readFileSync(`${fixtures}compaction.input.json`, "utf8")) as unknown;
  const sourcesAt = (range: string) =>
    modelSourcesOf(
      resolveTargetAdapter(facade, {
        id: "opencode",
        version: range,
        delivery: "project",
        output: ".",
      }).adapter!.capabilities({ id: "opencode", version: range, delivery: "project", output: "." }).fields,
    );
  const decodeAs = (range: string, modelRequest: boolean) =>
    decodeOpenCodeV2(compaction, { targetId: "opencode" }, {}, { model: sourcesAt(range), modelRequest }) as {
      event: string;
      model?: unknown;
    };

  it("carries the model on both events before 2.0.29, and on neither from 2.2.0", () => {
    const [early, late] = V2_MODEL_RANGES;
    const model = { id: "hooknostic-playback", provider: "playback" };
    expect(decodeAs(early, true)).toMatchObject({ event: "model.request.before", model });
    expect(decodeAs(early, false)).toMatchObject({ event: "context.compact.before", model });
    expect(decodeAs(late, true).event).toBe("model.request.before");
    expect(decodeAs(late, true).model).toBeUndefined();
    expect(decodeAs(late, false).model).toBeUndefined();
  });
});
