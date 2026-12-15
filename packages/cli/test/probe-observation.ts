import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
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
  const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  let named = text;
  for (const [path, label] of [...roots].sort((a, b) => b[0].length - a[0].length)) {
    const bare = path.replace(/[\\/]+$/, "");
    if (bare === "") continue;
    const pattern = bare
      .split(/[\\/]+/)
      .map(escape)
      .join("[\\\\/]+");
    named = named.replace(new RegExp(pattern, platform === "win32" ? "gi" : "g"), label);
  }
  return named;
}

/** Each path as given and at its real location (a temp folder may be behind a link). */
function asGivenAndReal(path: string): string[] {
  try {
    return [path, realpathSync.native(path)];
  } catch {
    return [path];
  }
}

/** The last `limit` characters of `text`, saying how many came before. */
function tail(text: string, limit: number): string {
  const plain = stripVTControlCharacters(text);
  return plain.length <= limit ? plain : `[${plain.length - limit} earlier characters]${plain.slice(-limit)}`;
}

/** A message part's text, or the part itself. */
function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) =>
        part !== null && typeof part === "object" && typeof (part as { text?: unknown }).text === "string"
          ? (part as { text: string }).text
          : JSON.stringify(part),
      )
      .join("\n");
  }
  return JSON.stringify(content) ?? "";
}

/**
 * The tool calls and tool results in the last chat-completions request that
 * carries messages: the whole conversation as the harness last sent it.
 */
function chatToolExchange(requests: readonly unknown[], bound: (text: string) => string): unknown[] | string {
  const last = [...requests]
    .reverse()
    .find(
      (request): request is { messages: unknown[] } =>
        request !== null && typeof request === "object" && Array.isArray((request as { messages?: unknown }).messages),
    );
  if (last === undefined) return "no request carried messages";
  const exchange: unknown[] = [];
  for (const message of last.messages) {
    if (message === null || typeof message !== "object") continue;
    const { role, tool_calls: calls, tool_call_id: callId, content } = message as Record<string, unknown>;
    if (role === "assistant" && Array.isArray(calls)) {
      for (const call of calls as { id?: unknown; function?: { name?: unknown; arguments?: unknown } }[]) {
        exchange.push({
          call: call.function?.name,
          id: call.id,
          arguments: bound(String(call.function?.arguments ?? "")),
        });
      }
    } else if (role === "tool") {
      exchange.push({ result: callId, text: bound(contentText(content)) });
    }
  }
  return exchange.length === 0 ? "no tool call or result in the last request" : exchange;
}

/** Each trace entry's event, tool, shell view, command, and output, bounded. */
function traceEntries(tracePath: string, bound: (text: string) => string): unknown[] | string {
  let text: string;
  try {
    text = readFileSync(tracePath, "utf8");
  } catch (error) {
    return `no hook trace (${(error as NodeJS.ErrnoException).code ?? "unreadable"})`;
  }
  const lines = text.split("\n").filter((line) => line.trim() !== "");
  if (lines.length === 0) return "the hook trace is empty";
  return lines.map((line) => {
    try {
      const entry = JSON.parse(line) as Record<string, unknown>;
      const input = entry["toolInput"] as Record<string, unknown> | undefined;
      return {
        event: entry["event"],
        tool: entry["toolNativeName"],
        dialect: entry["shellDialect"],
        cwd: typeof entry["shellCwd"] === "string" ? bound(entry["shellCwd"]) : entry["shellCwd"],
        command: typeof input?.["command"] === "string" ? bound(input["command"]) : undefined,
        output: entry["output"] === undefined ? undefined : bound(contentText(entry["output"])),
      };
    } catch {
      return "an entry that is not JSON";
    }
  });
}

/**
 * Why `file` in `dir` could not be read: the reason (an error code, never its
 * message), whether `probe` is in `dir` and what else is, the harness's exit
 * code and the tail of its stdout and stderr, the loopback's request count,
 * errors, and the tool calls and results the harness last sent it, and the
 * hook trace's entries. `dir` (as given and at its real location), the home
 * folder and this checkout are replaced by `<dir>`, `<home>` and `<repo>`;
 * each text is otherwise as the harness or probe gave it, bounded.
 */
export function probeReport(options: {
  dir: string;
  file: string;
  probe: string;
  tracePath: string;
  reason: string;
  drive: ProbeDrive;
  limit?: number;
  home?: string;
  platform?: NodeJS.Platform;
}): string {
  const limit = options.limit ?? 1500;
  const roots: [string, string][] = [
    ...asGivenAndReal(options.dir).map((path): [string, string] => [path, "<dir>"]),
    ...asGivenAndReal(options.home ?? homedir()).map((path): [string, string] => [path, "<home>"]),
    ...asGivenAndReal(REPO_ROOT).map((path): [string, string] => [path, "<repo>"]),
  ];
  const name = (text: string) => withRootsNamed(text, roots, options.platform);
  // Named before it is cut, so no cut leaves part of a root behind.
  const bound = (text: string) => tail(name(text), limit);
  let listing: string[] | string;
  try {
    listing = readdirSync(options.dir).sort();
  } catch (error) {
    listing = `unreadable (${(error as NodeJS.ErrnoException).code ?? "error"})`;
  }
  const { run, requests, serverErrors } = options.drive;
  const why = {
    reason: options.reason,
    probe: existsSync(join(options.dir, options.probe)) ? "present" : "missing",
    dir: listing,
    harness:
      run === undefined
        ? "no exit recorded: the drive failed before capture"
        : {
            // A timeout throws in the drive, before this read.
            exit: run.code === null ? "no exit code (ended by a signal)" : run.code,
            timedOut: false,
            stdout: bound(run.stdout),
            stderr: bound(run.stderr),
          },
    model:
      requests === undefined
        ? "no requests recorded: the drive failed before verify"
        : {
            requests: requests.length,
            errors: (serverErrors ?? []).map(bound),
            toolExchange: chatToolExchange(requests, bound),
          },
    trace: traceEntries(options.tracePath, bound),
  };
  // Again over the whole report, for a root only JSON's escaping spells out.
  return name(`${options.file} was not written as JSON by ${options.probe}: ${JSON.stringify(why, null, 2)}`);
}

/**
 * The JSON a probe wrote to `file` in `dir`; when the file is missing or not
 * JSON, the failure says why ({@link probeReport}).
 */
export function readProbeObservation<T>(options: {
  dir: string;
  file: string;
  probe: string;
  tracePath: string;
  drive: ProbeDrive;
}): T {
  let text: string;
  try {
    text = readFileSync(join(options.dir, options.file), "utf8");
  } catch (error) {
    throw new Error(probeReport({ ...options, reason: (error as NodeJS.ErrnoException).code ?? "unreadable" }));
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(probeReport({ ...options, reason: "not JSON" }));
  }
}
