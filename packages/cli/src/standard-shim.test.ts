import { spawnSync } from "node:child_process";

import { describe, expect, it } from "vitest";

// Exercise the shipped command, including stdout ownership *before* entry evaluation.
const shim = new URL("../dist/shims/agent-plugins.mjs", import.meta.url).href;
const input = { hook_event_name: "UserPromptSubmit", session_id: "s", cwd: "/repo", prompt: "deny" };

function invoke(bytes: Buffer, event = "UserPromptSubmit") {
  return spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `
    import { runStandardCommand } from ${JSON.stringify(shim)};
    await runStandardCommand(async () => {
      console.log("loading");
      return { default: { name: "guard", hooks: [{
        id: "gate", event: "prompt.before", capabilities: {"prompt.before.block": "required"},
        run: ({ prompt }) => {
          process.stdout.write("running\\n");
          if (prompt === "throw") throw new Error("handler error");
          if (prompt) return {kind: "block", reason: "no"};
        }
      }] } };
    }, { targetId: "portable", pluginRoot: "/plugin", policy: { onHookError: "block" },
         declarations: [{ id: "gate", event: "prompt.before", capabilities: {"prompt.before.block": "required"} }] });
  `,
      "--",
      "entry",
      event,
    ],
    { input: bytes, encoding: "utf8", timeout: 15_000 },
  );
}

describe("Agent Plugins 1.1 command shim", () => {
  it("isolates diagnostics and writes exactly one denial or zero bytes", () => {
    const deny = invoke(Buffer.from(JSON.stringify(input)));
    expect(deny.status, deny.stderr).toBe(0);
    expect(deny.stderr).toContain("loading\nrunning");
    expect(JSON.parse(deny.stdout)).toEqual({ decision: "deny", reason: "no" });
    const empty = invoke(Buffer.from(JSON.stringify({ ...input, prompt: "" })));
    expect(empty.status, empty.stderr).toBe(0);
    expect(empty.stdout).toBe("");
    const failure = invoke(Buffer.from(JSON.stringify({ ...input, prompt: "throw" })));
    expect(failure.status, failure.stderr).toBe(0);
    expect(JSON.parse(failure.stdout)).toMatchObject({
      decision: "deny",
      reason: expect.stringContaining("handler error"),
    });
    expect(failure.stderr).toContain("handler error");
  });

  it("returns failure, not a successful abstention, before loading source on invalid input", () => {
    const bytes = Buffer.from(JSON.stringify(input));
    const invalid = Buffer.from(bytes);
    invalid[invalid.indexOf("deny")] = 0xff;
    for (const reply of [invoke(invalid), invoke(Buffer.concat([bytes, bytes])), invoke(bytes, "SessionStart")]) {
      expect(reply.status, reply.stderr).toBe(1);
      expect(reply.stdout).toBe("");
      expect(reply.stderr).not.toContain("loading");
      expect(reply.stderr).toContain("hooknostic internal");
    }
  });
});
