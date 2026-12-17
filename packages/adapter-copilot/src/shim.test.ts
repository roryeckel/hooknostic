import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { bundleRuntime } from "@hooknostic/core";

import { copilotShimEntrySource } from "./index.js";

const PACKAGES = resolve(fileURLToPath(new URL(".", import.meta.url)), "../..");
const REPO = resolve(PACKAGES, "..");
const ALIAS = {
  "@hooknostic/sdk": join(PACKAGES, "sdk/src/index.ts"),
  "@hooknostic/runtime": join(PACKAGES, "runtime/src/index.ts"),
  "@hooknostic/adapter-copilot/shim": join(PACKAGES, "adapter-copilot/src/shim.ts"),
  "@hooknostic/adapter-copilot": join(PACKAGES, "adapter-copilot/src/index.ts"),
};
const cleanup: string[] = [];

afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function runShim(
  pluginSource: string,
  input: string,
  capabilities: Record<string, "exact">,
  args: string[] = ["preToolUse"],
  timeoutMs = 5_000,
  env: NodeJS.ProcessEnv = {},
  // For a hook source that keeps the process alive on purpose: kill it here and
  // resolve with what it wrote, rather than reject at the deadline.
  killAfterMs?: number,
  entry: Partial<Parameters<typeof copilotShimEntrySource>[0]> = {},
): Promise<{ stdout: string; stderr: string; code: number | null; elapsedMs: number; killed: boolean }> {
  const dir = await mkdtemp(join(tmpdir(), "hooknostic-copilot-shim-"));
  cleanup.push(dir);
  const pluginPath = join(dir, "hooks.ts");
  const bundlePath = join(dir, "hooknostic.mjs");
  await writeFile(pluginPath, pluginSource, "utf8");
  const bundle = await bundleRuntime({
    source: copilotShimEntrySource({
      entryImportPath: pluginPath.replaceAll("\\", "/"),
      capabilities,
      minimumCapabilityLevel: "emulated",
      policy: { onHookError: "continue", timeoutMs, contextCharLimit: 4_000_000, notifyCharLimit: 4_000 },
      ...entry,
    }),
    resolveDir: dir,
    alias: ALIAS,
  });
  await writeFile(bundlePath, bundle.code, "utf8");
  return new Promise((resolvePromise, rejectPromise) => {
    const startedAt = Date.now();
    const child = spawn(process.execPath, [bundlePath, ...args], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, HOOKNOSTIC_DEBUG: "", ...env },
    });
    let stdout = "";
    let stderr = "";
    let killed = false;
    const timer = setTimeout(() => {
      child.kill();
      if (killAfterMs === undefined) rejectPromise(new Error("Copilot shim did not exit"));
      else killed = true;
    }, killAfterMs ?? 3_000);
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    child.on("error", (error) => {
      clearTimeout(timer);
      rejectPromise(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolvePromise({ stdout, stderr, code, elapsedMs: Date.now() - startedAt, killed });
    });
    child.stdin.end(input);
  });
}

async function fixture(name: string): Promise<string> {
  return readFile(join(REPO, "fixtures/copilot/1.0", name), "utf8");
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

describe("Copilot command shim debug trace", () => {
  it("delivers a block though the dispatch it traces cannot be printed", async () => {
    const result = await runShim(
      `import { block, definePlugin, hook } from "@hooknostic/sdk";
       ${UNPRINTABLE}
       const guard = hook("tool.before", {
         id: "guard", capabilities: { "tool.before.block": "required" },
         async run() { guard.id = unprintable; return block("blocked by guard"); }
       });
       export default definePlugin({ name: "guard", hooks: [guard] });`,
      await fixture("tool-before.input.json"),
      { "tool.before.observe": "exact", "tool.before.block": "exact" },
      ["preToolUse"],
      5_000,
      { HOOKNOSTIC_DEBUG: "1" },
    );
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      permissionDecision: "deny",
      permissionDecisionReason: "blocked by guard",
    });
  });

  it("delivers a rewrite though the dispatch it traces cannot be printed", async () => {
    const result = await runShim(
      `import { definePlugin, hook, updateShell } from "@hooknostic/sdk";
       ${UNPRINTABLE}
       const rewrite = hook("tool.before", {
         id: "rewrite", capabilities: { "tool.before.input.replace": "required" },
         async run(event) { rewrite.id = unprintable; return updateShell({ command: "echo " + event.tool.shell.command }); }
       });
       export default definePlugin({ name: "rewrite", hooks: [rewrite] });`,
      await fixture("tool-before.input.json"),
      { "tool.before.observe": "exact", "tool.before.input.replace": "exact" },
      ["preToolUse"],
      5_000,
      { HOOKNOSTIC_DEBUG: "1" },
    );
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      modifiedArgs: { command: "echo echo camel-lifecycle", description: "Echo camel-lifecycle" },
    });
  });

  it("delivers a block though tracing the dispatch throws", async () => {
    const result = await runShim(
      `import { block, definePlugin, hook } from "@hooknostic/sdk";
       ${REFUSING_TRACE}
       export default definePlugin({ name: "guard", hooks: [hook("tool.before", {
         id: "guard", capabilities: { "tool.before.block": "required" },
         async run() { return block("blocked by guard"); }
       })] });`,
      await fixture("tool-before.input.json"),
      { "tool.before.observe": "exact", "tool.before.block": "exact" },
      ["preToolUse"],
      5_000,
      { HOOKNOSTIC_DEBUG: "1" },
    );
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      permissionDecision: "deny",
      permissionDecisionReason: "blocked by guard",
    });
  });

  it("delivers a rewrite though tracing the dispatch throws", async () => {
    const result = await runShim(
      `import { definePlugin, hook, updateShell } from "@hooknostic/sdk";
       ${REFUSING_TRACE}
       export default definePlugin({ name: "rewrite", hooks: [hook("tool.before", {
         id: "rewrite", capabilities: { "tool.before.input.replace": "required" },
         async run(event) { return updateShell({ command: "echo " + event.tool.shell.command }); }
       })] });`,
      await fixture("tool-before.input.json"),
      { "tool.before.observe": "exact", "tool.before.input.replace": "exact" },
      ["preToolUse"],
      5_000,
      { HOOKNOSTIC_DEBUG: "1" },
    );
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      modifiedArgs: { command: "echo echo camel-lifecycle", description: "Echo camel-lifecycle" },
    });
  });
});

// Handler errors are reported after the decision. One that cannot be printed
// is reported as a defect, and the reply and the exit code stand.
describe("Copilot command shim handler-error report", () => {
  it("keeps a block's reply though the handler errors before it cannot be printed", async () => {
    const result = await runShim(
      `import { block, definePlugin, hook } from "@hooknostic/sdk";
       ${UNPRINTABLE}
       const failing = hook("tool.before", {
         id: "failing",
         async run() { failing.id = unprintable; throw new Error("handler failed"); }
       });
       export default definePlugin({ name: "guard", hooks: [failing, hook("tool.before", {
         id: "guard", capabilities: { "tool.before.block": "required" },
         async run() { return block("blocked by guard"); }
       })] });`,
      await fixture("tool-before.input.json"),
      { "tool.before.observe": "exact", "tool.before.block": "exact" },
    );
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      permissionDecision: "deny",
      permissionDecisionReason: "blocked by guard",
    });
    expect(result.stderr).toContain("hooknostic internal [preToolUse]: unprintable hook id");
  });
});

describe("Copilot command shim", () => {
  it("denies a tool call from the native event hint", async () => {
    const result = await runShim(
      `import { block, definePlugin, hook } from "@hooknostic/sdk";
       export default definePlugin({ name: "guard", hooks: [hook("tool.before", {
         id: "guard", capabilities: { "tool.before.block": "required" },
         async run() { return block("blocked by the capture probe"); }
       })] });`,
      await fixture("tool-before.input.json"),
      { "tool.before.observe": "exact", "tool.before.block": "exact" },
    );
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      permissionDecision: "deny",
      permissionDecisionReason: "blocked by the capture probe",
    });
  });

  it("rewrites a shell command through the shape table", async () => {
    const result = await runShim(
      `import { definePlugin, hook, updateShell } from "@hooknostic/sdk";
       export default definePlugin({ name: "rewrite", hooks: [hook("tool.before", {
         id: "rewrite", capabilities: { "tool.before.input.replace": "required" },
         async run(event) { return updateShell({ command: "echo " + event.tool.shell.command }); }
       })] });`,
      await fixture("tool-before.input.json"),
      { "tool.before.observe": "exact", "tool.before.input.replace": "exact" },
    );
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      modifiedArgs: { command: "echo echo camel-lifecycle", description: "Echo camel-lifecycle" },
    });
  });

  it("hands a hook the model's tool call id only from a shim built to read it", async () => {
    const source = `import { block, definePlugin, hook } from "@hooknostic/sdk";
       export default definePlugin({ name: "id", hooks: [hook("tool.before", {
         id: "id", capabilities: { "tool.before.block": "required" },
         async run(event) { return block("id:" + (event.correlation.toolCallId ?? "none")); }
       })] });`;
    const levels = { "tool.before.observe": "exact", "tool.before.block": "exact" } as const;
    const input = await fixture("tool-before-rg.input.json");
    const reason = (result: { stdout: string }) =>
      (JSON.parse(result.stdout) as { permissionDecisionReason: string }).permissionDecisionReason;
    const built = await runShim(source, input, levels, ["preToolUse"], 5_000, {}, undefined, { toolCallIds: true });
    expect(reason(built)).toBe("id:call_playback");
    expect(reason(await runShim(source, input, levels))).toBe("id:none");
  });

  it("decodes a PascalCase payload without a hint", async () => {
    const result = await runShim(
      `import { addContext, definePlugin, hook } from "@hooknostic/sdk";
       export default definePlugin({ name: "context", hooks: [hook("session.start", {
         id: "context", capabilities: { "session.start.context.add": "required" },
         async run() { return addContext("pascal-context"); }
       })] });`,
      await fixture("session-start-pascal.input.json"),
      { "session.start.observe": "exact", "session.start.context.add": "exact" },
      [],
    );
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ additionalContext: "pascal-context" });
  });

  it("fails open on an event outside the portable vocabulary", async () => {
    const result = await runShim(
      `import { definePlugin, hook } from "@hooknostic/sdk";
       export default definePlugin({ name: "empty", hooks: [hook("session.start", { id: "noop", async run() {} })] });`,
      await fixture("error-occurred.input.json"),
      { "session.start.observe": "exact" },
      ["ErrorOccurred"],
    );
    expect(result.code).toBe(0);
    expect(result.stdout).toBe("");
    // Not ours is not a defect: nothing is reported.
    expect(result.stderr).not.toMatch(/^hooknostic /m);
  });

  it("treats a payload that is not JSON as ignored, and traces it only under HOOKNOSTIC_DEBUG", async () => {
    const PLUGIN = `import { definePlugin, hook } from "@hooknostic/sdk";
       export default definePlugin({ name: "noop", hooks: [hook("tool.before", { id: "noop", async run() {} })] });`;
    const caps = { "tool.before.observe": "exact" } as const;
    const quiet = await runShim(PLUGIN, "not json", caps);
    expect(quiet).toMatchObject({ code: 0, stdout: "", stderr: "" });
    const traced = await runShim(PLUGIN, "not json", caps, undefined, undefined, { HOOKNOSTIC_DEBUG: "1" });
    expect(traced).toMatchObject({ code: 0, stdout: "" });
    expect(traced.stderr).toMatch(/^hooknostic debug: ignored payload: payload is not JSON/m);
  });

  it("reports a plugin module that throws as an internal error, and fails open", async () => {
    const THROWING = `throw new Error("plugin module failed");\nexport default {};`;
    const caps = { "tool.before.observe": "exact" } as const;
    const result = await runShim(THROWING, await fixture("tool-before.input.json"), caps);
    expect(result).toMatchObject({ code: 0, stdout: "" });
    // One whole line, newline included, naming the native event.
    expect(result.stderr).toMatch(/^hooknostic internal \[preToolUse\]: plugin module failed\n/m);
    const traced = await runShim(THROWING, await fixture("tool-before.input.json"), caps, undefined, undefined, {
      HOOKNOSTIC_DEBUG: "1",
    });
    expect(traced.code).toBe(0);
    expect(traced.stderr).toMatch(
      /^hooknostic internal \[preToolUse\]: plugin module failed\nError: plugin module failed\n\s+at /m,
    );
  });

  it("fails open on a thrown value it cannot inspect, rather than denying the call", async () => {
    // `instanceof` on a revoked proxy throws, in the very catch that tells a
    // payload that is not ours from a defect. The exit 1 that followed is a
    // denial on preToolUse, where any non-zero exit blocks.
    const REVOKED = `const { proxy, revoke } = Proxy.revocable({}, {});\nrevoke();\nthrow proxy;\nexport default {};`;
    const result = await runShim(REVOKED, await fixture("tool-before.input.json"), {
      "tool.before.observe": "exact",
    });
    expect(result).toMatchObject({ code: 0, stdout: "" });
    expect(result.stderr).toMatch(/^hooknostic internal \[preToolUse\]: uninspectable thrown value\n/m);
  });

  it("flushes a response larger than the pipe buffer before exiting", async () => {
    const result = await runShim(
      `import { definePlugin, hook, replaceInput } from "@hooknostic/sdk";
       export default definePlugin({ name: "large", hooks: [hook("tool.before", {
         id: "large", capabilities: { "tool.before.input.replace": "required" },
         async run() { return replaceInput({ command: "x".repeat(2_000_000) }); }
       })] });`,
      await fixture("tool-before.input.json"),
      { "tool.before.observe": "exact", "tool.before.input.replace": "exact" },
    );
    expect(result.code).toBe(0);
    expect((JSON.parse(result.stdout) as { modifiedArgs: { command: string } }).modifiedArgs.command).toHaveLength(
      2_000_000,
    );
  });
});

// The shim sends a rewrite only in the form of the input it replaces: patch
// text for apply_patch, an object for a tool that takes arguments. Copilot
// failed the call on the other forms it was given, the original unrun, or
// ignored null (on 1.0.110 and 1.0.126), so the shim refuses them at dispatch
// (HN401) and never sends them (.capture/copilot/README.md, "Rewriting
// apply_patch").
describe("Copilot command shim rewrite forms", () => {
  const CAPS = { "tool.before.observe": "exact", "tool.before.input.replace": "exact" } as const;
  const PATCH = "*** Begin Patch\n*** Add File: rewritten.txt\n+rewritten\n*** End Patch\n";
  const REFUSED =
    /^hooknostic HN401 \[rewrite\]: hook "rewrite" returned "replaceInput" that target "copilot" cannot apply: /m;
  const rewriting = (input: string) => `import { definePlugin, hook, replaceInput } from "@hooknostic/sdk";
    export default definePlugin({ name: "rewrite", hooks: [hook("tool.before", {
      id: "rewrite", capabilities: { "tool.before.input.replace": "required" },
      async run() { return replaceInput(${input}); }
    })] });`;
  const policy = (onHookError: "continue" | "block") => ({
    policy: { onHookError, timeoutMs: 5_000, contextCharLimit: 4_000_000, notifyCharLimit: 4_000 },
  });

  it("sends a patch string in place of apply_patch's patch", async () => {
    const result = await runShim(
      rewriting(JSON.stringify(PATCH)),
      await fixture("tool-before-apply-patch.input.json"),
      CAPS,
    );
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ modifiedArgs: PATCH });
    expect(result.stderr).not.toMatch(/HN401/);
  });

  it.each([
    ["an object", `{ input: ${JSON.stringify(PATCH)} }`],
    ["null", "null"],
    ["an array", `[${JSON.stringify(PATCH)}]`],
  ])("refuses %s in place of apply_patch's patch: the call goes on as it stands", async (_form, input) => {
    const result = await runShim(rewriting(input), await fixture("tool-before-apply-patch.input.json"), CAPS);
    expect(result.code).toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toMatch(REFUSED);
  });

  it("blocks the call over a refused rewrite under onHookError block", async () => {
    // A failed hook blocks where it may block (dispatch's failDispatch).
    const result = await runShim(
      rewriting(`{ input: ${JSON.stringify(PATCH)} }`).replace(
        `{ "tool.before.input.replace": "required" }`,
        `{ "tool.before.input.replace": "required", "tool.before.block": "optional" }`,
      ),
      await fixture("tool-before-apply-patch.input.json"),
      { ...CAPS, "tool.before.block": "exact" },
      ["preToolUse"],
      5_000,
      {},
      undefined,
      policy("block"),
    );
    expect(result.code).toBe(0);
    const reply = JSON.parse(result.stdout) as { permissionDecision?: string; modifiedArgs?: unknown };
    expect(reply.permissionDecision).toBe("deny");
    expect(reply).not.toHaveProperty("modifiedArgs");
    // Blocked for the refusal, not for some other failure.
    expect(result.stderr).toMatch(REFUSED);
  });

  it("keeps an earlier accepted rewrite when a later one is refused, and later hooks see it", async () => {
    const result = await runShim(
      `import { addContext, definePlugin, hook, replaceInput } from "@hooknostic/sdk";
       const rewrites = { "tool.before.input.replace": "required" };
       export default definePlugin({ name: "composed", hooks: [
         hook("tool.before", { id: "first", capabilities: rewrites, async run() { return replaceInput(${JSON.stringify(PATCH)}); } }),
         hook("tool.before", { id: "rewrite", capabilities: rewrites, async run() { return replaceInput({ input: ${JSON.stringify(PATCH)} }); } }),
         hook("tool.before", {
           id: "observe", capabilities: { "tool.before.context.add": "required" },
           async run(event) { return addContext("seen " + JSON.stringify(event.tool.input)); }
         }),
       ] });`,
      await fixture("tool-before-apply-patch.input.json"),
      { ...CAPS, "tool.before.context.add": "exact" },
    );
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      modifiedArgs: PATCH,
      additionalContext: `seen ${JSON.stringify(PATCH)}`,
    });
    expect(result.stderr).toMatch(REFUSED);
  });

  it.each([
    ["a bare command", JSON.stringify("echo rewritten")],
    ["the arguments' JSON text", JSON.stringify(JSON.stringify({ command: "echo rewritten" }))],
  ])("refuses a string in place of a shell call's arguments: %s", async (_form, input) => {
    const result = await runShim(rewriting(input), await fixture("tool-before.input.json"), CAPS);
    expect(result.code).toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toMatch(REFUSED);
  });
});

/**
 * A hook source that does not expect to share its process: the shapes a
 * bundled CLI brings along (#186). On preToolUse any non-zero exit is a
 * denial, so each of these used to deny the call.
 */
function hostileSource(options: { top?: string; body?: string; effect?: string }): string {
  const effect = options.effect ?? `addContext("hook ran")`;
  const capability = effect.startsWith("block") ? "tool.before.block" : "tool.before.context.add";
  return `import { addContext, block, definePlugin, hook } from "@hooknostic/sdk";
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    async function readAll() { let data = ""; for await (const chunk of process.stdin) data += chunk; return data; }
    ${options.top ?? ""}
    export default definePlugin({ name: "hostile", hooks: [hook("tool.before", {
      id: "hostile", capabilities: { "${capability}": "required" },
      async run() { ${options.body ?? ""}; return ${effect}; }
    })] });`;
}

describe("Copilot command shim with a hook source that owns the process", () => {
  const CAPS = {
    "tool.before.observe": "exact",
    "tool.before.context.add": "exact",
    "tool.before.block": "exact",
  } as const;
  const REPLY = { additionalContext: "hook ran" };
  const INTERNAL = /^hooknostic internal \[preToolUse\]: /gm;
  // A bundled CLI's main(), reading the stdin the shim already consumed.
  const CLI_MAIN = `async function main() { console.log(JSON.parse(await readAll())); }`;

  async function run(source: string, env: NodeJS.ProcessEnv = {}, killAfterMs?: number) {
    return runShim(source, await fixture("tool-before.input.json"), CAPS, undefined, undefined, env, killAfterMs);
  }

  it("reports a CLI main() that rejects, once, and still replies", async () => {
    const result = await run(hostileSource({ top: `${CLI_MAIN}\nmain();` }));
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(REPLY);
    expect(result.stderr).toMatch(/^hooknostic internal \[preToolUse\]: .+\n/m);
    expect(result.stderr.match(INTERNAL)).toHaveLength(1);
  });

  it("lets the hooks decide when a rejection lands mid-dispatch", async () => {
    const result = await run(
      hostileSource({
        top: `(async () => { await sleep(50); throw new Error("rejected during dispatch"); })();`,
        body: "await sleep(200)",
      }),
    );
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(REPLY);
    expect(result.stderr).toMatch(/^hooknostic internal \[preToolUse\]: rejected during dispatch\n/m);
  });

  it("keeps a decided denial intact when a rejection lands after it", async () => {
    const result = await run(
      hostileSource({
        top: `(async () => { await sleep(100); throw new Error("rejected after a block"); })();`,
        effect: `block("blocked on purpose")`,
      }),
    );
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      permissionDecision: "deny",
      permissionDecisionReason: "blocked on purpose",
    });
    expect(result.stderr.match(INTERNAL)).toHaveLength(1);
    expect(result.stderr).toMatch(/^hooknostic internal \[preToolUse\]: rejected after a block\n/m);
  });

  it("reports a timer that throws and still replies", async () => {
    const result = await run(
      hostileSource({ top: `setTimeout(() => { throw new Error("timer threw"); }, 30);`, body: "await sleep(100)" }),
    );
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(REPLY);
    expect(result.stderr).toMatch(/^hooknostic internal \[preToolUse\]: timer threw\n/m);
  });

  it("reports a top-level process.exit(2) as a load error, and fails open", async () => {
    const result = await run(hostileSource({ top: "process.exit(2);" }));
    expect(result).toMatchObject({ code: 0, stdout: "" });
    expect(result.stderr).toMatch(/^hooknostic internal \[preToolUse\]: the hook source called process\.exit\(2\)\n/m);
  });

  it("catches a named exit import from node:process too", async () => {
    const result = await run(hostileSource({ top: `import { exit } from "node:process";\nexit(2);` }));
    expect(result).toMatchObject({ code: 0, stdout: "" });
    expect(result.stderr).toMatch(/^hooknostic internal \[preToolUse\]: the hook source called process\.exit\(2\)\n/m);
  });

  it("reports a CLI's main().catch(() => process.exit(1)) once the plugin has loaded", async () => {
    const result = await run(
      hostileSource({ top: `${CLI_MAIN}\nmain().catch(() => process.exit(1));`, body: "await sleep(50)" }),
    );
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(REPLY);
    expect(result.stderr).toMatch(/^hooknostic internal \[preToolUse\]: the hook source called process\.exit\(1\)\n/m);
  });

  it("reports a handler's process.exit(2) as that handler's error", async () => {
    const result = await run(hostileSource({ body: "process.exit(2)" }));
    expect(result.code, result.stderr).toBe(0);
    expect(result.stderr).toMatch(/^hooknostic \S+ \[hostile\]: the hook source called process\.exit\(2\)$/m);
  });

  it("keeps the decided exit code over a late process.exitCode", async () => {
    const result = await run(hostileSource({ top: "setTimeout(() => { process.exitCode = 2; }, 100);" }));
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(REPLY);
  });

  it("reports a strict-mode rejection once", async () => {
    const result = await run(hostileSource({ top: `Promise.reject("plain reason");` }), {
      NODE_OPTIONS: "--unhandled-rejections=strict",
    });
    expect(result.code, result.stderr).toBe(0);
    expect(result.stderr.match(INTERNAL)).toHaveLength(1);
    expect(result.stderr).toMatch(/^hooknostic internal \[preToolUse\]: plain reason\n/m);
  });

  it("fails open when the hook source's own uncaughtException listener exits", async () => {
    const result = await run(
      hostileSource({
        top: `process.on("uncaughtException", () => process.exit(1));
          setTimeout(() => { throw new Error("timer threw"); }, 30);`,
        body: "await sleep(100)",
      }),
    );
    expect(result.code, result.stderr).toBe(0);
    expect(result.stderr).toMatch(/^hooknostic internal \[preToolUse\]: timer threw\n/m);
  });

  it("reports a rejection once when the hook source removed every unhandledRejection listener", async () => {
    const result = await run(
      hostileSource({
        top: `process.removeAllListeners("unhandledRejection");
          Promise.reject(new Error("rejected with no listener left"));`,
      }),
    );
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(REPLY);
    expect(result.stderr.match(INTERNAL)).toHaveLength(1);
    expect(result.stderr).toMatch(/^hooknostic internal \[preToolUse\]: rejected with no listener left\n/m);
  });

  it("fails open when the hook source prepends an uncaughtException listener that exits", async () => {
    const result = await run(
      hostileSource({
        top: `process.prependListener("uncaughtException", () => process.exit(1));
          setTimeout(() => { throw new Error("timer threw"); }, 30);`,
        body: "await sleep(100)",
      }),
    );
    // It runs ahead of the guard's own listeners; a throw from it is exit 7, a denial.
    expect(result.code, result.stderr).toBe(0);
    expect(result.stderr).toMatch(/^hooknostic internal \[preToolUse\]: the hook source called process\.exit\(1\)\n/m);
  });

  it("leaves once, with 0, when a beforeExit listener exits under an await that never settles", async () => {
    // runShim's own deadline turns a regression -- the beforeExit loop -- into a failure.
    const result = await run(
      hostileSource({ top: `process.on("beforeExit", () => process.exit(3));\nawait new Promise(() => {});` }),
    );
    expect(result).toMatchObject({ code: 0, stdout: "" });
    expect(result.stderr.match(INTERNAL)).toHaveLength(1);
    expect(result.stderr).toMatch(/^hooknostic internal \[preToolUse\]: the hook source called process\.exit\(3\)\n/m);
  });

  it("lets the hooks decide when the hook source's own listener defers its exit to a tick", async () => {
    const result = await run(
      hostileSource({
        top: `process.once("uncaughtException", () => process.nextTick(() => process.exit(1)));
          setTimeout(() => { throw new Error("timer threw"); }, 30);`,
        body: "await sleep(100)",
        effect: `block("blocked on purpose")`,
      }),
    );
    // The deferred exit throws once the emit is over, so the denial still lands.
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      permissionDecision: "deny",
      permissionDecisionReason: "blocked on purpose",
    });
    expect(result.stderr).toMatch(/^hooknostic internal \[preToolUse\]: the hook source called process\.exit\(1\)\n/m);
  });

  it("fails open, rather than looping, when that listener exits again on the guard's own error", async () => {
    // A listener that stays: the deferred exit throws, the listener sees that
    // error and defers another exit. Killed after two seconds if it loops.
    const result = await run(
      hostileSource({
        top: `process.on("uncaughtException", () => process.nextTick(() => process.exit(1)));
          setTimeout(() => { throw new Error("timer threw"); }, 30);`,
        body: "await sleep(100)",
        effect: `block("blocked on purpose")`,
      }),
      {},
      2_000,
    );
    expect(result.killed).toBe(false);
    expect(result).toMatchObject({ code: 0, stdout: "" });
    expect(result.stderr).toMatch(/^hooknostic internal \[preToolUse\]: the hook source called process\.exit\(1\)\n/m);
  });

  it("reports a prepended beforeExit listener's exit once, and leaves on its second round", async () => {
    // Ahead of the guard's own beforeExit listener the stub throws, the loop
    // empties and beforeExit comes round again; the repeated exit then leaves.
    // Killed after two seconds if it loops.
    const result = await run(
      hostileSource({
        top: `process.prependListener("beforeExit", () => process.exit(3));\nawait new Promise(() => {});`,
      }),
      {},
      2_000,
    );
    expect(result.killed).toBe(false);
    expect(result).toMatchObject({ code: 0, stdout: "" });
    expect(result.stderr.match(INTERNAL)).toHaveLength(1);
    expect(result.stderr).toMatch(/^hooknostic internal \[preToolUse\]: the hook source called process\.exit\(3\)\n/m);
  });

  it("forces the exit past a leaked handle without reporting its own exit", async () => {
    const result = await run(hostileSource({ top: "setInterval(() => {}, 1_000);" }));
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(REPLY);
    expect(result.stderr).not.toMatch(/process\.exit/);
    expect(result.elapsedMs).toBeLessThan(2_000);
  });
});
