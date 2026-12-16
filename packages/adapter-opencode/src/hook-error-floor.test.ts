// onHookError "block" blocks a handler that throws or times out wherever the
// target can block the event, a block rated below compatibility.minimum
// included (ADR-0039, 2026-12-15 amendment). OpenCode 1.x rates
// permission.request.block approximate (a reply through the server API), so
// under the default floor a throwing permission.request hook used to leave the
// ask pending instead of denying it. Pinned through the bundled plugin module,
// with the target's real ratings and the captured permission.asked bus event,
// as `build` assembles it.
//
// permission.request.observe is emulated here, so at minimum "exact" only a
// warning-only build (onBelowMinimum: "warn") admits the hook; the runtime
// half is the same.
import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { bundleRuntime, dispatcherRuntimePolicy, levelsFromMatrix } from "@hooknostic/core";
import { DEFAULT_RUNTIME } from "@hooknostic/sdk";

import { opencodeHarness } from "./harness.js";
import { opencodeV1Adapter } from "./index.js";

const PACKAGES = resolve(fileURLToPath(new URL(".", import.meta.url)), "../..");
const REPO = resolve(PACKAGES, "..");
const ALIAS = {
  "@hooknostic/sdk": join(PACKAGES, "sdk/src/index.ts"),
  "@hooknostic/runtime": join(PACKAGES, "runtime/src/index.ts"),
  "@hooknostic/adapter-opencode/shim": join(PACKAGES, "adapter-opencode/src/shim.ts"),
};

/** The failure the observer acts out, set before each delivery. */
const FAILURE_KEY = "__hooknosticFloorFailureV1";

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
  { failure: "throws", line: "hooknostic error [observer]: observer exploded" },
  { failure: "times out", line: "hooknostic timeout [observer]: timed out after 50ms" },
] as const;

const adapter = opencodeV1Adapter();
const target = {
  id: "opencode",
  version: opencodeHarness.recommendedRange,
  delivery: "project" as const,
  output: ".",
};
const matrix = adapter.capabilities(target).matrix ?? {};
const native = JSON.parse(readFileSync(join(REPO, "fixtures/opencode/1.18/permission-asked.input.json"), "utf8")) as {
  directory: string;
  input: { event: { properties: { id: string; sessionID: string } } };
};
const cleanup: string[] = [];
const modules = new Map<string, string>();

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "hooknostic-opencode-floor-"));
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

type Callback = (input: unknown, output: unknown) => Promise<void>;

/** Load the plugin as OpenCode does, deliver the ask on the event bus, and collect the replies and reports. */
async function deliver(module: string, failure: string) {
  (globalThis as Record<string, unknown>)[FAILURE_KEY] = failure;
  const replies: unknown[] = [];
  const client = {
    postSessionIdPermissionsPermissionId(options: unknown) {
      replies.push(options);
      return Promise.resolve({ data: true });
    },
  };
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const loaded = (await import(/* @vite-ignore */ pathToFileURL(module).href)) as {
      default: (input: unknown) => Promise<Record<string, Callback | undefined>>;
    };
    const hooks = await loaded.default({ directory: native.directory, worktree: native.directory, client });
    try {
      await hooks["event"]!(structuredClone(native.input), undefined);
    } finally {
      await (hooks["dispose"] as (() => Promise<void>) | undefined)?.();
    }
    return { replies, written: error.mock.calls.map((call) => call.map(String).join(" ")).join("\n") };
  } finally {
    error.mockRestore();
  }
}

describe("OpenCode 1.x permission.request under onHookError with the block below the floor", () => {
  it("is rated approximate, below the default floor", () => {
    // What makes these cases worth pinning: a re-rating should revisit them.
    expect(matrix["permission.request.block"]?.level).toBe("approximate");
  });

  describe.each(MINIMUMS)("at minimum %s", (minimum) => {
    it.each(FAILURES)("rejects the ask when an observer $failure under block", async (row) => {
      const { replies, written } = await deliver(modules.get(`${minimum}:block`)!, row.failure);
      const { id, sessionID } = native.input.event.properties;
      expect(replies).toEqual([{ path: { id: sessionID, permissionID: id }, body: { response: "reject" } }]);
      expect(written).toContain(row.line);
      // The hook's own view still hides the block below the floor.
      expect(written).toContain(`observer sees block ${minimum === "approximate"}`);
      expect(written).not.toContain("later ran");
      expect(written).not.toMatch(/^hooknostic internal/m);
    });

    it.each(FAILURES)("leaves the ask to the user when an observer $failure under continue", async (row) => {
      const { replies, written } = await deliver(modules.get(`${minimum}:continue`)!, row.failure);
      expect(replies).toEqual([]);
      expect(written).toContain(row.line);
      expect(written).toContain("later ran");
    });
  });
});
