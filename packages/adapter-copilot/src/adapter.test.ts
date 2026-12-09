import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { HookResult } from "@hooknostic/sdk";
import { describeAdapterContract, loadFixtureFrom } from "@hooknostic/testkit";

import { copilotHarness } from "./harness.js";
import { COPILOT_LEGACY_RANGE, COPILOT_PROMPT_CONTEXT_RANGE, copilotAdapter } from "./index.js";

describeAdapterContract(copilotAdapter(), {
  fixturesDir: resolve(import.meta.dirname, "../../../fixtures/copilot/1.0"),
  version: copilotHarness.recommendedRange,
});

describe("Copilot public runtime", () => {
  it("decodes a camelCase payload when the caller supplies the native event hint", async () => {
    const input = loadFixtureFrom(
      resolve(import.meta.dirname, "../../../fixtures/copilot/1.0/session-start.input.json"),
    );
    const event = await copilotAdapter().runtime.decode(input, { targetId: "copilot" }, "sessionStart");
    expect(event.event).toBe("session.start");
    expect(event.harness.nativeEvent).toBe("sessionStart");
  });

  // The shim, `hooknostic dispatch` and the capability rating must agree on
  // which prompt.before context channel a target range gets: native
  // additionalContext only where every admitted build delivers it (1.0.111+),
  // the modifiedPrompt emulation for any range reaching back before that.
  it("lowers prompt.before context to the channel its target range's profile rates", async () => {
    const adapter = copilotAdapter();
    const context: HookResult = {
      schemaVersion: 1,
      event: "prompt.before",
      effects: [{ hookId: "context", effect: { kind: "addContext", context: "ctx" } }],
      errors: [],
    };
    for (const [range, channel, level] of [
      [COPILOT_PROMPT_CONTEXT_RANGE, "additionalContext", "exact"],
      [COPILOT_LEGACY_RANGE, "modifiedPrompt", "emulated"],
      [copilotHarness.recommendedRange, "modifiedPrompt", "emulated"],
    ] as const) {
      const entry = adapter.shimEntry!({
        entryImportPath: "./hooks.ts",
        capabilities: {},
        minimumCapabilityLevel: "exact",
        policy: { onHookError: "continue", timeoutMs: 10_000, contextCharLimit: 10_000, notifyCharLimit: 1_000 },
        targetRange: range,
      });
      expect(entry, range).toContain(`promptContext: "${channel}"`);
      const resolved = adapter.capabilities({ id: "copilot", version: range, delivery: "package", output: "dist" });
      expect(resolved.matrix?.["prompt.before.context.add"]?.level, range).toBe(level);
      const native = await adapter.runtime.apply(
        context,
        { prompt: "deploy" },
        { targetId: "copilot", targetRange: range },
      );
      expect(native.body, range).toEqual(
        channel === "additionalContext" ? { additionalContext: "ctx" } : { modifiedPrompt: "deploy\n\nctx" },
      );
    }
    // Without a range (a caller that has none), the emulation every build honours.
    expect((await adapter.runtime.apply(context, { prompt: "deploy" }, { targetId: "copilot" })).body).toEqual({
      modifiedPrompt: "deploy\n\nctx",
    });
  });
});

describe("Copilot detection", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("reports the installed build without letting --version auto-update it", async () => {
    // Stands in for 1.0.101, whose bare --version downloaded and reported 1.0.102.
    const dir = await mkdtemp(join(tmpdir(), "hooknostic-copilot-detect-"));
    try {
      const script = join(dir, "fake-copilot.mjs");
      await writeFile(
        script,
        'console.log(process.argv.includes("--no-auto-update") ? "GitHub Copilot CLI 1.0.101." : "GitHub Copilot CLI 1.0.102.");\n',
      );
      if (process.platform === "win32") {
        await writeFile(join(dir, "copilot.cmd"), `@"${process.execPath}" "${script}" %*\r\n`);
      } else {
        await writeFile(join(dir, "copilot"), `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, {
          mode: 0o755,
        });
      }
      vi.stubEnv("PATH", `${dir}${delimiter}${process.env["PATH"] ?? ""}`);
      const detection = await copilotAdapter().detect!();
      expect(detection).toMatchObject({ installed: true, version: "1.0.101" });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
