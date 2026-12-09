// Capability evidence audit (ADR-0043, proposed): for every adapter family and
// profile, what establishes each rating above `unsupported`. Report-only: it
// exits 0 whatever it finds, because the policy it reports against has not
// been accepted.
//
//   node --experimental-strip-types scripts/audit-capability-evidence.mjs \
//     [--markdown <path>] [--json <path>]
//
// Everything is read from source, so no build is needed: each lane's profiles
// and harness metadata (scripts/harness-lanes.mjs), the scenario registry
// (packages/testkit/src/scenarios.ts), the drives' own skip predicates in
// packages/cli/test/harness-playback.test.ts, what each drive asserts
// (scripts/capability-evidence-drives.mjs), and the artifacts and fixtures the
// profiles' validation records name.
//
// A rating is "evidenced" when one of these holds, "weak" when only something
// short of them was found, and "unevidenced" when nothing was:
// - a playback drive that runs on that lane, at a build inside the profile,
//   and fails without the cell's behaviour (a decisive drive);
// - an `evidence` reference on the cell (ADR-0043) that resolves;
// - a captured or live-probe record of the profile whose own text, or whose
//   artifact specific to that harness, names the cell id;
// - for an observe cell or an event field, a captured or live-probe record
//   naming a fixture directory whose README calls the event's payload captured.
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import semver from "semver";

import {
  OPENCODE_V2_ASSERTIONS,
  OPENCODE_V2_SUITE,
  SCENARIO_ASSERTIONS,
  SCENARIO_LANES,
  SCENARIO_SUITE,
} from "./capability-evidence-drives.mjs";
import { harnessLanes } from "./harness-lanes.mjs";
import { isMainModule } from "./is-main-module.mjs";
import { ROLLING_WHAT } from "./record-playback-validation.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Methods that observe a harness's behaviour, rather than derive it. */
export const BY_EFFECT = new Set(["captured", "live-probe"]);

/** Artifacts that are the playback suites: what they evidence is read from the drives. */
const PLAYBACK_ARTIFACTS = new Set([SCENARIO_SUITE, OPENCODE_V2_SUITE, ".capture/harness-playback"]);

/** The adapter id a lane's harness has: both OpenCode families are `opencode`. */
export const laneAdapterId = (lane) => (lane.startsWith("opencode-") ? "opencode" : lane);

/** Whether `version` is inside `range`, as the core resolver decides it. */
const covers = (range, version) => semver.satisfies(version, range, { includePrerelease: true });

const normalizeArtifact = (artifact) => artifact.replace(/\\/g, "/").replace(/\/+$/, "");

/** The event a capability or field id is scoped to: the longest event prefix. */
export function eventOf(id, events) {
  return [...events].sort((a, b) => b.length - a.length).find((event) => id.startsWith(`${event}.`));
}

/** Whether an artifact path belongs to one harness, by a path token naming it. */
export function harnessSpecific(artifact, adapterId) {
  return normalizeArtifact(artifact)
    .split(/[/._-]+/)
    .includes(adapterId);
}

/**
 * The classification of one drive for one rating: `decisive`, `partial` or
 * `inverted` from what it asserts; otherwise why it says nothing.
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
  let skipped;
  try {
    skipped = skip.evaluate({ id: family.adapterId }, (cell) => profile.matrix[cell]?.level);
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
    return { ...source, status: "not-asserted", reason: "the drive asserts nothing about it here" };
  return { ...source, status: assertion.kind === "effect" ? "decisive" : assertion.kind };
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
  if (!family.playbackVersions.some((version) => covers(profile.range, version))) {
    return {
      ...source,
      status: "not-this-profile",
      reason: `playback runs ${family.playbackVersions.join(", ")}, outside ${profile.range}`,
    };
  }
  const assertion = [...test.asserts, ...(test.fields ?? []).map((cell) => ({ cell, kind: "effect" }))].find(
    (entry) => entry.cell === id,
  );
  return { ...source, status: assertion?.kind === "effect" ? "decisive" : (assertion?.kind ?? "not-asserted") };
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

/** Validation records that plausibly evidence one rating, by artifact path. */
export function recordLinks({ family, profile, id, kind, inputs }) {
  // One link per artifact, or per fixture, listing every record that names it:
  // a fixture directory five records name is one piece of evidence.
  const links = new Map();
  const add = (key, link, record, counts) => {
    const entry = links.get(key) ?? { ...link, records: [], counts: false };
    if (!entry.records.some((seen) => seen.version === record.version && seen.method === record.method)) {
      entry.records.push({ version: record.version, method: record.method });
    }
    entry.counts ||= counts;
    links.set(key, entry);
  };
  const event = eventOf(id, inputs.events);
  const payloadScoped = kind === "field" || id === `${event}.observe`;
  const fieldPath = kind === "field" && event !== undefined ? id.slice(event.length + 1) : undefined;
  for (const record of profile.source.validatedOn) {
    const artifact = record.artifact === undefined ? null : normalizeArtifact(record.artifact);
    if (artifact !== null && PLAYBACK_ARTIFACTS.has(artifact)) continue;
    const named =
      record.what.includes(id) ||
      (artifact !== null && harnessSpecific(artifact, family.adapterId) && inputs.artifacts.names(artifact).has(id));
    if (named) {
      add(
        JSON.stringify(["names-cell", artifact]),
        { link: "names-cell", artifact },
        record,
        BY_EFFECT.has(record.method),
      );
      continue;
    }
    if (payloadScoped && event !== undefined && artifact?.startsWith(`fixtures/${family.adapterId}/`)) {
      for (const payload of inputs.fixtures.payloads(artifact, event, fieldPath)) {
        add(
          JSON.stringify(["event-payload", payload.fixture]),
          { link: "event-payload", artifact, fixture: payload.fixture, provenance: payload.provenance },
          record,
          BY_EFFECT.has(record.method) && payload.provenance === "captured",
        );
      }
    }
  }
  return [...links.values()];
}

/** An `evidence` reference on the cell (ADR-0043), resolved and judged. */
export function declaredEvidence({ family, profile, id, entry, inputs }) {
  return (entry.evidence ?? []).map((reference) => {
    if (reference.scenario !== undefined) {
      const scenario = inputs.scenarios.find((candidate) => candidate.id === reference.scenario);
      if (scenario === undefined) return { reference, counts: false, problem: "no such scenario" };
      const status = scenarioStatus({ scenario, family, profile, id, inputs });
      return status.status === "decisive"
        ? { reference, counts: true }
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
    if (PLAYBACK_ARTIFACTS.has(normalizeArtifact(record.artifact)))
      return { reference, counts: false, problem: "a playback record is cited by its scenario, not directly" };
    if (!inputs.artifacts.exists(record.artifact))
      return { reference, counts: false, problem: "the artifact does not exist" };
    if (!covers(profile.range, record.version))
      return { reference, counts: false, problem: `${record.version} is outside ${profile.range}` };
    return BY_EFFECT.has(record.method)
      ? { reference, method: record.method, counts: true }
      : { reference, method: record.method, counts: false, problem: `a ${record.method} record observes no behaviour` };
  });
}

/** One rating's row: what bears on it, and the verdict. */
function auditRating({ family, profile, id, entry, kind, inputs }) {
  const drives = drivesFor({ family, profile, id, inputs });
  const records = recordLinks({ family, profile, id, kind, inputs });
  const declared = declaredEvidence({ family, profile, id, entry, inputs });
  // The strongest thing that counts, in this order: what a decisive drive or
  // a resolved declaration shows does not depend on the audit's heuristics.
  const basis = drives.some((drive) => drive.status === "decisive")
    ? "drive"
    : declared.some((reference) => reference.counts)
      ? "declared"
      : records.some((link) => link.counts && link.link === "names-cell")
        ? "record"
        : records.some((link) => link.counts)
          ? "payload"
          : undefined;
  const some = drives.some((drive) => drive.status === "partial") || records.length > 0 || declared.length > 0;
  return {
    kind,
    id,
    level: entry.level,
    verdict: basis !== undefined ? "evidenced" : some ? "weak" : "unevidenced",
    ...(basis === undefined ? {} : { basis }),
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
    const asserted = new Set([table.default, ...Object.values(table.lanes ?? {})].flat().map((entry) => entry.cell));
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
    weak: selected.filter((row) => row.verdict === "weak").length,
    unevidenced: selected.filter((row) => row.verdict === "unevidenced").length,
    // Evidenced only through the audit's own heuristics: a record naming the
    // cell, or a fixture payload. An `evidence` reference would make it explicit.
    heuristicOnly: selected.filter((row) => row.basis === "record" || row.basis === "payload").length,
  });
  const byLevel = Object.fromEntries(
    ["exact", "emulated", "approximate"].map((level) => [
      level,
      tally(rows.filter((row) => row.kind === "capability" && row.level === level)),
    ]),
  );
  return {
    schemaVersion: 1,
    policy: "report-only: ADR-0043 (proposed) is not accepted, so nothing here fails a build",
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

const shorten = (text, length = 110) => (text.length > length ? `${text.slice(0, length - 3)}...` : text);

function basisText(row) {
  const parts = [];
  for (const drive of row.drives) {
    if (drive.status === "decisive") continue;
    const why = drive.status === "inconclusive" || drive.status === "not-driven" ? ` (${shorten(drive.reason)})` : "";
    parts.push(`${drive.source === "suite" ? "test" : "scenario"} \`${drive.id}\`: ${drive.status}${why}`);
  }
  for (const link of row.records) {
    const records = link.records.map((record) => `${record.method} ${record.version}`).join(", ");
    parts.push(
      link.link === "event-payload"
        ? `payload \`${link.fixture}\` (${link.provenance}; named by ${records})`
        : `\`${link.artifact ?? "(record text)"}\` names it (${records})`,
    );
  }
  for (const reference of row.declared) {
    if (!reference.counts) parts.push(`declared ${JSON.stringify(reference.reference)}: ${reference.problem}`);
  }
  return parts.length === 0 ? "nothing" : parts.join("; ").replace(/\|/g, "\\|");
}

/** The report as Markdown: headline numbers first, then every rating short of evidenced. */
export function renderMarkdown(report) {
  const lines = [
    "# Capability evidence audit",
    "",
    `Generated by \`scripts/audit-capability-evidence.mjs\`. ${report.policy}.`,
    "",
    "## Summary",
    "",
    "Evidenced counts include, in brackets, ratings evidenced only through the audit's heuristics: a record that",
    "names the cell, or a captured fixture payload. A decisive drive or an `evidence` reference does not depend on them.",
    "",
    "| Lane | Capabilities rated | Evidenced | Weak | Unevidenced | Fields rated | Evidenced | Weak | Unevidenced |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
  ];
  const ev = (t) => `${t.evidenced} (${t.heuristicOnly})`;
  const row = (name, c, f) =>
    `| ${name} | ${c.rated} | ${ev(c)} | ${c.weak} | ${c.unevidenced} | ${f.rated} | ${ev(f)} | ${f.weak} | ${f.unevidenced} |`;
  for (const [lane, tallies] of Object.entries(report.summary.byLane))
    lines.push(row(lane, tallies.capabilities, tallies.fields));
  lines.push(row("**all**", report.summary.capabilities, report.summary.fields), "");
  lines.push("| Capability level | Rated | Evidenced | Weak | Unevidenced |", "| --- | ---: | ---: | ---: | ---: |");
  for (const [level, t] of Object.entries(report.summary.capabilitiesByLevel)) {
    lines.push(`| ${level} | ${t.rated} | ${ev(t)} | ${t.weak} | ${t.unevidenced} |`);
  }
  lines.push("", "## Capabilities evidenced only through the heuristics", "");
  for (const family of report.families) {
    for (const profile of family.profiles) {
      const selected = profile.capabilities.filter((entry) => entry.basis === "record" || entry.basis === "payload");
      if (selected.length === 0) continue;
      lines.push(
        `- ${family.lane} \`${profile.range}\`: ${selected.map((entry) => `\`${entry.id}\` (${entry.level}, ${entry.basis === "record" ? "named" : "payload"})`).join(", ")}`,
      );
    }
  }
  for (const verdict of ["unevidenced", "weak"]) {
    lines.push("", `## ${verdict === "unevidenced" ? "Unevidenced ratings" : "Weakly evidenced ratings"}`, "");
    for (const family of report.families) {
      for (const profile of family.profiles) {
        const selected = [...profile.capabilities, ...profile.fields].filter((entry) => entry.verdict === verdict);
        if (selected.length === 0) continue;
        lines.push(
          `### ${family.lane} \`${profile.range}\``,
          "",
          "| Rating | Kind | Level | What was found |",
          "| --- | --- | --- | --- |",
        );
        for (const entry of selected)
          lines.push(`| ${cellText(entry)} | ${entry.kind} | ${entry.level} | ${basisText(entry)} |`);
        lines.push("");
      }
    }
  }
  lines.push("## Covered by a scenario, asserted by no drive", "");
  for (const { scenario, cells } of report.findings.coveredNotAsserted) {
    lines.push(`- \`${scenario}\`: ${cells.map((cell) => `\`${cell}\``).join(", ")}`);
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
  const line = (name, c, f) =>
    `${name}: capabilities ${c.evidenced}/${c.rated} evidenced (${c.heuristicOnly} by heuristics only), ${c.weak} weak, ` +
    `${c.unevidenced} unevidenced; fields ${f.evidenced}/${f.rated} evidenced (${f.heuristicOnly} by heuristics only), ` +
    `${f.weak} weak, ${f.unevidenced} unevidenced`;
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

/**
 * The provenance a fixture README gives one fixture: the first provenance word
 * in the table row whose first cell names it. "unread" when no row does: the
 * READMEs are prose, and some keep no per-fixture table at all.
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
    const found = ["constructed", "schema-derived", "doc-derived", "type-derived", "derived", "captured", "observed"]
      .map((word) => ({ word, at: text.indexOf(word) }))
      .filter(({ at }) => at >= 0)
      .sort((a, b) => a.at - b.at)[0];
    if (found === undefined) return "unread";
    return found.word === "observed" ? "captured" : found.word;
  }
  return "unread";
}

/** Fixture access: the canonical payloads of one event (carrying one field) an artifact names. */
export function fixtureIndex(root) {
  const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
  const read = (value, path) =>
    path.split(".").reduce((object, key) => (object === undefined || object === null ? undefined : object[key]), value);
  return {
    payloads(artifact, event, fieldPath) {
      const path = resolve(root, artifact);
      if (!existsSync(path)) return [];
      let files;
      if (statSync(path).isDirectory()) {
        files = readdirSync(path)
          .filter((name) => name.endsWith(".canonical.json"))
          .map((name) => join(path, name));
      } else {
        const canonical = path.replace(/\.(input|canonical)\.json$/, ".canonical.json");
        files = canonical.endsWith(".canonical.json") && existsSync(canonical) ? [canonical] : [];
      }
      return files.flatMap((file) => {
        const fixture = readJson(file);
        if (fixture.event !== event) return [];
        if (fieldPath !== undefined && read(fixture, fieldPath) === undefined) return [];
        const readme = join(dirname(file), "README.md");
        const stem = file.slice(dirname(file).length + 1).replace(/\.canonical\.json$/, "");
        return [
          {
            fixture: relative(root, file).replace(/\\/g, "/"),
            provenance: existsSync(readme) ? fixtureProvenance(readFileSync(readme, "utf8"), stem) : "unread",
          },
        ];
      });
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

/** Every input the audit reads, from this checkout's sources. */
export async function loadInputs(root = ROOT) {
  register(pathToFileURL(join(root, "scripts/ts-resolve-hook.mjs")).href);
  const scripts = pathToFileURL(join(root, "scripts/")).href;
  const families = [];
  for (const [lane, entry] of Object.entries(harnessLanes)) {
    const profiles = (await import(new URL(entry.module, scripts).href))[entry.profileExport];
    const harness = (await import(new URL(entry.module.replace("profile.ts", "harness.ts"), scripts).href))[
      entry.harnessExport
    ];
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
    suiteTests: OPENCODE_V2_ASSERTIONS.map((test) => ({ ...test, lane: "opencode-v2", suite: OPENCODE_V2_SUITE })),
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
