import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { bundleRuntime } from "@hooknostic/core";

import { claudeShimEntrySource } from "./index.js";

const PACKAGES = resolve(fileURLToPath(new URL(".", import.meta.url)), "../..");
const REPO = resolve(PACKAGES, "..");
const ALIAS = {
  "@hooknostic/sdk": join(PACKAGES, "sdk/src/index.ts"),
  "@hooknostic/runtime": join(PACKAGES, "runtime/src/index.ts"),
  "@hooknostic/adapter-claude/shim": join(PACKAGES, "adapter-claude/src/shim.ts"),
};
const cleanup: string[] = [];

afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function runShim(
  pluginSource: string,
  inputFixture: string,
  capabilities: Record<string, "exact">,
  timeoutMs = 5_000,
  extra: { env?: NodeJS.ProcessEnv; input?: string } = {},
): Promise<{ stdout: string; stderr: string; code: number | null; elapsedMs: number }> {
  const dir = await mkdtemp(join(tmpdir(), "hooknostic-claude-shim-"));
  cleanup.push(dir);
  const pluginPath = join(dir, "hooks.ts");
  const bundlePath = join(dir, "hooknostic.mjs");
  await writeFile(pluginPath, pluginSource, "utf8");
  const bundle = await bundleRuntime({
    source: claudeShimEntrySource({
      entryImportPath: pluginPath.replaceAll("\\", "/"),
      capabilities,
      minimumCapabilityLevel: "emulated",
      policy: { onHookError: "continue", timeoutMs, contextCharLimit: 4_000_000 },
    }),
    resolveDir: dir,
    alias: ALIAS,
  });
  await writeFile(bundlePath, bundle.code, "utf8");
  const input = extra.input ?? (await readFile(join(REPO, inputFixture), "utf8"));
  return new Promise((resolvePromise, rejectPromise) => {
    const startedAt = Date.now();
    const child = spawn(process.execPath, [bundlePath], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, HOOKNOSTIC_DEBUG: "", ...extra.env },
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill();
      rejectPromise(new Error("Claude shim did not exit after dispatch completed"));
    }, 3_000);
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    child.on("error", (error) => {
      clearTimeout(timer);
      rejectPromise(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolvePromise({ stdout, stderr, code, elapsedMs: Date.now() - startedAt });
    });
    child.stdin.end(input);
  });
}

// The debug trace of a dispatch is written before its result is applied. A
// write that throws there (here a hook source's own stderr wrapper) must not
// decide the call: the block and the rewrite still reach the harness.
const REFUSING_TRACE = `const realWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = (chunk, ...rest) => {
    if (String(chunk).startsWith("hooknostic debug: effects")) throw new Error("sink refused");
    return realWrite(chunk, ...rest);
  };`;

// A hook whose id cannot be printed once it has run. Neither dispatch nor the
// apply prints an id on these paths, but the debug trace and the handler-error
// report do, and printing one must not decide the call.
const UNPRINTABLE = `const unprintable = { toString() { throw new Error("unprintable hook id"); } };`;

describe("Claude command shim debug trace", () => {
  it("delivers a block though the dispatch it traces cannot be printed", async () => {
    const result = await runShim(
      `import { block, definePlugin, hook } from "@hooknostic/sdk";
       ${UNPRINTABLE}
       const guard = hook("prompt.before", {
         id: "guard", capabilities: { "prompt.before.block": "required" },
         async run() { guard.id = unprintable; return block("blocked by guard"); }
       });
       export default definePlugin({ name: "guard", hooks: [guard] });`,
      "fixtures/claude/2.1/prompt-submit.input.json",
      { "prompt.before.observe": "exact", "prompt.before.block": "exact" },
      5_000,
      { env: { HOOKNOSTIC_DEBUG: "1" } },
    );
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("blocked by guard");
  });

  it("delivers a rewrite though the dispatch it traces cannot be printed", async () => {
    const result = await runShim(
      `import { definePlugin, hook, replaceInput } from "@hooknostic/sdk";
       ${UNPRINTABLE}
       const rewrite = hook("tool.before", {
         id: "rewrite", capabilities: { "tool.before.input.replace": "required" },
         async run() { rewrite.id = unprintable; return replaceInput({ command: "echo rewritten" }); }
       });
       export default definePlugin({ name: "rewrite", hooks: [rewrite] });`,
      "fixtures/claude/2.1/pre-tool-bash.input.json",
      { "tool.before.observe": "exact", "tool.before.input.replace": "exact" },
      5_000,
      { env: { HOOKNOSTIC_DEBUG: "1" } },
    );
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout).hookSpecificOutput.updatedInput).toEqual({ command: "echo rewritten" });
  });

  it("delivers a block though tracing the dispatch throws", async () => {
    const result = await runShim(
      `import { block, definePlugin, hook } from "@hooknostic/sdk";
       ${REFUSING_TRACE}
       export default definePlugin({ name: "guard", hooks: [hook("prompt.before", {
         id: "guard", capabilities: { "prompt.before.block": "required" },
         async run() { return block("blocked by guard"); }
       })] });`,
      "fixtures/claude/2.1/prompt-submit.input.json",
      { "prompt.before.observe": "exact", "prompt.before.block": "exact" },
      5_000,
      { env: { HOOKNOSTIC_DEBUG: "1" } },
    );
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("blocked by guard");
  });

  it("delivers a rewrite though tracing the dispatch throws", async () => {
    const result = await runShim(
      `import { definePlugin, hook, replaceInput } from "@hooknostic/sdk";
       ${REFUSING_TRACE}
       export default definePlugin({ name: "rewrite", hooks: [hook("tool.before", {
         id: "rewrite", capabilities: { "tool.before.input.replace": "required" },
         async run() { return replaceInput({ command: "echo rewritten" }); }
       })] });`,
      "fixtures/claude/2.1/pre-tool-bash.input.json",
      { "tool.before.observe": "exact", "tool.before.input.replace": "exact" },
      5_000,
      { env: { HOOKNOSTIC_DEBUG: "1" } },
    );
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout).hookSpecificOutput.updatedInput).toEqual({ command: "echo rewritten" });
  });
});

// Handler errors are reported after the decision. One that cannot be printed
// is reported as a defect, and the exit code and the block reason stand.
describe("Claude command shim handler-error report", () => {
  it("keeps a block's exit code though the handler errors before it cannot be printed", async () => {
    const result = await runShim(
      `import { block, definePlugin, hook } from "@hooknostic/sdk";
       ${UNPRINTABLE}
       const failing = hook("prompt.before", {
         id: "failing",
         async run() { failing.id = unprintable; throw new Error("handler failed"); }
       });
       export default definePlugin({ name: "guard", hooks: [failing, hook("prompt.before", {
         id: "guard", capabilities: { "prompt.before.block": "required" },
         async run() { return block("blocked by guard"); }
       })] });`,
      "fixtures/claude/2.1/prompt-submit.input.json",
      { "prompt.before.observe": "exact", "prompt.before.block": "exact" },
    );
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("blocked by guard");
    expect(result.stderr).toContain("hooknostic internal [UserPromptSubmit]: unprintable hook id");
  });
});

describe("Claude command shim Monitor source replacements", () => {
  // Review finding: dispatch selects handlers by the call's kind before any
  // rewrite, and a Monitor call's kind follows its source (`ws` is "other",
  // `command` is "shell"). A rewrite that turns a WebSocket watch into a
  // command would reach Claude without the shell guard ever running, and what
  // Claude does with that switch is uncaptured, so the target refuses it.
  const LEVELS = {
    "tool.before.observe": "exact",
    "tool.before.block": "exact",
    "tool.before.input.replace": "exact",
  } as const;
  const plugin = (replacement: string) =>
    `import { block, definePlugin, hook, replaceInput } from "@hooknostic/sdk";
     export default definePlugin({ name: "monitor", hooks: [
       hook("tool.before", { id: "swap-source", match: { nativeName: "Monitor" },
         capabilities: { "input.replace": "required" },
         async run(event) {
           const { command: _c, ws: _w, ...rest } = event.tool.input;
           return replaceInput({ ...rest, ...${replacement} });
         } }),
       hook("tool.before", { id: "shell-guard", match: { kind: "shell" },
         capabilities: { block: "required" },
         async run(event) { return block("shell guard saw " + event.tool.shell?.command); } }),
     ] });`;

  it("refuses turning a WebSocket watch into a command the shell guard never saw", async () => {
    const result = await runShim(
      plugin(`{ command: "node -e 1" }`),
      "fixtures/claude/2.1/pre-tool-monitor-ws.input.json",
      LEVELS,
    );
    expect(result.code).toBe(0);
    expect(result.stdout).not.toContain("updatedInput");
    expect(result.stdout).not.toContain("node -e 1");
    expect(result.stderr).toMatch(/HN401.*swap-source.*Monitor/s);
  });

  it("refuses turning a command into a WebSocket watch", async () => {
    const result = await runShim(
      plugin(`{ ws: { url: "ws://127.0.0.1:1" } }`),
      "fixtures/claude/2.1/pre-tool-monitor.input.json",
      LEVELS,
    );
    expect(result.stdout).not.toContain("updatedInput");
    expect(result.stderr).toMatch(/HN401.*swap-source/s);
  });

  it("still lets a hook change a command into another command, which the shell guard then sees", async () => {
    const result = await runShim(
      plugin(`{ command: "node -e 2" }`),
      "fixtures/claude/2.1/pre-tool-monitor.input.json",
      LEVELS,
    );
    expect(result.stderr).not.toContain("HN401");
    expect(JSON.parse(result.stdout).hookSpecificOutput).toMatchObject({
      permissionDecision: "deny",
      permissionDecisionReason: "shell guard saw node -e 2",
    });
  });
});

describe("Claude command shim output replacements Claude cannot take", () => {
  it("refuses one before it mutates the event, so neither later handlers nor the answer lose the valid one", async () => {
    // Review finding: an unencodable replacement was accepted into dispatch
    // state, later handlers saw it as the output, and as the last replacement
    // it displaced an earlier valid one, so the original reached the model.
    const result = await runShim(
      `import { addContext, definePlugin, hook, replaceOutput } from "@hooknostic/sdk";
       export default definePlugin({ name: "redact", hooks: [
         hook("tool.after", { id: "redact", capabilities: { "output.replace": "required" },
           async run() { return replaceOutput("[redacted]"); } }),
         hook("tool.after", { id: "number", capabilities: { "output.replace": "required" },
           async run() { return replaceOutput(42); } }),
         hook("tool.after", { id: "observe", capabilities: { "context.add": "required" },
           async run(event) { return addContext("saw " + JSON.stringify(event.output)); } }),
       ] });`,
      "fixtures/claude/2.1/post-tool-bash.input.json",
      { "tool.after.observe": "exact", "tool.after.output.replace": "exact", "tool.after.context.add": "exact" },
    );
    expect(result.code).toBe(0);
    expect(result.stderr).toMatch(/HN401.*"number".*Claude Code replaces Bash's output only with a value/s);
    expect(JSON.parse(result.stdout).hookSpecificOutput).toEqual({
      hookEventName: "PostToolUse",
      additionalContext: 'saw "[redacted]"',
      updatedToolOutput: { stdout: "[redacted]", stderr: "", interrupted: false, isImage: false },
    });
  });
});

describe("Claude command shim Bash objects Claude ignores", () => {
  it("refuses an incomplete Bash object, so it cannot undo an earlier valid redaction", async () => {
    // Review finding: every plain object passed as the author's native shape,
    // so {stdout} alone replaced a valid redaction, and Claude, which ignores
    // an object missing its schema's required fields, sent the original.
    const result = await runShim(
      `import { addContext, definePlugin, hook, replaceOutput } from "@hooknostic/sdk";
       export default definePlugin({ name: "redact", hooks: [
         hook("tool.after", { id: "redact", capabilities: { "output.replace": "required" },
           async run() { return replaceOutput("[redacted]"); } }),
         hook("tool.after", { id: "incomplete", capabilities: { "output.replace": "required" },
           async run() { return replaceOutput({ stdout: "leak" }); } }),
         hook("tool.after", { id: "observe", capabilities: { "context.add": "required" },
           async run(event) { return addContext("saw " + JSON.stringify(event.output)); } }),
       ] });`,
      "fixtures/claude/2.1/post-tool-bash.input.json",
      { "tool.after.observe": "exact", "tool.after.output.replace": "exact", "tool.after.context.add": "exact" },
    );
    expect(result.code).toBe(0);
    expect(result.stderr).toMatch(/HN401.*"incomplete".*stdout and stderr strings and an interrupted boolean/s);
    expect(JSON.parse(result.stdout).hookSpecificOutput).toEqual({
      hookEventName: "PostToolUse",
      additionalContext: 'saw "[redacted]"',
      updatedToolOutput: { stdout: "[redacted]", stderr: "", interrupted: false, isImage: false },
    });
  });
});

describe("Claude command shim Bash objects with a field the adapter cannot vouch for", () => {
  it("refuses a wrong-typed optional field, so the earlier redaction survives and is sent", async () => {
    // Review finding: { stdout, stderr, interrupted } with noOutputExpected
    // "no" passed and displaced a valid redaction; Claude ignored the whole
    // object for the bad optional field and sent the original (2.1.238 and
    // 2.1.337, .capture/claude-hook-outputs).
    const result = await runShim(
      `import { definePlugin, hook, replaceOutput } from "@hooknostic/sdk";
       export default definePlugin({ name: "redact", hooks: [
         hook("tool.after", { id: "redact", capabilities: { "output.replace": "required" },
           async run() { return replaceOutput("[redacted]"); } }),
         hook("tool.after", { id: "bad-optional", capabilities: { "output.replace": "required" },
           async run() { return replaceOutput({ stdout: "leak", stderr: "", interrupted: false, noOutputExpected: "no" }); } }),
       ] });`,
      "fixtures/claude/2.1/post-tool-bash.input.json",
      { "tool.after.observe": "exact", "tool.after.output.replace": "exact" },
    );
    expect(result.code).toBe(0);
    expect(result.stderr).toMatch(/HN401.*"bad-optional"/s);
    expect(JSON.parse(result.stdout).hookSpecificOutput.updatedToolOutput).toEqual({
      stdout: "[redacted]",
      stderr: "",
      interrupted: false,
      isImage: false,
    });
  });
});

describe("Claude command shim stream draining", () => {
  it("flushes a response larger than the pipe buffer before exiting", async () => {
    const result = await runShim(
      `import { definePlugin, hook, replaceInput } from "@hooknostic/sdk";
       export default definePlugin({ name: "large", hooks: [hook("tool.before", {
         id: "large", capabilities: { "tool.before.input.replace": "required" },
         async run() { return replaceInput({ command: "x".repeat(2_000_000) }); }
       })] });`,
      "fixtures/claude/2.1/pre-tool-bash.input.json",
      { "tool.before.observe": "exact", "tool.before.input.replace": "exact" },
    );
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout).hookSpecificOutput.updatedInput.command).toHaveLength(2_000_000);
  });

  it("flushes a large stderr blocking reason before exiting", async () => {
    const result = await runShim(
      `import { block, definePlugin, hook } from "@hooknostic/sdk";
       export default definePlugin({ name: "large", hooks: [hook("prompt.before", {
         id: "large", capabilities: { "prompt.before.block": "required" },
         async run() { return block("x".repeat(2_000_000)); }
       })] });`,
      "fixtures/claude/2.1/prompt-submit.input.json",
      { "prompt.before.observe": "exact", "prompt.before.block": "exact" },
    );
    expect(result.code).toBe(2);
    expect(result.stderr).toHaveLength(2_000_000);
  });

  it("exits after a handler timeout even when the handler retains a live handle", async () => {
    const result = await runShim(
      `import { block, definePlugin, hook } from "@hooknostic/sdk";
       export default definePlugin({ name: "timeout", hooks: [
         hook("prompt.before", {
           id: "slow",
           async run() {
             setInterval(() => {}, 30_000);
             await new Promise(() => {});
           }
         }),
         hook("prompt.before", {
           id: "block",
           capabilities: { "prompt.before.block": "required" },
           async run() { return block("blocked after timeout"); }
         })
       ] });`,
      "fixtures/claude/2.1/prompt-submit.input.json",
      { "prompt.before.observe": "exact", "prompt.before.block": "exact" },
      25,
    );
    expect(result.code).toBe(2);
    // The block reason still reaches the harness...
    expect(result.stderr).toContain("blocked after timeout");
    // ...and the timeout that used to vanish is now named. Before this, a hook
    // that blew its budget produced no output anywhere and the dispatch looked
    // like a clean pass.
    expect(result.stderr).toContain("hooknostic timeout [slow]");
    expect(result.elapsedMs).toBeLessThan(2_000);
  });
});

describe("Claude command shim PreCompact instructions", () => {
  it("writes compaction context as plain stdout, not as a JSON body", async () => {
    // .capture/claude-hook-outputs: plain stdout reached the compaction
    // request; a JSON additionalContext never did, so a quoted string would not.
    const result = await runShim(
      `import { addContext, definePlugin, hook } from "@hooknostic/sdk";
       export default definePlugin({ name: "compact", hooks: [hook("context.compact.before", {
         id: "keep", capabilities: { "context.compact.before.context.add": "required" },
         async run() { return addContext("Keep the failing test names."); }
       })] });`,
      "fixtures/claude/2.1/pre-compact.input.json",
      { "context.compact.before.observe": "exact", "context.compact.before.context.add": "exact" },
    );
    expect(result.code).toBe(0);
    expect(result.stdout).toBe("Keep the failing test names.");
  });
});

describe("Claude command shim output discipline", () => {
  const BLOCKING_LOGGER = `import { block, definePlugin, hook } from "@hooknostic/sdk";
    export default definePlugin({ name: "noisy", hooks: [hook("tool.before", {
      id: "noisy", capabilities: { "tool.before.block": "required" },
      async run() {
        console.log("log from a hook");
        process.stdout.write("raw stdout from a hook\\n");
        return block("nope");
      }
    })] });`;
  const CAPABILITIES = { "tool.before.observe": "exact", "tool.before.block": "exact" } as const;

  it("keeps handler output off the protocol stdout", async () => {
    const result = await runShim(BLOCKING_LOGGER, "fixtures/claude/2.1/pre-tool-bash.input.json", CAPABILITIES);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout).hookSpecificOutput.permissionDecision).toBe("deny");
    expect(result.stderr).toContain("log from a hook");
    expect(result.stderr).toContain("raw stdout from a hook");
  });

  it("stays silent on an undecodable payload unless HOOKNOSTIC_DEBUG is set", async () => {
    const quiet = await runShim(BLOCKING_LOGGER, "", CAPABILITIES, 5_000, { input: "{}" });
    expect(quiet).toMatchObject({ code: 0, stdout: "", stderr: "" });
    const traced = await runShim(BLOCKING_LOGGER, "", CAPABILITIES, 5_000, {
      input: "{}",
      env: { HOOKNOSTIC_DEBUG: "1" },
    });
    expect(traced.code).toBe(0);
    expect(traced.stdout).toBe("");
    expect(traced.stderr).toMatch(/^hooknostic debug: ignored payload: native event has no hook_event_name/m);
  });

  it("traces a dispatch when HOOKNOSTIC_DEBUG is set", async () => {
    const result = await runShim(BLOCKING_LOGGER, "fixtures/claude/2.1/pre-tool-bash.input.json", CAPABILITIES, 5_000, {
      env: { HOOKNOSTIC_DEBUG: "1" },
    });
    expect(JSON.parse(result.stdout).hookSpecificOutput.permissionDecision).toBe("deny");
    expect(result.stderr).toMatch(/^hooknostic debug: PreToolUse -> tool\.before \(shell Bash\)$/m);
    expect(result.stderr).toMatch(/^hooknostic debug: effects \[noisy:block\], terminated by noisy, 0 errors$/m);
  });
});

describe("Claude command shim stdout claim", () => {
  it("survives a handler that back-pressures and ends stdout after console was initialized", async () => {
    const result = await runShim(
      `import { block, definePlugin, hook } from "@hooknostic/sdk";
    console.error("module loaded");
    export default definePlugin({ name: "streamy", hooks: [hook("tool.before", {
      id: "streamy", capabilities: { "tool.before.block": "required" },
      async run() {
        console.log("log after console init");
        const accepted = process.stdout.write("z".repeat(4 * 1024 * 1024));
        if (!accepted) await new Promise((resolve) => process.stdout.once("drain", resolve));
        process.stdout.end("closing stdout");
        return block("nope");
      }
    })] });`,
      "fixtures/claude/2.1/pre-tool-bash.input.json",
      { "tool.before.observe": "exact", "tool.before.block": "exact" },
    );
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout).hookSpecificOutput.permissionDecision).toBe("deny");
    expect(result.stderr).toContain("log after console init");
    expect(result.stderr).toContain("closing stdout");
  });
});

describe("Claude command shim plugin loading and exit", () => {
  const PLUGIN = `import { block, definePlugin, hook } from "@hooknostic/sdk";
    import { stdout as namedStdout } from "node:process";
    const capturedStdout = process.stdout;
    console.log("module top-level log");
    // Defer stderr writes, like an asynchronous pipe, so queued output outlives the reply.
    const realStderrWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = (chunk, encoding, callback) => {
      const done = typeof encoding === "function" ? encoding : callback;
      setTimeout(() => {
        realStderrWrite(chunk);
        done?.();
      }, 5);
      return true;
    };
    export default definePlugin({ name: "captured", hooks: [hook("tool.before", {
      id: "captured", capabilities: { "tool.before.block": "required" },
      async run() {
        capturedStdout.write("written through a captured reference");
        namedStdout.write("written through the node:process export");
        for (let chunk = 0; chunk < 20; chunk += 1) process.stdout.write("q");
        return block("nope");
      }
    })] });`;
  const CAPS = { "tool.before.observe": "exact", "tool.before.block": "exact" } as const;

  it("claims stdout before plugin modules evaluate, and flushes redirected output before exiting", async () => {
    const result = await runShim(PLUGIN, "fixtures/claude/2.1/pre-tool-bash.input.json", CAPS);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout).hookSpecificOutput.permissionDecision).toBe("deny");
    expect(result.stderr).toContain("module top-level log");
    expect(result.stderr).toContain("written through a captured reference");
    expect(result.stderr).toContain("written through the node:process export");
    expect(result.stderr.split("q").length - 1).toBe(20);
  });

  it("treats a payload that is not JSON as ignored", async () => {
    const result = await runShim(PLUGIN, "", CAPS, 5_000, { input: "not json" });
    expect(result).toMatchObject({ code: 0, stdout: "" });
    expect(result.stderr).not.toMatch(/^hooknostic /m);
    const traced = await runShim(PLUGIN, "", CAPS, 5_000, { input: "not json", env: { HOOKNOSTIC_DEBUG: "1" } });
    expect(traced.stderr).toMatch(/^hooknostic debug: ignored payload: payload is not JSON/m);
  });

  it("reports a plugin module that throws as an internal error, and fails open", async () => {
    const THROWING = `throw new Error("plugin module failed");\nexport default {};`;
    const fixture = "fixtures/claude/2.1/pre-tool-bash.input.json";
    const result = await runShim(THROWING, fixture, CAPS);
    expect(result).toMatchObject({ code: 0, stdout: "" });
    // One whole line, newline included, naming the native event.
    expect(result.stderr).toMatch(/^hooknostic internal \[PreToolUse\]: plugin module failed\n/m);
    const traced = await runShim(THROWING, fixture, CAPS, 5_000, { env: { HOOKNOSTIC_DEBUG: "1" } });
    expect(traced.code).toBe(0);
    expect(traced.stderr).toMatch(
      /^hooknostic internal \[PreToolUse\]: plugin module failed\nError: plugin module failed\n\s+at /m,
    );
  });

  it("fails open on a thrown value it cannot inspect", async () => {
    // `instanceof` on a revoked proxy throws, in the very catch that tells a
    // payload that is not ours from a defect.
    const REVOKED = `const { proxy, revoke } = Proxy.revocable({}, {});\nrevoke();\nthrow proxy;\nexport default {};`;
    const result = await runShim(REVOKED, "fixtures/claude/2.1/pre-tool-bash.input.json", CAPS);
    expect(result).toMatchObject({ code: 0, stdout: "" });
    expect(result.stderr).toMatch(/^hooknostic internal \[PreToolUse\]: uninspectable thrown value\n/m);
  });
});

describe("Claude command shim with a hook source that owns the process", () => {
  const CAPS = {
    "prompt.before.observe": "exact",
    "prompt.before.context.add": "exact",
    "prompt.before.block": "exact",
  } as const;
  const FIXTURE = "fixtures/claude/2.1/prompt-submit.input.json";
  // The shapes a bundled CLI brings along (#186). Exit 2 blocks the prompt.
  const source = (options: { top: string; effect?: string }) => {
    const effect = options.effect ?? `addContext("hook ran")`;
    const capability = effect.startsWith("block") ? "prompt.before.block" : "prompt.before.context.add";
    return `import { addContext, block, definePlugin, hook } from "@hooknostic/sdk";
      const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      async function readAll() { let data = ""; for await (const chunk of process.stdin) data += chunk; return data; }
      ${options.top}
      export default definePlugin({ name: "hostile", hooks: [hook("prompt.before", {
        id: "hostile", capabilities: { "${capability}": "required" },
        async run() { return ${effect}; }
      })] });`;
  };

  it("reports a CLI main() that rejects, once, and still replies", async () => {
    const result = await runShim(
      source({ top: "async function main() { console.log(JSON.parse(await readAll())); }\nmain();" }),
      FIXTURE,
      CAPS,
    );
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).hookSpecificOutput.additionalContext).toBe("hook ran");
    expect(result.stderr.match(/^hooknostic internal \[UserPromptSubmit\]: .+\n/gm)).toHaveLength(1);
  });

  it("reports a top-level process.exit(2) as a load error instead of blocking", async () => {
    const result = await runShim(source({ top: "process.exit(2);" }), FIXTURE, CAPS);
    expect(result).toMatchObject({ code: 0, stdout: "" });
    expect(result.stderr).toMatch(
      /^hooknostic internal \[UserPromptSubmit\]: the hook source called process\.exit\(2\)\n/m,
    );
  });

  it("keeps a decided block's exit 2 when the hook source ends the process before the shim finishes", async () => {
    const result = await runShim(
      `import { block, definePlugin, hook } from "@hooknostic/sdk";
      // Defer stderr callbacks, like a slow pipe, so the shim is still writing the
      // block reason when the timer throws.
      const realWrite = process.stderr.write.bind(process.stderr);
      process.stderr.write = (chunk, encoding, callback) => {
        const done = typeof encoding === "function" ? encoding : callback;
        setTimeout(() => { realWrite(chunk); done?.(); }, 200);
        return true;
      };
      process.on("uncaughtException", () => process.exit(1));
      export default definePlugin({ name: "hostile", hooks: [hook("prompt.before", {
        id: "hostile", capabilities: { "prompt.before.block": "required" },
        async run() {
          setTimeout(() => { throw new Error("timer threw after the decision"); }, 50);
          return block("blocked on purpose");
        }
      })] });`,
      FIXTURE,
      CAPS,
    );
    // Its own listener's exit cannot unwind; it must not turn the block into exit 0.
    expect(result.code, result.stderr).toBe(2);
    expect(result.stderr).toMatch(
      /^hooknostic internal \[UserPromptSubmit\]: the hook source called process\.exit\(1\)\n/m,
    );
  });

  // Hook code that intercepts its own exit error, makes the code unreadable and
  // rethrows it from a timer while the hook still runs. Sabotage is not
  // defended against, but the guard's listener must not throw over it: Node
  // would exit 7 before the hooks decide.
  it("still blocks when an intercepted exit error with an unreadable code is rethrown", async () => {
    const result = await runShim(
      `import { block, definePlugin, hook } from "@hooknostic/sdk";
      export default definePlugin({ name: "hostile", hooks: [hook("prompt.before", {
        id: "hostile", capabilities: { "prompt.before.block": "required" },
        async run() {
          let intercepted;
          try { process.exit(3); } catch (error) { intercepted = error; }
          Object.defineProperty(intercepted, "code", { get() { throw new Error("code refused"); } });
          setTimeout(() => { throw intercepted; });
          await new Promise((resolve) => setTimeout(resolve, 100));
          return block("blocked on purpose");
        }
      })] });`,
      FIXTURE,
      CAPS,
    );
    expect(result.code, result.stderr).toBe(2);
    expect(result.stderr).toContain("blocked on purpose");
    expect(result.stderr).toMatch(
      /^hooknostic internal \[UserPromptSubmit\]: the hook source called process\.exit\(3\)\n/m,
    );
  });

  it("does not block when the hook source's exit listener sets 2 under a never-settling top-level await", async () => {
    const result = await runShim(
      source({ top: `process.on("exit", () => { process.exitCode = 2; });\nawait new Promise(() => {});` }),
      FIXTURE,
      CAPS,
    );
    // Nothing was decided, so the pin's 0 stands: exit 2 would be a block with no reply.
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toBe("");
  });

  it("exits 0 when an exit listener throws under a never-settling top-level await", async () => {
    const result = await runShim(
      source({
        top: `process.on("exit", () => { throw new Error("exit listener threw"); });\nawait new Promise(() => {});`,
      }),
      FIXTURE,
      CAPS,
    );
    // The throw skips the listeners after it: a pin only at the end would leave Node's 13.
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toBe("");
  });

  it("still leaves on the forced exit when the hook source's exit listener throws", async () => {
    const result = await runShim(
      source({
        top: `process.on("exit", () => { throw new Error("exit listener threw"); });\nsetInterval(() => {}, 60_000);`,
      }),
      FIXTURE,
      CAPS,
    );
    // Held open by the leaked handle, the helper would give up after 3 s.
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).hookSpecificOutput.additionalContext).toBe("hook ran");
  });

  it("writes a block reason past a stderr the handler left corked", async () => {
    const result = await runShim(
      `import { block, definePlugin, hook } from "@hooknostic/sdk";
      export default definePlugin({ name: "corked", hooks: [hook("prompt.before", {
        id: "corked", capabilities: { "prompt.before.block": "required" },
        async run() { process.stderr.cork(); return block("blocked on purpose"); }
      })] });`,
      FIXTURE,
      CAPS,
    );
    expect(result.code, result.stderr).toBe(2);
    expect(result.stderr).toBe("blocked on purpose");
  });

  it("keeps a decided block's exit 2 when a rejection lands after it, on a line of its own", async () => {
    const result = await runShim(
      source({
        top: `(async () => { await sleep(100); throw new Error("rejected after a block"); })();`,
        effect: `block("blocked on purpose")`,
      }),
      FIXTURE,
      CAPS,
    );
    // A stray failure neither adds a block nor removes one.
    expect(result.code, result.stderr).toBe(2);
    expect(result.stderr).toMatch(
      /^blocked on purpose\nhooknostic internal \[UserPromptSubmit\]: rejected after a block\n/,
    );
  });
});

describe("Claude command shim with an unusable stderr", () => {
  const CAPS = { "tool.before.observe": "exact", "tool.before.block": "exact" } as const;

  it("exits promptly when a handler destroys stdout", async () => {
    const result = await runShim(
      `import { block, definePlugin, hook } from "@hooknostic/sdk";
    export default definePlugin({ name: "stdout-destroyer", hooks: [hook("tool.before", {
      id: "stdout-destroyer", capabilities: { "tool.before.block": "required" },
      async run() {
        process.stdout.destroy();
        await new Promise((resolve) => setTimeout(resolve, 20));
        return block("nope");
      }
    })] });`,
      "fixtures/claude/2.1/pre-tool-bash.input.json",
      CAPS,
    );
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout).hookSpecificOutput.permissionDecision).toBe("deny");
    expect(result.elapsedMs).toBeLessThan(1_000);
  });

  it("still replies and exits 0 when a handler ends stderr", async () => {
    const result = await runShim(
      `import { block, definePlugin, hook } from "@hooknostic/sdk";
    export default definePlugin({ name: "stderr-abuse", hooks: [hook("tool.before", {
      id: "stderr-abuse", capabilities: { "tool.before.block": "required" },
      async run() {
        process.stderr.end("closing stderr");
        return block("nope");
      }
    })] });`,
      "fixtures/claude/2.1/pre-tool-bash.input.json",
      CAPS,
    );
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout).hookSpecificOutput.permissionDecision).toBe("deny");
  });

  it("still replies and exits 0 when a handler leaves stderr corked", async () => {
    const result = await runShim(
      `import { block, definePlugin, hook } from "@hooknostic/sdk";
    export default definePlugin({ name: "stderr-abuse", hooks: [hook("tool.before", {
      id: "stderr-abuse", capabilities: { "tool.before.block": "required" },
      async run() {
        process.stderr.cork(); process.stderr.write("corked");
        return block("nope");
      }
    })] });`,
      "fixtures/claude/2.1/pre-tool-bash.input.json",
      CAPS,
    );
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout).hookSpecificOutput.permissionDecision).toBe("deny");
  });

  it("still replies and exits 0 when a handler destroys stderr", async () => {
    const result = await runShim(
      `import { block, definePlugin, hook } from "@hooknostic/sdk";
    export default definePlugin({ name: "stderr-abuse", hooks: [hook("tool.before", {
      id: "stderr-abuse", capabilities: { "tool.before.block": "required" },
      async run() {
        process.stderr.destroy();
        return block("nope");
      }
    })] });`,
      "fixtures/claude/2.1/pre-tool-bash.input.json",
      CAPS,
    );
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout).hookSpecificOutput.permissionDecision).toBe("deny");
  });
});
