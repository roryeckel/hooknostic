import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it, vi } from "vitest";

import { parseRequest, rerunJobs } from "./rerun-harness-watch-jobs.mjs";

const repo = "owner/repo";
const link = (job, owner = repo) => `https://github.com/${owner}/actions/runs/47877667986/job/${job}`;
const macos = "lint + typecheck + test (macos-latest)";
const request = {
  harness: "claude",
  latest: "9.0.1",
  number: 10,
  head: "head-a",
  updates: 0,
  jobs: [{ id: "146833636713", name: macos, link: link("146833636713") }],
};

describe("the automerge-rerun job's script", () => {
  it("re-runs each requested job with the step's token and lists it", () => {
    const run = vi.fn(() => "");
    const report = vi.fn();
    const failed = rerunJobs({ repo, request: parseRequest(JSON.stringify(request), repo), run, report });
    expect(failed).toBeUndefined();
    expect(run.mock.calls).toEqual([
      ["gh", ["api", "repos/owner/repo/actions/jobs/146833636713/rerun", "--method", "POST"], { encoding: "utf8" }],
    ]);
    expect(report).toHaveBeenCalledExactlyOnceWith(
      `claude 9.0.1: re-ran ${macos}, which no hosted runner took: ${request.jobs[0].link}`,
    );
  });

  // Review finding: a refused POST failed the job, so no later lane was merged.
  it("returns why a re-run failed, and re-runs nothing after it", () => {
    const two = { ...request, jobs: [...request.jobs, { id: "7", name: "other", link: link("7") }] };
    const run = vi.fn(() => {
      throw Object.assign(new Error("gh failed"), { stderr: "HTTP 403: Resource not accessible\nmore" });
    });
    const failed = rerunJobs({ repo, request: parseRequest(JSON.stringify(two), repo), run });
    expect(failed).toBe(`${macos} (${request.jobs[0].link}): HTTP 403: Resource not accessible`);
    expect(run).toHaveBeenCalledOnce();
  });

  it.each([
    ["no jobs", { ...request, jobs: [] }],
    ["a non-numeric id", { ...request, jobs: [{ ...request.jobs[0], id: "1/../../dispatches" }] }],
    ["a link to another job", { ...request, jobs: [{ ...request.jobs[0], link: link("7") }] }],
    [
      "a link to another repository",
      { ...request, jobs: [{ ...request.jobs[0], link: link("146833636713", "fork/repo") }] },
    ],
    [
      "a link outside Actions",
      { ...request, jobs: [{ ...request.jobs[0], link: "https://example.com/job/146833636713" }] },
    ],
    ["a repeated job", { ...request, jobs: [request.jobs[0], request.jobs[0]] }],
    ["no lane", { jobs: request.jobs }],
  ])("refuses a request with %s", (_reason, value) => {
    expect(() => parseRequest(JSON.stringify(value), repo)).toThrow();
  });

  // The job holding Actions write installs no dependencies, so the script
  // must load nothing but Node built-ins and the sibling module it names, and
  // that module the same: no static, side-effect, multi-line or dynamic import.
  it("loads only Node built-ins", () => {
    for (const file of ["rerun-harness-watch-jobs.mjs", "is-main-module.mjs"]) {
      const source = readFileSync(fileURLToPath(new URL(file, import.meta.url)), "utf8");
      expect(source, file).not.toMatch(/\bimport\s*\(|\brequire\s*\(/);
      const specifiers = [...source.matchAll(/^import\b[^;]*?["']([^"']+)["'];?$/gms)].map((match) => match[1]);
      expect(specifiers.length, file).toBeGreaterThan(0);
      const imports = source.match(/^import\b/gm) ?? [];
      expect(specifiers, file).toHaveLength(imports.length);
      for (const specifier of specifiers) {
        expect(specifier, file).toMatch(/^(node:|\.\/is-main-module\.mjs$)/);
      }
    }
  });
});
