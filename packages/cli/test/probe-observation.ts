import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";

/**
 * What a drive saw, for a probe that should have written a file: the harness's
 * exit code and output (a drive's `capture`) and what the loopback model
 * server received (a drive's `verify`). Either stays unset when the drive
 * never got that far.
 */
export interface ProbeDrive {
  run?: { code: number | null; stdout: string; stderr: string };
  requests?: readonly unknown[];
  serverErrors?: readonly string[];
}

/**
 * A recorder for {@link ProbeDrive}: pass `capture` and `verify` to the drive,
 * which calls them once the harness exited as expected.
 */
export function probeDriveRecorder(): {
  drive: ProbeDrive;
  capture: (raw: { stdout: string; stderr: string; code: number | null }) => void;
  verify: (outcome: { server: { requests: readonly unknown[]; errors: readonly string[] } }) => Promise<void>;
} {
  const drive: ProbeDrive = {};
  return {
    drive,
    capture: ({ stdout, stderr, code }) => {
      drive.run = { code, stdout, stderr };
    },
    verify: async ({ server }) => {
      drive.requests = [...server.requests];
      drive.serverErrors = [...server.errors];
    },
  };
}

/** This checkout's root. */
const REPO_ROOT = fileURLToPath(new URL("../../..", import.meta.url));

/** The whole report's budget, in characters; the summary always fits in it. */
export const REPORT_BUDGET = 10_000;
/** Per-field caps: free text (output tails, tool results), short text (a command), and a name or id. */
const CAP = { text: 1_200, short: 300, name: 120 } as const;
/** How many items of each list are kept; the rest are counted. */
const KEEP = { dir: 40, errors: 5, exchange: 10, trace: 40, events: 20 } as const;

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * `text` with each of `roots` (`[path, label]`) replaced by its label, in
 * either slash direction (also JSON's doubled backslashes), and without regard
 * to case on Windows; the longest root first, so one inside another keeps its
 * own label.
 */
export function withRootsNamed(
  text: string,
  roots: readonly (readonly [string, string])[],
  platform: NodeJS.Platform = process.platform,
): string {
  let named = text;
  for (const [path, label] of [...roots].sort((a, b) => b[0].length - a[0].length)) {
    const bare = path.replace(/[\\/]+$/, "");
    if (bare === "") continue;
    const pattern = bare
      .split(/[\\/]+/)
      .map(escapeRegExp)
      .join("[\\\\/]+");
    named = named.replace(new RegExp(pattern, platform === "win32" ? "gi" : "g"), label);
  }
  return named;
}

/** What {@link redactor} replaces: folders by label, and names standing alone. */
export interface Redaction {
  roots: readonly (readonly [string, string])[];
  /** Account names, replaced wherever they stand alone as a word. */
  names: readonly string[];
  platform?: NodeJS.Platform;
}

/** The words of the labels this helper writes, which a name never replaces. */
const LABEL_WORDS = new Set(["dir", "tmp", "home", "repo", "user", "short"]);

/**
 * `text` as a file URL spells it: forward slashes, and each component
 * percent-encoded as `encodeURI` or `pathToFileURL` would (a space as `%20`),
 * with the escapes in upper and in lower case. Built here rather than by
 * `pathToFileURL`, which reads a path by this host's rules, not the path's.
 */
function urlSpellings(text: string): string[] {
  const forward = text.replaceAll("\\", "/");
  const encoded = [
    encodeURI(forward),
    forward
      .split("/")
      .map((part) => encodeURIComponent(part).replaceAll("%3A", ":"))
      .join("/"),
  ];
  const spellings = encoded.flatMap((value) => [
    value,
    value.replace(/%[0-9A-F]{2}/g, (escape) => escape.toLowerCase()),
  ]);
  return [...new Set(spellings)].filter((value) => value !== forward);
}

/**
 * A function replacing, in order: each root (see {@link withRootsNamed}), also
 * as a file URL spells it (`file:///C:/Users/A%20B/...` keeps `file:///` and
 * names the rest); any Windows 8.3 short path component (`ABCDEF~1`, with or
 * without an extension such as `.PER`), whose characters can spell part of an
 * account or folder name, by `<short>`; and each of `names`, also
 * percent-encoded, standing alone (not inside a longer word) by `<user>`,
 * without regard to case on Windows. Only this helper's own labels (`<dir>`,
 * `<tmp>`, `<home>`, `<repo>`, `<user>`, `<short>`) are kept from a name that
 * spells one; any other name in angle brackets is replaced (`<<user>>`).
 */
export function redactor({ roots, names, platform = process.platform }: Redaction): (text: string) => string {
  const flags = platform === "win32" ? "gi" : "g";
  const allRoots = roots.flatMap(([path, label]) => [
    [path, label] as const,
    ...urlSpellings(path).map((spelling) => [spelling, label] as const),
  ]);
  const short = /(?<=^|[\\/\s"'=(:])[^\\/\s"'<>:.]{1,6}~\d{1,4}(?:\.[^\\/\s"'<>:.]{1,3})?(?=[\\/"'\s:.,;)\]]|$)/gm;
  const spelled = names.filter((name) => name.trim() !== "").flatMap((name) => [name, ...urlSpellings(name)]);
  const words = [...new Set(spelled)]
    .sort((a, b) => b.length - a.length)
    .map((name) => new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRegExp(name)}(?![\\p{L}\\p{N}_])`, `${flags}u`));
  return (text) => {
    let named = withRootsNamed(text, allRoots, platform).replace(short, "<short>");
    for (const word of words) {
      named = named.replace(word, (match: string, offset: number, whole: string) =>
        whole[offset - 1] === "<" && whole[offset + match.length] === ">" && LABEL_WORDS.has(match.toLowerCase())
          ? match
          : "<user>",
      );
    }
    return named;
  };
}

/** Each path as given and at its real location (a temp folder may be behind a link). */
function asGivenAndReal(path: string): string[] {
  try {
    return [path, realpathSync.native(path)];
  } catch {
    return [path];
  }
}

/**
 * This process's redaction: the probe folder, the temp folder (a lane's TEMP is
 * the probe folder's parent, so a sibling temp file names it), the home folder
 * and this checkout, each as given and at its real location, and the account's
 * name as the OS, the environment and the home folder give it. These are read
 * only to be replaced; nothing here is ever printed.
 */
function processRedaction(dir: string, overrides: Partial<Redaction> & { home?: string; temp?: string }): Redaction {
  const home = overrides.home ?? homedir();
  const temp = overrides.temp ?? tmpdir();
  const roots: (readonly [string, string])[] = [
    ...asGivenAndReal(dir).map((path): [string, string] => [path, "<dir>"]),
    ...asGivenAndReal(temp).map((path): [string, string] => [path, "<tmp>"]),
    ...asGivenAndReal(home).map((path): [string, string] => [path, "<home>"]),
    ...asGivenAndReal(REPO_ROOT).map((path): [string, string] => [path, "<repo>"]),
    ...(overrides.roots ?? []),
  ];
  let names = overrides.names;
  if (names === undefined) {
    const found: string[] = [basename(home)];
    try {
      found.push(userInfo().username);
    } catch {
      // No account entry: the environment's and the home folder's names remain.
    }
    for (const key of ["USERNAME", "USER", "LOGNAME"]) {
      const value = process.env[key];
      if (value !== undefined) found.push(value);
    }
    names = found;
  }
  return { roots, names, platform: overrides.platform ?? process.platform };
}

/** The last `limit` characters of `text`, saying how many came before. */
function tail(text: string, limit: number): string {
  return text.length <= limit ? text : `[${text.length - limit} earlier characters]${text.slice(-limit)}`;
}

/** At most `keep` of `items`, then a note of how many more `noun` there were. */
function kept<T>(items: readonly T[], keep: number, noun: string): (T | string)[] {
  return items.length <= keep ? [...items] : [...items.slice(0, keep), `+${items.length - keep} more ${noun}`];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** A message content's text: a string, or the text parts of a list. */
function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (isRecord(part) && typeof part["text"] === "string" ? part["text"] : "[a part without text]"))
      .join("\n");
  }
  return content === undefined ? "" : "[content that is not text]";
}

/** The name of an error's kind, never its message (which can quote a path). */
const errorKind = (error: unknown) => (error instanceof Error ? error.constructor.name : typeof error);

/** A section's value, or why it is unavailable: one malformed section never hides the rest. */
function section<T>(render: () => T): T | string {
  try {
    return render();
  } catch (error) {
    return `unavailable (${errorKind(error)} while rendering this section)`;
  }
}

/** A tool call or result found in the harness's last request. */
type Exchange =
  | { kind: "call"; name: string; id: string; arguments: string }
  | { kind: "result"; id: string; text: string }
  | { kind: "malformed"; what: string };

/**
 * The tool calls and tool results in the last chat-completions request that
 * carries a message list: the conversation as the harness last sent it. An
 * entry of an unexpected shape is reported as malformed, not read.
 */
function chatToolExchange(requests: readonly unknown[]): Exchange[] | undefined {
  const last = [...requests].reverse().find((request) => isRecord(request) && Array.isArray(request["messages"]));
  if (last === undefined) return undefined;
  const exchange: Exchange[] = [];
  for (const message of (last as { messages: unknown[] }).messages) {
    if (!isRecord(message)) {
      exchange.push({ kind: "malformed", what: "a message that is not an object" });
      continue;
    }
    const role = message["role"];
    if (role === "assistant" && message["tool_calls"] !== undefined) {
      const calls = message["tool_calls"];
      if (!Array.isArray(calls)) {
        exchange.push({ kind: "malformed", what: "tool_calls that is not a list" });
        continue;
      }
      for (const call of calls) {
        const fn = isRecord(call) ? call["function"] : undefined;
        if (!isRecord(call) || !isRecord(fn)) {
          exchange.push({ kind: "malformed", what: "a tool call without a function object" });
          continue;
        }
        exchange.push({
          kind: "call",
          name: typeof fn["name"] === "string" ? fn["name"] : "[no name]",
          id: typeof call["id"] === "string" ? call["id"] : "[no id]",
          arguments: typeof fn["arguments"] === "string" ? fn["arguments"] : "[arguments that are not text]",
        });
      }
    } else if (role === "tool") {
      exchange.push({
        kind: "result",
        id: typeof message["tool_call_id"] === "string" ? message["tool_call_id"] : "[no id]",
        text: contentText(message["content"]),
      });
    }
  }
  return exchange;
}

/** A trace entry's fields the report shows, or why it has none. */
type TraceEntry = {
  event: string;
  tool?: string | undefined;
  dialect?: string | undefined;
  cwd?: string | undefined;
  command?: string | undefined;
  output?: string | undefined;
};

function traceEntries(tracePath: string): TraceEntry[] | string {
  let text: string;
  try {
    text = readFileSync(tracePath, "utf8");
  } catch (error) {
    return `no hook trace (${(error as NodeJS.ErrnoException).code ?? "unreadable"})`;
  }
  const lines = text.split("\n").filter((line) => line.trim() !== "");
  return lines.map((line): TraceEntry => {
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      return { event: "[an entry that is not JSON]" };
    }
    if (!isRecord(entry)) return { event: "[an entry that is not an object]" };
    const text = (value: unknown) => (typeof value === "string" ? value : undefined);
    const input = isRecord(entry["toolInput"]) ? entry["toolInput"] : undefined;
    return {
      event: text(entry["event"]) ?? "[no event]",
      tool: text(entry["toolNativeName"]),
      dialect: text(entry["shellDialect"]),
      cwd: text(entry["shellCwd"]),
      command: text(input?.["command"]),
      output: entry["output"] === undefined ? undefined : contentText(entry["output"]),
    };
  });
}

/** Every string in `value`, keys included, through `name`. */
function deepNamed(value: unknown, name: (text: string) => string): unknown {
  if (typeof value === "string") return name(value);
  if (Array.isArray(value)) return value.map((item) => deepNamed(item, name));
  if (isRecord(value)) {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [name(key), deepNamed(item, name)]));
  }
  return value;
}

/**
 * Why `file` in `dir` could not be read. A summary of recognized fields comes
 * first and always survives: the reason (an error code), whether the probe is
 * there, the harness's exit code, request, error, call and result counts, the
 * last tool result's exit code, whether the shell's finish marker came back,
 * and each trace event's count. The details follow: the folder's entries, the
 * tails of the harness's stdout and stderr, the loopback's errors, the tool
 * calls and results the harness last sent it, and the hook trace's entries,
 * each list and text capped and the rest counted. The whole stays within
 * {@link REPORT_BUDGET}: over it, the trace, the tool exchange, the server
 * errors and the listing give way to their counts, in that order, then the
 * output tails shrink, and only then is the end cut, with a marker.
 *
 * Every string, key or value, passes {@link redactor}: the probe folder, the
 * temp folder, the home folder and this checkout (as given and real) become
 * `<dir>`, `<tmp>`, `<home>` and `<repo>` (also inside file URLs), 8.3 short
 * components `<short>`, and the account's name `<user>`, before a text is cut and again over the whole
 * report. Other text is as the harness or probe gave it. A section that cannot
 * be rendered says so instead.
 */
export function probeReport(options: {
  dir: string;
  file: string;
  probe: string;
  tracePath: string;
  reason: string;
  drive: ProbeDrive;
  /** Test overrides; by default this process's folders and account names. */
  home?: string;
  temp?: string;
  names?: readonly string[];
  roots?: readonly (readonly [string, string])[];
  platform?: NodeJS.Platform;
}): string {
  const name = redactor(processRedaction(options.dir, options));
  // Named before it is cut, so no cut leaves part of a root behind.
  const cut = (text: string, limit: number) => tail(name(stripVTControlCharacters(text)), limit);
  const { run, requests, serverErrors } = options.drive;

  const listing = section(() => readdirSync(options.dir).sort());
  const exchange = section(() => (Array.isArray(requests) ? chatToolExchange(requests) : undefined));
  const trace = section(() => traceEntries(options.tracePath));
  const results = Array.isArray(exchange) ? exchange.filter((entry) => entry.kind === "result") : [];
  const lastResult = results.at(-1);

  const summary = {
    reason: options.reason,
    probe: section(() => (existsSync(join(options.dir, options.probe)) ? "present" : "missing")),
    dirEntries: Array.isArray(listing) ? listing.length : listing,
    exit:
      run === undefined
        ? "no exit recorded: the drive failed before capture"
        : // A timeout throws in the drive, before this read.
          run.code === null
          ? "no exit code (ended by a signal)"
          : run.code,
    timedOut: run === undefined ? "unknown" : false,
    requests: Array.isArray(requests) ? requests.length : "no requests recorded: the drive failed before verify",
    serverErrors: Array.isArray(serverErrors) ? serverErrors.length : "unknown",
    toolCalls: Array.isArray(exchange)
      ? exchange.filter((entry) => entry.kind === "call").length
      : (exchange ?? "no request carried messages"),
    toolResults: Array.isArray(exchange) ? results.length : "unknown",
    malformedEntries: Array.isArray(exchange) ? exchange.filter((entry) => entry.kind === "malformed").length : 0,
    lastResultExitCode: section(() => {
      if (lastResult?.kind !== "result") return "no tool result";
      const match = /exited with code (-?\d+)/.exec(lastResult.text);
      return match === null ? "not stated" : Number(match[1]);
    }),
    shellFinishedMarker: results.some(
      (entry) => entry.kind === "result" && entry.text.includes("hooknostic-shell-finished"),
    ),
    traceEvents: section(() => {
      if (!Array.isArray(trace)) return trace;
      const counts = new Map<string, number>();
      for (const entry of trace) counts.set(entry.event, (counts.get(entry.event) ?? 0) + 1);
      const pairs = [...counts].map(([event, count]) => `${cut(event, CAP.name)}: ${count}`);
      return kept(pairs, KEEP.events, "event kinds");
    }),
  };

  const details: Record<string, unknown> = {
    dir: Array.isArray(listing)
      ? kept(
          listing.map((entry) => cut(entry, CAP.name)),
          KEEP.dir,
          "entries",
        )
      : listing,
    stdout: run === undefined ? undefined : cut(run.stdout, CAP.text),
    stderr: run === undefined ? undefined : cut(run.stderr, CAP.text),
    serverErrors: Array.isArray(serverErrors)
      ? kept(
          serverErrors.map((error) =>
            typeof error === "string" ? cut(error, CAP.short) : "[an error that is not text]",
          ),
          KEEP.errors,
          "server errors",
        )
      : undefined,
    toolExchange: Array.isArray(exchange)
      ? kept(
          exchange.map((entry) =>
            entry.kind === "call"
              ? {
                  call: cut(entry.name, CAP.name),
                  id: cut(entry.id, CAP.name),
                  arguments: cut(entry.arguments, CAP.short),
                }
              : entry.kind === "result"
                ? { result: cut(entry.id, CAP.name), text: cut(entry.text, CAP.text) }
                : { malformed: entry.what },
          ),
          KEEP.exchange,
          "tool calls and results",
        )
      : exchange,
    trace: Array.isArray(trace)
      ? kept(
          trace.map((entry) =>
            Object.fromEntries(
              Object.entries({
                event: cut(entry.event, CAP.name),
                tool: entry.tool === undefined ? undefined : cut(entry.tool, CAP.name),
                dialect: entry.dialect === undefined ? undefined : cut(entry.dialect, CAP.name),
                cwd: entry.cwd === undefined ? undefined : cut(entry.cwd, CAP.name),
                command: entry.command === undefined ? undefined : cut(entry.command, CAP.short),
                output: entry.output === undefined ? undefined : cut(entry.output, CAP.short),
              }).filter(([, value]) => value !== undefined),
            ),
          ),
          KEEP.trace,
          "trace entries",
        )
      : trace,
  };

  const head = `${options.file} was not written as JSON by ${options.probe}: `;
  const render = () => name(head + JSON.stringify(deepNamed({ summary, details }, name), null, 2));
  let report = render();
  // Over budget, details give way, the bulkiest and least telling first.
  // An omitted list says how many items it had before it was capped.
  const omitted = (total: unknown, noun: string) => (value: unknown) =>
    Array.isArray(value) ? `omitted for size (${Array.isArray(total) ? total.length : "?"} ${noun})` : value;
  const shrink: [string, (value: unknown) => unknown][] = [
    ["trace", omitted(trace, "trace entries")],
    ["toolExchange", omitted(exchange, "tool calls and results")],
    ["serverErrors", omitted(serverErrors, "server errors")],
    ["dir", omitted(listing, "entries")],
    ["stdout", (value) => (typeof value === "string" ? tail(value, CAP.short) : value)],
    ["stderr", (value) => (typeof value === "string" ? tail(value, CAP.short) : value)],
  ];
  for (const [key, smaller] of shrink) {
    if (report.length <= REPORT_BUDGET) break;
    details[key] = smaller(details[key]);
    report = render();
  }
  if (report.length > REPORT_BUDGET) {
    const marker = "\n[report cut at its budget]";
    report = report.slice(0, REPORT_BUDGET - marker.length) + marker;
  }
  return report;
}

/**
 * The JSON a probe wrote to `file` in `dir`; when the file is missing or not
 * JSON, the failure says why ({@link probeReport}). If the report itself cannot
 * be made, the failure still gives the reason.
 */
export function readProbeObservation<T>(options: {
  dir: string;
  file: string;
  probe: string;
  tracePath: string;
  drive: ProbeDrive;
}): T {
  let text: string;
  let reason: string;
  try {
    text = readFileSync(join(options.dir, options.file), "utf8");
    try {
      return JSON.parse(text) as T;
    } catch {
      reason = "not JSON";
    }
  } catch (error) {
    reason = (error as NodeJS.ErrnoException).code ?? "unreadable";
  }
  throw new Error(failureReport({ ...options, reason }));
}

/** {@link probeReport}, or the reason alone with a note when the report fails. */
export function failureReport(options: Parameters<typeof probeReport>[0]): string {
  try {
    return probeReport(options);
  } catch (error) {
    return `${options.file} was not written as JSON by ${options.probe}: ${JSON.stringify({
      summary: { reason: options.reason },
      details: `unavailable (${errorKind(error)} while rendering the report)`,
    })}`;
  }
}
