// Issue writer for the harness-watch surface lane (one report-surface leg).
//
//   node scripts/report-harness-surface.mjs <evidence-dir>
//
// Environment: LANE and VERSION (this leg's surface-detect matrix entry),
// DOWNLOAD_OUTCOME (the artifact download step's outcome), RUN_URL, GH_REPO
// and GH_TOKEN (for gh), GITHUB_STEP_SUMMARY. The leg's `surface-<lane>`
// artifact is read from <evidence-dir>/surface-<lane>/: the workflow
// downloads it there by its exact name, which matches at most one artifact,
// and download-artifact extracts a single match directly into the path given.
//
// The downloaded artifacts are an input boundary: the surface job that wrote
// them processed third-party package bytes. Everything the reporter needs is
// in the small verdict file (checkVerdict), which is size-limited and checked
// whole: the lane and version against this leg's, the verdict against its
// enum and its exit code, the fingerprint's form, and each preview entry's
// shape. The complete entries file is never read, so a diff of any size is
// reported. Malformed evidence is this lane's invalid verdict, never a crash.
//
// No Markdown from the artifact is posted. The findings are rendered here,
// from the validated plain-data preview, by harness-surface-render.mjs:
// every package-derived string goes into a code span no input can close, so
// it cannot carry a link, a mention, an issue reference, HTML or a marker
// into a bot-authored issue. The prose around it is this script's own.
//
// Per lane, at most one open issue of each kind:
//   - `harness-watch: <lane> hook surface changed` -- opened for the first
//     changed verdict; a later build adds a comment only when its findings
//     (their fingerprint) differ from the last ones reported. A human closes
//     it with the snapshot refresh.
//   - `harness-watch: <lane> hook surface extraction failing` -- an incident,
//     opened when extraction still failed after the extractor's fetch retries
//     and the job's second attempt, or when no verdict arrived; it is closed
//     by the next run that extracts the lane.
// Each lane's outcome is also written to the step summary.
import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { harnessLanes } from "./harness-lanes.mjs";
import { checkPreviewEntry, code, PREVIEW_ENTRIES, renderEntries, renderFailure } from "./harness-surface-render.mjs";
import { isMainModule } from "./is-main-module.mjs";

const VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const FINGERPRINT = /^[0-9a-f]{64}$/;
const VERDICTS = new Set(["unchanged", "changed", "extraction-failure"]);
const RUN_URL = /^https:\/\/[\w.-]+\/[\w.-]+\/[\w.-]+\/actions\/runs\/\d+$/;
/** Comments and bodies are trusted for markers only when this workflow wrote them. */
const WORKFLOW_AUTHOR = /^(?:app\/)?github-actions(?:\[bot\])?$/;
/** Below GitHub's 65,536-character limit for an issue body or a comment. */
export const MAX_BODY_CHARS = 60_000;
/** A verdict is a few hundred bytes (verdictOf); anything this large is not one. */
export const MAX_VERDICT_BYTES = 256 * 1024;
/** As harness-surface.mjs's MAX_REASON_CHARS: a failure reason is one line this long at most. */
const MAX_REASON_CHARS = 500;
const LABEL = "harness-watch";

export const changeTitle = (lane) => `harness-watch: ${lane} hook surface changed`;
export const incidentTitle = (lane) => `harness-watch: ${lane} hook surface extraction failing`;
const changeMarker = (lane, version, fingerprint) =>
  `<!-- harness-surface lane=${lane} version=${version} fingerprint=${fingerprint} -->`;
const incidentMarker = (lane, version) => `<!-- harness-surface-incident lane=${lane} version=${version} -->`;

/** This leg's lane and version, as surface-detect's matrix gave them: a known lane and a version. */
export function checkLane(lane, version) {
  if (typeof lane !== "string" || !Object.hasOwn(harnessLanes, lane) || !VERSION.test(version ?? "")) {
    throw new Error(`invalid lane or version ${JSON.stringify({ lane, version })}`);
  }
  return { lane, version };
}

/** Where this leg's artifact is read from (see the header). */
export const laneEvidenceDir = (evidenceDir, lane) => join(evidenceDir, `surface-${lane}`);

function readText(file, limit) {
  if (!existsSync(file)) return { status: "absent" };
  if (statSync(file).size > limit) return { status: "too-large" };
  return { status: "read", text: readFileSync(file, "utf8") };
}

const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * Why a parsed verdict file is not a verdict for this leg, or undefined
 * when it is: an object naming this lane and version, a verdict from the
 * set, an exit code that agrees with it, and for `changed` a baseline, an
 * entry count and a fingerprint. The fingerprint comes from here, never from
 * the complete entries file, which can be any size and is not read.
 */
export function checkVerdict(value, lane, version) {
  if (!isPlainObject(value)) return "the verdict is not a JSON object";
  if (value.harness !== lane || value.latest !== version) return "the verdict names another lane or version";
  if (!VERDICTS.has(value.verdict)) return "the verdict is not unchanged, changed or extraction-failure";
  if (typeof value.exitCode !== "string" || !/^\d{1,3}$/.test(value.exitCode)) return "the exit code is not a number";
  const exits = { unchanged: "0", changed: "4" };
  const agrees =
    value.verdict in exits ? value.exitCode === exits[value.verdict] : !Object.values(exits).includes(value.exitCode);
  if (!agrees) return "the verdict and its exit code disagree";
  if (value.verdict === "changed") {
    if (!FINGERPRINT.test(value.fingerprint ?? "")) return "the fingerprint is not a SHA-256";
    if (!VERSION.test(value.baseline ?? "")) return "the baseline is not a version";
    if (!Number.isInteger(value.entryCount) || value.entryCount < 1) return "the entry count is not a positive integer";
    const { preview } = value;
    if (!Array.isArray(preview) || preview.length > Math.min(PREVIEW_ENTRIES, value.entryCount)) {
      return "the preview is not a bounded list";
    }
    if (!preview.every(checkPreviewEntry)) return "a preview entry is not plain bounded data";
  }
  if (
    value.reason !== undefined &&
    (typeof value.reason !== "string" || [...value.reason].length > MAX_REASON_CHARS || /[\r\n]/.test(value.reason))
  ) {
    return "the reason is not one bounded line";
  }
  return undefined;
}

/**
 * One lane's evidence from its downloaded `surface-<lane>` artifact:
 * { verdict, fingerprint?, baseline?, entryCount?, preview?, failure?,
 * reason? }. `reason` is always this script's own text; `failure` and the
 * preview are the package-derived parts, and are only ever rendered as code.
 * `missing` means no verdict arrived (the leg did not finish); `invalid`
 * means one arrived and failed a check. Neither is ever read as unchanged.
 */
export function readEvidence(dir, lane, version) {
  const base = laneEvidenceDir(dir, lane);
  const file = readText(join(base, `surface-verdict-${lane}.json`), MAX_VERDICT_BYTES);
  if (file.status === "absent")
    return { verdict: "missing", reason: "no verdict arrived: the surface leg did not finish" };
  if (file.status === "too-large")
    return { verdict: "invalid", reason: "the verdict file is larger than a verdict can be" };
  let value;
  try {
    value = JSON.parse(file.text);
  } catch {
    return { verdict: "invalid", reason: "the verdict file is not JSON" };
  }
  const problem = checkVerdict(value, lane, version);
  if (problem !== undefined) return { verdict: "invalid", reason: problem };
  if (value.verdict !== "changed") return { verdict: value.verdict, failure: value.reason };
  return {
    verdict: "changed",
    fingerprint: value.fingerprint,
    baseline: value.baseline,
    entryCount: value.entryCount,
    preview: value.preview,
  };
}

/** `head`, then as much of `diff` as fits, then `tail`, within MAX_BODY_CHARS. */
export function capBody(head, diff, tail, note) {
  const room = MAX_BODY_CHARS - head.length - tail.length - note.length - 8;
  let text = diff;
  if (text.length > room) {
    const cut = text.lastIndexOf("\n", Math.max(0, room));
    text = `${text.slice(0, cut < 0 ? 0 : cut)}\n\n${note}`;
  }
  return `${head}\n\n${text.trimEnd()}\n\n${tail}\n`;
}

/** gh with arguments as an array (no shell), returning stdout. */
export function runGh(args) {
  return execFileSync("gh", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

/** The issue operations this writer needs, over a gh runner. */
export function issues(gh, scratch) {
  let labelled = false;
  let files = 0;
  const bodyFile = (text) => {
    const file = join(scratch, `body-${(files += 1)}.md`);
    writeFileSync(file, text);
    return file;
  };
  const ensureLabel = () => {
    if (labelled) return;
    labelled = true;
    try {
      gh(["label", "create", LABEL, "--description", "Scheduled harness-version verification", "--color", "0E8A16"]);
    } catch {
      // Exists already.
    }
  };
  return {
    /** The oldest open issue with exactly this title. */
    find(title) {
      const listed = JSON.parse(
        gh([
          "issue",
          "list",
          "--label",
          LABEL,
          "--state",
          "open",
          "--search",
          title,
          "--json",
          "number,title",
          "--limit",
          "100",
        ]),
      );
      return listed
        .filter((issue) => issue.title === title && Number.isInteger(issue.number))
        .sort((a, b) => a.number - b.number)[0]?.number;
    },
    /** The issue's body and comments this workflow wrote, oldest first. */
    workflowTexts(number) {
      const issue = JSON.parse(gh(["issue", "view", String(number), "--json", "body,author,comments"]));
      return [{ body: issue.body, author: issue.author }, ...(issue.comments ?? [])]
        .filter((item) => WORKFLOW_AUTHOR.test(item?.author?.login ?? ""))
        .map((item) => String(item.body ?? ""));
    },
    create(title, body) {
      ensureLabel();
      const url = gh(["issue", "create", "--label", LABEL, "--title", title, "--body-file", bodyFile(body)]).trim();
      return Number(/\/issues\/(\d+)$/.exec(url)?.[1]);
    },
    comment(number, body) {
      gh(["issue", "comment", String(number), "--body-file", bodyFile(body)]);
    },
    close(number, comment) {
      gh(["issue", "close", String(number), "--comment", comment]);
    },
  };
}

/** The last marker of a kind in texts this workflow wrote, as its captured fields. */
function lastMarker(texts, pattern) {
  let found;
  for (const text of texts) {
    for (const match of text.matchAll(pattern)) found = match;
  }
  return found;
}

const CHANGE_MARKER = (lane) =>
  new RegExp(`^<!-- harness-surface lane=${lane} version=(\\S+) fingerprint=([0-9a-f]{64}) -->$`, "gm");
const INCIDENT_MARKER = (lane) => new RegExp(`^<!-- harness-surface-incident lane=${lane} version=(\\S+) -->$`, "gm");

/** File, comment on or close this lane's issues for one evidence record; returns what was done. */
export function reportLane({ lane, version, evidence, api, runUrl }) {
  const actions = [];
  const artifactNote = `…truncated here; the complete list is ${code(`surface-entries-${lane}.json`)} in the run's ${code(`surface-${lane}`)} artifact.`;
  const extracted = evidence.verdict === "unchanged" || evidence.verdict === "changed";
  const incident = api.find(incidentTitle(lane));
  if (extracted && incident !== undefined) {
    api.close(incident, `Extracted again at \`${version}\`: ${runUrl}`);
    actions.push(`closed incident #${incident}`);
  }
  if (!extracted) {
    const marker = incidentMarker(lane, version);
    // `reason` is this script's own wording; the extractor's message is package-derived and rendered as code.
    const reason =
      evidence.verdict === "extraction-failure" ? "the extraction failed after its retries" : evidence.reason;
    const detail = evidence.failure === undefined ? "" : renderFailure({ lane, version, reason: evidence.failure });
    if (incident === undefined) {
      const head = [
        `The hook surface of \`${lane}\` could not be checked at \`${version}\`: ${reason}.`,
        "",
        "Playback, records and merges are unaffected; only this advisory lane is blind until it is fixed. The fetches were retried, and the extraction was attempted twice. The next run that extracts this lane closes this issue.",
        "",
        "Triage:",
        `- [ ] Reproduce: \`node scripts/harness-surface.mjs ${lane} --version ${version} --work <dir>\` (the run's \`surface-${lane}\` artifact has the log)`,
        "- [ ] Check whether a source moved or was renamed (sources table in `.capture/harness-surface/README.md`)",
        "- [ ] Adjust the extractor, with a sample-backed test, in a reviewed PR",
        "",
        `Run: ${runUrl}`,
      ].join("\n");
      actions.push(`opened incident #${api.create(incidentTitle(lane), capBody(head, detail, marker, artifactNote))}`);
    } else if (lastMarker(api.workflowTexts(incident), INCIDENT_MARKER(lane))?.[1] !== version) {
      api.comment(
        incident,
        capBody(`Still failing at \`${version}\` (${reason}): ${runUrl}`, detail, marker, artifactNote),
      );
      actions.push(`commented on incident #${incident}`);
    } else {
      actions.push(`incident #${incident} already records ${version}`);
    }
    return actions;
  }
  if (evidence.verdict === "unchanged") return actions.length > 0 ? actions : ["none"];
  const marker = changeMarker(lane, version, evidence.fingerprint);
  const findings = renderEntries(evidence.preview, {
    lane,
    version,
    baseline: evidence.baseline,
    total: evidence.entryCount,
  });
  const existing = api.find(changeTitle(lane));
  if (existing === undefined) {
    const head = [
      `The hook surface read from the published \`${lane} ${version}\` artifacts differs from the committed snapshot \`.capture/harness-surface/${lane}.json\`.`,
      "",
      "A surface change is a lead for a capture, never evidence of behaviour: it is what the published declarations or schemas say, not what the harness does. Nothing was changed automatically. This issue tracks the lane until its snapshot is refreshed; a newer build adds a comment only when its findings differ.",
      "",
      "Triage:",
      `- [ ] Download the run's \`surface-${lane}\` artifact (fresh snapshot, complete entries, diff)`,
      "- [ ] For each change that touches an adapter claim (an event, an output field, a decision value, a tool or its arguments), capture it before implementing: `.agents/skills/harness-capture/SKILL.md`",
      "- [ ] For a removal or a changed type, check the fixtures, toolmap entries and capability rationales that rely on it",
      `- [ ] Refresh the snapshot in a reviewed PR that closes this issue: \`node scripts/harness-surface.mjs ${lane} --version <version> --out .capture/harness-surface/${lane}.json\``,
      "",
      `Run: ${runUrl}`,
    ].join("\n");
    actions.push(`opened #${api.create(changeTitle(lane), capBody(head, findings, marker, artifactNote))}`);
  } else if (lastMarker(api.workflowTexts(existing), CHANGE_MARKER(lane))?.[2] !== evidence.fingerprint) {
    api.comment(existing, capBody(`New findings at \`${version}\`: ${runUrl}`, findings, marker, artifactNote));
    actions.push(`commented on #${existing}`);
  } else {
    actions.push(`#${existing} already has these findings`);
  }
  return actions;
}

/** Report one lane (this leg's) from its downloaded artifact; writes the step summary. */
export function report({ lane, version, downloadOutcome, evidenceDir, runUrl, gh = runGh, summary = () => {} }) {
  if (!RUN_URL.test(runUrl ?? "")) throw new Error(`RUN_URL ${JSON.stringify(runUrl)} is not a run link`);
  checkLane(lane, version);
  const lines = ["### Hook surface report", "", "| Lane | Version | Verdict | Action |", "| --- | --- | --- | --- |"];
  if (downloadOutcome !== "success") {
    // A failed download (a digest mismatch, say) is not evidence about the
    // lane, and files it left behind are not read: report nothing, fail.
    summary(
      `${lines[0]}\n\nThe \`surface-${lane}\` artifact did not download (${downloadOutcome}); nothing was reported.\n`,
    );
    return { failed: true };
  }
  // Issue bodies go to gh as files; the directory lives only as long as this report.
  const bodies = mkdtempSync(join(tmpdir(), "hkn-surface-report-"));
  try {
    const api = issues(gh, bodies);
    let evidence;
    try {
      evidence = readEvidence(evidenceDir, lane, version);
    } catch {
      // Malformed evidence is this lane's incident, never a crash that reports nothing.
      evidence = { verdict: "invalid", reason: "the artifact could not be read" };
    }
    let failed = false;
    let actions;
    try {
      actions = reportLane({ lane, version, evidence, api, runUrl });
    } catch (error) {
      failed = true;
      actions = [
        `gh failed: ${String(error?.message ?? error)
          .split("\n")[0]
          .replace(/[|`]/g, "")}`,
      ];
    }
    lines.push(`| ${lane} | ${version} | ${evidence.verdict} | ${actions.join("; ")} |`);
    summary(`${lines.join("\n")}\n`);
    return { failed };
  } finally {
    rmSync(bodies, { recursive: true, force: true });
  }
}

if (isMainModule(import.meta.url, process.argv[1])) {
  const { failed } = report({
    lane: process.env.LANE,
    version: process.env.VERSION,
    downloadOutcome: process.env.DOWNLOAD_OUTCOME ?? "",
    evidenceDir: process.argv[2] ?? "surface-evidence",
    runUrl: process.env.RUN_URL,
    summary: (text) =>
      process.env.GITHUB_STEP_SUMMARY
        ? appendFileSync(process.env.GITHUB_STEP_SUMMARY, text)
        : process.stdout.write(text),
  });
  process.exit(failed ? 1 : 0);
}
