# Harness watch: scheduled harness-version compatibility automation

`.github/workflows/harness-watch.yml` keeps harness compatibility current
without manual polling: it detects newer harness builds on npm, verifies them
with the model-free playback suite, records passes into the rolling
scheduled-playback record, and files deduped issues on failures. Human
attention shrinks to approving a one-line PR or acting on a drift issue.

Implementation plan: repository issue #1. The policy decisions this page
summarizes live in ADR-0008 (version facts have one home), ADR-0009 (one
mutable rolling record), and ADR-0010 (capability coverage policy).

For a release rehearsal, dispatch the candidate branch with `harness=opencode-v2`,
pin `version` to the v2 reference build from adapter metadata, set `dry_run=true`,
and leave `force_llm=false`. Verification and free drift capture run; record,
issue, and comment writers are skipped. Inspect the run's verification summary
and uploaded drift artifacts. This does not advance either family's rolling
record. The local lane tests exercise record advancement in a scratch copy and
check that v1 remains unchanged.

## Lanes and costs

| Lane | Job(s) | Cost | What it establishes |
| --- | --- | --- | --- |
| Detect | `detect` | Free, secret-free | npm dist-tag `latest` vs the playback baseline per harness |
| Playback verify | `verify` | Free, secret-free | The newer build passes model-free playback (artifact discovery, rewrite/block markers, lifecycle events) |
| Record | `record` | PAT job; never runs harness code | Pass → rolling `live-probe` record + PR; range exit → deduped issue |
| Report | `report-failure` | `GITHUB_TOKEN` only | Deduped failure issue with a runbook |
| Surface detect | `surface-detect` | Free, secret-free | npm dist-tag `latest` vs each lane's committed surface snapshot (not the playback baseline) |
| Surface | `surface` | Free, secret-free, read-only | That build's published hook/plugin surface (declarations, schemas) vs the committed snapshot; never a gate |
| Report surface | `report-surface` | `GITHUB_TOKEN` (issues) only | One issue per lane, commented when findings change; a lane-level incident for persistent extraction failure, closed on recovery |
| Drift | `drift` | Free (playback transport) / paid (`force_llm`) | Capture-compare of a real harness session's native hook payloads against committed fixtures |
| Publish | `publish-verdict` | `GITHUB_TOKEN` only | Verdict writer: step summary + PR/issue comment + reconciliation |
| Merge | `automerge`, `automerge-resume` | PAT and a read-only `GITHUB_TOKEN`; opt-in, never runs PR code | Validation-only diff gate, branch updates, required checks, serial squash merges |
| Re-run | `automerge-rerun` | `GITHUB_TOKEN` (Actions write) only; no dependencies | Re-runs the required jobs `automerge` found no hosted runner took |

The drift lane's two transports (issue #1 §6–7):

- **`playback` (default, free)** — `scripts/drive-capture-session.mjs` starts
  the loopback model server (`startModelPlayback`) and drives the installed
  harness with the committed tee-capture templates (`.capture/claude/`,
  `.capture/codex-capture/`, `.capture/opencode-capture/`, and
  `.capture/copilot/`) attached. The
  harness is real and its hook payloads are real native output; only the
  model side is scripted. No secrets, no spend.
- **`llm` (paid, `force_llm` dispatch only)** — same session shape, but the
  model side is the owner's OpenAI-compatible endpoint through a pinned
  LiteLLM sidecar (`/v1/messages` and `/v1/responses` translation; the driver
  probes each path first and degrades to exit 5 inconclusive on probe failure).
  The sidecar remains on the runner host while the harness runs in a
  restricted Docker container with a read-only workspace mount; the container
  receives only the host-gateway proxy URL and a disposable local proxy
  credential, never the upstream API key. What only this lane establishes:
  how a real model's tool-call emission patterns flow through the real
  provider path into hooks (the repo's codex router history shows these vary
  by model).

Pi's free drift lane can be reproduced with
`node scripts/drive-capture-session.mjs pi --transport playback` after bundling.
It uses an isolated project and agent home, the passive `.capture/pi/` tee,
and the same loopback provider as Pi playback. Captures stay under the printed
scratch path; expected lifecycle and bash events are compared with Pi fixtures.
Pi's `llm` driver uses the same provider extension against the local LiteLLM
proxy. A loopback proxy test verifies the wiring; a failed proxy probe reports
exit 5 (inconclusive). The scheduled paid route has not yet been run.
A direct Halogen Qwen live-provider check passed on the reference build;
its procedure and limits are recorded in [the Pi capture notes](../.capture/pi/README.md).
Its rolling record is maintained by the same recorder as the other lanes.

Copilot's free drift lane runs
`node scripts/drive-capture-session.mjs copilot --transport playback` after
bundling. It creates a disposable repository, writes the teeing hook file at
`.github/hooks/drift.json`, and drives `copilot --trust-folder` against the
loopback chat-completions provider through BYOK (`COPILOT_PROVIDER_*`); no GitHub
login or provider credential is involved. The comparator infers a camelCase
payload's native event from its shape, because those payloads do not name one.
Its `llm` transport uses the same local LiteLLM proxy path as the other
chat-completions lanes.

## What automation edits — and what it never touches

Automation writes exactly two things on a pass:

1. **The rolling scheduled-playback record** — the single marker-delimited
   `validatedOn` entry in the adapter profile, rewritten in place by
   `scripts/record-playback-validation.mjs` (ADR-0009). Evidence class stays
   `live-probe`; `.capture/harness-playback/` stays the artifact.
2. **`docs/harness-support.md`** — regenerated (`scripts/
   generate-harness-support.mjs`); it is generated, never hand-edited
   (ADR-0008).

The surface lane writes nothing to the repository: its committed snapshots
are refreshed only by reviewed human PRs.

Automation never moves `referenceVersion`, `fixtureDir`, `recommendedRange`,
or profile `range`. Copilot's [direct Agent Plugins checks](../.capture/agent-plugins-copilot/README.md)
add up to 27 loopback drives on newer builds. Each of three install
paths checks the standard export, a named package with native session and
prompt hooks, and portable `Stop` beside native session hooks, stop hooks
or both. Four more cases per path exercise native stop hooks when neither
plugin declares portable `Stop`. Each runs with or without a native session
hook and with or without a native prompt guard.
Each combination starts at its first verified build.
Only reviewed per-build evidence
enables `checkAgainst` or mixed native delivery. The Codex lane also drives
[translated SessionStart packages](../.capture/agent-plugins-boundaries/README.md#translated-packages)
from the first verified build onward. It installs two packages, resumes,
updates one installation and completes a delegated task. A second drive
adds native session and prompt hooks, two prompt denials and a failed
native dispatcher. Claude and Codex both run these checks and the
translated `Stop` drives with and without native hooks. A further
[mixed package drive](../.capture/agent-plugins-boundaries/README.md#native-and-translated-stop-in-one-package)
checks native `turn.stop` beside both translated events, starting at
the first build with both coexistence records. Each drive starts at its own first verified build.
A newer client runs the latest verified artifact. A rolling record
cannot enable any of these routes.
A build outside every profile range exits the record
script with code 3 and files a **range-extension issue** instead — range
extension is a human decision backed by real captures (harness-capture
skill). Unrelated narrow records (a router-log, a scoped live-probe) never
raise the playback baseline; one narrow probe must not suppress a full
scheduled run.

## Triggers

- `schedule: cron "23 5 * * 1"` — weekly, Monday 05:23 UTC, off-minute.
- `workflow_dispatch` with inputs `harness` (filter), `version` (pin a build
  under test, overriding the dist-tag), `force_llm` (enables the paid drift
  transport), and `dry_run` (skips record, issue, PR, and comment writers).

Scheduled workflows are disabled by GitHub after 60 days of repository
inactivity; the dispatch backstop is the documented recovery (`Actions →
Harness watch → Run workflow`). The `detect` job no-ops on forks.

## The verify leg, in detail

Per harness (matrix from detect's `--matrix` output):

1. `pnpm install --frozen-lockfile` for the workspace toolchain.
2. `npm install -g --ignore-scripts <pkg>@<latest>` installs the newer build
   with one retry for registry flakiness. Package lifecycle scripts stay
   disabled during installation; the workflow then invokes the package-owned
   bootstrap explicitly for Claude and OpenCode, while Codex and Copilot need
   none. Keeping those steps explicit preserves a secret-free failure boundary
   and makes a missing harness binary an `install-failure`, not behavior drift.
   Checkout still uses `persist-credentials: false`.
3. SDK + CLI bundles. For opencode-v2, the pinned ripgrep's cache, keyed as
   in ci.yml.
4. **Prepare** (`id: prepare`), while the job still has network:
   `prepare-offline-playback.mjs <harness> --version <latest>
   --check-online`. It first proves the network probe sees the network here
   (the positive control), then fetches what the playback would otherwise
   fetch: the pinned ripgrep for opencode-v2, and for opencode-v1 the npm
   cache for `@opencode-ai/plugin@<latest>`.
5. **The playback suite without network**: `scripts/without-network.sh pnpm
   exec vitest run …`, with `HOOKNOSTIC_PLAYBACK=<harness>`,
   `HOOKNOSTIC_PLAYBACK_VERSION=<latest>` and `HKN_RIPGREP_DIR`, all three
   required by the isolation check that runs first ("Network isolation in
   CI" in `docs/testing.md`). It is CI's own playback job, in the same
   loopback-only namespace, except for the version override.
   OpenCode additionally receives scratch-only XDG config, data, state and
   cache homes; before each drive, the exact-version `@opencode-ai/plugin`
   dependency is installed `--offline`, from the prepared cache, into both its
   project `.opencode/` directory and redirected config directory. This avoids
   OpenCode's non-interactive dependency wait without changing the user's
   global harness installation, config or session store.
6. Model credentials blanked; checkout runs `persist-credentials: false` so
   the installed package can never read a token.

The outcome flows downstream via an uploaded artifact
(`watch-outcome-<harness>.json`), because GitHub matrix jobs share one
`outputs` map. Every consumer compares it only with `pass`, but the class
tells the reader where to look:

| Outcome | Meaning |
| --- | --- |
| `pass` | the playback passed without network |
| `playback-failure` | the playback failed: behavior drift, **or a newer build that now needs the network**. That is the intended early warning: under the block such a build fails here, before a reference bump would make ci.yml fail. The log's failing test and the isolation check's lines tell which. |
| `prepare-failure` | the prepare step failed with network: the positive control, the ripgrep fetch, or the plugin dependency at this version |
| `install-failure` | the build did not install or bootstrap: a packaging problem |

Known driver limitations are separate from that pass/fail outcome. The suite
writes each applicable limitation and capability-cell list to the verify job's
GitHub step summary as **Inconclusive scenarios**. They do not become passing
coverage merely because Vitest skips the corresponding driver; a decisive
claim still requires the relevant captured live procedure.

## The record leg, in detail

Gated on the outcome artifact being `pass`; never installs or runs the
harness. Sequence per harness:

1. **Idempotency**: if the open `harness-watch/<harness>` PR already names
   `<latest>`, skip.
2. `scripts/record-playback-validation.mjs <harness> <latest> --date <UTC-date>` — guards in
   order: exit 3 = outside every profile range → range-extension issue (filed
   with `GITHUB_TOKEN`; the PAT deliberately has no Issues scope) and stop;
   exit 4 = baseline not advanced (already recorded / pinned-older dispatch)
   → clean skip, not a failure; exit 0 with `outcome=noop` on stdout = the
   idempotent rerun → skip the commit leg (a forced no-op must not reach
   `git commit` with an empty index); exit 0 otherwise = record written.
3. Gates: `pnpm build`, regenerate `docs/harness-support.md`, `pnpm lint`,
   `pnpm test` — each exit code captured explicitly.
4. Commit `chore(harness-watch): record <harness> <latest> playback
   validation` to branch `harness-watch/<harness>` (force-pushed, one branch
   per harness), open or update the PR (PAT), label `harness-watch`. Save the
   same independently chosen date, harness, and version in a
   `watch-record-<harness>-<version>` artifact, retained for 90 days.
5. Merging is a separate coordinator job after verification, record creation,
   drift, and verdict publishing finish. It is off by default; see below.

All `gh` calls in this leg authenticate with `HARNESS_WATCH_PAT` (fine-grained:
this repository, Contents RW + Pull requests RW) because a branch pushed with
the default token does not trigger CI. The PAT needs no Issues scope: issue
steps override `GH_TOKEN: ${{ github.token }}` per step.

## Automatic merges (opt-in)

Set the repository variable `HARNESS_WATCH_AUTOMERGE=true` to enable the
`automerge` job. Leave it false to keep manual merging. This coordinator uses
the normal protected squash-merge API; GitHub's repository-level **Allow
auto-merge** setting is not required. It does not register persistent GitHub
auto-merge requests that could later merge a contributor's additional code.

The coordinator runs trusted code from the workflow run's commit, with
`HARNESS_WATCH_PAT` (Contents RW + Pull requests RW). Candidate PR content is
read as text and never executed. Artifact, run and job reads use the job's
`GITHUB_TOKEN` (`WATCH_JOB_TOKEN`), with Actions read and Checks read
permission; the PAT needs no additional permissions. Both credentials reach
the merge step alone, never `pnpm install` or the third-party steps. Merging
and branch updates go through the PAT; the coordinator sets no labels and
dispatches no workflow. It processes the detected lanes serially:

1. Require this run's matching successful playback outcome and a matching
   `clean` drift artifact with exit code 0, whatever the jump: drift runs for
   every lane whose playback step ran, patch jumps included. Missing,
   inconclusive, failed, or mismatched evidence holds the PR; the
   [failure runbook](#failure-runbook) (item 7) says how to release a hold.
2. Find the matching open, non-draft, same-repository `harness-watch/<harness>`
   PR with the generated title and `master` base. Compare its complete diff:
   exactly the lane's profile and `docs/harness-support.md` may change. The
   profile must equal the recorder's output with only an advancing verified
   version and its trusted recorded date; the document must contain exactly
   the corresponding row replacement. The date comes from the recorder
   artifact, never from the candidate. Only this repository's harness-watch
   runs on `master`, triggered by schedule or dispatch, can supply it.
   Code changes, capability/range changes, other documentation
   changes, and missing or ambiguous prior rows require manual review.
3. Update a branch that is behind `master`, using its expected head SHA. Wait
   for the update's merge commit, then its fresh required checks. Check all
   required states; only the deliberately skipped Renovate readiness check is
   allowed to skip. An empty or partially registered check set keeps polling;
   GitHub must also report the PR ready to merge. Keep strict branch
   protection enabled.

   A cancelled required job holds the PR, with one exception: a job GitHub
   cancelled because no hosted runner took it. Such a job ran no steps on no
   runner, and carries GitHub's failure annotation "The job was not acquired
   by Runner of type hosted even after multiple attempts". Re-running a job
   takes Actions write, which also lets a token cancel, dispatch and delete
   runs, so the coordinator's token cannot do it. Once the job's workflow run
   has finished, `automerge` stops at that lane and hands the job to
   `automerge-rerun`, the only job with Actions write. That job installs
   no dependencies and runs one script that imports only Node built-ins
   (`scripts/rerun-harness-watch-jobs.mjs`). Then `automerge-resume`, as
   read-only as `automerge`, starts at the same lane and waits over, on the
   PR, head SHA and branch-update count `automerge` recorded: a push or a
   new PR during the hand-off holds the lane. A re-run GitHub refuses holds
   that lane too, and the later lanes are still checked. This
   happens once per lane. A second such cancellation, any other
   cancellation, or a failed check beside it still holds the PR. A batch
   gets one re-run: a later lane that needs one is held for the next run.
   Each re-run is listed in the step summary.
4. Re-read the PR, base, and content immediately before merging, and squash
   only the checked head SHA. A concurrent contributor push holds the PR;
   a moving base triggers another freshness check. GitHub remains the final
   authority on branch protection. A conflict, refusal, or timeout leaves the
   PR open, with the reason in the job log and step summary.

Each lane polls at most 100 times, 15 seconds apart, with at most three branch
updates; `automerge-resume` starts the re-run lane's 100 over. These 25
minutes outlast GitHub's own wait for a hosted runner: it cancelled such jobs
15 to 19 minutes after they queued (2026-11-30 and 2026-12-07). Each
coordinator job has a 180-minute ceiling for its lanes, so a slow lane does
not cut off the lanes after it. Held lanes do not prevent other eligible lanes from being checked.
The next scheduled run can retry a still-open matching PR even when record
creation skipped it as already present, using the original recorder artifact.
Missing or expired recorder evidence requires manual review, including PRs
created before these artifacts were introduced. Turn the variable off to stop future
coordinator jobs; cancel an already-running job separately if necessary.

Initial activation remains an explicit repository configuration change after
reviewing this workflow. It does not extend ranges, promote fixture provenance,
or resolve drift issues such as unsupported major releases automatically.

## The drift lane, in detail

Gate (per harness): every lane whose playback step ran, passed or failed,
patch jumps included, and any rehearsal or `force_llm` dispatch; the free
playback transport unless `force_llm`. A patch build can change a native
payload as much as any other. Copilot added tool call ids to its tool events in
1.0.106, a patch release, and the earlier gate (a playback failure or a
non-patch jump) never compared that build's payloads. An install or prepare
failure never started playback, so drift is skipped there, although verify
uploads an outcome for it. A clean verdict is now part of every record PR's
merge evidence (step 1 above). `drift` runs with `contents: read` only — it posts nothing and
executes third-party harness code; `publish-verdict` owns every write. The
job's steps:

1. Gate on the verify outcome artifact's `stepOutcome`: run when the playback
   step ran (`success` or `failure`), or for a `dry_run` or `force_llm`
   dispatch. A skipped or absent playback step (an install or prepare
   failure), or no artifact, does not run it.
2. Bundle the workspace on the runner, install the pinned LiteLLM dependency
   before injecting its upstream key, then start the installed harness inside
   `node:<playback version>-bookworm` (from `.github/node/playback/.node-version`).
   - The third-party harness package is installed there with
     `--ignore-scripts`, the repository is mounted read-only, the throwaway
     `/drift` directory is the only writable mount, and no Docker socket is
     mounted.
   - The container runs as the image's unprivileged `node` user with an init
     process. Claude refuses the driver's permission-bypassing session when
     run as root.
   - Claude and OpenCode then run their package-owned bootstrap explicitly;
     Codex and Copilot need none.
   - For OpenCode, the driver also pre-seeds the exact-version plugin
     dependency into its project and redirected config directories, both
     under the throwaway capture root.

   The two transports differ:
   - **playback** (offline by intent) runs two containers.
     - Phase 1, on the bridge network, installs into `/drift/prefix`, with
       npm's cache in `/drift/npm-cache`. It runs the bootstrap, then
       `prepare-offline-playback.mjs <harness> --version <latest>
       --check-online`, which fetches the pinned ripgrep into
       `/drift/ripgrep` and warms OpenCode v1's npm cache. If it fails, no
       drive runs. The verdict uses verify's labels, whatever the code:
       `install-failure` if the install or bootstrap failed,
       `prepare-failure` if the prepare did (phase 1 marks
       `/drift/installed` between the two).
     - Phase 2 runs with `--network none`, so only loopback, where the
       driver's model server is. It gets the same prefix (on `PATH`), cache
       and `HKN_RIPGREP_DIR`, and `HOOKNOSTIC_PLAYBACK_NETWORK=none`, so the
       plugin dependency installs `--offline`. Its `--dns-option timeout:0
       --dns-option attempts:1` make a lookup fail at once, as the Linux
       wrapper's namespace does: musl, which codex is built against,
       otherwise waits 5 s a lookup. It runs
       `scripts/assert-no-network.mjs --offline --dns-timeout 0` first, so a
       drive that needs the network fails, and so does a resolver option
       Docker wrote but nothing honours: Docker does not check them ("Network
       isolation in CI" in `docs/testing.md`).
       That phase 2 needs nothing fetched is measured, not assumed: each of
       the six harnesses completed its drive this way at its newest build
       (`.capture/network-egress`, "Drift's two phases, every harness,
       locally"). A later build that does need the network shows as a drive
       failure here.
   - **llm** (online by design) runs one bridge container that installs and
     drives, because the harness talks to the owner's model through the
     LiteLLM sidecar. LiteLLM stays outside that container, so its upstream
     credential cannot be read by the harness.
3. The drive runs `node --experimental-strip-types
   scripts/drive-capture-session.mjs <harness> --transport playback|llm
   --scratch ...`; its exit code is captured, never propagated: 0 clean,
   **4 drift**, **5 inconclusive**, and 6 (drive failure) are all reportable
   outcomes, and so are phase 1's `install-failure` and `prepare-failure`.
   Every consumer compares
   the verdict only with `clean`. Under `always()` the job uploads `drift-verdict-<harness>.json`,
   the complete driver report, and the raw captures.

   Sessions run in the `--scratch` folder, except OpenCode v2's, which runs in
   `<scratch>/project`. Every lane's records go to `<scratch>/captured`,
   except OpenCode v1's, which go to `<scratch>/.opencode/plugins/captured`.
   For the tees that record beside themselves, the driver clears any inherited
   `HKN_CAPTURE_DIR`; the Pi and OpenCode v2 drives set it to
   `<scratch>/captured`. The driver resolves a relative `--scratch` against its
   own working folder (`.capture/README.md`).
4. The driver reuses `startModelPlayback` from
   `packages/cli/test/harness-playback.ts` outside vitest via module-loader
   hooks (`scripts/ts-resolve-hook.mjs` + `scripts/vitest-stub.mjs`), copies
   the committed tee templates into the scratch dir (instantiating the Codex
   `${CAPTURE_DIR}` hooks template), drives the harness with the same
   provider wiring the playback lane uses (Codex: `wire_api="responses"` +
   project trust + `git init`; OpenCode: `PWD` trap, `.opencode/plugins/`
   load location, and exact-version dependency bootstrap in scratch), flattens
   the tee's `.jsonl` for the comparator, and exits
   with the comparator's verdict code.

**Advisory for evidence, a gate for automerge.** The drift lane never writes
fixtures and never upgrades provenance — a "clean" verdict is a confidence
note, not captured evidence; drift routes humans to the harness-capture skill.
It does gate automatic merging: the coordinator merges a record PR only with a
matching clean verdict, so a drift, inconclusive or missing verdict holds the
PR until a maintainer releases it ([failure runbook](#failure-runbook), item
7). Advancing the baseline while only filing an issue would record
compatibility before anyone reviewed the change. The procedure and its
provenance boundary are recorded in `.capture/harness-drift/README.md`. The
OpenCode 1.18 fixtures the drift session exercises (`chat-message`,
`session-created`, `session-idle`, `tool-before`, `tool-after`) are captured
on 1.18.33, promoted from a reviewed drift artifact
(`.capture/harness-drift/promote-opencode-v1.mjs`); other 1.18 variants the
session does not exercise keep their recorded provenance.

## The surface lane, in detail

Playback and drift replay what the adapters already use, so neither sees an
upstream **addition**: a new hook event, output field, decision value, tool,
or plugin context member. The surface lane reads a build's published hook
surface and diffs it against a committed snapshot in
`.capture/harness-surface/<lane>.json`. Sources, provenance classes,
normalization, limits and measured cost are recorded in
[that directory's README](../.capture/harness-surface/README.md).

1. `surface-detect` plans the checks on its own, beside `detect`. It runs
   `node scripts/harness-surface.mjs --matrix`, and a lane is included while
   npm's `latest` is newer than the version of its committed snapshot. The
   playback baseline is not consulted. A build that playback has already
   recorded stays eligible until a human refreshes the snapshot, so a failed
   surface check is retried on the next run. Dispatch inputs reach the step
   as environment variables.
2. `surface` runs once per planned lane with `contents: read`, no secrets, no
   job token in its environment, and `persist-credentials: false`. Lane and
   version arrive as environment variables and are checked before use.
   The extractor fetches exact registry coordinates (`npm pack`, or a
   lockfile checked registry-only and then `npm ci --ignore-scripts`) and the
   Codex release tag's schema directory (one sparse Git fetch). It streams
   every archive through bounded, validated readers into a fresh run
   directory, and never runs the harness.
3. `node scripts/harness-surface.mjs <lane> --version <latest> --compare
   .capture/harness-surface/<lane>.json`: exit 0 `unchanged`, 4 `changed`,
   anything else `extraction-failure`. Fetches retry three times inside the
   extractor, and a failed extraction is attempted once more a minute later.
   For 0, 4 and 6 the extractor writes `surface-verdict-<lane>.json` itself.
   This small file holds the verdict, its exit code and, for a change, the
   baseline, the entry count, the findings' fingerprint and a bounded
   plain-data preview of the first findings. A verdict left by
   an earlier attempt is removed before the next one. Any other exit, or no
   verdict file, gets a failure verdict from the step. No outcome fails the
   job. The extractor's output and the verdict, which hold package-derived
   text, go to a log printed between `::stop-commands::` markers. The bounded
   diff goes to the step summary. The fresh snapshot, the complete diff
   entries (`surface-entries-<lane>.json`, for inspection only, never read by
   the reporter), the rendered diff, the verdict and the log are uploaded as
   `surface-<lane>`, kept for seven days.
4. `report-surface` (`contents: read` to check out this run's reporter,
   `issues: write`; the job token reaches the reporting step alone) runs one
   leg per planned lane, each running `scripts/report-harness-surface.mjs`. It
   skips cancelled runs and dry runs. Each leg downloads its own lane's
   artifact with the exact name as the pattern, which matches that artifact or
   nothing. download-artifact v8 extracts a single match directly into the
   path given, so the files land in `surface-evidence/surface-<lane>/`
   whatever the number of lanes in the run. No match means the leg uploaded
   nothing, which counts as a missing verdict. A failed download reports
   nothing and fails that leg. The reporter
   treats every artifact value as untrusted and checks it. It posts no
   Markdown from the artifact: it renders the checked preview itself, with
   every package-derived string inside a code span, so links and mentions
   in package text stay inert. Per lane it keeps
   one `harness-watch: <lane> hook surface changed` issue, which a newer build
   comments on only when its findings' fingerprint changes. It also keeps one
   `… hook surface extraction failing` incident, for an extraction that still
   failed after its retries or a leg that left no verdict; the next run that
   extracts the lane closes it. Each body stays under GitHub's limit and
   carries a triage checklist that points at the harness-capture skill.

**Never a gate.** No playback, record or merge job needs `surface-detect`,
`surface`, or `report-surface`. A changed surface or a failed extraction
cannot hold a record PR, `publish-verdict`, or `automerge`.

**What it establishes, and what it does not.** A surface change says what the
published declarations or schemas of that build declare. It is a lead for a
capture, never evidence of behaviour. A declared field may not be emitted,
and a declared output may be accepted and then ignored. Copilot's SDK
callback types are not its command-hook wire shape. Automation never writes a
snapshot, a fixture, a range, or a `ValidationRecord`. After triage, a human
refreshes the snapshot in a reviewed PR with `--out
.capture/harness-surface/<lane>.json`, and closes the lane's issue.

## The publish leg, in detail

`publish-verdict` is the single final writer (`needs: [detect, record,
report-failure, drift]`, `if: always() && detect succeeded && count != '0'` —
the `always()` also fires after a skipped/failed detect, where `count` is
empty, so the guards exclude the fork no-op and detect failure). Per harness:

1. Download `drift-verdict-<harness>` if present; absent → no verdict to
   publish. After this run's matching passing playback (the outcome artifact
   names this harness and version, outcome `pass`), a missing verdict means
   the drift leg ran and left no artifact: a timeout, a cancellation or an
   upload failure. The coordinator holds the PR without one, and automerge
   may be off, so this step writes **`missing drift verdict`** into
   `$GITHUB_STEP_SUMMARY`. It also comments it on the open record PR whose
   title names this version.
2. **Always write the verdict into `$GITHUB_STEP_SUMMARY`** — a forced run of
   an already-recorded version produces no PR and no failure issue, and a
   clean/inconclusive result must not vanish.
3. Locate the conversation destination: an open `harness-watch/<harness>` PR
   whose title names this exact version first, else the deduped failure issue,
   else the open range-extension issue (exact title match) that `record` filed
   earlier in the run for an out-of-range build — so a major release gets one
   thread, not two.
   A non-clean verdict (drift *or* inconclusive) with no destination files a
   new deduped report issue; the verdict comment lands on whichever matching
   destination exists.
4. **Failure-issue reconciliation**: when the harness passed and its PR
   exists, the matching failure issue (exact harness+version title) is closed
   with the passing run link — a transient failure must not linger as a stale
   signal.

## Reporting and dedupe

- **Playback failure** → issue `harness-watch: <harness> <version> failed
  model-free playback`, label `harness-watch`, deduped by title search: an
  existing open issue gets a comment with the new run link instead of a
  duplicate. Body carries the outcome class, a local-reproduce command, and
  the runbook checklist.
- **Range extension** → same convention with its own title; it re-fires every
  week until resolved (out-of-range releases never advance the baseline), so
  the comment-or-create dedupe is what keeps it to one thread.
- **Surface change** → `harness-watch: <lane> hook surface changed`: one
  issue per lane, matched by exact title, filed by `report-surface` with the
  diff against the committed snapshot. A newer build comments only when the
  fingerprint of its findings differs from the last one recorded.
- **Surface extraction failing** → `harness-watch: <lane> hook surface
  extraction failing`: one incident per lane, opened only after the retries
  failed (or a leg left no verdict), and closed by the next run that
  extracts the lane.

## Repository configuration (ops, not commits)

The paid sidecar reads `.github/litellm.json`. Its two explicit bridge settings
keep both Messages and Responses requests on the upstream chat-completions API;
provider defaults alone can select a native Responses endpoint instead.
Two model-side shims cover upstream strictness the real harnesses trip over:
`additional_drop_params` removes `reasoning_effort` (Codex's Responses
`reasoning` object is forwarded as a non-string value that the upstream
rejects), and `.github/litellm_callbacks.py` merges system messages into one
leading message (Claude Code's requests carry a system block after the first
user turn, which strict chat templates reject). Both only reshape the
model-side request; harness hook payloads are untouched.
Configuration references environment variables, so no upstream key is written
to the config file. Each paid run generates and masks a strong disposable proxy
key, supplies it as `LITELLM_MASTER_KEY`, and uses the same key for the health
check and `HARNESS_LLM_PROXY_KEY` passed to the isolated driver. The upstream
API key remains in the host-side proxy process.

Before upgrading the pinned proxy, exercise its real
streaming and non-streaming translations against a loopback-only stub:

```bash
uv run --with-requirements .github/requirements/litellm.txt python scripts/probe-litellm-sidecar.py
```

This installs the pinned proxy in an isolated environment and makes no paid
model calls. The probe generates its own disposable proxy key and authenticates
the health check and all six streaming/non-streaming API cases. Its stub
records each request that reaches upstream, and every case must arrive as one
chat-completions request with exactly one leading system message (the
chat-completions case sends a second system message after the first user
turn) and no `reasoning_effort` (sent directly on chat completions, as
`reasoning: {effort}` on Responses, and as Claude Code's thinking pair on
Messages). A shim failure exits 3; removing the callback and the drop setting
from the config fails it. The required Ubuntu CI lane runs the same probe
against the pinned requirement. It proves proxy translation, not a live
harness session or the owner's upstream credentials.

Thinking routing (LiteLLM 1.109.1 and 1.110.2, probed 2026-11-23): a
`/v1/messages` request carrying `thinking: {"type": "enabled", ...}` bypasses
`use_chat_completions_url_for_anthropic_messages` and goes to the upstream's
native `/v1/responses`, which an OpenAI-compatible chat-only upstream does not
serve. Adaptive thinking stays on chat completions, and its
`output_config.effort` arrives there as `reasoning_effort`, so the drop setting
protects the Claude route as well as Codex's. The paid lane as driven today
should not hit the native route (it has not been rerun to confirm): a loopback
recording of Claude Code 2.1.330 on Windows, run with `driveClaude`'s
environment and an isolated config directory (non-Claude model names,
including the configured upstream model), showed it sending
`thinking: {"type": "adaptive"}` with `output_config: {"effort": "high"}`,
which the probe pins. The driver's pre-drive probe sends
no `thinking`, so if a Claude Code release switched to enabled thinking the
paid lane would pass that probe and then fail on the drive itself; the CI probe
would stay green, since it pins the recorded shape. Re-record the request shape
before trusting a paid Claude run on a new Claude Code release.

| Item | Type | Purpose |
| --- | --- | --- |
| `HARNESS_WATCH_PAT` | secret | Fine-grained PAT: this repo, Contents RW + Pull requests RW. Rotate like `RELEASE_PAT` (docs/releases.md). |
| `HARNESS_WATCH_AUTOMERGE` | repo variable | Opt-in auto-merge of record PRs; absent/false = human merge. |
| `HARNESS_LLM_BASE_URL` | repo variable | Upstream OpenAI-compatible endpoint for the paid llm drift transport. |
| `HARNESS_LLM_MODEL` | repo variable | Model name the llm transport drives. |
| `HARNESS_LLM_API_KEY` | secret | Spend-capped upstream key; supplied only to the host-side LiteLLM process, outside the harness container. |
| `harness-watch` | label | Created by the first run if missing. |

## Failure runbook

1. Read the issue's outcome class ("The verify leg, in detail"):
   `install-failure` (packaging/toolchain), `prepare-failure` (the network
   check or an offline prerequisite, with network), or `playback-failure`
   (behavior drift, or a build that now needs the network).
2. Reproduce locally:
   `pnpm run bundle`
   then
   `HOOKNOSTIC_PLAYBACK=<harness> HOOKNOSTIC_PLAYBACK_VERSION=<version> pnpm exec vitest run packages/cli/test/harness-playback.test.ts`.
   That runs with network. If it passes there, run it as verify does, in
   `scripts/without-network.sh` after the prepare step (`docs/testing.md`,
   "Network isolation on Linux"): passing with network and failing without
   is a build that needs the network.
3. Playback failure → follow the harness-capture skill; the failing
   scenario's driver names the capability family. Fixtures and ranges extend
   only with captured evidence; a failing scenario that pins an
   `unsupported` cell means the harness started honouring a channel —
   re-rate with fresh captures (ADR-0010's inverted watch).
4. Install failure → check the explicit package bootstrap and binary path
   before changing playback assertions. Keep lifecycle scripts disabled during
   install, run only the documented package-owned bootstrap, and preserve the
   secret-free `persist-credentials: false` boundary.
5. A transient pass on the next scheduled run closes the failure issue
   automatically (`publish-verdict`'s reconciliation step).
6. If scheduled runs stop (60-day auto-disable): dispatch manually, then
   commit anything — a push re-arms the schedule.
7. A drift, inconclusive or missing verdict holds the lane's record PR.
   Download the run's `drift-verdict-<harness>` artifact (raw captures +
   report), if any, and follow the harness-capture skill: the verdict is
   advisory for fixtures and provenance, which extend only with captured
   evidence, but it gates automerge. Release the hold one of two ways:
   - **Expected drift** (the build legitimately changed a payload shape):
     land the reviewed fixture variants, captured per the skill, on `master`.
     Then dispatch the workflow pinned to the held version: `harness=<lane>`,
     `version=<held version>`, `force_llm=false`, `dry_run=false`. Its
     drift leg compares against the new fixtures, and a clean verdict lets
     the coordinator merge the record PR. A missing verdict needs only the
     fresh dispatch.
   - **Benign exception** (understood, and no fixture should change): record
     the rationale on the PR, verify its exact diff (only the lane's profile
     record and `docs/harness-support.md`) and its required checks, then
     merge it by hand. That advances the baseline without a clean verdict,
     so the rationale on the PR is the record of why.
8. A surface issue: read the diff. Then download `surface-<lane>` for the
   full snapshot and the complete `surface-entries-<lane>.json`. Capture each
   change that touches an adapter claim before implementing it
   (harness-capture skill). Then refresh the committed snapshot in a reviewed
   PR that closes the issue. For an extraction incident, reproduce with
   `node scripts/harness-surface.mjs <lane> --version <version> --work
   <dir>`. The artifact's `surface-log-<lane>.txt` has the error. Check
   whether a source moved or a limit was reached
   (`.capture/harness-surface/README.md`).


## OpenCode families

The independent `opencode-v1` and `opencode-v2` lanes install `opencode-ai`
and `@opencode/cli`. Installation, bootstrap paths, profile modules and metadata
exports live in `scripts/harness-lanes.mjs`. V2 validation updates only its own
rolling record. `opencode` remains an alias for the v1 automation lane.
See [OpenCode families](opencode-families.md) for the target selection contract.
