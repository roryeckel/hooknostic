import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  CODEX_MODEL_REQUEST_NO_TOOL_CWD_RANGE,
  CODEX_MODEL_REQUEST_RANGE,
} from "../packages/adapter-codex/src/profile.js";
import { ALL_CAPABILITY_IDS } from "../packages/sdk/src/capabilities.js";
import { ALL_EVENT_FIELD_IDS } from "../packages/sdk/src/fields.js";
import { assertCapabilityEvidence } from "../packages/testkit/src/capability-evidence.js";
import { makeFakeAdapter } from "../packages/testkit/src/fake-adapter.js";
import { isPlaybackArtifact } from "../packages/testkit/src/playback-records.js";
import { SCENARIOS } from "../packages/testkit/src/scenarios.js";
import {
  auditCapabilityEvidence,
  driveSkips,
  explainImportFailure,
  fixtureProvenance,
  renderMarkdown,
} from "./audit-capability-evidence.mjs";
import {
  OPENCODE_V2_ASSERTIONS,
  OPENCODE_V2_SUITE,
  SCENARIO_ASSERTIONS,
  SCENARIO_LANES,
  SCENARIO_SUITE,
  SCENARIO_SUITE_TESTS,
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
    expect(row("beta", "tool.before.requestApproval")).toMatchObject({
      verdict: "evidenced",
      basis: "declared-drive",
      drives: [{ status: "decisive", declared: true }],
    });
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
    expect(row("alpha", "permission.request.block")).toMatchObject({ verdict: "evidenced", basis: "declared-drive" });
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

  /** One lane with a profile per build line, playback running a build in each, and one scenario and suite test. */
  function twoProfiles({ skip, suiteTests = [] }) {
    const profile = (range, matrix) => ({ range, matrix, source: { date: "2026-12-08", validatedOn: [] } });
    const report = auditCapabilityEvidence({
      families: [
        {
          lane: "alpha",
          adapterId: "alpha",
          displayName: "alpha",
          referenceVersion: "1.0.0",
          playbackVersions: ["1.0.0", "2.0.0"],
          profiles: [
            profile(">=1 <2", { "tool.before.observe": { level: "exact" } }),
            profile(">=2 <3", {
              "tool.before.observe": { level: "exact" },
              "tool.before.block": { level: "exact" },
            }),
          ],
        },
      ],
      scenarios: [scenario("block", ["tool.before.block"])],
      scenarioLanes: ["alpha"],
      scenarioAssertions: { block: { default: effect("tool.before.block") } },
      suiteTests: suiteTests.map((test) => ({ lane: "alpha", suite: "suite.test.ts", ...test })),
      suiteSources: { "suite.test.ts": suiteTests.map((test) => JSON.stringify(test.test)).join("\n") },
      driveSkips: new Map([["block", { text: skip.toString(), evaluate: skip }]]),
      events: EVENTS,
      artifacts: { exists: () => true, names: () => new Set() },
      fixtures: { payloads: () => [] },
    });
    return (range, id) =>
      report.families[0].profiles.find((entry) => entry.range === range).capabilities.find((row) => row.id === id);
  }

  it("evaluates a drive's skip predicate at the reference build's profile, as the suite's cellLevel does", () => {
    // The reference build's profile rates no tool.before.block, so playback
    // skips the drive on every build, the newer profile's included.
    const row = twoProfiles({ skip: (_adapter, cellLevel) => cellLevel("tool.before.block") === undefined });
    expect(row(">=2 <3", "tool.before.block")).toMatchObject({
      verdict: "unevidenced",
      drives: [{ id: "block", status: "not-driven" }],
    });
  });

  it("counts a suite test only for a profile holding a build it runs for", () => {
    const row = twoProfiles({
      skip: () => true,
      suiteTests: [{ test: "observes from 2", versions: ">=2 <3", asserts: effect("tool.before.observe") }],
    });
    expect(row(">=1 <2", "tool.before.observe")).toMatchObject({
      verdict: "unevidenced",
      drives: [{ id: "observes from 2", status: "not-this-profile" }],
    });
    expect(row(">=2 <3", "tool.before.observe")).toMatchObject({
      verdict: "evidenced",
      basis: "declared-drive",
      drives: [{ id: "observes from 2", status: "decisive" }],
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

  it("reports a record that names the cell as a lead, never as evidence", () => {
    const { row, report } = audit({
      matrix: {
        "tool.before.block": { level: "exact" },
        "tool.before.requestApproval": { level: "exact" },
        "permission.request.block": { level: "exact" },
        "tool.before.context.add": { level: "exact" },
      },
      records: [
        // Its README lists permission.request.block under "Not established":
        // naming a cell is not establishing it.
        record("1.0.0", "live-probe", ".capture/alpha-plugin"),
        // Another harness's capture, naming a cell: no link.
        record("1.0.0", "live-probe", ".capture/beta/README.md"),
        record("1.0.0", "doc-derived", ".capture/alpha-docs"),
        { ...record("1.0.0", "captured", undefined), what: "the probe showed tool.before.context.add by effect" },
      ],
      names: {
        ".capture/alpha-plugin": ["permission.request.block"],
        ".capture/beta/README.md": ["tool.before.requestApproval"],
        ".capture/alpha-docs": ["tool.before.block"],
      },
      scenarios: [],
      assertions: {},
    });
    expect(row("alpha", "permission.request.block")).toMatchObject({
      verdict: "lead",
      records: [{ link: "names-cell", artifact: ".capture/alpha-plugin", counts: false, lead: true }],
    });
    expect(row("alpha", "permission.request.block").basis).toBeUndefined();
    // The record's own text naming the cell is a lead too.
    expect(row("alpha", "tool.before.context.add")).toMatchObject({ verdict: "lead" });
    expect(row("alpha", "tool.before.requestApproval")).toMatchObject({ verdict: "unevidenced", records: [] });
    // A doc-derived record that names it observed nothing: not even a lead.
    expect(row("alpha", "tool.before.block")).toMatchObject({ verdict: "weak", records: [{ lead: false }] });
    expect(report.summary.byLane.alpha.capabilities).toMatchObject({
      rated: 4,
      evidenced: 0,
      lead: 2,
      weak: 1,
      unevidenced: 1,
    });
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
        "tool.after.context.add": { level: "exact", evidence: [{ record: "suite-1" }] },
        "tool.before.input.replace": { level: "exact", evidence: [{ record: "twice" }] },
        "permission.request.block": { level: "exact", evidence: [{ scenario: "permission" }] },
      },
      records: [
        { ...record("1.0.0", "live-probe", ".capture/alpha-probe"), id: "probe-1" },
        // The same session's other record: not what the rating cites.
        record("1.0.0", "doc-derived", ".capture/alpha-probe"),
        { ...record("2.0.0", "live-probe", ".capture/alpha-probe"), id: "probe-2" },
        { ...record("1.0.0", "live-probe", ".capture/harness-playback"), id: "playback-1" },
        { ...record("1.0.0", "live-probe", "packages/cli/test/harness-playback.test.ts"), id: "suite-1" },
        { ...record("1.0.0", "live-probe", ".capture/alpha-probe"), id: "twice" },
        { ...record("1.0.0", "live-probe", ".capture/alpha-other"), id: "twice" },
      ],
      scenarios: [
        scenario("permission", ["permission.request.block"], { inconclusiveByHarness: { alpha: "no driver" } }),
      ],
      assertions: { permission: { default: effect("permission.request.block") } },
    });
    expect(row("alpha", "tool.before.block")).toMatchObject({
      verdict: "evidenced",
      basis: "evidence",
      confidence: "observed",
    });
    expect(row("alpha", "tool.before.requestApproval").declared).toEqual([
      expect.objectContaining({ counts: false, problem: "2.0.0 is outside >=1 <2" }),
    ]);
    // The rolling record and a playback suite file alike.
    for (const cell of ["tool.before.context.add", "tool.after.context.add"]) {
      expect(row("alpha", cell).declared, cell).toEqual([
        expect.objectContaining({ counts: false, problem: expect.stringContaining("cited by its scenario") }),
      ]);
    }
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
      /\| `tool\.before\.requestApproval` \| capability \| exact \| scenario `approval`: inconclusive: no driver \|/,
    );
    expect(markdown).not.toContain("### beta");
  });

  it("labels what it reads from the drive table as declared, with why a partial drive falls short", () => {
    const { row, report } = audit({
      matrix: { "turn.stop.prevent": { level: "exact" }, "tool.before.block": { level: "exact" } },
      scenarios: [scenario("stop", ["turn.stop.prevent"]), scenario("block", ["tool.before.block"])],
      assertions: {
        stop: { default: [{ cell: "turn.stop.prevent", kind: "partial", note: "counts requests only" }] },
        block: { default: effect("tool.before.block") },
      },
    });
    expect(row("alpha", "turn.stop.prevent")).toMatchObject({
      verdict: "weak",
      drives: [{ status: "partial", declared: true, reason: "counts requests only" }],
    });
    // Declared decisive on no lane, though the registry says it covers it.
    expect(report.findings.coveredNotAsserted).toEqual([{ scenario: "stop", cells: ["turn.stop.prevent"] }]);
    const markdown = renderMarkdown(report);
    expect(markdown).toContain("scenario `stop`: partial (declared): counts requests only");
    expect(markdown).toContain("Drive classifications are declared, not checked");
    expect(report.summary.capabilities.byBasis).toEqual({ evidence: 0, "declared-drive": 2, payload: 0 });
  });

  it("separates how sure cited evidence is from the level it supports", () => {
    const cite = (id) => [{ record: id }];
    const { row, report } = audit({
      matrix: {
        // A documented reduced behaviour supports a non-exact rating...
        "tool.after.blockContinuation": { level: "approximate", rationale: "reduced", evidence: cite("docs") },
        // ...but never an exact one.
        "tool.before.block": { level: "exact", evidence: cite("docs") },
        // An effect inferred from a schema, or from another harness, is unverified.
        "tool.before.input.replace": { level: "approximate", rationale: "reduced", evidence: cite("schema") },
        "tool.before.context.add": { level: "exact", evidence: cite("beta-probe") },
        // An observation the rating cites is the strongest basis it can have.
        "permission.request.block": { level: "exact", evidence: cite("probe") },
        // A documented citation does not outrank a decisive drive.
        "tool.before.requestApproval": { level: "emulated", rationale: "reduced", evidence: cite("docs") },
      },
      records: [
        { ...record("1.0.0", "doc-derived", ".capture/alpha-docs"), id: "docs" },
        { ...record("1.0.0", "schema-derived", ".capture/alpha-schema"), id: "schema" },
        { ...record("1.0.0", "live-probe", ".capture/beta-output"), id: "beta-probe" },
        { ...record("1.0.0", "live-probe", ".capture/alpha-probe"), id: "probe" },
      ],
      scenarios: [
        scenario("permission", ["permission.request.block"]),
        scenario("approval", ["tool.before.requestApproval"]),
      ],
      assertions: {
        permission: { default: effect("permission.request.block") },
        approval: { default: effect("tool.before.requestApproval") },
      },
    });
    expect(row("alpha", "tool.after.blockContinuation")).toMatchObject({
      verdict: "evidenced",
      basis: "evidence",
      confidence: "documented",
    });
    expect(row("alpha", "tool.before.block").declared).toEqual([
      expect.objectContaining({
        counts: false,
        problem: expect.stringContaining("an exact rating needs an observation"),
      }),
    ]);
    expect(row("alpha", "tool.before.input.replace").declared).toEqual([
      expect.objectContaining({ counts: false, confidence: "unverified" }),
    ]);
    expect(row("alpha", "tool.before.context.add").declared).toEqual([
      expect.objectContaining({ counts: false, confidence: "unverified", problem: "another harness's capture" }),
    ]);
    expect(row("alpha", "permission.request.block")).toMatchObject({ basis: "evidence", confidence: "observed" });
    expect(row("alpha", "tool.before.requestApproval")).toMatchObject({
      basis: "declared-drive",
      confidence: "observed",
    });
    expect(report.summary.capabilities.documented).toBe(1);
  });
});

describe("playback records", () => {
  it("are refused alike by the contract and the audit: the rolling capture and both suite files", () => {
    const playback = [
      ".capture/harness-playback",
      "packages/cli/test/harness-playback.test.ts",
      "packages/cli/test/opencode-v2-playback.test.ts",
    ];
    for (const artifact of [...playback, ".capture/claude-output"]) {
      const records = [
        { id: "cited", version: "1.0.0", date: "2026-12-09", method: "live-probe", artifact, what: "a" },
      ];
      const matrix = { "tool.before.block": { level: "exact", evidence: [{ record: "cited" }] } };
      const adapter = makeFakeAdapter({
        id: "alpha",
        profiles: [{ range: ">=1 <2", matrix, source: { date: "2026-12-09", validatedOn: records } }],
      });
      let contract = "accepted";
      try {
        assertCapabilityEvidence(adapter, { fixturesDir: ROOT, repositoryRoot: ROOT, scenarios: [] });
      } catch (error) {
        contract = /cited by its scenario/.test(String(error)) ? "playback" : String(error);
      }
      const [cited] = audit({ matrix, records, scenarios: [], assertions: {} }).row(
        "alpha",
        "tool.before.block",
      ).declared;
      const audited = cited.counts
        ? "accepted"
        : /cited by its scenario/.test(cited.problem)
          ? "playback"
          : cited.problem;
      expect(audited, artifact).toBe(contract);
      expect(contract, artifact).toBe(playback.includes(artifact) ? "playback" : "accepted");
    }
    // The suites the drive table reads are the ones the rule names.
    expect(isPlaybackArtifact(SCENARIO_SUITE)).toBe(true);
    expect(isPlaybackArtifact(OPENCODE_V2_SUITE)).toBe(true);
  });
});

describe("fixtureProvenance", () => {
  it("reads Codex 0.175.0's projected PostToolUse as constructed, and its captured PreToolUse as captured", () => {
    const readme = readFileSync(join(ROOT, "fixtures/codex/0.175/README.md"), "utf8");
    expect(fixtureProvenance(readme, "post-tool-bash-projected")).toBe("constructed");
    expect(fixtureProvenance(readme, "pre-tool-bash")).toBe("captured");
    expect(fixtureProvenance(readme, "pre-tool-apply-patch-intercepted")).toBe("captured");
  });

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

  it("does not read a negated 'captured' as captured", () => {
    const readme = [
      "| Fixture | Source |",
      "| --- | --- |",
      "| compact | not captured; doc-derived from the hooks reference |",
      "| subagent | uncaptured, schema-derived |",
      "| notify | never captured: constructed |",
      "| write | **captured** 2.1.283; MultiEdit stays uncaptured |",
    ].join("\n");
    expect(fixtureProvenance(readme, "compact")).toBe("doc-derived");
    expect(fixtureProvenance(readme, "subagent")).toBe("schema-derived");
    expect(fixtureProvenance(readme, "notify")).toBe("constructed");
    expect(fixtureProvenance(readme, "write")).toBe("captured");
  });
});

describe("explainImportFailure", () => {
  it("names the build a missing dist needs, and passes any other failure through", () => {
    const missing = Object.assign(
      new Error("Cannot find module 'C:\\repo\\packages\\agent-plugin\\dist\\index.js' imported from skill-policy.ts"),
      { code: "ERR_MODULE_NOT_FOUND" },
    );
    const explained = explainImportFailure("copilot", missing);
    expect(explained.message).toMatch(/^copilot: Cannot find module/);
    expect(explained.message).toContain("Run `pnpm run bundle` (or `pnpm build`) first.");
    expect(explained.cause).toBe(missing);
    const other = Object.assign(new Error("Cannot find module './gone.js'"), { code: "ERR_MODULE_NOT_FOUND" });
    expect(explainImportFailure("copilot", other)).toBe(other);
    const syntax = new SyntaxError("Unexpected token");
    expect(explainImportFailure("copilot", syntax)).toBe(syntax);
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

  it("declares turn.stop.prevent decisive for stop-prevent on no lane, until its drive checks the reason", () => {
    // harness-playback.test.ts counts model requests: two on Claude Code,
    // Codex and pi, which the script produces with no prevention, and three on
    // Copilot and OpenCode, without checking what the third carries. Change
    // this entry with the drive, not before it.
    const entry = SCENARIO_ASSERTIONS["stop-prevent"];
    for (const lane of SCENARIO_LANES) {
      const declared = (entry.lanes?.[lane] ?? entry.default).find((row) => row.cell === "turn.stop.prevent");
      expect(declared, lane).toMatchObject({ kind: "partial", note: expect.any(String) });
    }
  });

  it("declares what the Codex drives assert: the Stop notice partly, compaction's block and after event", () => {
    // harness-playback.test.ts: codex exec cannot show the TUI-only notice, so
    // stop-notify checks only the rest of the approximate rating.
    expect(SCENARIO_ASSERTIONS["stop-notify"].lanes.codex).toEqual([
      { cell: "turn.stop.notify", kind: "partial", note: expect.stringMatching(/codex-stop-notice/) },
      { cell: "turn.stop.observe", kind: "effect" },
    ]);
    // codexCompactionDrive: an observed session and a blocked one.
    expect(SCENARIO_ASSERTIONS["context-compact"].lanes.codex).toEqual(
      effect(
        "context.compact.before.observe",
        "context.compact.before.block",
        "context.compact.after.observe",
        "turn.stop.observe",
      ),
    );
    // The model-request test, not the context-injection drive, which playback
    // skips on Codex: the reference build rates no model.request.before cell.
    expect(SCENARIO_ASSERTIONS["model-request-before-context-add"].lanes?.codex).toBeUndefined();
    expect(SCENARIO_SUITE_TESTS).toEqual([
      {
        test: "dispatches model.request.before before every Codex model request, compaction included",
        lane: "codex",
        versions: CODEX_MODEL_REQUEST_RANGE,
        asserts: [
          { cell: "model.request.before.observe", kind: "effect" },
          { cell: "model.request.before.context.add", kind: "inverted" },
        ],
        fields: ["model.request.before.correlation.turnId"],
      },
    ]);
  });

  it("names tests the scenario suite still has, on known lanes", () => {
    const source = readFileSync(join(ROOT, SCENARIO_SUITE), "utf8");
    for (const test of SCENARIO_SUITE_TESTS) {
      expect(source, test.test).toContain(JSON.stringify(test.test));
      expect(SCENARIO_LANES, test.test).toContain(test.lane);
      for (const { cell } of test.asserts) expect(ALL_CAPABILITY_IDS, `${test.test}: ${cell}`).toContain(cell);
      for (const field of test.fields ?? []) expect(ALL_EVENT_FIELD_IDS, `${test.test}: ${field}`).toContain(field);
    }
  });

  it("declares the tool-error drive on pi as observing tool.error, and injecting no context", () => {
    // pi's arm of harness-playback.test.ts checks tool.error in the trace for an
    // executed failure, and no tool.before or tool.error for a rejected call. It
    // injects and checks no context, so it must not be credited with
    // tool.error.context.add.
    const declared = SCENARIO_ASSERTIONS["tool-error"].lanes?.pi;
    expect(declared).toEqual([{ cell: "tool.error.observe", kind: "effect" }]);
  });

  it("credits the OpenCode v2 repair, decline and Code Mode drives with what each checks at every build", () => {
    // The bash-repair drive checks the rewrite and the block only from 2.2.5;
    // at the reference build the host refuses the call, so neither is decided
    // there. The decline drive checks that a posted notice exists, not that it
    // reaches the model, and that a prevention's reason is enqueued, not that
    // the continuation's request carries it. The Code Mode drive requires one
    // non-empty id per hook.
    const declared = (title) => {
      const entry = OPENCODE_V2_ASSERTIONS.find((test) => test.test.startsWith(title));
      expect(entry, title).toBeDefined();
      return entry;
    };
    const kinds = (entry) => Object.fromEntries(entry.asserts.map((row) => [row.cell, row.kind]));
    expect(kinds(declared("%s: a model's bash call runs only as a shell call the hooks saw"))).toEqual({
      "tool.before.observe": "effect",
      "tool.before.input.replace": "partial",
      "tool.before.block": "partial",
    });
    expect(kinds(declared("%s: a denied ask fails only its call"))).toMatchObject({
      "permission.request.block": "effect",
      "turn.stop.prevent": "partial",
      "turn.stop.notify": "partial",
    });
    expect(declared("keeps a Code Mode prompt on the program's call id").fields).toEqual([
      "tool.before.correlation.toolCallId",
      "tool.after.correlation.toolCallId",
      "permission.request.correlation.toolCallId",
    ]);
    expect(declared("reports a backgrounded shell command's launch notice").fields).toEqual([
      "prompt.before.correlation.turnId",
      "turn.stop.correlation.turnId",
    ]);
  });

  it("gives every partial assertion a note saying what it does not check", () => {
    const entries = [
      ...Object.values(SCENARIO_ASSERTIONS).flatMap((entry) => [entry.default, ...Object.values(entry.lanes ?? {})]),
      ...OPENCODE_V2_ASSERTIONS.map((test) => test.asserts),
      ...SCENARIO_SUITE_TESTS.map((test) => test.asserts),
    ].flat();
    for (const entry of entries.filter((row) => row.kind === "partial")) {
      expect(entry.note, entry.cell).toMatch(/\w/);
    }
  });

  it("names tests the OpenCode v2 suite still has", () => {
    const source = readFileSync(join(ROOT, OPENCODE_V2_SUITE), "utf8");
    for (const test of OPENCODE_V2_ASSERTIONS) {
      expect(source, test.test).toContain(JSON.stringify(test.test));
      for (const { cell } of test.asserts) expect(ALL_CAPABILITY_IDS, `${test.test}: ${cell}`).toContain(cell);
      for (const field of test.fields ?? []) expect(ALL_EVENT_FIELD_IDS, `${test.test}: ${field}`).toContain(field);
    }
  });

  it("credits exactly what Copilot's stop drives assert", () => {
    const note = (pattern) => expect.stringMatching(pattern);
    // copilotStopNoticeWatch: an inverted watch per event, the trace's two stop
    // events, and each event's reply-only control block, a native entry.
    expect(SCENARIO_ASSERTIONS["stop-notify"].lanes.copilot).toEqual([
      { cell: "turn.stop.notify", kind: "inverted" },
      { cell: "agent.stop.notify", kind: "inverted" },
      { cell: "turn.stop.observe", kind: "effect" },
      { cell: "agent.stop.observe", kind: "effect" },
      { cell: "turn.stop.prevent", kind: "partial", note: note(/native agentStop entry.*one more turn.*reason/) },
      { cell: "agent.stop.prevent", kind: "partial", note: note(/native subagentStop entry.*one more turn.*reason/) },
    ]);
    // The generated hook's third request, and copilotSubagentStopBlockWatch:
    // a block on a subagent's agentStop adds no turn and reaches no request.
    expect(SCENARIO_ASSERTIONS["stop-prevent"].lanes.copilot).toEqual([
      { cell: "turn.stop.prevent", kind: "partial", note: note(/third model request.*subagent's agentStop.*no turn/) },
      { cell: "turn.stop.observe", kind: "effect" },
    ]);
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
  // One subprocess, under a second on Windows: the profiles' imports need the
  // bundle pretest builds (agent-plugin's dist), which a direct vitest run
  // of this file does not.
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
        { cwd: ROOT, encoding: "utf8", timeout: 60_000 },
      );
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toMatch(/^all: capabilities \d+\/\d+ evidenced/m);
      const report = JSON.parse(readFileSync(json, "utf8"));
      expect(report.schemaVersion).toBe(1);
      expect(report.caveats.length).toBeGreaterThan(0);
      expect(report.families.map((family) => family.lane)).toEqual(Object.keys(harnessLanes));
      for (const tally of [report.summary.capabilities, report.summary.fields]) {
        expect(tally.evidenced + tally.lead + tally.weak + tally.unevidenced).toBe(tally.rated);
        expect(Object.values(tally.byBasis).reduce((sum, count) => sum + count, 0)).toBe(tally.evidenced);
      }
      const rows = report.families.flatMap((family) =>
        family.profiles.flatMap((profile) => [...profile.capabilities, ...profile.fields]),
      );
      // No rating rests on a record that merely names it.
      for (const row of rows.filter((entry) => entry.verdict === "evidenced")) {
        expect(["evidence", "declared-drive", "payload"], row.id).toContain(row.basis);
      }
      // Codex, from 0.171: model.request.before rests on the model-request
      // test, and the context-injection drive, which playback skips there,
      // counts for nothing.
      const codex = report.families.find((family) => family.lane === "codex");
      const modelRequest = codex.profiles
        // The model-request builds other than 0.175.0, which has a profile of its own (ADR-0045).
        .find((profile) => profile.range === CODEX_MODEL_REQUEST_NO_TOOL_CWD_RANGE)
        .capabilities.find((row) => row.id === "model.request.before.observe");
      expect(Object.fromEntries(modelRequest.drives.map((drive) => [drive.id, drive.status]))).toMatchObject({
        "model-request-before-context-add": "not-driven",
        [SCENARIO_SUITE_TESTS[0].test]: "decisive",
      });
      expect(readFileSync(markdown, "utf8")).toMatch(/^# Capability evidence audit/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 90_000);
});
