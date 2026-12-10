import { describe, expect, it } from "vitest";

import type { HookResult } from "@hooknostic/sdk";
import { loadFixture } from "@hooknostic/testkit";

import { applyClaude, PRECOMPACT_PLAIN_PREFIX } from "./apply.js";
import { claudeHarness } from "./harness.js";

const INVOCATION = { targetId: "claude", harnessVersion: claudeHarness.referenceVersion };

function result(partial: Partial<HookResult> & Pick<HookResult, "event">): HookResult {
  return { schemaVersion: 1, effects: [], errors: [], ...partial };
}

describe("applyClaude", () => {
  it("encodes tool.before block as a permissionDecision deny", async () => {
    const native = await applyClaude(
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
    expect(native).toEqual(loadFixture("claude", "2.1", "pre-tool-block.output.json"));
  });

  it("block wins over an earlier rewrite in the same dispatch", async () => {
    // Cross-adapter agreement: Codex and OpenCode both suppress a recorded
    // rewrite on a terminal deny. The prior test that appeared to cover this
    // (serialization.test.ts) used a cyclic rewrite that dispatch rejected
    // before it was ever recorded -- vacuous against any mutant here.
    const native = await applyClaude(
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
    const hookSpecific = (native.body as Record<string, unknown>)["hookSpecificOutput"] as Record<string, unknown>;
    expect(hookSpecific["permissionDecision"]).toBe("deny");
    expect(hookSpecific["updatedInput"]).toBeUndefined();
  });

  it("encodes input replacement as updatedInput", async () => {
    const native = await applyClaude(
      result({
        event: "tool.before",
        effects: [
          {
            hookId: "rewrite",
            effect: {
              kind: "replaceInput",
              input: { command: "pnpm install", description: "Echo fixture string" },
            },
          },
        ],
      }),
      {},
      INVOCATION,
    );
    expect(native).toEqual(loadFixture("claude", "2.1", "pre-tool-rewrite.output.json"));
  });

  it("joins accumulated context into additionalContext", async () => {
    const native = await applyClaude(
      result({
        event: "tool.before",
        effects: [
          { hookId: "a", effect: { kind: "addContext", context: "repo: hooknostic" } },
          { hookId: "b", effect: { kind: "addContext", context: "branch: master" } },
        ],
      }),
      {},
      INVOCATION,
    );
    expect(native).toEqual(loadFixture("claude", "2.1", "pre-tool-context.output.json"));
  });

  it("encodes requestApproval as permissionDecision ask", async () => {
    const native = await applyClaude(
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
    expect(native).toEqual(loadFixture("claude", "2.1", "pre-tool-approval.output.json"));
  });

  it("encodes preventStop as an exit-0 decision (honored on Stop/SubagentStop)", async () => {
    for (const event of ["turn.stop", "agent.stop"] as const) {
      const native = await applyClaude(
        result({
          event,
          effects: [
            {
              hookId: "continue",
              effect: {
                kind: "preventStop",
                reason: "Tests have not been run yet; keep working.",
              },
            },
          ],
          terminatedBy: "continue",
        }),
        {},
        INVOCATION,
      );
      expect(native).toEqual(loadFixture("claude", "2.1", "stop-prevent.output.json"));
    }
  });

  it("encodes notify as a top-level systemMessage", async () => {
    for (const event of ["turn.stop", "agent.stop"] as const) {
      const native = await applyClaude(
        result({
          event,
          effects: [
            {
              hookId: "notice",
              effect: {
                kind: "notify",
                message: "hooknostic: 3 files are still uncommitted.",
              },
            },
          ],
        }),
        {},
        INVOCATION,
      );
      expect(native).toEqual(loadFixture("claude", "2.1", "stop-notify.output.json"));
    }
  });

  it("carries a notification through a terminal preventStop", async () => {
    // The composition the JSON encoding exists for: exit 2 cannot carry a body,
    // so under the old encoding this notice was unreachable. Verified live on
    // 2.1.250 — the reason reaches the model, the notice reaches only the user.
    const native = await applyClaude(
      result({
        event: "turn.stop",
        effects: [
          {
            hookId: "notice",
            effect: { kind: "notify", message: "hooknostic: 3 files are still uncommitted." },
          },
          {
            hookId: "continue",
            effect: {
              kind: "preventStop",
              reason: "Tests have not been run yet; keep working.",
            },
          },
        ],
        terminatedBy: "continue",
      }),
      {},
      INVOCATION,
    );
    expect(native).toEqual(loadFixture("claude", "2.1", "stop-notify-prevent.output.json"));
  });

  it("joins multiple notifications in declaration order", async () => {
    const native = await applyClaude(
      result({
        event: "turn.stop",
        effects: [
          { hookId: "a", effect: { kind: "notify", message: "first" } },
          { hookId: "b", effect: { kind: "notify", message: "second" } },
        ],
      }),
      {},
      INVOCATION,
    );
    expect(native).toEqual({ exitCode: 0, body: { systemMessage: "first\nsecond" } });
  });

  it("keeps a session-start notice top-level, beside its context", async () => {
    const native = await applyClaude(
      result({
        event: "session.start",
        effects: [
          { hookId: "a", effect: { kind: "notify", message: "for the user" } },
          { hookId: "b", effect: { kind: "addContext", context: "for the model" } },
        ],
      }),
      {},
      INVOCATION,
    );
    expect(native).toEqual({
      exitCode: 0,
      body: {
        systemMessage: "for the user",
        hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "for the model" },
      },
    });
  });

  it("encodes blockContinuation approximately via exit 2 stderr", async () => {
    const native = await applyClaude(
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
    expect(native).toEqual(loadFixture("claude", "2.1", "post-tool-block-continuation.output.json"));
  });

  it("encodes prompt.before and compact blocks via exit 2", async () => {
    for (const event of ["prompt.before", "context.compact.before"] as const) {
      const native = await applyClaude(
        result({
          event,
          effects: [{ hookId: "g", effect: { kind: "block", reason: "not allowed" } }],
          terminatedBy: "g",
        }),
        {},
        INVOCATION,
      );
      expect(native).toEqual({ exitCode: 2, stderr: "not allowed" });
    }
  });

  it("encodes permission.request block as hookSpecificOutput.decision.behavior deny (permissionDecision is ignored on that event)", async () => {
    const native = await applyClaude(
      result({
        event: "permission.request",
        effects: [{ hookId: "g", effect: { kind: "block", reason: "nope" } }],
        terminatedBy: "g",
      }),
      {},
      INVOCATION,
    );
    expect(native.exitCode).toBe(0);
    expect(native.body).toEqual({
      hookSpecificOutput: {
        hookEventName: "PermissionRequest",
        decision: { behavior: "deny", message: "nope" },
      },
    });
  });

  it("gives PreCompact its context as plain stdout, the channel that reaches the summary", async () => {
    const native = await applyClaude(
      result({
        event: "context.compact.before",
        effects: [
          { hookId: "a", effect: { kind: "addContext", context: "Keep the failing test names." } },
          { hookId: "b", effect: { kind: "addContext", context: "Drop the build logs." } },
        ],
      }),
      {},
      INVOCATION,
    );
    expect(native).toEqual({ exitCode: 0, stdout: "Keep the failing test names.\nDrop the build logs." });
  });

  it.each([['{"decision":"block","reason":"x"}'], ['  \n{"decision":"block"}'], ['[{"decision":"block"}]']])(
    "never lets PreCompact context %j parse as a hook object that could block compaction",
    async (context) => {
      // Review finding: Claude Code reads PreCompact stdout opening with "{" as a
      // hook object, and {"decision":"block"} stopped the compaction on 2.1.238
      // and 2.1.337 (.capture/claude-hook-outputs). Context is instructions only.
      const native = await applyClaude(
        result({
          event: "context.compact.before",
          effects: [{ hookId: "a", effect: { kind: "addContext", context } }],
        }),
        {},
        INVOCATION,
      );
      expect(native.exitCode).toBe(0);
      expect(native.stdout).toBe(`${PRECOMPACT_PLAIN_PREFIX}${context}`);
      expect(() => JSON.parse(native.stdout!)).toThrow();
      expect(native.stdout!.trimStart()[0]).not.toMatch(/[{[]/);
    },
  );

  it("fits PreCompact context under Claude's 10,000-character stdout cut, and says which hooks lost text", async () => {
    // Review finding: the portable context budget (16,000) exceeds Claude's
    // per-hook stdout cap at PreCompact, and the line breaks joining hooks and
    // any plain-text prefix count too. Claude cuts silently for the author
    // (from 2.1.314; earlier builds could fail the compaction on large output).
    const native = await applyClaude(
      result({
        event: "context.compact.before",
        effects: [
          { hookId: "first", effect: { kind: "addContext", context: "a".repeat(6_000) } },
          { hookId: "second", effect: { kind: "addContext", context: "b".repeat(3_999) } },
          { hookId: "third", effect: { kind: "addContext", context: "c".repeat(500) } },
        ],
      }),
      {},
      INVOCATION,
    );
    // 6,000 + 1 + 3,999 = 10,000 exactly: "second" fits whole, "third" is cut.
    expect(native.stdout).toHaveLength(10_000);
    expect(native.stdout).toBe(`${"a".repeat(6_000)}\n${"b".repeat(3_999)}`);
    expect(native.stderr).toMatch(/^hooknostic HN103 \[third\]: .*10000 characters/);
    expect(native.stderr).not.toContain("[first]");
    expect(native.stderr).not.toContain("[second]");
  });

  it("counts the plain-text prefix against the cut", async () => {
    const context = `{${"x".repeat(9_990)}}`;
    const native = await applyClaude(
      result({
        event: "context.compact.before",
        effects: [{ hookId: "json", effect: { kind: "addContext", context } }],
      }),
      {},
      INVOCATION,
    );
    expect(native.stdout).toHaveLength(10_000);
    expect(native.stdout!.startsWith(PRECOMPACT_PLAIN_PREFIX)).toBe(true);
    expect(native.stderr).toMatch(/^hooknostic HN103 \[json\]:/);
  });

  it("lets a PreCompact block win over its context", async () => {
    const native = await applyClaude(
      result({
        event: "context.compact.before",
        effects: [
          { hookId: "a", effect: { kind: "addContext", context: "Keep the failing test names." } },
          { hookId: "g", effect: { kind: "block", reason: "not now" } },
        ],
        terminatedBy: "g",
      }),
      {},
      INVOCATION,
    );
    expect(native).toEqual({ exitCode: 2, stderr: "not now" });
  });

  describe("tool.after output replacement (updatedToolOutput)", () => {
    // .capture/claude-hook-outputs: Claude gives the model a replacement only
    // in the tool's own output shape and silently keeps the original otherwise.
    const replace = (output: unknown, nativeEvent: unknown) =>
      applyClaude(
        result({ event: "tool.after", effects: [{ hookId: "redact", effect: { kind: "replaceOutput", output } }] }),
        nativeEvent,
        INVOCATION,
      );

    it("puts a string into Bash's stdout, in the shape that reached the model", async () => {
      const native = await replace("[redacted]", loadFixture("claude", "2.1", "post-tool-bash.input.json"));
      expect(native).toEqual(loadFixture("claude", "2.1", "post-tool-replace-bash.output.json"));
    });

    it("puts a string into a text Read's file content", async () => {
      const native = await replace("[redacted]", loadFixture("claude", "2.1", "post-tool-read.input.json"));
      expect(native).toEqual(loadFixture("claude", "2.1", "post-tool-replace-read.output.json"));
    });

    it("sends an MCP tool a string or content blocks as they are, and JSON-encodes anything else", async () => {
      const mcp = loadFixture("claude", "2.1", "post-tool-mcp.input.json");
      const field = async (output: unknown) =>
        ((await replace(output, mcp)).body as { hookSpecificOutput: Record<string, unknown> }).hookSpecificOutput[
          "updatedToolOutput"
        ];
      expect(await field("[redacted]")).toBe("[redacted]");
      const blocks = [{ type: "text", text: "[redacted]" }];
      expect(await field(blocks)).toEqual(blocks);
      // 2.1.238 failed the call on an object; a string reaches every build.
      expect(await replace({ redacted: true, items: 2 }, mcp)).toEqual(
        loadFixture("claude", "2.1", "post-tool-replace-mcp.output.json"),
      );
      expect(await field(["not", "blocks"])).toBe('["not","blocks"]');
      // Only text blocks carrying their text pass as blocks: 2.1.238 failed the
      // call on a text block without it (its sizing reads text.length).
      expect(await field([{ type: "text" }])).toBe('[{"type":"text"}]');
      expect(await field([])).toBe("[]");
      expect(await field([{ type: "image", data: "AAAA", mimeType: "image/png" }])).toBe(
        '[{"type":"image","data":"AAAA","mimeType":"image/png"}]',
      );
    });

    it("refuses a Bash object Claude ignores and passes one it takes", async () => {
      // Bash's output schema (2.1.238 and 2.1.337) requires stdout and stderr
      // strings and an interrupted boolean; every shape below that lacks them
      // left the original in front of the model (.capture/claude-hook-outputs).
      const bash = loadFixture("claude", "2.1", "post-tool-bash.input.json");
      for (const ignored of [
        { stdout: "x" },
        { stdout: "x", stderr: "" },
        { text: "x" },
        { stdout: "x", stderr: "", interrupted: false, isImage: "no" },
        // Ignored by both builds: a wrong-typed optional field fails the whole object.
        { stdout: "x", stderr: "", interrupted: false, noOutputExpected: "no" },
        // Taken by both builds, which strip it, but not a field the adapter can
        // check against every build's schema, so refused.
        { stdout: "x", stderr: "", interrupted: false, persistedOutputPath: "C:\\original.txt" },
        { stdout: "x", stderr: "", interrupted: false, hknUnknownField: 1 },
      ]) {
        const native = await replace(ignored, bash);
        expect(native.body, JSON.stringify(ignored)).toBeUndefined();
        expect(native.stderr).toMatch(/stdout and stderr strings and an interrupted boolean/);
      }
      for (const taken of [
        { stdout: "x", stderr: "", interrupted: false },
        { stdout: "x", stderr: "", interrupted: true, isImage: false, noOutputExpected: false },
      ]) {
        const native = await replace(taken, bash);
        expect(
          (native.body as { hookSpecificOutput: Record<string, unknown> }).hookSpecificOutput["updatedToolOutput"],
        ).toEqual(taken);
      }
    });

    it("passes an object through for a built-in tool: it is the author's native shape", async () => {
      const shaped = { stdout: "x", stderr: "", interrupted: false, isImage: false };
      const native = await replace(shaped, loadFixture("claude", "2.1", "post-tool-bash.input.json"));
      expect(native).toEqual({
        exitCode: 0,
        body: { hookSpecificOutput: { hookEventName: "PostToolUse", updatedToolOutput: shaped } },
      });
    });

    it("sends nothing it cannot shape, and says so on stderr instead of letting it vanish", async () => {
      const write = { tool_name: "Write", tool_response: { type: "create", filePath: "C:\\x.txt" } };
      const image = {
        tool_name: "Read",
        tool_response: { type: "image", file: { base64: "AAAA", type: "image/png" } },
      };
      for (const [output, nativeEvent] of [
        ["[redacted]", write],
        ["[redacted]", image],
        [42, loadFixture("claude", "2.1", "post-tool-bash.input.json")],
      ] as const) {
        const native = await replace(output, nativeEvent);
        expect(native.body).toBeUndefined();
        expect(native.exitCode).toBe(0);
        expect(native.stderr).toMatch(
          /^hooknostic: Claude Code replaces \w+'s output only with a value in that tool's own output shape/,
        );
      }
    });

    it("leaves the original Bash result no other channel to the model: an allowlisted replacement", async () => {
      // Review finding: spreading the native response kept structuredContent
      // and a persistedOutputPath, which Claude's Bash renderers can show in
      // place of stdout, so a redaction could still deliver the original. The
      // replacement carries the four fields the capture saw reach the model,
      // with the original's interrupted flag.
      const bash = {
        tool_name: "Bash",
        tool_response: {
          stdout: "secret",
          stderr: "secret on stderr",
          interrupted: true,
          isImage: false,
          noOutputExpected: false,
          structuredContent: { result: "secret" },
          persistedOutputPath: "C:\\tool-results\\secret.txt",
          persistedOutputSize: 99_999,
        },
      };
      const native = await replace("[redacted]", bash);
      expect(native.body).toEqual({
        hookSpecificOutput: {
          hookEventName: "PostToolUse",
          updatedToolOutput: { stdout: "[redacted]", stderr: "", interrupted: true, isImage: false },
        },
      });
      expect(JSON.stringify(native.body)).not.toContain("secret");
    });

    it("keeps a replacement when a later hook blocks the continuation: both in one JSON answer", async () => {
      // Review finding: blockContinuation answered with exit 2 and no body, so
      // a redaction a later hook stopped on sent the model the original result
      // while the handlers in between saw the replacement. One JSON answer with
      // updatedToolOutput and a top-level decision "block" put both in front of
      // the model on 2.1.238 and 2.1.337 (.capture/claude-hook-outputs).
      const native = await applyClaude(
        result({
          event: "tool.after",
          effects: [
            { hookId: "redact", effect: { kind: "replaceOutput", output: "[redacted]" } },
            { hookId: "stop", effect: { kind: "blockContinuation", reason: "secrets in output" } },
          ],
          terminatedBy: "stop",
        }),
        loadFixture("claude", "2.1", "post-tool-bash.input.json"),
        INVOCATION,
      );
      expect(native).toEqual({
        exitCode: 0,
        body: {
          decision: "block",
          reason: "secrets in output",
          hookSpecificOutput: {
            hookEventName: "PostToolUse",
            updatedToolOutput: { stdout: "[redacted]", stderr: "", interrupted: false, isImage: false },
          },
        },
      });
    });

    it("drops an image flag when a string replaces Bash output", async () => {
      const bash = {
        tool_name: "Bash",
        tool_response: { stdout: "AAAA", stderr: "", interrupted: false, isImage: true },
      };
      const native = await replace("[redacted]", bash);
      expect(native.body).toEqual({
        hookSpecificOutput: {
          hookEventName: "PostToolUse",
          updatedToolOutput: { stdout: "[redacted]", stderr: "", interrupted: false, isImage: false },
        },
      });
    });
  });

  it("emits a clean exit 0 with no body when there are no effects", async () => {
    const native = await applyClaude(result({ event: "session.end" }), {}, INVOCATION);
    expect(native).toEqual({ exitCode: 0 });
  });
});
