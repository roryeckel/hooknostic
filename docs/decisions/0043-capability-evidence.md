# ADR-0043: Every capability rating names its evidence

## Status

Accepted, 2026-12-09, by owner decision: the policy and its rollout as
written, report-only now, then backfill, then the gate (decision 4). Proposed
2026-12-08 and revised 2026-12-09 after review. Builds on ADR-0001
(capability levels), ADR-0008 (provenance as data), ADR-0009 (the rolling
scheduled record), ADR-0010 (the scenario registry), ADR-0022 (shortfalls cite
`validatedOn` artifacts) and ADR-0027 (event field ratings).

The owner also decided two cells named below. Pi 0.84's `turn.stop.prevent`
gets a scoped capture of the continuation on 0.84.4, in a separate change.
Copilot's `agent.stop.prevent` stays a lead.

Excepted once, by owner decision, in
[ADR-0045](0045-tool-working-directory.md#the-exception-to-adr-0043): it
permits rating Codex 0.175.0's unmarked `Bash` `tool.cwd` `exact` once the
captures it requires land, although the guarantee that a remote call is marked
is source-read, not observed (decision 1).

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
- the drive may assert something weaker than the cell (`stop-prevent`, below);
- the profile may lie outside the build playback runs (Pi's `>=0.84 <1`).

The validation records that could stand in are profile-wide: a record says
what one session established in prose, and nothing ties it to a cell.

Two `exact` ratings passed every check this way. Codex
`tool.before.requestApproval` rested on a constructed fixture and a drive
declared inconclusive for Codex, and the harness fails open. Claude Code
`permission.request.context.add` rested on no Claude Code evidence at all, and
the harness drops it. Other changes re-rate those two cells. This record is
about the class.

`scripts/audit-capability-evidence.mjs` reports it. For each rating above
`unsupported`, in every profile of every family, it lists:

- the evidence the rating cites;
- the drives that bear on it and what each is declared to do on that lane;
- the validation records that name it.

Run against master at 1e2e250b with this change:

| | Rated | Evidenced | by cited evidence | by a drive declared decisive | by a captured payload | Leads | Weak | Unevidenced |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Capabilities, `exact` | 113 | 99 | 14 | 75 | 10 | 2 | 8 | 4 |
| Capabilities, `emulated` | 14 | 12 | 1 | 6 | 5 | 0 | 1 | 1 |
| Capabilities, `approximate` | 27 | 25 | 6 | 19 | 0 | 1 | 1 | 0 |
| Event fields | 107 | 86 | 0 | 14 | 72 | 0 | 21 | 0 |

Each evidenced rating is counted once, under the strongest basis it has. A
lead is a captured or live-probe record whose text, or whose artifact for that
harness, names the cell id. It is not evidence. The first version of the audit
counted it as evidence. It then reported Codex `permission.request.block` as
evidenced through `.capture/codex-plugin-hooks/README.md`, which lists that
cell under "Not established". Of the 129 capability ratings that version
counted as evidenced, seven rested only on such a mention. Four more counted on
`stop-prevent`'s drive, which shows nothing on those lanes. Corrected, 118
were evidenced. This change cites the probes that observed 18 more, each
checked against its passage, which brings the count to 136.

The unevidenced capability ratings:

- Claude Code `>=2.0 <3`: `permission.request.context.add` (the drive asserts
  nothing about it), `context.compact.before.block` (compaction is
  inconclusive on every lane).
- Codex CLI `>=0.140 <1`: `tool.before.requestApproval` (inconclusive),
  `agent.stop.prevent` (`stop-prevent` spawns no subagent, and
  `.capture/codex-output` drove `Stop` only).
- Pi `>=0.84 <1`: `turn.stop.prevent` (emulated). Its only probe counted two
  `agent_start` events, from a launcher that split multiword prompts into
  separate submissions, which `.capture/pi/README.md` says invalidates cadence
  conclusions. With the prompt intact, 0.84.4 printed the first reply and
  exited after one request. The profile rationale now marks the continuation
  as unverified. It needs a scoped 0.84 capture of the continuation, or a
  lower rating.

The leads, deliberately not cited:

- Codex `permission.request.block`: the capture names it under "Not
  established".
- OpenCode v1 `context.compact.before.context.add`: the capture names it only
  in the question it set out to answer.
- Copilot `agent.stop.prevent`: the capture's effect table shows it, but no
  record says which session observed it.

The weak ratings rest on fixtures that observed nothing:

- Codex's permission, compaction and subagent observe cells and their 13
  fields rest on schema-derived fixtures.
- Claude Code's compaction observe cells, and five compaction and permission
  fields, rest on doc-derived ones.
- OpenCode v1's session-end and compaction observe cells, and three
  correlation fields, rest on fixtures whose README gives no per-fixture
  provenance.

These numbers will move as the open profile changes (#334–#337) and the
local Claude Code and Copilot fixes merge.

### A coverage gap: `stop-prevent`

The `stop-prevent` drive (`harness-playback.test.ts`) counts model requests.
On Claude Code, Codex and Pi it accepts two, which its own script (a tool call,
then a completion) produces with no prevention at all. On Copilot and
OpenCode v1 it requires a third, but does not check that the third carries the
prevention reason. No lane runs a control without the hook. So it decides
`turn.stop.prevent` nowhere, and the drive table declares it `partial` on
every lane. The OpenCode v2 suite's stop test does require the reason in a
later request, and stays decisive. Elsewhere the rating now cites a capture:
Claude Code's and Codex's counted stop dispatches against an exit-2 control,
and Copilot's, OpenCode v1's and Pi 1.x's saw the prevention start another
turn. Pi 0.84 has no such capture (above). Making the drive decisive changes
the playback
test: it must require the reason in a later request, or run a no-prevention
control. That is outside this record.

## Decision

1. **Evidence confidence is separate from fidelity.** A level says what the
   behaviour is (ADR-0001). Evidence says how that is known. A level never
   encodes doubt. Each piece of evidence has one confidence:
   - **observed**: a **decisive drive** on that harness, at a build inside the
     profile. That is a scheduled-lane scenario not declared inconclusive
     there, whose drive runs there and fails without the behaviour. Or a
     `captured` or `live-probe` record that observed the behaviour by effect
     (the capture skill's rule: "verify effects by effect, never by harness
     output"). For an observe cell or an event field, a captured payload of
     the event is that effect.
   - **documented**: a weaker record, `doc-derived` or `router-log`, that
     states the specific reduced behaviour a non-exact rating's rationale
     claims. It supports that rating, and nothing above it.
   - **unverified**: an effect inferred only from a schema or type
     definitions, or from another harness's evidence. It supports no rating.

   `exact` needs observed evidence. `emulated` and `approximate` need
   observed evidence of the behaviour their rationale states, or documented
   evidence of that specific reduced behaviour. A rating with only
   unverified evidence is re-rated by what has been observed: captured through
   the harness-capture skill, or rated `unsupported` when nothing has been.
   It is not lowered to `approximate` to signal doubt. A scenario that covers
   a cell is not evidence unless its drive asserts the cell on that lane. A
   declared-inconclusive drive never is. An explicit `unsupported` entry
   keeps ADR-0010 §4's inverted watch, and its own evidence is outside this
   record.
2. **The link is data on the rating.** `CapabilityEntry`, shared by `matrix`
   and `fields`, gains an optional `evidence` list. Each item is
   `{ record: id }` or `{ scenario }`.
   - `ValidationRecord` gains an optional `id`, unique within its profile.
     Records are append-only (ADR-0008), so an id, once given, names one
     observation for good.
   - Artifact and version are not an identity. One session often leaves
     several records: Copilot's probes share `.capture/copilot/README.md` at
     1.0.101, and Pi's legacy ones share `.capture/pi/README.md` at 0.84.4.
   - The rolling scheduled-playback record is rewritten by automation
     (ADR-0009). It, and any other playback record, is never cited: playback
     is cited by its scenario. A playback record is one whose artifact is, or
     lies inside, `.capture/harness-playback` or one of the two playback
     suites. The contract and the audit share that rule
     (`packages/testkit/src/playback-records.ts`).

   `describeAdapterContract` resolves every reference in every profile the
   adapter declares, cited or not:
   - ids are unique within each profile;
   - a record reference names exactly one record, which is not a playback
     record, whose artifact exists, and whose version is inside the
     profile's range;
   - a scenario reference names a scenario that exists and is not declared
     inconclusive for the harness. It covers the cell, or, for a field, the
     field's event's observe cell.

   This is ADR-0022's rule for deviations (evidence is a `validatedOn`
   artifact) applied to ratings. 21 capability ratings cite evidence today.
   Claude Code's are the worked examples. Pi's legacy profile, at builds
   playback never runs, cites its 0.84.4 probes for six cells.
3. **What a drive asserts is declared today, and must move beside the drive
   before any gate rests on it.**
   - The audit reads per-lane assertions from
     `scripts/capability-evidence-drives.mjs`. It evaluates skip predicates
     parsed from `harness-playback.test.ts`.
   - Both are readings, not checks. Deleting an assertion from a drive leaves
     the table and its tests green: the review removed the OpenCode v2
     suite's compaction-context assertion, and every audit test still passed.
   - The parser re-runs each predicate against each profile, with substituted
     bindings. Playback resolves it at the reference build.
   - The report labels these classifications "declared" and says why.

   The prerequisite for the gate has two parts. First, an importable module of
   stable drive ids and lane predicates, which the playback suites themselves
   use. Second, assertion metadata, field assertions included, kept with the
   executable checks: each check registers the cell it decides when it runs.
   A drive's declaration then cannot drift from what it checks, and no test
   source is parsed. This change does not do it, because it rewrites the
   playback suites, which it leaves untouched.
4. **Transition.**
   - _Now, report-only._ CI runs the audit on one runner after the build,
     because the profiles import agent-plugin's built `dist`. The step is
     advisory (`continue-on-error`) and writes the report to the step
     summary. The script exits 0 whatever it finds. Its own test, in
     `pnpm test` on every runner, fails if it breaks. The contract validates
     `evidence` wherever a rating cites it.
   - _Backfill._ Each profile cites evidence for its ratings, unevidenced,
     lead and weak ones first. A lead becomes a citation only after its
     passage is read and shows the behaviour. A rating that cannot be
     evidenced is re-rated under (1) through the harness-capture skill.
   - _Gate, after acceptance, (3) and backfill._ The contract requires
     evidence on every rating above `unsupported`, of the confidence (1)
     requires for its level. The audit then reads cited evidence only, its
     heuristics retire, and it fails on an unevidenced rating.

## Consequences

- An `exact` claim that rests on nothing is visible on every run today, and
  after the gate it cannot be merged.
- A profile names its evidence next to the claim, so a reviewer checks one
  place. A cited record that disappears, or loses its id, breaks the contract.
- Re-rating an unverified claim changes what an author's build reports. Under
  the default policy (`minimum: "emulated"`, `onBelowMinimum: "error"`,
  `optionalUnavailable: "info"`):
  - A **required** capability rated `approximate` or `unsupported` fails the
    build with HN201. For `approximate`, an author can lower `minimum` or set
    `onBelowMinimum: "warn"`. For `unsupported`, nothing allows it.
  - An **optional** one below the minimum reports HN102, as information, and
    `ctx.capabilities.has(...)` is false. Only a hook that returns the effect
    anyway hits HN401, when the effect reaches dispatch.
  - A declared **field** reports HN108 (ADR-0027): an error where the target
    never produces it, and the `onBelowMinimum` severity where it is below the
    minimum.

  That is the purpose: those levels were never established.
- The drive table is a second place to update when a drive changes until (3).
  Its tests catch a renamed or removed scenario or test, not a changed or
  deleted assertion.
- Records stay profile-wide and append-only (ADR-0008, ADR-0009). An id is
  added once and never reused.

## Alternatives considered

- **Records list the cells they establish** (`ValidationRecord.establishes`).
  That puts the link where the observation is described. But a cell's
  evidence would be scattered across records, and a scenario could not be
  named.
- **Cite a record by `{ artifact, version }`**, as the first version of this
  record did. The pair is not unique, and a citation of the rolling record
  breaks each time the recorder advances it.
- **Count a record that names the cell.** The first version of the audit did,
  and reported a cell as evidenced through the README that lists it as not
  established. A text match says where to read, not what was observed.
- **Derived evidence caps a rating at `approximate`**, as the first version
  of this record proposed. It mixed confidence into fidelity: an
  `approximate` rationale would describe a difference nobody observed. And
  it gave no build-time advantage. Under the default policy a required
  `approximate` fails with HN201 just as a required `unsupported` does, and
  an optional one is unavailable either way.
- **Gating now.** Five capability ratings are unevidenced, three are leads,
  ten are weak, and 21 fields are weak. Nor are the drive classifications
  checked yet (3).

## Amendment — 2026-12-10: pi 0.84 stop prevention is evidenced

The scoped capture the owner decided on for Pi `>=0.84 <1`
`turn.stop.prevent` (Status, and the unevidenced list in Context) was made on
0.84.4, Windows, 2026-12-09 (`.capture/pi/README.md`, "Stop prevention on
0.84.4"). With the prompt intact, the generated extension's prevention
continued the session over RPC and in the interactive TUI, where the next
model request carried the reason, and print mode exited before that request.
The cell is now `approximate` by that observation, and cites it
(`pi-stop-prevent-0.84.4`) with the abort-prevent and settle-delivery probes
on the same build. It is no longer unevidenced; the lists above record the
audit as it ran.
