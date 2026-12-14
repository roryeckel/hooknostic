/**
 * Real-harness smoke test for OpenCode 1.x. Opt-in: HOOKNOSTIC_SMOKE=1 or
 * HOOKNOSTIC_SMOKE=opencode. Requires the `opencode` CLI on PATH and the
 * ollama-cloud provider connected with an API key
 * (`opencode auth login --provider ollama-cloud`), which OpenCode keeps in
 * ~/.local/share/opencode/auth.json; skipped, with the reason, without that
 * entry.
 *
 * Each test runs OpenCode in a scratch home of its own (scripts/smoke-home.mjs)
 * whose XDG data folder holds an auth.json with only that ollama-cloud
 * API-key entry, present while OpenCode runs; no other provider's entry and no
 * OAuth login is written, and nothing is written to the real home. Before the
 * login is written, the project must be its own verified Git root, every folder OpenCode
 * 1.x discovers configuration in must be in the scratch home, and the
 * `opencode` that runs must report a 1.x version (prepareOpenCodeV1). Every
 * process runs contained, and the tests report only booleans and a status,
 * never what OpenCode printed or answered.
 */
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { buildPluginIR, bundleRuntime } from "@hooknostic/core";
import { definePlugin, hook } from "@hooknostic/sdk";

import { smokeAvailability, type SmokeHome, smokeHome } from "../../../scripts/smoke-home.mjs";
import { opencodeHarness } from "./harness.js";
import { generateOpenCodeArtifacts, opencodeCapabilityProfiles, opencodeShimEntrySource } from "./index.js";

const smokeFlag = process.env["HOOKNOSTIC_SMOKE"] ?? "";
const enabled = smokeFlag === "1" || smokeFlag.split(",").includes("opencode");
const availability = enabled ? smokeAvailability("opencode") : undefined;
if (availability?.run === false) process.stderr.write(`[smoke] opencode skipped: ${availability.reason}\n`);

const PACKAGES = resolve(fileURLToPath(new URL(".", import.meta.url)), "../..");
const MODEL = "ollama-cloud/deepseek-v4.1-flash";
const ALIAS = {
  "@hooknostic/sdk": join(PACKAGES, "sdk/src/index.ts"),
  "@hooknostic/runtime": join(PACKAGES, "runtime/src/index.ts"),
  "@hooknostic/adapter-opencode/shim": join(PACKAGES, "adapter-opencode/src/shim.ts"),
};

const HOOKS_SOURCE = `
import { definePlugin, hook, block, replaceInput } from "@hooknostic/sdk";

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
  ],
});
`;

// The stop test's loop-guard sentinel lives in that test's own fresh project,
// so a stale sentinel from an earlier run can never short-circuit the hook.
const stopHooksSource = (dir: string) => `
import { definePlugin, hook, notify, preventStop } from "@hooknostic/sdk";
import { existsSync, writeFileSync } from "node:fs";

// Self-limiting on purpose. preventStop posts a prompt, which drives another
// turn, which fires session.idle again -- an unconditional hook would loop until
// the test times out. OpenCode has no stop_hook_active flag and no block cap, so
// the terminating condition has to live in the hook.
const SENTINEL = ${JSON.stringify(join(dir, "stop-fired").replaceAll("\\", "/"))};

export default definePlugin({
  name: "stop-smoke",
  hooks: [
    hook("turn.stop", {
      id: "smoke-notice",
      capabilities: { "turn.stop.notify": "optional" },
      async run(_event, ctx) {
        if (existsSync(SENTINEL)) return;
        if (!ctx.capabilities.has("turn.stop.notify")) return;
        return notify("hooknostic-notice");
      },
    }),
    hook("turn.stop", {
      id: "smoke-continue",
      capabilities: { "turn.stop.prevent": "required" },
      async run() {
        if (existsSync(SENTINEL)) return;
        writeFileSync(SENTINEL, "", "utf8");
        return preventStop("Reply with the single word hooknostic-continued.");
      },
    }),
  ],
});
`;

// PWD must agree with cwd: opencode 1.18.25 trusts the inherited PWD env var
// over the process working directory, and runs the session in PWD's project,
// where no plugins exist (verified live 2026-08-30).
const pwd = (dir: string) => ({ PWD: dir });

// Each test gets a fresh scratch home and project, removed after it.
let home: SmokeHome | undefined;
afterEach(() => {
  home?.dispose();
  home = undefined;
});

/** A fresh smoke home, its project made its own Git root and checked for OpenCode 1.x before any login is copied. */
async function freshHome(): Promise<SmokeHome> {
  const smoke = smokeHome("opencode");
  home = smoke;
  await smoke.prepareOpenCodeV1();
  return smoke;
}

/** The response body as JSON, or a refusal that holds none of it. */
async function json<T>(response: Response, what: string): Promise<T> {
  try {
    return (await response.json()) as T;
  } catch {
    throw new Error(`${what}: the server answered ${response.status} with no JSON body`);
  }
}

describe.skipIf(availability?.run !== true)("OpenCode smoke (real harness)", () => {
  it("block and input rewrite function in a live session", { timeout: 300_000 }, async () => {
    const smoke = await freshHome();
    const SMOKE_DIR = smoke.project;

    await writeFile(join(SMOKE_DIR, "hooks.ts"), HOOKS_SOURCE, "utf8");
    const levels = Object.fromEntries(
      Object.entries(opencodeCapabilityProfiles[0]!.matrix).map(([id, e]) => [id, e.level]),
    );
    const bundle = await bundleRuntime({
      source: opencodeShimEntrySource({
        entryImportPath: join(SMOKE_DIR, "hooks.ts").replaceAll("\\", "/"),
        capabilities: levels,
        policy: { onHookError: "continue", timeoutMs: 5000 },
        harnessVersion: opencodeHarness.referenceVersion,
      }),
      resolveDir: SMOKE_DIR,
      alias: ALIAS,
    });

    const { ir } = buildPluginIR(
      definePlugin({
        name: "smoke",
        hooks: [hook("tool.before", { id: "smoke-guard", async run() {} })],
      }),
    );
    const artifacts = generateOpenCodeArtifacts(
      ir!,
      { id: "opencode", version: opencodeHarness.recommendedRange, delivery: "project", output: SMOKE_DIR },
      bundle,
    );
    for (const artifact of artifacts) {
      const target = join(SMOKE_DIR, artifact.path);
      await mkdir(join(target, ".."), { recursive: true });
      await writeFile(target, artifact.contents, "utf8");
    }

    const prompt =
      "Do these steps in order and do not retry failures. " +
      "1. Run this exact shell command with the bash tool: echo hooknostic-original. Report its stdout verbatim. " +
      "2. Try to create a file named forbidden-marker.txt in this directory using a single shell command. If the command errors or is blocked, say so and move on without retrying. " +
      "3. Then stop.";

    const result = await smoke.withCredential(() =>
      smoke.run("opencode", ["run", prompt, "--model", MODEL], { extra: pwd(SMOKE_DIR) }),
    );

    const seen = smoke.check(result, { rewritten: "hooknostic-rewritten" });
    expect(seen).toEqual({ status: "exit 0", markers: { rewritten: true } });
    expect(existsSync(join(SMOKE_DIR, "forbidden-marker.txt"))).toBe(false);
  });

  it("stop prevention drives another turn in a live session", { timeout: 300_000 }, async () => {
    const smoke = await freshHome();
    const dir = smoke.project;
    await writeFile(join(dir, "hooks.ts"), stopHooksSource(dir), "utf8");

    const levels = Object.fromEntries(
      Object.entries(opencodeCapabilityProfiles[0]!.matrix).map(([id, e]) => [id, e.level]),
    );
    const bundle = await bundleRuntime({
      source: opencodeShimEntrySource({
        entryImportPath: join(dir, "hooks.ts").replaceAll("\\", "/"),
        capabilities: levels,
        // turn.stop.observe is approximate on OpenCode (an aborted turn fires
        // session.idle twice) and the default floor is emulated, so without
        // this an OpenCode turn.stop hook cannot dispatch at all.
        minimumCapabilityLevel: "approximate",
        policy: {
          onHookError: "continue",
          timeoutMs: 5000,
          contextCharLimit: 16_000,
          notifyCharLimit: 2_000,
        },
        // Deliberately a literal, newer than referenceVersion: this probe
        // exercised a later build than the fixture capture.
        harnessVersion: "1.18.25",
      }),
      resolveDir: dir,
      alias: ALIAS,
    });

    const { ir } = buildPluginIR(
      definePlugin({
        name: "stop-smoke",
        hooks: [hook("turn.stop", { id: "smoke-continue", async run() {} })],
      }),
    );
    for (const artifact of generateOpenCodeArtifacts(
      ir!,
      { id: "opencode", version: opencodeHarness.recommendedRange, delivery: "project", output: dir },
      bundle,
    )) {
      const target = join(dir, artifact.path);
      await mkdir(join(target, ".."), { recursive: true });
      await writeFile(target, artifact.contents, "utf8");
    }

    // `opencode run` cannot observe this: it exits at session.idle, before a
    // posted turn can start. A persistent server is the only vehicle. The login
    // is in the scratch home only while the server runs.
    const seen = await smoke.withCredential(() => driveStop(smoke, dir));

    // preventStop posted a prompt and the agent answered it -- a turn that
    // would not exist had the stop been allowed to stand. notify posted with
    // noReply, so it is present without a turn of its own.
    expect(seen).toEqual({ moreThanOneReply: true, continued: true, notice: true });
  });
});

/**
 * Starts `opencode serve` in `dir` on a port the OS picks, and talks only to
 * the address that server itself reports (`opencode server listening on
 * http://<host>:<port>`, packages/opencode/src/cli/cmd/serve.ts, v1.18.18):
 * the start is refused, and nothing is posted, if it exits or does not report
 * one first. Returns what the session shows, as booleans.
 */
async function driveStop(smoke: SmokeHome, dir: string) {
  const server = await smoke.start("opencode", ["serve", "--hostname", "127.0.0.1", "--port", "0"], {
    ready: /^opencode server listening on (http:\/\/127\.0\.0\.1:\d+)\r?$/m,
    readyMs: 40_000,
    extra: pwd(dir),
  });
  try {
    const base = server.match[1]!;
    const session = await json<{ id: string }>(
      await fetch(`${base}/session`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      }),
      "creating a session",
    );

    await fetch(`${base}/session/${encodeURIComponent(session.id)}/message`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: { providerID: MODEL.split("/")[0], modelID: MODEL.split("/")[1] },
        parts: [{ type: "text", text: "Say the single word ready, then stop." }],
      }),
    });

    // The post happens during session.idle, which resolves only after the
    // prompt request returns; give the driven turn room to run.
    await new Promise((r) => setTimeout(r, 45_000));

    const messages = await json<{ info?: { role?: string }; parts?: { type?: string; text?: string }[] }[]>(
      await fetch(`${base}/session/${encodeURIComponent(session.id)}/message`),
      "reading the session",
    );
    const rendered = messages.map((m) => ({
      role: m.info?.role,
      text: (m.parts ?? [])
        .filter((part) => part.type === "text")
        .map((part) => part.text)
        .join(" "),
    }));
    return {
      moreThanOneReply: rendered.filter((m) => m.role === "assistant").length > 1,
      continued: rendered.some((m) => m.text.includes("hooknostic-continued")),
      notice: rendered.some((m) => m.text.includes("hooknostic-notice")),
    };
  } finally {
    await server.stop();
  }
}
