// .capture/opencode-v2-routes/routes-audit.mjs rewrites the probe plugin's
// control file (route-control.json) before each scenario. It writes through
// the run's held-file writer (run-files.mjs, writeOutput), not by pathname, so
// a file someone swapped in at that name is refused and left as it is, before
// anything is written, not only reported by the exit check.
//
// The run is started in this test's own process (its own worker), with no exit
// verification; no harness starts: the audit's API fails at once, so each
// scenario writes its control and ends with an error.
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { startRun, writeOutput } from "../.capture/opencode-v2/run-files.mjs";
import { auditRoutes } from "../.capture/opencode-v2-routes/routes-audit.mjs";

const made = [];
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

describe("the routes audit's control file", () => {
  it("refuses to write through a control file someone swapped in, and leaves its bytes", async () => {
    const root = mkdtempSync(join(tmpdir(), "hkn-route-control-"));
    made.push(root);
    startRun(root, "route-assert", { verifyAtExit: false });
    // The drive creates the control file through the run's writer (drive.mjs).
    writeOutput(root, "route-control.json", "{}");
    const control = join(root, "route-control.json");
    // Someone else's file takes the name: the run's is renamed aside, so the
    // new file has another identity.
    renameSync(control, join(root, "route-control.json.aside"));
    writeFileSync(control, "the caller's\n");
    const outcomes = await auditRoutes({
      api: async () => {
        throw new Error("no server in this test");
      },
      wait: async () => undefined,
      records: async () => [],
      model: { setMode: () => {}, requests: [] },
      project: root,
      effect: "route-assert",
      writeControl: (data) => writeOutput(root, "route-control.json", data),
    });
    expect(readFileSync(control, "utf8"), "the swapped-in file").toBe("the caller's\n");
    expect(outcomes.length).toBeGreaterThan(0);
    for (const outcome of outcomes) {
      expect(outcome.error, outcome.name).toMatch(
        /Refusing to write route-control\.json .*no longer the file this run created/,
      );
    }
  });
});
