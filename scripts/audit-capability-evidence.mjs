// Capability evidence audit (ADR-0043): for every adapter family and
// profile, what establishes each rating above `unsupported`. Report-only: it
// exits 0 whatever it finds, because the policy's gate waits for its decision
// 3 and the backfill (decision 4).
//
//   pnpm run bundle   # once per checkout, or after changing agent-plugin
//   node --experimental-strip-types scripts/audit-capability-evidence.mjs \
//     [--markdown <path>] [--json <path>]
//
// Profiles are read from source through the ts-resolve hook, as the playback
// recorder reads them. Copilot's import @hooknostic/agent-plugin, whose
// package exports only its built dist, so a fresh checkout needs a bundle
// first, as the recorder job has one. The audit also reads each lane's harness
// metadata (scripts/harness-lanes.mjs), the scenario registry
// (packages/testkit/src/scenarios.ts), the drives' own skip predicates in
// packages/cli/test/harness-playback.test.ts, what each drive is declared to
// assert (scripts/capability-evidence-drives.mjs), and the artifacts and
// fixtures the profiles' validation records name.
//
// A rating is "evidenced" when one of these holds:
// - an `evidence` reference on the cell (ADR-0043) resolves to a captured or
//   live-probe record ("observed"), to a doc-derived or router-log record
//   for a non-exact rating ("documented", which supports only the reduced
//   behaviour its rationale states), or to a scenario whose drive is
//   declared decisive here;
// - a playback drive that runs on that lane, at a build inside the profile,
//   is declared to fail without the cell's behaviour ("declared-drive");
// - for an observe cell or an event field, a captured or live-probe record
//   names a fixture of the event (carrying the field) whose README row calls
//   it captured ("payload").
// Otherwise it is a "lead" when a captured or live-probe record's text, or its
// artifact specific to that harness, names the cell id. Naming is not
// establishing: an artifact can list the cell under what it did not establish.
// It is "weak" when only something short of those was found, and "unevidenced"
// when nothing was.
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import semver from "semver";

// The contract's own rule for which records are playback records, imported by
// path: it imports nothing, so Node's type stripping loads it without the hook.
import { isPlaybackArtifact } from "../packages/testkit/src/playback-records.ts";
import {
  OPENCODE_V2_ASSERTIONS,
  OPENCODE_V2_SUITE,
  SCENARIO_ASSERTIONS,
  SCENARIO_LANES,
  SCENARIO_SUITE,
  SCENARIO_SUITE_TESTS,
} from "./capability-evidence-drives.mjs";
import { harnessLanes } from "./harness-lanes.mjs";
import { isMainModule } from "./is-main-module.mjs";
import { ROLLING_WHAT } from "./record-playback-validation.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Methods that observe a harness's behaviour, rather than derive it. */
export const BY_EFFECT = new Set(["captured", "live-probe"]);

/**
 * Weaker methods that can still state one specific reduced behaviour, for a
 * non-exact rating whose rationale names it. Schema- and type-derived records
 * infer behaviour, so they leave a rating unverified.
 */
export const DOCUMENTING = new Set(["doc-derived", "router-log"]);

/** What a reader of the report needs to know about how it was reached. */
export const CAVEATS = [
  "Drive classifications are declared, not checked. scripts/capability-evidence-drives.mjs is a hand-kept reading " +
    "of each drive, and deleting an assertion from a drive leaves it unchanged. Skip predicates are re-evaluated " +
    "from the suite's source against the reference build's profile, where playback resolves them. A test outside " +
    "the scenario drives counts only where its declared builds include a build playback runs.",
  "A lead is a captured or live-probe record whose text, or whose artifact for that harness, names the cell id. " +
    "Naming is not establishing: an artifact may list the cell under what it did not establish. Read the passage; " +
    "if it shows the behaviour, cite the record by id.",
  "A payload is a fixture of the event, carrying the field, whose README row calls it captured. The provenance is " +
    "read from that row's text.",
];

/** The adapter id a lane's harness has: both OpenCode families are `opencode`. */
export const laneAdapterId = (lane) => (lane.startsWith("opencode-") ? "opencode" : lane);

/** Whether `version` is inside `range`, as the core resolver decides it. */
const covers = (range, version) => semver.satisfies(version, range, { includePrerelease: true });

const normalizeArtifact = (artifact) => artifact.replace(/\\/g, "/").replace(/\/+$/, "");

const pathTokens = (artifact) => normalizeArtifact(artifact).split(/[/._-]+/);

/** The event a capability or field id is scoped to: the longest event prefix. */
export function eventOf(id, events) {
  return [...events].sort((a, b) => b.length - a.length).find((event) => id.startsWith(`${event}.`));
}

/** Whether an artifact path belongs to one harness, by a path token naming it. */
export function harnessSpecific(artifact, adapterId) {
  return pathTokens(artifact).includes(adapterId);
}

/** Whether an artifact path belongs to another harness and not to this one. */
export function otherHarness(artifact, adapterId, adapterIds) {
  const tokens = pathTokens(artifact);
  return !tokens.includes(adapterId) && [...adapterIds].some((id) => id !== adapterId && tokens.includes(id));
}

/** A drive-table entry's classification, marked as declared. */
const declaredStatus = (source, assertion) => ({
  ...source,
  status: assertion.kind === "effect" ? "decisive" : assertion.kind,
  declared: true,
  ...(assertion.note === undefined ? {} : { reason: assertion.note }),
});

/**
 * The classification of one drive for one rating: `decisive`, `partial` or
 * `inverted` as the drive table declares it; otherwise why it says nothing.
 */
export function scenarioStatus({ scenario, family, profile, id, inputs }) {
  const source = { source: "scenario", id: scenario.id, suite: SCENARIO_SUITE };
  if (!inputs.scenarioLanes.includes(family.lane)) {
    return { ...source, status: "no-lane", reason: `${SCENARIO_SUITE} drives no scenario on ${family.lane}` };
  }
  if (!family.playbackVersions.some((version) => covers(profile.range, version))) {
    return {
      ...source,
      status: "not-this-profile",
      reason: `playback runs ${family.playbackVersions.join(", ")}, outside ${profile.range}`,
    };
  }
  const declared = scenario.inconclusiveByHarness?.[family.adapterId];
  if (declared !== undefined) return { ...source, status: "inconclusive", reason: declared };
  const skip = inputs.driveSkips.get(scenario.id);
  if (skip === undefined) return { ...source, status: "no-drive", reason: `no scenarioDrive("${scenario.id}")` };
  // The suite's cellLevel() resolves at the reference build whatever build the
  // lane runs, so its skip predicates read that build's profile, not this one.
  const reference = family.profiles?.find((candidate) => covers(candidate.range, family.referenceVersion)) ?? profile;
  let skipped;
  try {
    skipped = skip.evaluate({ id: family.adapterId }, (cell) => reference.matrix[cell]?.level);
  } catch (error) {
    return { ...source, status: "unparsed", reason: `skip predicate not evaluable: ${String(error)}` };
  }
  if (skipped) return { ...source, status: "not-driven", reason: `skip predicate: ${skip.text}` };
  const table = inputs.scenarioAssertions[scenario.id];
  if (table === undefined) return { ...source, status: "no-assertion-entry", reason: "not in the drive table" };
  const assertion = [
    ...(table.lanes?.[family.lane] ?? table.default),
    ...(table.fields ?? []).map((cell) => ({ cell, kind: "effect" })),
  ].find((entry) => entry.cell === id);
  if (assertion === undefined)
    return { ...source, status: "not-asserted", declared: true, reason: "the drive asserts nothing about it here" };
  return declaredStatus(source, assertion);
}

/** The same for a test of a family's own suite (OpenCode v2). */
export function suiteTestStatus({ test, family, profile, id, inputs }) {
  const source = { source: "suite", id: test.test, suite: test.suite };
  if (!inputs.suiteSources[test.suite]?.includes(JSON.stringify(test.test))) {
    return {
      ...source,
      status: "missing-test",
      reason: `no test titled ${JSON.stringify(test.test)} in ${test.suite}`,
    };
  }
  // A test that runs only on some builds (`versions`) counts for a profile only
  // through a build playback runs that is inside both.
  const runs = family.playbackVersions.filter(
    (version) => covers(profile.range, version) && (test.versions === undefined || covers(test.versions, version)),
  );
  if (runs.length === 0) {
    return {
      ...source,
      status: "not-this-profile",
      reason:
        `playback runs ${family.playbackVersions.join(", ")}, none inside ${profile.range}` +
        (test.versions === undefined ? "" : ` and ${test.versions}`),
    };
  }
  const assertion = [...test.asserts, ...(test.fields ?? []).map((cell) => ({ cell, kind: "effect" }))].find(
    (entry) => entry.cell === id,
  );
  return assertion === undefined
    ? { ...source, status: "not-asserted", declared: true }
    : declaredStatus(source, assertion);
}

/** Every drive that bears on one rating: scenarios covering it, and drives asserting it. */
function drivesFor({ family, profile, id, inputs }) {
  const scenarios = inputs.scenarios.filter((scenario) => {
    if (scenario.covers.includes(id)) return true;
    const table = inputs.scenarioAssertions[scenario.id];
    if (table === undefined) return false;
    const listed = [...(table.lanes?.[family.lane] ?? table.default)].map((entry) => entry.cell);
    return listed.includes(id) || (table.fields ?? []).includes(id);
  });
  return [
    ...scenarios.map((scenario) => scenarioStatus({ scenario, family, profile, id, inputs })),
    ...inputs.suiteTests
      .filter((test) => test.lane === family.lane)
      .filter((test) => [...test.asserts.map((entry) => entry.cell), ...(test.fields ?? [])].includes(id))
      .map((test) => suiteTestStatus({ test, family, profile, id, inputs })),
  ];
}

/**
 * Validation records that bear on one rating, by artifact path. A record that
 * names the cell is a lead at most; only a captured payload of the event counts.
 */
export function recordLinks({ family, profile, id, kind, inputs }) {
  // One link per artifact, or per fixture, listing every record that names it:
  // a fixture directory five records name is one piece of evidence.
  const links = new Map();
  const add = (key, link, record, flags) => {
    const entry = links.get(key) ?? { ...link, records: [], counts: false, lead: false };
    if (!entry.records.some((seen) => seen.version === record.version && seen.method === record.method)) {
      entry.records.push({
        ...(record.id === undefined ? {} : { id: record.id }),
        version: record.version,
        method: record.method,
      });
    }
    entry.counts ||= flags.counts;
    entry.lead ||= flags.lead;
    links.set(key, entry);
  };
  const event = eventOf(id, inputs.events);
  const payloadScoped = kind === "field" || id === `${event}.observe`;
  const fieldPath = kind === "field" && event !== undefined ? id.slice(event.length + 1) : undefined;
  for (const record of profile.source.validatedOn) {
    const artifact = record.artifact === undefined ? null : normalizeArtifact(record.artifact);
    // What a playback record evidences is read from the drives.
    if (artifact !== null && isPlaybackArtifact(artifact)) continue;
    const named =
      record.what.includes(id) ||
      (artifact !== null && harnessSpecific(artifact, family.adapterId) && inputs.artifacts.names(artifact).has(id));
    if (named) {
      add(JSON.stringify(["names-cell", artifact]), { link: "names-cell", artifact }, record, {
        counts: false,
        lead: BY_EFFECT.has(record.method),
      });
      continue;
    }
    if (payloadScoped && event !== undefined && artifact?.startsWith(`fixtures/${family.adapterId}/`)) {
      for (const payload of inputs.fixtures.payloads(artifact, event, fieldPath)) {
        add(
          JSON.stringify(["event-payload", payload.fixture]),
          { link: "event-payload", artifact, fixture: payload.fixture, provenance: payload.provenance },
          record,
          { counts: BY_EFFECT.has(record.method) && payload.provenance === "captured", lead: false },
        );
      }
    }
  }
  return [...links.values()];
}

/**
 * An `evidence` reference on the cell (ADR-0043), resolved and judged. A
 * counting reference says how sure it is: `observed`, or `documented` for a
 * weaker record that states a non-exact rating's reduced behaviour.
 */
export function declaredEvidence({ family, profile, id, entry, inputs }) {
  const adapterIds = new Set(inputs.families.map((candidate) => candidate.adapterId));
  return (entry.evidence ?? []).map((reference) => {
    if (reference.scenario !== undefined) {
      const scenario = inputs.scenarios.find((candidate) => candidate.id === reference.scenario);
      if (scenario === undefined) return { reference, counts: false, problem: "no such scenario" };
      const status = scenarioStatus({ scenario, family, profile, id, inputs });
      return status.status === "decisive"
        ? { reference, counts: true, confidence: "observed", via: "declared-drive" }
        : { reference, counts: false, problem: `the drive is ${status.status} here: ${status.reason ?? ""}`.trim() };
    }
    const records = profile.source.validatedOn.filter((candidate) => candidate.id === reference.record);
    if (records.length !== 1)
      return {
        reference,
        counts: false,
        problem:
          records.length === 0 ? "no validatedOn record with that id" : `${records.length} records share that id`,
      };
    const [record] = records;
    if (record.artifact === undefined) return { reference, counts: false, problem: "the record names no artifact" };
    if (isPlaybackArtifact(record.artifact))
      return { reference, counts: false, problem: "a playback record is cited by its scenario, not directly" };
    if (!inputs.artifacts.exists(record.artifact))
      return { reference, counts: false, problem: "the artifact does not exist" };
    if (!covers(profile.range, record.version))
      return { reference, counts: false, problem: `${record.version} is outside ${profile.range}` };
    const method = { method: record.method };
    if (otherHarness(record.artifact, family.adapterId, adapterIds))
      return {
        reference,
        ...method,
        counts: false,
        confidence: "unverified",
        problem: "another harness's capture",
      };
    if (BY_EFFECT.has(record.method)) return { reference, ...method, counts: true, confidence: "observed" };
    if (DOCUMENTING.has(record.method)) {
      return entry.level === "exact"
        ? {
            reference,
            ...method,
            counts: false,
            problem: `an exact rating needs an observation; a ${record.method} record supports only the reduced behaviour a non-exact rating states`,
          }
        : { reference, ...method, counts: true, confidence: "documented" };
    }
    return {
      reference,
      ...method,
      counts: false,
      confidence: "unverified",
      problem: `a ${record.method} record infers the behaviour; it observes none`,
    };
  });
}

/** One rating's row: what bears on it, and the verdict. */
function auditRating({ family, profile, id, entry, kind, inputs }) {
  const drives = drivesFor({ family, profile, id, inputs });
  const records = recordLinks({ family, profile, id, kind, inputs });
  const declared = declaredEvidence({ family, profile, id, entry, inputs });
  const cited = (confidence) => declared.some((reference) => reference.counts && reference.confidence === confidence);
  // The strongest thing that counts, in this order: an observation the
  // rating cites, a drive declared decisive, a documented reduced behaviour
  // the rating cites, a captured payload.
  const [basis, confidence] = cited("observed")
    ? ["evidence", "observed"]
    : drives.some((drive) => drive.status === "decisive")
      ? ["declared-drive", "observed"]
      : cited("documented")
        ? ["evidence", "documented"]
        : records.some((link) => link.counts)
          ? ["payload", "observed"]
          : [undefined, undefined];
  const lead = records.some((link) => link.lead);
  const some = drives.some((drive) => drive.status === "partial") || records.length > 0 || declared.length > 0;
  return {
    kind,
    id,
    level: entry.level,
    verdict: basis !== undefined ? "evidenced" : lead ? "lead" : some ? "weak" : "unevidenced",
    ...(basis === undefined ? {} : { basis, confidence }),
    drives,
    records,
    declared,
  };
}

/** Coverage the registry claims that no drive asserts on any lane. */
function registryFindings(inputs) {
  const coveredNotAsserted = [];
  for (const scenario of inputs.scenarios) {
    const table = inputs.scenarioAssertions[scenario.id];
    if (table === undefined) continue;
    const asserted = new Set(
      [table.default, ...Object.values(table.lanes ?? {})]
        .flat()
        .filter((entry) => entry.kind === "effect")
        .map((entry) => entry.cell),
    );
    const missing = scenario.covers.filter((cell) => !asserted.has(cell));
    if (missing.length > 0) coveredNotAsserted.push({ scenario: scenario.id, cells: missing });
  }
  return {
    coveredNotAsserted,
    scenariosWithoutTable: inputs.scenarios
      .filter((s) => inputs.scenarioAssertions[s.id] === undefined)
      .map((s) => s.id),
    tableWithoutScenario: Object.keys(inputs.scenarioAssertions).filter(
      (id) => !inputs.scenarios.some((s) => s.id === id),
    ),
  };
}

const BASES = ["evidence", "declared-drive", "payload"];

/**
 * The audit over prepared inputs. Pure, so its classification is testable
 * with synthetic profiles, scenarios and drive tables.
 */
export function auditCapabilityEvidence(inputs) {
  const families = inputs.families.map((family) => ({
    lane: family.lane,
    adapterId: family.adapterId,
    displayName: family.displayName,
    referenceVersion: family.referenceVersion,
    playbackVersions: family.playbackVersions,
    profiles: family.profiles.map((profile) => {
      const rate = (matrix, kind) =>
        Object.entries(matrix ?? {})
          .filter(([, entry]) => entry.level !== "unsupported")
          .map(([id, entry]) => auditRating({ family, profile, id, entry, kind, inputs }));
      return {
        range: profile.range,
        capabilities: rate(profile.matrix, "capability"),
        fields: rate(profile.fields, "field"),
      };
    }),
  }));
  const rows = families.flatMap((family) =>
    family.profiles.flatMap((profile) =>
      [...profile.capabilities, ...profile.fields].map((row) => ({ lane: family.lane, range: profile.range, ...row })),
    ),
  );
  const tally = (selected) => ({
    rated: selected.length,
    evidenced: selected.filter((row) => row.verdict === "evidenced").length,
    lead: selected.filter((row) => row.verdict === "lead").length,
    weak: selected.filter((row) => row.verdict === "weak").length,
    unevidenced: selected.filter((row) => row.verdict === "unevidenced").length,
    byBasis: Object.fromEntries(BASES.map((basis) => [basis, selected.filter((row) => row.basis === basis).length])),
    documented: selected.filter((row) => row.confidence === "documented").length,
  });
  const byLevel = Object.fromEntries(
    ["exact", "emulated", "approximate"].map((level) => [
      level,
      tally(rows.filter((row) => row.kind === "capability" && row.level === level)),
    ]),
  );
  return {
    schemaVersion: 1,
    policy: "report-only: ADR-0043's gate waits for its decision 3 and the backfill, so nothing here fails a build",
    caveats: CAVEATS,
    summary: {
      capabilities: tally(rows.filter((row) => row.kind === "capability")),
      fields: tally(rows.filter((row) => row.kind === "field")),
      capabilitiesByLevel: byLevel,
      byLane: Object.fromEntries(
        families.map((family) => [
          family.lane,
          {
            capabilities: tally(rows.filter((row) => row.lane === family.lane && row.kind === "capability")),
            fields: tally(rows.filter((row) => row.lane === family.lane && row.kind === "field")),
          },
        ]),
      ),
    },
    families,
    findings: registryFindings(inputs),
  };
}

// --- rendering ---------------------------------------------------------------

const cellText = (row) => `\`${row.id}\``;

const shorten = (text, length = 140) => (text.length > length ? `${text.slice(0, length - 3)}...` : text);

const recordsText = (link) =>
  link.records.map((record) => `${record.method} ${record.version}${record.id ? ` \`${record.id}\`` : ""}`).join(", ");

function driveText(drive) {
  const label = `${drive.status}${drive.declared ? " (declared)" : ""}`;
  const why = drive.reason === undefined || drive.status === "decisive" ? "" : `: ${shorten(drive.reason)}`;
  return `${drive.source === "suite" ? "test" : "scenario"} \`${drive.id}\`: ${label}${why}`;
}

function basisText(row) {
  const parts = [];
  for (const drive of row.drives) if (drive.status !== "decisive") parts.push(driveText(drive));
  for (const link of row.records) {
    parts.push(
      link.link === "event-payload"
        ? `payload \`${link.fixture}\` (${link.provenance}; named by ${recordsText(link)})`
        : `\`${link.artifact ?? "(record text)"}\` names it (${recordsText(link)})`,
    );
  }
  for (const reference of row.declared) {
    if (!reference.counts) parts.push(`cites ${JSON.stringify(reference.reference)}: ${reference.problem}`);
  }
  return parts.length === 0 ? "nothing" : parts.join("; ").replace(/\|/g, "\\|");
}

const leadText = (row) =>
  row.records
    .filter((link) => link.lead)
    .map((link) => `\`${link.artifact ?? "(record text)"}\` (${recordsText(link)})`)
    .join("; ")
    .replace(/\|/g, "\\|");

/** The report as Markdown: headline numbers first, then every rating short of evidenced. */
export function renderMarkdown(report) {
  const lines = [
    "# Capability evidence audit",
    "",
    `Generated by \`scripts/audit-capability-evidence.mjs\`. ${report.policy}.`,
    "",
    ...report.caveats.map((caveat) => `- ${caveat}`),
    "",
    "## Summary",
    "",
    "| Lane | Capabilities rated | Evidenced | Leads | Weak | Unevidenced | Fields rated | Evidenced | Leads | Weak | Unevidenced |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
  ];
  const cells = (t) => `${t.rated} | ${t.evidenced} | ${t.lead} | ${t.weak} | ${t.unevidenced}`;
  for (const [lane, tallies] of Object.entries(report.summary.byLane))
    lines.push(`| ${lane} | ${cells(tallies.capabilities)} | ${cells(tallies.fields)} |`);
  lines.push(`| **all** | ${cells(report.summary.capabilities)} | ${cells(report.summary.fields)} |`, "");
  lines.push(
    "What the evidenced ratings rest on (the strongest basis each has):",
    "",
    "| | Evidence the rating cites | of which documented | A drive declared decisive | A captured payload |",
    "| --- | ---: | ---: | ---: | ---: |",
  );
  const bases = (t) =>
    `${t.byBasis.evidence} | ${t.documented} | ${t.byBasis["declared-drive"]} | ${t.byBasis.payload}`;
  lines.push(`| Capabilities | ${bases(report.summary.capabilities)} |`);
  lines.push(`| Fields | ${bases(report.summary.fields)} |`, "");
  lines.push(
    "| Capability level | Rated | Evidenced | Leads | Weak | Unevidenced |",
    "| --- | ---: | ---: | ---: | ---: | ---: |",
  );
  for (const [level, t] of Object.entries(report.summary.capabilitiesByLevel)) lines.push(`| ${level} | ${cells(t)} |`);
  for (const verdict of ["unevidenced", "lead", "weak"]) {
    const heading = {
      unevidenced: "Unevidenced ratings",
      lead: "Leads: a record names the rating, which is not evidence until read and cited",
      weak: "Weakly evidenced ratings",
    }[verdict];
    lines.push("", `## ${heading}`, "");
    for (const family of report.families) {
      for (const profile of family.profiles) {
        const selected = [...profile.capabilities, ...profile.fields].filter((entry) => entry.verdict === verdict);
        if (selected.length === 0) continue;
        lines.push(
          `### ${family.lane} \`${profile.range}\``,
          "",
          `| Rating | Kind | Level | ${verdict === "lead" ? "Named by" : "What was found"} |`,
          "| --- | --- | --- | --- |",
        );
        for (const entry of selected)
          lines.push(
            `| ${cellText(entry)} | ${entry.kind} | ${entry.level} | ${verdict === "lead" ? leadText(entry) : basisText(entry)} |`,
          );
        lines.push("");
      }
    }
  }
  lines.push("## Covered by a scenario, declared decisive on no lane", "");
  for (const { scenario, cells: missing } of report.findings.coveredNotAsserted) {
    lines.push(`- \`${scenario}\`: ${missing.map((cell) => `\`${cell}\``).join(", ")}`);
  }
  for (const [label, ids] of [
    ["Scenarios missing from the drive table", report.findings.scenariosWithoutTable],
    ["Drive-table entries with no scenario", report.findings.tableWithoutScenario],
  ]) {
    if (ids.length > 0) lines.push("", `${label}: ${ids.map((id) => `\`${id}\``).join(", ")}`);
  }
  lines.push("");
  return lines.join("\n");
}

/** One line per lane, for the console and a workflow summary's first glance. */
export function renderSummary(report) {
  const part = (label, t) =>
    `${label} ${t.evidenced}/${t.rated} evidenced (cited ${t.byBasis.evidence}, ${t.documented} of them documented; ` +
    `declared drive ${t.byBasis["declared-drive"]}; payload ${t.byBasis.payload}), ${t.lead} leads, ${t.weak} weak, ` +
    `${t.unevidenced} unevidenced`;
  const line = (name, c, f) => `${name}: ${part("capabilities", c)}; ${part("fields", f)}`;
  const lines = Object.entries(report.summary.byLane).map(([lane, tallies]) =>
    line(lane, tallies.capabilities, tallies.fields),
  );
  lines.push(`${line("all", report.summary.capabilities, report.summary.fields)}`, report.policy);
  return lines.join("\n");
}

// --- inputs from the repository ----------------------------------------------

const TEXT_FILES = /\.(md|json|jsonl|mjs|cjs|js|ts|txt)$/;

/** Artifact access over the checkout: existence, and the capability ids a text names. */
export function artifactIndex(root, ids) {
  const cache = new Map();
  const texts = (artifact) => {
    const path = resolve(root, artifact);
    if (!existsSync(path)) return [];
    if (statSync(path).isFile()) return [readFileSync(path, "utf8")];
    return readdirSync(path)
      .filter((name) => TEXT_FILES.test(name))
      .map((name) => join(path, name))
      .filter((file) => statSync(file).isFile())
      .map((file) => readFileSync(file, "utf8"));
  };
  return {
    exists: (artifact) => existsSync(resolve(root, artifact)),
    names(artifact) {
      if (!cache.has(artifact)) {
        const all = texts(artifact).join("\n");
        cache.set(artifact, new Set(ids.filter((id) => all.includes(id))));
      }
      return cache.get(artifact);
    },
  };
}

const PROVENANCE_WORDS = [
  "constructed",
  "schema-derived",
  "doc-derived",
  "type-derived",
  "derived",
  "captured",
  "observed",
];

/** Where `word` first occurs in `text` other than negated ("not captured", "uncaptured"). */
function affirmedAt(text, word) {
  for (let at = text.indexOf(word); at >= 0; at = text.indexOf(word, at + 1)) {
    if (!/(?:\bnot|\bnever|\bun|n't)\s*$/.test(text.slice(Math.max(0, at - 8), at))) return at;
  }
  return -1;
}

/**
 * The provenance a fixture README gives one fixture: the first provenance word,
 * not negated, in the table row whose first cell names it. "unread" when no
 * row does: the READMEs are prose, and some keep no per-fixture table at all.
 */
export function fixtureProvenance(readme, stem) {
  for (const line of readme.split(/\r?\n/)) {
    if (!line.startsWith("|")) continue;
    const [, first = "", ...rest] = line.split("|");
    const names = first
      .replace(/[*`]/g, "")
      .split(/[,\s]+/)
      .filter(Boolean);
    if (!names.includes(stem)) continue;
    const text = rest.join("|").toLowerCase();
    const found = PROVENANCE_WORDS.map((word) => ({ word, at: affirmedAt(text, word) }))
      .filter(({ at }) => at >= 0)
      .sort((a, b) => a.at - b.at)[0];
    if (found === undefined) return "unread";
    return found.word === "observed" ? "captured" : found.word;
  }
  return "unread";
}

/** Fixture access: the canonical payloads of one event (carrying one field) an artifact names. */
export function fixtureIndex(root) {
  const read = (value, path) =>
    path.split(".").reduce((object, key) => (object === undefined || object === null ? undefined : object[key]), value);
  // Every rating asks again for the same directories: parse each once.
  const parsed = new Map();
  const fixtures = (path) => {
    if (!parsed.has(path)) {
      let files = [];
      if (existsSync(path) && statSync(path).isDirectory()) {
        files = readdirSync(path)
          .filter((name) => name.endsWith(".canonical.json"))
          .map((name) => join(path, name));
      } else {
        const canonical = path.replace(/\.(input|canonical)\.json$/, ".canonical.json");
        files = canonical.endsWith(".canonical.json") && existsSync(canonical) ? [canonical] : [];
      }
      parsed.set(
        path,
        files.map((file) => {
          const readme = join(dirname(file), "README.md");
          const stem = file.slice(dirname(file).length + 1).replace(/\.canonical\.json$/, "");
          return {
            content: JSON.parse(readFileSync(file, "utf8")),
            fixture: relative(root, file).replace(/\\/g, "/"),
            provenance: existsSync(readme) ? fixtureProvenance(readFileSync(readme, "utf8"), stem) : "unread",
          };
        }),
      );
    }
    return parsed.get(path);
  };
  return {
    payloads(artifact, event, fieldPath) {
      return fixtures(resolve(root, artifact))
        .filter(({ content }) => content.event === event)
        .filter(({ content }) => fieldPath === undefined || read(content, fieldPath) !== undefined)
        .map(({ fixture, provenance }) => ({ fixture, provenance }));
    },
  };
}

/** The drives' skip predicates, read from the suite with the TypeScript parser and evaluable per lane. */
export async function driveSkips(source) {
  const ts = (await import("typescript")).default;
  const file = ts.createSourceFile(SCENARIO_SUITE, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const skips = new Map();
  const visit = (node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "scenarioDrive" &&
      node.arguments.length >= 2 &&
      ts.isStringLiteral(node.arguments[0])
    ) {
      const text = node.arguments[2]?.getText(file) ?? "() => false";
      // Bound to a name: transpile may prefix a "use strict" directive.
      const js = ts.transpile(`const skip = (${text});`, { target: ts.ScriptTarget.ES2022 });
      skips.set(node.arguments[0].text, {
        text: text.replace(/\s+/g, " "),
        // The environment's own limits (a pty, a platform) are not the lane's:
        // ptyApprovable() is taken as met.
        evaluate: (adapter, cellLevel) =>
          new Function("adapter", "cellLevel", "ptyApprovable", `${js}\nreturn skip;`)(
            adapter,
            cellLevel,
            () => true,
          )(),
      });
    }
    ts.forEachChild(node, visit);
  };
  visit(file);
  return skips;
}

/** A profile import that failed for want of a build says so. */
export function explainImportFailure(lane, error) {
  if (error?.code !== "ERR_MODULE_NOT_FOUND" || !/[\\/]dist[\\/]/.test(String(error.message))) return error;
  return new Error(
    `${lane}: ${error.message}\nThe ${lane} profile imports a workspace package that exports only its built dist ` +
      "(@hooknostic/agent-plugin). Run `pnpm run bundle` (or `pnpm build`) first.",
    { cause: error },
  );
}

/** Every input the audit reads, from this checkout's sources. */
export async function loadInputs(root = ROOT) {
  register(pathToFileURL(join(root, "scripts/ts-resolve-hook.mjs")).href);
  const scripts = pathToFileURL(join(root, "scripts/")).href;
  const families = [];
  for (const [lane, entry] of Object.entries(harnessLanes)) {
    let profiles, harness;
    try {
      profiles = (await import(new URL(entry.module, scripts).href))[entry.profileExport];
      harness = (await import(new URL(entry.module.replace("profile.ts", "harness.ts"), scripts).href))[
        entry.harnessExport
      ];
    } catch (error) {
      throw explainImportFailure(lane, error);
    }
    const rolling = profiles
      .flatMap((profile) => profile.source.validatedOn)
      .filter((record) => record.what === ROLLING_WHAT);
    families.push({
      lane,
      adapterId: laneAdapterId(lane),
      displayName: harness.displayName,
      referenceVersion: harness.referenceVersion,
      playbackVersions: [...new Set([harness.referenceVersion, ...rolling.map((record) => record.version)])],
      profiles,
    });
  }
  const { SCENARIOS } = await import(pathToFileURL(join(root, "packages/testkit/src/scenarios.ts")).href);
  const { ALL_CAPABILITY_IDS, HOOK_EVENT_NAMES } = await import(
    pathToFileURL(join(root, "packages/sdk/src/index.ts")).href
  );
  const suiteSources = Object.fromEntries(
    [SCENARIO_SUITE, OPENCODE_V2_SUITE].map((suite) => [suite, readFileSync(join(root, suite), "utf8")]),
  );
  return {
    families,
    scenarios: SCENARIOS,
    scenarioLanes: SCENARIO_LANES,
    scenarioAssertions: SCENARIO_ASSERTIONS,
    suiteTests: [
      ...OPENCODE_V2_ASSERTIONS.map((test) => ({ ...test, lane: "opencode-v2", suite: OPENCODE_V2_SUITE })),
      ...SCENARIO_SUITE_TESTS.map((test) => ({ ...test, suite: SCENARIO_SUITE })),
    ],
    suiteSources,
    driveSkips: await driveSkips(suiteSources[SCENARIO_SUITE]),
    events: HOOK_EVENT_NAMES,
    artifacts: artifactIndex(root, [...ALL_CAPABILITY_IDS]),
    fixtures: fixtureIndex(root),
  };
}

function parseArgs(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag !== "--markdown" && flag !== "--json") throw new Error(`unknown argument ${flag}`);
    const value = argv[index + 1];
    if (value === undefined) throw new Error(`${flag} needs a path`);
    options[flag.slice(2)] = value;
    index += 1;
  }
  return options;
}

if (isMainModule(import.meta.url, process.argv[1])) {
  const options = parseArgs(process.argv.slice(2));
  const report = auditCapabilityEvidence(await loadInputs());
  if (options.json) writeFileSync(options.json, `${JSON.stringify(report, null, 2)}\n`);
  if (options.markdown) writeFileSync(options.markdown, renderMarkdown(report));
  process.stdout.write(`${renderSummary(report)}\n`);
}
