// Markdown for the harness-watch surface lane, shared by the extractor
// (scripts/harness-surface-lib.mjs, the step summary) and the issue writer
// (scripts/report-harness-surface.mjs). Dependency-free, so the writer can
// load it without the TypeScript toolchain.
//
// Everything a third-party package can influence -- a path segment, a name,
// a type's text, a failure message -- is rendered only through `code`, whose
// span no input can close. Inside a code span, links, autolinks, mentions,
// issue references, HTML and comments are inert. The rest of the text is
// this module's own.
//
// A preview entry is plain data: { kind, path, item? | before? | after? },
// every value a bounded string (previewOf in harness-surface-lib.mjs builds
// them; checkPreviewEntry is the writer's check of what arrives).

/** At most this many entries travel in a verdict's preview. */
export const PREVIEW_ENTRIES = 50;
/** And at most this many bytes of them, serialized: a verdict stays far below the writer's 256 KiB limit. */
export const PREVIEW_BYTES = 64 * 1024;
/** A value's text in a preview: at most this many characters, ellipsis included. */
export const MAX_TEXT_CHARS = 300;
/** One path segment: at most this many characters, ellipsis included. */
export const MAX_SEGMENT_CHARS = 200;
/** At most this many path segments. */
export const MAX_SEGMENTS = 32;
/** The rendered diff's size budget, well under GitHub's 65,536-character issue body. */
export const MAX_DIFF_CHARS = 40_000;

/** `text` cut to `max` code points, the last one an ellipsis when cut. */
export function truncate(text, max) {
  const points = [...String(text)];
  return points.length > max ? `${points.slice(0, max - 1).join("")}…` : String(text);
}

/** C0 controls, DEL, and the two Unicode line separators: each would break a Markdown line. */
// eslint-disable-next-line no-control-regex
const LINE_BREAKING = /[\u0000-\u001f\u007f\u2028\u2029]/g;

/**
 * Inline code for text that comes from a third-party package. Control
 * characters (a newline would end the list item) become `\u` escapes, and
 * the fence is one backtick longer than the longest backtick run inside, so
 * nothing in the text can close the span.
 *
 * The span is never empty. Two adjacent backticks are one backtick string to
 * CommonMark, not an empty span: an opener, which the next double-backtick
 * fence on the line would close, leaving that fence's content outside code.
 * The empty string is shown as `""`, the way formatPath shows an empty key.
 *
 * Content that begins or ends with a backtick is padded with a space, so the
 * fence stays a run of its own; so is content that begins or ends with a
 * space, as CommonMark strips one from each side. All-space content is not
 * padded: CommonMark keeps it whole.
 */
export function code(text) {
  const safe = String(text).replace(LINE_BREAKING, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
  if (safe === "") return '`""`';
  const longest = Math.max(0, ...(safe.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(longest + 1);
  const pad = /^[` ]|[` ]$/.test(safe) && !/^ +$/.test(safe) ? " " : "";
  return `${fence}${pad}${safe}${pad}${fence}`;
}

/** `events.PreToolUse.input` / `hooks["tool.execute.before"]` */
export function formatPath(path) {
  return path
    .map((key, index) =>
      /^[A-Za-z_$][\w$]*$/.test(key) ? (index === 0 ? key : `.${key}`) : `[${JSON.stringify(key)}]`,
    )
    .join("");
}

const KINDS = ["added", "removed", "changed"];
const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const boundedString = (value, max) => typeof value === "string" && [...value].length <= max;

/**
 * Whether `entry` is a preview entry: exactly the fields its kind allows,
 * each a bounded string. The writer renders nothing else.
 */
export function checkPreviewEntry(entry) {
  if (!isPlainObject(entry) || !KINDS.includes(entry.kind)) return false;
  if (!Object.keys(entry).every((key) => ["kind", "path", "item", "before", "after"].includes(key))) return false;
  const { path, item, before, after } = entry;
  if (!Array.isArray(path) || path.length === 0 || path.length > MAX_SEGMENTS) return false;
  if (!path.every((segment) => boundedString(segment, MAX_SEGMENT_CHARS))) return false;
  for (const value of [item, before, after]) {
    if (value !== undefined && !boundedString(value, MAX_TEXT_CHARS)) return false;
  }
  if (item !== undefined) return entry.kind !== "changed" && before === undefined && after === undefined;
  if (entry.kind === "added") return after !== undefined && before === undefined;
  if (entry.kind === "removed") return before !== undefined && after === undefined;
  return before !== undefined && after !== undefined;
}

/**
 * Markdown report of preview entries, grouped as added / removed / changed,
 * within `maxChars`. `total` is the number of entries in the complete diff;
 * those not shown are counted and left to `surface-entries-<lane>.json`.
 */
export function renderEntries(preview, { lane, version, baseline, total = preview.length }, maxChars = MAX_DIFF_CHARS) {
  const lines = [`Hook surface of ${code(lane)}: committed snapshot ${code(baseline)} → ${code(version)}.`, ""];
  if (total === 0) {
    lines.push("No change.");
    return `${lines.join("\n")}\n`;
  }
  const describeEntry = (entry) => {
    const where = code(formatPath(entry.path));
    if (entry.item !== undefined) return `- ${where} ${entry.kind === "added" ? "gains" : "loses"} ${code(entry.item)}`;
    if (entry.kind === "added") return `- ${where}: ${code(entry.after)}`;
    if (entry.kind === "removed") return `- ${where} (was ${code(entry.before)})`;
    return `- ${where}: ${code(entry.before)} → ${code(entry.after)}`;
  };
  const tail = (left) =>
    `…and ${left} more; the complete list is ${code(`surface-entries-${lane}.json`)} in the run's ${code(`surface-${lane}`)} artifact.`;
  let length = lines.join("\n").length;
  let shown = 0;
  let full = false;
  for (const [kind, title] of [
    ["added", "Added"],
    ["removed", "Removed"],
    ["changed", "Changed"],
  ]) {
    const group = preview.filter((entry) => entry.kind === kind);
    if (group.length === 0 || full) continue;
    const heading = [`**${title}**`, ""];
    length += heading.join("\n").length + 2;
    lines.push(...heading);
    for (const entry of group) {
      const line = describeEntry(entry);
      // Leave room for the closing count line.
      if (length + line.length + 1 > maxChars - 200) {
        full = true;
        break;
      }
      lines.push(line);
      length += line.length + 1;
      shown += 1;
    }
    lines.push("");
  }
  if (shown < total) lines.push(tail(total - shown), "");
  return `${lines.join("\n").trimEnd()}\n`;
}

/** The report of an extraction failure: its reason, one bounded line, as code. */
export function renderFailure({ lane, version, reason }) {
  return `Surface extraction failed for ${code(`${lane} ${version}`)}:\n\n- ${code(reason)}\n`;
}
