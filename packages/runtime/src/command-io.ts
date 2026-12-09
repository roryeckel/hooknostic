import { Console } from "node:console";
import { writeSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { Writable } from "node:stream";

import type { HookEvent, HookResult, PluginSpec } from "@hooknostic/sdk";

import { formatHandlerErrors } from "./dispatch.js";
import { debugEnabled, isInstance } from "./report.js";

/*
 * The command-shim guard (guardCommandShim and the helpers around it): the
 * threat model.
 *
 * A command shim runs the hook source in its own process, as trusted code.
 * The guard defends against:
 *
 * - a reporting, tracing or formatting failure changing a decision already
 *   recorded: once the hooks have decided, the exit code and the reply stand;
 * - a hook's ordinary throw or rejection deciding the call: it is a handler
 *   error under `onHookError`.
 *
 * It does not defend against hook code that deliberately replaces
 * process-level handlers or built-ins, or plants hostile objects in the
 * shim's own control flow (an intercepted error rethrown with a sabotaged
 * property, say): such code can end the process or write the reply itself.
 * Where the guard notices, it fails open with a report.
 */

/** What a command shim is given: the plugin, or a loader it calls once stdout is claimed. */
export type CommandPluginSource = PluginSpec | (() => Promise<{ default: PluginSpec }>);

export async function loadCommandPlugin(source: CommandPluginSource): Promise<PluginSpec> {
  return typeof source === "function" ? (await source()).default : source;
}

export interface ProtocolStdout {
  /** Write the reply to the real stdout. */
  writeReply(contents: string): Promise<void>;
  /** Flush redirected output and pending stderr writes; call before exiting. */
  release(): Promise<void>;
}

/**
 * Reserve stdout for a command hook's protocol reply. Claude and Codex parse
 * stdout as the hook's JSON answer, so anything else there stops the reply
 * parsing. `process.stdout` and the global console are redirected to stderr;
 * claim before loading the plugin so references captured at module scope are
 * the redirect too. Child processes that inherit stdout are not covered.
 */
export function claimProtocolStdout(): ProtocolStdout {
  const protocol = process.stdout;
  const stderr = process.stderr;
  // A stream of its own rather than a patched write: end(), pipe() and drain
  // stay coherent for callers, and ending it leaves stderr and the reply open.
  const redirected = new Writable({
    decodeStrings: false,
    write(chunk, encoding, callback) {
      stderr.write(chunk, encoding, callback);
    },
  });
  // A handler that ends or breaks either stream must not crash the shim.
  redirected.on("error", () => {});
  stderr.on("error", () => {});
  Object.defineProperty(process, "stdout", { value: redirected, configurable: true, enumerable: true, writable: true });
  // `import { stdout } from "node:process"` is a live binding set at startup.
  syncBuiltinESMExports();
  // The global console binds its stream on first use, possibly before this ran.
  globalThis.console = new Console({ stdout: redirected, stderr });
  return {
    writeReply: (contents) =>
      new Promise<void>((resolve, reject) => {
        protocol.write(contents, (error?: Error | null) => {
          if (error) reject(error);
          else resolve();
        });
      }),
    release: async () => {
      // Best effort and bounded: a handler may have corked, ended, or destroyed stderr.
      while (stderr.writableCorked > 0) stderr.uncork();
      await bounded(
        new Promise<void>((resolve) => {
          if (redirected.writableFinished || redirected.destroyed) return resolve();
          redirected.once("finish", resolve);
          redirected.once("close", resolve);
          if (!redirected.writableEnded) redirected.end();
        }),
      );
      if (stderr.writableEnded || stderr.destroyed) return;
      // Write callbacks fire in order, so this waits out every earlier stderr
      // write, debug traces included.
      await bounded(new Promise<void>((resolve) => stderr.write("", () => resolve())));
    },
  };
}

// Well inside the process allowance nativeTimeoutSeconds adds to every event's
// handler budgets (runtime.processAllowanceMs, ADR-0039).
const RELEASE_BOUND_MS = 500;

// Drain time inside that allowance, for the fallback below. A shim that drains
// on its own never waits it out.
const DRAIN_GRACE_MS = 250;

/**
 * Leave the process with `exitCode`, by draining the event loop rather than by
 * forcing it.
 *
 * `process.exit()` here aborted the hook outright on the one path that did a
 * network call. Node's `fetch` returns its sockets to a pool that is still
 * closing when the shim returns, and exiting into that teardown trips a libuv
 * assertion on Windows -- `!(handle->flags & UV_HANDLE_CLOSING)`, `src\win\async.c`.
 * The reply is already on stdout by then, so the harness reads a well-formed
 * payload beside an abort's exit code: a hook that only looks failed, and only
 * when it had something to say.
 *
 * The forced exit stays as a fallback, because a handler that leaks a handle
 * must not hold the hook open until the harness kills it. The timer is
 * unref'd, so it fires only when something else is still keeping the loop
 * alive -- exactly the leak -- and cannot delay a shim that already drained.
 */
export function finishCommandShim(exitCode: number, exit: (code: number) => void = process.exit): void {
  process.exitCode = exitCode;
  setTimeout(() => {
    try {
      exit(exitCode);
    } catch {
      // An `exit` listener the hook source added threw out of the exit
      // itself. Left uncaught, the guard would report it and carry on, and
      // the leaked handle that brought us here would hold the process open
      // for good. Node is already leaving by now, so a second call skips the
      // listeners and exits.
      exit(exitCode);
    }
  }, DRAIN_GRACE_MS).unref();
}

/** What the hook source's `process.exit(n)` throws while a command shim owns the process. */
export class HookSourceExitError extends Error {
  readonly code: unknown;

  constructor(code: unknown) {
    super(`the hook source called process.exit(${exitCodeText(code)})`);
    this.name = "HookSourceExitError";
    this.code = code;
  }
}

function exitKey(code: unknown): string {
  return `exit:${exitCodeText(code)}`;
}

/** How `process.exit(code)` writes `code`, as a `HookSourceExitError` message does; never throws. */
export function exitCodeText(code: unknown): string {
  try {
    return code === undefined ? "" : String(code);
  } catch {
    return "?";
  }
}

export interface CommandShimGuard {
  /** Write to stderr and wait for the flush; a stream a handler ended or destroyed is skipped. */
  write(text: string): Promise<void>;
  /** Report `error` on its own line, once per error. Never rejects. */
  report(error: unknown): Promise<void>;
  /**
   * Record the exit code the hooks decided, as soon as it is known. A process
   * the hook source ends from here, where a throw cannot unwind, leaves with
   * it rather than 0.
   */
  decide(exitCode: number): void;
  /** Leave with `exitCode`, by default the decided one. A stray failure after this keeps that code. */
  finish(exitCode?: number): void;
  /**
   * Start a new scope, such as the next of several events one process runs.
   * An error or exit code reported before is reported again if it recurs, and
   * an exit code whose throw escaped before throws again.
   */
  scope(): void;
}

export interface CommandShimGuardOptions {
  /**
   * Told of every `process.exit` the guard intercepts, whether the stub
   * throws or leaves. A listener that throws does not change what the stub does.
   */
  onExit?(code: unknown): void;
}

/**
 * Own the process for a command shim, against a hook source that does not
 * expect to share it (#186). Install it first and leave it for the life of
 * the process.
 *
 * - An unhandled rejection or uncaught exception is reported once, through
 *   `describe`, and the shim carries on: before the decision the hooks still
 *   decide, after it the decided exit code stands.
 * - `process.exit` throws a `HookSourceExitError`, so a load-time exit is
 *   reported like a load error and one inside a handler is that handler's
 *   error. Where a throw cannot unwind -- inside an uncaughtException emit,
 *   during `beforeExit` or `exit`, after the decision -- it reports and
 *   leaves with the decided code, or 0 before one.
 * - An `exit` listener pins the exit code to the decided code, or 0 before
 *   one, over `process.exitCode` set by the hook source and over code 13 for
 *   an unsettled top-level await. One copy stays ahead of the hook source's
 *   `exit` listeners, so one that throws cannot skip it; another moves to
 *   the end on `finish`, when the stub leaves, and on `beforeExit`, so one
 *   that resets the code runs before it.
 *
 * It targets accidental failures: a hook source that deliberately rearranges
 * Node's process listeners can defeat it, because it runs as trusted code.
 * Not covered: `process.reallyExit`, `process.kill(process.pid)`,
 * `process.abort()`, an `exit` listener added after the pin last moved to
 * the end (on `finish`, a stub leave, or `beforeExit`) -- say from a
 * `beforeExit` listener or after `finish` on a forced exit -- an `exit`
 * listener that throws while the process leaves from inside an
 * uncaughtException listener (exit 7), a hook source's
 * own uncaughtException or uncaughtExceptionMonitor listener that throws or
 * exits ahead of the guard (exit 7), an uncaught-exception capture callback,
 * removing the guard's listeners, and a line the hook source left
 * unterminated, which a report is glued onto (docs/design.md §10.3).
 *
 * A process that runs several events, as `hooknostic dispatch` does, installs
 * one guard and calls `scope()` as each event starts, so a failure that recurs
 * in a later event is reported against it too. `options.onExit` hears every
 * intercepted exit.
 *
 * `describe` returns `undefined` when its caller took the error itself, as
 * the CLI does for a failure it reports against a module load: nothing is
 * written, and the error still counts as reported.
 */
export function guardCommandShim(
  describe: (error: unknown) => string | undefined,
  options: CommandShimGuardOptions = {},
): CommandShimGuard {
  const exit = process.exit;
  const stderr = process.stderr;
  let decided: number | undefined;
  // Set by finish: nothing left to save, so the stub leaves rather than
  // throws. Not by decide, because until the reply is flushed a throw that
  // the listeners report still keeps it intact.
  let finished = false;
  // Whether stderr, as far as this guard wrote it, ended mid-line: Claude's
  // block reason need not end in a newline, and a report must start its own.
  let midLine = false;
  // A throw cannot unwind inside an uncaughtException emit (Node exits 7), in
  // a beforeExit loop, or once the process is leaving.
  let cannotUnwind = false;
  const reported = new Set<unknown>();

  const write = async (text: string): Promise<void> => {
    if (text === "") return;
    midLine = !text.endsWith("\n");
    try {
      if (stderr.writableEnded || stderr.destroyed) return;
      // A handler may have left stderr corked, and a corked write never calls back.
      while (stderr.writableCorked > 0) stderr.uncork();
      await new Promise<void>((resolve) => {
        stderr.write(text, () => resolve());
      });
    } catch {
      // A handler may have broken stderr in a way the checks above miss.
    }
  };
  const line = (error: unknown): string | undefined => {
    try {
      const text = describe(error);
      return text === undefined ? undefined : `${midLine ? "\n" : ""}${text}\n`;
    } catch {
      return undefined;
    }
  };
  const firstTime = (key: unknown): boolean => {
    if (reported.has(key)) return false;
    reported.add(key);
    return true;
  };
  // The key of a HookSourceExitError's exit code, or undefined for any other
  // error and for one whose code cannot be read: hook code can redefine it on
  // an exit error it intercepted, and these run in listeners that must not throw.
  const exitKeyOf = (error: unknown): string | undefined => {
    if (!isInstance(error, HookSourceExitError)) return undefined;
    try {
      return exitKey(error.code);
    } catch {
      return undefined;
    }
  };
  // Each exit is a new HookSourceExitError, so one code is one report: a
  // hook source that exits from a loop it keeps alive must not flood stderr.
  // One whose code cannot be read is reported as itself.
  const keyOf = (error: unknown): unknown => exitKeyOf(error) ?? error;
  const report = async (error: unknown): Promise<void> => {
    if (!firstTime(keyOf(error))) return;
    const text = line(error);
    if (text !== undefined) await write(text);
  };
  // The process is about to go: an asynchronous pipe write would be lost.
  const reportNow = (error: unknown, key: unknown): void => {
    if (!firstTime(key)) return;
    const text = line(error);
    if (text === undefined) return;
    midLine = false;
    try {
      writeSync(2, text);
    } catch {
      // Nowhere left to report it.
    }
  };
  const pin = (): void => {
    try {
      process.exitCode = decided ?? 0;
    } catch {
      // Listeners must never throw.
    }
  };
  // Two copies of the pin. One stays where the guard installed it, ahead of
  // every `exit` listener the hook source adds: a listener of its own that
  // throws skips the listeners after it, so only a pin ahead of it still
  // sets the code. The other must run last, or a listener the hook source
  // added since can reset the code, so it moves to the end on every path into
  // an exit the guard sees coming: finish, the stub leaving, and beforeExit.
  const pinLast = (): void => pin();
  const repin = (): void => {
    process.off("exit", pinLast);
    process.on("exit", pinLast);
  };

  // Set for the length of an emit, and reset once its listeners have run. The
  // reset is a tick queued before any listener runs, so it comes ahead of a
  // tick a listener queues: process.nextTick(() => process.exit(1)) from one
  // throws, is reported, and the hooks still decide. A microtask would run
  // only after every queued tick.
  const holdUnwind = (): void => {
    cannotUnwind = true;
    process.nextTick(() => {
      cannotUnwind = false;
    });
  };
  // The monitor event runs before every uncaughtException listener, including
  // one the hook source prepends, in normal and strict rejection modes alike.
  process.on("uncaughtExceptionMonitor", holdUnwind);
  // Before the decision, beforeExit means the shim's own await can never
  // settle: a throw here would only empty the loop again, so leave instead.
  // An emptied loop, such as an unsettled top-level await, then exits without
  // the stub or finish, so the pin moves to the end here too.
  process.prependListener("beforeExit", () => {
    holdUnwind();
    repin();
  });
  const onRejection = (reason: unknown): void => {
    void report(reason);
  };
  // Exit codes whose throw escaped to uncaughtException. The same exit again
  // means the hook source is looping on it: an uncaughtException listener that
  // exits again on the guard's own error, or a beforeExit listener ahead of
  // the guard's. Another throw would only come round again, so the stub leaves.
  const escaped = new Set<string>();
  process.on("uncaughtException", (error, origin) => {
    const key = exitKeyOf(error);
    if (key !== undefined) escaped.add(key);
    // Under --unhandled-rejections=strict a rejection is raised here first,
    // then emitted as one; report it there, once. If the hook source removed
    // that listener, this is the only sight of it.
    if (origin !== "unhandledRejection" || !process.listeners("unhandledRejection").includes(onRejection))
      void report(error);
  });
  process.on("unhandledRejection", onRejection);
  process.exit = function exitFromHookSource(code?: number | string | null): never {
    const error = new HookSourceExitError(code);
    try {
      options.onExit?.(code);
    } catch {
      // A listener must never change what the stub does.
    }
    if (!cannotUnwind && !finished && !escaped.has(exitKey(code))) throw error;
    reportNow(error, exitKey(code));
    repin();
    return exit(decided ?? 0);
  } as typeof process.exit;
  // `import { exit } from "node:process"` is a live binding set at startup.
  // claimProtocolStdout syncs it too, but only if it runs after this.
  syncBuiltinESMExports();
  process.prependListener("exit", () => {
    cannotUnwind = true;
  });
  process.on("exit", pin);
  process.on("exit", pinLast);

  return {
    write,
    report,
    decide(exitCode) {
      decided = exitCode;
    },
    finish(exitCode = decided ?? 0) {
      decided = exitCode;
      finished = true;
      // Last again, after any 'exit' listener the hook source added while it loaded.
      repin();
      // Forced with the code decided by then, which a stray failure after
      // finish may have raised: should the hook source's own `exit` listener
      // throw, the pins never run and only the code passed here stands.
      finishCommandShim(exitCode, (code) => exit(decided ?? code));
    },
    scope() {
      reported.clear();
      escaped.clear();
    },
  };
}

/**
 * Settles when `work` does, or after the release bound. The timer stays
 * referenced: with a stuck stream nothing else may keep the event loop alive,
 * and an unsettled top-level await would end the process with exit code 13.
 */
function bounded(work: Promise<void>): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    work.finally(() => clearTimeout(timer)),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, RELEASE_BOUND_MS);
    }),
  ]);
}

/**
 * A stderr tracer when `HOOKNOSTIC_DEBUG` is set to a non-empty value other
 * than `0`. Never throws: the shims set it up and trace before they decide, so
 * neither reading the flag (an environment that cannot be read is off), nor
 * building a message from what the hooks returned (a hook id that cannot be
 * printed), nor writing it (a hook source can replace `process.stderr.write`)
 * may fail the shim open over a block or a rewrite. The message is a
 * function, called inside that guard.
 */
export function debugTracer(env?: NodeJS.ProcessEnv): ((message: () => string) => void) | undefined {
  try {
    if (!debugEnabled(env)) return undefined;
  } catch {
    return undefined;
  }
  return (message) => {
    try {
      process.stderr.write(`hooknostic debug: ${message()}\n`);
    } catch {
      // A trace is never worth the outcome.
    }
  };
}

/**
 * Write a dispatch's handler errors to stderr, once the shim has decided and
 * replied. `after` is the native stderr the reply wrote, if any: a block
 * reason need not end in a newline, and concatenating onto it would corrupt
 * the machine-greppable "hooknostic HNxxx" prefix. Never rejects: a report
 * that cannot be formatted (a hook id that cannot be printed, a message past
 * the longest string) is reported as a defect instead, and the decision and
 * the reply stand.
 */
export async function writeHandlerErrors(
  guard: Pick<CommandShimGuard, "write" | "report">,
  result: HookResult,
  after?: string,
): Promise<void> {
  let text: string;
  try {
    const diagnostics = formatHandlerErrors(result);
    if (diagnostics === undefined) return;
    text = `${after !== undefined && !after.endsWith("\n") ? "\n" : ""}${diagnostics}\n`;
  } catch (error) {
    await guard.report(error);
    return;
  }
  await guard.write(text);
}

/** One line naming the native event, the portable event, and the tool it concerns. */
export function describeDecodedEvent(event: HookEvent): string {
  const tool = "tool" in event ? ` (${event.tool.kind} ${event.tool.nativeName})` : "";
  return `${event.harness.nativeEvent} -> ${event.event}${tool}`;
}

/** One line summarizing what a dispatch did. */
export function describeHookResult(result: HookResult): string {
  const effects = result.effects.map((applied) => `${applied.hookId}:${applied.effect.kind}`).join(", ");
  const terminated = result.terminatedBy === undefined ? "" : `, terminated by ${result.terminatedBy}`;
  const errors = `${result.errors.length} error${result.errors.length === 1 ? "" : "s"}`;
  return `effects [${effects}]${terminated}, ${errors}`;
}
