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
 * The longest the shim waits, from its first look, for the read to settle;
 * past it `turn.stop.lastMessage` is absent. In the captures the stop's
 * events were readable from about 100 ms after the payload's timestamp; the
 * slowest were 130 ms on Windows and 171 ms on Linux, four TUI stops run
 * beside other work. So 1 s is about six times the slowest, for a host under
 * heavier load than any capture had. The shim cannot
 * read `runtime.processAllowanceMs` (ADR-0039), so the bound is a constant
 * spent from that allowance, 5 s by default. No start of a Copilot hook
 * process has been measured under contention; ADR-0039 sized the allowance
 * from Codex 0.156.1, whose own clock spent 1.5 to 2 s per hook on start-up.
 *
 * The bound counts the waits between looks. A look is synchronous file I/O,
 * and time a stalled filesystem call takes is not interrupted: once a look
 * returns past the bound, no further one is made.
 */
export const STOP_TRANSCRIPT_WAIT_MS = 1_000;

/**
 * The most of the file one read takes: its last mebibyte. The rule reads the
 * stopping agent's last model step, which ends at the stop's `hook.start`, the
 * file's last line once settled; from the step's `assistant.turn_start`
 * through that line the captures held at most 3,918 bytes, with one-line
 * replies. A mebibyte leaves a reply, its reasoning and its usage record
 * several hundred thousand characters, and keeps a long session's log, which
 * only grows, from being read whole on every look. A step that begins before
 * the window yields no message.
 */
export const STOP_TRANSCRIPT_READ_CAP_BYTES = 1_048_576;

const NEWLINE = 0x0a;

/**
 * Read-only, and without waiting where the platform can say so: opening a FIFO
 * for reading waits for its writer unless the open is non-blocking. Windows
 * defines no such flag, and has no FIFO to open by path.
 */
const OPEN_FLAGS = constants.O_RDONLY | ((constants as { O_NONBLOCK?: number }).O_NONBLOCK ?? 0);

/** What a look at the file found: its size and modification time, and its text when it was read. */
export interface TranscriptTail {
  size: number;
  mtimeMs: number;
  text?: string;
}

/**
 * The file's last `capBytes` as text, from the start of a line, with its size
 * and modification time; or those two alone when both are what `known`, the
 * last look, saw. The log is appended to (in the captures, on Windows and on
 * Linux, every later read began with the earlier one's bytes), so an unchanged
 * size is an unchanged
 * file there; the modification time covers a file rewritten to the same size,
 * which no capture shows. Undefined when the path cannot be read as a regular
 * file.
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
 */
export function readTranscriptTail(
  path: string,
  capBytes: number,
  known?: { size: number; mtimeMs: number },
): TranscriptTail | undefined {
  let descriptor: number | undefined;
  try {
    descriptor = openSync(path, OPEN_FLAGS);
    const stat = fstatSync(descriptor);
    if (!stat.isFile()) return undefined;
    const { size, mtimeMs } = stat;
    if (known !== undefined && size === known.size && mtimeMs === known.mtimeMs) return { size, mtimeMs };
    const windowStart = Math.max(0, size - capBytes);
    const from = windowStart === 0 ? 0 : windowStart - 1;
    const buffer = Buffer.allocUnsafe(size - from);
    let filled = 0;
    while (filled < buffer.length) {
      const read = readSync(descriptor, buffer, filled, buffer.length - filled, from + filled);
      if (read === 0) break;
      filled += read;
    }
    let begin = 0;
    if (from > 0) {
      const newline = buffer.subarray(0, filled).indexOf(NEWLINE);
      begin = newline === -1 ? filled : newline + 1;
    }
    return { size, mtimeMs, text: buffer.toString("utf8", begin, filled) };
  } catch {
    return undefined;
  } finally {
    if (descriptor !== undefined) {
      try {
        closeSync(descriptor);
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
}

/** What waiting for a stop's transcript came to. */
export interface StopTranscriptRead {
  /** The text of the look that held the stop's own `hook.start`; absent when none did within the bound. */
  text?: string;
  /** How many times the file was looked at: one when the first look held the stop. */
  looks: number;
  /** How long the wait took, from the first look to the last. */
  waitedMs: number;
}

/**
 * The first read of `path` that holds this stop's own `hook.start`, looking
 * every `pollMs` for at most `waitMs` from the first look; no text when none
 * does in that time. A file that is missing, unreadable, empty or not yet
 * written to that point is looked at again, never taken as it stands. Never
 * throws.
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
  const startedAt = now();
  let known: TranscriptTail | undefined;
  for (let looks = 1; ; looks += 1) {
    const tail = readTranscriptTail(path, capBytes, known);
    known = tail;
    const waitedMs = now() - startedAt;
    if (tail?.text !== undefined && readCopilotStopTranscript(tail.text, payload).settled) {
      return { text: tail.text, looks, waitedMs };
    }
    const left = waitMs - waitedMs;
    if (left <= 0) return { looks, waitedMs };
    await sleep(Math.min(pollMs, left));
  }
}
