// Pins doc-prose version ranges to the adapter metadata. Any line in a
// tracked markdown file or example config that names a real adapter AND
// carries a semver-range literal must use that adapter's recommended range,
// a validated profile, or a complete union of complementary split profiles or
// of adjacent profiles whose bounds meet.
// The drift this catches is exactly the
// stale-range-in-docs failure that has already happened once.
//
// Deliberately scoped: patch-version literals (2.1.250 etc.) are provenance
// about past observations and never go stale, so they are not scanned; ranges
// are present-tense claims, so they are. Illustrative examples must use fake
// harness names (see AGENTS.md), which keeps this scan low-noise.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import semver from "semver";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** A clause's lower and upper bound, when it has exactly one of each. */
function twoSided(clause) {
  const lower = clause.filter((c) => c.operator === ">=" || c.operator === ">");
  const upper = clause.filter((c) => c.operator === "<" || c.operator === "<=");
  return clause.length === 2 && lower.length === 1 && upper.length === 1 ? { lower: lower[0], upper: upper[0] } : null;
}

/**
 * Whether an upper bound ends exactly where a lower bound starts: `<v` then
 * `>=v`, `<=v` then `>v`, or the tight form a partial version is written in,
 * `<v.0-0` (how semver reads `<v`) then `>=v.0` for a stable v.0. The last
 * leaves out only v.0's prereleases, which no stable build is.
 */
function meets(upper, lower) {
  if (upper.operator === "<" && lower.operator === ">=") {
    if (upper.semver.version === lower.semver.version) return true;
    const [tag, ...rest] = upper.semver.prerelease;
    return (
      tag === 0 &&
      rest.length === 0 &&
      lower.semver.prerelease.length === 0 &&
      semver.compareBuild(`${upper.semver.major}.${upper.semver.minor}.${upper.semver.patch}`, lower.semver.version) ===
        0
    );
  }
  return upper.operator === "<=" && lower.operator === ">" && upper.semver.version === lower.semver.version;
}

/** Whether any version satisfies `clause`, under semver's default (non-prerelease-inclusive) rules. */
function satisfiable(clause) {
  return semver.minVersion(new semver.Range(clause.map((c) => c.value).join(" ") || "*")) !== null;
}

export function matchesDeclaredRanges(range, declared) {
  if (declared.has(range)) return true;
  if (semver.validRange(range) === null) return false;
  const contained = declaredCoverage(declared).filter((candidate) => semver.subset(candidate, range));
  return contained.length > 0 && semver.subset(range, contained.join(" || "));
}

/**
 * Every clause the declared ranges cover, as range strings: each declared
 * clause that some version satisfies, and every join of them (below). A
 * declared clause no version satisfies, such as `>=2.0.0 <2.0.0-beta`, is
 * left out before joining: its bounds would otherwise extend a neighbour over
 * versions neither range admits.
 *
 * @param {Iterable<string>} declared
 * @returns {string[]}
 */
export function declaredCoverage(declared) {
  // A capability threshold can partition one authored profile into <v and
  // >=v, and profiles can split a build line at v. Rejoin complementary
  // clauses with identical remaining bounds, and two-sided clauses whose
  // bounds meet; neither a gap nor an arbitrary new boundary becomes declared
  // coverage. Every join is added beside the clauses it came from, never in
  // their place, until no new one appears: each clause stays available to
  // every join it can take part in, so the answer does not depend on the order
  // the ranges were declared in. Every candidate is declared coverage, so
  // keeping them all admits nothing undeclared.
  const key = (clause) =>
    clause
      .map((c) => c.value)
      .sort()
      .join(" ");
  const clauses = [];
  const seen = new Set();
  const add = (clause) => {
    if (seen.has(key(clause))) return false;
    seen.add(key(clause));
    clauses.push(clause);
    return true;
  };
  for (const value of declared) {
    if (semver.validRange(value) === null) continue;
    for (const clause of new semver.Range(value).set) if (satisfiable(clause)) add(clause);
  }
  for (let grew = true; grew;) {
    grew = false;
    const current = [...clauses];
    for (const one of current) {
      for (const other of current) {
        if (one === other) continue;
        const first = twoSided(one);
        const second = twoSided(other);
        if (first !== null && second !== null && meets(first.upper, second.lower)) {
          grew = add([first.lower, second.upper]) || grew;
        }
        const left = one.filter((a) => !other.some((b) => a.value === b.value));
        const right = other.filter((b) => !one.some((a) => a.value === b.value));
        if (left.length !== 1 || right.length !== 1) continue;
        const a = left[0],
          b = right[0];
        if (a.semver.version !== b.semver.version || a.semver.prerelease?.length !== 0) continue;
        if (
          ![
            [">=", "<"],
            ["<", ">="],
            [">", "<="],
            ["<=", ">"],
          ].some(([x, y]) => a.operator === x && b.operator === y)
        )
          continue;
        grew = add(one.filter((c) => c.value !== a.value)) || grew;
      }
    }
  }
  return clauses.map((clause) => clause.map((c) => c.value).join(" ") || "*");
}

// Lines that record what was true at a named commit, in a file that cannot be
// rewritten: an accepted decision record is immutable, so a range it reports
// from a past audit stays as written when the profile later changes. Each
// entry names one line by its file and its opening text, so every other range
// in that file is still checked.
const DATED_RECORDS = [
  {
    // ADR-0043's audit, "Run against master at 1e2e250b": the Claude profile
    // then started at 2.0.
    file: "docs/decisions/0043-capability-evidence.md",
    opening: "- Claude Code `>=2.0 <3`: `permission.request.context.add`",
  },
];

export function isDatedRecord(file, line) {
  return DATED_RECORDS.some((record) => record.file === file && line.startsWith(record.opening));
}

async function main() {
  const { defaultAdapterRegistry } = await import(new URL("../packages/cli/dist/index.js", import.meta.url).href);

  const registry = defaultAdapterRegistry();
  const allowed = new Map(
    Object.values(registry).map((adapter) => [
      adapter.id,
      new Set([
        adapter.harness.recommendedRange,
        ...(adapter.harnessFamilies ?? []).flatMap((harness) => {
          const selected = adapter.resolveTarget?.({
            id: adapter.id,
            version: harness.recommendedRange,
            delivery: "package",
            output: ".",
          }).adapter;
          return [
            harness.recommendedRange,
            ...(selected?.agentPluginProjector?.profiles ?? []).map((profile) => profile.range),
          ];
        }),
        ...adapter.supportedHarnessVersions(),
        // Projector profiles are validated ranges too, and they can be narrower
        // than the hook profile: Codex delivers plugin hooks only from 0.153,
        // while its wire fixtures are 0.148. An example exercising projection has
        // to name the narrower range, and that is accuracy rather than drift.
        ...(adapter.agentPluginProjector?.profiles ?? []).map((profile) => profile.range),
      ]),
    ]),
  );

  // Generated or deliberately version-dated files are exempt.
  const EXEMPT = [/^docs\/harness-support\.md$/, /^docs\/baseline-.*\.md$/];

  const files = execFileSync("git", ["ls-files", "*.md", "examples/*/hooknostic.config.ts"], {
    cwd: ROOT,
    encoding: "utf8",
  })
    .split("\n")
    .filter(Boolean)
    // ls-files reports index entries, which include files deleted in the
    // working tree but not yet committed.
    .filter((file) => existsSync(resolve(ROOT, file)))
    .filter((file) => !EXEMPT.some((pattern) => pattern.test(file)));

  const RANGE = /"(>=[^"]+)"|`(>=[^`]+)`/g;
  const failures = [];
  for (const file of files) {
    const lines = readFileSync(resolve(ROOT, file), "utf8").split("\n");
    lines.forEach((line, index) => {
      const ids = [...allowed.keys()].filter((id) => line.toLowerCase().includes(id));
      if (ids.length === 0) return;
      if (isDatedRecord(file, line)) return;
      for (const match of line.matchAll(RANGE)) {
        const range = match[1] ?? match[2];
        if (!ids.some((id) => matchesDeclaredRanges(range, allowed.get(id)))) {
          failures.push(
            `${file}:${index + 1}: range "${range}" does not match any current ` +
              `range for ${ids.join("/")} (recommended or validated); update it or ` +
              `switch the example to a fake harness name`,
          );
        }
      }
    });
  }

  if (failures.length > 0) {
    console.error(failures.join("\n"));
    process.exit(1);
  }
  console.log(`version-literal check: ${files.length} files clean`);
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
