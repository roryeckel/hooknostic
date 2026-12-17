// The harness-watch `automerge-rerun` job's only step, and the only code that
// holds the Actions write token. It imports Node built-ins alone, so that job
// installs no dependencies: it re-runs the required jobs the read-only
// coordinator found no hosted runner took, and nothing else.
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";

import { isMainModule } from "./is-main-module.mjs";

/** A check's link to its Actions job, as `gh pr checks --json link` gives it. */
export const JOB_LINK = /^https:\/\/github\.com\/[^/]+\/[^/]+\/actions\/runs\/\d+\/job\/(\d+)$/;

/** Validate the coordinator's request for `repo` before any job is re-run. */
export function parseRequest(text, repo) {
  const request = JSON.parse(text);
  const jobs = request?.jobs;
  if (typeof request?.harness !== "string" || typeof request.latest !== "string" || !Array.isArray(jobs)) {
    throw new Error("Malformed re-run request");
  }
  if (jobs.length === 0) throw new Error("Re-run request names no job");
  const prefix = `https://github.com/${repo}/actions/runs/`;
  for (const job of jobs) {
    if (
      typeof job?.name !== "string" ||
      !/^\d+$/.test(job.id ?? "") ||
      job.link?.match(JOB_LINK)?.[1] !== job.id ||
      !job.link.startsWith(prefix)
    ) {
      throw new Error("Re-run request names a job without its own job link in this repository");
    }
  }
  if (new Set(jobs.map((job) => job.id)).size !== jobs.length) throw new Error("Re-run request repeats a job");
  return request;
}

/**
 * POST each job's re-run. Returns why one failed, or undefined; the jobs
 * after a failed one are not re-run, and automerge-resume holds the lane.
 */
export function rerunJobs({ repo, request, run = execFileSync, report = () => {} }) {
  for (const job of request.jobs) {
    try {
      run("gh", ["api", `repos/${repo}/actions/jobs/${job.id}/rerun`, "--method", "POST"], { encoding: "utf8" });
    } catch (error) {
      const reason = `${job.name} (${job.link}): ${
        String(error.stderr || error.message)
          .trim()
          .split(/\r?\n/)[0]
      }`;
      report(`${request.harness} ${request.latest}: could not re-run ${reason}`);
      return reason;
    }
    report(`${request.harness} ${request.latest}: re-ran ${job.name}, which no hosted runner took: ${job.link}`);
  }
  return undefined;
}

if (isMainModule(import.meta.url, process.argv[1])) {
  const repo = process.env.GH_REPO;
  if (!repo || !process.env.WATCH_RERUN || !process.env.GITHUB_OUTPUT) {
    throw new Error("usage: GH_REPO, WATCH_RERUN and GITHUB_OUTPUT required");
  }
  const failed = rerunJobs({
    repo,
    request: parseRequest(process.env.WATCH_RERUN, repo),
    report: (line) => {
      console.log(line);
      if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `- ${line}\n`);
    },
  });
  // A failed re-run still lets automerge-resume carry on with the later lanes.
  if (failed) appendFileSync(process.env.GITHUB_OUTPUT, `failed=${failed.replace(/[\r\n]/g, " ")}\n`);
}
