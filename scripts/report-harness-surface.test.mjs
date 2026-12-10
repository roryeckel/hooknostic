// Tests for the surface lane's issue writer against an in-memory GitHub:
// where a leg's artifact lands, the artifact boundary checks, the body cap,
// per-lane fingerprint dedupe, and the extraction incident's lifecycle.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, normalize, posix } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { verdictOf } from "./harness-surface.mjs";
import {
  capBody,
  changeTitle,
  checkLane,
  checkVerdict,
  incidentTitle,
  laneEvidenceDir,
  MAX_BODY_CHARS,
  MAX_VERDICT_BYTES,
  readEvidence,
  report,
} from "./report-harness-surface.mjs";

const scratch = mkdtempSync(join(tmpdir(), "hkn-surface-report-test-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const RUN = "https://github.com/owner/project/actions/runs/123";
const FP_A = "a".repeat(64);
const FP_B = "b".repeat(64);
/** The preview the extractor writes for one added field (previewOf). */
const PREVIEW = [{ kind: "added", path: ["events", "x"], after: "{}" }];
/** How the writer renders PREVIEW. */
const RENDERED = "- `events.x`: `{}`";
/** One report-surface leg's matrix entry, as the reporter receives it. */
const matrixOf = ([lane, version]) => ({ lane, version });

/** The verdict file harness-surface.mjs writes (verdictOf), for one lane. */
function verdictFile(lane, { verdict, version = "0.175.0", fingerprint = FP_A, reason, preview = PREVIEW }) {
  const exitCode = { unchanged: "0", changed: "4" }[verdict] ?? "6";
  const value = { harness: lane, latest: version, exitCode, verdict };
  if (verdict === "changed") {
    Object.assign(value, { baseline: "0.174.0", entryCount: Math.max(1, preview.length), fingerprint, preview });
  }
  if (verdict === "unchanged") Object.assign(value, { baseline: "0.174.0", entryCount: 0, fingerprint: FP_A });
  if (reason !== undefined) value.reason = reason;
  return value;
}

/**
 * Writes one lane's artifact the way the surface job lays it out. `raw`
 * replaces the verdict file's text; `entries` writes a complete entries file
 * of that many bytes, and `diff` a rendered diff: the reporter reads neither.
 */
function evidence(name, lane, { verdict, raw, diff, entries, ...options } = {}) {
  const dir = join(scratch, name);
  const base = join(dir, `surface-${lane}`);
  mkdirSync(base, { recursive: true });
  if (raw !== undefined) writeFileSync(join(base, `surface-verdict-${lane}.json`), raw);
  else if (verdict !== undefined) {
    writeFileSync(
      join(base, `surface-verdict-${lane}.json`),
      JSON.stringify(verdictFile(lane, { verdict, ...options })),
    );
  }
  if (diff !== undefined) writeFileSync(join(base, `surface-diff-${lane}.md`), diff);
  if (entries !== undefined) {
    const filler = "x".repeat(entries);
    writeFileSync(
      join(base, `surface-entries-${lane}.json`),
      JSON.stringify({
        lane,
        version: "0.175.0",
        fingerprint: FP_B,
        entries: [{ kind: "added", path: ["x"], after: filler }],
      }),
    );
  }
  return dir;
}
/** An in-memory GitHub answering the gh calls the writer makes. */
function fakeGitHub() {
  const issues = [];
  const calls = [];
  const bot = { login: "app/github-actions" };
  const gh = (args) => {
    calls.push(args);
    const [noun, verb] = args;
    const flag = (name) => args[args.indexOf(name) + 1];
    const body = (file) => readFileSync(file, "utf8");
    if (noun === "label") return "";
    if (noun === "issue" && verb === "list") {
      return JSON.stringify(
        issues
          .filter((issue) => issue.open && issue.title.includes(flag("--search").slice(0, 20)))
          .map(({ number, title }) => ({ number, title })),
      );
    }
    if (noun === "issue" && verb === "view") {
      const issue = issues.find((candidate) => candidate.number === Number(args[2]));
      return JSON.stringify({ body: issue.body, author: issue.author, comments: issue.comments });
    }
    if (noun === "issue" && verb === "create") {
      const number = issues.length + 1;
      issues.push({
        number,
        title: flag("--title"),
        body: body(flag("--body-file")),
        author: bot,
        comments: [],
        open: true,
      });
      return `https://github.com/owner/project/issues/${number}\n`;
    }
    if (noun === "issue" && verb === "comment") {
      issues
        .find((issue) => issue.number === Number(args[2]))
        .comments.push({ body: body(flag("--body-file")), author: bot });
      return "";
    }
    if (noun === "issue" && verb === "close") {
      const issue = issues.find((candidate) => candidate.number === Number(args[2]));
      issue.open = false;
      issue.closedWith = flag("--comment");
      return "";
    }
    throw new Error(`unexpected gh ${args.join(" ")}`);
  };
  return { issues, calls, gh };
}

const run = (github, leg, evidenceDir, downloadOutcome = "success") => {
  let summary = "";
  const result = report({
    ...leg,
    downloadOutcome,
    evidenceDir,
    runUrl: RUN,
    gh: github.gh,
    summary: (text) => (summary += text),
  });
  return { ...result, summary };
};

/**
 * Where actions/download-artifact v8 puts each artifact it downloads,
 * transcribed from v8.0.2 (9000827) src/download-artifact.ts, lines 185-194:
 * a download by name, with merge-multiple, or of exactly one matched
 * artifact goes directly into `path`; otherwise each artifact gets
 * `path/<artifact name>/`. Patterns here only ever use `*`.
 */
function downloadArtifactV8({ name, pattern, path, "merge-multiple": merge }, runArtifacts) {
  const glob = (p) =>
    new RegExp(
      `^${p
        .split("*")
        .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
        .join("[^/]*")}$`,
    );
  const matched = name
    ? runArtifacts.filter((a) => a === name)
    : pattern
      ? runArtifacts.filter((a) => glob(pattern).test(a))
      : runArtifacts;
  const direct = Boolean(name) || merge === "true" || matched.length === 1;
  return matched.map((artifact) => ({ artifact, dir: direct ? path : posix.join(path, artifact) }));
}

/** The report-surface download step's inputs for one lane, read from the workflow. */
function downloadInputs(lane) {
  const workflow = readFileSync(new URL("../.github/workflows/harness-watch.yml", import.meta.url), "utf8");
  const job = workflow.slice(workflow.indexOf("\n  report-surface:\n"), workflow.indexOf("\n  drift:\n"));
  const step = job.slice(job.indexOf("uses: actions/download-artifact@v8"));
  const inputs = {};
  for (const key of ["name", "pattern", "path", "merge-multiple"]) {
    const value = step.match(new RegExp(`^ {10}${key}: (.+?)\\r?$`, "m"))?.[1];
    if (value !== undefined) inputs[key] = value.replaceAll("${{ matrix.harness }}", lane);
  }
  return inputs;
}

describe("where a leg's artifact lands", () => {
  const verdictFor = (lane) => JSON.stringify({ harness: lane, latest: "1.0.0", exitCode: "0", verdict: "unchanged" });

  it.each([
    ["one artifact in the run", ["surface-codex"]],
    ["several artifacts in the run", ["surface-codex", "surface-copilot", "surface-opencode-v2"]],
  ])("reads each lane's verdict where download-artifact v8 puts it: %s", (_, runArtifacts) => {
    for (const artifact of runArtifacts) {
      const lane = artifact.slice("surface-".length);
      const placed = downloadArtifactV8(downloadInputs(lane), runArtifacts);
      // Exactly this lane's artifact, in the directory the reporter reads.
      expect(placed.map((p) => p.artifact)).toEqual([artifact]);
      expect(normalize(placed[0].dir)).toBe(normalize(laneEvidenceDir("surface-evidence", lane)));
      const root = mkdtempSync(join(scratch, "layout-"));
      mkdirSync(join(root, placed[0].dir), { recursive: true });
      writeFileSync(join(root, placed[0].dir, `surface-verdict-${lane}.json`), verdictFor(lane));
      expect(readEvidence(join(root, "surface-evidence"), lane, "1.0.0").verdict).toBe("unchanged");
    }
  });

  it("downloads nothing for a lane whose leg uploaded nothing, which reads as missing", () => {
    expect(downloadArtifactV8(downloadInputs("pi"), ["surface-codex"])).toEqual([]);
    expect(readEvidence(join(scratch, "nothing-downloaded"), "pi", "1.0.0").verdict).toBe("missing");
  });

  it("transcribes v8's rule: a lone pattern match is not given its own directory", () => {
    const inputs = { pattern: "surface-*", path: "surface-evidence" };
    expect(downloadArtifactV8(inputs, ["surface-codex"])).toEqual([
      { artifact: "surface-codex", dir: "surface-evidence" },
    ]);
    expect(downloadArtifactV8(inputs, ["surface-codex", "surface-pi"])).toEqual([
      { artifact: "surface-codex", dir: "surface-evidence/surface-codex" },
      { artifact: "surface-pi", dir: "surface-evidence/surface-pi" },
    ]);
  });
});

/** The text of `markdown` outside its code spans (CommonMark: a backtick run closed by an equal run). */
function outsideCodeSpans(markdown) {
  let out = "";
  let at = 0;
  while (at < markdown.length) {
    const open = /`+/g;
    open.lastIndex = at;
    const start = open.exec(markdown);
    if (start === null) break;
    const close = new RegExp(`(?<!\`)${start[0]}(?!\`)`, "g");
    close.lastIndex = start.index + start[0].length;
    const end = close.exec(markdown);
    if (end === null) break;
    out += markdown.slice(at, start.index);
    at = end.index + end[0].length;
  }
  return out + markdown.slice(at);
}

describe("artifact boundary", () => {
  it("accepts only a known lane and a version for its leg", () => {
    expect(checkLane("codex", "0.175.0")).toEqual({ lane: "codex", version: "0.175.0" });
    expect(() => checkLane("../etc", "0.175.0")).toThrow(/invalid lane or version/);
    expect(() => checkLane("codex", "0.175.0\nverdict=changed")).toThrow(/invalid lane or version/);
    expect(() => checkLane(undefined, undefined)).toThrow(/invalid lane or version/);
  });

  it("never reads a missing, mismatched or out-of-enum verdict as unchanged", () => {
    expect(readEvidence(evidence("missing", "codex", {}), "codex", "0.175.0").verdict).toBe("missing");
    expect(
      readEvidence(evidence("other-version", "codex", { verdict: "unchanged", version: "0.176.0" }), "codex", "0.175.0")
        .verdict,
    ).toBe("invalid");
    expect(readEvidence(evidence("odd-verdict", "codex", { verdict: "fine" }), "codex", "0.175.0").verdict).toBe(
      "invalid",
    );
    expect(
      readEvidence(evidence("bad-fp", "codex", { verdict: "changed", fingerprint: "x" }), "codex", "0.175.0").verdict,
    ).toBe("invalid");
    expect(readEvidence(evidence("ok", "codex", { verdict: "changed" }), "codex", "0.175.0")).toMatchObject({
      verdict: "changed",
      fingerprint: FP_A,
    });
    // A verdict must agree with its exit code.
    const disagreeing = JSON.stringify({ ...verdictFile("codex", { verdict: "changed" }), exitCode: "0" });
    expect(readEvidence(evidence("disagree", "codex", { raw: disagreeing }), "codex", "0.175.0").verdict).toBe(
      "invalid",
    );
  });

  it("reads the fingerprint from the small verdict, whatever the size of the complete entries", () => {
    // 2 MiB of entries naming another fingerprint, and none at all: neither matters.
    const large = evidence("large-entries", "codex", { verdict: "changed", entries: 2 * 1024 * 1024 });
    expect(readEvidence(large, "codex", "0.175.0")).toMatchObject({ verdict: "changed", fingerprint: FP_A });
    const none = evidence("no-entries", "codex", { verdict: "changed" });
    expect(readEvidence(none, "codex", "0.175.0")).toMatchObject({ verdict: "changed", fingerprint: FP_A });
  });

  it("accepts the verdict the extractor writes, and refuses one past the verdict size", () => {
    const compared = {
      code: 4,
      entries: [{ kind: "added", path: ["hookEvents"], item: "Interrupt" }],
      fingerprint: FP_B,
    };
    const written = verdictOf({ lane: "codex", version: "0.175.0", compared, baseline: "0.174.0" });
    expect(checkVerdict(written, "codex", "0.175.0")).toBeUndefined();
    const failure = verdictOf({
      lane: "codex",
      version: "0.175.0",
      failure: new Error("npm pack failed\nsecond line"),
    });
    expect(failure).toMatchObject({ verdict: "extraction-failure", exitCode: "6", reason: "npm pack failed" });
    expect(checkVerdict(failure, "codex", "0.175.0")).toBeUndefined();
    const padded = JSON.stringify(written).replace("{", `{"padding":"${"x".repeat(MAX_VERDICT_BYTES)}",`);
    expect(readEvidence(evidence("oversized", "codex", { raw: padded }), "codex", "0.175.0")).toMatchObject({
      verdict: "invalid",
      reason: expect.stringMatching(/larger/),
    });
  });

  it.each([
    ["null", "null"],
    ["an array", "[]"],
    ["a string", '"changed"'],
    ["a number", "4"],
    ["not JSON", "{"],
  ])("reads a verdict file holding %s as this lane's invalid evidence, not a crash", (_, raw) => {
    const dir = evidence(`malformed-${raw.length}-${raw.charCodeAt(0)}`, "codex", { raw });
    expect(readEvidence(dir, "codex", "0.175.0").verdict).toBe("invalid");
    const github = fakeGitHub();
    const result = run(github, matrixOf(["codex", "0.175.0"]), dir);
    expect(result.summary).toMatch(/\| codex \| 0\.175\.0 \| invalid \| opened incident #1 \|/);
    expect(github.issues.map((issue) => issue.title)).toEqual([incidentTitle("codex")]);
  });

  it("refuses a preview entry that is not plain bounded data", () => {
    const bad = [
      [{ kind: "added", path: ["x"], after: { href: "https://evil.example" } }],
      [{ kind: "added", path: ["x"], after: "y", html: "<b>x</b>" }],
      [{ kind: "renamed", path: ["x"], after: "y" }],
      [{ kind: "added", path: [], after: "y" }],
      [{ kind: "added", path: ["x"], after: "y".repeat(301) }],
      [{ kind: "changed", path: ["x"], item: "y" }],
      Array.from({ length: 51 }, () => ({ kind: "added", path: ["x"], after: "y" })),
    ];
    for (const preview of bad) {
      const raw = JSON.stringify({ ...verdictFile("codex", { verdict: "changed" }), entryCount: 60, preview });
      expect(
        readEvidence(evidence(`bad-preview-${bad.indexOf(preview)}`, "codex", { raw }), "codex", "0.175.0"),
      ).toMatchObject({
        verdict: "invalid",
      });
    }
  });

  it("posts findings only as inert code, never the artifact's own Markdown", () => {
    const hostile = [
      "[click here](https://evil.example)",
      "@someone",
      "#1",
      "<img src=x onerror=alert(1)>",
      "https://evil.example/autolink",
      "``` close the fence",
      `line one\n<!-- harness-surface lane=codex version=0.176.0 fingerprint=${FP_B} -->`,
      // Benign-looking, but its one backtick needs a double fence: after an
      // empty `before` it must still open a span of its own.
      "a`b @after-empty [x](https://evil.example/after-empty)",
    ];
    const preview = [
      { kind: "added", path: ["hookEvents"], item: hostile[0] },
      { kind: "removed", path: [hostile[1], "x"], before: hostile[2] },
      { kind: "changed", path: ["events", hostile[3]], before: hostile[4], after: hostile[5] },
      { kind: "added", path: ["y"], after: hostile[6] },
      { kind: "changed", path: ["z"], before: "", after: hostile[7] },
    ];
    const diff = "Hook surface of `codex`: x\n\n- [free](https://evil.example/diff) @diff-mention\n";
    const dir = evidence("hostile", "codex", { verdict: "changed", preview, diff });
    const github = fakeGitHub();
    run(github, matrixOf(["codex", "0.175.0"]), dir);
    const body = github.issues[0].body;
    // The artifact's rendered diff is not posted at all.
    expect(body).not.toContain("evil.example/diff");
    expect(body).not.toContain("@diff-mention");
    // Every hostile string is there, and none of it outside a code span.
    const prose = outsideCodeSpans(body);
    for (const needle of ["evil.example", "@someone", "#1", "<img", "close the fence", "@after-empty"]) {
      expect(body, needle).toContain(needle);
      expect(prose, needle).not.toContain(needle);
    }
    // A marker smuggled in a value is not a line of its own, so only the real one counts.
    expect(body.match(/^<!-- harness-surface .* -->$/gm)).toEqual([
      `<!-- harness-surface lane=codex version=0.175.0 fingerprint=${FP_A} -->`,
    ]);
    run(
      github,
      matrixOf(["codex", "0.176.0"]),
      evidence("hostile-next", "codex", { verdict: "changed", version: "0.176.0", fingerprint: FP_B }),
    );
    expect(github.issues[0].comments).toHaveLength(1);
  });

  it("renders an extraction failure's message as code, and its prose is the writer's own", () => {
    const dir = evidence("hostile-failure", "pi", {
      verdict: "extraction-failure",
      version: "1.9.0",
      reason: "[x](https://evil.example) @someone",
    });
    const github = fakeGitHub();
    run(github, matrixOf(["pi", "1.9.0"]), dir);
    const body = github.issues[0].body;
    expect(body).toContain("the extraction failed after its retries");
    expect(body).toContain("@someone");
    expect(outsideCodeSpans(body)).not.toContain("@someone");
    expect(outsideCodeSpans(body)).not.toContain("evil.example");
  });

  it("reports nothing when the artifacts did not download, and fails the job", () => {
    const github = fakeGitHub();
    const result = run(
      github,
      matrixOf(["codex", "0.175.0"]),
      evidence("no-download", "codex", { verdict: "changed" }),
      "failure",
    );
    expect(result.failed).toBe(true);
    expect(github.calls).toEqual([]);
    expect(result.summary).toContain("did not download");
  });
});

describe("body size", () => {
  it("caps a body under GitHub's limit and keeps the marker", () => {
    const diff = Array.from({ length: 3000 }, (_, i) => `- \`events.e${i}\`: \`${"x".repeat(40)}\``).join("\n");
    const body = capBody("head", diff, "<!-- marker -->", "…truncated");
    expect(body.length).toBeLessThanOrEqual(MAX_BODY_CHARS);
    expect(body).toContain("…truncated");
    expect(body.trimEnd().endsWith("<!-- marker -->")).toBe(true);
  });
});

describe("per-lane dedupe by fingerprint", () => {
  it("opens one issue per lane, stays quiet on the same findings, and comments on new ones", () => {
    const github = fakeGitHub();
    const leg = (version) => matrixOf(["codex", version]);
    run(github, leg("0.175.0"), evidence("first", "codex", { verdict: "changed" }));
    expect(github.issues.map((issue) => issue.title)).toEqual([changeTitle("codex")]);
    expect(github.issues[0].body).toContain(RENDERED);
    expect(github.issues[0].body).toContain(`<!-- harness-surface lane=codex version=0.175.0 fingerprint=${FP_A} -->`);
    // A newer build with the same findings writes nothing.
    const same = run(github, leg("0.176.0"), evidence("same", "codex", { verdict: "changed", version: "0.176.0" }));
    expect(github.issues).toHaveLength(1);
    expect(github.issues[0].comments).toHaveLength(0);
    expect(same.summary).toContain("already has these findings");
    // Different findings add one comment to the same issue.
    run(
      github,
      leg("0.177.0"),
      evidence("new", "codex", { verdict: "changed", version: "0.177.0", fingerprint: FP_B }),
    );
    expect(github.issues).toHaveLength(1);
    expect(github.issues[0].comments).toHaveLength(1);
    expect(github.issues[0].comments[0].body).toContain("New findings at `0.177.0`");
  });

  it("does not trust a marker someone else wrote", () => {
    const github = fakeGitHub();
    run(github, matrixOf(["codex", "0.175.0"]), evidence("seed", "codex", { verdict: "changed" }));
    github.issues[0].comments.push({
      body: `<!-- harness-surface lane=codex version=0.176.0 fingerprint=${FP_B} -->`,
      author: { login: "someone" },
    });
    run(
      github,
      matrixOf(["codex", "0.176.0"]),
      evidence("spoof", "codex", { verdict: "changed", version: "0.176.0", fingerprint: FP_B }),
    );
    expect(github.issues[0].comments.at(-1).author.login).toBe("app/github-actions");
  });

  it("files a new issue when only a similar title is open", () => {
    const github = fakeGitHub();
    github.issues.push({
      number: 1,
      title: `${changeTitle("codex")} (old)`,
      body: "",
      author: {},
      comments: [],
      open: true,
    });
    run(github, matrixOf(["codex", "0.175.0"]), evidence("similar", "codex", { verdict: "changed" }));
    expect(github.issues.map((issue) => issue.title)).toEqual([`${changeTitle("codex")} (old)`, changeTitle("codex")]);
  });
});

describe("extraction incidents", () => {
  it("opens one incident for a failed or missing extraction, and closes it on recovery", () => {
    const github = fakeGitHub();
    const failed = evidence("failed", "pi", {
      verdict: "extraction-failure",
      version: "1.9.0",
      reason: "npm pack failed",
    });
    run(github, matrixOf(["pi", "1.9.0"]), failed);
    expect(github.issues.map((issue) => issue.title)).toEqual([incidentTitle("pi")]);
    expect(github.issues[0].body).toContain("npm pack failed");
    // The same version failing again adds nothing; a newer one adds a comment.
    run(github, matrixOf(["pi", "1.9.0"]), failed);
    expect(github.issues[0].comments).toHaveLength(0);
    run(github, matrixOf(["pi", "1.9.1"]), evidence("missing-verdict", "pi", { version: "1.9.1" }));
    expect(github.issues[0].comments).toHaveLength(1);
    expect(github.issues[0].comments[0].body).toContain("no verdict arrived");
    // An extraction that succeeds closes the incident.
    const recovered = run(
      github,
      matrixOf(["pi", "1.9.2"]),
      evidence("recovered", "pi", { verdict: "unchanged", version: "1.9.2" }),
    );
    expect(github.issues[0].open).toBe(false);
    expect(github.issues[0].closedWith).toContain(RUN);
    expect(recovered.summary).toMatch(/\| pi \| 1\.9\.2 \| unchanged \| closed incident #1 \|/);
  });

  it("writes every lane's verdict to the step summary, unchanged ones included", () => {
    const github = fakeGitHub();
    const dir = evidence("summary", "codex", { verdict: "unchanged" });
    const result = run(github, matrixOf(["codex", "0.175.0"]), dir);
    expect(result.summary).toMatch(/\| codex \| 0\.175\.0 \| unchanged \| none \|/);
    expect(github.calls.filter(([, verb]) => verb === "create" || verb === "comment")).toEqual([]);
  });

  it("removes the directory it writes issue bodies to, even when gh fails", () => {
    const bodyDirs = (calls) =>
      calls
        .filter((args) => args.includes("--body-file"))
        .map((args) => dirname(args[args.indexOf("--body-file") + 1]));
    // An issue and an incident: each report writes a body file.
    const github = fakeGitHub();
    run(github, matrixOf(["codex", "0.175.0"]), evidence("scratch-changed", "codex", { verdict: "changed" }));
    run(
      github,
      matrixOf(["pi", "1.9.0"]),
      evidence("scratch-failure", "pi", { verdict: "extraction-failure", version: "1.9.0", reason: "npm pack failed" }),
    );
    // A gh that fails after the body is written: the report fails, and still cleans up.
    const failing = fakeGitHub();
    const failed = run(
      {
        ...failing,
        gh: (args) => {
          if (args[1] === "create") {
            failing.calls.push(args);
            throw new Error("gh: HTTP 502");
          }
          return failing.gh(args);
        },
      },
      matrixOf(["codex", "0.175.0"]),
      evidence("scratch-gh-fails", "codex", { verdict: "changed" }),
    );
    expect(failed.failed).toBe(true);
    const dirs = [...bodyDirs(github.calls), ...bodyDirs(failing.calls)];
    expect(dirs).toHaveLength(3);
    for (const dir of dirs) expect(existsSync(dir), dir).toBe(false);
  });
});
