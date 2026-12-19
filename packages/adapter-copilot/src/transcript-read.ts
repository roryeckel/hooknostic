import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";

import { readCopilotStopTranscript } from "./transcript.js";

/**
 * How often the shim looks at the session event log while it waits for a
 * stop's own `hook.start`. Copilot wrote the file about 100 ms behind the
 * hook, on Windows and on Linux (1.0.101 to 1.0.129;
 * .capture/copilot/README.md, "Stop transcript"). A hook that read at once
 * did so from 47 ms after the payload's timestamp on Windows and from 19 ms
 * on Linux, where the process starts sooner, and no first read before 100 ms
 * held the stop's events on either. At 20 ms the wait ends within one
 * interval of the write, and a look that finds the file's size and
 * modification time unchanged reads nothing.
 */
export const STOP_TRANSCRIPT_POLL_MS = 20;

/**
 * The bound on the shim's wait for the read to settle: it starts no wait
 * once this long has passed since its first look, and then
 * `turn.stop.lastMessage` is absent. In the captures the stop's events were
 * readable from about 100 ms after the payload's timestamp; the slowest were
 * 130 ms on Windows and 171 ms on Linux, four TUI stops run beside other
 * work. So 1 s is about six times the slowest, for a host under heavier load
 * than any capture had. No start of a Copilot hook process has been measured
 * under contention.
 *
 * The bound is on the waits, not on the hook: a look under way when it
 * passes is finished, and is the last if it read the file; one that read
 * nothing, the file being as the look before saw it, is followed by one
 * last look, which reads it. A timer that fires late is not cut short. A
 * look is synchronous file I/O, and a filesystem call that stalls is not
 * interrupted.
 *
 * The build budgets it. The generated `agentStop` entry's `timeoutSec` adds
 * this constant to the hooks' budgets and `runtime.processAllowanceMs`, when
 * a reaching hook of the build's IR declares the field and the target's
 * range rates it (generate.ts; ADR-0027, ADR-0039), so the wait is not taken
 * from the allowance or from a handler. The shim waits only in such a build:
 * the generated entry hands it the same decision.
 */
export const STOP_TRANSCRIPT_WAIT_MS = 1_000;

/**
 * The native event of the one generated entry whose deadline budgets the
 * wait: the hint that entry passes its dispatcher as its first argument
 * (generate.ts). A PascalCase `Stop` payload is a `turn.stop` too, and no
 * generated entry is registered for `Stop`.
 */
export const STOP_TRANSCRIPT_NATIVE_EVENT = "agentStop";

/**
 * Whether one of `hooks`, the hooks that reach a target's stop, declares
 * `turn.stop.lastMessage`. A declaration is the request (ADR-0027 §7): the
 * shim reads the file for no other plugin, and the build budgets the wait for
 * no other. The build asks here of its IR's hooks and hands the shim its
 * answer; the shim asks again of the plugin it loaded, and reads only where
 * both said yes.
 */
export function declaresStopLastMessage(
  hooks: readonly { event: string; fields?: readonly string[] | undefined }[],
): boolean {
  return hooks.some((hook) => hook.event === "turn.stop" && (hook.fields ?? []).includes("turn.stop.lastMessage"));
}

/**
 * The most of the file one read takes: its last mebibyte. The rule reads the
 * stop's `hook.start`, the file's last line once settled, and the two events
 * its links lead to, the lines just before it: from the linked
 * `assistant.message` through the `hook.start` the captures held at most
 * 1,905 bytes with the loopback model's one-line replies, and 29,024 with a
 * real model's replies of about 2,500 characters and their reasoning. A mebibyte leaves a reply, its reasoning and its
 * usage record several hundred thousand characters, and keeps a long
 * session's log, which only grows, from being read whole on every look. A
 * linked event that lies before the window yields no message.
 */
export const STOP_TRANSCRIPT_READ_CAP_BYTES = 1_048_576;

const NEWLINE = 0x0a;

/**
 * Read-only, and without waiting where the platform can say so: opening a FIFO
 * for reading waits for its writer unless the open is non-blocking. Windows
 * defines no such flag, and has no FIFO to open by path.
 */
const OPEN_FLAGS = constants.O_RDONLY | ((constants as { O_NONBLOCK?: number }).O_NONBLOCK ?? 0);

/**
 * Bytes are text only when they are UTF-8. `Buffer.toString` puts U+FFFD in
 * place of a byte that is not, and a message altered so would be handed on as
 * what the model said. A byte order mark stays where it is, as it did.
 */
const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** The file calls a look makes. A test's own, to stage what the platform answers. */
export interface TranscriptIo {
  openSync: (path: string, flags: number) => number;
  fstatSync: (descriptor: number) => { isFile(): boolean; size: number; mtimeMs: number };
  readSync: (descriptor: number, buffer: Buffer, offset: number, length: number, position: number) => number;
  closeSync: (descriptor: number) => void;
}

/** Node's own, each looked up when it is called, as a direct call of the import is. */
const NODE_IO: TranscriptIo = {
  openSync: (path, flags) => openSync(path, flags),
  fstatSync: (descriptor) => fstatSync(descriptor),
  readSync: (descriptor, buffer, offset, length, position) => readSync(descriptor, buffer, offset, length, position),
  closeSync: (descriptor) => closeSync(descriptor),
};

/** What a look at the file found. */
export interface TranscriptTail {
  size: number;
  mtimeMs: number;
  /**
   * The text read. Absent when nothing was read, the file being as the last
   * look saw it; when the bytes read are not UTF-8; and when the read is not
   * known to be the file as it stood: it ended short of the size it was
   * told, or the file was cut shorter or rewritten while it was read.
   */
  text?: string;
  /**
   * Whether a later look that finds this size and modification time may skip
   * its read. Not after a look that handed on no text for any reason but the
   * file being as the last look saw it: that look read nothing it can stand
   * for.
   */
  reusable: boolean;
}

/**
 * The file's last `capBytes` as text, from the start of a line, with its size
 * and modification time; or those two alone when both are what `known`, an
 * earlier look, saw. The log is appended to (in the captures, on Windows and on
 * Linux, every later read began with the earlier one's bytes), so an unchanged
 * size is an unchanged file there; the modification time covers a file
 * rewritten to the same size, which no capture shows. Undefined when the path
 * cannot be read as a regular file.
 *
 * The path is opened once, and the descriptor is what is judged and read: no
 * check of the name comes first, so nothing can change between a check and the
 * open.
 *
 * A window that starts inside the file starts inside a line, and perhaps
 * inside a character. One byte before the window is read too, and everything
 * through the first newline is dropped: a line that begins exactly at the
 * window survives whole, and decoding starts after a newline byte, which no
 * multi-byte UTF-8 sequence contains.
 *
 * What is handed on is the file as it stood, or nothing. The size is asked,
 * the bytes are read, in as many reads as the platform takes to give them,
 * and the size and modification time are asked again. A read that reaches
 * the end of the file before the size it was told hands on no text; nor does
 * one after which the file is smaller, or the same size with another
 * modification time (cut shorter, or rewritten, while it was read): the
 * bytes may be part one file and part another, and a rule applied to them
 * could settle on a log that never was. Neither is `reusable`, so the next
 * look reads again. A file that only grew is accepted: the log is appended
 * to, and the bytes read are the start of what is there now. None of this is
 * a captured case; a rewrite that leaves the size and the modification time
 * as they were is not seen.
 */
export function readTranscriptTail(
  path: string,
  capBytes: number,
  known?: { size: number; mtimeMs: number },
  io: TranscriptIo = NODE_IO,
): TranscriptTail | undefined {
  let descriptor: number | undefined;
  try {
    descriptor = io.openSync(path, OPEN_FLAGS);
    const stat = io.fstatSync(descriptor);
    if (!stat.isFile()) return undefined;
    const { size, mtimeMs } = stat;
    if (known !== undefined && size === known.size && mtimeMs === known.mtimeMs) {
      return { size, mtimeMs, reusable: true };
    }
    const windowStart = Math.max(0, size - capBytes);
    const from = windowStart === 0 ? 0 : windowStart - 1;
    const buffer = Buffer.allocUnsafe(size - from);
    let filled = 0;
    while (filled < buffer.length) {
      const read = io.readSync(descriptor, buffer, filled, buffer.length - filled, from + filled);
      if (read === 0) break;
      filled += read;
    }
    if (filled !== buffer.length) return { size, mtimeMs, reusable: false };
    const after = io.fstatSync(descriptor);
    if (after.size < size || (after.size === size && after.mtimeMs !== mtimeMs)) {
      return { size, mtimeMs, reusable: false };
    }
    let begin = 0;
    // Whenever the window starts inside the file, and so also when it starts
    // at its second byte, where `from` is the first.
    if (windowStart > 0) {
      const newline = buffer.subarray(0, filled).indexOf(NEWLINE);
      begin = newline === -1 ? filled : newline + 1;
    }
    let text: string;
    try {
      text = UTF8.decode(buffer.subarray(begin, filled));
    } catch {
      return { size, mtimeMs, reusable: false };
    }
    return { size, mtimeMs, text, reusable: true };
  } catch {
    return undefined;
  } finally {
    if (descriptor !== undefined) {
      try {
        io.closeSync(descriptor);
      } catch {
        // Nothing to do about a descriptor that will not close.
      }
    }
  }
}

export interface StopTranscriptWait {
  pollMs?: number;
  waitMs?: number;
  capBytes?: number;
  /** The clock the bound is measured on, in milliseconds. A test's own, to make a wait deterministic. */
  now?: () => number;
  /** The wait between two looks. A test's own, beside `now`. */
  sleep?: (ms: number) => Promise<void>;
  /** One look at the file. A test's own, to stage what a look finds or how long it takes. */
  read?: typeof readTranscriptTail;
  /** Whether a read holds the stop: the rule's answer. A test's own, to make judging a read take time on its clock. */
  holds?: (text: string, payload: unknown) => boolean;
}

/** What waiting for a stop's transcript came to. */
export interface StopTranscriptRead {
  /** The text of the look that held the stop's own `hook.start`; absent when none did within the bound. */
  text?: string;
  /** How many times the file was looked at: one when the first look held the stop. */
  looks: number;
  /** How long it took, from the start of the first look to the end of the last, judging it included. */
  waitedMs: number;
}

/**
 * The first read of `path` that holds this stop's own `hook.start`, looking
 * every `pollMs`; no text when none does by the bound. A file that is
 * missing, unreadable, empty or not yet written to that point is looked at
 * again, never taken as it stands. Never throws.
 *
 * The bound, `waitMs` from the first look, is on the waits. The clock is
 * read after each look, once the read has been judged, and no wait starts at
 * or past the bound: a wait is cut to what the bound leaves. The look made
 * once the bound has passed is the last, and it reads the file whatever an
 * earlier look saw of its size and time, so a file replaced by one of the
 * same size on a filesystem that stamps coarsely is still read once. A look
 * that began before the bound and ended past it is the last too, unless it
 * skipped its read. So the time taken is the bound, plus what the looks
 * under way and after it take, plus how late a timer fires.
 *
 * The decoder applies the rule to the text returned, so what this hands on is
 * a read, not a message.
 */
export async function readSettledStopTranscript(
  path: string,
  payload: unknown,
  options: StopTranscriptWait = {},
): Promise<StopTranscriptRead> {
  const pollMs = options.pollMs ?? STOP_TRANSCRIPT_POLL_MS;
  const waitMs = options.waitMs ?? STOP_TRANSCRIPT_WAIT_MS;
  const capBytes = options.capBytes ?? STOP_TRANSCRIPT_READ_CAP_BYTES;
  const now = options.now ?? (() => performance.now());
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const read = options.read ?? readTranscriptTail;
  const holds = options.holds ?? ((text: string, from: unknown) => readCopilotStopTranscript(text, from).settled);
  const startedAt = now();
  let known: { size: number; mtimeMs: number } | undefined;
  for (let looks = 1; ; looks += 1) {
    const last = now() - startedAt >= waitMs;
    const tail = read(path, capBytes, last ? undefined : known);
    const text = tail?.text;
    const settled = text !== undefined && holds(text, payload);
    const waitedMs = now() - startedAt;
    if (settled) return { text, looks, waitedMs };
    if (last) return { looks, waitedMs };
    const skipped = tail !== undefined && text === undefined && tail.reusable;
    if (waitedMs >= waitMs && !skipped) return { looks, waitedMs };
    known = tail?.reusable === true ? { size: tail.size, mtimeMs: tail.mtimeMs } : undefined;
    if (waitedMs < waitMs) await sleep(Math.min(pollMs, waitMs - waitedMs));
  }
}
