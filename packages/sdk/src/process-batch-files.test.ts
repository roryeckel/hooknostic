/**
 * runProcess against real batch files, with generated arguments, program
 * paths, namings and environments (packages/testkit/src/batch-file-cases.ts).
 * Each argument must reach the program exactly as given, or the call must be
 * refused with nothing started. What arrives depends on the lookup, the
 * batch-file recognition, how cmd.exe is started and the refusals as much as
 * on the quoting, so every case goes through all of them; process.test.ts
 * pins the cases a generated one cannot tell apart.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import {
  type BatchFileCase,
  batchFileCases,
  CMD_LINE,
  describeCase,
  quotingCaseCount,
  quotingSeed,
} from "../../testkit/src/batch-file-cases.js";
import { runProcess, type RunProcessOptions } from "./process.js";

const node = process.execPath;
const seed = quotingSeed();
const cases = batchFileCases(seed, quotingCaseCount(42));

const roots: string[] = [];
afterAll(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/**
 * The shape of an npm, pnpm or az shim: `%~dp0` finds the program beside it,
 * so a shim cmd.exe ran under any other path finds nothing. The program says
 * which shim ran it and what it received, and leaves a mark; the shim then
 * reports the command line cmd.exe was started with.
 */
function shim(dir: string, file: string, id: string): void {
  writeFileSync(
    join(dir, "echo.mjs"),
    'import { writeFileSync } from "node:fs";\n' +
      'writeFileSync(new URL("./ran", import.meta.url), "");\n' +
      `console.log(JSON.stringify({ id: ${JSON.stringify(id)}, args: process.argv.slice(2) }));\n`,
  );
  writeFileSync(
    join(dir, file),
    `@"${node}" "%~dp0echo.mjs" %*\r\n@setlocal EnableDelayedExpansion\r\n@echo(!CMDCMDLINE!\r\n`,
  );
}

interface Call {
  command: string;
  args: string[];
  options: RunProcessOptions;
  /** Where the shim the call must run leaves its mark, and the decoy's. */
  marks: { own: string; decoy: string };
}

function prepare(item: BatchFileCase): Call {
  const root = mkdtempSync(join(tmpdir(), "hkn-batch-"));
  roots.push(root);
  const dir = join(root, item.directory);
  const decoy = join(root, `decoy${item.index}`);
  mkdirSync(dir);
  mkdirSync(decoy);
  const base = `hn${item.index}`;
  const file = base + item.extension;
  shim(dir, file, `case-${item.index}`);
  // The same name later on PATH: the lookup must stop at the first.
  shim(decoy, file, `decoy-${item.index}`);

  const entry = {
    absolute: undefined,
    slashes: undefined,
    "path-named": dir,
    "path-bare": dir,
    "path-quoted": `"${dir}"`,
    "path-partly-quoted": `${root}\\"${item.directory}"`,
    "path-relative": item.directory,
    "plugin-relative": undefined,
  }[item.naming];
  // The minimal environment's PATH has no System32: the interpreter must not
  // depend on the caller's PATH or ComSpec.
  const tail =
    item.environment === "minimal" ? dirname(node) : `${dirname(node)}${delimiter}${process.env["PATH"] ?? ""}`;
  const PATH = [...(entry === undefined ? [] : [entry]), decoy, tail].join(delimiter);
  const env: Record<string, string | undefined> =
    item.environment === "minimal"
      ? { PATH, SystemRoot: process.env["SystemRoot"] }
      : item.environment === "stale-comspec"
        ? { ...process.env, PATH, ComSpec: item.index % 2 === 0 ? join(root, "gone", "cmd.exe") : root }
        : { ...process.env, PATH };
  const options: RunProcessOptions = { env, cwd: root };

  let command = {
    absolute: join(dir, file),
    slashes: join(dir, file).replaceAll("\\", "/"),
    "path-named": file,
    "path-bare": base,
    "path-quoted": base,
    "path-partly-quoted": base,
    "path-relative": base,
    "plugin-relative": join(dir, file),
  }[item.naming];
  let args = item.args;
  if (item.kind === "native") {
    command = item.naming === "absolute" || item.naming === "slashes" ? node : "node";
    args = ["-e", "console.log(JSON.stringify({ id: 'native', args: process.argv.slice(1) }))", "--", ...item.args];
  }
  if (item.kind === "quote-in-path") {
    // Within the generated directory or the file's base name, so that the
    // path still ends in a batch extension: cmd.exe ignores a quote in a
    // command name, so a path it reached would still run the shim.
    const span = command.length - item.extension.length - root.length - 1;
    const at = root.length + 1 + Math.floor((item.quoteAt ?? 0) * span);
    command = `${command.slice(0, at)}"${command.slice(at)}`;
  }
  return { command, args, options, marks: { own: join(dir, "ran"), decoy: join(decoy, "ran") } };
}

describe.runIf(process.platform === "win32")("runProcess with generated batch-file calls", () => {
  it(`passes every argument through a real shim exactly, or refuses and starts nothing (seed ${seed}, ${cases.length} cases)`, async () => {
    for (const item of cases) {
      const call = prepare(item);
      const result = await runProcess(call.command, call.args, call.options);
      const context = `${describeCase(seed, item)}\nresult ${JSON.stringify(result)}`;
      // cross-spawn refuses a batch file's path holding ^ or %, after this
      // package's own refusals (a line break, a quote in the path).
      if (item.kind === "arrives" && /[\^%]/.test(item.directory)) {
        expect(result.failure?.kind, context).toBe("spawn");
        expect(result.exitCode, context).toBeNull();
        expect(result.failure?.message, context).toContain("its path holds ^ or %, which cross-spawn refuses");
        expect(existsSync(call.marks.own) || existsSync(call.marks.decoy), context).toBe(false);
        continue;
      }
      if (item.kind === "native") {
        expect(result.failure, context).toBeUndefined();
        expect(JSON.parse(result.stdout), context).toEqual({ id: "native", args: item.args });
        continue;
      }
      if (item.kind === "arrives") {
        expect(result.failure, context).toBeUndefined();
        expect(result.exitCode, context).toBe(0);
        const [reply, commandLine] = result.stdout.split(/\r?\n/);
        expect(JSON.parse(reply ?? ""), context).toEqual({ id: `case-${item.index}`, args: item.args });
        expect(commandLine, context).toMatch(CMD_LINE);
        expect(existsSync(call.marks.decoy), context).toBe(false);
        continue;
      }
      expect(result.failure?.kind, context).toBe("spawn");
      expect(result.exitCode, context).toBeNull();
      expect(result.failure?.message, context).toContain(
        item.kind === "line-break"
          ? `argument ${item.broken} holds a line break`
          : "a batch file path cannot hold a double quote",
      );
      expect(existsSync(call.marks.own) || existsSync(call.marks.decoy), context).toBe(false);
    }
  }, 180_000);
});
