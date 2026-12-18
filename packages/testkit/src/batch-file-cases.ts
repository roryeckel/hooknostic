/**
 * Generated cases for running Windows batch files through real `cmd.exe`:
 * argument lists, program directories, the way a program is named, and the
 * environment it runs in. `runProcess` (packages/sdk/src/process.test.ts) and
 * the MCP launcher (packages/core/src/mcp-launcher.test.ts) both run them
 * through real `.cmd` and `.bat` shims, and check that every argument arrives
 * exactly as given or that the call is refused with nothing started.
 *
 * The cases test the result, not the quoting: what reaches the program goes
 * through program lookup, batch-file recognition, how cmd.exe is started and
 * the refusals, as much as through the quoting, so each case varies all of
 * them. The seed is fixed unless HOOKNOSTIC_QUOTING_SEED sets one, and the
 * number of cases is the caller's unless HOOKNOSTIC_QUOTING_CASES sets one;
 * {@link describeCase} names both, for every failure message.
 */

/** The seed every run uses unless HOOKNOSTIC_QUOTING_SEED gives another. */
export const DEFAULT_QUOTING_SEED = 20261216;

export function quotingSeed(env: Record<string, string | undefined> = process.env): number {
  const raw = env["HOOKNOSTIC_QUOTING_SEED"];
  if (raw === undefined || raw.trim() === "") return DEFAULT_QUOTING_SEED;
  const seed = Number(raw);
  if (!Number.isSafeInteger(seed))
    throw new Error(`HOOKNOSTIC_QUOTING_SEED must be an integer, not ${JSON.stringify(raw)}`);
  return seed;
}

export function quotingCaseCount(fallback: number, env: Record<string, string | undefined> = process.env): number {
  const raw = env["HOOKNOSTIC_QUOTING_CASES"];
  if (raw === undefined || raw.trim() === "") return fallback;
  const count = Number(raw);
  if (!Number.isSafeInteger(count) || count < 1) {
    throw new Error(`HOOKNOSTIC_QUOTING_CASES must be a positive integer, not ${JSON.stringify(raw)}`);
  }
  return count;
}

/** A small deterministic generator (mulberry32): the same seed gives the same cases on every host. */
export class SeededRandom {
  private state: number;
  constructor(seed: number) {
    this.state = seed >>> 0;
  }
  next(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let t = this.state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  int(below: number): number {
    return Math.floor(this.next() * below);
  }
  pick<T>(items: readonly T[]): T {
    return items[this.int(items.length)]!;
  }
  chance(probability: number): boolean {
    return this.next() < probability;
  }
}

/**
 * What an argument is made of: every character cmd.exe or the Microsoft C
 * runtime treats specially, text cmd.exe would expand, runs of backslashes
 * (which count only before a quote), and ordinary and non-ASCII text.
 */
const ARGUMENT_PIECES = [
  '"',
  '""',
  "\\",
  "\\\\",
  '\\"',
  '\\\\"',
  "%",
  "%PATH%",
  "%PATH:a=b%",
  "%cd:~,%",
  "%~dp0",
  "!",
  "!PATH!",
  "^",
  "&",
  "|",
  "<",
  ">",
  "(",
  ")",
  " ",
  "\t",
  ",",
  ";",
  "=",
  "`",
  "*",
  "?",
  "'",
  "~",
  "$",
  "@",
  "#",
  "+",
  "-",
  "/",
  ":",
  "[",
  "]",
  "{",
  "}",
  "a",
  "Z",
  "0",
  "word",
  "é",
  "日本",
  "😀",
] as const;

/** One generated argument: possibly empty, often ending in backslashes, the case CVE-2026-137198 broke. */
export function generatedArgument(random: SeededRandom): string {
  let argument = "";
  const pieces = random.int(9);
  for (let index = 0; index < pieces; index += 1) argument += random.pick(ARGUMENT_PIECES);
  if (random.chance(0.25)) argument += "\\".repeat(1 + random.int(4));
  return argument;
}

/** A line break somewhere in `argument`, which cmd.exe cannot carry to a batch file. */
export function withLineBreak(random: SeededRandom, argument: string): string {
  const at = random.int(argument.length + 1);
  return argument.slice(0, at) + random.pick(["\n", "\r", "\r\n"]) + argument.slice(at);
}

/**
 * Characters a Windows directory name may hold that cmd.exe treats
 * specially. `;` is left out of a directory that becomes a PATH entry, where
 * it would split the entry in two.
 */
const DIRECTORY_PIECES = [
  " ",
  "&",
  "^",
  "%",
  "%PATH%",
  "!",
  "(",
  ")",
  ",",
  "=",
  "`",
  "'",
  "+",
  "[",
  "]",
  "{",
  "}",
  "#",
  "$",
  "@",
  "~",
  "é",
  "日本",
  "a",
  "b",
  "1",
  ";",
] as const;

/**
 * A directory name with characters cmd.exe treats specially; never ending in
 * a dot or a space, which Windows drops.
 *
 * Never two semicolons in a row: on Windows 11 (26300) cmd.exe cannot run a
 * batch file through a quoted path that holds `;;` at all. It answers "The
 * system cannot find the path specified." and exits 1, with nothing run. The
 * line is cross-spawn's own and runProcess's alike, so both fail the same way
 * (docs/dependencies.md, "cross-spawn's quoting built in").
 */
export function generatedDirectoryName(random: SeededRandom, index: number, onPath: boolean): string {
  let name = `d${index}`;
  const pieces = 1 + random.int(5);
  for (let piece = 0; piece < pieces; piece += 1) {
    const next = random.pick(DIRECTORY_PIECES);
    if (next === ";" && (onPath || name.endsWith(";"))) continue;
    name += next;
  }
  return `${name}x`;
}

/** A batch-file extension, in any case: cmd.exe and runProcess match it case-insensitively. */
export function generatedExtension(random: SeededRandom): string {
  return random.pick([".cmd", ".CMD", ".Cmd", ".bat", ".BAT", ".bAt"]);
}

/**
 * How a test names the program it runs:
 * - `absolute`: the full path, with backslashes;
 * - `slashes`: the full path, with forward slashes;
 * - `path-named`: a bare name with its extension, found on PATH;
 * - `path-bare`: a bare name without one, found on PATH through PATHEXT;
 * - `path-quoted`: as `path-bare`, through a PATH entry in quotes;
 * - `path-partly-quoted`: through an entry quoted in part;
 * - `path-relative`: through an entry relative to the working directory;
 * - `plugin-relative`: the MCP launcher's `./`-relative command.
 */
export const NAMINGS = [
  "absolute",
  "slashes",
  "path-named",
  "path-bare",
  "path-quoted",
  "path-partly-quoted",
  "path-relative",
] as const;
export type Naming = (typeof NAMINGS)[number] | "plugin-relative";

/**
 * The environment the call is given: the test's own (`inherited`); one with
 * no ComSpec and a PATH without System32 (`minimal`); or the test's own with
 * a ComSpec that is not a file (`stale-comspec`, a missing path or a
 * directory).
 */
export const ENVIRONMENTS = ["inherited", "minimal", "stale-comspec"] as const;
export type Environment = (typeof ENVIRONMENTS)[number];

/**
 * What a case expects: the arguments arrive (`arrives`), or the call is
 * refused with nothing started because an argument holds a line break
 * (`line-break`) or the program path holds a double quote (`quote-in-path`),
 * or the program is a native executable, which receives even a line break
 * (`native`).
 */
export type CaseKind = "arrives" | "line-break" | "quote-in-path" | "native";

export interface BatchFileCase {
  index: number;
  kind: CaseKind;
  naming: Naming;
  environment: Environment;
  directory: string;
  extension: string;
  args: string[];
  /** For `line-break`, the 1-based argument that holds it. */
  broken?: number;
  /** For `quote-in-path`, where in the program path the quote goes, as a fraction of its length. */
  quoteAt?: number;
}

/**
 * `count` cases from `seed`. The kind, naming and environment follow a fixed
 * schedule, so every combination that matters appears whatever the seed;
 * the seed decides the text.
 */
export function batchFileCases(seed: number, count: number, namings: readonly Naming[] = NAMINGS): BatchFileCase[] {
  const random = new SeededRandom(seed);
  const cases: BatchFileCase[] = [];
  for (let index = 0; index < count; index += 1) {
    const slot = index % 10;
    const kind: CaseKind = slot === 7 ? "line-break" : slot === 9 ? "quote-in-path" : slot === 3 ? "native" : "arrives";
    // A quote is inserted into a path the call is given whole.
    const naming = kind === "quote-in-path" ? "absolute" : namings[index % namings.length]!;
    const environment = ENVIRONMENTS[Math.floor(index / namings.length) % ENVIRONMENTS.length]!;
    const onPath = naming.startsWith("path-");
    const args = Array.from({ length: random.int(7) }, () => generatedArgument(random));
    const item: BatchFileCase = {
      index,
      kind,
      naming,
      environment,
      directory: generatedDirectoryName(random, index, onPath),
      extension: generatedExtension(random),
      args,
    };
    if (kind === "line-break" || (kind === "native" && random.chance(0.5))) {
      if (args.length === 0) args.push(generatedArgument(random));
      const at = random.int(args.length);
      args[at] = withLineBreak(random, args[at]!);
      if (kind === "line-break") item.broken = at + 1;
    }
    if (kind === "quote-in-path") item.quoteAt = random.next();
    cases.push(item);
  }
  return cases;
}

/** A case and the seed that made it, for an assertion's message: rerun with HOOKNOSTIC_QUOTING_SEED to reproduce. */
export function describeCase(seed: number, item: BatchFileCase): string {
  return `HOOKNOSTIC_QUOTING_SEED=${seed}, case ${JSON.stringify(item)}`;
}

/**
 * `%CMDCMDLINE%` as a batch file reads it when runProcess started cmd.exe:
 * with `/d /e:on /v:off /s /c` and the whole line in one more pair of quotes.
 * The program's own quoted path opens it, and an argument's closing quote (or
 * the path's, with none) closes it.
 */
export const CMD_LINE = /cmd\.exe"? \/d \/e:on \/v:off \/s \/c "".*""\s*$/i;

/**
 * The same, as cross-spawn 8 starts cmd.exe for the MCP launcher: it adds
 * `/q`, which turns echo off.
 */
export const CROSS_SPAWN_CMD_LINE = /cmd\.exe"? \/d \/q \/e:on \/v:off \/s \/c "".*""\s*$/i;
