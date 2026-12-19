import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { buildPluginIR, bundleRuntime } from "@hooknostic/core";
import { definePlugin, hook } from "@hooknostic/sdk";

import { generateCopilotArtifacts } from "./generate.js";
import { copilotHarness } from "./harness.js";
import { copilotAdapter, copilotShimEntrySource } from "./index.js";
import { STOP_TRANSCRIPT_POLL_MS, STOP_TRANSCRIPT_WAIT_MS } from "./transcript-read.js";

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

// turn.stop.lastMessage: no stop payload carries the turn's text, so the shim
// reads the session event log the payload names, and only for a hook that
// declares the field. Copilot writes that file about 100 ms behind the hook, so
// the shim waits for the stop's own hook.start, up to a bound
// (.capture/copilot/README.md, "Stop transcript"). The payloads and transcripts
// are the captured fixtures'; only the path each payload names is repointed, at
// a copy of the transcript in a temp folder, since the captured path is the
// capture host's.
//
// How often the shim looked at the file and for how long is read from its
// HOOKNOSTIC_DEBUG trace. Whether it touched the file at all is not: a missing
// trace line shows only that no look was reported. Every plugin here watches
// node:fs itself as it loads, before the shim reads anything, and writes down
// each call that names the transcript, so "never opened" is what was observed
// in the generated bundle. These tests count looks, and do not time the process.
describe("Copilot command shim stop transcript", () => {
  const CAPS = { "turn.stop.observe": "exact", "turn.stop.prevent": "exact" } as const;
  const READS = { stopTranscript: true };
  /** The most looks one wait can make: one at the start, and one after each interval of the bound. */
  const MOST_LOOKS = 1 + STOP_TRANSCRIPT_WAIT_MS / STOP_TRANSCRIPT_POLL_MS;

  /**
   * Every function of node:fs and node:fs/promises wrapped, as the plugin
   * loads, to write its name down when its first argument is the transcript's
   * path, and the module's named exports synced, so the shim's own imports of
   * them (openSync and the rest are live bindings in the bundle) are the
   * wrapped ones. The plugin loads before the shim decodes or reads anything.
   */
  const WATCH = `import watchedFs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    {
      const target = process.env.HKN_TEST_TRANSCRIPT, log = process.env.HKN_TEST_TOUCHES;
      const note = watchedFs.appendFileSync;
      const named = (value) =>
        (typeof value === "string" || value instanceof URL || Buffer.isBuffer(value)) && String(value) === target;
      for (const holder of [watchedFs, watchedFs.promises]) {
        for (const [name, real] of Object.entries(holder)) {
          if (typeof real !== "function" || /^[A-Z_]/.test(name)) continue;
          holder[name] = Object.assign(function (...args) {
            if (log && named(args[0])) note(log, name + "\\n");
            return real.apply(this, args);
          }, real);
        }
      }
      syncBuiltinESMExports();
    }`;

  /**
   * A turn.stop hook that answers with what it was handed: the last message
   * and the payload's own keys. `top` runs as the plugin loads.
   */
  const reporting = (
    declaration: string,
    top = "",
  ) => `import { definePlugin, hook, preventStop } from "@hooknostic/sdk";
    import { appendFileSync, readFileSync } from "node:fs";
    ${WATCH}
    ${top}
    export default definePlugin({ name: "stop", hooks: [hook("turn.stop", {
      id: "stop", ${declaration} capabilities: { "turn.stop.prevent": "required" },
      async run(event) {
        return preventStop(JSON.stringify({
          lastMessage: event.lastMessage ?? null,
          rawKeys: Object.keys(event.raw).sort(),
        }));
      }
    })] });`;
  const DECLARED = reporting(`fields: ["lastMessage"],`);
  const UNDECLARED = reporting("");

  /** How the shim's look at the file went, from its debug trace; undefined when it never looked. */
  function lookOf(stderr: string): { held: boolean; looks: number; waitedMs: number } | undefined {
    const lines = stderr.split("\n").filter((line) => line.startsWith("hooknostic debug: stop transcript"));
    expect(lines.length, stderr).toBeLessThanOrEqual(1);
    if (lines.length === 0) return undefined;
    const held = /^hooknostic debug: stop transcript held this stop on look (\d+), after (\d+) ms$/.exec(lines[0]!);
    const missed =
      /^hooknostic debug: stop transcript did not hold this stop in (\d+) looks over (\d+) ms: no lastMessage$/.exec(
        lines[0]!,
      );
    const match = held ?? missed;
    expect(match, lines[0]).not.toBeNull();
    return { held: held !== null, looks: Number(match![1]), waitedMs: Number(match![2]) };
  }

  async function stopFixture(stem: string): Promise<{
    payload: Record<string, unknown>;
    transcript: string;
    lastMessage: string | undefined;
  }> {
    const enrichment = JSON.parse(await fixture(`${stem}.enrichment.json`)) as { transcript: string };
    const canonical = JSON.parse(await fixture(`${stem}.canonical.json`)) as { lastMessage?: string };
    return {
      payload: JSON.parse(await fixture(`${stem}.input.json`)) as Record<string, unknown>,
      transcript: enrichment.transcript,
      lastMessage: canonical.lastMessage,
    };
  }

  /** A temp file holding `transcript` (none when undefined), with `batch` beside it for a plugin to append. */
  async function transcriptFile(transcript: string | undefined, batch?: string): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "hooknostic-copilot-transcript-"));
    cleanup.push(dir);
    const path = join(dir, "events.jsonl");
    if (transcript !== undefined) await writeFile(path, transcript, "utf8");
    if (batch !== undefined) await writeFile(`${path}.batch`, batch, "utf8");
    return path;
  }

  /**
   * The shim on `input` as a stop, traced. `touched` is every node:fs call the
   * process made that named `path`, by function name, in order.
   */
  async function shim(
    source: string,
    input: Record<string, unknown>,
    options: { entry?: Partial<Parameters<typeof copilotShimEntrySource>[0]>; args?: string[]; path: string },
  ) {
    const touches = `${options.path}.touches`;
    await rm(touches, { force: true });
    const result = await runShim(
      source,
      JSON.stringify(input),
      CAPS,
      options.args ?? ["agentStop"],
      5_000,
      { HOOKNOSTIC_DEBUG: "1", HKN_TEST_TRANSCRIPT: options.path, HKN_TEST_TOUCHES: touches },
      // Resolve, not reject, if the shim is still running: the assertion below names it.
      10_000,
      options.entry ?? READS,
    );
    expect(result.killed, result.stderr).toBe(false);
    expect(result.code, result.stderr).toBe(0);
    const touched = (await readFile(touches, "utf8").catch(() => "")).split("\n").filter(Boolean);
    return { ...result, touched };
  }

  /** Run the shim on `payload`, its transcript path repointed at `transcript` (a file's text, or none). */
  async function stop(
    source: string,
    payload: Record<string, unknown>,
    transcript: string | undefined,
    options: { entry?: Partial<Parameters<typeof copilotShimEntrySource>[0]>; args?: string[]; batch?: string } = {},
  ) {
    const path = await transcriptFile(transcript, options.batch);
    const key = "transcript_path" in payload ? "transcript_path" : "transcriptPath";
    expect(typeof payload[key], `the fixture names a file under ${key}`).toBe("string");
    const input = { ...payload, [key]: path };
    const result = await shim(source, input, { ...options, path });
    const reply = JSON.parse(result.stdout) as { decision: string; reason: string };
    // The stop's own answer is as ever, whatever became of the file.
    expect(reply.decision).toBe("block");
    const seen = JSON.parse(reply.reason) as { lastMessage: string | null; rawKeys: string[] };
    // What the shim read never enters raw: it is the payload as received.
    expect(seen.rawKeys).toEqual(Object.keys(input).sort());
    return { lastMessage: seen.lastMessage, look: lookOf(result.stderr), touched: result.touched };
  }
  /** Nothing handed on, no look reported, and the file never named to node:fs. */
  const UNTOUCHED = { lastMessage: null, look: undefined, touched: [] };

  it("hands a hook that declares the field the turn's final reply, not the preamble", async () => {
    const { payload, transcript, lastMessage } = await stopFixture("turn-stop-transcript");
    expect(lastMessage).toMatch(/final$/);
    expect(transcript).toContain(lastMessage!.replace(/final$/, "preamble"));
    const seen = await stop(DECLARED, payload, transcript);
    expect(seen.lastMessage).toBe(lastMessage);
    // The file held the stop already: one look, and no wait.
    expect(seen.look).toMatchObject({ held: true, looks: 1 });
    // The watch every "never opened" below rests on: that one look is one open, seen.
    expect(seen.touched).toEqual(["openSync"]);
  });

  it("reads a PascalCase Stop payload's transcript_path, and a subagent's stop from its parent's file", async () => {
    const pascal = await stopFixture("turn-stop-pascal-transcript");
    expect(pascal.payload).toHaveProperty("transcript_path");
    expect(pascal.lastMessage).toBeDefined();
    expect(await stop(DECLARED, pascal.payload, pascal.transcript, { args: [] })).toMatchObject({
      lastMessage: pascal.lastMessage,
      look: { held: true, looks: 1 },
    });
    const sub = await stopFixture("turn-stop-subagent-transcript");
    expect(sub.payload).toHaveProperty("agentId");
    expect(sub.lastMessage).toMatch(/sub-reply$/);
    expect(await stop(DECLARED, sub.payload, sub.transcript)).toMatchObject({
      lastMessage: sub.lastMessage,
      look: { held: true, looks: 1 },
    });
  });

  it("waits for the batch that brings the stop's own events, 150 ms after the hook starts", async () => {
    const settled = await stopFixture("turn-stop-transcript");
    const early = await stopFixture("turn-stop-transcript-early");
    // One stop, read twice: the early read is the settled one's beginning.
    expect(early.payload).toEqual(settled.payload);
    expect(settled.transcript.startsWith(early.transcript)).toBe(true);
    const batch = settled.transcript.slice(early.transcript.length);
    expect(batch).toContain(settled.lastMessage);
    // The one race against the clock in these tests. The batch is due 150 ms
    // after the plugin loads; the shim's wait starts after that load, in the
    // same process, and lasts 1 s: the append has 850 ms of margin, and only a
    // process stalled that long loses it. The wait itself, look by look, is
    // pinned on a clock of its own in transcript-read.test.ts.
    const appending = reporting(
      `fields: ["lastMessage"],`,
      `setTimeout(() => appendFileSync(process.env.HKN_TEST_TRANSCRIPT, readFileSync(process.env.HKN_TEST_TRANSCRIPT + ".batch")), 150);`,
    );
    const seen = await stop(appending, settled.payload, early.transcript, { batch });
    expect(seen.lastMessage).toBe(settled.lastMessage);
    // Not its first look: the file as it stood was not taken.
    expect(seen.look?.held).toBe(true);
    expect(seen.look!.looks).toBeGreaterThan(1);
    expect(seen.look!.looks).toBeLessThanOrEqual(MOST_LOOKS);
  });

  it("gives a hook that does not declare the field nothing, and never looks at the file", async () => {
    const settled = await stopFixture("turn-stop-transcript");
    const early = await stopFixture("turn-stop-transcript-early");
    // A file that holds the message is not read; one that would never settle is not waited for.
    for (const transcript of [settled.transcript, early.transcript, undefined]) {
      expect(await stop(UNDECLARED, settled.payload, transcript)).toEqual(UNTOUCHED);
    }
    // Nor does a declaration scoped to another target ask this one to read:
    // the hook that does run here declares nothing.
    const elsewhere = UNDECLARED.replace(
      "hooks: [",
      `hooks: [hook("turn.stop", {
        id: "elsewhere", fields: ["lastMessage"], targets: { exclude: ["copilot"] }, async run() {}
      }), `,
    );
    expect(elsewhere).not.toBe(UNDECLARED);
    for (const transcript of [settled.transcript, early.transcript]) {
      expect(await stop(elsewhere, settled.payload, transcript)).toEqual(UNTOUCHED);
    }
  });

  it("never opens the file for an event that is not a stop", async () => {
    // The stop's payload under another event's hint: the session's end, and a
    // subagent's stop, whose text Copilot hands over in the payload. Neither
    // is a turn.stop, whatever file the payload names and whatever is declared.
    const { payload, transcript } = await stopFixture("turn-stop-transcript");
    const both = DECLARED.replace(
      "hooks: [",
      `hooks: [hook("agent.stop", { id: "sub", fields: ["lastMessage"], async run() {} }),
        hook("session.end", { id: "end", async run() {} }), `,
    );
    expect(both).not.toBe(DECLARED);
    for (const hint of ["sessionEnd", "subagentStop", "sessionStart"]) {
      const path = await transcriptFile(transcript);
      const result = await shim(both, { ...payload, transcriptPath: path }, { args: [hint], path });
      expect(result.stderr, hint).toMatch(new RegExp(`^hooknostic debug: ${hint} -> `, "m"));
      expect(lookOf(result.stderr), hint).toBeUndefined();
      expect(result.touched, hint).toEqual([]);
    }
  });

  it("leaves the field absent, and the stop's answer intact, when the file is missing or never settles", async () => {
    const { payload } = await stopFixture("turn-stop-transcript");
    const early = await stopFixture("turn-stop-transcript-early");
    for (const [name, transcript] of [
      ["missing", undefined],
      ["never settles", early.transcript],
      ["empty", ""],
      ["not a transcript", "not json\n\u0000\n[]\n"],
    ] as const) {
      const seen = await stop(DECLARED, payload, transcript);
      expect(seen.lastMessage, name).toBeNull();
      // It waited out the bound: the reader leaves only once the bound has passed.
      expect(seen.look?.held, name).toBe(false);
      expect(seen.look!.waitedMs, name).toBeGreaterThanOrEqual(STOP_TRANSCRIPT_WAIT_MS);
      // And no longer: a look follows each interval, so the looks bound the
      // waits. A few more than the exact count are allowed for timers that
      // fire a fraction of a millisecond early.
      expect(seen.look!.looks, name).toBeGreaterThan(1);
      expect(seen.look!.looks, name).toBeLessThanOrEqual(MOST_LOOKS + 5);
    }
  });

  it("is absent where the last model step said nothing, on the first look", async () => {
    const empty = await stopFixture("turn-stop-transcript-empty");
    expect(empty.lastMessage).toBeUndefined();
    // The transcript does hold earlier text of the same turn.
    expect(empty.transcript).toMatch(/"content":"HKN-ST-[^"]+-earlier"/);
    expect(await stop(DECLARED, empty.payload, empty.transcript)).toMatchObject({
      lastMessage: null,
      look: { held: true, looks: 1 },
    });
  });

  it("does not look for a build that did not budget the wait: its entry hands the shim no flag", async () => {
    const { payload, transcript } = await stopFixture("turn-stop-transcript");
    const early = await stopFixture("turn-stop-transcript-early");
    for (const text of [transcript, early.transcript]) {
      expect(await stop(DECLARED, payload, text, { entry: {} })).toEqual(UNTOUCHED);
    }
  });

  it("does not wait in a build that budgeted no wait, though the plugin it loads declares the field", async () => {
    // A plugin whose hooks at run time are not the ones the build saw: it
    // declared nothing when the build evaluated it, and declares the field
    // when the shim loads it. The build put no second in the deadline, so
    // the shim must not spend one. The entry's flag and the deadline are
    // the adapter's own, from one IR; the plugin the shim loads is DECLARED.
    const { payload, transcript, lastMessage } = await stopFixture("turn-stop-transcript");
    const early = await stopFixture("turn-stop-transcript-early");
    const built = (fields: readonly "lastMessage"[]) => {
      const { ir, diagnostics } = buildPluginIR(
        definePlugin({
          name: "stop",
          hooks: [
            hook("turn.stop", {
              id: "stop",
              timeoutMs: 500,
              fields,
              capabilities: { "turn.stop.prevent": "required" },
              async run() {},
            }),
          ],
        }),
      );
      expect(diagnostics).toEqual([]);
      const target = {
        id: "copilot",
        version: copilotHarness.recommendedRange,
        delivery: "project" as const,
        output: "./out",
      };
      const policy = {
        onHookError: "continue" as const,
        timeoutMs: 5_000,
        contextCharLimit: 4_000,
        notifyCharLimit: 4_000,
      };
      const source = copilotAdapter().shimEntry!({
        targetId: target.id,
        entryImportPath: "./hooks.ts",
        capabilities: CAPS,
        minimumCapabilityLevel: "emulated",
        policy,
        targetRange: target.version,
        hooks: ir!.hooks,
      });
      const artifacts = generateCopilotArtifacts(
        ir!,
        target,
        { code: "" },
        { runtime: { ...policy, processAllowanceMs: 500 } },
      );
      const document = JSON.parse(
        artifacts.find((artifact) => artifact.path.endsWith(".json"))!.contents as string,
      ) as {
        hooks: { agentStop: { args: string[]; timeoutSec: number }[] };
      };
      const [stopEntry] = document.hooks.agentStop;
      return {
        // What the generated entry hands the shim, and the hint and deadline of the entry Copilot runs it by.
        entry: /^ {2}stopTranscript: true,$/m.test(source) ? { stopTranscript: true } : {},
        args: stopEntry!.args.slice(1),
        timeoutSec: stopEntry!.timeoutSec,
      };
    };
    const undeclared = built([]);
    // 500 ms of handler and 500 ms of allowance: no second for a wait.
    expect(undeclared).toEqual({ entry: {}, args: ["agentStop"], timeoutSec: 1 });
    for (const text of [transcript, early.transcript, undefined]) {
      expect(await stop(DECLARED, payload, text, undeclared)).toEqual(UNTOUCHED);
    }
    // The control: the build that saw the declaration budgets the second, and its shim reads.
    const declared = built(["lastMessage"]);
    expect(declared).toEqual({ entry: { stopTranscript: true }, args: ["agentStop"], timeoutSec: 2 });
    expect(await stop(DECLARED, payload, transcript, declared)).toMatchObject({
      lastMessage,
      look: { held: true, looks: 1 },
      touched: ["openSync"],
    });
  });

  it("does not wait under an entry registered for another event, though the payload states Stop", async () => {
    // A PascalCase payload names its own event, and the decoder takes its
    // word over the hint: it is a turn.stop under any entry. The wait is in
    // the agentStop entry's deadline alone, the only hint a generated stop
    // entry passes (generate.ts), so no other entry makes it. The hooks still
    // get their stop, without its message.
    const pascal = await stopFixture("turn-stop-pascal-transcript");
    const early = await stopFixture("turn-stop-transcript-early");
    expect(pascal.payload).toMatchObject({ hook_event_name: "Stop" });
    expect(pascal.lastMessage).toBeDefined();
    for (const hint of ["preToolUse", "sessionEnd", "subagentStop", "Stop", "agentstop", ""]) {
      for (const text of [pascal.transcript, early.transcript]) {
        expect(await stop(DECLARED, pascal.payload, text, { args: [hint] }), hint).toEqual(UNTOUCHED);
      }
    }
    // The controls: the stop entry's own hint, and none, as before.
    for (const args of [["agentStop"], []]) {
      expect(await stop(DECLARED, pascal.payload, pascal.transcript, { args }), String(args)).toMatchObject({
        lastMessage: pascal.lastMessage,
        look: { held: true, looks: 1 },
      });
    }
  });

  it("does not look for a stop payload that names no file, or states no usable instant or no session", async () => {
    const { payload, transcript } = await stopFixture("turn-stop-transcript");
    const path = await transcriptFile(transcript);
    const whole: Record<string, unknown> = { ...payload, transcriptPath: path };
    const { transcriptPath: _path, ...pathless } = whole;
    const { timestamp: _stamp, ...stampless } = whole;
    const { sessionId: _session, ...sessionless } = whole;
    expect(typeof whole["sessionId"]).toBe("string");
    for (const [name, input] of [
      ["no path", pathless],
      ["an empty path", { ...whole, transcriptPath: "" }],
      ["no timestamp", stampless],
      // Every captured hook.start states the payload's session: without one no read can settle.
      ["no session", sessionless],
      ["an empty session", { ...whole, sessionId: "" }],
      // Each parses as some instant, and none is one a hook.start states.
      [
        "a timestamp without a zone",
        { ...whole, timestamp: new Date(payload["timestamp"] as number).toISOString().slice(0, -1) },
      ],
      ["a bare year", { ...whole, timestamp: "2026" }],
    ] as const) {
      const result = await shim(DECLARED, input, { path });
      const seen = JSON.parse((JSON.parse(result.stdout) as { reason: string }).reason) as {
        lastMessage: string | null;
      };
      expect(seen.lastMessage, name).toBeNull();
      expect(lookOf(result.stderr), name).toBeUndefined();
      expect(result.touched, name).toEqual([]);
    }
    // The control: the same payload whole is looked at, and holds the stop.
    const control = await shim(DECLARED, whole, { path });
    expect(lookOf(control.stderr)).toMatchObject({ held: true, looks: 1 });
    expect(control.touched).toEqual(["openSync"]);
  });

  it("does not look for a stop payload the decoder declines", async () => {
    // No cwd: not a payload the adapter decodes. It is ignored before any file
    // is looked at, as it was before the field existed.
    const { payload, transcript } = await stopFixture("turn-stop-transcript");
    const early = await stopFixture("turn-stop-transcript-early");
    for (const text of [transcript, early.transcript]) {
      const path = await transcriptFile(text);
      const { cwd: _cwd, ...declined } = { ...payload, transcriptPath: path } as Record<string, unknown>;
      const result = await shim(DECLARED, declined, { path });
      expect(result.stdout).toBe("");
      expect(result.stderr).toMatch(/^hooknostic debug: ignored payload: agentStop event has no cwd$/m);
      expect(lookOf(result.stderr)).toBeUndefined();
      expect(result.touched).toEqual([]);
    }
  });

  it("decodes both times for the event its entry was registered for, whatever a plugin does to process.argv", async () => {
    const settled = await stopFixture("turn-stop-transcript");
    const early = await stopFixture("turn-stop-transcript-early");
    // As the plugin loads, before either decode: the hint is no longer the stop's.
    for (const hint of ["sessionStart", "preToolUse"]) {
      const atLoad = reporting(`fields: ["lastMessage"],`, `process.argv[2] = ${JSON.stringify(hint)};`);
      const seen = await stop(atLoad, settled.payload, settled.transcript);
      expect(seen, hint).toMatchObject({ lastMessage: settled.lastMessage, look: { held: true, looks: 1 } });
    }
    // And during the wait, between the two decodes: the batch lands at 150 ms,
    // the edit at 30. The second decode is the stop's too, with its message.
    const batch = settled.transcript.slice(early.transcript.length);
    const during = reporting(
      `fields: ["lastMessage"],`,
      `setTimeout(() => { process.argv[2] = "preToolUse"; }, 30);
       setTimeout(() => appendFileSync(process.env.HKN_TEST_TRANSCRIPT, readFileSync(process.env.HKN_TEST_TRANSCRIPT + ".batch")), 150);`,
    );
    const seen = await stop(during, settled.payload, early.transcript, { batch });
    expect(seen.lastMessage).toBe(settled.lastMessage);
    expect(seen.look?.held).toBe(true);
    expect(seen.look!.looks).toBeGreaterThan(1);
  });

  it("dispatches the stop without its message when decoding what was gathered throws", async () => {
    // The rule is applied twice to a read that holds the stop: by the reader,
    // to judge it, and by the decoder. This plugin lets the first search for
    // the stop's marker through and refuses every one after it, so the second
    // decode throws. Enrichment may cost the field; it must not cost the hooks
    // their event, which was decoded from the payload before any file was read.
    const { payload, transcript, lastMessage } = await stopFixture("turn-stop-transcript");
    expect(lastMessage).toBeDefined();
    const refusing = reporting(
      `fields: ["lastMessage"],`,
      `let searches = 0;
       const search = String.prototype.lastIndexOf;
       String.prototype.lastIndexOf = function (needle, ...rest) {
         if (needle === "hook.start" && (searches += 1) > 1) throw new Error("second read refused");
         return search.call(this, needle, ...rest);
       };`,
    );
    const path = await transcriptFile(transcript);
    const result = await shim(refusing, { ...payload, transcriptPath: path }, { path });
    // The hook ran, on a bare turn.stop, and its answer reached Copilot.
    const reply = JSON.parse(result.stdout) as { decision: string; reason: string };
    expect(reply.decision).toBe("block");
    expect((JSON.parse(reply.reason) as { lastMessage: string | null }).lastMessage).toBeNull();
    expect(lookOf(result.stderr)).toMatchObject({ held: true, looks: 1 });
    expect(result.stderr).toMatch(/^hooknostic debug: no lastMessage: the stop transcript could not be decoded$/m);
    expect(result.stderr).not.toMatch(/internal error/i);
    // The control: without the refusal the same file gives the message.
    expect((await stop(DECLARED, payload, transcript)).lastMessage).toBe(lastMessage);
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
