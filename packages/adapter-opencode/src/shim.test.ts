import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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
  updateShell,
} from "@hooknostic/sdk";
import { loadFixture } from "@hooknostic/testkit";

import { opencodeCapabilityProfiles } from "./profile.js";
import { createHooknosticHooks, DISPOSE_CAP_MS } from "./shim.js";

const LEVELS = Object.fromEntries(
  Object.entries(opencodeCapabilityProfiles[0]!.matrix).map(([id, e]) => [id, e.level]),
);

const PLUGIN_INPUT = { directory: "C:/project", worktree: "C:/project" };

function smokePlugin() {
  return definePlugin({
    name: "shim-test",
    hooks: [
      hook("tool.before", {
        id: "guard",
        match: { kind: "shell" },
        capabilities: {
          "tool.before.block": "required",
          "tool.before.input.replace": "optional",
        },
        async run(event, ctx) {
          const raw = (event.tool.input as { command?: unknown }).command;
          const command = event.tool.shell?.command ?? (typeof raw === "string" ? raw : "");
          if (command.includes("rm -rf /")) return block("blocked by guard");
          if (
            ctx.capabilities.has("tool.before.input.replace") &&
            event.tool.shell !== undefined &&
            command.startsWith("npm ")
          ) {
            return updateShell({ command: command.replace(/^npm /, "pnpm ") });
          }
        },
      }),
      hook("tool.after", {
        id: "redact",
        capabilities: { "tool.after.output.replace": "required" },
        async run(event) {
          if (typeof event.output === "string" && event.output.includes("SECRET")) {
            return replaceOutput(event.output.replaceAll("SECRET", "[redacted]"));
          }
        },
      }),
      hook("permission.request", {
        id: "deny-mkdir",
        capabilities: { "permission.request.block": "required" },
        async run(event) {
          const title = (event.tool.input as { title?: string }).title ?? "";
          if (title.includes("mkdir")) return block("no new directories");
        },
      }),
      hook("context.compact.before", {
        id: "compact-note",
        capabilities: { "context.compact.before.context.add": "required" },
        async run() {
          return addContext("hooknostic compaction note");
        },
      }),
      hook("model.request.before", {
        id: "per-request-note",
        capabilities: { "model.request.before.context.add": "required" },
        async run() {
          return addContext("hooknostic per-request note");
        },
      }),
      hook("turn.stop", { id: "observe-idle", async run() {} }),
    ],
  });
}

function hooks() {
  return createHooknosticHooks(smokePlugin(), { capabilities: LEVELS }, PLUGIN_INPUT);
}

/** The internal-error reports among a console.error spy's calls. */
function internalLines(spy: { mock: { calls: unknown[][] } }): unknown[] {
  return spy.mock.calls.map(([line]) => line).filter((line) => String(line).startsWith("hooknostic internal"));
}

describe("createHooknosticHooks", () => {
  // Internal-error reports gain a stack under HOOKNOSTIC_DEBUG; the lines asserted here have none.
  beforeEach(() => {
    vi.stubEnv("HOOKNOSTIC_DEBUG", "");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("copies __proto__ as an own data key without changing live argument identity or prototype", async () => {
    const replacement = JSON.parse('{"__proto__":{"injected":"yes"},"command":"echo safe"}');
    const plugin = definePlugin({
      name: "data-keys",
      hooks: [
        hook("tool.before", {
          id: "replace",
          capabilities: { "tool.before.input.replace": "required" },
          async run() {
            return replaceInput(replacement);
          },
        }),
      ],
    });
    const h = createHooknosticHooks(plugin, { capabilities: LEVELS }, PLUGIN_INPUT);
    for (const prototype of [Object.prototype, null]) {
      const args = Object.assign(Object.create(prototype), { command: "old", stale: true });
      const output = { args };
      await h["tool.execute.before"]!({ tool: "bash", sessionID: "s", callID: "c" }, output);
      expect(output.args).toBe(args);
      expect(Object.getPrototypeOf(args)).toBe(prototype);
      expect(Object.getOwnPropertyDescriptor(args, "__proto__")).toEqual({
        value: { injected: "yes" },
        writable: true,
        enumerable: true,
        configurable: true,
      });
      expect(args.injected).toBeUndefined();
      expect(args.stale).toBeUndefined();
      expect(args.command).toBe("echo safe");
    }
  });
  describe("a rewrite that cannot be written in place", () => {
    // OpenCode reads the args object it handed over, and ignores a reassigned
    // output.args (verified live on 1.18.18), so only a plain object replacing
    // a plain object takes effect. Anything else used to be assigned, which
    // ran the original call unreported while later hooks were shown the
    // replacement. It is refused at dispatch instead, as HN401 under
    // onHookError, so later hooks see the input actually in force.
    const original = { command: "echo original" };
    const cases = [
      ["null", null, original],
      ["a string", "echo rewritten", original],
      ["a number", 7, original],
      // Written into the object, an array would leave it a "0" key.
      ["an array", ["echo rewritten"], original],
      // An array args value cannot take an object's keys.
      ["an object, for array args", { command: "echo rewritten" }, ["echo original"]],
      // No args object to write into: a reassigned output.args is ignored.
      ["an object, for no args", { command: "echo rewritten" }, undefined],
    ] as const;
    const refusal =
      /^hooknostic HN401 \[rewrite\]: hook "rewrite" returned "replaceInput" that target "opencode" cannot apply: /m;
    /**
     * One call through a rewriting hook (none when `replacement` is undefined)
     * and a later guard. `args` are the host's args, or a function that makes
     * them when their property attributes matter (a clone would drop them).
     */
    async function drive(
      replacement: unknown,
      args: unknown,
      options: {
        blocks?: (input: unknown) => boolean;
        onHookError?: "continue" | "block";
        /**
         * Run by the guard once it has looked: may change the host's args slot
         * (`holder.args`) or the input the hooks now see (the accepted
         * rewrite), and block.
         */
        later?: (
          holder: Record<string, unknown>,
          seen: unknown,
          event: HookEvent,
        ) => ReturnType<typeof block> | undefined;
        /** A replacement returned by a hook that runs before the rewriting one. */
        first?: unknown;
        /** Replaces the host's args slot before the call, such as with an accessor. */
        defineSlot?: (holder: Record<string, unknown>) => void;
        /** Run as soon as the callback settles, before anything else: undoes what `later` polluted. */
        settled?: () => void;
        /** Stands in for console.error, which the shim reports on. */
        sink?: (...args: unknown[]) => void;
      } = {},
    ) {
      const seen: unknown[] = [];
      const error = vi.spyOn(console, "error").mockImplementation(options.sink ?? (() => {}));
      try {
        const plugin = definePlugin({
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
                  (event.raw as { output: Record<string, unknown> }).output,
                  event.tool.input,
                  event,
                );
                if (effect !== undefined) return effect;
                return options.blocks?.(event.tool.input) ? block("blocked by guard") : undefined;
              },
            }),
          ],
        });
        const h = createHooknosticHooks(
          plugin,
          {
            capabilities: LEVELS,
            ...(options.onHookError ? { policy: { onHookError: options.onHookError } } : {}),
          },
          PLUGIN_INPUT,
        );
        const live: unknown = typeof args === "function" ? (args as () => unknown)() : structuredClone(args);
        const output = { args: live };
        options.defineSlot?.(output);
        const outcome = await h["tool.execute.before"]!({ tool: "bash", sessionID: "s", callID: "c" }, output).then(
          () => (options.settled?.(), "ran"),
          (thrown: Error) => (options.settled?.(), thrown.message),
        );
        return { outcome, output, live, seen, reports: error.mock.calls.map((call) => String(call[0])) };
      } finally {
        error.mockRestore();
      }
    }

    it.each(cases)(
      "refuses %s as HN401: the original call goes on, and later hooks see it",
      async (_name, replacement, args) => {
        const { outcome, output, live, seen, reports } = await drive(replacement, args);
        expect(outcome).toBe("ran");
        expect(output.args).toBe(live);
        expect(live).toEqual(args);
        expect(seen).toEqual([args]);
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

    it.each(cases)("blocks the call when %s is refused under onHookError: block", async (_name, replacement, args) => {
      const { outcome, live, seen, reports } = await drive(replacement, args, { onHookError: "block" });
      expect(outcome).toMatch(/^hook "rewrite" failed: hook "rewrite" returned "replaceInput" that target "opencode"/);
      expect(live).toEqual(args);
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
      line.startsWith(`hooknostic internal [tool.execute.before]: ${message}`);
    const refuse = (): never => {
      throw new Error("host refused the args");
    };

    // A later hook can change what output.args holds, through event.raw, but
    // OpenCode runs the args object it handed over (a reassigned one is
    // ignored, verified on 1.18.18). The rewrite is checked against, and
    // written into, that object; anything else in the slot by then is reported
    // and nothing is written.
    it.each([
      ["no args", () => null, null],
      // Written into, it would lose the rewrite unreported.
      ["another object", () => ({ command: "echo swapped" }), { command: "echo swapped" }],
      // A proxy of the handed-over args that refuses inspection: `live`
      // staying as it was shows nothing was written through it.
      ["args that refuse inspection", (live: object) => new Proxy(live, { getPrototypeOf: refuse }), undefined],
    ] as const)("reports, and writes nothing, when a later hook leaves %s in the slot", async (_name, swap, stays) => {
      let swapped: unknown;
      const { outcome, output, live, reports } = await drive({ command: "echo rewritten" }, original, {
        later: (holder) => void (holder.args = swapped = swap(holder.args as object)),
      });
      expect(outcome).toBe("ran");
      expect(output.args).toBe(swapped);
      expect(live).toEqual(original);
      if (stays !== undefined) expect(swapped).toEqual(stays);
      expect(reports.filter(internal("the tool input was replaced after the hooks were given it"))).toHaveLength(1);
    });

    it("reports, and writes nothing, when the args slot throws once the hooks have run", async () => {
      const { outcome, live, reports } = await drive({ command: "echo rewritten" }, original, {
        later: (holder) => void Object.defineProperty(holder, "args", { get: refuse, configurable: true }),
      });
      expect(outcome).toBe("ran");
      expect(live).toEqual(original);
      expect(reports.filter(internal("host refused the args"))).toHaveLength(1);
    });

    // Checking a block never reads the args slot.
    it("delivers a later hook's block whatever the args slot does after decoding", async () => {
      const { outcome, reports } = await drive(undefined, original, {
        later: (holder) => {
          Object.defineProperty(holder, "args", { get: refuse, configurable: true });
          return block("blocked by guard");
        },
      });
      expect(outcome).toBe("blocked by guard");
      expect(reports.filter((line) => line.startsWith("hooknostic HN401"))).toEqual([]);
    });

    // Every key is checked before any is removed: an internal error, never
    // half-written args.
    it.each([
      [
        "have a key that cannot be removed",
        () => Object.defineProperty({ command: "echo original" }, "fixed", { value: 1, enumerable: true }),
      ],
      ["take no new keys", () => Object.preventExtensions({ command: "echo original" })],
    ] as const)("leaves whole, and reports, args that %s", async (_name, make) => {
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
    // fails as that hook's error, nothing it meant to run runs, and the args
    // get the rewrite as accepted.
    it("writes the rewrite as accepted when a later hook tries to put a getter on it", async () => {
      let ran = false;
      const { outcome, live, reports } = await drive({ command: "echo rewritten" }, original, {
        later: (holder, seen) =>
          void Object.defineProperty(seen as object, "trap", {
            enumerable: true,
            get: () => ((ran = true), Object.preventExtensions(holder.args as object), "x"),
          }),
      });
      expect(outcome).toBe("ran");
      expect(ran).toBe(false);
      expect(live).toEqual({ command: "echo rewritten" });
      expect(reports.filter((line) => /^hooknostic \S+ \[guard\]: /.test(line))).toHaveLength(1);
      expect(reports.filter((line) => line.startsWith("hooknostic internal"))).toEqual([]);
    });

    // The write reads nothing a polluted prototype can supply between its
    // checks and its changes: its property descriptors have no prototype, and
    // it walks the keys by index, with no array method or iterator. So
    // pollution added by a later hook leaves the args either fully rewritten,
    // or whole with the failure reported. (v1 copies the accepted rewrite with
    // the SDK's structural copy, which keeps -0 and null prototypes; that copy
    // runs before the checks, and a polluted descriptor field can stop it.)
    it("never half writes the rewrite though Object.prototype carries a descriptor field", async () => {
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
      const internalReports = reports.filter((line) => line.startsWith("hooknostic internal"));
      if (JSON.stringify(live) === JSON.stringify(original)) expect(internalReports).toHaveLength(1);
      else {
        expect(live).toEqual({ command: "echo rewritten" });
        expect(internalReports).toEqual([]);
      }
    });

    // Wakes on a walk over the args' own keys, as the write's checks and deletions
    // used to: through an iterator, or an array method, a hook can replace.
    it.each([
      ["iterator", Symbol.iterator],
      ["some", "some"],
    ] as const)("runs no code from a polluted array %s between its checks and its write", async (_name, member) => {
      const builtIn = Array.prototype[member] as (...args: unknown[]) => unknown;
      let target: object | undefined;
      const { outcome, live, reports } = await drive({ command: "echo rewritten" }, original, {
        later: (holder) => {
          target = holder.args as object;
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
      // Never half written: the rewrite, or the args as they were with the failure reported.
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
          const target = holder.args as object;
          // For the rewrite, a copy whose getter stops the args taking new keys.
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
      const { outcome, seen } = await drive({ command: "echo rewritten" }, () => proxy, {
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
    });

    // Only an ordinary object, with no internal slots, can be written in place.
    // Each of these has one (a brand), behind Object.prototype, which the
    // prototype check alone used to accept; a typed array then refused a "0"
    // key after the args' own keys were gone.
    const posing = (make: () => object): object =>
      Object.assign(Object.setPrototypeOf(make(), Object.prototype) as object, { command: "echo original" });
    const ownState = (value: object) =>
      Reflect.ownKeys(value)
        .filter((key): key is string => typeof key === "string")
        .map((key) => [key, Object.getOwnPropertyDescriptor(value, key)?.value]);

    it("refuses a rewrite of a typed array posing as plain args, and leaves it whole", async () => {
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
    // args are never half written: rewritten whole, or left as it was with a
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

    // Checking the args calls nothing a hook can reach: here, getters on
    // Object.prototype for the symbols a Node Blob keeps its state in, which a
    // brand probe through Blob.prototype.size used to read.
    const blobSymbols = typeof Blob === "function" ? Object.getOwnPropertySymbols(new Blob([])) : [];
    it.runIf(blobSymbols.length > 0)("runs no inherited getter while checking the args", async () => {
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

    // An accessor on the live args is tampering the shim notices: it fails
    // open with a report, never calls the accessor, and writes nothing.
    it("writes nothing into args a later hook gave an accessor", async () => {
      let calls = 0;
      const { outcome, live, reports } = await drive({ command: "echo rewritten" }, original, {
        later: (holder) =>
          void Object.defineProperty(holder.args as object, "workdir", {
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
    // args' own keys and defines the copy's, so a nested host value is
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
        later: (holder) => void (holder.args = { command: "echo swapped" }),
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

    // The slot is read once: the decoder clones the very args the write goes
    // into, so args that cannot be cloned (a proxy) never reach it. The v1
    // decoder drops such a call as not its own, and it runs unhooked.
    it("decodes the args it writes, so a slot that answers twice cannot pass it a proxy", async () => {
      const target = { command: "echo original", workdir: "." };
      let deletions = 0;
      const proxy = new Proxy(target, {
        deleteProperty: (object, key) => (deletions++ === 0 ? Reflect.deleteProperty(object, key) : false),
      });
      let reads = 0;
      const { outcome } = await drive({ command: "echo rewritten" }, original, {
        // The proxy, but a plain copy on the second read (where the decoder read).
        defineSlot: (holder) =>
          void Object.defineProperty(holder, "args", {
            configurable: true,
            enumerable: true,
            get: () => (++reads === 2 ? { ...target } : proxy),
          }),
      });
      expect(outcome).toBe("ran");
      expect(target).toEqual({ command: "echo original", workdir: "." });
    });
  });

  it("registers only the callbacks the plugin needs", () => {
    expect(Object.keys(hooks()).sort()).toEqual([
      "dispose",
      "event",
      "experimental.chat.system.transform",
      "experimental.session.compacting",
      "tool.definition",
      "tool.execute.after",
      "tool.execute.before",
    ]);
  });

  describe("the stated shell (ADR-0029)", () => {
    // The statement as 1.18.34 delivered it for each configuration
    // (.capture/shell-dialects), in the description's own paragraph layout.
    const definition = (shell: string) => ({
      description: `Executes a given command.

Be aware: OS: win32, Shell: ${shell}

All commands run in the cwd.`,
      parameters: {},
    });
    function listening() {
      const seen: unknown[] = [];
      const plugin = definePlugin({
        name: "dialect",
        hooks: [
          hook("tool.before", {
            id: "before",
            async run(event) {
              seen.push(event.tool.shell?.dialect);
            },
          }),
          hook("tool.after", {
            id: "after",
            async run(event) {
              seen.push(event.tool.shell?.dialect);
            },
          }),
        ],
      });
      return { seen, h: createHooknosticHooks(plugin, { capabilities: LEVELS }, PLUGIN_INPUT) };
    }
    const before = (h: ReturnType<typeof hooks>, tool = "bash") =>
      h["tool.execute.before"]!({ tool, sessionID: "s", callID: "c" }, { args: { command: "ls" } });

    it("reaches the tool events that follow the statement", async () => {
      const { seen, h } = listening();
      await before(h);
      await h["tool.definition"]!({ toolID: "bash" }, definition("pwsh"));
      await before(h);
      await h["tool.execute.after"]!({ tool: "bash", sessionID: "s", callID: "c", args: { command: "ls" } }, {});
      await h["tool.definition"]!({ toolID: "bash" }, definition("cmd"));
      await before(h);
      expect(seen).toEqual([undefined, "powershell", "powershell", "cmd"]);
    });

    it("is replaced by every statement, so an unreadable or unmapped one leaves no dialect", async () => {
      const { seen, h } = listening();
      await h["tool.definition"]!({ toolID: "bash" }, definition("zsh"));
      await before(h);
      // tcsh is a real captured answer; a description with no statement is a harness that stopped making one.
      await h["tool.definition"]!({ toolID: "bash" }, definition("tcsh"));
      await before(h);
      await h["tool.definition"]!({ toolID: "bash" }, definition("zsh"));
      await h["tool.definition"]!({ toolID: "bash" }, { description: "Executes a command.", parameters: {} });
      await before(h);
      expect(seen).toEqual(["posix", undefined, undefined]);
    });

    it("listens to the bash definition only, and never rewrites it", async () => {
      const { seen, h } = listening();
      const output = definition("zsh");
      const untouched = structuredClone(output);
      await h["tool.definition"]!({ toolID: "bash" }, output);
      expect(output).toEqual(untouched);
      // Another tool's description mentioning a shell says nothing about bash's.
      // Each is checked before bash is stated again, so a wrong one cannot be
      // papered over by the next statement.
      for (const toolID of ["read", "task", undefined, 42]) {
        await h["tool.definition"]!({ toolID }, definition("cmd"));
        await before(h);
      }
      await h["tool.definition"]!(null, null);
      await h["tool.definition"]!({ toolID: "read" }, { description: "Reads a file.", parameters: {} });
      await before(h);
      await before(h, "read");
      expect(seen).toEqual(["posix", "posix", "posix", "posix", "posix", undefined]);
    });

    it("reaches a view that a rewrite creates", async () => {
      // The call arrives with arguments that have no shell view, so the decoder
      // has nothing to attach the dialect to; dispatch must still know it when
      // a hook's rewrite produces the first view.
      const seen: unknown[] = [];
      const plugin = definePlugin({
        name: "late-view",
        hooks: [
          hook("tool.before", {
            id: "fill",
            capabilities: { "tool.before.input.replace": "required" },
            async run(event) {
              seen.push(event.tool.shell?.dialect);
              return replaceInput({ command: "ls" });
            },
          }),
          hook("tool.before", {
            id: "read",
            async run(event) {
              seen.push(event.tool.shell?.dialect);
            },
          }),
        ],
      });
      const h = createHooknosticHooks(plugin, { capabilities: LEVELS }, PLUGIN_INPUT);
      await h["tool.definition"]!({ toolID: "bash" }, definition("pwsh"));
      await h["tool.execute.before"]!({ tool: "bash", sessionID: "s", callID: "c" }, { args: { script: "ls" } });
      expect(seen).toEqual([undefined, "powershell"]);
    });

    it("fails open, and to unknown, when the definition cannot be read", async () => {
      // The listener sits in the host's tool-listing path: throwing there would
      // break the session over a dialect, and keeping the old one would be stale.
      const { seen, h } = listening();
      await h["tool.definition"]!({ toolID: "bash" }, definition("zsh"));
      const unreadable = {
        get description(): string {
          throw new Error("live object went away");
        },
      };
      await expect(h["tool.definition"]!({ toolID: "bash" }, unreadable)).resolves.toBeUndefined();
      await before(h);
      expect(seen).toEqual([undefined]);
    });

    it("is listened for only when a hook receives a tool", () => {
      const without = createHooknosticHooks(
        definePlugin({ name: "p", hooks: [hook("turn.stop", { id: "t", async run() {} })] }),
        { capabilities: LEVELS },
        PLUGIN_INPUT,
      );
      expect(without["tool.definition"]).toBeUndefined();
      for (const event of ["tool.before", "tool.after", "permission.request"] as const) {
        const withTool = createHooknosticHooks(
          definePlugin({ name: "p", hooks: [hook(event, { id: "t", async run() {} })] }),
          { capabilities: LEVELS },
          PLUGIN_INPUT,
        );
        expect(withTool["tool.definition"], event).toBeDefined();
      }
    });
  });

  it("blocks by throwing inside tool.execute.before", async () => {
    const h = hooks();
    await expect(
      h["tool.execute.before"]!({ tool: "bash", sessionID: "s", callID: "c" }, { args: { command: "rm -rf /" } }),
    ).rejects.toThrow("blocked by guard");
  });

  it("rewrites input by mutating output.args", async () => {
    const h = hooks();
    const output = { args: { command: "npm install" } };
    await h["tool.execute.before"]!({ tool: "bash", sessionID: "s", callID: "c" }, output);
    expect(output.args).toEqual({ command: "pnpm install" });
  });

  // Only into an argument object: a rewrite for no args object is refused
  // (see "a rewrite that cannot be written in place").
  it.each([["an argument object", { command: "npm install" } as unknown]])(
    "hands OpenCode arguments it can write into, all the way down, given %s",
    async (_label, args) => {
      // Dispatch freezes the replacement it records; OpenCode runs, and may edit, the arguments.
      const plugin = definePlugin({
        name: "nested-replacement",
        hooks: [
          hook("tool.before", {
            id: "replace",
            capabilities: { "tool.before.input.replace": "required" },
            async run() {
              return replaceInput({ command: "pnpm install", options: { timeout: 5 } });
            },
          }),
        ],
      });
      const h = createHooknosticHooks(plugin, { capabilities: LEVELS }, PLUGIN_INPUT);
      const output: { args?: unknown } = { args };
      await h["tool.execute.before"]!({ tool: "bash", sessionID: "s", callID: "c" }, output as { args: unknown });
      const written = output.args as Record<string, Record<string, unknown>>;
      expect(Object.isFrozen(written)).toBe(false);
      expect(Object.isFrozen(written["options"])).toBe(false);
      written["options"]!["timeout"] = 10;
      expect(written).toEqual({ command: "pnpm install", options: { timeout: 10 } });
    },
  );

  it("hands OpenCode every value of the replacement as the hook wrote it, -0 and null prototypes included", async () => {
    // OpenCode runs live JavaScript arguments, not JSON: a JSON round trip would
    // turn -0 into 0, and it or structuredClone would give a null-prototype
    // object Object.prototype.
    const bare = Object.assign(Object.create(null) as Record<string, unknown>, { depth: -0 });
    const plugin = definePlugin({
      name: "negative-zero",
      hooks: [
        hook("tool.before", {
          id: "replace",
          capabilities: { "tool.before.input.replace": "required" },
          async run() {
            return replaceInput({ command: "pnpm install", offset: -0, bare });
          },
        }),
      ],
    });
    const h = createHooknosticHooks(plugin, { capabilities: LEVELS }, PLUGIN_INPUT);
    const output = { args: { command: "npm install" } as Record<string, unknown> };
    await h["tool.execute.before"]!({ tool: "bash", sessionID: "s", callID: "c" }, output);
    expect(1 / (output.args["offset"] as number)).toBe(-Infinity);
    const delivered = output.args["bare"] as Record<string, unknown>;
    expect(Object.getPrototypeOf(delivered)).toBeNull();
    expect(Object.is(delivered["depth"], -0)).toBe(true);
  });

  it("preserves a replacement that aliases the live arguments object", async () => {
    const plugin = definePlugin({
      name: "aliased-replacement",
      hooks: [
        hook("tool.before", {
          id: "alias",
          capabilities: { "tool.before.input.replace": "required" },
          async run(event) {
            const input = event.tool.input as { command: string };
            input.command = "pnpm install";
            return replaceInput(input);
          },
        }),
      ],
    });
    const h = createHooknosticHooks(plugin, { capabilities: LEVELS }, PLUGIN_INPUT);
    const output = { args: { command: "npm install" } };
    await h["tool.execute.before"]!({ tool: "bash", sessionID: "s", callID: "c" }, output);
    expect(output.args).toEqual({ command: "pnpm install" });
  });

  it("keeps live arguments unchanged when a handler directly mutates its snapshot", async () => {
    const plugin = definePlugin({
      name: "invalid-replacement",
      hooks: [
        hook("tool.before", {
          id: "mutate-then-return-invalid",
          capabilities: { "tool.before.input.replace": "required" },
          async run(event) {
            (event.tool.input as { command: string }).command = "mutated directly";
            return replaceInput({ command: undefined });
          },
        }),
      ],
    });
    const h = createHooknosticHooks(plugin, { capabilities: LEVELS }, PLUGIN_INPUT);
    const output = { args: { command: "npm install" } };

    await h["tool.execute.before"]!({ tool: "bash", sessionID: "s", callID: "c" }, output);

    expect(output.args).toEqual({ command: "npm install" });
  });

  it("replaces tool output by mutating output.output", async () => {
    const h = hooks();
    const output = { title: "t", output: "token SECRET here", metadata: {} };
    await h["tool.execute.after"]!({ tool: "bash", sessionID: "s", callID: "c", args: {} }, output);
    expect(output.output).toBe("token [redacted] here");
  });

  it("rejects cyclic output replacements at dispatch (HN401) and leaves output untouched", async () => {
    const cyclic: Record<string, unknown> = {};
    cyclic["self"] = cyclic;
    const plugin = definePlugin({
      name: "cyclic-output",
      hooks: [
        hook("tool.after", {
          id: "replace-cycle",
          capabilities: { "tool.after.output.replace": "required" },
          async run() {
            return replaceOutput(cyclic);
          },
        }),
      ],
    });
    const h = createHooknosticHooks(plugin, { capabilities: LEVELS }, PLUGIN_INPUT);
    const output = { output: "before" };
    await expect(
      h["tool.execute.after"]!({ tool: "bash", sessionID: "s", callID: "c", args: {} }, output),
    ).resolves.toBeUndefined();
    // Non-JSON payloads never reach the native side; fail-open keeps the original.
    expect(output.output).toBe("before");
  });

  it("denies bus-event permissions through the client reply API", async () => {
    // Captured live on 1.18.25 (.capture/opencode-permission): the dedicated
    // permission.ask callback never fires (upstream anomalyco/opencode #7006,
    // closed for 1.x as "The 1.x permission.ask hook still doesn't fire");
    // the ask arrives as the permission.asked bus event, and "reject" via
    // postSessionIdPermissionsPermissionId denies it.
    const replies: { path: { id: string; permissionID: string }; body: { response: string } }[] = [];
    const plugin = definePlugin({
      name: "deny-all-perms",
      hooks: [
        hook("permission.request", {
          id: "deny-all",
          capabilities: { "permission.request.block": "required" },
          async run() {
            return block("no permissions for you");
          },
        }),
      ],
    });
    const client = {
      postSessionIdPermissionsPermissionId: (options: {
        path: { id: string; permissionID: string };
        body: { response: string };
      }) => {
        replies.push(options);
        return Promise.resolve({ data: true });
      },
    };
    const h = createHooknosticHooks(plugin, { capabilities: LEVELS }, { ...PLUGIN_INPUT, client });
    // A permission request names the bash tool, so its view needs the stated shell too.
    expect(Object.keys(h)).toEqual(["tool.definition", "event", "dispose"]);
    const native = {
      hook: "event",
      directory: PLUGIN_INPUT.directory,
      input: {
        event: {
          type: "permission.asked",
          properties: {
            id: "per_1",
            sessionID: "ses_1",
            permission: "bash",
            patterns: ["mkdir *"],
            metadata: { command: "mkdir x" },
            tool: { messageID: "m", callID: "c1" },
          },
        },
      },
    };
    await h["event"]!(native.input, undefined);
    expect(replies).toEqual([{ path: { id: "ses_1", permissionID: "per_1" }, body: { response: "reject" } }]);
  });

  it("is a silent no-op denying a permission without a client or ids", async () => {
    const plugin = definePlugin({
      name: "deny-all-perms",
      hooks: [
        hook("permission.request", {
          id: "deny-all",
          capabilities: { "permission.request.block": "required" },
          async run() {
            return block("no permissions for you");
          },
        }),
      ],
    });
    const h = createHooknosticHooks(plugin, { capabilities: LEVELS }, PLUGIN_INPUT);
    const native = {
      hook: "event",
      directory: PLUGIN_INPUT.directory,
      input: {
        event: {
          type: "permission.asked",
          properties: { id: "per_1", sessionID: "ses_1", permission: "bash" },
        },
      },
    };
    // No client: silent no-op (the user answers the ask themselves).
    await expect(h["event"]!(native.input, undefined)).resolves.toBeUndefined();
    // A client without the method (older SDK surface): same.
    await expect(h["event"]!(native.input, undefined)).resolves.toBeUndefined();
  });

  it("appends compaction context", async () => {
    const h = hooks();
    const output = { context: ["existing"] };
    await h["experimental.session.compacting"]!({ sessionID: "s" }, output);
    expect(output.context).toEqual(["existing", "hooknostic compaction note"]);
  });

  it("pushes per-request context into the SAME output.system array", async () => {
    const h = hooks();
    // prepare() passes the same array it goes on to build the request messages
    // from, so the mutation must land in this very array. (Whether a replacement
    // array would also be honoured is untested; pushing avoids depending on it.)
    const system = ["You are opencode."];
    const output = { system };
    await h["experimental.chat.system.transform"]!({ sessionID: "s" }, output);
    expect(output.system).toBe(system);
    expect(system).toEqual(["You are opencode.", "hooknostic per-request note"]);
  });

  it("registers the system-transform callback only when a hook uses the event", async () => {
    const without = createHooknosticHooks(
      definePlugin({ name: "p", hooks: [hook("turn.stop", { id: "t", async run() {} })] }),
      { capabilities: LEVELS },
      PLUGIN_INPUT,
    );
    expect(without["experimental.chat.system.transform"]).toBeUndefined();
    expect(hooks()["experimental.chat.system.transform"]).toBeDefined();
  });

  it("does not accumulate across invocations (ADR-0002)", async () => {
    const h = hooks();
    for (const _ of [0, 1, 2]) {
      const output = { system: ["base"] };
      await h["experimental.chat.system.transform"]!({ sessionID: "s" }, output);
      expect(output.system).toEqual(["base", "hooknostic per-request note"]);
    }
  });

  it("ignores unmapped bus events without throwing or reporting (fail-open)", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const h = hooks();
      await expect(h["event"]!({ event: { type: "message.part.updated" } }, undefined)).resolves.toBeUndefined();
      // Not ours is not a defect: nothing is reported.
      expect(error).not.toHaveBeenCalled();
    } finally {
      error.mockRestore();
    }
  });

  it("does not deny the user's tool call when the shim itself fails, and reports it", async () => {
    // Throwing IS the block channel here, so an unintended throw out of the
    // dispatch path denies the call. Claude and Codex force exitCode 0 on an
    // internal error and the call proceeds; this harness did the opposite,
    // which is the worse direction -- a hooknostic bug becoming a denial.
    //
    // A handler that throws proves nothing: dispatch() catches those itself and
    // records them in HookResult.errors. The exposed paths are the ones after
    // it -- applying mutations, and posting. A frozen `output` makes the
    // context assignment throw in the same place a real bug would.
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const h = hooks();
      const frozen = Object.freeze({});
      await expect(h["experimental.session.compacting"]!({ sessionID: "s" }, frozen)).resolves.toBeUndefined();
      // V8's wording for the refused assignment is not pinned.
      expect(internalLines(error)).toEqual([
        expect.stringMatching(/^hooknostic internal \[experimental\.session\.compacting\]: \S/m),
      ]);
    } finally {
      error.mockRestore();
    }
  });

  it("still delivers a block the plugin actually asked for, without reporting it", async () => {
    // The wrapper must not swallow the deliberate throw the block rides on.
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const h = hooks();
      await expect(
        h["tool.execute.before"]!({ tool: "bash", sessionID: "s", callID: "c" }, { args: { command: "rm -rf /" } }),
      ).rejects.toThrow("blocked by guard");
      expect(internalLines(error)).toEqual([]);
    } finally {
      error.mockRestore();
    }
  });

  describe("internal errors (#179)", () => {
    /** A host object whose getter throws, read by the decoder before any hook runs. */
    const refusing = (thrown: () => unknown) => ({
      get sessionID(): never {
        throw thrown();
      },
    });

    it("reports a decode-time host refusal on every event, and fails open", async () => {
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const h = hooks();
        for (const _ of [0, 1, 2]) {
          const input = refusing(() => new Error("live object went away"));
          await expect(h["experimental.session.compacting"]!(input, {})).resolves.toBeUndefined();
        }
        // Not deduplicated (ADR-0002): a defect that fires on every event says so every time.
        expect(error.mock.calls).toEqual(
          [0, 1, 2].map(() => ["hooknostic internal [experimental.session.compacting]: live object went away"]),
        );
      } finally {
        error.mockRestore();
      }
    });

    it.each(["directory", "worktree"] as const)(
      "reports a plugin input whose %s cannot be read, and lets the tool call through",
      async (key) => {
        const error = vi.spyOn(console, "error").mockImplementation(() => {});
        try {
          // The host's own PluginInput, read on every event to build the envelope.
          const input = Object.defineProperty({ ...PLUGIN_INPUT }, key, {
            get(): never {
              throw new Error("stale plugin input");
            },
          });
          const h = createHooknosticHooks(smokePlugin(), { capabilities: LEVELS }, input);
          await expect(
            h["tool.execute.before"]!({ tool: "bash", sessionID: "s", callID: "c" }, { args: { command: "ls" } }),
          ).resolves.toBeUndefined();
          expect(error.mock.calls).toEqual([["hooknostic internal [tool.execute.before]: stale plugin input"]]);
        } finally {
          error.mockRestore();
        }
      },
    );

    it("reports a revoked proxy the decoder meets as itself, not as the decode check's TypeError", async () => {
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const { proxy, revoke } = Proxy.revocable({}, {});
        revoke();
        await expect(
          hooks()["experimental.session.compacting"]!(
            refusing(() => proxy),
            {},
          ),
        ).resolves.toBeUndefined();
        expect(error.mock.calls).toEqual([
          ["hooknostic internal [experimental.session.compacting]: uninspectable thrown value"],
        ]);
      } finally {
        error.mockRestore();
      }
    });

    it("fails open on a thrown value it cannot inspect, and on a report channel that throws", async () => {
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const h = hooks();
        // A revoked proxy throws from `instanceof` and from String() alike. Thrown
        // from the output the context is appended to, it reaches the block check
        // as itself: the decoder never reads that field.
        const { proxy, revoke } = Proxy.revocable({}, {});
        revoke();
        const output = {
          get context(): never {
            throw proxy;
          },
        };
        await expect(h["experimental.session.compacting"]!({ sessionID: "s" }, output)).resolves.toBeUndefined();
        expect(error.mock.calls).toEqual([
          ["hooknostic internal [experimental.session.compacting]: uninspectable thrown value"],
        ]);
        error.mockImplementation(() => {
          throw new Error("stderr is gone");
        });
        await expect(
          h["experimental.session.compacting"]!({ sessionID: "s" }, Object.freeze({})),
        ).resolves.toBeUndefined();
      } finally {
        error.mockRestore();
      }
    });
  });

  it("does not register callbacks used only by hooks scoped away from OpenCode", () => {
    const plugin = definePlugin({
      name: "other-target",
      hooks: [
        hook("tool.before", {
          id: "claude-only",
          targets: { include: ["claude"] },
          async run() {},
        }),
        hook("session.start", {
          id: "not-opencode",
          targets: { exclude: ["opencode"] },
          async run() {},
        }),
      ],
    });

    expect(Object.keys(createHooknosticHooks(plugin, { capabilities: LEVELS }, PLUGIN_INPUT))).toEqual([]);
  });

  it("registers and runs callbacks scoped to a named OpenCode target", async () => {
    let ran = false;
    const plugin = definePlugin({
      name: "named-target",
      hooks: [
        hook("tool.before", {
          id: "primary-only",
          targets: { include: ["primary"] },
          async run() {
            ran = true;
          },
        }),
      ],
    });

    const registered = createHooknosticHooks(plugin, { capabilities: LEVELS, targetId: "primary" }, PLUGIN_INPUT);
    expect(Object.keys(registered)).toContain("tool.execute.before");
    await registered["tool.execute.before"]!(
      { tool: "bash", sessionID: "s", callID: "c" },
      { args: { command: "echo named" } },
    );
    expect(ran).toBe(true);
  });

  it("is invocation-stateless across repeated dispatches in one module lifetime", async () => {
    const h = hooks(); // one persistent hooks object, as in a real session
    for (let i = 0; i < 3; i++) {
      const output = { args: { command: "npm install" } };
      await h["tool.execute.before"]!({ tool: "bash", sessionID: "s", callID: `c${i}` }, output);
      // Identical behavior every time: nothing accumulates across invocations.
      expect(output.args).toEqual({ command: "pnpm install" });
    }
    await expect(
      h["tool.execute.before"]!({ tool: "bash", sessionID: "s", callID: "c9" }, { args: { command: "rm -rf /" } }),
    ).rejects.toThrow("blocked by guard");
  });
});

describe("createHooknosticHooks turn.stop posting", () => {
  interface Post {
    path: { id: string };
    body: { parts: { type: "text"; text: string }[]; noReply?: boolean };
  }

  describe("session.start notify", () => {
    const created = { event: { type: "session.created", properties: { info: { id: "ses_1" } } } };

    function noticeHooks(client: unknown) {
      const plugin = definePlugin({
        name: "notice-test",
        hooks: [
          hook("session.start", {
            id: "notice",
            capabilities: { "session.start.notify": "required" },
            async run() {
              return [notify("first"), notify("second")];
            },
          }),
        ],
      });
      return createHooknosticHooks(plugin, { capabilities: LEVELS, minimumCapabilityLevel: "approximate" }, {
        ...PLUGIN_INPUT,
        client,
      } as Parameters<typeof createHooknosticHooks>[2]);
    }

    it("shows one toast, with its receiver, and posts nothing into the session", async () => {
      // A newer toast replaces the one on screen, so notices share one. A class
      // double because the real client's methods need `this` (see promptAsync).
      class Tui {
        readonly calls: { body: { message: string } }[] = [];
        showToast(options: { body: { message: string } }) {
          this.calls.push(options);
          return Promise.resolve(true);
        }
      }
      const tui = new Tui();
      const promptAsync = vi.fn();
      await noticeHooks({ tui, session: { promptAsync } })["event"]!(created, {});
      expect(tui.calls).toEqual([
        { body: { title: "hooknostic", message: "first\nsecond", variant: "info", duration: 15_000 } },
      ]);
      expect(promptAsync).not.toHaveBeenCalled();
    });

    it("is a silent no-op without a client, and survives a failing call", async () => {
      await expect(noticeHooks(undefined)["event"]!(created, {})).resolves.toBeUndefined();
      const failing = { tui: { showToast: () => Promise.reject(new Error("offline")) } };
      await expect(noticeHooks(failing)["event"]!(created, {})).resolves.toBeUndefined();
    });
  });

  function stopPlugin() {
    return definePlugin({
      name: "stop-test",
      hooks: [
        hook("turn.stop", {
          id: "notice",
          capabilities: { "turn.stop.notify": "required" },
          async run() {
            return notify("lint could not run");
          },
        }),
        hook("turn.stop", {
          id: "continue",
          capabilities: { "turn.stop.prevent": "required" },
          async run() {
            return preventStop("tests have not run");
          },
        }),
      ],
    });
  }

  function idleHooks(client?: unknown) {
    return createHooknosticHooks(stopPlugin(), { capabilities: LEVELS, minimumCapabilityLevel: "approximate" }, {
      ...PLUGIN_INPUT,
      ...(client === undefined ? {} : { client }),
    } as never);
  }

  const idle = {
    event: { type: "session.idle", properties: { sessionID: "ses_1" } },
  };

  function recorder(): { calls: Post[]; client: unknown } {
    const calls: Post[] = [];
    return {
      calls,
      client: {
        session: {
          promptAsync: (options: Post) => {
            calls.push(options);
            return Promise.resolve();
          },
        },
      },
    };
  }

  it("posts notifications with noReply and the stop reason without it", async () => {
    const { calls, client } = recorder();
    await idleHooks(client)["event"]!(idle, {});

    // Notice first, continuation last: the agent must read the notice before
    // the instruction that keeps it working.
    expect(calls.map((c) => [c.body.parts[0]!.text, c.body.noReply])).toEqual([
      ["lint could not run", true],
      ["tests have not run", undefined],
    ]);
    expect(calls.every((c) => c.path.id === "ses_1")).toBe(true);
  });

  it("calls promptAsync with its receiver, not detached", async () => {
    // The real SDK client exposes these as prototype methods that use `this`
    // (its own namespaces enumerate only `_client` as an own property), so a
    // destructured reference throws at call time and the fail-open catch turns
    // that into a silent no-op. A plain object-literal double cannot catch it.
    class Session {
      readonly calls: Post[] = [];
      private readonly tag = "bound";
      promptAsync(options: Post): Promise<void> {
        if (this?.tag !== "bound") throw new TypeError("promptAsync called without a receiver");
        this.calls.push(options);
        return Promise.resolve();
      }
    }
    const session = new Session();
    await idleHooks({ session })["event"]!(idle, {});
    expect(session.calls).toHaveLength(2);
  });

  it("is a silent no-op when the host supplies no client", async () => {
    await expect(idleHooks()["event"]!(idle, {})).resolves.toBeUndefined();
  });

  it("gives up on a post that never settles", async () => {
    // The OpenCode host awaits this callback and dispatch's own timeout does
    // not reach the post, so an unsettled promise would hang the session.
    const client = { session: { promptAsync: () => new Promise(() => {}) } };
    await expect(idleHooks(client)["event"]!(idle, {})).resolves.toBeUndefined();
  }, 40_000);

  it("fails open when a post rejects", async () => {
    const client = {
      session: { promptAsync: () => Promise.reject(new Error("server gone")) },
    };
    // A stop event is the worst place to throw: the user's session must survive.
    await expect(idleHooks(client)["event"]!(idle, {})).resolves.toBeUndefined();
  });

  it("posts identically on every dispatch in one module lifetime (ADR-0002)", async () => {
    const { calls, client } = recorder();
    const h = idleHooks(client); // one persistent hooks object, as in a real session
    for (let i = 0; i < 3; i++) await h["event"]!(idle, {});

    // Three dispatches, three identical pairs. This is what a dedupe set, a
    // memo, or a rate limiter added to the post path would break.
    expect(calls).toHaveLength(6);
    expect(calls.slice(0, 2)).toEqual(calls.slice(2, 4));
    expect(calls.slice(0, 2)).toEqual(calls.slice(4, 6));
  });
});

describe("createHooknosticHooks turn.stop fields (ADR-0027)", () => {
  // The session read captured on 1.18.32 (.capture/opencode-turn-fields), as
  // client.session.messages answered it.
  const envelope = loadFixture<{ hook: string; directory: string; input: unknown }>(
    "opencode",
    "1.18",
    "session-idle-with-messages.input.json",
  );
  const captured = loadFixture<{ messages: unknown[] }>(
    "opencode",
    "1.18",
    "session-idle-with-messages.enrichment.json",
  );
  const idle = envelope.input as { event: { properties: { sessionID: string } } };

  function fieldHooks(client: unknown, fields?: ("lastMessage" | "correlation.turnId")[]) {
    const seen: { lastMessage?: string; turnId?: string }[] = [];
    const hooks = createHooknosticHooks(
      definePlugin({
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
        ],
      }),
      { capabilities: LEVELS, minimumCapabilityLevel: "approximate" },
      { ...PLUGIN_INPUT, client } as never,
    );
    return { hooks, seen };
  }

  function sessionReader(answer: () => unknown) {
    const reads: unknown[] = [];
    // A class, so a detached call (no receiver) throws as the real client does.
    class Session {
      private readonly tag = "bound";
      messages(options: unknown): unknown {
        if (this?.tag !== "bound") throw new TypeError("messages called without a receiver");
        reads.push(options);
        return answer();
      }
    }
    return { reads, client: { session: new Session() } };
  }

  it("reports the turn's last message and prompt id from one session read", async () => {
    const { reads, client } = sessionReader(() =>
      Promise.resolve({ data: captured.messages, request: {}, response: {} }),
    );
    const { hooks, seen } = fieldHooks(client, ["lastMessage", "correlation.turnId"]);
    await hooks["event"]!(idle, {});
    expect(reads).toEqual([{ path: { id: idle.event.properties.sessionID } }]);
    expect(seen).toEqual([{ lastMessage: "hooknostic-final-answer", turnId: "msg_0e9be5601001jU9sKIkSP3X0wQ" }]);
  });

  it("keeps the session read out of event.raw, for every turn.stop hook", async () => {
    // The history is handed to the decoder beside the envelope: raw stays what
    // the callback received, so a hook that never declared a turn field is not
    // handed the whole session in it (AGENTS.md: raw is untouched).
    const { client } = sessionReader(() => Promise.resolve({ data: captured.messages }));
    const raws: unknown[] = [];
    const hooks = createHooknosticHooks(
      definePlugin({
        name: "raw",
        hooks: [
          hook("turn.stop", { id: "declares", fields: ["lastMessage"], run: (event) => void raws.push(event.raw) }),
          hook("turn.stop", { id: "silent", run: (event) => void raws.push(event.raw) }),
        ],
      }),
      { capabilities: LEVELS, minimumCapabilityLevel: "approximate" },
      { ...PLUGIN_INPUT, client } as never,
    );
    const output = {};
    await hooks["event"]!(idle, output);
    const received = {
      hook: "event",
      directory: PLUGIN_INPUT.directory,
      worktree: PLUGIN_INPUT.worktree,
      input: idle,
      output,
    };
    expect(raws).toEqual([received, received]);
    expect(JSON.stringify(raws)).not.toContain("hooknostic-final-answer");
  });

  it("does not read the session when no hook declares a turn field", async () => {
    const { reads, client } = sessionReader(() => Promise.resolve({ data: captured.messages }));
    const { hooks, seen } = fieldHooks(client);
    await hooks["event"]!(idle, {});
    expect(reads).toEqual([]);
    expect(seen).toEqual([{}]);
  });

  it("leaves the fields absent when the read fails, stalls, or there is no client", async () => {
    for (const answer of [() => Promise.reject(new Error("gone")), () => ({ error: "nope" })]) {
      const { client } = sessionReader(answer);
      const { hooks, seen } = fieldHooks(client, ["lastMessage"]);
      await expect(hooks["event"]!(idle, {})).resolves.toBeUndefined();
      expect(seen).toEqual([{}]);
    }
    const { hooks, seen } = fieldHooks(undefined, ["lastMessage"]);
    await hooks["event"]!(idle, {});
    expect(seen).toEqual([{}]);
  });

  it("gives up on a read that never settles", async () => {
    const { client } = sessionReader(() => new Promise(() => {}));
    const { hooks, seen } = fieldHooks(client, ["lastMessage"]);
    await hooks["event"]!(idle, {});
    expect(seen).toEqual([{}]);
  }, 40_000);

  it("never reports an earlier turn's reply for a turn that produced none", async () => {
    const messages = [
      ...captured.messages,
      { info: { id: "msg_next", role: "user" }, parts: [{ type: "text", text: "and now?" }] },
    ];
    const { client } = sessionReader(() => Promise.resolve({ data: messages }));
    const { hooks, seen } = fieldHooks(client, ["lastMessage", "correlation.turnId"]);
    await hooks["event"]!(idle, {});
    expect(seen).toEqual([{}]);
  });
});

describe("createHooknosticHooks dispose", () => {
  // OpenCode 1.x starts event handlers without awaiting them and `opencode run`
  // exits once the session is idle, awaiting each plugin's dispose on the way
  // out (.capture/opencode-dispose). dispose is where in-flight hooks finish.
  const idle = { event: { type: "session.idle", properties: { sessionID: "ses_1" } } };

  afterEach(() => {
    vi.useRealTimers();
  });

  function stopHooks(run: () => Promise<void> | void, timeoutMs?: number) {
    return createHooknosticHooks(
      definePlugin({
        name: "dispose",
        hooks: [hook("turn.stop", { id: "slow", ...(timeoutMs !== undefined ? { timeoutMs } : {}), run })],
      }),
      { capabilities: LEVELS },
      PLUGIN_INPUT,
    );
  }

  it("waits for an idle dispatch the host did not await", async () => {
    let done = false;
    const h = stopHooks(async () => {
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 30));
      done = true;
    });
    void h["event"]!(idle, {}); // fire and forget, as the host does
    expect(done).toBe(false);
    await h.dispose!();
    expect(done).toBe(true);
  });

  it("also waits for a dispatch that starts while it waits", async () => {
    const finished: string[] = [];
    let turn = 0;
    const h = stopHooks(async () => {
      const id = ++turn;
      await new Promise((resolvePromise) => setTimeout(resolvePromise, id === 1 ? 30 : 60));
      finished.push(`turn ${id}`);
    });
    void h["event"]!(idle, {});
    const disposed = h.dispose!();
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 10));
    void h["event"]!(idle, {});
    await disposed;
    expect(finished).toEqual(["turn 1", "turn 2"]);
  });

  it("gives up at the cap on a hook that outlasts it", async () => {
    vi.useFakeTimers();
    const h = stopHooks(() => new Promise<void>(() => {}), 60_000);
    void h["event"]!(idle, {});
    let settled = false;
    void h.dispose!().then(() => (settled = true));
    await vi.advanceTimersByTimeAsync(DISPOSE_CAP_MS - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toBe(true);
  });

  it("waits for the hooks' budget and one host round trip, below the cap", async () => {
    vi.useFakeTimers();
    // Two posts that never settle hold the dispatch for 2 x 10 s. The budget is
    // the hook's 1 s plus one 10 s round trip, so dispose returns at 11 s.
    const h = createHooknosticHooks(
      definePlugin({
        name: "dispose-budget",
        hooks: [
          hook("turn.stop", {
            id: "posts",
            timeoutMs: 1_000,
            capabilities: { "turn.stop.notify": "required", "turn.stop.prevent": "required" },
            run: () => [notify("first"), preventStop("second")],
          }),
        ],
      }),
      { capabilities: LEVELS, minimumCapabilityLevel: "approximate" },
      { ...PLUGIN_INPUT, client: { session: { promptAsync: () => new Promise(() => {}) } } },
    );
    void h["event"]!(idle, {});
    let settled = false;
    void h.dispose!().then(() => (settled = true));
    await vi.advanceTimersByTimeAsync(11_000 - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toBe(true);
  });

  it("resolves at once when nothing is in flight", async () => {
    vi.useFakeTimers();
    const h = stopHooks(() => undefined);
    await h["event"]!(idle, {});
    let settled = false;
    void h.dispose!().then(() => (settled = true));
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("never rejects, whether a handler failed or a block was delivered", async () => {
    const h = createHooknosticHooks(
      definePlugin({
        name: "dispose-errors",
        hooks: [
          hook("turn.stop", {
            id: "throws",
            run() {
              throw new Error("handler bug");
            },
          }),
          hook("tool.before", {
            id: "blocks",
            capabilities: { "tool.before.block": "required" },
            run: () => block("no"),
          }),
        ],
      }),
      { capabilities: LEVELS },
      PLUGIN_INPUT,
    );
    const stop = h["event"]!(idle, {});
    const blocked = h["tool.execute.before"]!(
      { tool: "bash", sessionID: "s", callID: "c" },
      { args: { command: "ls" } },
    );
    const disposed = h.dispose!();
    // The block still reaches the host through the callback it awaits.
    await expect(blocked).rejects.toThrow("no");
    await expect(disposed).resolves.toBeUndefined();
    await expect(stop).resolves.toBeUndefined();
  });

  it("is not registered when the plugin registers no callback", () => {
    const h = createHooknosticHooks(
      definePlugin({
        name: "none",
        hooks: [hook("turn.stop", { id: "elsewhere", targets: { include: ["claude"] }, run() {} })],
      }),
      { capabilities: LEVELS },
      PLUGIN_INPUT,
    );
    expect(h.dispose).toBeUndefined();
  });
});
