import { describe, expect, it } from "vitest";

import type { HarnessAdapter } from "./adapter.js";

// Core reads `launcherServers` (HN105) only from `projectComponents`, the
// callback that sees MCP servers. `projectIntegration` places hook artifacts
// and is never handed a server, so its type must not offer the field: a list
// returned there would be silently ignored. Checked by `tsc` (`pnpm build`).
describe("project integration contract", () => {
  it("lets only projectComponents report launcher servers", () => {
    const hooksOnly: NonNullable<HarnessAdapter["projectIntegration"]> = () => ({
      files: [],
      entries: [],
      guidance: [],
      // @ts-expect-error launcher servers belong to projectComponents, which core reads
      launcherServers: [{ name: "tools" }],
    });
    expect(hooksOnly([], ".", "hooknostic.config.ts").entries).toEqual([]);
  });
});
