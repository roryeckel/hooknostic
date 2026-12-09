// Run only trusted base-branch code. PR contents are compared as text, never executed.
import { Buffer } from "node:buffer";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";

import semver from "semver";

import { harnessLanes } from "./harness-lanes.mjs";
import { isMainModule } from "./is-main-module.mjs";
import { rewriteRollingRecord, ROLLING_WHAT } from "./record-playback-validation.mjs";

const DOC = "docs/harness-support.md";
const MERGE_READY = new Set(["clean", "unstable"]);
/**
 * GitHub's annotation on a job it cancelled because no hosted runner took it,
 * as it appeared on all six such required jobs (2026-11-30, 2026-12-07).
 */
export const NO_RUNNER = "The job was not acquired by Runner of type hosted even after multiple attempts";
const JOB_LINK = /^https:\/\/github\.com\/[^/]+\/[^/]+\/actions\/runs\/\d+\/job\/(\d+)$/;

function rollingRecord(source) {
  const region = source.split("// scheduled-playback:begin")[1]?.split("// scheduled-playback:end")[0];
  const version = region?.match(/version: "([^"]+)"/)?.[1];
  const date = region?.match(/date: "(\d{4}-\d{2}-\d{2})"/)?.[1];
  if (!semver.valid(version) || !date) throw new Error("Missing rolling version/date; manual review required");
  return { version, date };
}

/** Reproduce the recorder's exact change, including its single generated evidence row. */
export function assertValidationOnly({
  harness,
  version,
  date,
  files,
  beforeProfile,
  afterProfile,
  beforeDoc,
  afterDoc,
}) {
  const profile = harnessLanes[harness]?.module.slice(3);
  if (!profile || files.length !== 2 || !files.includes(profile) || !files.includes(DOC)) {
    throw new Error("PR must change only its profile and generated support document");
  }
  const previous = rollingRecord(beforeProfile);
  const next = rollingRecord(afterProfile);
  if (next.version !== version || !semver.gt(next.version, previous.version)) {
    throw new Error("PR must advance the verified version");
  }
  if (next.date !== date) throw new Error("PR date must match trusted recorder evidence");
  if (rewriteRollingRecord(beforeProfile, next) !== afterProfile) {
    throw new Error("Profile contains changes beyond the generated rolling record");
  }
  const row = ({ version, date }) =>
    `| ${version} | ${date} | live-probe | \`.capture/harness-playback\` | ${ROLLING_WHAT} |`;
  // An ambiguous or first-ever row needs human review rather than a guessed section.
  if (beforeDoc.split(row(previous)).length !== 2 || beforeDoc.replace(row(previous), row(next)) !== afterDoc) {
    throw new Error("Document contains changes beyond the generated evidence row");
  }
}

/**
 * A lane's evidence for merging its record PR: a matching passing playback, and
 * a matching clean drift verdict. Drift runs for every lane whose playback
 * completed, patch jumps included, so a missing, drifted or inconclusive
 * verdict holds the PR whatever the jump.
 */
export function assertEvidence(entry, outcome, drift) {
  if (!harnessLanes[entry.harness] || !semver.valid(entry.latest)) throw new Error("Unknown harness/version");
  if (outcome?.harness !== entry.harness || outcome.latest !== entry.latest || outcome.outcome !== "pass") {
    throw new Error("Missing matching successful playback outcome");
  }
  if (
    drift?.harness !== entry.harness ||
    drift.latest !== entry.latest ||
    drift.verdict !== "clean" ||
    String(drift.exitCode) !== "0"
  ) {
    throw new Error("Missing matching clean drift verdict");
  }
}

async function assertDiff(client, pr, entry, date) {
  const files = await client.files(pr.number);
  const profile = harnessLanes[entry.harness].module.slice(3);
  // Before updating a stale branch, its diff is relative to the merge base,
  // not today's master (which already contains sibling validation updates).
  const base = await client.mergeBase(pr.base.sha, pr.head.sha);
  const [beforeProfile, afterProfile, beforeDoc, afterDoc] = await Promise.all([
    client.content(profile, base),
    client.content(profile, pr.head.sha),
    client.content(DOC, base),
    client.content(DOC, pr.head.sha),
  ]);
  assertValidationOnly({
    harness: entry.harness,
    version: entry.latest,
    date,
    files,
    beforeProfile,
    afterProfile,
    beforeDoc,
    afterDoc,
  });
}

function assertIdentity(pr, entry) {
  if (
    pr.state !== "open" ||
    pr.draft ||
    pr.base.ref !== "master" ||
    pr.head.ref !== `harness-watch/${entry.harness}` ||
    pr.head.repo.full_name !== pr.base.repo.full_name ||
    pr.title !== `harness-watch: ${entry.harness} ${entry.latest} playback validation`
  )
    throw new Error("PR identity changed; manual review required");
}

/** A job of this head that GitHub cancelled before any runner took it, and says so. */
export function neverStarted(check, job, annotations, head) {
  return (
    job.name === check.name &&
    job.head_sha === head &&
    job.status === "completed" &&
    job.conclusion === "cancelled" &&
    !job.runner_id &&
    Array.isArray(job.steps) &&
    job.steps.length === 0 &&
    annotations.some((note) => note.annotation_level === "failure" && note.message === NO_RUNNER)
  );
}

/**
 * Re-run the cancelled required jobs that no hosted runner took, once per
 * lane; any other cancellation holds the PR. Returns whether it re-ran them.
 */
async function rerunUnstarted({ client, cancelled, head, rerun, log }) {
  const unstarted = [];
  for (const check of cancelled) {
    const id = check.link?.match(JOB_LINK)?.[1];
    // GitHub can still show the cancelled attempt just after accepting its re-run.
    if (id && rerun.has(id)) continue;
    if (rerun.size > 0) throw new Error(`Required check cancelled after this lane's one re-run: ${check.name}`);
    const job = id && (await client.job(id));
    if (!job || !neverStarted(check, job, await client.annotations(id), head)) {
      throw new Error("Required checks failed or were unexpectedly skipped");
    }
    unstarted.push({ check, id, job });
  }
  if (unstarted.length === 0) return false;
  // A job re-run is a new attempt of its whole workflow run: wait until the run has finished.
  for (const { job } of unstarted) {
    if ((await client.workflowRun(job.run_id)).status !== "completed") return false;
  }
  for (const { check, id } of unstarted) {
    await client.rerun(id);
    rerun.add(id);
    log(`re-ran ${check.name}, which no hosted runner took: ${check.link}`);
  }
  return true;
}

/** Bounded sequential merges preserve strict branch protection as master advances. */
export async function mergeCandidate({
  entry,
  client,
  // 25 minutes: longer than the 15 to 19 minutes GitHub took to cancel a job no hosted runner took.
  attempts = 100,
  intervalMs = 15_000,
  sleep = setTimeout,
  log = () => {},
}) {
  const prs = await client.find(entry.harness);
  if (prs.length !== 1) throw new Error("Expected exactly one open harness-watch PR");
  const number = prs[0].number;
  const record = await client.record(entry);
  if (record?.harness !== entry.harness || record.latest !== entry.latest || !/^\d{4}-\d{2}-\d{2}$/.test(record.date)) {
    throw new Error("Missing matching trusted recorder evidence");
  }
  let expectedHead;
  let updatingFrom;
  let updates = 0;
  const rerun = new Set();
  let last = attempts;
  for (let attempt = 0; attempt < last; attempt++) {
    const pr = await client.pr(number);
    if (pr.merged) return `#${number} already merged`;
    assertIdentity(pr, entry);
    if (updatingFrom) {
      // GitHub's update-branch endpoint is asynchronous (202 Accepted).
      if (pr.head.sha === updatingFrom) {
        if (attempt + 1 < last) await sleep(intervalMs);
        continue;
      }
      const commit = await client.commit(pr.head.sha);
      if (commit.parents.length !== 2 || commit.parents[0]?.sha !== updatingFrom) {
        throw new Error("Unexpected head after branch update");
      }
      expectedHead = pr.head.sha;
      updatingFrom = undefined;
    }
    if (expectedHead && pr.head.sha !== expectedHead) throw new Error("PR head changed during verification");
    await assertDiff(client, pr, entry, record.date);
    expectedHead = pr.head.sha;
    if (pr.mergeable_state === "dirty") throw new Error("PR has merge conflicts");
    if (pr.mergeable_state === "behind") {
      if (++updates > 3) throw new Error("Base kept moving; retry on the next run");
      await client.update(number, expectedHead);
      // Only our own merge commit may replace the head; it must have the old head
      // as its first parent. A concurrent contributor push is held for review.
      updatingFrom = expectedHead;
    } else if (pr.mergeable_state !== "unknown") {
      const checks = await client.checks(number);
      const failed = checks.some(
        (check) =>
          ["FAILURE", "TIMED_OUT", "ACTION_REQUIRED", "STALE", "STARTUP_FAILURE"].includes(check.state) ||
          (check.state === "SKIPPED" && check.name !== "Renovate artifact readiness"),
      );
      if (failed) throw new Error("Required checks failed or were unexpectedly skipped");
      const cancelled = checks.filter((check) => check.state === "CANCELLED");
      // The re-run job queues from scratch, so its wait does too.
      if (cancelled.length > 0 && (await rerunUnstarted({ client, cancelled, head: expectedHead, rerun, log }))) {
        last = attempt + 1 + attempts;
      }
      // --required filters reported checks; absent required jobs are not returned.
      if (
        MERGE_READY.has(pr.mergeable_state) &&
        checks.length > 0 &&
        checks.every((check) => ["SUCCESS", "SKIPPED"].includes(check.state))
      ) {
        const final = await client.pr(number);
        assertIdentity(final, entry);
        if (final.head.sha !== expectedHead) throw new Error("PR head changed before merge");
        if (final.base.sha !== pr.base.sha || (await client.base()) !== pr.base.sha) {
          // A different merge advanced master during the checks. Revisit branch update.
          continue;
        }
        if (MERGE_READY.has(final.mergeable_state)) {
          await assertDiff(client, final, entry, record.date);
          const result = await client.merge(number, expectedHead);
          if (!result.merged) throw new Error("GitHub declined the protected merge");
          return `#${number} merged at ${result.sha}`;
        }
      }
    }
    if (attempt + 1 < last) await sleep(intervalMs);
  }
  throw new Error("Timed out waiting for current required checks");
}

export function githubClient(repo, run = execFileSync, jobToken = process.env.WATCH_JOB_TOKEN) {
  const options = (token) => ({ encoding: "utf8", ...(token ? { env: { ...process.env, GH_TOKEN: token } } : {}) });
  const gh = (args, input, allowCheckExit = false, token) => {
    let output;
    try {
      output = run("gh", args, { ...options(token), input: input === undefined ? undefined : JSON.stringify(input) });
    } catch (error) {
      if (
        allowCheckExit &&
        error.status === 1 &&
        !error.stdout &&
        /^no (required )?checks reported on the '[^'\r\n]+' branch$/.test(String(error.stderr).trim())
      )
        return [];
      if (!allowCheckExit || ![1, 8].includes(error.status) || !error.stdout) throw error;
      output = error.stdout;
    }
    return JSON.parse(output);
  };
  const api = (path, method = "GET", body) =>
    gh(["api", `repos/${repo}/${path}`, "--method", method, ...(body ? ["--input", "-"] : [])], body);
  const jobApi = (path) => gh(["api", `repos/${repo}/${path}`], undefined, false, jobToken);
  return {
    record: (entry) => {
      const name = `watch-record-${entry.harness}-${entry.latest}`;
      const pages = gh(
        [
          "api",
          "--paginate",
          "--slurp",
          `repos/${repo}/actions/artifacts?name=${encodeURIComponent(name)}&per_page=100`,
        ],
        undefined,
        false,
        jobToken,
      );
      for (const artifact of pages.flatMap((page) => page.artifacts)) {
        if (artifact.name !== name || artifact.expired || artifact.workflow_run?.head_branch !== "master") continue;
        const workflow = gh(
          ["api", `repos/${repo}/actions/runs/${artifact.workflow_run.id}`],
          undefined,
          false,
          jobToken,
        );
        // A same-named artifact from PR CI or a dispatched contributor branch is untrusted.
        if (
          workflow.path !== ".github/workflows/harness-watch.yml" ||
          !["schedule", "workflow_dispatch"].includes(workflow.event) ||
          workflow.head_branch !== "master" ||
          workflow.repository.full_name !== repo ||
          workflow.head_repository.full_name !== repo
        )
          continue;
        const directory = mkdtempSync(join(tmpdir(), "hooknostic-watch-record-"));
        try {
          run(
            "gh",
            ["run", "download", String(artifact.workflow_run.id), "--repo", repo, "--name", name, "--dir", directory],
            options(jobToken),
          );
          return JSON.parse(readFileSync(join(directory, `watch-record-${entry.harness}.json`), "utf8"));
        } finally {
          rmSync(directory, { recursive: true, force: true });
        }
      }
    },
    find: (harness) =>
      api(`pulls?state=open&base=master&head=${encodeURIComponent(`${repo.split("/")[0]}:harness-watch/${harness}`)}`),
    pr: (number) => api(`pulls/${number}`),
    // --paginate handles unexpectedly broad manual edits too; no truncated allowlist.
    files: (number) =>
      gh(["api", "--paginate", "--slurp", `repos/${repo}/pulls/${number}/files?per_page=100`])
        .flat()
        .map((file) => file.filename),
    content: (path, sha) => Buffer.from(api(`contents/${path}?ref=${sha}`).content, "base64").toString("utf8"),
    commit: (sha) => api(`commits/${sha}`),
    mergeBase: (base, head) => api(`compare/${base}...${head}`).merge_base_commit.sha,
    base: () => api("git/ref/heads/master").object.sha,
    checks: (number) =>
      gh(["pr", "checks", String(number), "--repo", repo, "--required", "--json", "name,state,link"], undefined, true),
    update: (number, sha) => api(`pulls/${number}/update-branch`, "PUT", { expected_head_sha: sha }),
    merge: (number, sha) => api(`pulls/${number}/merge`, "PUT", { sha, merge_method: "squash" }),
    // Jobs are read and re-run with the job token, whose Actions and Checks access the PAT lacks.
    job: (id) => jobApi(`actions/jobs/${id}`),
    annotations: (id) => jobApi(`check-runs/${id}/annotations`),
    workflowRun: (id) => jobApi(`actions/runs/${id}`),
    rerun: (id) => {
      run("gh", ["api", `repos/${repo}/actions/jobs/${id}/rerun`, "--method", "POST"], options(jobToken));
    },
  };
}

if (isMainModule(import.meta.url, process.argv[1])) {
  const repo = process.env.GH_REPO;
  const matrix = JSON.parse(process.env.WATCH_MATRIX);
  const artifacts = process.argv[2];
  if (!repo || !artifacts || !Array.isArray(matrix.include))
    throw new Error("usage: merge-harness-watch.mjs artifacts-directory (GH_REPO, WATCH_MATRIX required)");
  const read = (name) => {
    try {
      return JSON.parse(readFileSync(join(artifacts, name), "utf8"));
    } catch {
      return undefined;
    }
  };
  const report = (line) => {
    console.log(line);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `- ${line}\n`);
  };
  for (const entry of matrix.include) {
    const lane = `${entry.harness} ${entry.latest}`;
    let result;
    try {
      assertEvidence(entry, read(`watch-outcome-${entry.harness}.json`), read(`drift-verdict-${entry.harness}.json`));
      result = await mergeCandidate({
        entry,
        client: githubClient(repo),
        log: (message) => report(`${lane}: ${message}`),
      });
    } catch (error) {
      result = `held for manual review: ${error.message}`;
    }
    report(`${lane}: ${result}`);
  }
}
