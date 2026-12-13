/**
 * Real-harness smoke test for OpenCode 1.x. Opt-in: HOOKNOSTIC_SMOKE=1 or
 * HOOKNOSTIC_SMOKE=opencode. Requires the `opencode` CLI on PATH and the
 * ollama-cloud provider connected with `opencode auth login`, which keeps the
 * key in ~/.local/share/opencode/auth.json; skipped, with the reason, without
 * that file.
 *
 * Each test runs OpenCode in a scratch home of its own (scripts/smoke-home.mjs)
 * whose XDG data folder holds only a copy of that auth.json, present while
 * OpenCode runs; nothing is written to the real home. Generates the bundled
 * `.opencode/plugins/hooknostic.mjs` local plugin into the scratch project and
 * drives a real `opencode run` session.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { buildPluginIR, bundleRuntime } from "@hooknostic/core";
import { definePlugin, hook } from "@hooknostic/sdk";

// @ts-expect-error The shared launch builders are plain JavaScript.
import { reportProfileLimit, toolEnvironment, toolFolder } from "../../../scripts/isolated-launch.mjs";
// @ts-expect-error The smoke home is plain JavaScript.
import { smokeAvailability, smokeHome } from "../../../scripts/smoke-home.mjs";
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

function runCommand(
  command: string,
  args: string[],
  options: { cwd: string; smoke: SmokeHome; timeoutMs: number },
): Promise<{ stdout: string; stderr: string; code: number | null }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(command, args, {
      cwd: options.cwd,
      shell: process.platform === "win32",
      stdio: ["ignore", "pipe", "pipe"],
      // PWD must agree with cwd: opencode 1.18.25 trusts the inherited PWD
      // env var over the process working directory, and a vitest parented by
      // a bash-like shell exports PWD = repo root -- opencode then creates a
      // SECOND instance there and runs the session in it, where no plugins
      // exist. Hooks silently absent; verified live 2026-08-30.
      env: options.smoke.environment(options.cwd, { PWD: options.cwd }),
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d));
    child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d));
    const timer = setTimeout(() => {
      // Tree-kill, not child.kill(): with shell:true on Windows the handle is
      // cmd.exe, and this wraps a 280s live `opencode run` whose orphan would
      // hold the scratch directory for every later run.
      void stopProcessTree(child);
      rejectPromise(new Error(`${command} timed out\nstdout:\n${stdout}\nstderr:\n${stderr}`));
    }, options.timeoutMs);
    child.on("error", (error) => {
      clearTimeout(timer);
      rejectPromise(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolvePromise({ stdout, stderr, code });
    });
  });
}

interface SmokeHome {
  project: string;
  environment(cwd?: string, extra?: Record<string, string>): NodeJS.ProcessEnv;
  withCredential<T>(fn: () => Promise<T>): Promise<T>;
  dispose(): void;
}

// Each test gets a fresh scratch home and project, removed after it
// (scripts/smoke-home.mjs, which retries a removal Windows refuses while a
// handle is still open).
let home: SmokeHome | undefined;
afterEach(() => {
  home?.dispose();
  home = undefined;
});

function freshHome(): SmokeHome {
  const smoke: SmokeHome = smokeHome("opencode");
  home = smoke;
  return smoke;
}

/**
 * Terminate a whole process tree.
 *
 * On Windows these children are spawned through a shell, so the handle is
 * `cmd.exe`, not the harness: `kill()` leaves the real process orphaned,
 * holding its port, scratch directory and inherited pipes — which fails the
 * next run and can hang Vitest on open handles.
 */
function stopProcessTree(child: ReturnType<typeof spawn>): Promise<void> {
  if (process.platform !== "win32" || child.pid === undefined) {
    child.kill();
    return Promise.resolve();
  }
  return new Promise<void>((resolvePromise) => {
    spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
      cwd: toolFolder(),
      env: toolEnvironment(),
      stdio: "ignore",
    }).on("close", () => resolvePromise());
  });
}

/** Tree-kill a server and wait for it to actually go away. */
async function stopServer(server: ReturnType<typeof spawn>): Promise<void> {
  const exited = new Promise<void>((resolvePromise) => server.on("close", () => resolvePromise()));
  await stopProcessTree(server);
  await Promise.race([exited, new Promise((r) => setTimeout(r, 10_000))]);
}

describe.skipIf(availability?.run !== true)("OpenCode smoke (real harness)", () => {
  it("block and input rewrite function in a live session", { timeout: 300_000 }, async () => {
    const smoke = freshHome();
    const SMOKE_DIR = smoke.project;
    await runCommand("git", ["init"], { cwd: SMOKE_DIR, smoke, timeoutMs: 30_000 });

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

    reportProfileLimit("opencode-v1", SMOKE_DIR, (line: string) => process.stderr.write(`${line}\n`));
    const { stdout, stderr } = await smoke.withCredential(() =>
      runCommand("opencode", ["run", prompt, "--model", MODEL], {
        cwd: SMOKE_DIR,
        smoke,
        timeoutMs: 280_000,
      }),
    );

    const transcript = stdout + "\n" + stderr;
    expect(transcript).toContain("hooknostic-rewritten");
    expect(existsSync(join(SMOKE_DIR, "forbidden-marker.txt"))).toBe(false);
  });

  it("stop prevention drives another turn in a live session", { timeout: 300_000 }, async () => {
    const smoke = freshHome();
    const dir = smoke.project;
    await runCommand("git", ["init"], { cwd: dir, smoke, timeoutMs: 30_000 });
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
    // posted turn can start. A persistent server is the only vehicle.
    const port = 47411;
    reportProfileLimit("opencode-v1", dir, (line: string) => process.stderr.write(`${line}\n`));
    // The login is in the scratch home only while the server runs.
    await smoke.withCredential(() => driveStop(smoke, dir, port));
  });
});

/** Starts `opencode serve` in `dir` and checks that stop prevention drove another turn. */
async function driveStop(smoke: SmokeHome, dir: string, port: number): Promise<void> {
  const server = spawn("opencode", ["serve", "--port", String(port)], {
    cwd: dir,
    env: smoke.environment(dir, { PWD: dir }),
    shell: process.platform === "win32",
    stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    const base = `http://127.0.0.1:${port}`;
    for (let attempt = 0; attempt < 80; attempt += 1) {
      try {
        if ((await fetch(`${base}/app`)).ok) break;
      } catch {
        /* not listening yet */
      }
      await new Promise((r) => setTimeout(r, 500));
    }

    const session = (await (
      await fetch(`${base}/session`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      })
    ).json()) as { id: string };

    await fetch(`${base}/session/${session.id}/message`, {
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

    const messages = (await (await fetch(`${base}/session/${session.id}/message`)).json()) as {
      info?: { role?: string };
      parts?: { type?: string; text?: string }[];
    }[];
    const rendered = messages.map((m) => ({
      role: m.info?.role,
      text: (m.parts ?? [])
        .filter((part) => part.type === "text")
        .map((part) => part.text)
        .join(" "),
    }));

    // preventStop posted a prompt and the agent answered it — a turn that
    // would not exist had the stop been allowed to stand.
    expect(rendered.filter((m) => m.role === "assistant").length).toBeGreaterThan(1);
    expect(rendered.some((m) => m.text?.includes("hooknostic-continued"))).toBe(true);
    // notify posted with noReply, so it is present without a turn of its own.
    expect(rendered.some((m) => m.text?.includes("hooknostic-notice"))).toBe(true);
  } finally {
    await stopServer(server);
  }
}
