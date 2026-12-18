import { spawn } from "node:child_process";
import { statSync } from "node:fs";
import { delimiter, extname, isAbsolute, join, resolve } from "node:path";

import type * as Quoting from "./vendor/cross-spawn/escape.js";

/**
 * Run a subprocess from a hook, the way a hook should.
 *
 * Every hook that shells out needs the same four things, and each is easy to
 * get wrong in ways that fail silently under fail-open dispatch:
 *
 * - **Its output is captured, never inherited.** A command harness reads the
 *   hook's stdout as its reply; a child writing there corrupts it
 *   (docs/writing-hooks-safely.md).
 * - **It ends when the hook's budget does.** Pass `ctx.signal`: when dispatch
 *   abandons the hook, the child is killed too -- its whole tree, since a
 *   `.cmd` shim or a shell script leaves the real work in a grandchild that
 *   killing the direct child would orphan.
 * - **It starts on Windows.** Node refuses to spawn a `.cmd`/`.bat` file
 *   directly, and much of what a hook calls is one (`az`, `npx`, npm global
 *   shims). A bare command name is looked up on PATH with PATHEXT, and a batch
 *   file is run through `cmd.exe` with each argument quoted so that a shim
 *   forwarding `%*` hands it to its program exactly as given: cross-spawn's
 *   own batch-file quoting, built into this package ({@link batchFileArguments}).
 *   The one thing cmd.exe cannot carry, a line break, is refused rather than
 *   altered.
 * - **It never throws.** A missing program, a timeout or an abort is a result
 *   with a `failure`, so a hook can degrade to "no effect" without a
 *   try/catch around every call. So is a failure of the built-in quoting
 *   itself.
 *
 * Nothing is kept between calls (ADR-0002).
 */

export interface RunProcessOptions {
  /** Working directory; defaults to the hook process's own. */
  cwd?: string;
  /** Child environment; defaults to the hook process's own. */
  env?: Record<string, string | undefined>;
  /** Written to the child's stdin, which is then closed. Without it stdin is closed at once. */
  input?: string;
  /** Kills the child's process tree when aborted. Pass the hook's `ctx.signal`. */
  signal?: AbortSignal;
  /** A limit of the call's own, in milliseconds, in addition to `signal`. */
  timeoutMs?: number;
  /** Largest stdout or stderr kept, in bytes, before the child is killed. Default 1 MiB. */
  maxOutputBytes?: number;
}

/**
 * `spawn`: the program could not be started, or was not, because its
 * arguments could not reach it intact: on Windows, a line break in an argument
 * to a batch file, or a batch file whose path holds `^` or `%`.
 */
export type ProcessFailureKind = "spawn" | "aborted" | "timeout" | "output-limit";

export interface ProcessResult {
  /** True when the child exited with code 0 and nothing cut it short. */
  ok: boolean;
  /** The exit code, or `null` when the child was killed or never started. */
  exitCode: number | null;
  stdout: string;
  stderr: string;
  /** Why the call did not run to completion, when it did not. */
  failure?: {
    kind: ProcessFailureKind;
    message: string;
    /**
     * Set when the call cut the child short (abort, timeout, output limit):
     * `true` once its whole process tree is known to be gone, `false` when
     * only the direct child could be terminated, so something it started may
     * still be running. The message says why.
     */
    treeKilled?: boolean;
  };
}

/** A thrown value as text, whatever was thrown. */
function textOf(error: unknown): string {
  try {
    return String(error instanceof Error ? error.message : error);
  } catch {
    return "an unprintable error";
  }
}

/** Whether `error` is cross-spawn's refusal of a value it cannot pass through cmd.exe. */
function refusedByCrossSpawn(error: unknown): boolean {
  try {
    return error instanceof TypeError && (error as { code?: unknown }).code === "ERR_INVALID_ARG_VALUE";
  } catch {
    return false;
  }
}

/**
 * The cmd.exe arguments that run batch file `file` with `args`, or why they
 * cannot be built without altering what the program would receive. `where`
 * is the absolute path cmd.exe will run it from, `file` taken from the
 * working directory, which is what the batch file reads as its own path.
 *
 * The quoting is cross-spawn's own `batchCommand` and `batchArgument`, which
 * the SDK's build inlines from the package (ADR-0050): the path is quoted, and
 * each argument is quoted whole with an embedded quote doubled, so that
 * cmd.exe's quote state stays on for every character in both of its parses,
 * its own line and a shim's after `%*` is substituted; backslashes follow the
 * Microsoft C runtime rules; every `%` becomes `%%cd:~,%` (docs/dependencies.md,
 * "Windows batch-file quoting"). The refusals and the switches are this
 * package's own, and come first, so that nothing the quoting would alter or
 * throw for reaches it. cross-spawn then refuses, by its own rules, a path
 * holding `^` or `%`: a batch file that reads its own path (as through
 * `%~dp0`) would have cmd.exe expand a `%` and drop a `^` in it. That is a
 * refusal that says so. The module is loaded here, on the one path that needs
 * it. Loading it, or quoting with it, can otherwise fail only if the build
 * shipped it broken; that is a refusal too, so `runProcess` still never
 * throws.
 */
async function batchFileArguments(
  file: string,
  where: string,
  args: readonly string[],
): Promise<{ argv: string[] } | { refused: string }> {
  // A quote would end the quoted path early; no Windows file name holds one.
  if (/["\r\n]/.test(file)) return { refused: "a batch file path cannot hold a double quote or a line break" };
  // cmd.exe ends the command at a line feed, dropping every later argument,
  // and deletes a carriage return; no quoting or escape carries either.
  const broken = args.findIndex((argument) => /[\r\n]/.test(argument));
  if (broken !== -1) {
    return {
      refused:
        `argument ${broken + 1} holds a line break, which cmd.exe cannot pass to a .cmd or .bat file intact. ` +
        "Pass multi-line text through the input option when the program reads stdin, or in a temporary file",
    };
  }
  let quoting: typeof Quoting;
  let command: string;
  try {
    quoting = await import("./vendor/cross-spawn/escape.js");
    command = quoting.batchCommand(file);
    // What the batch file reads through %~dp0: a relative path, or a bare
    // name cmd.exe finds in the working directory, sits in `cwd`.
    quoting.batchCommand(where);
  } catch (error) {
    if (refusedByCrossSpawn(error) && /[\^%]/.test(file + where)) {
      return {
        refused:
          "its path holds ^ or %, which cross-spawn refuses for a batch file: one that reads its own path, " +
          "as through %~dp0, would have cmd.exe expand a % and drop a ^ in it. Move or rename it to a path without them",
      };
    }
    return { refused: `its path could not be quoted for cmd.exe (${textOf(error)})` };
  }
  let line: string;
  try {
    line = [command, ...args.map((argument) => quoting.batchArgument(argument))].join(" ");
  } catch (error) {
    return { refused: `its arguments could not be quoted for cmd.exe (${textOf(error)})` };
  }
  // /e:on for cross-spawn's `%cd:~,%` and /v:off so `!NAME!` stays literal,
  // each whatever the registry sets as cmd.exe's default; /s with the outer
  // quotes, so that cmd.exe strips exactly those two.
  return { argv: ["/d", "/e:on", "/v:off", "/s", "/c", `"${line}"`] };
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * One key per variable, as Windows has: `{ ...process.env, PATH: x }` over an
 * inherited `Path` holds both spellings, and the one written last is the one
 * the caller meant. Node would keep whichever sorts first instead, so the
 * command lookup and the child could each read a different PATH; handing the
 * child this same collapsed copy is what makes them agree.
 */
function windowsEnvironment(env: Record<string, string | undefined>): Record<string, string | undefined> {
  const byName = new Map<string, [string, string | undefined]>();
  for (const [key, value] of Object.entries(env)) {
    const name = key.toUpperCase();
    // Deleted first so the survivor takes the later position as well as value.
    byName.delete(name);
    byName.set(name, [key, value]);
  }
  return Object.fromEntries(byName.values());
}

/** Case-insensitive, because Windows spells it `Path` as often as `PATH`; `env` holds one spelling. */
function envValue(env: Record<string, string | undefined>, name: string): string | undefined {
  const key = Object.keys(env).find((candidate) => candidate.toUpperCase() === name);
  return key === undefined ? undefined : env[key];
}

/**
 * The cmd.exe that runs a batch file.
 *
 * It is how this helper runs a batch file, not the caller's program, so it
 * must not hinge on the caller's environment: a hook passing a minimal env (no
 * ComSpec, a PATH without System32) still gets one. Each candidate is checked
 * to exist, so a stale ComSpec anywhere falls through to the next rather than
 * failing the call: the caller's own choice, then the system's, then this
 * process's, and last a PATH lookup.
 */
function commandInterpreter(env: Record<string, string | undefined>): string {
  const systemRoot = envValue(env, "SYSTEMROOT") ?? process.env["SystemRoot"] ?? "C:\\Windows";
  const candidates = [envValue(env, "COMSPEC"), join(systemRoot, "System32", "cmd.exe"), process.env["ComSpec"]];
  return candidates.find((candidate) => candidate !== undefined && candidate !== "" && isFile(candidate)) ?? "cmd.exe";
}

/**
 * A bare Windows command name resolved the way cmd.exe would, or the name
 * unchanged.
 *
 * Each PATH entry is read as cmd.exe reads it: without its quotes, which no
 * Windows path holds, and a relative entry from the child's working directory
 * `cwd`. A batch file this lookup missed would reach cmd.exe as a quoted bare
 * name, and for one it then finds on PATH itself cmd.exe sets `%~dp0` to the
 * working directory rather than the file's folder, which breaks the pnpm, Yarn
 * and `az` shims that read it.
 */
function resolveWindowsCommand(command: string, env: Record<string, string | undefined>, cwd: string): string {
  if (isAbsolute(command) || command.includes("/") || command.includes("\\")) return command;
  const extensions = (envValue(env, "PATHEXT") ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean);
  const candidates = extname(command) === "" ? extensions.map((extension) => command + extension) : [command];
  for (const entry of (envValue(env, "PATH") ?? "").split(delimiter)) {
    const directory = entry.replace(/"/g, "");
    if (directory === "") continue;
    for (const candidate of candidates) {
      const path = resolve(cwd, directory, candidate);
      if (isFile(path)) return path;
    }
  }
  return command;
}

/**
 * Kill a child and everything it started, and say whether that is known to
 * have worked.
 *
 * Resolves `undefined` once the tree is gone, or a reason when it may not be.
 * In that case the direct child has still been terminated, as a fallback, so
 * at worst a grandchild survives -- and the caller is told so rather than told
 * the call was cleanly stopped. taskkill can refuse (access denied under a
 * restricted token or a job object), and a process group can be out of reach.
 */
function killTree(child: ReturnType<typeof spawn>): Promise<string | undefined> {
  const pid = child.pid;
  if (pid === undefined) return Promise.resolve(undefined);
  const fallback = (reason: string) => {
    try {
      child.kill("SIGKILL");
    } catch {
      // Already gone.
    }
    return `${reason}; only the direct child was terminated, so a process it started may still be running`;
  };
  if (process.platform !== "win32") {
    try {
      // The child leads its own process group (spawned detached), so this
      // reaches whatever it started as well.
      process.kill(-pid, "SIGKILL");
      return Promise.resolve(undefined);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return Promise.resolve(undefined);
      return Promise.resolve(fallback(`the process group could not be killed (${(error as Error).message})`));
    }
  }
  return new Promise((resolveKill) => {
    let settled = false;
    const done = (reason: string | undefined) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveKill(reason === undefined ? undefined : fallback(reason));
    };
    // Bounded: a taskkill that hangs must not keep the hook's call open.
    const timer = setTimeout(() => done("taskkill did not finish"), 5_000);
    let killer: ReturnType<typeof spawn>;
    try {
      killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
        stdio: ["ignore", "ignore", "pipe"],
        windowsHide: true,
      });
    } catch (error) {
      done(`taskkill could not start (${(error as Error).message})`);
      return;
    }
    const output: Buffer[] = [];
    killer.stderr?.on("data", (chunk: Buffer) => output.push(chunk));
    killer.on("error", (error) => done(`taskkill could not start (${error.message})`));
    killer.on("close", (code) => {
      if (code === 0) return done(undefined);
      // 128: the child had already exited, and a tree cannot be walked from a
      // root that is gone -- so whatever it started is unaccounted for.
      if (code === 128) return done("the child had exited before taskkill could walk its tree");
      const said = Buffer.concat(output).toString("utf8").trim().split(/\r?\n/).at(-1);
      done(`taskkill failed (${said || `exit code ${code}`})`);
    });
  });
}

export async function runProcess(
  command: string,
  args: readonly string[] = [],
  options: RunProcessOptions = {},
): Promise<ProcessResult> {
  // Whatever escapes the call below, it is a result: a program that cannot be
  // run, never a rejection.
  try {
    // Copied before anything awaits, so that a caller changing its array or
    // options after the call changes nothing: what is checked is what runs.
    return await run(command, [...args], ownOptions(options));
  } catch (error) {
    return {
      ok: false,
      exitCode: null,
      stdout: "",
      stderr: "",
      failure: { kind: "spawn", message: `${textOf(command)} could not be run: ${textOf(error)}` },
    };
  }
}

/**
 * The supported options, each read once, own or inherited (a class with a
 * `signal` getter is as valid as a plain object), into a plain object.
 */
function ownOptions(options: RunProcessOptions): RunProcessOptions {
  const copy: RunProcessOptions = {};
  const { cwd, env, input, signal, timeoutMs, maxOutputBytes } = options;
  if (cwd !== undefined) copy.cwd = cwd;
  if (env !== undefined) copy.env = env;
  if (input !== undefined) copy.input = input;
  if (signal !== undefined) copy.signal = signal;
  if (timeoutMs !== undefined) copy.timeoutMs = timeoutMs;
  if (maxOutputBytes !== undefined) copy.maxOutputBytes = maxOutputBytes;
  return copy;
}

async function run(command: string, args: string[], options: RunProcessOptions): Promise<ProcessResult> {
  const given = options.env ?? process.env;
  const env = process.platform === "win32" ? windowsEnvironment(given) : given;
  // Inline rather than a module constant, so a bundle that never calls this
  // carries none of it.
  const limit = options.maxOutputBytes ?? 1024 * 1024;
  // On Windows, resolved now, before the quoting loads, so that the lookup and
  // the child share one directory whatever the process's own does in between;
  // Windows resolves `..` by the text too. Elsewhere the caller's `cwd` goes
  // to the child as given: resolving it would collapse `..` past a symlink.
  const cwd = process.platform === "win32" ? resolve(options.cwd ?? process.cwd()) : options.cwd;

  let file = command;
  let argv = args;
  let verbatim = false;
  let refused: string | undefined;
  if (process.platform === "win32") {
    file = resolveWindowsCommand(command, env, cwd ?? process.cwd());
    if (/\.(cmd|bat)$/i.test(file)) {
      const batch = await batchFileArguments(file, resolve(cwd ?? process.cwd(), file), args);
      if ("refused" in batch) refused = batch.refused;
      else {
        argv = batch.argv;
        file = commandInterpreter(env);
        verbatim = true;
      }
    }
  }

  return new Promise<ProcessResult>((resolvePromise) => {
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    const sizes = { stdout: 0, stderr: 0 };
    let settled = false;
    // Set while a kill is in flight, so an exit the kill itself causes does
    // not resolve first as an ordinary result.
    let stopping = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const finish = (exitCode: number | null, failure?: ProcessResult["failure"], fromStop = false) => {
      if (settled || (stopping && !fromStop)) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      resolvePromise({
        ok: failure === undefined && exitCode === 0,
        exitCode,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
        ...(failure === undefined ? {} : { failure }),
      });
    };

    if (options.signal?.aborted) {
      finish(null, { kind: "aborted", message: `${command} was not started: the hook was already aborted` });
      return;
    }
    if (refused !== undefined) {
      finish(null, { kind: "spawn", message: `${command} was not started: ${refused}` });
      return;
    }

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(file, argv, {
        ...(cwd === undefined ? {} : { cwd }),
        env,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
        windowsVerbatimArguments: verbatim,
        detached: process.platform !== "win32",
      });
    } catch (error) {
      finish(null, { kind: "spawn", message: error instanceof Error ? error.message : String(error) });
      return;
    }

    // Cutting a child short resolves once the kill has been confirmed or has
    // fallen back, not on `close`: a grandchild that outlives the kill can
    // hold the pipes open indefinitely.
    const stop = (failure: { kind: ProcessFailureKind; message: string }) => {
      if (settled || stopping) return;
      stopping = true;
      child.stdout?.destroy();
      child.stderr?.destroy();
      void killTree(child).then((uncertain) =>
        finish(
          null,
          uncertain === undefined
            ? { ...failure, treeKilled: true }
            : { ...failure, message: `${failure.message}; ${uncertain}`, treeKilled: false },
          true,
        ),
      );
    };
    function onAbort() {
      stop({ kind: "aborted", message: `${command} was stopped: the hook was aborted` });
    }
    options.signal?.addEventListener("abort", onAbort, { once: true });
    if (options.timeoutMs !== undefined) {
      timer = setTimeout(
        () => stop({ kind: "timeout", message: `${command} timed out after ${options.timeoutMs}ms` }),
        options.timeoutMs,
      );
    }

    const collect = (name: "stdout" | "stderr", chunks: Buffer[]) => (chunk: Buffer) => {
      if (settled) return;
      sizes[name] += chunk.length;
      if (sizes[name] > limit) {
        chunks.push(chunk.subarray(0, chunk.length - (sizes[name] - limit)));
        stop({ kind: "output-limit", message: `${command} wrote more than ${limit} bytes to ${name}` });
        return;
      }
      chunks.push(chunk);
    };
    child.stdout?.on("data", collect("stdout", stdout));
    child.stderr?.on("data", collect("stderr", stderr));
    child.on("error", (error) => finish(null, { kind: "spawn", message: error.message }));
    child.on("close", (code) => finish(code));

    // A pipe that fails ends with the child's `close`; unhandled, its error
    // would be thrown from the event loop instead. A child that exits without
    // reading its input closes the pipe under us.
    child.stdout?.on("error", () => {});
    child.stderr?.on("error", () => {});
    child.stdin?.on("error", () => {});
    child.stdin?.end(options.input);
  });
}
