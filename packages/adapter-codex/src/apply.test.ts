import { describe, expect, it } from "vitest";

import type { HookResult } from "@hooknostic/sdk";
import { loadFixture } from "@hooknostic/testkit";

import { applyCodex, CODEX_DEFAULT_BLOCK_REASON, CODEX_DEFAULT_CONTINUE_REASON } from "./apply.js";
import { codexHarness } from "./harness.js";

const INVOCATION = { targetId: "codex", harnessVersion: codexHarness.referenceVersion };

function result(partial: Partial<HookResult> & Pick<HookResult, "event">): HookResult {
  return { schemaVersion: 1, effects: [], errors: [], ...partial };
}

describe("applyCodex", () => {
  it("encodes tool.before block as permissionDecision deny", async () => {
    const native = await applyCodex(
      result({
        event: "tool.before",
        effects: [
          {
            hookId: "guard",
            effect: { kind: "block", reason: "Refusing destructive root deletion" },
          },
        ],
        terminatedBy: "guard",
      }),
      {},
      INVOCATION,
    );
    expect(native).toEqual(loadFixture("codex", "0.148", "pre-tool-block.output.json"));
  });

  it("encodes input replacement as allow + updatedInput per the 0.148 protocol", async () => {
    const native = await applyCodex(
      result({
        event: "tool.before",
        effects: [
          {
            hookId: "rewrite",
            effect: { kind: "replaceInput", input: { command: "pnpm install" } },
          },
        ],
      }),
      {},
      INVOCATION,
    );
    expect(native).toEqual(loadFixture("codex", "0.148", "pre-tool-rewrite.output.json"));
  });

  // Defensive wire only: the engine rejects "ask" and the cell is unsupported
  // (.capture/codex-hook-ask). The playback watch sends this same fixture.
  it("encodes requestApproval as the schema's permissionDecision ask", async () => {
    const native = await applyCodex(
      result({
        event: "tool.before",
        effects: [
          {
            hookId: "ask",
            effect: {
              kind: "requestApproval",
              reason: "Database mutation requires explicit approval",
            },
          },
        ],
        terminatedBy: "ask",
      }),
      {},
      INVOCATION,
    );
    expect(native).toEqual(loadFixture("codex", "0.148", "pre-tool-ask.output.json"));
  });

  it("block wins over an earlier rewrite in the same dispatch", async () => {
    const native = await applyCodex(
      result({
        event: "tool.before",
        effects: [
          { hookId: "rewrite", effect: { kind: "replaceInput", input: { command: "x" } } },
          { hookId: "guard", effect: { kind: "block", reason: "no" } },
        ],
        terminatedBy: "guard",
      }),
      {},
      INVOCATION,
    );
    const hookSpecific = (native.body as Record<string, any>)["hookSpecificOutput"];
    expect(hookSpecific.permissionDecision).toBe("deny");
    expect(hookSpecific.updatedInput).toBeUndefined();
  });

  it("encodes preventStop and blockContinuation as decision block", async () => {
    for (const [event, fixture] of [
      ["turn.stop", "stop-prevent.output.json"],
      ["agent.stop", "stop-prevent.output.json"],
    ] as const) {
      const native = await applyCodex(
        result({
          event,
          effects: [
            {
              hookId: "h",
              effect: {
                kind: "preventStop",
                reason: "Tests have not been run yet; keep working.",
              },
            },
          ],
          terminatedBy: "h",
        }),
        {},
        INVOCATION,
      );
      expect(native).toEqual(loadFixture("codex", "0.148", fixture));
    }

    const cont = await applyCodex(
      result({
        event: "tool.after",
        effects: [
          {
            hookId: "halt",
            effect: {
              kind: "blockContinuation",
              reason: "Output contained credentials; do not proceed.",
            },
          },
        ],
        terminatedBy: "halt",
      }),
      {},
      INVOCATION,
    );
    expect(cont).toEqual(loadFixture("codex", "0.148", "post-tool-block-continuation.output.json"));
  });

  it("encodes permission.request block via decision.behavior deny", async () => {
    const native = await applyCodex(
      result({
        event: "permission.request",
        effects: [{ hookId: "g", effect: { kind: "block", reason: "Blocked by policy hook" } }],
        terminatedBy: "g",
      }),
      {},
      INVOCATION,
    );
    expect(native).toEqual(loadFixture("codex", "0.148", "permission-deny.output.json"));
  });

  it("encodes MCP output replacement via updatedMCPToolOutput", async () => {
    const native = await applyCodex(
      result({
        event: "tool.after",
        effects: [{ hookId: "redact", effect: { kind: "replaceOutput", output: "[redacted]" } }],
      }),
      {},
      INVOCATION,
    );
    expect(native.body).toEqual({
      hookSpecificOutput: {
        hookEventName: "PostToolUse",
        updatedMCPToolOutput: "[redacted]",
      },
    });
  });

  it("encodes a session-start notice as a top-level systemMessage beside its context", async () => {
    const native = await applyCodex(
      result({
        event: "session.start",
        effects: [
          { hookId: "a", effect: { kind: "notify", message: "first" } },
          { hookId: "b", effect: { kind: "notify", message: "second" } },
          { hookId: "c", effect: { kind: "addContext", context: "for the model" } },
        ],
      }),
      {},
      INVOCATION,
    );
    expect(native).toEqual({
      exitCode: 0,
      body: {
        systemMessage: "first\nsecond",
        hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "for the model" },
      },
    });
  });

  it("encodes a turn-stop notice as systemMessage beside a stop prevention, and none for a subagent stop", async () => {
    // Stop's systemMessage renders in the TUI from 0.171.0; SubagentStop's
    // renders nowhere (.capture/codex-stop-notice).
    const turn = await applyCodex(
      result({
        event: "turn.stop",
        effects: [
          { hookId: "n", effect: { kind: "notify", message: "checks passed" } },
          { hookId: "p", effect: { kind: "preventStop", reason: "run the tests" } },
        ],
        terminatedBy: "p",
      }),
      {},
      INVOCATION,
    );
    expect(turn).toEqual({
      exitCode: 0,
      body: { systemMessage: "checks passed", decision: "block", reason: "run the tests" },
    });
    const agent = await applyCodex(
      result({ event: "agent.stop", effects: [{ hookId: "n", effect: { kind: "notify", message: "checks passed" } }] }),
      {},
      INVOCATION,
    );
    expect(agent).toEqual({ exitCode: 0 });
  });

  it("encodes a compaction block as continue:false with its stop reason", async () => {
    // The pre-compact wire has no decision field (.capture/codex-model-request).
    const native = await applyCodex(
      result({
        event: "context.compact.before",
        effects: [{ hookId: "keep", effect: { kind: "block", reason: "keep the full history" } }],
        terminatedBy: "keep",
      }),
      {},
      INVOCATION,
    );
    expect(native).toEqual({ exitCode: 0, body: { continue: false, stopReason: "keep the full history" } });
  });

  it("sends a compaction block's reason and a Stop notice well formed", async () => {
    // Codex refuses a whole reply holding an unpaired surrogate
    // (.capture/codex-reply-acceptance), so half a pair becomes U+FFFD.
    const half = "\ud83d";
    const compact = await applyCodex(
      result({
        event: "context.compact.before",
        effects: [{ hookId: "keep", effect: { kind: "block", reason: `keep${half}` } }],
        terminatedBy: "keep",
      }),
      {},
      INVOCATION,
    );
    expect(compact).toEqual({ exitCode: 0, body: { continue: false, stopReason: "keep�" } });
    const stop = await applyCodex(
      result({ event: "turn.stop", effects: [{ hookId: "n", effect: { kind: "notify", message: `done${half}` } }] }),
      {},
      INVOCATION,
    );
    expect(stop).toEqual({ exitCode: 0, body: { systemMessage: "done�" } });
  });

  it("writes nothing for model.request.before, whose output Codex treats as diagnostic", async () => {
    const native = await applyCodex(
      result({
        event: "model.request.before",
        effects: [{ hookId: "ctx", effect: { kind: "addContext", context: "never delivered" } }],
      }),
      {},
      INVOCATION,
    );
    expect(native).toEqual({ exitCode: 0 });
  });

  it("emits no systemMessage on SubagentStop, which renders it nowhere", async () => {
    const native = await applyCodex(
      result({ event: "agent.stop", effects: [{ hookId: "a", effect: { kind: "notify", message: "x" } }] }),
      {},
      INVOCATION,
    );
    expect(native).toEqual({ exitCode: 0 });
  });

  it("emits a clean exit 0 when there is nothing to say", async () => {
    expect(await applyCodex(result({ event: "session.end" }), {}, INVOCATION)).toEqual({
      exitCode: 0,
    });
  });

  // Codex rejects a deny or decision:block whose reason is empty after
  // trimming, and then lets the call, prompt or stop go ahead
  // (.capture/codex-reply-acceptance, 0.148.0 and 0.175.0).
  describe("a block with an empty reason", () => {
    const terminal = (event: HookResult["event"], effect: HookResult["effects"][number]["effect"]) =>
      applyCodex(result({ event, effects: [{ hookId: "h", effect }], terminatedBy: "h" }), {}, INVOCATION);

    // U+0085 and U+3000 are whitespace to Rust's trim; U+0085 is not to JavaScript's.
    it.each(["", "   ", "\n\t", "\u0085", " \u0085 ", "　"])("still denies tool.before (reason %j)", async (reason) => {
      const native = await terminal("tool.before", { kind: "block", reason });
      expect(native.body).toEqual({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: CODEX_DEFAULT_BLOCK_REASON,
        },
      });
    });

    it("keeps context the same reply carries", async () => {
      // A rejected deny drops its additionalContext too.
      const native = await applyCodex(
        result({
          event: "tool.before",
          effects: [
            { hookId: "c", effect: { kind: "addContext", context: "why" } },
            { hookId: "h", effect: { kind: "block", reason: "" } },
          ],
          terminatedBy: "h",
        }),
        {},
        INVOCATION,
      );
      expect(native.body).toEqual({
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          additionalContext: "why",
          permissionDecision: "deny",
          permissionDecisionReason: CODEX_DEFAULT_BLOCK_REASON,
        },
      });
    });

    it("still blocks prompt.before", async () => {
      expect((await terminal("prompt.before", { kind: "block", reason: " " })).body).toEqual({
        decision: "block",
        reason: CODEX_DEFAULT_BLOCK_REASON,
      });
    });

    it("still blocks continuation after tool.after", async () => {
      expect((await terminal("tool.after", { kind: "blockContinuation", reason: "" })).body).toEqual({
        decision: "block",
        reason: CODEX_DEFAULT_BLOCK_REASON,
      });
    });

    it.each(["turn.stop", "agent.stop"] as const)("still prevents %s", async (event) => {
      for (const reason of ["", "  "]) {
        expect((await terminal(event, { kind: "preventStop", reason })).body).toEqual({
          decision: "block",
          reason: CODEX_DEFAULT_CONTINUE_REASON,
        });
      }
    });

    it("keeps a reason Rust's trim leaves non-empty, such as U+FEFF", async () => {
      // JavaScript's trim() strips U+FEFF; Rust's does not, so Codex accepts it.
      const native = await terminal("tool.before", { kind: "block", reason: "﻿" });
      expect(native.body).toMatchObject({ hookSpecificOutput: { permissionDecisionReason: "﻿" } });
    });

    it("keeps a reason that has text, untrimmed", async () => {
      const native = await terminal("tool.before", { kind: "block", reason: "  no  " });
      expect(native.body).toMatchObject({ hookSpecificOutput: { permissionDecisionReason: "  no  " } });
    });

    it("leaves a permission.request deny message as it is, which Codex accepts empty", async () => {
      expect((await terminal("permission.request", { kind: "block", reason: "" })).body).toEqual({
        hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "deny", message: "" } },
      });
    });
  });
});
