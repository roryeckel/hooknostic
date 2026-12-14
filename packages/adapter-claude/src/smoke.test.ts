/**
 * Real-harness smoke test: bundles a plugin shim and loads it into the
 * locally installed Claude Code via project-settings command hooks (the same
 * command-hook protocol a plugin artifact uses).
 *
 * Opt-in: set HOOKNOSTIC_SMOKE=1 (or "claude"). Requires the `claude` CLI on
 * PATH. Takes ~1 minute of real model time (sonnet).
 *
 * Skipped today, on every platform, with the reason: Claude Code's stored
 * login (~/.claude/.credentials.json, or the macOS Keychain) is a claude.ai
 * OAuth login that refreshes, with a single-use refresh token, and a smoke
 * run never gets a refreshing login (scripts/smoke-home.mjs, LOGIN_POLICY).
 * It would run with an access-only (API-key) credential file, once one is
 * established for the installed Claude Code. Then Claude Code would run in a
 * scratch home whose CLAUDE_CONFIG_DIR holds only that login, present while
 * Claude Code runs; nothing is written to the real ~/.claude. Every process
 * runs contained, and the test reports only marker booleans and a status,
 * never what Claude Code printed.
 */
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { bundleRuntime } from "@hooknostic/core";

import { smokeAvailability, type SmokeHome, smokeHome } from "../../../scripts/smoke-home.mjs";
import { claudeHarness } from "./harness.js";
import { claudeCapabilityProfiles, claudeShimEntrySource } from "./index.js";

const smokeFlag = process.env["HOOKNOSTIC_SMOKE"] ?? "";
const enabled = smokeFlag === "1" || smokeFlag.split(",").includes("claude");
const availability = enabled ? smokeAvailability("claude") : undefined;
if (availability?.run === false) process.stderr.write(`[smoke] claude skipped: ${availability.reason}\n`);

const PACKAGES = resolve(fileURLToPath(new URL(".", import.meta.url)), "../..");
const ALIAS = {
  "@hooknostic/sdk": join(PACKAGES, "sdk/src/index.ts"),
  "@hooknostic/runtime": join(PACKAGES, "runtime/src/index.ts"),
  "@hooknostic/adapter-claude/shim": join(PACKAGES, "adapter-claude/src/shim.ts"),
};

const HOOKS_SOURCE = `
import { definePlugin, hook, block, replaceInput, addContext } from "@hooknostic/sdk";

export default definePlugin({
  name: "smoke",
  hooks: [
    hook("tool.before", {
      id: "smoke-guard",
      match: { kind: "shell" },
      capabilities: {
        "tool.before.block": "required",
        "tool.before.input.replace": "optional",
      },
      async run(event, ctx) {
        const { command = "" } = event.tool.input as { command?: string };
        if (command.includes("forbidden-marker")) {
          return block("hooknostic smoke: this command is blocked");
        }
        if (
          ctx.capabilities.has("tool.before.input.replace") &&
          command.includes("hooknostic-original")
        ) {
          return replaceInput({
            ...(event.tool.input as object),
            command: command.replace("hooknostic-original", "hooknostic-rewritten"),
          });
        }
      },
    }),
    hook("session.start", {
      id: "smoke-context",
      capabilities: { "session.start.context.add": "optional" },
      async run(_event, ctx) {
        if (!ctx.capabilities.has("session.start.context.add")) return;
        return addContext("hooknostic smoke token: hooknostic-context-7c4f1");
      },
    }),
  ],
});
`;

let home: SmokeHome | undefined;
afterEach(() => {
  home?.dispose();
  home = undefined;
});

describe.skipIf(availability?.run !== true)("Claude Code smoke (real harness)", () => {
  it("block, input rewrite, and session context all function in a live session", { timeout: 300_000 }, async () => {
    const smoke = smokeHome("claude");
    home = smoke;
    const dir = smoke.project;

    // 1. Bundle the shim exactly as the build pipeline will.
    await writeFile(join(dir, "hooks.ts"), HOOKS_SOURCE, "utf8");
    const levels = Object.fromEntries(
      Object.entries(claudeCapabilityProfiles[0]!.matrix).map(([id, e]) => [id, e.level]),
    );
    const bundle = await bundleRuntime({
      source: claudeShimEntrySource({
        entryImportPath: join(dir, "hooks.ts").replaceAll("\\", "/"),
        capabilities: levels,
        policy: { onHookError: "continue", timeoutMs: 5000 },
        harnessVersion: claudeHarness.referenceVersion,
      }),
      resolveDir: dir,
      alias: ALIAS,
    });
    const bundlePath = join(dir, "hooknostic.mjs");
    await writeFile(bundlePath, bundle.code, "utf8");

    // 2. Wire it as project-settings command hooks (same protocol as the
    //    plugin's hooks.json, exec form).
    await mkdir(join(dir, ".claude"), { recursive: true });
    const hookEntry = () => [
      {
        hooks: [{ type: "command", command: "node", args: [bundlePath], timeout: 30 }],
      },
    ];
    await writeFile(
      join(dir, ".claude", "settings.json"),
      JSON.stringify(
        {
          hooks: {
            SessionStart: hookEntry(),
            PreToolUse: hookEntry(),
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    // 3. Drive a real session, with the login copied in only while it runs.
    const prompt =
      "Do these steps in order and do not retry failures. " +
      "1) Run this exact bash command: echo hooknostic-original. Report its stdout verbatim. " +
      "2) Run this exact bash command: echo made-it > forbidden-marker.txt (if it is blocked, say so and move on). " +
      "3) If your context contains a hooknostic smoke token, repeat it verbatim. Then stop.";
    // No shell stands between the run and claude, so the prompt's special
    // characters (">", parentheses) reach it intact.
    const result = await smoke.withCredential(() =>
      smoke.run("claude", ["-p", prompt, "--model", "sonnet", "--allowedTools", "Bash(echo:*)"]),
    );

    // Only marker booleans and the status: never the transcript itself.
    // Input rewrite observable: the executed command echoed the rewritten
    // marker, which only exists if updatedInput was honored. Session context
    // observable: the token reached the model.
    const seen = smoke.check(result, { rewritten: "hooknostic-rewritten", context: "hooknostic-context-7c4f1" });
    expect(seen).toEqual({ status: "exit 0", markers: { rewritten: true, context: true } });
    // Block observable: the marker file was never created.
    expect(existsSync(join(dir, "forbidden-marker.txt"))).toBe(false);
  });
});
