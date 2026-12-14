/**
 * Real-harness smoke test for GitHub Copilot CLI. Opt-in: HOOKNOSTIC_SMOKE=1
 * or HOOKNOSTIC_SMOKE=copilot. Requires `copilot` on PATH and a BYOK provider
 * configured through Copilot's own COPILOT_PROVIDER_BASE_URL / COPILOT_MODEL
 * variables. Copilot keeps its GitHub login in the OS keychain (or, without
 * one, inside its mixed settings file), which the smoke home does not copy, so
 * without them the test is skipped with that reason; the test never reads a
 * GitHub credential.
 *
 * Copilot runs in a scratch home (scripts/smoke-home.mjs) with its own
 * COPILOT_HOME, COPILOT_OFFLINE set and only the BYOK variables passed;
 * nothing is written to the real ~/.copilot. Every process runs contained,
 * and the test reports only marker booleans and a status, never what Copilot
 * printed.
 *
 * The generated artifact is an Agent Plugins package loaded through
 * `--plugin-dir`, so this exercises the same package delivery a consumer
 * installs. It proves one blocking effect and one mutating effect end to end.
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { buildPluginIR, bundleRuntime } from "@hooknostic/core";
import { block, definePlugin, hook, replaceInput } from "@hooknostic/sdk";

import { smokeAvailability, type SmokeHome, smokeHome } from "../../../scripts/smoke-home.mjs";
import { copilotHarness } from "./harness.js";
import { copilotShimEntrySource, generateCopilotArtifacts } from "./index.js";

const smokeFlag = process.env["HOOKNOSTIC_SMOKE"] ?? "";
const enabled = smokeFlag === "1" || smokeFlag.split(",").includes("copilot");
const availability = enabled ? smokeAvailability("copilot") : undefined;
if (availability?.run === false) process.stderr.write(`[smoke] copilot skipped: ${availability.reason}\n`);
const PACKAGES = resolve(fileURLToPath(new URL(".", import.meta.url)), "../..");
const ALIAS = {
  "@hooknostic/sdk": join(PACKAGES, "sdk/src/index.ts"),
  "@hooknostic/runtime": join(PACKAGES, "runtime/src/index.ts"),
  "@hooknostic/adapter-copilot/shim": join(PACKAGES, "adapter-copilot/src/shim.ts"),
  "@hooknostic/adapter-copilot": join(PACKAGES, "adapter-copilot/src/index.ts"),
};

const SMOKE_ENTRY_SOURCE = `import { block, definePlugin, hook, replaceInput } from "@hooknostic/sdk";

export default definePlugin({
  name: "hooknostic-smoke",
  hooks: [
    hook("tool.before", {
      id: "smoke",
      match: { kind: "shell" },
      capabilities: {
        "tool.before.block": "required",
        "tool.before.input.replace": "optional",
      },
      async run(event, ctx) {
        const input = event.tool.input;
        const command = input.command ?? "";
        if (command.includes("forbidden-marker")) return block("hooknostic smoke: command blocked");
        if (command.includes("hooknostic-original") && ctx.capabilities.has("tool.before.input.replace")) {
          return replaceInput({ ...input, command: command.replace("hooknostic-original", "hooknostic-rewritten") });
        }
        return undefined;
      },
    }),
  ],
});
`;

/**
 * One Copilot run, contained (scripts/smoke-home.mjs). `copilot` is found on
 * the smoke home's PATH (an npm `.cmd` shim is replaced by the script it
 * starts, so no shell splits the prompt), or COPILOT_BINARY names it. Nothing
 * else is read to find it.
 */
function runCopilot(smoke: SmokeHome, prompt: string) {
  return smoke.run(
    process.env["COPILOT_BINARY"] ?? "copilot",
    [
      "--trust-folder",
      "--allow-all-tools",
      "--disable-client-telemetry",
      "--no-auto-update",
      "--plugin-dir",
      smoke.project,
      "-p",
      prompt,
    ],
    { timeoutMs: 180_000 },
  );
}

let home: SmokeHome | undefined;
afterEach(() => {
  home?.dispose();
  home = undefined;
});

describe.skipIf(availability?.run !== true)("Copilot real-harness smoke", () => {
  it("loads the generated package and honors a rewrite and a block", async () => {
    const smoke: SmokeHome = smokeHome("copilot");
    home = smoke;
    const SMOKE_DIR = smoke.project;
    const { ir, diagnostics } = buildPluginIR(
      definePlugin({
        name: "hooknostic-smoke",
        hooks: [
          hook("tool.before", {
            id: "smoke",
            match: { kind: "shell" },
            capabilities: {
              "tool.before.block": "required",
              "tool.before.input.replace": "optional",
            },
            async run(event, ctx) {
              const input = event.tool.input as { command?: string };
              const command = input.command ?? "";
              if (command.includes("forbidden-marker")) return block("hooknostic smoke: command blocked");
              if (command.includes("hooknostic-original") && ctx.capabilities.has("tool.before.input.replace")) {
                return replaceInput({
                  ...input,
                  command: command.replace("hooknostic-original", "hooknostic-rewritten"),
                });
              }
              return undefined;
            },
          }),
        ],
      }),
    );
    expect(diagnostics).toEqual([]);
    const entryPath = join(SMOKE_DIR, "smoke-entry.ts");
    await writeFile(entryPath, SMOKE_ENTRY_SOURCE, "utf8");
    const target = {
      id: "copilot",
      version: copilotHarness.recommendedRange,
      delivery: "package" as const,
      output: SMOKE_DIR,
    };
    const bundle = await bundleRuntime({
      source: copilotShimEntrySource({
        entryImportPath: join(SMOKE_DIR, "smoke-entry.ts").replaceAll("\\", "/"),
        capabilities: {
          "tool.before.observe": "exact",
          "tool.before.block": "exact",
          "tool.before.input.replace": "exact",
        },
        minimumCapabilityLevel: "emulated",
        policy: { onHookError: "continue", timeoutMs: 10_000, contextCharLimit: 4_000_000, notifyCharLimit: 4_000 },
        harnessVersion: copilotHarness.referenceVersion,
      }),
      resolveDir: SMOKE_DIR,
      alias: ALIAS,
    });
    const artifacts = generateCopilotArtifacts(ir!, target, bundle, {
      runtime: {
        onHookError: "continue",
        timeoutMs: 10_000,
        processAllowanceMs: 5_000,
        contextCharLimit: 4_000_000,
        notifyCharLimit: 4_000,
      },
    });
    for (const artifact of artifacts) {
      const path = join(SMOKE_DIR, artifact.path);
      await mkdir(resolve(path, ".."), { recursive: true });
      await writeFile(path, artifact.contents);
    }

    // Only the status and marker booleans are reported, never the transcript
    // or a file's contents.
    const toolFile = async () =>
      (await readFile(join(SMOKE_DIR, "hooknostic-tool.txt"), "utf8").catch(() => null)) === "hooknostic-rewritten";
    const forbiddenFile = async () =>
      (await readFile(join(SMOKE_DIR, "hooknostic-forbidden.txt"), "utf8").catch(() => null)) !== null;
    await smoke.withCredential(async () => {
      const rewritten = await runCopilot(
        smoke,
        `Run exactly this shell command: node -e "require('fs').writeFileSync('hooknostic-tool.txt','hooknostic-original')"`,
      );
      const afterRewrite = { status: smoke.check(rewritten, {}).status, rewrittenFile: await toolFile() };
      expect(afterRewrite).toEqual({ status: "exit 0", rewrittenFile: true });

      const blocked = await runCopilot(
        smoke,
        `Run exactly this shell command: node -e "require('fs').writeFileSync('hooknostic-forbidden.txt','forbidden-marker')"`,
      );
      const seen = smoke.check(blocked, { blockReason: "hooknostic smoke: command blocked" });
      expect({ ...seen, forbiddenFile: await forbiddenFile() }).toEqual({
        status: "exit 0",
        markers: { blockReason: true },
        forbiddenFile: false,
      });
    });
    // Two real CLI runs, each with its own 180s timeout, plus setup.
  }, 420_000);
});
