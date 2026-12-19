import { describe, expect, it } from "vitest";

import { runInspect } from "./inspect.js";
import { defaultAdapterRegistry } from "./registry.js";

async function inspect(options: { field?: string; version?: string; json?: boolean }) {
  const out: string[] = [];
  const code = await runInspect({
    target: "codex",
    ...options,
    registry: defaultAdapterRegistry(),
    io: { stdout: (line) => out.push(line), stderr: (line) => out.push(line) },
  });
  expect(code, out.join("\n")).toBe(0);
  return out.join("\n");
}

// ADR-0045, 2026-12-15: Codex's tool.cwd rating assumes no app-server client
// registers a dynamic tool whose flattened name is Bash. A hook author reads
// that where the rating is printed, not only in the ADR.
const ASSUMPTION = /ASSUMES no codex app-server client registers a dynamic tool whose flattened name is Bash/;

describe("inspect for Codex tool.cwd", () => {
  it.each(["0.175.0", "0.177.4"])("prints the dynamic-Bash assumption with the %s rating", async (version) => {
    for (const field of ["tool.before.tool.cwd", "tool.after.tool.cwd"]) {
      const text = await inspect({ version, field });
      expect(text).toMatch(new RegExp(`^exact\\s+${field.replaceAll(".", "\\.")}$`, "m"));
      expect(text, field).toMatch(ASSUMPTION);
    }
  });

  it("says so in the tool.cwd source line too", async () => {
    expect(await inspect({ version: "0.177.4" })).toMatch(
      /tool\.cwd source[\s\S]*Assumes no codex app-server client registers a dynamic tool whose flattened name is Bash/,
    );
  });
});
