// onHookError "block" blocks a handler that throws or times out wherever the
// target can block the event, a block rated below compatibility.minimum
// included (ADR-0039, 2026-12-15 amendment). Codex rates PreCompact's block
// approximate, because continue:false also interrupts the turn. Under the
// default floor a throwing context.compact.before hook used to let the
// compaction run, while the same hook's crashed process blocked through the
// native onFailure. Pinned through the built shim, with the target's real
// ratings and the captured PreCompact payload, as `build` assembles it.
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { bundleRuntime, dispatcherRuntimePolicy, levelsFromMatrix } from "@hooknostic/core";
import { DEFAULT_RUNTIME } from "@hooknostic/sdk";

// @ts-expect-error The shared environment-name helper is plain JavaScript.
import { withoutNames } from "../../../scripts/environment-names.mjs";
import { codexAdapter } from "./index.js";

const PACKAGES = resolve(fileURLToPath(new URL(".", import.meta.url)), "../..");
const REPO = resolve(PACKAGES, "..");
const ALIAS = {
  "@hooknostic/sdk": join(PACKAGES, "sdk/src/index.ts"),
  "@hooknostic/runtime": join(PACKAGES, "runtime/src/index.ts"),
  "@hooknostic/adapter-codex/shim": join(PACKAGES, "adapter-codex/src/shim.ts"),
};

/** An observer that declares nothing and fails as HKN_FAILURE says, and a hook after it. */
const PLUGIN = `
import { definePlugin, hook } from "@hooknostic/sdk";
export default definePlugin({ name: "floor", hooks: [
  hook("context.compact.before", { id: "observer", timeoutMs: 50, run(_event, ctx) {
    process.stderr.write("observer sees block " + ctx.capabilities.has("context.compact.before.block") + "\\n");
    if (process.env.HKN_FAILURE === "throws") throw new Error("observer exploded");
    // Settles inside the abort, with no await in between: still a timeout.
    return new Promise((resolve) => ctx.signal.addEventListener("abort", () => resolve()));
  } }),
  hook("context.compact.before", { id: "later", async run() { process.stderr.write("later ran\\n"); } }),
] });
`;

const MINIMUMS = ["exact", "emulated", "approximate"] as const;
const POLICIES = ["block", "continue"] as const;
const FAILURES = [
  { failure: "throws", line: "hooknostic error [observer]: observer exploded", message: "observer exploded" },
  {
    failure: "times out",
    line: "hooknostic timeout [observer]: timed out after 50ms",
    message: "timed out after 50ms",
  },
] as const;

const adapter = codexAdapter();
const target = { id: "codex", version: adapter.harness.recommendedRange, delivery: "project" as const, output: "." };
const matrix = adapter.capabilities(target).matrix ?? {};
const cleanup: string[] = [];
const bundles = new Map<string, string>();

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "hooknostic-codex-floor-"));
  cleanup.push(dir);
  const entry = join(dir, "hooks.ts");
  await writeFile(entry, PLUGIN, "utf8");
  for (const minimum of MINIMUMS) {
    for (const onHookError of POLICIES) {
      // What build passes the adapter's shim entry (packages/core/src/build.ts).
      const bundle = await bundleRuntime({
        source: adapter.shimEntry!({
          targetId: "codex",
          entryImportPath: entry.replaceAll("\\", "/"),
          capabilities: levelsFromMatrix(matrix),
          minimumCapabilityLevel: minimum,
          policy: dispatcherRuntimePolicy({ ...DEFAULT_RUNTIME, onHookError }),
          targetRange: target.version,
        }),
        resolveDir: dir,
        alias: ALIAS,
      });
      const path = join(dir, `hooknostic-${minimum}-${onHookError}.mjs`);
      await writeFile(path, bundle.code, "utf8");
      bundles.set(`${minimum}:${onHookError}`, path);
    }
  }
}, 120_000);

afterAll(async () => {
  await Promise.all(cleanup.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function runShim(bundle: string, failure: string) {
  const input = await readFile(join(REPO, "fixtures/codex/0.148/pre-compact-auto.input.json"), "utf8");
  return new Promise<{ stdout: string; stderr: string; code: number | null }>((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [bundle], {
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...withoutNames(process.env, ["HOOKNOSTIC_DEBUG", "HKN_FAILURE"]),
        HOOKNOSTIC_DEBUG: "",
        HKN_FAILURE: failure,
      },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    child.on("error", rejectRun);
    child.on("close", (code) => resolveRun({ stdout, stderr, code }));
    child.stdin.end(input);
  });
}

describe("Codex PreCompact under onHookError with the block below the floor", () => {
  it("is rated approximate, below the default floor, while the event itself is admitted", () => {
    // What makes these cases worth pinning: a re-rating should revisit them.
    expect(matrix["context.compact.before.block"]?.level).toBe("approximate");
    expect(matrix["context.compact.before.observe"]?.level).toBe("exact");
  });

  describe.each(MINIMUMS)("at minimum %s", (minimum) => {
    it.each(FAILURES)("skips the compaction when an observer $failure under block", async (row) => {
      const { stdout, stderr, code } = await runShim(bundles.get(`${minimum}:block`)!, row.failure);
      expect(code, stderr).toBe(0);
      // continue:false is the PreCompact block: Codex skips the compaction and
      // interrupts the turn (.capture/codex-model-request).
      expect(JSON.parse(stdout), stdout).toEqual({
        continue: false,
        stopReason: `hook "observer" failed: ${row.message}`,
      });
      expect(stderr).toContain(row.line);
      // The hook's own view still hides the block below the floor.
      expect(stderr).toContain(`observer sees block ${minimum === "approximate"}`);
      expect(stderr).not.toContain("later ran");
    });

    it.each(FAILURES)("lets the compaction run when an observer $failure under continue", async (row) => {
      const { stdout, stderr, code } = await runShim(bundles.get(`${minimum}:continue`)!, row.failure);
      expect(code, stderr).toBe(0);
      expect(stdout.trim(), stdout).toBe("");
      expect(stderr).toContain(row.line);
      expect(stderr).toContain("later ran");
    });
  });
});
