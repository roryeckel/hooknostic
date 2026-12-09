import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { ALL_CAPABILITY_IDS } from "../packages/sdk/src/capabilities.js";
import { ALL_EVENT_FIELD_IDS } from "../packages/sdk/src/fields.js";
import { SCENARIOS } from "../packages/testkit/src/scenarios.js";
import {
  auditCapabilityEvidence,
  driveSkips,
  fixtureProvenance,
  renderMarkdown,
} from "./audit-capability-evidence.mjs";
import {
  OPENCODE_V2_ASSERTIONS,
  OPENCODE_V2_SUITE,
  SCENARIO_ASSERTIONS,
  SCENARIO_LANES,
  SCENARIO_SUITE,
} from "./capability-evidence-drives.mjs";
import { harnessLanes } from "./harness-lanes.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const EVENTS = ["tool.before", "permission.request"];

const record = (version, method, artifact) => ({ version, date: "2026-12-08", method, artifact, what: "a probe" });

/**
 * One lane, "alpha", whose profile rates `matrix`; "beta" rates the same with
 * no records. Every scenario is driven on both unless `skips` says otherwise.
 */
function audit({
  matrix,
  fields,
  records = [],
  scenarios,
  assertions,
  skips = {},
  range = ">=1 <2",
  names = {},
  payloads = [],
}) {
  const profile = (validatedOn) => ({
    range,
    matrix,
    ...(fields ? { fields } : {}),
    source: { date: "2026-12-08", validatedOn },
  });
  const family = (lane, validatedOn) => ({
    lane,
    adapterId: lane,
    displayName: lane,
    referenceVersion: "1.0.0",
    playbackVersions: ["1.0.0"],
    profiles: [profile(validatedOn)],
  });
  const report = auditCapabilityEvidence({
    families: [family("alpha", records), family("beta", [])],
    scenarios,
    scenarioLanes: ["alpha", "beta"],
    scenarioAssertions: assertions,
    suiteTests: [],
    suiteSources: {},
    driveSkips: new Map(
      scenarios.map((scenario) => [
        scenario.id,
        { text: skips[scenario.id]?.toString() ?? "() => false", evaluate: skips[scenario.id] ?? (() => false) },
      ]),
    ),
    events: EVENTS,
    artifacts: {
      exists: (artifact) => artifact !== ".capture/gone",
      names: (artifact) => new Set(names[artifact] ?? []),
    },
    fixtures: {
      payloads: (artifact, event, fieldPath) =>
        payloads.filter(
          (payload) =>
            payload.artifact === artifact &&
            payload.event === event &&
            (fieldPath === undefined || payload.fields?.includes(fieldPath)),
        ),
    },
  });
  const row = (lane, id) =>
    report.families
      .find((family) => family.lane === lane)
      .profiles[0][fields && Object.hasOwn(fields, id) ? "fields" : "capabilities"].find((entry) => entry.id === id);
  return { report, row };
}

const effect = (...cells) => cells.map((cell) => ({ cell, kind: "effect" }));
const scenario = (id, covers, extra = {}) => ({ id, title: id, covers, driver: "loopback", ...extra });

describe("the capability evidence audit", () => {
  it("reports a cell whose only scenario is inconclusive on its harness as unevidenced", () => {
    const { row } = audit({
      matrix: { "tool.before.requestApproval": { level: "exact" } },
      scenarios: [
        scenario("approval", ["tool.before.requestApproval"], { inconclusiveByHarness: { alpha: "no driver" } }),
      ],
      assertions: { approval: { default: effect("tool.before.requestApproval") } },
    });
    expect(row("alpha", "tool.before.requestApproval")).toMatchObject({
      verdict: "unevidenced",
      drives: [{ id: "approval", status: "inconclusive", reason: "no driver" }],
    });
    // The same drive decides it where it is not declared inconclusive.
    expect(row("beta", "tool.before.requestApproval")).toMatchObject({ verdict: "evidenced", basis: "drive" });
  });

  it("reports a cell its scenario covers but its drive never asserts as unevidenced", () => {
    const { row, report } = audit({
      matrix: {
        "permission.request.block": { level: "exact" },
        "permission.request.context.add": { level: "exact" },
      },
      scenarios: [scenario("permission", ["permission.request.block", "permission.request.context.add"])],
      assertions: { permission: { default: effect("permission.request.block") } },
    });
    expect(row("alpha", "permission.request.block")).toMatchObject({ verdict: "evidenced", basis: "drive" });
    expect(row("alpha", "permission.request.context.add")).toMatchObject({
      verdict: "unevidenced",
      drives: [{ status: "not-asserted" }],
    });
    expect(report.findings.coveredNotAsserted).toEqual([
      { scenario: "permission", cells: ["permission.request.context.add"] },
    ]);
  });

  it("does not count a drive whose own skip predicate leaves the lane out", () => {
    const { row } = audit({
      matrix: { "tool.before.block": { level: "exact" } },
      scenarios: [scenario("block", ["tool.before.block"])],
      assertions: { block: { default: effect("tool.before.block") } },
      skips: { block: (adapter) => adapter.id === "alpha" },
    });
    expect(row("alpha", "tool.before.block")).toMatchObject({
      verdict: "unevidenced",
      drives: [{ status: "not-driven" }],
    });
    expect(row("beta", "tool.before.block")).toMatchObject({ verdict: "evidenced" });
  });

  it("does not count a drive for a profile outside the builds playback runs", () => {
    const { row } = audit({
      range: ">=0.1 <1",
      matrix: { "tool.before.block": { level: "exact" } },
      scenarios: [scenario("block", ["tool.before.block"])],
      assertions: { block: { default: effect("tool.before.block") } },
    });
    expect(row("alpha", "tool.before.block")).toMatchObject({
      verdict: "unevidenced",
      drives: [{ status: "not-this-profile" }],
    });
  });

  it("follows a lane's own assertions, and counts a partial or inverted one as no evidence", () => {
    const { row } = audit({
      matrix: { "tool.before.block": { level: "exact" } },
      scenarios: [scenario("block", ["tool.before.block"])],
      assertions: {
        block: {
          default: effect("tool.before.block"),
          lanes: {
            alpha: [{ cell: "tool.before.block", kind: "partial" }],
            beta: [{ cell: "tool.before.block", kind: "inverted" }],
          },
        },
      },
    });
    expect(row("alpha", "tool.before.block")).toMatchObject({ verdict: "weak", drives: [{ status: "partial" }] });
    expect(row("beta", "tool.before.block")).toMatchObject({
      verdict: "unevidenced",
      drives: [{ status: "inverted" }],
    });
  });

  it("counts a record of an observation whose harness-specific artifact names the cell, and nothing else", () => {
    const { row } = audit({
      matrix: {
        "tool.before.block": { level: "exact" },
        "tool.before.requestApproval": { level: "exact" },
        "permission.request.block": { level: "exact" },
      },
      records: [
        record("1.0.0", "live-probe", ".capture/alpha-output"),
        // Another harness's capture, naming a cell: no link.
        record("1.0.0", "live-probe", ".capture/beta/README.md"),
        record("1.0.0", "doc-derived", ".capture/alpha-docs"),
      ],
      names: {
        ".capture/alpha-output": ["tool.before.block"],
        ".capture/beta/README.md": ["tool.before.requestApproval"],
        ".capture/alpha-docs": ["permission.request.block"],
      },
      scenarios: [],
      assertions: {},
    });
    expect(row("alpha", "tool.before.block")).toMatchObject({ verdict: "evidenced", basis: "record" });
    expect(row("alpha", "tool.before.requestApproval")).toMatchObject({ verdict: "unevidenced", records: [] });
    expect(row("alpha", "permission.request.block")).toMatchObject({ verdict: "weak", records: [{ counts: false }] });
  });

  it("counts a fixture payload only for an observe cell or field, and only when its README calls it captured", () => {
    const { row } = audit({
      matrix: {
        "tool.before.observe": { level: "exact" },
        "tool.before.block": { level: "exact" },
        "permission.request.observe": { level: "exact" },
      },
      fields: { "tool.before.correlation.toolCallId": { level: "exact" } },
      records: [record("1.0.0", "captured", "fixtures/alpha/1.0")],
      payloads: [
        {
          artifact: "fixtures/alpha/1.0",
          event: "tool.before",
          fixture: "tool-before",
          provenance: "captured",
          fields: ["correlation.toolCallId"],
        },
        {
          artifact: "fixtures/alpha/1.0",
          event: "permission.request",
          fixture: "permission-request",
          provenance: "doc-derived",
        },
      ],
      scenarios: [],
      assertions: {},
    });
    expect(row("alpha", "tool.before.observe")).toMatchObject({ verdict: "evidenced", basis: "payload" });
    expect(row("alpha", "tool.before.correlation.toolCallId")).toMatchObject({
      verdict: "evidenced",
      basis: "payload",
    });
    // A payload proves the event fires, not that a block is honoured.
    expect(row("alpha", "tool.before.block")).toMatchObject({ verdict: "unevidenced", records: [] });
    expect(row("alpha", "permission.request.observe")).toMatchObject({ verdict: "weak" });
  });

  it("resolves a rating's declared evidence by record id, and says why one does not count", () => {
    const { row } = audit({
      matrix: {
        "tool.before.block": { level: "exact", evidence: [{ record: "probe-1" }] },
        "tool.before.requestApproval": { level: "exact", evidence: [{ record: "probe-2" }] },
        "tool.before.context.add": { level: "exact", evidence: [{ record: "playback-1" }] },
        "tool.before.input.replace": { level: "exact", evidence: [{ record: "twice" }] },
        "permission.request.block": { level: "exact", evidence: [{ scenario: "permission" }] },
      },
      records: [
        { ...record("1.0.0", "live-probe", ".capture/alpha-probe"), id: "probe-1" },
        // The same session's other record: not what the rating cites.
        record("1.0.0", "doc-derived", ".capture/alpha-probe"),
        { ...record("2.0.0", "live-probe", ".capture/alpha-probe"), id: "probe-2" },
        { ...record("1.0.0", "live-probe", ".capture/harness-playback"), id: "playback-1" },
        { ...record("1.0.0", "live-probe", ".capture/alpha-probe"), id: "twice" },
        { ...record("1.0.0", "live-probe", ".capture/alpha-other"), id: "twice" },
      ],
      scenarios: [
        scenario("permission", ["permission.request.block"], { inconclusiveByHarness: { alpha: "no driver" } }),
      ],
      assertions: { permission: { default: effect("permission.request.block") } },
    });
    expect(row("alpha", "tool.before.block")).toMatchObject({ verdict: "evidenced", basis: "declared" });
    expect(row("alpha", "tool.before.requestApproval").declared).toEqual([
      expect.objectContaining({ counts: false, problem: "2.0.0 is outside >=1 <2" }),
    ]);
    expect(row("alpha", "tool.before.context.add").declared).toEqual([
      expect.objectContaining({ counts: false, problem: expect.stringContaining("cited by its scenario") }),
    ]);
    expect(row("alpha", "tool.before.input.replace").declared).toEqual([
      expect.objectContaining({ counts: false, problem: "2 records share that id" }),
    ]);
    expect(row("alpha", "permission.request.block").declared).toEqual([
      expect.objectContaining({ counts: false, problem: expect.stringContaining("inconclusive") }),
    ]);
  });

  it("renders every rating short of evidenced", () => {
    const { report } = audit({
      matrix: { "tool.before.requestApproval": { level: "exact" } },
      scenarios: [
        scenario("approval", ["tool.before.requestApproval"], { inconclusiveByHarness: { alpha: "no driver" } }),
      ],
      assertions: { approval: { default: effect("tool.before.requestApproval") } },
    });
    const markdown = renderMarkdown(report);
    expect(markdown).toContain("### alpha `>=1 <2`");
    expect(markdown).toMatch(
      /\| `tool\.before\.requestApproval` \| capability \| exact \| scenario `approval`: inconclusive \(no driver\) \|/,
    );
    expect(markdown).not.toContain("### beta");
  });
});

describe("fixtureProvenance", () => {
  it("takes the first provenance word of the row naming the fixture", () => {
    const readme = [
      "| Fixture | Source |",
      "| --- | --- |",
      "| session-start, pre-tool-bash, stop | **captured** 2.1.238 |",
      "| permission-request | doc-derived (R2) - PermissionRequest hooks do not fire in headless capture |",
      "| pre-tool-exec-command | **constructed** (2026-08-30): tool args from the router log, envelope schema-derived |",
      "| `tool-call-bash`, `tool-result-bash` | captured | bash |",
    ].join("\n");
    expect(fixtureProvenance(readme, "pre-tool-bash")).toBe("captured");
    expect(fixtureProvenance(readme, "permission-request")).toBe("doc-derived");
    expect(fixtureProvenance(readme, "pre-tool-exec-command")).toBe("constructed");
    expect(fixtureProvenance(readme, "tool-result-bash")).toBe("captured");
    expect(fixtureProvenance(readme, "pre-tool")).toBe("unread");
  });
});

describe("driveSkips", () => {
  it("reads each drive's skip predicate and evaluates it per lane", async () => {
    const skips = await driveSkips(`
      scenarioDrive("always", async () => {});
      scenarioDrive("claude-only", async () => {}, () => adapter?.id !== "claude" || cellLevel("tool.error.context.add") === undefined);
      scenarioDrive("typed", async () => {}, () => adapter!.id === "codex" || !ptyApprovable());
    `);
    const level = (rated) => (cell) => (rated.includes(cell) ? "exact" : undefined);
    expect(skips.get("always").evaluate({ id: "codex" }, level([]))).toBe(false);
    expect(skips.get("claude-only").evaluate({ id: "claude" }, level(["tool.error.context.add"]))).toBe(false);
    expect(skips.get("claude-only").evaluate({ id: "claude" }, level([]))).toBe(true);
    expect(skips.get("claude-only").evaluate({ id: "pi" }, level(["tool.error.context.add"]))).toBe(true);
    expect(skips.get("typed").evaluate({ id: "codex" }, level([]))).toBe(true);
    expect(skips.get("typed").evaluate({ id: "pi" }, level([]))).toBe(false);
  });
});

describe("the drive table", () => {
  const lanes = Object.keys(harnessLanes);

  it("has one entry per registry scenario, naming registered cells and known lanes", () => {
    expect(Object.keys(SCENARIO_ASSERTIONS).sort()).toEqual(SCENARIOS.map((scenario) => scenario.id).sort());
    const capabilities = new Set(ALL_CAPABILITY_IDS);
    for (const [id, entry] of Object.entries(SCENARIO_ASSERTIONS)) {
      for (const lane of Object.keys(entry.lanes ?? {})) expect(lanes, `${id} lane`).toContain(lane);
      for (const { cell, kind } of [entry.default, ...Object.values(entry.lanes ?? {})].flat()) {
        expect(capabilities.has(cell), `${id}: ${cell}`).toBe(true);
        expect(["effect", "partial", "inverted"]).toContain(kind);
      }
      for (const field of entry.fields ?? []) expect(ALL_EVENT_FIELD_IDS, `${id}: ${field}`).toContain(field);
    }
    for (const lane of SCENARIO_LANES) expect(lanes).toContain(lane);
  });

  it("names tests the OpenCode v2 suite still has", () => {
    const source = readFileSync(join(ROOT, OPENCODE_V2_SUITE), "utf8");
    for (const test of OPENCODE_V2_ASSERTIONS) {
      expect(source, test.test).toContain(JSON.stringify(test.test));
      for (const { cell } of test.asserts) expect(ALL_CAPABILITY_IDS, `${test.test}: ${cell}`).toContain(cell);
    }
  });

  it("finds a drive and an evaluable skip predicate for every scenario on every lane", async () => {
    const skips = await driveSkips(readFileSync(join(ROOT, SCENARIO_SUITE), "utf8"));
    expect([...skips.keys()].sort()).toEqual(SCENARIOS.map((scenario) => scenario.id).sort());
    for (const [id, skip] of skips) {
      for (const lane of SCENARIO_LANES) {
        expect(() => skip.evaluate({ id: lane.replace(/-v1$/, "") }, () => "exact"), `${id} on ${lane}`).not.toThrow();
      }
    }
  });
});

describe("audit-capability-evidence.mjs", () => {
  it("reports on this checkout, writes both reports, and exits 0 whatever it finds", () => {
    const dir = mkdtempSync(join(tmpdir(), "hooknostic-evidence-audit-"));
    try {
      const json = join(dir, "report.json");
      const markdown = join(dir, "report.md");
      const result = spawnSync(
        process.execPath,
        [
          "--experimental-strip-types",
          join(ROOT, "scripts/audit-capability-evidence.mjs"),
          "--json",
          json,
          "--markdown",
          markdown,
        ],
        { cwd: ROOT, encoding: "utf8", timeout: 120_000 },
      );
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toMatch(/^all: capabilities \d+\/\d+ evidenced/m);
      const report = JSON.parse(readFileSync(json, "utf8"));
      expect(report.schemaVersion).toBe(1);
      expect(report.families.map((family) => family.lane)).toEqual(Object.keys(harnessLanes));
      const { capabilities } = report.summary;
      expect(capabilities.evidenced + capabilities.weak + capabilities.unevidenced).toBe(capabilities.rated);
      expect(readFileSync(markdown, "utf8")).toMatch(/^# Capability evidence audit/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 150_000);
});
