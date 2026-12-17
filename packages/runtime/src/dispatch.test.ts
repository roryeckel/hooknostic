import { describe, expect, it } from "vitest";

import type {
  CapabilityId,
  CapabilitySet,
  HookEvent,
  RuntimePolicy,
  ToolAfterEvent,
  ToolBeforeEvent,
} from "@hooknostic/sdk";
import {
  addContext,
  block,
  blockContinuation,
  fileCodec,
  hook,
  notify,
  preventStop,
  replaceInput,
  replaceOutput,
  requestApproval,
  shellCodec,
  updateShell,
} from "@hooknostic/sdk";

import type { CapabilityLevels } from "./dispatch.js";
import {
  contextAdditions,
  createCapabilitySet,
  dispatch,
  notifications,
  replacedInput,
  replacedOutput,
  terminalEffect,
} from "./dispatch.js";

const FULL: CapabilityLevels = {
  "tool.before.observe": "exact",
  "tool.before.block": "exact",
  "tool.before.requestApproval": "exact",
  "tool.before.input.replace": "exact",
  "tool.before.context.add": "exact",
  "tool.after.observe": "exact",
  "tool.after.output.replace": "exact",
  "tool.after.blockContinuation": "exact",
  "turn.stop.observe": "exact",
  "turn.stop.prevent": "exact",
  "turn.stop.notify": "exact",
  "session.end.observe": "exact",
};

function turnStop(): HookEvent {
  return {
    schemaVersion: 1,
    event: "turn.stop",
    harness: { id: "fake", nativeEvent: "Stop" },
    session: { cwd: "C:/repo" },
    correlation: {},
    raw: {},
  } satisfies HookEvent;
}

function toolBefore(input: unknown): ToolBeforeEvent {
  return {
    schemaVersion: 1,
    event: "tool.before",
    harness: { id: "fake", version: "1.0.0", nativeEvent: "PreToolUse" },
    session: { id: "s", cwd: "C:/repo" },
    correlation: { toolCallId: "t1" },
    raw: { native: true },
    tool: { kind: "shell", nativeName: "Bash", input },
  };
}

function toolAfter(output: unknown): ToolAfterEvent {
  return {
    schemaVersion: 1,
    event: "tool.after",
    harness: { id: "fake", nativeEvent: "PostToolUse" },
    session: { cwd: "C:/repo" },
    correlation: {},
    raw: {},
    tool: { kind: "shell", nativeName: "Bash", input: { command: "ls" } },
    output,
  };
}

const OPTIONS = { targetId: "fake", harness: { id: "fake" }, capabilities: FULL };

describe("dispatch composition (ADR-0003)", () => {
  it("runs handlers sequentially with immediate input-mutation visibility", async () => {
    const seen: string[] = [];
    const hooks = [
      hook("tool.before", {
        id: "first",
        capabilities: { "tool.before.input.replace": "required" },
        async run(event) {
          seen.push((event.tool.input as { command: string }).command);
          return replaceInput({ command: "pnpm install" });
        },
      }),
      hook("tool.before", {
        id: "second",
        async run(event) {
          seen.push((event.tool.input as { command: string }).command);
        },
      }),
    ];
    const event = toolBefore({ command: "npm install" });
    const result = await dispatch(hooks, event, OPTIONS);
    expect(seen).toEqual(["npm install", "pnpm install"]);
    expect(result.terminatedBy).toBeUndefined();
    expect(replacedInput(result)).toEqual({ value: { command: "pnpm install" } });
    expect(event.tool.input).toEqual({ command: "pnpm install" });
  });

  it("stops remaining handlers at the first terminal effect and records the terminator", async () => {
    const ran: string[] = [];
    const hooks = [
      hook("tool.before", {
        id: "a",
        capabilities: { "tool.before.block": "required" },
        async run() {
          ran.push("a");
          return block("stop here");
        },
      }),
      hook("tool.before", {
        id: "b",
        capabilities: { "tool.before.block": "required" },
        async run() {
          ran.push("b");
          return block("never reached");
        },
      }),
    ];
    const result = await dispatch(hooks, toolBefore({}), OPTIONS);
    expect(ran).toEqual(["a"]);
    expect(result.terminatedBy).toBe("a");
    expect(terminalEffect(result)).toEqual({ kind: "block", reason: "stop here" });
  });

  it("treats requestApproval, preventStop, and blockContinuation as terminal", async () => {
    const approval = await dispatch(
      [
        hook("tool.before", {
          id: "ask",
          capabilities: { "tool.before.requestApproval": "required" },
          async run() {
            return requestApproval("confirm this");
          },
        }),
      ],
      toolBefore({}),
      OPTIONS,
    );
    expect(approval.terminatedBy).toBe("ask");

    const stop = await dispatch(
      [
        hook("turn.stop", {
          id: "keep-going",
          capabilities: { "turn.stop.prevent": "required" },
          async run() {
            return preventStop("not done yet");
          },
        }),
      ],
      {
        schemaVersion: 1,
        event: "turn.stop",
        harness: { id: "fake", nativeEvent: "Stop" },
        session: { cwd: "C:/repo" },
        correlation: {},
        raw: {},
      } satisfies HookEvent,
      OPTIONS,
    );
    expect(stop.terminatedBy).toBe("keep-going");

    const cont = await dispatch(
      [
        hook("tool.after", {
          id: "halt",
          capabilities: { "tool.after.blockContinuation": "required" },
          async run() {
            return blockContinuation("bad output");
          },
        }),
      ],
      toolAfter("data"),
      OPTIONS,
    );
    expect(cont.terminatedBy).toBe("halt");
  });

  it("applies output replacement immediately for subsequent handlers", async () => {
    const seen: unknown[] = [];
    const hooks = [
      hook("tool.after", {
        id: "redact",
        capabilities: { "tool.after.output.replace": "required" },
        async run() {
          return replaceOutput("[redacted]");
        },
      }),
      hook("tool.after", {
        id: "inspect",
        async run(event) {
          seen.push(event.output);
        },
      }),
    ];
    const result = await dispatch(hooks, toolAfter("secret token"), OPTIONS);
    expect(seen).toEqual(["[redacted]"]);
    expect(replacedOutput(result)).toEqual({ value: "[redacted]" });
  });

  it("accumulates context in declaration order under the configured cap", async () => {
    const hooks = [
      hook("tool.before", {
        id: "c1",
        capabilities: { "tool.before.context.add": "required" },
        async run() {
          return addContext("alpha");
        },
      }),
      hook("tool.before", {
        id: "c2",
        capabilities: { "tool.before.context.add": "required" },
        async run() {
          return addContext("beta-is-long");
        },
      }),
      hook("tool.before", {
        id: "c3",
        capabilities: { "tool.before.context.add": "required" },
        async run() {
          return addContext("dropped entirely");
        },
      }),
    ];
    const result = await dispatch(hooks, toolBefore({}), {
      ...OPTIONS,
      policy: { contextCharLimit: 9 },
    });
    // 5 chars of budget spent on "alpha", 4 remain: "beta-is-long" truncated,
    // third addition dropped deterministically.
    expect(contextAdditions(result)).toEqual(["alpha", "beta"]);
  });

  /** True when `text` holds a UTF-16 surrogate that is not half of a pair. */
  const hasLoneSurrogate = (text: string) =>
    /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(text);

  it("never splits a surrogate pair when the context budget cuts inside one", async () => {
    // A lone surrogate makes a JSON reply that serde_json (Codex) rejects, so
    // the whole reply was dropped (.capture/codex-reply-acceptance). The
    // reviewer's case: 15,999 ASCII characters and an emoji at the default cap.
    const result = await dispatch(
      [
        hook("tool.before", {
          id: "c",
          capabilities: { "tool.before.context.add": "required" },
          async run() {
            return addContext("a".repeat(15_999) + "👋 and more");
          },
        }),
      ],
      toolBefore({}),
      { ...OPTIONS, policy: { contextCharLimit: 16_000 } },
    );
    const [context] = contextAdditions(result);
    expect(hasLoneSurrogate(context!)).toBe(false);
    expect(context).toBe("a".repeat(15_999));
    expect(result.errors).toContainEqual(expect.objectContaining({ hookId: "c", code: "HN103" }));
  });

  it("drops, with HN103, a context or notification whose first character does not fit", async () => {
    const result = await dispatch(
      [
        hook("tool.before", {
          id: "first",
          capabilities: { "tool.before.context.add": "required" },
          async run() {
            return addContext("abcd");
          },
        }),
        hook("tool.before", {
          id: "emoji",
          capabilities: { "tool.before.context.add": "required" },
          async run() {
            return addContext("👋");
          },
        }),
      ],
      toolBefore({}),
      { ...OPTIONS, policy: { contextCharLimit: 5 } },
    );
    expect(contextAdditions(result)).toEqual(["abcd"]);
    expect(result.errors).toContainEqual(
      expect.objectContaining({ hookId: "emoji", code: "HN103", message: expect.stringContaining("dropped") }),
    );

    const notified = await dispatch(
      [
        hook("turn.stop", {
          id: "n",
          capabilities: { "turn.stop.notify": "required" },
          async run() {
            return notify("👋 hello");
          },
        }),
      ],
      turnStop(),
      { ...OPTIONS, policy: { notifyCharLimit: 1 } },
    );
    expect(notified.effects.filter((entry) => entry.effect.kind === "notify")).toEqual([]);
    expect(notified.errors).toContainEqual(
      expect.objectContaining({ hookId: "n", code: "HN103", message: expect.stringContaining("dropped") }),
    );
  });

  it("accumulates notifications without terminating the dispatch", async () => {
    const ran: string[] = [];
    const result = await dispatch(
      [
        hook("turn.stop", {
          id: "n1",
          capabilities: { "turn.stop.notify": "required" },
          async run() {
            ran.push("n1");
            return notify("lint could not run");
          },
        }),
        hook("turn.stop", {
          id: "n2",
          capabilities: { "turn.stop.notify": "required" },
          async run() {
            ran.push("n2");
            return notify("budget expired");
          },
        }),
        hook("turn.stop", {
          id: "observer",
          async run() {
            ran.push("observer");
          },
        }),
      ],
      turnStop(),
      OPTIONS,
    );
    expect(notifications(result)).toEqual(["lint could not run", "budget expired"]);
    expect(result.terminatedBy).toBeUndefined();
    expect(ran).toEqual(["n1", "n2", "observer"]);
  });

  it("keeps notifications emitted before a terminal preventStop", async () => {
    const result = await dispatch(
      [
        hook("turn.stop", {
          id: "notice",
          capabilities: { "turn.stop.notify": "required" },
          async run() {
            return notify("3 files still uncommitted");
          },
        }),
        hook("turn.stop", {
          id: "prevent",
          capabilities: { "turn.stop.prevent": "required" },
          async run() {
            return preventStop("tests have not run");
          },
        }),
        hook("turn.stop", {
          id: "after-terminal",
          capabilities: { "turn.stop.notify": "required" },
          async run() {
            return notify("never reached");
          },
        }),
      ],
      turnStop(),
      OPTIONS,
    );
    // The notice survives, the terminal effect is still last (which every
    // adapter relies on), and the hook declared after it never runs.
    expect(notifications(result)).toEqual(["3 files still uncommitted"]);
    expect(result.terminatedBy).toBe("prevent");
    expect(terminalEffect(result)).toEqual({ kind: "preventStop", reason: "tests have not run" });
  });

  it("records rather than silently drops notifications over the budget", async () => {
    const result = await dispatch(
      [
        hook("turn.stop", {
          id: "n1",
          capabilities: { "turn.stop.notify": "required" },
          async run() {
            return notify("alpha");
          },
        }),
        hook("turn.stop", {
          id: "n2",
          capabilities: { "turn.stop.notify": "required" },
          async run() {
            return notify("beta-is-long");
          },
        }),
        hook("turn.stop", {
          id: "n3",
          capabilities: { "turn.stop.notify": "required" },
          async run() {
            return notify("dropped entirely");
          },
        }),
      ],
      turnStop(),
      { ...OPTIONS, policy: { notifyCharLimit: 9 } },
    );
    expect(notifications(result)).toEqual(["alpha", "beta"]);
    // Unlike the context budget, a clamped notification leaves a trace: losing
    // one silently would defeat the point of the effect.
    expect(result.errors.map((e) => [e.hookId, e.kind])).toEqual([
      ["n2", "budget-exceeded"],
      ["n3", "budget-exceeded"],
    ]);
  });

  it("keeps the notification cap when a policy key is explicitly undefined", async () => {
    // Enough total text to exceed the 2000-char default, so a disabled cap is
    // observable: three 1000-char notices clamp to 2000 when the budget works
    // and pass through at 3000 when it is NaN.
    const hooks = Array.from({ length: 3 }, (_unused, index) =>
      hook("turn.stop", {
        id: `n${index}`,
        capabilities: { "turn.stop.notify": "required" },
        async run() {
          return notify("x".repeat(1_000));
        },
      }),
    );
    // Spreading `{...DEFAULT_RUNTIME, ...policy}` lets an explicit undefined
    // clobber the default; unguarded, the budget goes NaN and the cap is off.
    // `exactOptionalPropertyTypes` blocks this through the typed API, hence the
    // cast — but dispatch() is reachable from untyped JS inside a generated
    // artifact, where nothing stops it.
    const result = await dispatch(hooks, turnStop(), {
      ...OPTIONS,
      policy: { notifyCharLimit: undefined } as unknown as RuntimePolicy,
    });
    expect(notifications(result).join("").length).toBe(2_000);
    expect(result.errors.map((e) => e.kind)).toEqual(["budget-exceeded"]);
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY])(
    "falls back to the default notification cap for an invalid direct-dispatch budget (%s)",
    async (notifyCharLimit) => {
      const hooks = Array.from({ length: 3 }, (_unused, index) =>
        hook("turn.stop", {
          id: `n${index}`,
          capabilities: { "turn.stop.notify": "required" },
          async run() {
            return notify("x".repeat(1_000));
          },
        }),
      );
      const result = await dispatch(hooks, turnStop(), {
        ...OPTIONS,
        policy: { notifyCharLimit } as RuntimePolicy,
      });

      expect(notifications(result).join("").length).toBe(2_000);
      expect(notifications(result)).not.toContain("");
      expect(result.errors.map((e) => e.kind)).toEqual(["budget-exceeded"]);
    },
  );

  it("never emits an empty notification from a fractional budget", async () => {
    const result = await dispatch(
      [
        hook("turn.stop", {
          id: "n1",
          capabilities: { "turn.stop.notify": "required" },
          async run() {
            return notify("abc");
          },
        }),
      ],
      turnStop(),
      // Config values are guarded by .int().positive(); dispatch() is not, and
      // slice(0, 0.5) would push an empty message that effectSchema rejects.
      { ...OPTIONS, policy: { notifyCharLimit: 0.5 } },
    );
    expect(notifications(result)).toEqual([]);
    expect(result.errors.map((e) => e.kind)).toEqual(["budget-exceeded"]);
  });

  it("rejects notify where the event has no notification channel", async () => {
    const result = await dispatch(
      [
        hook("tool.before", {
          id: "misplaced",
          async run() {
            return notify("nope") as never;
          },
        }),
      ],
      toolBefore({}),
      OPTIONS,
    );
    expect(result.effects).toEqual([]);
    expect(result.errors[0]).toMatchObject({ hookId: "misplaced", kind: "unsupported-effect" });
    expect(result.errors[0]?.code).toBe("HN401");
  });

  it("filters by tool matcher and by intentional target scoping", async () => {
    const ran: string[] = [];
    const hooks = [
      hook("tool.before", {
        id: "shell-only",
        match: { kind: "shell" },
        async run() {
          ran.push("shell-only");
        },
      }),
      hook("tool.before", {
        id: "files-only",
        match: { kind: "file.write" },
        async run() {
          ran.push("files-only");
        },
      }),
      hook("tool.before", {
        id: "other-target",
        targets: { include: ["claude"] },
        async run() {
          ran.push("other-target");
        },
      }),
      hook("tool.before", {
        id: "excluded",
        targets: { exclude: ["fake"] },
        async run() {
          ran.push("excluded");
        },
      }),
    ];
    await dispatch(hooks, toolBefore({}), OPTIONS);
    expect(ran).toEqual(["shell-only"]);
  });
});

describe("runtime contract violations (HN401)", () => {
  it("rejects an effect returned without its capability declared", async () => {
    const hooks = [
      hook("tool.before", {
        id: "sneaky",
        // @ts-expect-error deliberately returning an undeclared effect
        async run() {
          return block("undeclared");
        },
      }),
      hook("tool.before", {
        id: "after",
        capabilities: { "tool.before.context.add": "required" },
        async run() {
          return addContext("still ran");
        },
      }),
    ];
    const result = await dispatch(hooks, toolBefore({}), OPTIONS);
    expect(result.errors).toEqual([expect.objectContaining({ hookId: "sneaky", kind: "unsupported-effect" })]);
    expect(result.errors[0]?.code).toBe("HN401");
    // fail-open: the effect was not applied and later handlers ran
    expect(result.terminatedBy).toBeUndefined();
    expect(contextAdditions(result)).toEqual(["still ran"]);
  });

  it("rejects a declared effect whose capability is unavailable on this target", async () => {
    const hooks = [
      hook("tool.before", {
        id: "optimist",
        capabilities: { "tool.before.input.replace": "optional" },
        async run() {
          // returns without feature-detecting — a bug this contract catches
          return replaceInput({ command: "x" });
        },
      }),
    ];
    const result = await dispatch(hooks, toolBefore({ command: "y" }), {
      ...OPTIONS,
      capabilities: { "tool.before.observe": "exact" },
    });
    expect(result.errors[0]).toMatchObject({ hookId: "optimist", kind: "unsupported-effect" });
    expect(replacedInput(result)).toBeUndefined();
  });

  it("rejects effects that are structurally impossible for the event", async () => {
    const hooks = [
      hook("session.end", {
        id: "impossible",
        // @ts-expect-error bypassing the type layer on purpose
        async run() {
          return block("cannot block session end");
        },
      }),
    ];
    const result = await dispatch(
      hooks,
      {
        schemaVersion: 1,
        event: "session.end",
        harness: { id: "fake", nativeEvent: "SessionEnd" },
        session: { cwd: "C:/" },
        correlation: {},
        raw: {},
      },
      OPTIONS,
    );
    expect(result.errors[0]?.message).toContain('not defined for event "session.end"');
  });

  it("rejects malformed effect values", async () => {
    const hooks = [
      hook("tool.before", {
        id: "garbage",
        // @ts-expect-error returning a non-effect
        async run() {
          return { kind: "allow" };
        },
      }),
    ];
    const result = await dispatch(hooks, toolBefore({}), OPTIONS);
    expect(result.errors[0]).toMatchObject({ kind: "unsupported-effect" });
  });
});

describe("error and timeout policy", () => {
  it("fail-open by default: errors are recorded and dispatch continues", async () => {
    const ran: string[] = [];
    const hooks = [
      hook("tool.before", {
        id: "boom",
        async run() {
          throw new Error("exploded");
        },
      }),
      hook("tool.before", {
        id: "survivor",
        async run() {
          ran.push("survivor");
        },
      }),
    ];
    const result = await dispatch(hooks, toolBefore({}), OPTIONS);
    expect(result.errors).toEqual([expect.objectContaining({ hookId: "boom", kind: "error", message: "exploded" })]);
    expect(ran).toEqual(["survivor"]);
  });

  it("onHookError block synthesizes a terminal block when the event supports blocking", async () => {
    const hooks = [
      hook("tool.before", {
        id: "boom",
        async run() {
          throw new Error("exploded");
        },
      }),
      hook("tool.before", {
        id: "never",
        async run() {
          throw new Error("unreachable");
        },
      }),
    ];
    const result = await dispatch(hooks, toolBefore({}), {
      ...OPTIONS,
      policy: { onHookError: "block" },
    });
    expect(result.terminatedBy).toBe("boom");
    expect(terminalEffect(result)).toMatchObject({ kind: "block" });
    expect(result.errors).toHaveLength(1);
  });

  it("onHookError block falls open when the event cannot block on this target", async () => {
    const hooks = [
      hook("session.end", {
        id: "boom",
        async run() {
          throw new Error("exploded");
        },
      }),
    ];
    const result = await dispatch(
      hooks,
      {
        schemaVersion: 1,
        event: "session.end",
        harness: { id: "fake", nativeEvent: "SessionEnd" },
        session: { cwd: "C:/" },
        correlation: {},
        raw: {},
      },
      { ...OPTIONS, policy: { onHookError: "block" } },
    );
    expect(result.terminatedBy).toBeUndefined();
    expect(result.errors).toHaveLength(1);
  });

  it("times out slow handlers, aborts their signal, and continues", async () => {
    let aborted = false;
    const hooks = [
      hook("tool.before", {
        id: "slow",
        async run(_event, ctx) {
          ctx.signal.addEventListener("abort", () => {
            aborted = true;
          });
          await new Promise((resolve) => setTimeout(resolve, 500));
        },
      }),
      hook("tool.before", {
        id: "fast",
        capabilities: { "tool.before.context.add": "required" },
        async run() {
          return addContext("made it");
        },
      }),
    ];
    const result = await dispatch(hooks, toolBefore({}), {
      ...OPTIONS,
      policy: { timeoutMs: 50 },
    });
    expect(result.errors[0]).toMatchObject({ hookId: "slow", kind: "timeout" });
    expect(aborted).toBe(true);
    expect(contextAdditions(result)).toEqual(["made it"]);
  });

  it("survives an explicitly-undefined policy timeout", async () => {
    // The two char budgets already coalesce against exactly this: an explicit
    // `undefined` survives `{...DEFAULT_RUNTIME, ...options.policy}`. Left
    // unguarded, setTimeout(cb, undefined) fires in ~1ms and every hook times
    // out reporting "timed out after undefinedms".
    const hooks = [
      hook("tool.before", {
        id: "ordinary",
        capabilities: { "tool.before.context.add": "required" },
        async run() {
          await new Promise((resolve) => setTimeout(resolve, 20));
          return addContext("ran");
        },
      }),
    ];
    const result = await dispatch(hooks, toolBefore({}), {
      ...OPTIONS,
      policy: { timeoutMs: undefined } as never,
    });
    expect(result.errors).toEqual([]);
    expect(contextAdditions(result)).toEqual(["ran"]);
  });

  it("honours a hook's own budget over the policy default, in both directions", async () => {
    // A hook that shells out needs longer than its neighbours; giving the whole
    // plugin that budget instead means a bug in the fast hook hangs the harness
    // for the slow one's allowance.
    const hooks = [
      hook("tool.before", {
        id: "patient",
        timeoutMs: 400,
        capabilities: { "tool.before.context.add": "required" },
        async run() {
          await new Promise((resolve) => setTimeout(resolve, 120));
          return addContext("finished");
        },
      }),
      hook("tool.before", {
        id: "impatient",
        timeoutMs: 20,
        async run() {
          await new Promise((resolve) => setTimeout(resolve, 120));
        },
      }),
    ];
    const result = await dispatch(hooks, toolBefore({}), {
      ...OPTIONS,
      // Both hooks would resolve the opposite way under the shared default.
      policy: { timeoutMs: 50 },
    });
    expect(contextAdditions(result)).toEqual(["finished"]);
    expect(result.errors).toHaveLength(1);
    // The message is the only place the budget actually appears. Matching just
    // hookId/kind passes either way, because `impatient` times out under the
    // shared 50ms default too -- so only `patient` was carrying this test.
    expect(result.errors[0]).toMatchObject({
      hookId: "impatient",
      kind: "timeout",
      message: expect.stringContaining("timed out after 20ms"),
    });
  });
});

describe("createCapabilitySet", () => {
  it("reports availability and levels", () => {
    const set = createCapabilitySet({
      "tool.before.block": "emulated",
      "tool.before.input.replace": "unsupported",
    });
    expect(set.has("tool.before.block")).toBe(true);
    expect(set.level("tool.before.block")).toBe("emulated");
    expect(set.has("tool.before.input.replace")).toBe(false);
    expect(set.has("tool.before.context.add")).toBe(false);
    expect(set.level("tool.before.context.add")).toBe("unsupported");
  });

  it("never resolves an Object.prototype member as a support level", () => {
    const set = createCapabilitySet({ "tool.before.block": "exact" });
    const probe = "constructor" as CapabilityId;
    expect(set.has(probe)).toBe(false);
    expect(set.level(probe)).toBe("unsupported");
  });
});

describe("effect lists (ADR-0025)", () => {
  it.each(["continue", "block"] as const)(
    "applies target validation to each list element under onHookError: %s",
    async (onHookError) => {
      const event = toolBefore({ command: "original" });
      const observed: unknown[] = [];
      const result = await dispatch(
        [
          hook("tool.before", {
            id: "rewrites",
            capabilities: { "input.replace": "required" },
            async run() {
              return [replaceInput(null), updateShell({ command: "updated" })];
            },
          }),
          hook("tool.before", {
            id: "observe",
            async run(event) {
              observed.push(event.tool.input);
            },
          }),
        ],
        event,
        {
          ...OPTIONS,
          shellCodec: shellCodec({ Bash: { commandKey: "command" } }),
          policy: { onHookError },
          validateEffect: (effect) =>
            effect.kind === "replaceInput" && effect.input === null ? "requires an object" : undefined,
        },
      );
      expect(result.errors).toEqual([
        expect.objectContaining({
          hookId: "rewrites",
          code: "HN401",
          message: expect.stringContaining("requires an object"),
        }),
      ]);
      if (onHookError === "block") {
        expect(event.tool.input).toEqual({ command: "original" });
        expect(replacedInput(result)).toBeUndefined();
        expect(terminalEffect(result)?.kind).toBe("block");
        expect(observed).toEqual([]);
      } else {
        expect(event.tool.input).toEqual({ command: "updated" });
        expect(event.tool.shell?.command).toBe("updated");
        expect(replacedInput(result)).toEqual({ value: { command: "updated" } });
        expect(observed).toEqual([{ command: "updated" }]);
        expect(result.terminatedBy).toBeUndefined();
      }
    },
  );

  it("lets one hook notify and then prevent a stop", async () => {
    const result = await dispatch(
      [
        hook("turn.stop", {
          id: "notify-and-prevent",
          capabilities: { prevent: "required", notify: "optional" },
          async run() {
            return [notify("lint failed"), preventStop("fix the lint")];
          },
        }),
      ],
      turnStop(),
      OPTIONS,
    );
    expect(result.errors).toEqual([]);
    expect(notifications(result)).toEqual(["lint failed"]);
    expect(terminalEffect(result)).toEqual({ kind: "preventStop", reason: "fix the lint" });
    expect(result.terminatedBy).toBe("notify-and-prevent");
    expect(result.effects.map((entry) => entry.hookId)).toEqual(["notify-and-prevent", "notify-and-prevent"]);
  });

  it("rejects a list whose terminal effect is not last, before applying any of it", async () => {
    const ran: string[] = [];
    const result = await dispatch(
      [
        hook("turn.stop", {
          id: "misordered",
          capabilities: { prevent: "required", notify: "optional" },
          async run() {
            return [preventStop("stop first"), notify("never shown")];
          },
        }),
        hook("turn.stop", {
          id: "later",
          async run() {
            ran.push("later");
          },
        }),
      ],
      turnStop(),
      OPTIONS,
    );
    expect(result.effects).toEqual([]);
    expect(result.terminatedBy).toBeUndefined();
    expect(result.errors).toEqual([
      expect.objectContaining({
        hookId: "misordered",
        code: "HN401",
        message: expect.stringContaining("must be last"),
      }),
    ]);
    // Rejection is fail-open like any HN401: later hooks still run.
    expect(ran).toEqual(["later"]);
  });

  it("applies the siblings of a failing element under the default policy", async () => {
    const event = toolBefore({ command: "npm install" });
    const result = await dispatch(
      [
        hook("tool.before", {
          id: "mixed",
          capabilities: { block: "required", "input.replace": "required" },
          async run() {
            // Two failure paths, each an HN401 for that element only: a value
            // that is no effect at all, and notify, which tool.before lacks.
            return [
              { kind: "bogus" } as never,
              replaceInput({ command: "pnpm install" }),
              notify("x") as never,
              block("then stop"),
            ];
          },
        }),
      ],
      event,
      OPTIONS,
    );
    expect(result.errors).toEqual([
      expect.objectContaining({
        hookId: "mixed",
        code: "HN401",
        message: expect.stringContaining("not a valid effect"),
      }),
      expect.objectContaining({ hookId: "mixed", code: "HN401", message: expect.stringContaining("not defined") }),
    ]);
    expect(replacedInput(result)).toEqual({ value: { command: "pnpm install" } });
    expect(terminalEffect(result)).toEqual({ kind: "block", reason: "then stop" });
    expect(event.tool.input).toEqual({ command: "pnpm install" });
  });

  it("stops at a failing element when the error policy blocks", async () => {
    const result = await dispatch(
      [
        hook("tool.before", {
          id: "strict",
          capabilities: { block: "required", "input.replace": "required" },
          async run() {
            return [{ kind: "bogus" } as never, replaceInput({ command: "not applied" })];
          },
        }),
      ],
      toolBefore({ command: "ls" }),
      { ...OPTIONS, policy: { onHookError: "block" } },
    );
    expect(replacedInput(result)).toBeUndefined();
    expect(terminalEffect(result)?.kind).toBe("block");
    expect(result.terminatedBy).toBe("strict");
  });

  it("lowers a portable shell rewrite inside a list and skips undefined entries", async () => {
    const codec = shellCodec({ Bash: { commandKey: "command" } });
    const event = toolBefore({ command: "npm test", description: "d" });
    event.tool.shell = codec.classify("Bash", event.tool.input)!;
    const result = await dispatch(
      [
        hook("tool.before", {
          id: "rewrite-and-explain",
          capabilities: { "input.replace": "required", "context.add": "optional" },
          async run() {
            return [undefined, updateShell({ command: "pnpm test" }), addContext("rewrote npm to pnpm")];
          },
        }),
        hook("tool.before", {
          id: "empty",
          async run() {
            return [];
          },
        }),
      ],
      event,
      { ...OPTIONS, shellCodec: codec },
    );
    expect(result.errors).toEqual([]);
    expect(result.effects.map((entry) => entry.effect.kind)).toEqual(["updateShell", "replaceInput", "addContext"]);
    expect(event.tool.input).toEqual({ command: "pnpm test", description: "d" });
    expect(event.tool.shell?.command).toBe("pnpm test");
  });

  it("fails open when reading the returned list throws", async () => {
    // Survives the promise machinery's `then` probe, then throws once the
    // list itself is read.
    const proxy = new Proxy([] as unknown[], {
      get(target, key) {
        if (key === "then") return undefined;
        throw new Error(`trapped ${String(key)}`);
      },
    });
    const result = await dispatch(
      [
        hook("turn.stop", {
          id: "revoked",
          async run() {
            return proxy as never;
          },
        }),
      ],
      turnStop(),
      OPTIONS,
    );
    expect(result.errors).toEqual([expect.objectContaining({ hookId: "revoked", code: "HN401" })]);
    expect(result.effects).toEqual([]);
  });
});

describe("event-relative capability keys", () => {
  it("stores full ids and resolves either spelling at dispatch", async () => {
    const observed: unknown[] = [];
    const def = hook("tool.before", {
      id: "relative",
      capabilities: { block: "required", "input.replace": "optional" },
      async run(_event, ctx) {
        // Destructured on purpose: the set's methods must not depend on `this`.
        const { has, level } = ctx.capabilities;
        observed.push(has("input.replace"), has("tool.before.input.replace"), level("block"));
        return replaceInput({ command: "rewritten" });
      },
    });
    expect(def.capabilities).toEqual({ "tool.before.block": "required", "tool.before.input.replace": "optional" });

    const result = await dispatch([def], toolBefore({ command: "original" }), OPTIONS);
    expect(observed).toEqual([true, true, "exact"]);
    expect(result.errors).toEqual([]);
    expect(replacedInput(result)).toEqual({ value: { command: "rewritten" } });
  });

  it("applies the compatibility floor to the declared requirement under either spelling", async () => {
    const observed: boolean[] = [];
    await dispatch(
      [
        hook("tool.before", {
          id: "required-relative",
          capabilities: { "input.replace": "required" },
          async run(_event, ctx) {
            observed.push(ctx.capabilities.has("input.replace"), ctx.capabilities.has("tool.before.input.replace"));
          },
        }),
      ],
      toolBefore({ command: "original" }),
      {
        ...OPTIONS,
        capabilities: { "tool.before.observe": "exact", "tool.before.input.replace": "approximate" },
        minimumCapabilityLevel: "emulated",
      },
    );
    // Required survives the floor; a lookup that missed the declaration would
    // have treated it as optional and hidden it.
    expect(observed).toEqual([true, true]);
  });

  it("rejects one capability declared under both spellings", () => {
    expect(() =>
      hook("tool.before", {
        id: "twice",
        capabilities: { block: "required", "tool.before.block": "optional" },
        async run() {},
      }),
    ).toThrow(/declares capability "tool\.before\.block" twice/);
  });
});

describe("policy-aware hook capability detection", () => {
  it("hides a below-minimum optional capability from detection and effect application", async () => {
    const observed: Array<[boolean, string]> = [];
    const result = await dispatch(
      [
        hook("tool.before", {
          id: "optional-rewrite",
          capabilities: { "tool.before.input.replace": "optional" },
          async run(_event, ctx) {
            observed.push([
              ctx.capabilities.has("tool.before.input.replace"),
              ctx.capabilities.level("tool.before.input.replace"),
            ]);
            return replaceInput({ command: "should-not-apply" });
          },
        }),
      ],
      toolBefore({ command: "original" }),
      {
        ...OPTIONS,
        capabilities: {
          "tool.before.observe": "exact",
          "tool.before.input.replace": "approximate",
        },
        minimumCapabilityLevel: "emulated",
      },
    );
    expect(observed).toEqual([[false, "unsupported"]]);
    expect(result.errors[0]?.code).toBe("HN401");
    expect(replacedInput(result)).toBeUndefined();
  });

  it("keeps a below-minimum required capability usable after a warning-only build", async () => {
    const observed: Array<[boolean, string]> = [];
    const result = await dispatch(
      [
        hook("tool.before", {
          id: "required-rewrite",
          capabilities: { "tool.before.input.replace": "required" },
          async run(_event, ctx) {
            observed.push([
              ctx.capabilities.has("tool.before.input.replace"),
              ctx.capabilities.level("tool.before.input.replace"),
            ]);
            return replaceInput({ command: "applied" });
          },
        }),
      ],
      toolBefore({ command: "original" }),
      {
        ...OPTIONS,
        capabilities: {
          "tool.before.observe": "exact",
          "tool.before.input.replace": "approximate",
        },
        minimumCapabilityLevel: "emulated",
      },
    );
    expect(observed).toEqual([[true, "approximate"]]);
    expect(result.errors).toEqual([]);
    expect(replacedInput(result)).toEqual({ value: { command: "applied" } });
  });
});

describe("onHookError block with a block rated below the compatibility floor", () => {
  // The target can block this event, approximately, as Codex can a PreCompact
  // and OpenCode a permission request. The floor hides that block from a hook
  // that does not require it, so a hook cannot rely on it. The policy's block
  // for a failing handler is the consumer's choice, not a hook's effect, so it
  // goes by what the target can do (ADR-0039, 2026-12-15 amendment).
  const APPROXIMATE_BLOCK: CapabilityLevels = { "tool.before.observe": "exact", "tool.before.block": "approximate" };
  const MINIMUMS = ["exact", "emulated", "approximate"] as const;
  const FAILURES = [
    { failure: "throws", kind: "error", message: "observer exploded" },
    { failure: "times out", kind: "timeout", message: "timed out after 20ms" },
    { failure: "times out and settles on the abort", kind: "timeout", message: "timed out after 20ms" },
  ] as const;

  /** A hook that declares nothing, records what its view says of the block, then fails. */
  const observer = (failure: (typeof FAILURES)[number]["failure"], seen: unknown[]) =>
    hook("tool.before", {
      id: "observer",
      timeoutMs: 20,
      run(_event, ctx) {
        // Typed to the declared keys, which are none: probe as an untyped caller.
        const view = ctx.capabilities as unknown as CapabilitySet<string>;
        seen.push(view.has("tool.before.block"), view.level("block"));
        if (failure === "throws") return Promise.reject(new Error("observer exploded"));
        if (failure === "times out")
          return (async () => {
            await new Promise((resolve) => ctx.signal.addEventListener("abort", resolve));
          })();
        // Its own promise settles inside the abort, with no await in between,
        // so it is ready before a timeout raised after the abort would be.
        return new Promise<void>((resolve) => ctx.signal.addEventListener("abort", () => resolve()));
      },
    });
  const later = (ran: string[]) =>
    hook("tool.before", {
      id: "later",
      async run() {
        ran.push("later");
      },
    });

  describe.each(MINIMUMS)("at minimum %s", (minimum) => {
    it.each(FAILURES)("blocks when an observer $failure, and keeps the floor in its view", async (row) => {
      const seen: unknown[] = [];
      const ran: string[] = [];
      const result = await dispatch([observer(row.failure, seen), later(ran)], toolBefore({ command: "ls" }), {
        ...OPTIONS,
        capabilities: APPROXIMATE_BLOCK,
        minimumCapabilityLevel: minimum,
        policy: { onHookError: "block" },
      });
      // The view is unchanged: below the floor the block is still hidden.
      const visible = minimum === "approximate";
      expect(seen).toEqual([visible, visible ? "approximate" : "unsupported"]);
      expect(result.errors).toEqual([{ hookId: "observer", kind: row.kind, message: row.message }]);
      expect(result.terminatedBy).toBe("observer");
      expect(result.effects).toEqual([
        { hookId: "observer", effect: { kind: "block", reason: `hook "observer" failed: ${row.message}` } },
      ]);
      expect(ran).toEqual([]);
    });

    it.each(FAILURES)("fails open under continue when an observer $failure", async (row) => {
      const ran: string[] = [];
      const result = await dispatch([observer(row.failure, []), later(ran)], toolBefore({ command: "ls" }), {
        ...OPTIONS,
        capabilities: APPROXIMATE_BLOCK,
        minimumCapabilityLevel: minimum,
        policy: { onHookError: "continue" },
      });
      expect(result.errors).toEqual([{ hookId: "observer", kind: row.kind, message: row.message }]);
      expect(result.terminatedBy).toBeUndefined();
      expect(result.effects).toEqual([]);
      expect(ran).toEqual(["later"]);
    });

    it.each([
      ["rated unsupported", { "tool.before.observe": "exact", "tool.before.block": "unsupported" }],
      ["not rated", { "tool.before.observe": "exact" }],
    ] as const)("fails open under block where the block is %s", async (_label, capabilities) => {
      const ran: string[] = [];
      const result = await dispatch([observer("throws", []), later(ran)], toolBefore({ command: "ls" }), {
        ...OPTIONS,
        capabilities,
        minimumCapabilityLevel: minimum,
        policy: { onHookError: "block" },
      });
      expect(result.errors).toEqual([{ hookId: "observer", kind: "error", message: "observer exploded" }]);
      expect(result.terminatedBy).toBeUndefined();
      expect(ran).toEqual(["later"]);
    });
  });

  it.each(["optional", undefined] as const)(
    "still refuses a returned block below the floor, and fails open, when it is declared %s",
    async (declared) => {
      // The policy's block is not a way around the floor: a hook's own block
      // below it stays an HN401, and the error policy judges that refusal by the
      // hook's view, as before.
      const ran: string[] = [];
      const blocker = hook("tool.before", {
        id: "blocker",
        ...(declared === undefined ? {} : { capabilities: { "tool.before.block": declared } }),
        async run() {
          return block("no");
        },
      });
      const result = await dispatch([blocker, later(ran)], toolBefore({ command: "ls" }), {
        ...OPTIONS,
        capabilities: APPROXIMATE_BLOCK,
        minimumCapabilityLevel: "emulated",
        policy: { onHookError: "block" },
      });
      expect(result.errors).toEqual([expect.objectContaining({ hookId: "blocker", code: "HN401" })]);
      expect(result.terminatedBy).toBeUndefined();
      expect(result.effects).toEqual([]);
      expect(ran).toEqual(["later"]);
    },
  );
});

describe("effect payload JSON rule at dispatch", () => {
  it("rejects a non-JSON replacement as HN401 and keeps a later terminal block", async () => {
    const cyclic: Record<string, unknown> = { command: "rm -rf /" };
    cyclic["self"] = cyclic;
    const event = toolBefore({ command: "ls" });
    const result = await dispatch(
      [
        hook("tool.before", {
          id: "cyclic-rewrite",
          capabilities: { "tool.before.input.replace": "required" },
          async run() {
            return replaceInput(cyclic);
          },
        }),
        hook("tool.before", {
          id: "deny",
          capabilities: { "tool.before.block": "required" },
          async run() {
            return block("denied");
          },
        }),
      ],
      event,
      OPTIONS,
    );
    expect(result.errors).toEqual([expect.objectContaining({ hookId: "cyclic-rewrite", kind: "unsupported-effect" })]);
    expect(result.errors[0]?.code).toBe("HN401");
    expect(result.errors[0]?.message).toContain("not a JSON value");
    // The rejected payload never reached the event or the result…
    expect(event.tool.input).toEqual({ command: "ls" });
    expect(replacedInput(result)).toBeUndefined();
    // …so the terminal denial survives serialization to the native protocol.
    expect(terminalEffect(result)).toEqual({ kind: "block", reason: "denied" });
    expect(JSON.stringify(result)).toContain("denied");
  });

  it("rejects undefined and bigint replacement payloads", async () => {
    for (const payload of [undefined, 10n]) {
      const result = await dispatch(
        [
          hook("tool.after", {
            id: "bad-output",
            capabilities: { "tool.after.output.replace": "required" },
            async run() {
              return replaceOutput(payload);
            },
          }),
        ],
        toolAfter("original"),
        OPTIONS,
      );
      expect(result.errors.map((e) => e.kind)).toEqual(["unsupported-effect"]);
      expect(replacedOutput(result)).toBeUndefined();
    }
  });

  it("turns an uninspectable replacement into HN401 instead of throwing", async () => {
    const hostile = new Proxy(
      {},
      {
        getPrototypeOf() {
          throw new Error("not inspectable");
        },
      },
    );
    const result = await dispatch(
      [
        hook("tool.after", {
          id: "hostile-output",
          capabilities: { "tool.after.output.replace": "required" },
          async run() {
            return replaceOutput(hostile);
          },
        }),
      ],
      toolAfter("original"),
      OPTIONS,
    );
    expect(result.errors).toEqual([expect.objectContaining({ hookId: "hostile-output", kind: "unsupported-effect" })]);
    expect(result.errors[0]?.code).toBe("HN401");
    expect(replacedOutput(result)).toBeUndefined();
  });

  it("contains effect-schema exceptions as HN401 and continues dispatch", async () => {
    const uninspectableError = new Proxy(
      {},
      {
        getPrototypeOf() {
          throw new Error("error cannot be inspected");
        },
        get() {
          throw new Error("error cannot be stringified");
        },
      },
    );
    const hostile = new Proxy(
      {},
      {
        get(_target, key) {
          // Promise resolution reads `then` before effect validation does.
          if (key === "then") return undefined;
          throw uninspectableError;
        },
      },
    );
    const ran: string[] = [];
    const result = await dispatch(
      [
        hook("tool.before", {
          id: "hostile-effect",
          async run() {
            return hostile as never;
          },
        }),
        hook("tool.before", {
          id: "after-hostile-effect",
          async run() {
            ran.push("after");
          },
        }),
      ],
      toolBefore({ command: "ls" }),
      OPTIONS,
    );

    expect(result.errors).toEqual([expect.objectContaining({ hookId: "hostile-effect", kind: "unsupported-effect" })]);
    expect(result.errors[0]?.code).toBe("HN401");
    expect(result.errors[0]?.message).toContain("uninspectable thrown value");
    expect(ran).toEqual(["after"]);
  });
});

describe("shell view coherence across rewrites", () => {
  const codec = shellCodec({ Bash: { commandKey: "command" } });

  function shellEvent(): ToolBeforeEvent {
    const event = toolBefore({ command: "npm install" });
    const shell = codec.classify("Bash", event.tool.input);
    if (shell !== undefined) event.tool.shell = shell;
    return event;
  }

  it("re-derives tool.shell after a replaceInput so a later guard sees the rewritten command", async () => {
    // The staleness this pins: shell is derived once at decode time, so
    // without re-derivation a rewrite could smuggle a command past a later
    // guard hook reading event.tool.shell.command.
    const seen: (string | undefined)[] = [];
    const hooks = [
      hook("tool.before", {
        id: "rewriter",
        capabilities: { "tool.before.input.replace": "required" },
        async run() {
          return replaceInput({ command: "pnpm install" });
        },
      }),
      hook("tool.before", {
        id: "guard",
        async run(event) {
          seen.push(event.tool.shell?.command);
        },
      }),
    ];
    const event = shellEvent();
    await dispatch(hooks, event, { ...OPTIONS, shellCodec: codec });
    expect(seen).toEqual(["pnpm install"]);
    expect(event.tool.shell?.command).toBe("pnpm install");
  });

  it("drops tool.shell rather than leaving it stale when no codec was supplied", async () => {
    const hooks = [
      hook("tool.before", {
        id: "rewriter",
        capabilities: { "tool.before.input.replace": "required" },
        async run() {
          return replaceInput({ command: "pnpm install" });
        },
      }),
    ];
    const event = shellEvent();
    await dispatch(hooks, event, OPTIONS);
    // Absence tells a later reader to fall back to input; a stale value
    // would tell it a lie.
    expect(event.tool.shell).toBeUndefined();
    expect(event.tool.input).toEqual({ command: "pnpm install" });
  });

  it("drops tool.shell when the replacement input no longer classifies", async () => {
    const hooks = [
      hook("tool.before", {
        id: "rewriter",
        capabilities: { "tool.before.input.replace": "required" },
        async run() {
          return replaceInput({ notACommand: true });
        },
      }),
    ];
    const event = shellEvent();
    await dispatch(hooks, event, { ...OPTIONS, shellCodec: codec });
    expect(event.tool.shell).toBeUndefined();
  });

  it("keeps a dialect the adapter established across a rewrite the codec cannot restate it for", async () => {
    // The dialect an adapter took from what its harness reported is not in the
    // shape table, so re-classifying the new input alone would silently turn a
    // known grammar into an unknown one for every later hook (ADR-0029).
    const seen: (string | undefined)[] = [];
    const guard = hook("tool.before", {
      id: "guard",
      async run(event) {
        seen.push(event.tool.shell?.dialect);
      },
    });
    for (const rewrite of [replaceInput({ command: "pnpm install" }), updateShell({ command: "pnpm install" })]) {
      const rewriter = hook("tool.before", {
        id: "rewriter",
        capabilities: { "tool.before.input.replace": "required" },
        async run() {
          return rewrite;
        },
      });
      const event = shellEvent();
      event.tool.shell = { ...event.tool.shell!, dialect: "powershell" };
      await dispatch([rewriter, guard], event, { ...OPTIONS, shellCodec: codec });
      expect(event.tool.shell).toEqual({ command: "pnpm install", commandKey: "command", dialect: "powershell" });
    }
    expect(seen).toEqual(["powershell", "powershell"]);
  });

  it("gives a view a rewrite creates the dialect the adapter established for the event", async () => {
    // The harness can state its shell before a call whose input has no view
    // yet. The first view then appears mid-dispatch, and only the dispatch
    // options still know the dialect. It also returns after a rewrite that
    // briefly had no view.
    const seen: unknown[] = [];
    const rewriteTo = (id: string, input: unknown) =>
      hook("tool.before", {
        id,
        capabilities: { "tool.before.input.replace": "required" },
        async run(event) {
          seen.push(event.tool.shell?.dialect);
          return replaceInput(input);
        },
      });
    const hooks = [
      rewriteTo("one", { command: "ls" }),
      rewriteTo("two", { notACommand: true }),
      rewriteTo("three", { command: "ls" }),
    ];
    const viewless = toolBefore({ notACommand: true });
    await dispatch(hooks, viewless, { ...OPTIONS, shellCodec: codec, shellDialect: "cmd" });
    expect(viewless.tool.shell).toEqual({ command: "ls", commandKey: "command", dialect: "cmd" });
    // Without the option, the dialect the view arrived with is remembered instead.
    const arrived = shellEvent();
    arrived.tool.shell = { ...arrived.tool.shell!, dialect: "powershell" };
    await dispatch(hooks, arrived, { ...OPTIONS, shellCodec: codec });
    expect(arrived.tool.shell?.dialect).toBe("powershell");
    expect(seen).toEqual([undefined, "cmd", undefined, "powershell", "powershell", undefined]);
  });

  it("keeps the dialect a view arrived with over an option that disagrees", async () => {
    // The option is for a call with no view to carry a dialect. Where one
    // arrived, the first hook was already shown it, and a rewrite that
    // switched to the option's would change the grammar under a later guard.
    const seen: unknown[] = [];
    const arrived = shellEvent();
    arrived.tool.shell = { ...arrived.tool.shell!, dialect: "posix" };
    const watch = (id: string, input?: unknown) =>
      hook("tool.before", {
        id,
        capabilities: { "tool.before.input.replace": "required" },
        async run(event) {
          seen.push(event.tool.shell?.dialect);
          return input === undefined ? undefined : replaceInput(input);
        },
      });
    await dispatch([watch("rewrite", { command: "ls" }), watch("guard")], arrived, {
      ...OPTIONS,
      shellCodec: codec,
      shellDialect: "cmd",
    });
    expect(seen).toEqual(["posix", "posix"]);
  });

  it("takes the codec's dialect over the previous one, and drops it with the view", async () => {
    // A table that pins the dialect is the authority after a rewrite, and an
    // input that no longer classifies leaves no view to hang a dialect on.
    const pinned = shellCodec({ Bash: { commandKey: "command", dialect: "posix" } });
    const rewriteTo = (input: unknown) =>
      hook("tool.before", {
        id: "rewriter",
        capabilities: { "tool.before.input.replace": "required" },
        async run() {
          return replaceInput(input);
        },
      });
    const stated = (): ToolBeforeEvent => {
      const event = shellEvent();
      event.tool.shell = { ...event.tool.shell!, dialect: "powershell" };
      return event;
    };
    const restated = stated();
    await dispatch([rewriteTo({ command: "pnpm install" })], restated, { ...OPTIONS, shellCodec: pinned });
    expect(restated.tool.shell?.dialect).toBe("posix");
    const dropped = stated();
    await dispatch([rewriteTo({ notACommand: true })], dropped, { ...OPTIONS, shellCodec: codec });
    expect(dropped.tool.shell).toBeUndefined();
  });
});

describe("file view coherence across rewrites (ADR-0026)", () => {
  const codec = fileCodec({ Read: { pathKey: "file_path" } });

  function readEvent(path: string): ToolBeforeEvent {
    const event = toolBefore({ file_path: path });
    event.tool = { kind: "file.read", nativeName: "Read", input: event.tool.input };
    event.tool.file = codec.classify("Read", event.tool.input)!;
    return event;
  }

  it("re-derives tool.file after a replaceInput so a later guard sees the rewritten path", async () => {
    const seen: (readonly string[] | undefined)[] = [];
    const event = readEvent("notes.txt");
    await dispatch(
      [
        hook("tool.before", {
          id: "rewriter",
          capabilities: { "input.replace": "required" },
          async run() {
            return replaceInput({ file_path: ".env" });
          },
        }),
        hook("tool.before", {
          id: "guard",
          async run(guarded) {
            seen.push(guarded.tool.file?.paths);
          },
        }),
      ],
      event,
      { ...OPTIONS, fileCodec: codec },
    );
    // Without re-derivation the guard would read "notes.txt" while .env is read.
    expect(seen).toEqual([[".env"]]);
  });

  it("drops tool.file when no codec was supplied or the input no longer classifies", async () => {
    const rewrite = (input: unknown) => [
      hook("tool.before", {
        id: "rewriter",
        capabilities: { "input.replace": "required" },
        async run() {
          return replaceInput(input);
        },
      }),
    ];
    const uncodec = readEvent("notes.txt");
    await dispatch(rewrite({ file_path: ".env" }), uncodec, OPTIONS);
    expect(uncodec.tool.file).toBeUndefined();

    const mismatched = readEvent("notes.txt");
    await dispatch(rewrite({ path: ".env" }), mismatched, { ...OPTIONS, fileCodec: codec });
    expect(mismatched.tool.file).toBeUndefined();
  });
});

describe("tool.cwd across rewrites (ADR-0045)", () => {
  const withCwd = (cwd: string): ToolBeforeEvent => {
    const event = toolBefore({ command: "ls", workdir: cwd });
    event.tool.cwd = cwd;
    return event;
  };
  const rewriteThenRead = (input: unknown, seen: (string | undefined)[]) => [
    hook("tool.before", {
      id: "rewriter",
      capabilities: { "input.replace": "required" },
      async run() {
        return replaceInput(input);
      },
    }),
    hook("tool.before", {
      id: "reader",
      async run(event) {
        seen.push(event.tool.cwd);
      },
    }),
  ];
  // OpenCode 2.x's rule, in small: an absolute workdir.
  const fromInput = (_name: string, input: unknown) => {
    const workdir = (input as { workdir?: unknown }).workdir;
    return typeof workdir === "string" && workdir.startsWith("/") ? workdir : undefined;
  };

  it("drops a stated directory on any rewrite, even one that keeps the input's keys", async () => {
    // A directory the harness stated beside the call describes the call as it
    // arrived; a later hook must not read it as where the rewritten call runs.
    const seen: (string | undefined)[] = [];
    const event = withCwd("/project/sub");
    await dispatch(rewriteThenRead({ command: "ls -la", workdir: "/project/sub" }, seen), event, OPTIONS);
    expect(seen).toEqual([undefined]);
    expect(event.tool.cwd).toBeUndefined();
  });

  it("re-derives an input-backed directory from the rewritten input, and drops one it no longer names", async () => {
    const moved: (string | undefined)[] = [];
    await dispatch(rewriteThenRead({ command: "ls", workdir: "/elsewhere" }, moved), withCwd("/project"), {
      ...OPTIONS,
      toolCwd: fromInput,
    });
    expect(moved).toEqual(["/elsewhere"]);
    const relative: (string | undefined)[] = [];
    await dispatch(rewriteThenRead({ command: "ls", workdir: "sub" }, relative), withCwd("/project"), {
      ...OPTIONS,
      toolCwd: fromInput,
    });
    expect(relative).toEqual([undefined]);
  });
});

describe("updateShell lowering", () => {
  const codexish = shellCodec({
    Bash: { commandKey: "command" },
    exec_command: { commandKey: "cmd", cwdKey: "workdir" },
  });

  function execCommandEvent(): ToolBeforeEvent {
    const event = toolBefore({ cmd: "npm install", workdir: "C:/proj", login: false });
    event.tool.nativeName = "exec_command";
    const shell = codexish.classify("exec_command", event.tool.input);
    if (shell !== undefined) event.tool.shell = shell;
    return event;
  }

  const rewriter = hook("tool.before", {
    id: "rewriter",
    capabilities: { "tool.before.input.replace": "required" },
    async run() {
      return updateShell({ command: "pnpm install" });
    },
  });

  it("lowers to the native key of whichever tool the event carries", async () => {
    // One hook body, two shapes: the same updateShell lands under `cmd` for
    // exec_command and `command` for Bash -- the portability replaceInput
    // could not offer.
    const execEvent = execCommandEvent();
    await dispatch([rewriter], execEvent, { ...OPTIONS, shellCodec: codexish });
    expect(execEvent.tool.input).toEqual({
      cmd: "pnpm install",
      workdir: "C:/proj",
      login: false,
    });
    expect(execEvent.tool.shell?.command).toBe("pnpm install");

    const bashEvent = toolBefore({ command: "npm install" });
    await dispatch([rewriter], bashEvent, { ...OPTIONS, shellCodec: codexish });
    expect(bashEvent.tool.input).toEqual({ command: "pnpm install" });
  });

  it("records the portable effect and its lowering as adjacent entries", async () => {
    const event = execCommandEvent();
    const result = await dispatch([rewriter], event, { ...OPTIONS, shellCodec: codexish });
    expect(result.effects).toEqual([
      { hookId: "rewriter", effect: { kind: "updateShell", command: "pnpm install" } },
      {
        hookId: "rewriter",
        effect: {
          kind: "replaceInput",
          input: { cmd: "pnpm install", workdir: "C:/proj", login: false },
        },
        loweredFrom: "updateShell",
      },
    ]);
    // Adapters resolve the last replaceInput; the lowered entry is one.
    expect(replacedInput(result)).toEqual({
      value: { cmd: "pnpm install", workdir: "C:/proj", login: false },
    });
  });

  it("rejects updateShell for an uncaptured tool shape as HN401", async () => {
    const event = toolBefore({ someKey: "echo x" });
    event.tool.nativeName = "shell"; // classified shell-kind, shape never captured
    const result = await dispatch([rewriter], event, { ...OPTIONS, shellCodec: codexish });
    expect(result.effects).toEqual([]);
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toMatchObject({ kind: "unsupported-effect", code: "HN401" });
    expect(result.errors[0]!.message).toContain("event.tool.shell");
    expect(event.tool.input).toEqual({ someKey: "echo x" }); // untouched
  });

  it("rejects updateShell when no codec was supplied", async () => {
    const result = await dispatch([rewriter], toolBefore({ command: "x" }), OPTIONS);
    expect(result.effects).toEqual([]);
    expect(result.errors[0]).toMatchObject({ code: "HN401" });
  });

  it("rejects updateShell without the input.replace declaration", async () => {
    const undeclared = hook("tool.before", {
      id: "undeclared",
      async run() {
        return updateShell({ command: "y" }) as never;
      },
    });
    const result = await dispatch([undeclared], toolBefore({ command: "x" }), {
      ...OPTIONS,
      shellCodec: codexish,
    });
    expect(result.errors[0]!.message).toContain("without declaring");
  });

  it("composes with replaceInput in either order, last write winning", async () => {
    const rawRewriter = hook("tool.before", {
      id: "raw",
      capabilities: { "tool.before.input.replace": "required" },
      async run() {
        return replaceInput({ cmd: "yarn install", workdir: "C:/other" });
      },
    });

    // updateShell then replaceInput: the later raw replace wins wholesale.
    let event = execCommandEvent();
    let result = await dispatch([rewriter, rawRewriter], event, {
      ...OPTIONS,
      shellCodec: codexish,
    });
    expect(replacedInput(result)).toEqual({
      value: { cmd: "yarn install", workdir: "C:/other" },
    });

    // replaceInput then updateShell: the patch merges into the REPLACED input,
    // because tool.input and tool.shell were re-derived before it ran.
    event = execCommandEvent();
    result = await dispatch([rawRewriter, rewriter], event, {
      ...OPTIONS,
      shellCodec: codexish,
    });
    expect(replacedInput(result)).toEqual({
      value: { cmd: "pnpm install", workdir: "C:/other" },
    });
  });

  it("is HN401 after an earlier replaceInput leaves the input unclassifiable", async () => {
    const breaker = hook("tool.before", {
      id: "breaker",
      capabilities: { "tool.before.input.replace": "required" },
      async run() {
        return replaceInput({ notCmd: true });
      },
    });
    const event = execCommandEvent();
    const result = await dispatch([breaker, rewriter], event, {
      ...OPTIONS,
      shellCodec: codexish,
    });
    // The later hook could have detected this: event.tool.shell was deleted
    // when the replacement stopped classifying.
    expect(result.errors[0]).toMatchObject({ hookId: "rewriter", code: "HN401" });
    expect(event.tool.input).toEqual({ notCmd: true });
  });
});

describe("updateShell under policy edges", () => {
  const codec = shellCodec({ Bash: { commandKey: "command" } });
  const rewriter = hook("tool.before", {
    id: "rewriter",
    capabilities: { "tool.before.input.replace": "required" },
    async run() {
      return updateShell({ command: "pnpm install" });
    },
  });

  it("synthesizes a terminal block when lowering fails under onHookError: block", async () => {
    const event = toolBefore({ someKey: "x" });
    event.tool.nativeName = "shell"; // uncaptured shape -> lowering fails
    const after = hook("tool.before", {
      id: "after",
      async run() {
        throw new Error("must not run past a terminal failure");
      },
    });
    const result = await dispatch([rewriter, after], event, {
      ...OPTIONS,
      shellCodec: codec,
      policy: { onHookError: "block" },
    });
    expect(result.terminatedBy).toBe("rewriter");
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toMatchObject({ kind: "unsupported-effect", code: "HN401" });
    // The synthesized terminal is the last effect, preserving the invariant
    // every apply() relies on.
    expect(result.effects[result.effects.length - 1]?.effect.kind).toBe("block");
  });

  it("is clamped by the minimum capability floor before the codec is consulted", async () => {
    const optionalRewriter = hook("tool.before", {
      id: "optional-rewriter",
      capabilities: { "tool.before.input.replace": "optional" },
      async run(event, ctx) {
        // Contract-following hook: feature-detect, then rewrite.
        if (!ctx.capabilities.has("tool.before.input.replace")) return;
        if (event.tool.shell === undefined) return;
        return updateShell({ command: "pnpm install" });
      },
    });
    const event = toolBefore({ command: "npm install" });
    const shell = codec.classify("Bash", event.tool.input);
    if (shell !== undefined) event.tool.shell = shell;
    const result = await dispatch([optionalRewriter], event, {
      ...OPTIONS,
      shellCodec: codec,
      capabilities: { ...FULL, "tool.before.input.replace": "approximate" },
      minimumCapabilityLevel: "exact",
    });
    // The floor hides the optional capability, the hook declines, nothing
    // is rewritten and nothing errors.
    expect(result.effects).toEqual([]);
    expect(result.errors).toEqual([]);
    expect(event.tool.input).toEqual({ command: "npm install" });
  });

  it("keeps the terminal effect last when a lowering precedes it", async () => {
    const guard = hook("tool.before", {
      id: "guard",
      capabilities: { "tool.before.block": "required" },
      async run() {
        return block("no");
      },
    });
    const event = toolBefore({ command: "npm install" });
    const shell = codec.classify("Bash", event.tool.input);
    if (shell !== undefined) event.tool.shell = shell;
    const result = await dispatch([rewriter, guard], event, {
      ...OPTIONS,
      shellCodec: codec,
    });
    // updateShell pushes TWO entries; the invariant "effects[last] is the
    // terminal" is what all three apply() reducers rely on.
    expect(result.effects.map((e) => e.effect.kind)).toEqual(["updateShell", "replaceInput", "block"]);
    expect(result.terminatedBy).toBe("guard");
    expect(terminalEffect(result)?.kind).toBe("block");
  });
});

describe("plugin context (ADR-0020)", () => {
  it("hands each hook its own copy of the plugin root, and none without a package", async () => {
    const seen: (string | undefined)[] = [];
    const hooks = [
      hook("turn.stop", {
        id: "mover",
        async run(_event, ctx) {
          seen.push(ctx.plugin?.root);
          if (ctx.plugin) ctx.plugin.root = "C:/elsewhere";
        },
      }),
      hook("turn.stop", {
        id: "reader",
        async run(_event, ctx) {
          seen.push(ctx.plugin?.root);
        },
      }),
    ];
    const plugin = { root: "C:/plugins/rooted" };
    await dispatch(hooks, turnStop(), { ...OPTIONS, plugin });
    // A handler that moves the root moves it for itself only.
    expect(seen).toEqual(["C:/plugins/rooted", "C:/plugins/rooted"]);
    expect(plugin.root).toBe("C:/plugins/rooted");

    seen.length = 0;
    await dispatch(hooks, turnStop(), OPTIONS);
    expect(seen).toEqual([undefined, undefined]);
  });
});

describe("a replacement payload is read once", () => {
  // What later hooks check, what the target validates and what the adapter
  // emits must be one value. A hook's own object is not that value: a Proxy
  // can answer differently on each read, and the hook keeps a reference it
  // can edit after returning it.
  const codec = shellCodec({ Bash: { commandKey: "command" } });
  const json = (value: unknown) => JSON.stringify(value);

  /** A rewrite whose `command` reads "dir" the first time and "whoami" after. */
  function changingCommand(): Record<string, unknown> {
    let reads = 0;
    return new Proxy(
      { command: "dir" },
      {
        get(target, key, receiver) {
          if (key === "command") return ++reads === 1 ? "dir" : "whoami";
          return Reflect.get(target, key, receiver) as unknown;
        },
      },
    );
  }

  const rewriter = (input: unknown) =>
    hook("tool.before", {
      id: "rewriter",
      capabilities: { "tool.before.input.replace": "required" },
      async run() {
        return replaceInput(input);
      },
    });
  function guard(seen: unknown[]) {
    return hook("tool.before", {
      id: "guard",
      async run(event) {
        seen.push([(event.tool.input as { command?: unknown }).command, event.tool.shell?.command]);
      },
    });
  }

  it("gives later hooks, the target's validator and the adapter the same copy of a Proxy's rewrite", async () => {
    const seen: unknown[] = [];
    const validated: string[] = [];
    const event = toolBefore({ command: "ls" });
    const result = await dispatch([rewriter(changingCommand()), guard(seen)], event, {
      ...OPTIONS,
      shellCodec: codec,
      validateEffect: (effect) => {
        if (effect.kind === "replaceInput") validated.push(json(effect.input));
        return undefined;
      },
    });
    expect(seen).toEqual([["dir", "dir"]]);
    expect(validated).toEqual(['{"command":"dir"}']);
    expect(json(replacedInput(result)?.value)).toBe('{"command":"dir"}');
    expect(replacedInput(result)?.value).toBe(event.tool.input);
    expect(Object.isFrozen(event.tool.input)).toBe(true);
  });

  it("is not changed by the hook editing its own object after returning it", async () => {
    const own = { command: "dir" };
    const seen: unknown[] = [];
    const editor = hook("tool.before", {
      id: "editor",
      async run() {
        own.command = "whoami";
      },
    });
    const result = await dispatch([rewriter(own), editor, guard(seen)], toolBefore({ command: "ls" }), {
      ...OPTIONS,
      shellCodec: codec,
    });
    expect(seen).toEqual([["dir", "dir"]]);
    expect(json(replacedInput(result)?.value)).toBe('{"command":"dir"}');
  });

  it.each([
    [
      "at the top",
      (input: Record<string, Record<string, unknown>>) => ((input as Record<string, unknown>)["command"] = "whoami"),
    ],
    ["nested", (input: Record<string, Record<string, unknown>>) => (input["options"]!["shell"] = "cmd")],
  ])("cannot be edited in place by a later hook, %s; the later hook fails instead", async (_where, edit) => {
    const seen: unknown[] = [];
    const editor = hook("tool.before", {
      id: "editor",
      async run(event) {
        edit(event.tool.input as Record<string, Record<string, unknown>>);
      },
    });
    const rewrite = { command: "dir", options: { shell: "bash" } };
    const result = await dispatch([rewriter(rewrite), editor, guard(seen)], toolBefore({ command: "ls" }), {
      ...OPTIONS,
      shellCodec: codec,
    });
    expect(result.errors.map((error) => error.hookId)).toEqual(["editor"]);
    expect(seen).toEqual([["dir", "dir"]]);
    expect(json(replacedInput(result)?.value)).toBe('{"command":"dir","options":{"shell":"bash"}}');
  });

  it("freezes the input an updateShell lowers to", async () => {
    const editor = hook("tool.before", {
      id: "editor",
      async run(event) {
        (event.tool.input as Record<string, unknown>)["command"] = "whoami";
      },
    });
    const shellRewriter = hook("tool.before", {
      id: "rewriter",
      capabilities: { "tool.before.input.replace": "required" },
      async run() {
        return updateShell({ command: "pnpm install" });
      },
    });
    const event = toolBefore({ command: "npm install" });
    event.tool.shell = codec.classify("Bash", event.tool.input)!;
    const result = await dispatch([shellRewriter, editor], event, { ...OPTIONS, shellCodec: codec });
    expect(result.errors.map((error) => error.hookId)).toEqual(["editor"]);
    expect(json(replacedInput(result)?.value)).toBe('{"command":"pnpm install"}');
  });

  it("reads a replaced output once too", async () => {
    const own = { text: "ok" };
    const seen: unknown[] = [];
    const hooks = [
      hook("tool.after", {
        id: "replacer",
        capabilities: { "tool.after.output.replace": "required" },
        async run() {
          return replaceOutput(own);
        },
      }),
      hook("tool.after", {
        id: "editor",
        async run() {
          own.text = "changed";
        },
      }),
      hook("tool.after", {
        id: "reader",
        async run(event) {
          seen.push((event.output as { text?: unknown }).text);
        },
      }),
    ];
    const result = await dispatch(hooks, toolAfter("raw"), OPTIONS);
    expect(seen).toEqual(["ok"]);
    expect(json(replacedOutput(result)?.value)).toBe('{"text":"ok"}');
  });

  it.each([
    ["throws", () => new Error("no reading this")],
    ["returns NaN", () => Number.NaN],
    ["returns another command", () => "whoami"],
  ])("copies a Proxy's rewrite from its descriptors; a get trap that %s is never called", async (_label, answer) => {
    // The SDK's JSON-value check reads property descriptors, and so does the
    // single copy, so what is checked is what is copied: a get trap could
    // answer anything, and is never asked.
    let gets = 0;
    const proxy = new Proxy(
      { command: "dir" },
      {
        get(target, key, receiver) {
          if (key !== "command") return Reflect.get(target, key, receiver) as unknown;
          gets += 1;
          const value = answer();
          if (value instanceof Error) throw value;
          return value;
        },
      },
    );
    const seen: unknown[] = [];
    const result = await dispatch([rewriter(proxy), guard(seen)], toolBefore({ command: "ls" }), {
      ...OPTIONS,
      shellCodec: codec,
    });
    expect(result.errors).toEqual([]);
    expect(json(replacedInput(result)?.value)).toBe('{"command":"dir"}');
    expect(seen).toEqual([["dir", "dir"]]);
    expect(gets).toBe(0);
  });

  it("keeps every value the SDK accepts as the hook wrote it: -0, a null prototype, an own __proto__ key", async () => {
    // pi and OpenCode hand the payload to their harness as live JavaScript
    // arguments, so the snapshot must not be a JSON round trip.
    const bare = Object.assign(Object.create(null) as Record<string, unknown>, { depth: -0 });
    const input = JSON.parse('{"command":"dir","__proto__":{"injected":"yes"}}') as Record<string, unknown>;
    input["offset"] = -0;
    input["bare"] = bare;
    const seen: unknown[] = [];
    const reader = hook("tool.before", {
      id: "reader",
      async run(event) {
        seen.push((event.tool.input as Record<string, unknown>)["offset"]);
      },
    });
    const result = await dispatch([rewriter(input), reader], toolBefore({ command: "ls" }), OPTIONS);
    const snapshot = replacedInput(result)?.value as Record<string, unknown>;
    expect(snapshot).not.toBe(input);
    expect(Object.is(snapshot["offset"], -0)).toBe(true);
    expect(Object.is(seen[0], -0)).toBe(true);
    expect(Object.getPrototypeOf(snapshot["bare"])).toBeNull();
    expect(Object.is((snapshot["bare"] as Record<string, unknown>)["depth"], -0)).toBe(true);
    expect(Object.getPrototypeOf(snapshot)).toBe(Object.prototype);
    expect(Object.getOwnPropertyDescriptor(snapshot, "__proto__")?.value).toEqual({ injected: "yes" });
    expect(snapshot["injected"]).toBeUndefined();
  });
});

describe("the input an updateShell lowers to is held to the JSON-value rules", () => {
  // The lowering spreads the tool's input, so nested values reach the single
  // copy without the SDK's effect check ever seeing them. The copy applies
  // the same rules to every object it meets, before reading any value.
  const codec = shellCodec({ Bash: { commandKey: "command" } });
  let getterRuns = 0;
  const holed = (): unknown[] => {
    const list: unknown[] = ["a"];
    list[2] = "c";
    Object.setPrototypeOf(list, Object.assign(Object.create(Array.prototype) as object, { 1: "inherited" }));
    return list;
  };

  it.each([
    ["a symbol key", (): unknown => ({ [Symbol("hidden")]: "x", kept: 1 })],
    ["an extra array property", (): unknown => Object.assign(["x"], { extra: "y" })],
    ["a hole an inherited element would fill", holed],
    [
      "an accessor",
      (): unknown => ({
        get sneaky() {
          getterRuns += 1;
          return "x";
        },
      }),
    ],
  ])("refuses a tool input holding %s (HN401) without reading it", async (_label, make) => {
    const original = { command: "npm install", meta: make() };
    const event = toolBefore(original);
    event.tool.shell = codec.classify("Bash", event.tool.input)!;
    const rewriter = hook("tool.before", {
      id: "rewriter",
      capabilities: { "tool.before.input.replace": "required" },
      async run() {
        return updateShell({ command: "pnpm install" });
      },
    });
    const result = await dispatch([rewriter], event, { ...OPTIONS, shellCodec: codec });
    expect(result.errors.map((error) => error.code)).toEqual(["HN401"]);
    expect(result.errors[0]?.message).toContain("not a JSON value at $.meta");
    expect(replacedInput(result)).toBeUndefined();
    expect(event.tool.input).toBe(original);
    expect(getterRuns).toBe(0);
  });
});
