import { describe, expect, it } from "vitest";

import { opencodeV2CapabilityProfiles } from "@hooknostic/adapter-opencode";

import { runInspect } from "./inspect.js";
import { defaultAdapterRegistry } from "./registry.js";

async function inspect(options: { target: string; field?: string; version?: string; json?: boolean }) {
  const out: string[] = [];
  const code = await runInspect({
    ...options,
    registry: defaultAdapterRegistry(),
    io: { stdout: (line) => out.push(line), stderr: (line) => out.push(line) },
  });
  expect(code, out.join("\n")).toBe(0);
  return out.join("\n");
}

const [early, , late] = opencodeV2CapabilityProfiles.map((profile) => profile.range) as [string, string, string];

// ADR-0049 decision 7: inspect prints each model rating with its rationale and
// the native events that fill it, which is what dispatch accepts a named one from.
describe("inspect for the reported model", () => {
  it("prints OpenCode 2.x's sources per range, with the request-kind note", async () => {
    const field = "model.request.before.model.id";
    const before = await inspect({ target: "opencode", version: early, field });
    expect(before).toMatch(/^exact\s+model\.request\.before\.model\.id$/m);
    expect(before).toContain("from native events: context, title, generate, compaction");
    expect(before).toMatch(/a title, generate or compaction request may report one other than the agent's/);
    const after = await inspect({ target: "opencode", version: late, field });
    expect(after).toMatch(/from native events: context$/m);
    expect(after).toMatch(/title, generate or compaction callback dispatches carries none on this range/);
    expect(await inspect({ target: "opencode", version: late, field: "context.compact.after.model.id" })).toMatch(
      /^unsupported\s+context\.compact\.after\.model\.id$/m,
    );
  });

  it("lists the sources in the JSON report, and only on rated fields", async () => {
    const report = JSON.parse(await inspect({ target: "opencode", version: late, json: true })) as {
      fields: { field: string; level: string; sources?: string[] }[];
    };
    const row = (field: string) => report.fields.find((entry) => entry.field === field)!;
    expect(row("model.request.before.model.id").sources).toEqual(["context"]);
    expect(row("model.request.before.model.provider").sources).toEqual(["context"]);
    expect(row("context.compact.before.model.id")).toEqual({
      field: "context.compact.before.model.id",
      level: "unsupported",
    });
    expect(row("tool.before.tool.cwd").sources).toBeUndefined();
  });
});
