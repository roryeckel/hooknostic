// onHookError "block" blocks a handler that throws or times out wherever the
// target can block the event, a block rated below compatibility.minimum
// included (ADR-0039, 2026-12-15 amendment). OpenCode 2.x rates
// permission.request.block approximate. Its permission.request.observe is
// approximate too, so the build admits such a hook only at minimum
// "approximate", where the block was already visible, or in a warning-only
// build (onBelowMinimum: "warn"), where the floor hid it and a throwing hook
// left the ask to the host instead of denying it. Pinned through the bundled
// plugin module, with the target's real ratings and the captured permission
// evaluation, as `build` assembles it.
import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { bundleRuntime, dispatcherRuntimePolicy, levelsFromMatrix } from "@hooknostic/core";
import { DEFAULT_RUNTIME } from "@hooknostic/sdk";

import { opencodeAdapter } from "../index.js";
import { opencodeV2Harness } from "./harness.js";

const PACKAGES = resolve(fileURLToPath(new URL(".", import.meta.url)), "../../..");
const REPO = resolve(PACKAGES, "..");
const ALIAS = {
  "@hooknostic/sdk": join(PACKAGES, "sdk/src/index.ts"),
  "@hooknostic/runtime": join(PACKAGES, "runtime/src/index.ts"),
  "@hooknostic/adapter-opencode/shim": join(PACKAGES, "adapter-opencode/src/shim.ts"),
};

/** The failure the observer acts out, set before each delivery. */
const FAILURE_KEY = "__hooknosticFloorFailureV2";

/** An observer that declares nothing and fails as the test says, and a hook after it. */
const PLUGIN = `
import { definePlugin, hook } from "@hooknostic/sdk";
export default definePlugin({ name: "floor", hooks: [
  hook("permission.request", { id: "observer", timeoutMs: 50, run(_event, ctx) {
    console.error("observer sees block " + ctx.capabilities.has("permission.request.block"));
    if (globalThis[${JSON.stringify(FAILURE_KEY)}] === "throws") throw new Error("observer exploded");
    // Settles inside the abort, with no await in between: still a timeout.
    return new Promise((resolve) => ctx.signal.addEventListener("abort", () => resolve()));
  } }),
  hook("permission.request", { id: "later", async run() { console.error("later ran"); } }),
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

const target = {
  id: "opencode",
  version: opencodeV2Harness.recommendedRange,
  delivery: "project" as const,
  output: ".",
};
const adapter = opencodeAdapter().resolveTarget!(target).adapter!;
const matrix = adapter.capabilities(target).matrix ?? {};
const native = JSON.parse(readFileSync(join(REPO, "fixtures/opencode/2.0/permission-ask.input.json"), "utf8")) as {
  hook: string;
  directory: string;
  event: Record<string, unknown>;
};
const cleanup: string[] = [];
const modules = new Map<string, string>();

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "hooknostic-opencode-v2-floor-"));
  cleanup.push(dir);
  const entry = join(dir, "hooks.ts");
  await writeFile(entry, PLUGIN, "utf8");
  for (const minimum of MINIMUMS) {
    for (const onHookError of POLICIES) {
      // What build passes the adapter's shim entry (packages/core/src/build.ts).
      const bundle = await bundleRuntime({
        source: adapter.shimEntry!({
          targetId: "opencode",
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
      modules.set(`${minimum}:${onHookError}`, path);
    }
  }
}, 120_000);

afterAll(async () => {
  delete (globalThis as Record<string, unknown>)[FAILURE_KEY];
  await Promise.all(cleanup.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

type Callback = (event: Record<string, unknown>) => Promise<void>;

/** Set the plugin up as OpenCode does, hand it the evaluation, and collect what it left there and reported. */
async function deliver(module: string, failure: string) {
  (globalThis as Record<string, unknown>)[FAILURE_KEY] = failure;
  const callbacks = new Map<string, Callback>();
  const domain = (name: string) => ({
    async hook(hookName: string, callback: Callback) {
      callbacks.set(`${name}:${hookName}`, callback);
      return { dispose: async () => {} };
    },
  });
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const loaded = (await import(/* @vite-ignore */ pathToFileURL(module).href)) as {
      default: { setup(ctx: unknown): Promise<() => Promise<void>> };
    };
    const dispose = await loaded.default.setup({
      location: { directory: native.directory },
      session: domain("session"),
      tool: domain("tool"),
      permission: domain("permission"),
      event: { async *subscribe() {} },
    });
    const evaluation = structuredClone(native.event);
    try {
      await callbacks.get(`permission:${native.hook}`)!(evaluation);
    } finally {
      await dispose();
    }
    return { evaluation, written: error.mock.calls.map((call) => call.map(String).join(" ")).join("\n") };
  } finally {
    error.mockRestore();
  }
}

describe("OpenCode 2.x permission.request under onHookError with the block below the floor", () => {
  it("is rated approximate, below the default floor", () => {
    // What makes these cases worth pinning: a re-rating should revisit them.
    expect(matrix["permission.request.block"]?.level).toBe("approximate");
    expect(native.event["effect"]).toBe("ask");
  });

  describe.each(MINIMUMS)("at minimum %s", (minimum) => {
    it.each(FAILURES)("denies the ask when an observer $failure under block", async (row) => {
      const { evaluation, written } = await deliver(modules.get(`${minimum}:block`)!, row.failure);
      expect(evaluation).toMatchObject({ effect: "deny", message: `hook "observer" failed: ${row.message}` });
      expect(written).toContain(row.line);
      // The hook's own view still hides the block below the floor.
      expect(written).toContain(`observer sees block ${minimum === "approximate"}`);
      expect(written).not.toContain("later ran");
      expect(written).not.toMatch(/^hooknostic internal/m);
    });

    it.each(FAILURES)("leaves the ask to the host when an observer $failure under continue", async (row) => {
      const { evaluation, written } = await deliver(modules.get(`${minimum}:continue`)!, row.failure);
      expect(evaluation).toEqual(native.event);
      expect(written).toContain(row.line);
      expect(written).toContain("later ran");
    });
  });
});
