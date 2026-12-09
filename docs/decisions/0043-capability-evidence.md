# ADR-0043: Every capability rating names its evidence

## Status

Proposed, 2026-12-08. Builds on ADR-0001 (capability levels), ADR-0008
(provenance as data), ADR-0009 (the rolling scheduled record), ADR-0010
(the scenario registry), ADR-0022 (shortfalls cite `validatedOn` artifacts)
and ADR-0027 (event field ratings).

## Context

ADR-0010 made the scenario registry the coverage contract: every cell a
profile rates must map to a scenario with a driver, and
`describeScenarioCoverage` fails CI when one does not. That checks
attribution. It does not check that the scenario's drive decides the cell on
the harness that rates it:

- a scenario may be declared inconclusive for that harness
  (`inconclusiveByHarness`);
- the drive's own skip predicate may leave the harness out (`tool-error` runs
  only on Claude Code and Copilot);
- the drive may run and still assert nothing about the cell
  (`permission-request` covers `permission.request.context.add`, and no lane
  asserts it);
- the profile may lie outside the build playback runs (Pi's `>=0.84 <1`).

The validation records that could stand in are profile-wide: a record says
what one session established in prose, and nothing ties it to a cell.

Two `exact` ratings passed every check this way. Codex
`tool.before.requestApproval` rested on a constructed fixture and a drive
declared inconclusive for Codex, and the harness fails open. Claude Code
`permission.request.context.add` rested on no Claude Code evidence at all, and
the harness drops it. Other changes re-rate those two cells. This record is
about the class.

`scripts/audit-capability-evidence.mjs` now reports it. For each rating above
`unsupported`, in every profile of every family, it lists the drives that bear
on it, what each one does on that lane, and the validation records whose
artifact path plausibly evidences it. Run against master at 1e2e250b (with
this change's three worked examples, which change no verdict):

| | Rated | Evidenced | of which by heuristics only | Weak | Unevidenced |
| --- | ---: | ---: | ---: | ---: | ---: |
| Capabilities, `exact` | 113 | 93 | 13 | 8 | 12 |
| Capabilities, `emulated` | 14 | 12 | 5 | 1 | 1 |
| Capabilities, `approximate` | 27 | 24 | 4 | 2 | 1 |
| Event fields | 107 | 86 | 72 | 21 | 0 |

The unevidenced capability ratings, per harness:

- Claude Code `>=2.0 <3`: `permission.request.context.add` (the drive asserts
  nothing about it), `context.compact.before.block` (compaction is
  inconclusive on every lane), `agent.stop.prevent` (`stop-prevent` spawns no
  subagent).
- Codex CLI `>=0.140 <1`: `tool.before.requestApproval` (inconclusive),
  `agent.stop.prevent` (not asserted).
- GitHub Copilot CLI `>=1.0.101 <2`: `tool.before.requestApproval`
  (inconclusive; a manual pty probe exists, but no record names the cell).
- Pi `>=0.84 <1`: `prompt.before.context.add`, `model.request.before.context.add`,
  `tool.before.block`, `tool.before.input.replace`, `context.compact.before.block`
  (exact), `tool.after.output.replace` (approximate), `turn.stop.prevent`
  (emulated). Playback runs 1.x, and no 0.84 record names them.
- Pi `>=1 <2`: `context.compact.before.block` (inconclusive; the compaction
  probes in `.capture/pi` do not name it).
- OpenCode v1 and v2: none.

Weak means something short of evidence was found: Codex's
`permission.request`, compaction and subagent observe cells rest on
schema-derived fixtures, Claude Code's compaction observe cells on
doc-derived ones, and OpenCode v1's compaction and session-end cells on
fixtures whose README gives no per-fixture provenance. These numbers will
move as the open profile changes (#334–#337) and the local Claude Code and
Copilot fixes merge.

"By heuristics only" counts ratings the audit links through a record that
names the cell id in a capture specific to that harness, or through a fixture
whose README row says captured. Those links are plausible, not established;
the mechanism below makes them explicit.

## Decision (proposed)

1. **What counts as evidence, per level.**
   - `exact` needs, on that harness, at a build inside the profile, one of:
     a **decisive drive** (a scheduled-lane scenario that is not declared
     inconclusive there, whose drive runs there and fails without the
     behaviour); or a **`captured` or `live-probe` record that observed the
     behaviour by effect** (the capture skill's rule: "verify effects by
     effect, never by harness output"). For an observe cell or an event field,
     a captured payload of the event is that effect.
   - `emulated` and `approximate` need the same kinds of evidence, of the
     behaviour their rationale states (ADR-0010 §3 already asserts non-exact
     cells against their rationale).
   - **Derived evidence alone caps a rating at `approximate`**, with a
     rationale naming what was not observed. That covers schema-, type- and
     doc-derived records, router logs, constructed fixtures, and another
     harness's capture. `approximate` is below the default
     `compatibility.minimum`, so an author relying on such a cell sees it, as
     ADR-0001 intends. A scenario that covers a cell is not evidence unless
     its drive asserts the cell, and a declared-inconclusive drive never is.
   - An explicit `unsupported` entry keeps ADR-0010 §4's inverted watch. Its
     own evidence is outside this record.
2. **The link is data on the rating.** `CapabilityEntry` (shared by
   `matrix` and `fields`) gains an optional `evidence` list. Each item is
   either `{ artifact, version }`, naming one of the same profile's
   `validatedOn` records, or `{ scenario }`, naming a registry scenario.
   `describeAdapterContract` resolves every reference in every profile the
   adapter declares. A record must exist on that profile, its artifact must
   exist, and its version must be inside the profile's range. A scenario must
   exist, cover the cell and not be declared inconclusive for the harness.
   Fields take records only. This is ADR-0022's rule for deviations (evidence
   is a `validatedOn` artifact) applied to ratings. No adapter needs it yet.
   Claude Code's `session.start.context.add`, `prompt.before.block` and
   `turn.stop.prevent` carry it as worked examples.
3. **What a drive asserts is reported, then moved to the registry.** The
   registry says what a scenario covers; only the drive says what it checks.
   The audit reads per-lane assertions from
   `scripts/capability-evidence-drives.mjs`, a reading of every drive in
   `harness-playback.test.ts` and of the OpenCode v2 suite's tests, pinned by
   tests to the registry and to the suites' test titles. It evaluates each
   drive's own skip predicate per lane. Before the gate, that table should
   move beside the drives (an `asserts` per scenario and lane in the
   registry), so a drive and its declaration change together.
4. **Transition.**
   - *Now, report-only.* CI runs the audit on one runner and writes the
     report to the step summary. It exits 0 whatever it finds. The contract
     validates `evidence` only where a rating declares it.
   - *Backfill.* Each profile gains `evidence` for its ratings, unevidenced
     and heuristic-only ones first. A rating that cannot be evidenced is
     re-rated through the harness-capture skill, with fresh capture where
     possible and the cap in (1) otherwise.
   - *Gate, after acceptance and backfill.* The contract requires `evidence`
     on every rating above `unsupported`, held to (1): a record of method
     `captured` or `live-probe`, or a scenario whose declared assertions
     include the cell on that lane. The audit then reads declared evidence
     only, so its heuristics retire, and it fails on an unevidenced rating.

## Consequences

- An `exact` claim that rests on nothing is visible on every run today, and
  after the gate it cannot be merged.
- A profile names its evidence next to the claim, so a reviewer checks one
  place, and a record whose artifact moves breaks the contract.
- Re-rating under the cap can lower levels that consumers rely on. That is
  the purpose: those levels were never established.
- The drive table is a second place to update when a drive changes until it
  moves into the registry. Its tests catch a renamed or removed scenario or
  test, not a changed assertion.
- Records stay profile-wide and append-only (ADR-0008, ADR-0009). An
  `{ artifact, version }` pair names a session. Two records sharing one are
  the same session's notes, and either serves.

## Alternatives considered

- **Records list the cells they establish** (`ValidationRecord.establishes`).
  That puts the link where the observation is described. But a cell's
  evidence would be scattered across records, a scenario could not be named,
  and the rolling record (ADR-0009) is rewritten by automation that would
  then rewrite claims.
- **Record ids.** Artifact and version already identify a session; ids would
  be a second key to keep unique.
- **Gating now.** 14 capability ratings are unevidenced and 22 more rest on
  heuristics. A gate before backfill would either block every change or be
  waived.
- **Derived evidence caps at `unsupported`.** That removes the capability
  outright, so a hook that relies on it fails at run time (HN401) rather than
  at build. `approximate` keeps the claim visible and fails the build under
  the default minimum.
