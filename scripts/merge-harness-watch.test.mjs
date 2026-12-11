import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import {
  assertEvidence,
  assertValidationOnly,
  githubClient,
  mergeCandidate,
  NO_RUNNER,
} from "./merge-harness-watch.mjs";
import { rewriteRollingRecord, ROLLING_WHAT } from "./record-playback-validation.mjs";

const entry = { harness: "claude", latest: "9.0.1", jump: "patch" };
const outcome = { harness: entry.harness, latest: entry.latest, outcome: "pass" };
const drift = { harness: entry.harness, latest: entry.latest, verdict: "clean", exitCode: "0" };
const profilePath = "packages/adapter-claude/src/profile.ts";
const docPath = "docs/harness-support.md";
const previous = { version: "9.0.0", date: "2026-01-01" };
const next = { version: entry.latest, date: "2026-01-08" };
const profile = rewriteRollingRecord(
  "prefix\n// scheduled-playback:begin\n// scheduled-playback:end\nsuffix\n",
  previous,
);
const updatedProfile = rewriteRollingRecord(profile, next);
const row = ({ version, date }) =>
  `| ${version} | ${date} | live-probe | \`.capture/harness-playback\` | ${ROLLING_WHAT} |`;
const doc = `prefix\n${row(previous)}\nsuffix\n`;
const updatedDoc = `prefix\n${row(next)}\nsuffix\n`;
const macos = "lint + typecheck + test (macos-latest)";
const link = (job) => `https://github.com/owner/repo/actions/runs/47877667986/job/${job}`;
// CI job 146833636713 and its annotations as GitHub reported them on
// 2026-12-07, after no hosted runner took it (head SHA replaced).
const unstarted = (id, head) => ({
  id: Number(id),
  run_id: 47877667986,
  head_sha: head,
  name: macos,
  status: "completed",
  conclusion: "cancelled",
  runner_id: 0,
  runner_name: "",
  steps: [],
});
const noRunner = [
  { annotation_level: "failure", message: NO_RUNNER },
  {
    annotation_level: "notice",
    message: "Due to capacity constraints, jobs targeting macOS arm64 runners may experience longer queue times.",
  },
];
const change = {
  harness: entry.harness,
  version: entry.latest,
  date: next.date,
  files: [profilePath, docPath],
  beforeProfile: profile,
  afterProfile: updatedProfile,
  beforeDoc: doc,
  afterDoc: updatedDoc,
};

function fixture() {
  let head = "head-a";
  let base = "base-a";
  let behind = false;
  const events = [];
  const client = {
    record: vi.fn(async () => ({ ...outcome, date: next.date })),
    find: vi.fn(async () => [{ number: 10 }]),
    pr: vi.fn(async () => ({
      number: 10,
      state: "open",
      draft: false,
      title: `harness-watch: ${entry.harness} ${entry.latest} playback validation`,
      base: { ref: "master", sha: base, repo: { full_name: "owner/repo" } },
      head: { ref: "harness-watch/claude", sha: head, repo: { full_name: "owner/repo" } },
      mergeable_state: behind ? "behind" : "clean",
    })),
    files: vi.fn(async () => change.files),
    mergeBase: vi.fn(async () => "base-a"),
    content: vi.fn(async (path, sha) =>
      path === profilePath
        ? sha.startsWith("base")
          ? profile
          : updatedProfile
        : sha.startsWith("base")
          ? doc
          : updatedDoc,
    ),
    checks: vi.fn(async () => [{ name: "tests", state: "SUCCESS" }]),
    base: vi.fn(async () => base),
    update: vi.fn(async (_number, sha) => {
      events.push(["update", sha]);
      head = "head-b";
      behind = false;
    }),
    commit: vi.fn(async () => ({ parents: [{ sha: "head-a" }, { sha: "base-a" }] })),
    merge: vi.fn(async (_number, sha) => {
      events.push(["merge", sha]);
      return { merged: true, sha: "merged" };
    }),
    job: vi.fn(async (id) => unstarted(id, head)),
    annotations: vi.fn(async () => noRunner),
    workflowRun: vi.fn(async () => ({ status: "completed" })),
    rerun: vi.fn(async (id) => {
      events.push(["rerun", id]);
    }),
  };
  return {
    client,
    events,
    setBehind: () => {
      behind = true;
    },
    moveHead: () => {
      head = "foreign";
    },
    moveBase: () => {
      base = "base-b";
      behind = true;
    },
  };
}

describe("harness-watch merge evidence", () => {
  // A drive that exited 0 without leaving records (harness-watch's drift step
  // sets failed_phase=records) is published as records-missing with the
  // drive's own exit code 0: the record PR is held all the same.
  it("holds the record PR on records-missing, though the drive's exit code is 0", () => {
    for (const jump of ["patch", "minor", "major"]) {
      expect(() =>
        assertEvidence({ ...entry, jump }, outcome, { ...drift, verdict: "records-missing", exitCode: "0" }),
      ).toThrow(/drift/);
    }
  });

  // Drift runs for every completed playback, so a patch update needs a clean
  // verdict too: a drifted, inconclusive or missing one holds it.
  it("requires a matching clean drift verdict for every jump, patch included", () => {
    for (const jump of ["patch", "minor", "major"]) {
      expect(() => assertEvidence({ ...entry, jump }, outcome, drift), jump).not.toThrow();
      for (const verdict of [
        undefined,
        { ...drift, verdict: "drift" },
        { ...drift, verdict: "inconclusive" },
        // The drive exited 0 but left no records to compare (OpenCode v2).
        { ...drift, verdict: "records-missing", exitCode: "0" },
        { ...drift, latest: "8.0.0" },
        { ...drift, exitCode: "6" },
      ]) {
        expect(
          () => assertEvidence({ ...entry, jump }, outcome, verdict),
          `${jump} ${JSON.stringify(verdict)}`,
        ).toThrow(/drift/);
      }
    }
  });

  it.each([
    undefined,
    { ...outcome, latest: "8.0.0" },
    { ...outcome, harness: "codex" },
    { ...outcome, outcome: "playback-failure" },
  ])("holds missing, stale, or failed playback evidence: %j", (value) => {
    expect(() => assertEvidence(entry, value)).toThrow(/playback/);
  });

  it("allows exactly the recorder output and its generated row", () => {
    expect(() => assertValidationOnly(change)).not.toThrow();
    for (const mutation of [
      { files: [...change.files, "scripts/extra.mjs"] },
      { files: ["packages/adapter-codex/src/profile.ts", docPath] },
      { afterProfile: updatedProfile.replace("prefix", "changed range") },
      { afterProfile: updatedProfile.replace('method: "live-probe"', 'method: "captured"') },
      { afterDoc: `${updatedDoc}extra claim\n` },
      { afterDoc: updatedDoc.replace(ROLLING_WHAT, "new capability claim") },
      { version: "9.0.2" },
      { date: undefined },
      { beforeProfile: updatedProfile, beforeDoc: updatedDoc },
    ])
      expect(() => assertValidationOnly({ ...change, ...mutation })).toThrow();
  });

  it("rejects matching profile and document edits with a falsified date", () => {
    for (const date of ["2025-01-01", "2099-12-31"]) {
      expect(() =>
        assertValidationOnly({
          ...change,
          afterProfile: rewriteRollingRecord(profile, { ...next, date }),
          afterDoc: `prefix\n${row({ ...next, date })}\nsuffix\n`,
        }),
      ).toThrow(/date/);
    }
  });
});

describe("serialized protected merges", () => {
  it("holds missing or mismatched trusted recorder evidence", async () => {
    for (const record of [undefined, { ...outcome, date: next.date, latest: "8.0.0" }, { ...outcome, date: "bad" }]) {
      const f = fixture();
      f.client.record.mockResolvedValue(record);
      await expect(mergeCandidate({ entry, client: f.client })).rejects.toThrow(/recorder/);
      expect(f.client.merge).not.toHaveBeenCalled();
    }
  });

  it("retries a prior run's PR using its trusted recorded date", async () => {
    const f = fixture();
    await mergeCandidate({ entry, client: f.client });
    expect(f.client.record).toHaveBeenCalledWith(entry);
    expect(f.client.merge).toHaveBeenCalledWith(10, "head-a");
  });

  it("compares a stale PR against its merge base before updating it", async () => {
    const f = fixture();
    f.moveBase();
    await mergeCandidate({ entry, client: f.client, sleep: async () => {} });
    expect(f.client.mergeBase).toHaveBeenCalledWith("base-b", "head-a");
    expect(f.client.content).not.toHaveBeenCalledWith(docPath, "base-b");
    expect(f.events).toEqual([
      ["update", "head-a"],
      ["merge", "head-b"],
    ]);
  });

  it("updates a stale branch, waits for its fresh checks, then merges the resulting exact head", async () => {
    const f = fixture();
    f.setBehind();
    f.client.checks.mockResolvedValueOnce([{ name: "tests", state: "QUEUED" }]);
    const sleep = vi.fn(async () => {});
    await expect(mergeCandidate({ entry, client: f.client, sleep })).resolves.toContain("merged");
    expect(f.events).toEqual([
      ["update", "head-a"],
      ["merge", "head-b"],
    ]);
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(f.client.content).toHaveBeenCalledWith(profilePath, "head-b");
  });

  it("waits for an accepted branch update to become visible before using its checks", async () => {
    const f = fixture();
    f.setBehind();
    const completeUpdate = f.client.update.getMockImplementation();
    f.client.update.mockResolvedValue({ message: "Updating pull request branch" });
    let polls = 0;
    await mergeCandidate({
      entry,
      client: f.client,
      sleep: async () => {
        if (++polls === 2) await completeUpdate(10, "head-a");
      },
    });
    expect(polls).toBe(2);
    expect(f.client.update).toHaveBeenCalledTimes(1);
    expect(f.client.merge).toHaveBeenCalledWith(10, "head-b");
  });

  it("holds manual code added after checks complete", async () => {
    const f = fixture();
    f.client.checks.mockImplementationOnce(async () => {
      f.client.files.mockResolvedValue([...change.files, "scripts/code.mjs"]);
      return [{ state: "SUCCESS" }];
    });
    await expect(mergeCandidate({ entry, client: f.client })).rejects.toThrow(/only/);
    expect(f.client.merge).not.toHaveBeenCalled();
  });

  it("holds a PR retargeted to another branch at the same commit during checks", async () => {
    const f = fixture();
    const readPR = f.client.pr.getMockImplementation();
    f.client.checks.mockImplementationOnce(async () => {
      f.client.pr.mockImplementation(async () => {
        const pr = await readPR();
        return { ...pr, base: { ...pr.base, ref: "other" } };
      });
      return [{ state: "SUCCESS" }];
    });
    await expect(mergeCandidate({ entry, client: f.client })).rejects.toThrow(/identity/);
    expect(f.client.merge).not.toHaveBeenCalled();
  });

  it("holds a contributor push during the final check or during branch update", async () => {
    const f = fixture();
    f.client.checks.mockImplementationOnce(async () => {
      f.moveHead();
      return [{ state: "SUCCESS" }];
    });
    await expect(mergeCandidate({ entry, client: f.client })).rejects.toThrow(/head changed/);
    expect(f.client.merge).not.toHaveBeenCalled();
    const g = fixture();
    g.setBehind();
    g.client.commit.mockResolvedValue({ parents: [{ sha: "foreign" }] });
    await expect(mergeCandidate({ entry, client: g.client, sleep: async () => {} })).rejects.toThrow(/Unexpected head/);
    expect(g.client.merge).not.toHaveBeenCalled();
  });

  it("revisits branch freshness when master advances during checks", async () => {
    const f = fixture();
    f.client.checks.mockImplementationOnce(async () => {
      f.moveBase();
      return [{ state: "SUCCESS" }];
    });
    await mergeCandidate({ entry, client: f.client, sleep: async () => {} });
    expect(f.events).toEqual([
      ["update", "head-a"],
      ["merge", "head-b"],
    ]);
  });

  it.each(["FAILURE", "CANCELLED", "TIMED_OUT", "SKIPPED"])("holds required check state %s", async (state) => {
    const f = fixture();
    f.client.checks.mockResolvedValue([{ name: "tests", state }]);
    await expect(mergeCandidate({ entry, client: f.client })).rejects.toThrow(/checks/);
    expect(f.client.merge).not.toHaveBeenCalled();
  });

  it("times out on missing or pending checks instead of merging", async () => {
    for (const checks of [[], [{ state: "IN_PROGRESS" }]]) {
      const f = fixture();
      f.client.checks.mockResolvedValue(checks);
      await expect(mergeCandidate({ entry, client: f.client, attempts: 2, sleep: async () => {} })).rejects.toThrow(
        /Timed out/,
      );
      expect(f.client.merge).not.toHaveBeenCalled();
    }
  });

  it("waits while only some required checks have been registered", async () => {
    const f = fixture();
    const readPR = f.client.pr.getMockImplementation();
    let blocked = true;
    f.client.pr.mockImplementation(async () => ({
      ...(await readPR()),
      mergeable_state: blocked ? "blocked" : "clean",
    }));
    f.client.checks.mockResolvedValueOnce([{ name: "Renovate artifact readiness", state: "SKIPPED" }]);
    const sleep = vi.fn(async () => {
      expect(f.client.merge).not.toHaveBeenCalled();
      blocked = false;
    });
    await mergeCandidate({ entry, client: f.client, attempts: 3, sleep });
    expect(sleep).toHaveBeenCalledOnce();
    expect(f.client.merge).toHaveBeenCalledOnce();
  });

  it("rechecks protection readiness immediately before merging", async () => {
    const f = fixture();
    const readPR = f.client.pr.getMockImplementation();
    f.client.pr.mockImplementationOnce(readPR).mockImplementationOnce(async () => ({
      ...(await readPR()),
      mergeable_state: "blocked",
    }));
    const sleep = vi.fn(async () => expect(f.client.merge).not.toHaveBeenCalled());
    await mergeCandidate({ entry, client: f.client, attempts: 3, sleep });
    expect(sleep).toHaveBeenCalledOnce();
    expect(f.client.merge).toHaveBeenCalledOnce();
  });

  it("preserves GitHub's refusal instead of bypassing protection", async () => {
    const f = fixture();
    f.client.merge.mockResolvedValue({ merged: false });
    await expect(mergeCandidate({ entry, client: f.client })).rejects.toThrow(/declined/);
    expect(f.client.merge).toHaveBeenCalledWith(10, "head-a");
  });
});

describe("required jobs no hosted runner took", () => {
  const check = (state, job) => ({ name: macos, state, link: link(job) });
  const noWait = async () => {};

  it("re-runs one, waits afresh for it, then merges", async () => {
    const f = fixture();
    f.client.checks
      .mockResolvedValueOnce([check("QUEUED", 1)])
      .mockResolvedValueOnce([check("CANCELLED", 1)])
      .mockResolvedValueOnce([check("QUEUED", 2)])
      .mockResolvedValueOnce([check("SUCCESS", 2)]);
    const log = vi.fn();
    // GitHub gives up on the job on the wait's last poll, as on 2026-12-07.
    await expect(mergeCandidate({ entry, client: f.client, attempts: 2, sleep: noWait, log })).resolves.toContain(
      "merged",
    );
    expect(f.events).toEqual([
      ["rerun", "1"],
      ["merge", "head-a"],
    ]);
    expect(f.client.annotations).toHaveBeenCalledWith("1");
    expect(log).toHaveBeenCalledExactlyOnceWith(`re-ran ${macos}, which no hosted runner took: ${link(1)}`);
  });

  it("keeps waiting while GitHub still shows the attempt it is re-running", async () => {
    const f = fixture();
    f.client.checks
      .mockResolvedValueOnce([check("CANCELLED", 1)])
      .mockResolvedValueOnce([check("CANCELLED", 1)])
      .mockResolvedValueOnce([check("SUCCESS", 2)]);
    await mergeCandidate({ entry, client: f.client, attempts: 3, sleep: noWait });
    expect(f.events).toEqual([
      ["rerun", "1"],
      ["merge", "head-a"],
    ]);
  });

  it("holds a job no runner took again after the lane's one re-run", async () => {
    const f = fixture();
    f.client.checks.mockResolvedValueOnce([check("CANCELLED", 1)]).mockResolvedValueOnce([check("CANCELLED", 2)]);
    await expect(mergeCandidate({ entry, client: f.client, attempts: 3, sleep: noWait })).rejects.toThrow(
      `one re-run: ${macos}`,
    );
    expect(f.events).toEqual([["rerun", "1"]]);
  });

  it("re-runs only once the job's workflow run has finished", async () => {
    const f = fixture();
    f.client.checks.mockResolvedValueOnce([check("CANCELLED", 1)]).mockResolvedValueOnce([check("CANCELLED", 1)]);
    f.client.workflowRun.mockResolvedValueOnce({ status: "in_progress" });
    const reruns = [];
    await mergeCandidate({
      entry,
      client: f.client,
      attempts: 3,
      sleep: async () => reruns.push(f.client.rerun.mock.calls.length),
    });
    expect(f.client.workflowRun).toHaveBeenCalledWith(47877667986);
    expect(reruns).toEqual([0, 1]);
    expect(f.client.merge).toHaveBeenCalledOnce();
  });

  it("holds a real failure beside a job no runner took, without re-running it", async () => {
    const f = fixture();
    f.client.checks.mockResolvedValue([
      check("CANCELLED", 1),
      { name: "Node 22 compatibility", state: "FAILURE", link: link(3) },
    ]);
    await expect(mergeCandidate({ entry, client: f.client, attempts: 2, sleep: noWait })).rejects.toThrow(
      /checks failed/,
    );
    expect(f.client.rerun).not.toHaveBeenCalled();
  });

  it.each([
    ["a runner took it", { job: { runner_id: 7, runner_name: "GitHub Actions 7" } }],
    ["it ran a step", { job: { steps: [{ name: "Set up job" }] } }],
    ["it ran for another head", { job: { head_sha: "head-old" } }],
    ["the link leads to another job", { job: { name: "Node 22 compatibility" } }],
    ["the job is not finished", { job: { status: "in_progress" } }],
    ["the job did not end cancelled", { job: { conclusion: "failure" } }],
    [
      "GitHub gives another reason",
      { annotations: [{ annotation_level: "failure", message: "The operation was canceled." }] },
    ],
    ["GitHub gives no reason", { annotations: [noRunner[1]] }],
    ["the reason is only a notice", { annotations: [{ annotation_level: "notice", message: NO_RUNNER }] }],
    ["the check links to no job", { details: "https://example.com/checks/1" }],
  ])("holds a cancellation when %s, without re-running it", async (_reason, { job, annotations, details }) => {
    const f = fixture();
    f.client.checks.mockResolvedValue([{ ...check("CANCELLED", 1), ...(details ? { link: details } : {}) }]);
    if (job) f.client.job.mockImplementation(async (id) => ({ ...unstarted(id, "head-a"), ...job }));
    if (annotations) f.client.annotations.mockResolvedValue(annotations);
    await expect(mergeCandidate({ entry, client: f.client, attempts: 2, sleep: noWait })).rejects.toThrow(
      /checks failed/,
    );
    expect(f.client.rerun).not.toHaveBeenCalled();
  });
});

describe("GitHub check startup responses", () => {
  it.each(["no checks reported", "no required checks reported"])("polls after %s", async (message) => {
    const error = Object.assign(new Error(message), {
      status: 1,
      stdout: "",
      stderr: `${message} on the 'harness-watch/claude' branch\n`,
    });
    const run = vi
      .fn()
      .mockImplementationOnce(() => {
        throw error;
      })
      .mockReturnValueOnce(JSON.stringify([{ name: "tests", state: "SUCCESS" }]));
    const f = fixture();
    f.client.checks = githubClient("owner/repo", run).checks;
    const sleep = vi.fn(async () => {});
    await mergeCandidate({ entry, client: f.client, attempts: 3, sleep });
    expect(sleep).toHaveBeenCalledOnce();
    expect(run).toHaveBeenCalledTimes(2);
    expect(f.client.merge).toHaveBeenCalledOnce();
  });

  it.each(["GraphQL: Resource not accessible", "HTTP 503: Service Unavailable", "not logged in"])(
    "preserves actual CLI errors: %s",
    (message) => {
      const error = Object.assign(new Error(message), { status: 1, stdout: "", stderr: message });
      const client = githubClient("owner/repo", () => {
        throw error;
      });
      expect(() => client.checks(10)).toThrow(error);
    },
  );
});

describe("trusted recorder artifacts", () => {
  const name = `watch-record-${entry.harness}-${entry.latest}`;
  const artifact = { name, expired: false, workflow_run: { id: 20, head_branch: "master" } };
  const workflow = {
    path: ".github/workflows/harness-watch.yml",
    event: "schedule",
    head_branch: "master",
    repository: { full_name: "owner/repo" },
    head_repository: { full_name: "owner/repo" },
  };

  it("retrieves the original date with the job token", async () => {
    const record = { harness: entry.harness, latest: entry.latest, date: next.date };
    let directory;
    const run = vi
      .fn(() => "{}")
      .mockReturnValueOnce(JSON.stringify([{ artifacts: [artifact] }]))
      .mockReturnValueOnce(JSON.stringify(workflow))
      .mockImplementationOnce((_command, args) => {
        directory = args[args.indexOf("--dir") + 1];
        writeFileSync(join(directory, `watch-record-${entry.harness}.json`), JSON.stringify(record));
        return "";
      });
    const client = githubClient("owner/repo", run, "job-token");
    expect(await client.record(entry)).toEqual(record);
    expect(run.mock.calls[0][1]).toContain("--paginate");
    for (const [, , options] of run.mock.calls) expect(options.env.GH_TOKEN).toBe("job-token");
    await client.update(10, "head-a");
    expect(run.mock.calls[3][2].env).toBeUndefined();
  });

  it.each([
    { event: "pull_request" },
    { path: ".github/workflows/ci.yml" },
    { head_branch: "contributor" },
    { head_repository: { full_name: "fork/repo" } },
  ])("ignores artifacts from an untrusted workflow run: %j", async (mutation) => {
    const run = vi
      .fn()
      .mockReturnValueOnce(JSON.stringify([{ artifacts: [artifact] }]))
      .mockReturnValueOnce(JSON.stringify({ ...workflow, ...mutation }));
    expect(await githubClient("owner/repo", run).record(entry)).toBeUndefined();
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("ignores expired artifacts", async () => {
    const run = vi.fn(() => JSON.stringify([{ artifacts: [{ ...artifact, expired: true }] }]));
    expect(await githubClient("owner/repo", run).record(entry)).toBeUndefined();
    expect(run).toHaveBeenCalledOnce();
  });
});

it("reads and re-runs jobs with the job token, and asks gh for each check's job link", () => {
  const run = vi.fn(() => "{}");
  const client = githubClient("owner/repo", run, "job-token");
  client.job("11");
  client.annotations("11");
  client.workflowRun("22");
  client.rerun("11");
  expect(run.mock.calls.map(([command, args, options]) => [command, args.join(" "), options.env?.GH_TOKEN])).toEqual([
    ["gh", "api repos/owner/repo/actions/jobs/11", "job-token"],
    ["gh", "api repos/owner/repo/check-runs/11/annotations", "job-token"],
    ["gh", "api repos/owner/repo/actions/runs/22", "job-token"],
    ["gh", "api repos/owner/repo/actions/jobs/11/rerun --method POST", "job-token"],
  ]);
  run.mockReturnValueOnce("[]");
  client.checks(10);
  expect(run.mock.calls.at(-1)[1].slice(-2)).toEqual(["--json", "name,state,link"]);
  expect(run.mock.calls.at(-1)[2].env).toBeUndefined();
});

it("uses expected SHAs for GitHub updates and squash merges, and paginates changed files", async () => {
  const run = vi.fn(() => "{}");
  const client = githubClient("owner/repo", run);
  await client.update(10, "before-update");
  expect(JSON.parse(run.mock.calls[0][2].input)).toEqual({ expected_head_sha: "before-update" });
  await client.merge(10, "reviewed-head");
  expect(JSON.parse(run.mock.calls[1][2].input)).toEqual({ sha: "reviewed-head", merge_method: "squash" });
  run.mockReturnValueOnce(JSON.stringify([[{ filename: "one" }], [{ filename: "two" }]]));
  expect(await client.files(10)).toEqual(["one", "two"]);
  expect(run.mock.calls[2][1]).toContain("--paginate");
});
