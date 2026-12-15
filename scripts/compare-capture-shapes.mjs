// Capture-shape comparator for the harness-watch drift lane (issue #1 §4).
// Structurally diffs tee-captured native hook payloads against committed
// fixtures, so a harness update that adds, removes, or re-types a payload key
// is reported instead of silently absorbed.
//
//   node --experimental-strip-types scripts/compare-capture-shapes.mjs \
//     <claude|codex|opencode> --captured <dir> [--fixtures <dir>]
//
// Exit codes: 0 clean, 4 drift, 5 inconclusive (empty capture / no tool
// exchange). The workflow treats 4 and 5 as reportable outcomes, never as
// job failures; this script is ADVISORY ONLY — it never writes fixtures and
// never upgrades provenance. A "clean" verdict is a confidence note; drift
// routes humans to the harness-capture skill.
//
// Design points (all regression-pinned in the test file):
// - shapeOf: recursive type skeleton; volatile values (session ids,
//   transcript paths, cwd, timestamps, absolute-path-shaped strings) collapse
//   to "<volatile>" so captures compare by shape, not session identity.
// - Variant-aware matching: fixtures are not unique per native event, so a
//   capture is matched to a fixture by a stable per-harness discriminator —
//   `hook_event_name + tool_name` (claude/codex) or `hook + input.tool` plus
//   `input.event.type` on the generic "event" bus (opencode). A capture
//   matching no fixture is "new variant", never key-level drift against an
//   unrelated variant's payload. A drifted capture's report opens with its
//   variant's closest fixtures (fewest differing lines), then lists every
//   distinct difference against every fixture of the variant.
// - OpenCode bus filter: the `event` hook fires for far more than the
//   adapter's mapped events (session.updated, message.updated, ...). The
//   comparator's opencode input is filtered to the mapped `input.event.type`
//   values; all other bus events are reported in a diagnostics appendix only
//   and never affect the verdict.
// - Expected variants: the drive is deterministic, so each harness declares
//   the variant set its session must produce. An expected variant absent from
//   an otherwise nonempty capture is drift when its counterpart fired (a hook
//   stopped being emitted) and inconclusive when the whole tool exchange is
//   absent. Fixture variants outside the expected set stay "not exercised".
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { harnessFixtureDirs } from "./harness-fixture-dirs.mjs";
import { isMainModule } from "./is-main-module.mjs";

// ---------------------------------------------------------------------------
// shapeOf
// ---------------------------------------------------------------------------

/**
 * Per-harness volatile keys: values at these paths compare by type only.
 * Keys are matched on the leaf key name anywhere in the payload.
 */
const VOLATILE_KEYS = new Set([
  // session / message / call / turn / permission / event identifiers
  "session_id",
  "sessionID",
  "sessionId",
  "callID",
  "call_id",
  "tool_use_id",
  "toolCallId",
  "messageID",
  "message_id",
  "turn_id",
  "prompt_id",
  "id",
  "parent_tool_use_id",
  // paths and working directories
  "transcript_path",
  "cwd",
  "directory",
  "workdir",
  // timestamps (numbers or ISO strings)
  "timestamp",
  "time",
  "created",
  "duration_ms",
]);

/** Values that look like absolute paths or model-internal ids. */
const ABSOLUTE_PATH = /^(?:[A-Za-z]:\\|\/|\\\\)/;
const UUID_LIKE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TOOLU_LIKE = /^(?:toolu_|call_|msg_|ses_|prt_|per_|evt_|usr_)[0-9A-Za-z]+$/i;

/**
 * Recursive type skeleton. Arrays collapse to `[shapeOf(firstElement)]`
 * (empty arrays stay `[]`); volatile leaves collapse to "<volatile>"; other
 * scalars keep their typeof (so a string→number flip is visible).
 */
export function shapeOf(value, key = undefined) {
  if (key !== undefined && VOLATILE_KEYS.has(key) && value !== null) {
    return "<volatile>";
  }
  if (typeof value === "string") {
    if (ABSOLUTE_PATH.test(value) || UUID_LIKE.test(value) || TOOLU_LIKE.test(value)) {
      return "<volatile>";
    }
    return "string";
  }
  if (typeof value === "number" || typeof value === "boolean" || value === null) {
    return typeof value;
  }
  if (Array.isArray(value)) {
    return value.length > 0 ? [shapeOf(value[0])] : [];
  }
  if (typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = shapeOf(v, k);
    }
    return out;
  }
  return typeof value;
}

// ---------------------------------------------------------------------------
// Variant discrimination
// ---------------------------------------------------------------------------

/** Bus events the opencode adapter maps (decode.ts's `event` switch). */
export const OPENCODE_MAPPED_BUS_EVENTS = new Set([
  "session.created",
  "session.deleted",
  "session.idle",
  "session.compacted",
  "permission.asked",
]);

/**
 * Stable per-harness discriminator for one native payload. Two payloads with
 * the same discriminator are the same variant even if their nested tool
 * argument keys differ (claude Bash vs PowerShell vs Read PreToolUse; codex
 * Bash vs exec_command).
 */
export function variantOf(harness, payload) {
  if (harness === "pi") {
    const event = payload?.event;
    return event?.type === "tool_call" || event?.type === "tool_result"
      ? `${event.type}+${event.toolName}${event.type === "tool_result" && event.isError === true ? "+error" : ""}`
      : String(event?.type);
  }
  if (harness === "opencode-v2") {
    const hook = payload?.hook,
      event = payload?.event;
    if (hook === "event") return `event+${event?.type}`;
    return event?.tool
      ? `${hook}+${event.tool}${hook === "execute.after" && event.status === "error" ? "+error" : ""}`
      : String(hook);
  }
  if (harness === "copilot") {
    // CamelCase payloads do not name their event, so infer it from the one
    // shape-defining field set. PascalCase and permissionRequest do state one.
    const pascal = payload?.["hook_event_name"];
    if (pascal !== undefined) {
      const tool = payload?.["tool_name"];
      return tool === undefined || tool === null ? String(pascal) : `${pascal}+${tool}`;
    }
    const tool = payload?.toolName;
    if (payload?.hookName === "permissionRequest") return "permissionRequest";
    if (tool !== undefined && tool !== null) {
      if (payload?.toolResult !== undefined) return `postToolUse+${tool}`;
      if (payload?.error !== undefined) return `postToolUseFailure+${tool}`;
      return `preToolUse+${tool}`;
    }
    if (payload?.errorContext !== undefined) return "errorOccurred";
    if (payload?.transformedPrompt !== undefined) return "userPromptTransformed";
    if (payload?.response !== undefined) return `subagentStop+${payload?.agentName ?? ""}`;
    if (payload?.stopReason !== undefined) return "agentStop";
    if (payload?.agentName !== undefined) return `subagentStart+${payload?.agentName}`;
    if (payload?.source !== undefined) return "sessionStart";
    if (payload?.reason !== undefined) return "sessionEnd";
    if (payload?.prompt !== undefined) return "userPromptSubmitted";
    return "unknown";
  }
  if (harness === "claude" || harness === "codex") {
    const event = payload?.["hook_event_name"];
    const tool = payload?.["tool_name"];
    return tool === undefined || tool === null ? String(event) : `${event}+${tool}`;
  }
  // opencode: callback name, plus input.tool for tool callbacks, plus the
  // bus event type on the generic "event" hook.
  const hook = payload?.["hook"];
  const input = payload?.["input"] ?? {};
  if (hook === "event") {
    return `event+${input?.event?.type}`;
  }
  const tool = input?.tool;
  return tool === undefined || tool === null ? String(hook) : `${hook}+${tool}`;
}

/**
 * OpenCode bus filter: mapped events stay in the compared set; unmapped bus
 * events move to the diagnostics appendix. Non-bus callbacks always stay.
 * Returns {compared, appendix}.
 */
export function filterOpenCodeBus(payloads) {
  const compared = [];
  const appendix = [];
  for (const payload of payloads) {
    if (payload?.["hook"] === "event") {
      const type = payload?.["input"]?.event?.type;
      if (typeof type === "string" && !OPENCODE_MAPPED_BUS_EVENTS.has(type)) {
        appendix.push(payload);
        continue;
      }
    }
    compared.push(payload);
  }
  return { compared, appendix };
}

// ---------------------------------------------------------------------------
// Comparison
// ---------------------------------------------------------------------------

function deepEqual(a, b) {
  if (a === b) return true;
  if (typeof a !== typeof b) return false;
  if (a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => deepEqual(v, b[i]));
  }
  if (typeof a === "object") {
    const ak = Object.keys(a).sort();
    const bk = Object.keys(b).sort();
    if (ak.length !== bk.length || ak.some((k, i) => k !== bk[i])) return false;
    return ak.every((k) => deepEqual(a[k], b[k]));
  }
  return false;
}

/**
 * Append every item to `target` one at a time. A spread (`push(...items)`)
 * passes each item as an argument, and a large drift report exceeds the
 * engine's argument limit (RangeError) instead of being reported.
 */
function append(target, items) {
  for (const item of items) target.push(item);
  return target;
}

/** Added/removed keys and leaf type changes between two shapes, as lines. */
export function shapeDiff(capturedShape, fixtureShape, path = "$") {
  const lines = [];
  if (deepEqual(capturedShape, fixtureShape)) return lines;
  if (
    typeof capturedShape !== "object" ||
    typeof fixtureShape !== "object" ||
    capturedShape === null ||
    fixtureShape === null ||
    Array.isArray(capturedShape) ||
    Array.isArray(fixtureShape)
  ) {
    lines.push(`${path}: captured ${JSON.stringify(capturedShape)} vs fixture ${JSON.stringify(fixtureShape)}`);
    return lines;
  }
  const capturedKeys = new Set(Object.keys(capturedShape));
  const fixtureKeys = new Set(Object.keys(fixtureShape));
  for (const k of fixtureKeys) {
    if (!capturedKeys.has(k))
      lines.push(`${path}.${k}: missing in capture (fixture ${JSON.stringify(fixtureShape[k])})`);
  }
  for (const k of capturedKeys) {
    if (!fixtureKeys.has(k)) lines.push(`${path}.${k}: NEW in capture (${JSON.stringify(capturedShape[k])})`);
  }
  for (const k of capturedKeys) {
    if (fixtureKeys.has(k)) {
      append(lines, shapeDiff(capturedShape[k], fixtureShape[k], `${path}.${k}`));
    }
  }
  return lines;
}

/**
 * Pure comparator. `captured` and `fixtures` are arrays of parsed native
 * payloads (harness-native envelope). `expectedVariants` is the drive's
 * declared variant set (discriminator strings); missing expected captures
 * are non-clean per the issue contract:
 * - counterpart (any tool.* variant) present + expected absent  → drift
 * - no tool-exchange capture at all                              → inconclusive
 * Returns {verdict, report}.
 */
export function compareCaptures({ harness, captured, fixtures, expectedVariants = [] }) {
  if (harness === "opencode-v1") harness = "opencode";
  const report = [];
  let busAppendix = [];
  let payloads = captured;
  if (harness === "pi") {
    // Adapter-observed channels, per decodePi and fixtures/pi/1.3. The tee
    // also records UI/token events that have no portable hook counterpart.
    const mapped = new Set([
      "session_start",
      "session_shutdown",
      "before_agent_start",
      "context",
      "tool_call",
      "tool_result",
      "agent_settled",
      "session_before_compact",
      "session_compact",
      "session_compact_failed",
    ]);
    payloads = captured.filter((payload) => mapped.has(payload?.event?.type));
    busAppendix = captured.filter((payload) => !mapped.has(payload?.event?.type));
  }
  if (harness === "opencode-v2") {
    const mapped = (payload) =>
      payload?.hook === "event"
        ? [
            "session.created",
            "session.execution.succeeded",
            "session.execution.failed",
            "session.execution.interrupted",
            "session.compaction.ended",
          ].includes(payload.event?.type)
        : ["prompt", "context", "title", "generate", "compaction", "execute.before", "execute.after"].includes(
            payload?.hook,
          ) ||
          (payload?.hook === "evaluate" && payload.event?.effect === "ask");
    payloads = captured.filter(mapped);
    busAppendix = captured.filter((payload) => !mapped(payload));
  }
  if (harness === "opencode") {
    const filtered = filterOpenCodeBus(captured);
    payloads = filtered.compared;
    busAppendix = filtered.appendix;
  }

  if (payloads.length === 0) {
    return {
      verdict: "inconclusive",
      report: "capture is empty after filtering — nothing to compare",
    };
  }

  const fixturesByVariant = new Map();
  for (const fixture of fixtures) {
    const variant = variantOf(harness, fixture);
    if (!fixturesByVariant.has(variant)) fixturesByVariant.set(variant, []);
    fixturesByVariant.get(variant).push(fixture);
  }

  const capturedByVariant = new Map();
  for (const payload of payloads) {
    const variant = variantOf(harness, payload);
    if (!capturedByVariant.has(variant)) capturedByVariant.set(variant, []);
    capturedByVariant.get(variant).push(payload);
  }

  const driftLines = [];
  const newVariants = [];
  const notExercised = [];
  for (const [variant, payloadsForVariant] of capturedByVariant) {
    const variantFixtures = fixturesByVariant.get(variant);
    if (variantFixtures === undefined) {
      newVariants.push(variant);
      continue;
    }
    const capturedShapes = payloadsForVariant.map((p) => shapeOf(p));
    const fixtureShapes = variantFixtures.map((f) => shapeOf(f));
    // Every captured instance must match a committed fixture shape for this
    // variant (fixtures may legitimately differ among themselves).
    const clean = capturedShapes.every((cs) => fixtureShapes.some((fs) => deepEqual(cs, fs)));
    if (!clean) {
      driftLines.push(`variant ${variant}: shape differs from every committed fixture`);
      // First a summary: each unmatched instance against its closest fixtures
      // (the fewest differing lines). A variant's fixtures can differ among
      // themselves, such as a populated and an isolated run, or pi's user and
      // custom-message runs, so a real change repeats once per fixture among
      // those fixtures' own differences (the pi 1.10.0 before_agent_start
      // hold, run 49413878041). The closest fixture is not always the right
      // one: a user run that lost its prompt is closest to the custom-message
      // fixture, which has none. So every distinct difference against every
      // fixture follows the summary, as before it existed; only exact
      // duplicates are dropped.
      // Every append below is a loop, never a spread into arguments: a large
      // report must be returned, not throw a RangeError (append()).
      const summaries = new Map();
      for (const cs of capturedShapes) {
        if (fixtureShapes.some((fs) => deepEqual(cs, fs))) continue;
        const diffs = fixtureShapes.map((fs) => shapeDiff(cs, fs));
        const fewest = diffs.reduce((least, lines) => Math.min(least, lines.length), Infinity);
        const closest = diffs.filter((lines) => lines.length === fewest);
        const summary = [
          `  closest ${closest.length === 1 ? "fixture" : `${closest.length} fixtures`} of ${fixtureShapes.length}:`,
        ];
        const seen = new Set();
        for (const lines of closest) {
          for (const line of lines) {
            if (seen.has(line)) continue;
            seen.add(line);
            summary.push(`  ${line}`);
          }
        }
        const key = summary.join("\n");
        if (!summaries.has(key)) summaries.set(key, summary);
      }
      for (const summary of summaries.values()) append(driftLines, summary);
      driftLines.push(`  every difference against the variant's ${fixtureShapes.length} fixtures:`);
      const every = new Set();
      for (const cs of capturedShapes) {
        for (const fs of fixtureShapes) {
          for (const line of shapeDiff(cs, fs)) every.add(`    ${line}`);
        }
      }
      append(driftLines, every);
    }
  }

  // Expected-variant accounting. The tool exchange fired iff any capture is
  // a tool variant; that is the "counterpart" in the issue's partial-capture
  // rule: an expected variant missing while the exchange ran is drift (a
  // hook stopped being emitted); with no tool capture at all, the drive
  // never exercised the exchange, so absence is not a drift claim.
  const isToolVariant = (variant) =>
    variant.includes("tool") ||
    /tooluse/i.test(variant) ||
    variant.startsWith("execute.") ||
    variant.includes("PreToolUse") ||
    variant.includes("PostToolUse");
  const toolExchangeFired = [...capturedByVariant.keys()].some(isToolVariant);
  const toolExchangeMissing =
    !toolExchangeFired && expectedVariants.filter(isToolVariant).some((variant) => !capturedByVariant.has(variant));
  for (const expected of expectedVariants) {
    const matched =
      capturedByVariant.has(expected) ||
      (expected.endsWith("*") &&
        [...capturedByVariant.keys()].some((variant) => variant.startsWith(expected.slice(0, -1))));
    if (matched) continue;
    if (toolExchangeFired) {
      driftLines.push(`expected variant ${expected} absent from the capture (the tool exchange ran)`);
    }
    // else: whole tool exchange absent — inconclusive territory, not drift.
  }

  for (const variant of fixturesByVariant.keys()) {
    if (!capturedByVariant.has(variant)) notExercised.push(variant);
  }

  if (driftLines.length > 0) {
    report.push("## Verdict: drift", "");
    append(report, driftLines);
  } else if (newVariants.length > 0) {
    report.push("## Verdict: drift (new variants need capture)", "");
    for (const v of newVariants) {
      report.push(`- new variant: ${v} — needs capture, not present in fixtures`);
    }
  } else if (toolExchangeMissing) {
    report.push("## Verdict: inconclusive", "");
    report.push("No expected tool variant was captured, so the drive did not exercise the tool exchange.");
  } else {
    report.push("## Verdict: clean", "");
    report.push("All captured variants match committed fixture shapes.");
  }
  if (notExercised.length > 0) {
    report.push("", "### Fixture variants not exercised", "");
    for (const v of notExercised) report.push(`- ${v}`);
  }
  if (busAppendix.length > 0) {
    report.push("", `### Unmapped ${harness === "pi" ? "Pi events" : "OpenCode bus events"} (diagnostics only)`, "");
    for (const p of busAppendix) {
      report.push(`- ${harness === "opencode-v2" || harness === "pi" ? variantOf(harness, p) : p?.input?.event?.type}`);
    }
  }
  const verdict =
    driftLines.length > 0 || newVariants.length > 0 ? "drift" : toolExchangeMissing ? "inconclusive" : "clean";
  return { verdict, report: report.join("\n") };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const opts = { captured: undefined, fixtures: undefined, harness: undefined };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--captured") {
      opts.captured = argv[i + 1];
      i += 1;
    } else if (argv[i] === "--fixtures") {
      opts.fixtures = argv[i + 1];
      i += 1;
    } else {
      opts.harness = argv[i];
    }
  }
  return opts;
}

/**
 * Expected variant sets: the deterministic drive session must produce exactly
 * these (session start, prompt, PreToolUse+PostToolUse for the shell tool,
 * stop) — the partial-capture rule from the issue's review round 5.
 * Exported: the drift driver (drive-capture-session.mjs) imports the
 * comparator as a module and needs the same expected set.
 */
export const EXPECTED_VARIANTS = {
  pi: [
    "session_start",
    "before_agent_start",
    "context",
    "tool_call+bash",
    "tool_result+bash",
    "agent_settled",
    "session_shutdown",
  ],
  "opencode-v2": [
    // The first standalone session can precede lazy plugin setup. Compare
    // session.created when observed, but report its absence as unexercised.
    "prompt",
    "context",
    "title",
    "execute.before+shell",
    "execute.after+shell",
    "event+session.execution.succeeded",
  ],
  claude: ["SessionStart", "UserPromptSubmit", "PreToolUse+Bash", "PostToolUse+Bash", "Stop"],
  codex: ["SessionStart", "UserPromptSubmit", "PreToolUse+Bash", "PostToolUse+Bash", "Stop"],
  opencode: [
    "event+session.created",
    "chat.message",
    "tool.execute.before+bash",
    "tool.execute.after+bash",
    "event+session.idle",
  ],
  // The drive's lifecycle, plus both halves of the tool exchange whatever the
  // platform calls its shell (`bash` or `powershell`). Wildcards match the
  // suffix: a named tool variant is not portable across hosts.
  copilot: [
    "sessionStart",
    "userPromptSubmitted",
    "permissionRequest",
    "preToolUse+*",
    "postToolUse+*",
    "agentStop",
    "sessionEnd",
  ],
};

/** Read every `*.json` (or `suffix`) file in a dir as parsed payloads.
 * Exported so the drift driver reads captures and fixtures identically. */
export function readJsonDir(dir, { suffix = ".json" } = {}) {
  const out = [];
  for (const name of readdirSync(dir).filter((f) => f.endsWith(suffix))) {
    // Strip a UTF-8 BOM if a Windows writer added one.
    const text = readFileSync(join(dir, name), "utf8").replace(/^\uFEFF/, "");
    out.push(JSON.parse(text));
  }
  return out;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.harness === undefined || opts.captured === undefined) {
    process.stderr.write(
      `usage: node --experimental-strip-types ${process.argv[1]} <claude|codex|opencode> --captured <dir> [--fixtures <dir>]\n`,
    );
    process.exit(2);
  }
  const fixtureDir = opts.fixtures ?? (await harnessFixtureDirs())[opts.harness];
  if (fixtureDir === undefined) {
    process.stderr.write(`unknown harness: ${opts.harness}\n`);
    process.exit(2);
  }
  const captured = readJsonDir(opts.captured);
  const fixtures = readJsonDir(fixtureDir, { suffix: ".input.json" });
  const { verdict, report } = compareCaptures({
    harness: opts.harness,
    captured,
    fixtures,
    expectedVariants: EXPECTED_VARIANTS[opts.harness === "opencode-v1" ? "opencode" : opts.harness] ?? [],
  });
  process.stdout.write(`${report}\n`);
  process.exit(verdict === "clean" ? 0 : verdict === "drift" ? 4 : 5);
}

// Same CLI guard as release-notes.mjs: pure helpers stay importable.
if (isMainModule(import.meta.url, process.argv[1])) {
  await main();
}
