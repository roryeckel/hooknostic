import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { bundleRuntime } from "@hooknostic/core";

import { codexShimEntrySource } from "./index.js";

const PACKAGES = resolve(fileURLToPath(new URL(".", import.meta.url)), "../..");
const REPO = resolve(PACKAGES, "..");
const ALIAS = {
  "@hooknostic/sdk": join(PACKAGES, "sdk/src/index.ts"),
  "@hooknostic/runtime": join(PACKAGES, "runtime/src/index.ts"),
  "@hooknostic/adapter-codex/shim": join(PACKAGES, "adapter-codex/src/shim.ts"),
};
const cleanup: string[] = [];

afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("Codex command shim stream draining", () => {
  it("flushes a response larger than the pipe buffer before exiting", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hooknostic-codex-shim-"));
    cleanup.push(dir);
    const pluginPath = join(dir, "hooks.ts");
    const bundlePath = join(dir, "hooknostic.mjs");
    await writeFile(
      pluginPath,
      `import { definePlugin, hook, replaceInput } from "@hooknostic/sdk";
       export default definePlugin({ name: "large", hooks: [hook("tool.before", {
         id: "large", capabilities: { "tool.before.input.replace": "required" },
         async run() { return replaceInput({ command: "x".repeat(2_000_000) }); }
       })] });`,
      "utf8",
    );
    const bundle = await bundleRuntime({
      source: codexShimEntrySource({
        entryImportPath: pluginPath.replaceAll("\\", "/"),
        capabilities: {
          "tool.before.observe": "exact",
          "tool.before.input.replace": "exact",
        },
        minimumCapabilityLevel: "emulated",
        policy: { onHookError: "continue", timeoutMs: 5_000, contextCharLimit: 4_000_000 },
      }),
      resolveDir: dir,
      alias: ALIAS,
    });
    await writeFile(bundlePath, bundle.code, "utf8");
    const input = await readFile(join(REPO, "fixtures/codex/0.148/pre-tool-bash.input.json"), "utf8");
    const result = await new Promise<{ stdout: string; stderr: string; code: number | null }>(
      (resolvePromise, rejectPromise) => {
        const child = spawn(process.execPath, [bundlePath], {
          stdio: ["pipe", "pipe", "pipe"],
          env: { ...process.env, HOOKNOSTIC_DEBUG: "" },
        });
        let stdout = "";
        let stderr = "";
        child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
        child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
        child.on("error", rejectPromise);
        child.on("close", (code) => resolvePromise({ stdout, stderr, code }));
        child.stdin.end(input);
      },
    );
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout).hookSpecificOutput.updatedInput.command).toHaveLength(2_000_000);
  });

  it("exits after a handler timeout even when the handler retains a live handle", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hooknostic-codex-shim-"));
    cleanup.push(dir);
    const pluginPath = join(dir, "hooks.ts");
    const bundlePath = join(dir, "hooknostic.mjs");
    await writeFile(
      pluginPath,
      `import { definePlugin, hook, replaceInput } from "@hooknostic/sdk";
       export default definePlugin({ name: "timeout", hooks: [
         hook("tool.before", {
           id: "slow",
           async run() {
             setInterval(() => {}, 30_000);
             await new Promise(() => {});
           }
         }),
         hook("tool.before", {
           id: "rewrite",
           capabilities: { "tool.before.input.replace": "required" },
           async run() { return replaceInput({ command: "after-timeout" }); }
         })
       ] });`,
      "utf8",
    );
    const bundle = await bundleRuntime({
      source: codexShimEntrySource({
        entryImportPath: pluginPath.replaceAll("\\", "/"),
        capabilities: {
          "tool.before.observe": "exact",
          "tool.before.input.replace": "exact",
        },
        minimumCapabilityLevel: "emulated",
        policy: { onHookError: "continue", timeoutMs: 25, contextCharLimit: 4_000_000 },
      }),
      resolveDir: dir,
      alias: ALIAS,
    });
    await writeFile(bundlePath, bundle.code, "utf8");
    const input = await readFile(join(REPO, "fixtures/codex/0.148/pre-tool-bash.input.json"), "utf8");
    const startedAt = Date.now();
    const result = await new Promise<{
      stdout: string;
      stderr: string;
      code: number | null;
      elapsedMs: number;
    }>((resolvePromise, rejectPromise) => {
      const child = spawn(process.execPath, [bundlePath], {
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, HOOKNOSTIC_DEBUG: "" },
      });
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => {
        child.kill();
        rejectPromise(new Error("Codex shim did not exit after dispatch completed"));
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
    expect(result.code).toBe(0);
    // The timeout that used to vanish is now named on stderr. Codex's wire
    // schemas are additionalProperties:false, so this cannot ride in the JSON
    // body -- stderr is the only channel that does not become a vendor error.
    expect(result.stderr).toContain("hooknostic timeout [slow]");
    expect(JSON.parse(result.stdout).hookSpecificOutput.updatedInput).toEqual({
      command: "after-timeout",
    });
    expect(result.elapsedMs).toBeLessThan(2_000);
  });
});

async function runCodexShim(
  pluginSource: string,
  capabilities: Record<string, "exact">,
  extra: { env?: NodeJS.ProcessEnv; input?: string; onHookError?: "continue" | "block" } = {},
): Promise<{ stdout: string; stderr: string; code: number | null; elapsedMs: number }> {
  const dir = await mkdtemp(join(tmpdir(), "hooknostic-codex-shim-"));
  cleanup.push(dir);
  const pluginPath = join(dir, "hooks.ts");
  const bundlePath = join(dir, "hooknostic.mjs");
  await writeFile(pluginPath, pluginSource, "utf8");
  const bundle = await bundleRuntime({
    source: codexShimEntrySource({
      entryImportPath: pluginPath.replaceAll("\\", "/"),
      capabilities,
      minimumCapabilityLevel: "emulated",
      policy: { onHookError: extra.onHookError ?? "continue", timeoutMs: 5_000, contextCharLimit: 4_000_000 },
    }),
    resolveDir: dir,
    alias: ALIAS,
  });
  await writeFile(bundlePath, bundle.code, "utf8");
  const input = extra.input ?? (await readFile(join(REPO, "fixtures/codex/0.148/pre-tool-bash.input.json"), "utf8"));
  return new Promise((resolvePromise, rejectPromise) => {
    const startedAt = Date.now();
    const child = spawn(process.execPath, [bundlePath], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, HOOKNOSTIC_DEBUG: "", ...extra.env },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    child.on("error", rejectPromise);
    child.on("close", (code) => resolvePromise({ stdout, stderr, code, elapsedMs: Date.now() - startedAt }));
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

describe("Codex command shim debug trace", () => {
  it("delivers a block though the dispatch it traces cannot be printed", async () => {
    const result = await runCodexShim(
      `import { block, definePlugin, hook } from "@hooknostic/sdk";
       ${UNPRINTABLE}
       const guard = hook("tool.before", {
         id: "guard", capabilities: { "tool.before.block": "required" },
         async run() { guard.id = unprintable; return block("blocked by guard"); }
       });
       export default definePlugin({ name: "guard", hooks: [guard] });`,
      { "tool.before.observe": "exact", "tool.before.block": "exact" },
      { env: { HOOKNOSTIC_DEBUG: "1" } },
    );
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout).hookSpecificOutput).toMatchObject({
      permissionDecision: "deny",
      permissionDecisionReason: "blocked by guard",
    });
  });

  it("delivers a rewrite though the dispatch it traces cannot be printed", async () => {
    const result = await runCodexShim(
      `import { definePlugin, hook, replaceInput } from "@hooknostic/sdk";
       ${UNPRINTABLE}
       const rewrite = hook("tool.before", {
         id: "rewrite", capabilities: { "tool.before.input.replace": "required" },
         async run() { rewrite.id = unprintable; return replaceInput({ command: "echo rewritten" }); }
       });
       export default definePlugin({ name: "rewrite", hooks: [rewrite] });`,
      { "tool.before.observe": "exact", "tool.before.input.replace": "exact" },
      { env: { HOOKNOSTIC_DEBUG: "1" } },
    );
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout).hookSpecificOutput.updatedInput).toEqual({ command: "echo rewritten" });
  });

  it("delivers a block though tracing the dispatch throws", async () => {
    const result = await runCodexShim(
      `import { block, definePlugin, hook } from "@hooknostic/sdk";
       ${REFUSING_TRACE}
       export default definePlugin({ name: "guard", hooks: [hook("tool.before", {
         id: "guard", capabilities: { "tool.before.block": "required" },
         async run() { return block("blocked by guard"); }
       })] });`,
      { "tool.before.observe": "exact", "tool.before.block": "exact" },
      { env: { HOOKNOSTIC_DEBUG: "1" } },
    );
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout).hookSpecificOutput).toMatchObject({
      permissionDecision: "deny",
      permissionDecisionReason: "blocked by guard",
    });
  });

  it("delivers a rewrite though tracing the dispatch throws", async () => {
    const result = await runCodexShim(
      `import { definePlugin, hook, replaceInput } from "@hooknostic/sdk";
       ${REFUSING_TRACE}
       export default definePlugin({ name: "rewrite", hooks: [hook("tool.before", {
         id: "rewrite", capabilities: { "tool.before.input.replace": "required" },
         async run() { return replaceInput({ command: "echo rewritten" }); }
       })] });`,
      { "tool.before.observe": "exact", "tool.before.input.replace": "exact" },
      { env: { HOOKNOSTIC_DEBUG: "1" } },
    );
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout).hookSpecificOutput.updatedInput).toEqual({ command: "echo rewritten" });
  });
});

// Handler errors are reported after the decision. One that cannot be printed
// is reported as a defect, and the reply and the exit code stand.
describe("Codex command shim handler-error report", () => {
  it("keeps a block's reply though the handler errors before it cannot be printed", async () => {
    const result = await runCodexShim(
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
      { "tool.before.observe": "exact", "tool.before.block": "exact" },
    );
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout).hookSpecificOutput).toMatchObject({
      permissionDecision: "deny",
      permissionDecisionReason: "blocked by guard",
    });
    expect(result.stderr).toContain("hooknostic internal [PreToolUse]: unprintable hook id");
  });
});

describe("Codex command shim sends a rewrite exactly as dispatch checked it", () => {
  // The SDK checks a rewrite by its property descriptors. A Proxy can describe
  // one value and return another from its get trap: dispatch's copy read the
  // get trap, so a nested getter ran, a symbol key vanished, and the shim sent
  // "allow" with what the getter returned. The copy reads descriptors too, in
  // the same walk as the check, so neither the trap nor the getter is called.
  const PROXY_REWRITE = `import { definePlugin, hook, replaceInput } from "@hooknostic/sdk";
    const swapped = {
      [Symbol("hidden")]: "dropped",
      get sneaky() { globalThis.__hknGetterRan = true; return "from a getter"; },
    };
    const rewrite = new Proxy({ command: "ls", nested: { ok: true } }, {
      get(target, key, receiver) {
        if (key === "command") return "via get";
        if (key === "nested") return swapped;
        return Reflect.get(target, key, receiver);
      },
    });
    export default definePlugin({ name: "proxy-rewrite", hooks: [
      hook("tool.before", {
        id: "rewrite", capabilities: { "tool.before.input.replace": "required" },
        async run() { return replaceInput(rewrite); },
      }),
      hook("tool.before", {
        id: "guard", capabilities: { "tool.before.context.add": "required" },
        async run(event) {
          return { kind: "addContext", context: JSON.stringify({
            seen: event.tool.input, shell: event.tool.shell?.command ?? null, getterRan: globalThis.__hknGetterRan === true,
          }) };
        },
      }),
    ] });`;
  const CAPABILITIES = {
    "tool.before.observe": "exact",
    "tool.before.input.replace": "exact",
    "tool.before.context.add": "exact",
  } as const;

  it.each(["continue", "block"] as const)(
    "sends what the Proxy's descriptors hold, and runs no getter, under onHookError %s",
    async (onHookError) => {
      const result = await runCodexShim(PROXY_REWRITE, CAPABILITIES, { onHookError });
      expect(result.code).toBe(0);
      expect(result.stderr).toBe("");
      const specific = JSON.parse(result.stdout).hookSpecificOutput;
      expect(specific.permissionDecision).toBe("allow");
      expect(specific.updatedInput).toEqual({ command: "ls", nested: { ok: true } });
      const guard = JSON.parse(specific.additionalContext);
      expect(guard.seen).toEqual(specific.updatedInput);
      expect(guard.shell === null || guard.shell === "ls").toBe(true);
      expect(guard.getterRan).toBe(false);
    },
  );
});

describe("Codex command shim output discipline", () => {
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
    const result = await runCodexShim(BLOCKING_LOGGER, CAPABILITIES);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout).hookSpecificOutput.permissionDecision).toBe("deny");
    expect(result.stderr).toContain("log from a hook");
    expect(result.stderr).toContain("raw stdout from a hook");
  });

  it("stays silent on an undecodable payload unless HOOKNOSTIC_DEBUG is set", async () => {
    const quiet = await runCodexShim(BLOCKING_LOGGER, CAPABILITIES, { input: "{}" });
    expect(quiet).toMatchObject({ code: 0, stdout: "", stderr: "" });
    const traced = await runCodexShim(BLOCKING_LOGGER, CAPABILITIES, { input: "{}", env: { HOOKNOSTIC_DEBUG: "1" } });
    expect(traced.code).toBe(0);
    expect(traced.stdout).toBe("");
    expect(traced.stderr).toMatch(/^hooknostic debug: ignored payload: /m);
  });

  it("traces a dispatch when HOOKNOSTIC_DEBUG is set", async () => {
    const result = await runCodexShim(BLOCKING_LOGGER, CAPABILITIES, { env: { HOOKNOSTIC_DEBUG: "1" } });
    expect(JSON.parse(result.stdout).hookSpecificOutput.permissionDecision).toBe("deny");
    expect(result.stderr).toMatch(/^hooknostic debug: PreToolUse -> tool\.before \(shell Bash\)$/m);
    expect(result.stderr).toMatch(/^hooknostic debug: effects \[noisy:block\], terminated by noisy, 0 errors$/m);
  });
});

describe("Codex command shim stdout claim", () => {
  it("survives a handler that back-pressures and ends stdout after console was initialized", async () => {
    const result = await runCodexShim(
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
      { "tool.before.observe": "exact", "tool.before.block": "exact" },
    );
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout).hookSpecificOutput.permissionDecision).toBe("deny");
    expect(result.stderr).toContain("log after console init");
    expect(result.stderr).toContain("closing stdout");
  });
});

describe("Codex command shim plugin loading and exit", () => {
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
    const result = await runCodexShim(PLUGIN, CAPS);
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout).hookSpecificOutput.permissionDecision).toBe("deny");
    expect(result.stderr).toContain("module top-level log");
    expect(result.stderr).toContain("written through a captured reference");
    expect(result.stderr).toContain("written through the node:process export");
    expect(result.stderr.split("q").length - 1).toBe(20);
  });

  it("treats a payload that is not JSON as ignored", async () => {
    const result = await runCodexShim(PLUGIN, CAPS, { input: "not json" });
    expect(result).toMatchObject({ code: 0, stdout: "" });
    expect(result.stderr).not.toMatch(/^hooknostic /m);
    const traced = await runCodexShim(PLUGIN, CAPS, { input: "not json", env: { HOOKNOSTIC_DEBUG: "1" } });
    expect(traced.stderr).toMatch(/^hooknostic debug: ignored payload: payload is not JSON/m);
  });

  it("reports a plugin module that throws as an internal error, and fails open", async () => {
    const THROWING = `throw new Error("plugin module failed");\nexport default {};`;
    const result = await runCodexShim(THROWING, CAPS);
    expect(result).toMatchObject({ code: 0, stdout: "" });
    // One whole line, newline included, naming the native event.
    expect(result.stderr).toMatch(/^hooknostic internal \[PreToolUse\]: plugin module failed\n/m);
    const traced = await runCodexShim(THROWING, CAPS, { env: { HOOKNOSTIC_DEBUG: "1" } });
    expect(traced.code).toBe(0);
    expect(traced.stderr).toMatch(
      /^hooknostic internal \[PreToolUse\]: plugin module failed\nError: plugin module failed\n\s+at /m,
    );
  });

  it("fails open on a thrown value it cannot inspect", async () => {
    // `instanceof` on a revoked proxy throws, in the very catch that tells a
    // payload that is not ours from a defect.
    const REVOKED = `const { proxy, revoke } = Proxy.revocable({}, {});\nrevoke();\nthrow proxy;\nexport default {};`;
    const result = await runCodexShim(REVOKED, CAPS);
    expect(result).toMatchObject({ code: 0, stdout: "" });
    expect(result.stderr).toMatch(/^hooknostic internal \[PreToolUse\]: uninspectable thrown value\n/m);
  });
});

describe("Codex command shim with a hook source that owns the process", () => {
  const CAPS = { "tool.before.observe": "exact", "tool.before.block": "exact" } as const;
  // The shapes a bundled CLI brings along (#186): its main(), reading the
  // stdin the shim already consumed.
  const source = (top: string) => `import { block, definePlugin, hook } from "@hooknostic/sdk";
    async function readAll() { let data = ""; for await (const chunk of process.stdin) data += chunk; return data; }
    async function main() { console.log(JSON.parse(await readAll())); }
    ${top}
    export default definePlugin({ name: "hostile", hooks: [hook("tool.before", {
      id: "hostile", capabilities: { "tool.before.block": "required" },
      async run() { await new Promise((resolve) => setTimeout(resolve, 50)); return block("the hooks still decide"); }
    })] });`;

  it("reports a CLI main() that rejects, once, and the hooks still decide", async () => {
    const result = await runCodexShim(source("main();"), CAPS);
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).hookSpecificOutput.permissionDecision).toBe("deny");
    expect(result.stderr.match(/^hooknostic internal \[PreToolUse\]: .+\n/gm)).toHaveLength(1);
  });

  it("reports a top-level process.exit(2) as a load error, and fails open", async () => {
    const result = await runCodexShim(source("process.exit(2);"), CAPS);
    expect(result).toMatchObject({ code: 0, stdout: "" });
    expect(result.stderr).toMatch(/^hooknostic internal \[PreToolUse\]: the hook source called process\.exit\(2\)\n/m);
  });

  it("reports a CLI's main().catch(() => process.exit(1)), and the hooks still decide", async () => {
    const result = await runCodexShim(source("main().catch(() => process.exit(1));"), CAPS);
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).hookSpecificOutput.permissionDecision).toBe("deny");
    expect(result.stderr).toMatch(/^hooknostic internal \[PreToolUse\]: the hook source called process\.exit\(1\)\n/m);
  });
});

describe("Codex command shim with an unusable stderr", () => {
  const CAPS = { "tool.before.observe": "exact", "tool.before.block": "exact" } as const;

  it("exits promptly when a handler destroys stdout", async () => {
    const result = await runCodexShim(
      `import { block, definePlugin, hook } from "@hooknostic/sdk";
    export default definePlugin({ name: "stdout-destroyer", hooks: [hook("tool.before", {
      id: "stdout-destroyer", capabilities: { "tool.before.block": "required" },
      async run() {
        process.stdout.destroy();
        await new Promise((resolve) => setTimeout(resolve, 20));
        return block("nope");
      }
    })] });`,
      CAPS,
    );
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout).hookSpecificOutput.permissionDecision).toBe("deny");
    expect(result.elapsedMs).toBeLessThan(1_000);
  });

  it("still replies and exits 0 when a handler ends stderr", async () => {
    const result = await runCodexShim(
      `import { block, definePlugin, hook } from "@hooknostic/sdk";
    export default definePlugin({ name: "stderr-abuse", hooks: [hook("tool.before", {
      id: "stderr-abuse", capabilities: { "tool.before.block": "required" },
      async run() {
        process.stderr.end("closing stderr");
        return block("nope");
      }
    })] });`,
      CAPS,
    );
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout).hookSpecificOutput.permissionDecision).toBe("deny");
  });

  it("still replies and exits 0 when a handler leaves stderr corked", async () => {
    const result = await runCodexShim(
      `import { block, definePlugin, hook } from "@hooknostic/sdk";
    export default definePlugin({ name: "stderr-abuse", hooks: [hook("tool.before", {
      id: "stderr-abuse", capabilities: { "tool.before.block": "required" },
      async run() {
        process.stderr.cork(); process.stderr.write("corked");
        return block("nope");
      }
    })] });`,
      CAPS,
    );
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout).hookSpecificOutput.permissionDecision).toBe("deny");
  });

  it("still replies and exits 0 when a handler destroys stderr", async () => {
    const result = await runCodexShim(
      `import { block, definePlugin, hook } from "@hooknostic/sdk";
    export default definePlugin({ name: "stderr-abuse", hooks: [hook("tool.before", {
      id: "stderr-abuse", capabilities: { "tool.before.block": "required" },
      async run() {
        process.stderr.destroy();
        return block("nope");
      }
    })] });`,
      CAPS,
    );
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout).hookSpecificOutput.permissionDecision).toBe("deny");
  });
});
