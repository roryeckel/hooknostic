import { execFileSync, spawnSync } from "node:child_process";
import {
  appendFileSync,
  closeSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readSync,
  rmSync,
  statSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import {
  declaresStopLastMessage,
  readSettledStopTranscript,
  readTranscriptTail,
  STOP_TRANSCRIPT_POLL_MS,
  STOP_TRANSCRIPT_READ_CAP_BYTES,
  STOP_TRANSCRIPT_WAIT_MS,
  type TranscriptIo,
  type TranscriptTail,
} from "./transcript-read.js";

const REPO = resolve(import.meta.dirname, "../../..");

// Constructed logs, as in transcript.test.ts: the captured event shapes,
// reduced to what the rule reads.
const STAMP = 1_797_640_079_391;
const PAYLOAD = { sessionId: "session", timestamp: STAMP };
const event = (type: string, data: Record<string, unknown> = {}, links: Record<string, unknown> = {}) =>
  JSON.stringify({ type, data, ...links });
/** The file as a hook that reads at once finds it: it ends at the final step's turn start. */
const EARLY = [
  event("user.message", { content: "go" }),
  event("assistant.turn_start", { turnId: "0" }),
  event("assistant.message", { content: "preamble" }),
  event("assistant.turn_end", { turnId: "0" }),
  event("assistant.turn_start", { turnId: "1" }),
]
  .map((line) => `${line}\n`)
  .join("");
/**
 * The batch Copilot writes about 100 ms later: the final message, the turn
 * end and this stop's hook.start, each linked to the one before it.
 */
const BATCH = [
  event("assistant.message", { content: "final", turnId: "1" }, { id: "message-1" }),
  event("assistant.turn_end", { turnId: "1" }, { id: "end-1", parentId: "message-1" }),
  event(
    "hook.start",
    { hookInvocationId: "invocation-1", hookType: "agentStop", input: { sessionId: "session", timestamp: STAMP } },
    { id: "stop-1", parentId: "end-1" },
  ),
]
  .map((line) => `${line}\n`)
  .join("");
/** As long as BATCH, and no stop: what a file replaced by one of the same size held before. */
const FILLER = `${event("session.info", { pad: "" }).replace('""', `"${"x".repeat(BATCH.length - event("session.info", { pad: "" }).length - 1)}"`)}\n`;

const cleanup: string[] = [];
afterEach(() => {
  for (const dir of cleanup.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "hooknostic-copilot-transcript-"));
  cleanup.push(dir);
  return dir;
}

/**
 * A clock of the test's own, for the reader's `now` and `sleep`: a sleep moves
 * the time on and runs whatever was due by then, so what the file holds at
 * each look is decided here, not by the host's timers. The files are real.
 */
function clock(
  due: { at: number; run: () => void }[] = [],
  /** How long a sleep of `asked` takes: a timer that fires late takes longer than it was asked. */
  slept: (asked: number) => number = (asked) => asked,
) {
  let time = 0;
  const pending = [...due].sort((a, b) => a.at - b.at);
  const sleeps: number[] = [];
  /** Move the time on, as a look that takes that long does, and run whatever was due by then. */
  const pass = (ms: number) => {
    time += ms;
    while (pending.length > 0 && pending[0]!.at <= time) pending.shift()!.run();
  };
  return {
    sleeps,
    pass,
    options: {
      now: () => time,
      sleep: (ms: number) => {
        sleeps.push(ms);
        pass(slept(ms));
        return Promise.resolve();
      },
    },
  };
}

/** The reader's own look, with what each was told of the look before it. */
function watched(before: (look: number) => void = () => {}) {
  const known: ({ size: number; mtimeMs: number } | undefined)[] = [];
  const tails: (TranscriptTail | undefined)[] = [];
  const read: typeof readTranscriptTail = (path, capBytes, seen) => {
    known.push(seen);
    before(known.length);
    const tail = readTranscriptTail(path, capBytes, seen);
    tails.push(tail);
    return tail;
  };
  return { known, tails, read };
}

/** The file calls as the platform makes them, with `over` in place of some. */
const io = (over: Partial<TranscriptIo>): TranscriptIo => ({ openSync, fstatSync, readSync, closeSync, ...over });

describe("the stop transcript's constants", () => {
  it("polls well inside the lag it waits out, and waits well past it", () => {
    // The captures: readable from about 100 ms after the stamp, 171 ms at the slowest;
    // read at once from 47 ms on Windows and from 19 ms on Linux.
    expect(STOP_TRANSCRIPT_POLL_MS).toBeLessThanOrEqual(25);
    expect(STOP_TRANSCRIPT_WAIT_MS).toBe(1_000);
    expect(STOP_TRANSCRIPT_READ_CAP_BYTES).toBe(1_048_576);
  });
});

describe("readTranscriptTail", () => {
  it("reads a file under the cap whole", () => {
    const path = join(scratch(), "events.jsonl");
    writeFileSync(path, EARLY + BATCH);
    expect(readTranscriptTail(path, 1_048_576)).toEqual({
      size: (EARLY + BATCH).length,
      mtimeMs: statSync(path).mtimeMs,
      text: EARLY + BATCH,
      reusable: true,
    });
  });

  it("reads only the tail of a longer file, from the start of a line", () => {
    const path = join(scratch(), "events.jsonl");
    const lines = Array.from({ length: 200 }, (_, index) => event("filler", { index, pad: "x".repeat(40) }));
    const text = `${lines.join("\n")}\n`;
    writeFileSync(path, text);
    const tail = readTranscriptTail(path, 1_000);
    expect(tail?.size).toBe(text.length);
    // Whole lines only, the file's last ones, within the cap.
    expect(tail!.text!.length).toBeLessThanOrEqual(1_000);
    // At most the one line the window began inside is dropped (the longest is two digits longer).
    expect(tail!.text!.length).toBeGreaterThanOrEqual(1_000 - lines[0]!.length - 3);
    expect(text.endsWith(tail!.text!)).toBe(true);
    for (const kept of tail!.text!.split("\n").filter(Boolean)) expect(() => JSON.parse(kept)).not.toThrow();
  });

  it("keeps a line that begins exactly where the window does", () => {
    const path = join(scratch(), "events.jsonl");
    const last = `${event("last", { pad: "y".repeat(30) })}\n`;
    writeFileSync(path, `${event("first")}\n${last}`);
    expect(readTranscriptTail(path, last.length)?.text).toBe(last);
    // One byte less and the window starts inside that line: nothing whole is left.
    expect(readTranscriptTail(path, last.length - 1)?.text).toBe("");
  });

  it("drops the line the window begins inside when the window starts at the file's second byte", () => {
    // A file one byte longer than the cap: the window starts at byte 1, and the
    // byte read before it is the file's first. The first line begins before
    // the window, so it is dropped like any other, not kept with the whole file.
    const path = join(scratch(), "events.jsonl");
    const first = `${event("first")}\n`;
    const rest = `${event("second", { pad: "y".repeat(30) })}\n${event("last")}\n`;
    writeFileSync(path, first + rest);
    const size = (first + rest).length;
    expect(readTranscriptTail(path, size - 1)?.text).toBe(rest);
    // The cap itself, and one more, read the file whole.
    expect(readTranscriptTail(path, size)?.text).toBe(first + rest);
    expect(readTranscriptTail(path, size + 1)?.text).toBe(first + rest);
    // A line that begins at byte 1, after a newline at byte 0, begins where the window does: kept.
    writeFileSync(path, `\n${rest}`);
    expect(readTranscriptTail(path, rest.length)?.text).toBe(rest);
  });

  it("starts after a newline, never inside a multi-byte character", () => {
    const path = join(scratch(), "events.jsonl");
    const wide = `${event("wide", { content: "é".repeat(64) })}\n`;
    const last = `${event("last", { content: "naïve — ✓" })}\n`;
    writeFileSync(path, wide + last);
    // Every window start inside the wide line, on either byte of its two-byte characters.
    const lastBytes = Buffer.byteLength(last);
    for (let extra = 1; extra <= 40; extra += 1) {
      expect(readTranscriptTail(path, lastBytes + extra)?.text, `window ${extra} bytes into the line before`).toBe(
        last,
      );
    }
  });

  it("reads nothing again while the file's size and modification time are the ones it last saw", () => {
    const path = join(scratch(), "events.jsonl");
    writeFileSync(path, EARLY);
    const first = readTranscriptTail(path, 1_048_576);
    expect(first).toMatchObject({ size: EARLY.length, text: EARLY });
    expect(readTranscriptTail(path, 1_048_576, first)).toEqual({
      size: first!.size,
      mtimeMs: first!.mtimeMs,
      reusable: true,
    });
    appendFileSync(path, BATCH);
    expect(readTranscriptTail(path, 1_048_576, first)).toMatchObject({
      size: (EARLY + BATCH).length,
      text: EARLY + BATCH,
    });
  });

  it("reads a file rewritten to the size it last saw", () => {
    // Not a captured case: the log is appended to. A rewrite to the same size
    // (a compaction, say) would otherwise never be read again.
    const path = join(scratch(), "events.jsonl");
    writeFileSync(path, EARLY);
    const first = readTranscriptTail(path, 1_048_576);
    const rewritten = EARLY.replace("preamble", "PREAMBLE");
    expect(rewritten).not.toBe(EARLY);
    expect(rewritten.length).toBe(EARLY.length);
    writeFileSync(path, rewritten);
    // The write's own time, set here so the test does not rest on how finely
    // the filesystem stamps two writes a moment apart.
    const later = new Date(first!.mtimeMs + 5_000);
    utimesSync(path, later, later);
    const second = readTranscriptTail(path, 1_048_576, first);
    expect(second?.size).toBe(first!.size);
    expect(second?.mtimeMs).not.toBe(first!.mtimeMs);
    expect(second?.text).toBe(rewritten);
    // And it is the pair that is compared: the same time with another size is read too.
    expect(readTranscriptTail(path, 1_048_576, { size: first!.size + 1, mtimeMs: second!.mtimeMs })?.text).toBe(
      rewritten,
    );
  });

  it("hands on no text for bytes that are not UTF-8, and does not let the look stand for the file", () => {
    // Buffer.toString would put U+FFFD where the byte is, and the message would be handed on altered.
    const path = join(scratch(), "events.jsonl");
    const line = Buffer.from(`${event("assistant.message", { content: "café" })}\n`, "utf8");
    const at = line.indexOf(0xc3);
    expect(at).toBeGreaterThan(0);
    // The two-byte character cut to its first byte, and a byte no UTF-8 text holds.
    for (const bytes of [
      Buffer.concat([line.subarray(0, at + 1), line.subarray(at + 2)]),
      Buffer.from([0x7b, 0xff, 0x7d, 0x0a]),
    ]) {
      writeFileSync(path, Buffer.concat([Buffer.from(EARLY), bytes]));
      expect(bytes.toString("utf8")).toContain("\ufffd");
      const tail = readTranscriptTail(path, 1_048_576);
      expect(tail).toEqual({ size: EARLY.length + bytes.length, mtimeMs: statSync(path).mtimeMs, reusable: false });
    }
    // The control: the same line whole is text, and a byte order mark stays as it was read.
    writeFileSync(path, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), line]));
    expect(readTranscriptTail(path, 1_048_576)).toMatchObject({
      text: `\ufeff${line.toString("utf8")}`,
      reusable: true,
    });
  });

  it("hands on nothing from a read that ended short of the file's size, whole file or window", () => {
    // The size is asked and the bytes read after: a file cut shorter between
    // the two ends the read early. What was read is part of a file that is no
    // longer there, so none of it is handed on, and the next look reads again.
    const path = join(scratch(), "events.jsonl");
    writeFileSync(path, EARLY);
    const mtimeMs = statSync(path).mtimeMs;
    const longer = io({
      fstatSync: (descriptor) => {
        const stat = fstatSync(descriptor);
        return { isFile: () => stat.isFile(), size: stat.size + 500, mtimeMs: stat.mtimeMs };
      },
    });
    expect(readTranscriptTail(path, 1_048_576, undefined, longer)).toEqual({
      size: EARLY.length + 500,
      mtimeMs,
      reusable: false,
    });
    // In a window: a cap smaller than the file, so the read starts inside it.
    const cap = 120;
    expect(cap).toBeLessThan(EARLY.length);
    /** The first `most` bytes asked for, and then the file's end. */
    const endsAfter = (most: number): TranscriptIo["readSync"] => {
      let given = 0;
      return (descriptor, buffer, offset, length, position) => {
        const read = readSync(descriptor, buffer, offset, Math.min(length, most - given), position);
        given += read;
        return read;
      };
    };
    const whole = readTranscriptTail(path, cap, undefined, io({}));
    expect(whole).toMatchObject({ size: EARLY.length, reusable: true });
    expect(whole!.text!.length).toBeGreaterThan(0);
    expect(whole!.text!.length).toBeLessThan(cap);
    expect(EARLY.endsWith(whole!.text!)).toBe(true);
    // Cut short after its first whole line, inside the next, and before any byte.
    const firstLine = cap + 1 - whole!.text!.length;
    for (const most of [cap, firstLine + 1, firstLine, 10, 0]) {
      expect(readTranscriptTail(path, cap, undefined, io({ readSync: endsAfter(most) })), `${most} bytes`).toEqual({
        size: EARLY.length,
        mtimeMs,
        reusable: false,
      });
    }
    // The control: one byte more is the window whole.
    expect(readTranscriptTail(path, cap, undefined, io({ readSync: endsAfter(cap + 1) }))).toEqual(whole);
  });

  it("puts together a read the platform hands over in parts", () => {
    // readSync may give fewer bytes than it was asked for without being at
    // the file's end: only a read of no bytes is the end.
    const path = join(scratch(), "events.jsonl");
    writeFileSync(path, EARLY + BATCH);
    const asked: number[] = [];
    const inParts: TranscriptIo["readSync"] = (descriptor, buffer, offset, length, position) => {
      asked.push(length);
      return readSync(descriptor, buffer, offset, Math.min(length, 7), position);
    };
    const size = (EARLY + BATCH).length;
    expect(readTranscriptTail(path, 1_048_576, undefined, io({ readSync: inParts }))).toEqual({
      size,
      mtimeMs: statSync(path).mtimeMs,
      text: EARLY + BATCH,
      reusable: true,
    });
    expect(asked).toHaveLength(Math.ceil(size / 7));
    // And in a window, where the bytes before its first newline are dropped.
    const cap = BATCH.length + 30;
    expect(cap).toBeLessThan(size);
    asked.length = 0;
    expect(readTranscriptTail(path, cap, undefined, io({ readSync: inParts }))).toMatchObject({
      text: BATCH,
      reusable: true,
    });
    expect(asked).toHaveLength(Math.ceil((cap + 1) / 7));
  });

  it("hands on nothing from a file cut shorter or rewritten while it was read, and accepts one that grew", () => {
    // Not captured cases: the log is appended to. The size and time are asked
    // again once the bytes are read, on the same descriptor.
    const path = join(scratch(), "events.jsonl");
    /** The platform's read, and then `change` made to the file before the reader asks again. */
    const during = (change: () => void) =>
      io({
        readSync: (descriptor, buffer, offset, length, position) => {
          const read = readSync(descriptor, buffer, offset, length, position);
          change();
          return read;
        },
      });
    const fresh = () => {
      writeFileSync(path, EARLY + BATCH);
      const stamp = new Date(1_797_640_079_000);
      utimesSync(path, stamp, stamp);
      return { size: (EARLY + BATCH).length, mtimeMs: stamp.getTime() };
    };
    const later = new Date(1_797_640_085_000);
    // Cut shorter after the bytes were read: they are a file that is gone.
    let before = fresh();
    expect(
      readTranscriptTail(
        path,
        1_048_576,
        undefined,
        during(() => truncateSync(path, EARLY.length)),
      ),
    ).toEqual({
      ...before,
      reusable: false,
    });
    // Rewritten to the same size, with another time.
    before = fresh();
    const rewrite = () => {
      writeFileSync(path, (EARLY + BATCH).replace("final", "FINAL"));
      utimesSync(path, later, later);
    };
    expect(readTranscriptTail(path, 1_048_576, undefined, during(rewrite))).toEqual({ ...before, reusable: false });
    // Appended to: the bytes read are the start of what is there now, and are handed on.
    before = fresh();
    expect(
      readTranscriptTail(
        path,
        1_048_576,
        undefined,
        during(() => appendFileSync(path, FILLER)),
      ),
    ).toEqual({
      ...before,
      text: EARLY + BATCH,
      reusable: true,
    });
    expect(statSync(path).size).toBe(before.size + FILLER.length);
    // Grown and stamped anew is growth still; the time alone decides only at the same size.
    before = fresh();
    const grow = () => {
      appendFileSync(path, FILLER);
      utimesSync(path, later, later);
    };
    expect(readTranscriptTail(path, 1_048_576, undefined, during(grow))?.text).toBe(EARLY + BATCH);
    // The control: nothing changed.
    before = fresh();
    expect(
      readTranscriptTail(
        path,
        1_048_576,
        undefined,
        during(() => {}),
      ),
    ).toEqual({
      ...before,
      text: EARLY + BATCH,
      reusable: true,
    });
  });

  it("gives nothing for a path that is missing or not a regular file", () => {
    const dir = scratch();
    expect(readTranscriptTail(join(dir, "missing.jsonl"), 1_000)).toBeUndefined();
    mkdirSync(join(dir, "folder"));
    expect(readTranscriptTail(join(dir, "folder"), 1_000)).toBeUndefined();
    expect(readTranscriptTail("", 1_000)).toBeUndefined();
  });

  // Windows has no FIFO to open by path, and defines no O_NONBLOCK.
  it.skipIf(process.platform === "win32")("does not wait on a FIFO, and reads nothing from it", () => {
    const fifo = join(scratch(), "events.jsonl");
    execFileSync("mkfifo", [fifo]);
    // In a process of its own: an open that waits for the FIFO's writer shows
    // here as a timeout, where in this process it would hang the test worker.
    const hook = pathToFileURL(join(REPO, "scripts/ts-resolve-hook.mjs")).href;
    const reader = pathToFileURL(join(import.meta.dirname, "transcript-read.ts")).href;
    const code = [
      `import { register } from "node:module";`,
      `register(${JSON.stringify(hook)});`,
      `const { readTranscriptTail } = await import(${JSON.stringify(reader)});`,
      `process.stdout.write(JSON.stringify({ tail: readTranscriptTail(process.argv[1], 1000) ?? null }));`,
    ].join("\n");
    const child = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", code, fifo], {
      encoding: "utf8",
      timeout: 15_000,
    });
    expect(child.error, "the read waited for the FIFO's writer").toBeUndefined();
    expect(child.status, child.stderr).toBe(0);
    // Opened without waiting, and then refused: a FIFO is not a regular file.
    expect(JSON.parse(child.stdout)).toEqual({ tail: null });
  });
});

// The waits below run on the test's own clock: what is asserted is how many
// times the reader looked and how long it waited by that clock, exactly.
describe("readSettledStopTranscript", () => {
  it("returns a read that already holds the stop, on its first look", async () => {
    const path = join(scratch(), "events.jsonl");
    writeFileSync(path, EARLY + BATCH);
    const { sleeps, options } = clock();
    expect(await readSettledStopTranscript(path, PAYLOAD, options)).toEqual({
      text: EARLY + BATCH,
      looks: 1,
      waitedMs: 0,
    });
    expect(sleeps).toEqual([]);
  });

  it("waits for the batch that brings the stop's own events, and never takes the file as it stands", async () => {
    const path = join(scratch(), "events.jsonl");
    writeFileSync(path, EARLY);
    // The batch lands 150 ms after the first look: the look after it is the ninth, at 160 ms.
    const { sleeps, options } = clock([{ at: 150, run: () => appendFileSync(path, BATCH) }]);
    expect(await readSettledStopTranscript(path, PAYLOAD, options)).toEqual({
      text: EARLY + BATCH,
      looks: 9,
      waitedMs: 160,
    });
    expect(sleeps).toEqual(Array.from({ length: 8 }, () => STOP_TRANSCRIPT_POLL_MS));
  });

  it("waits for a file that does not exist yet, and one that is still empty", async () => {
    const path = join(scratch(), "events.jsonl");
    const { options } = clock([
      { at: 60, run: () => writeFileSync(path, "") },
      { at: 120, run: () => appendFileSync(path, EARLY + BATCH) },
    ]);
    expect(await readSettledStopTranscript(path, PAYLOAD, options)).toEqual({
      text: EARLY + BATCH,
      looks: 7,
      waitedMs: 120,
    });
  });

  it("gives up at the bound on a file that never holds the stop, or never exists", async () => {
    const dir = scratch();
    const path = join(dir, "events.jsonl");
    writeFileSync(path, EARLY);
    for (const [name, target] of [
      ["never settles", path],
      ["missing", join(dir, "missing.jsonl")],
    ] as const) {
      const { sleeps, options } = clock();
      // A look at the start and one after each wait, the last of them at the bound itself.
      expect(await readSettledStopTranscript(target, PAYLOAD, options), name).toEqual({
        looks: 1 + STOP_TRANSCRIPT_WAIT_MS / STOP_TRANSCRIPT_POLL_MS,
        waitedMs: STOP_TRANSCRIPT_WAIT_MS,
      });
      expect(sleeps.length, name).toBe(STOP_TRANSCRIPT_WAIT_MS / STOP_TRANSCRIPT_POLL_MS);
    }
  });

  it("holds a batch that lands at the bound, and none that lands after it", async () => {
    const path = join(scratch(), "events.jsonl");
    writeFileSync(path, EARLY);
    const atBound = clock([{ at: STOP_TRANSCRIPT_WAIT_MS, run: () => appendFileSync(path, BATCH) }]);
    expect(await readSettledStopTranscript(path, PAYLOAD, atBound.options)).toMatchObject({
      text: EARLY + BATCH,
      waitedMs: STOP_TRANSCRIPT_WAIT_MS,
    });
    writeFileSync(path, EARLY);
    const after = clock([{ at: STOP_TRANSCRIPT_WAIT_MS + 1, run: () => appendFileSync(path, BATCH) }]);
    expect(await readSettledStopTranscript(path, PAYLOAD, after.options)).not.toHaveProperty("text");
  });

  it("counts the bound on the clock, not in looks, when its timers fire late", async () => {
    const path = join(scratch(), "events.jsonl");
    writeFileSync(path, EARLY);
    // Every 20 ms wait takes 50: a look every 50 ms, the last of them at the bound.
    const slow = clock([], () => 50);
    expect(await readSettledStopTranscript(path, PAYLOAD, slow.options)).toEqual({ looks: 21, waitedMs: 1_000 });
    expect(slow.sleeps).toEqual(Array.from({ length: 20 }, () => STOP_TRANSCRIPT_POLL_MS));
    // A wait that carries the clock past the bound: the look after it is the last, and nothing is waited for after.
    const late = clock([{ at: 1_100, run: () => appendFileSync(path, BATCH) }], () => 300);
    expect(await readSettledStopTranscript(path, PAYLOAD, late.options)).toEqual({
      text: EARLY + BATCH,
      looks: 5,
      waitedMs: 1_200,
    });
    expect(late.sleeps).toEqual([20, 20, 20, 20]);
  });

  it("reads the clock after a look is judged, and starts no wait once the bound has passed", async () => {
    const path = join(scratch(), "events.jsonl");
    writeFileSync(path, EARLY);
    // Judging the first read takes 990 ms on the clock: 10 ms are left to wait, not 20.
    const slow = clock();
    let judgements = 0;
    const judged = await readSettledStopTranscript(path, PAYLOAD, {
      ...slow.options,
      holds: () => {
        if ((judgements += 1) === 1) slow.pass(990);
        return false;
      },
    });
    expect(judged).toEqual({ looks: 2, waitedMs: 1_000 });
    expect(slow.sleeps).toEqual([10]);
    // Judging it takes longer than the bound: that look was the last, with no wait after it.
    const over = clock();
    const once = await readSettledStopTranscript(path, PAYLOAD, {
      ...over.options,
      holds: () => (over.pass(1_200), false),
    });
    expect(once).toEqual({ looks: 1, waitedMs: 1_200 });
    expect(over.sleeps).toEqual([]);
    // And a look that holds the stop is returned however long judging it took.
    writeFileSync(path, EARLY + BATCH);
    const held = clock();
    expect(
      await readSettledStopTranscript(path, PAYLOAD, { ...held.options, holds: () => (held.pass(1_500), true) }),
    ).toEqual({ text: EARLY + BATCH, looks: 1, waitedMs: 1_500 });
  });

  it("makes a look that ends past the bound its last, unless that look skipped its read", async () => {
    const path = join(scratch(), "events.jsonl");
    // Every look takes 400 ms, as on a filesystem that stalls: the third begins at 840 ms and ends at 1,240.
    writeFileSync(path, EARLY);
    const changing = clock([{ at: 830, run: () => appendFileSync(path, FILLER) }]);
    const read = watched(() => changing.pass(400));
    expect(await readSettledStopTranscript(path, PAYLOAD, { ...changing.options, read: read.read })).toEqual({
      looks: 3,
      waitedMs: 1_240,
    });
    // It read the file, changed since the look before: nothing is looked at after.
    expect(read.tails.map((tail) => tail?.text !== undefined)).toEqual([true, false, true]);
    expect(changing.sleeps).toEqual([20, 20]);
    // The same looks on a file that never changes: the third skipped its read,
    // so one more is made, which reads the file whatever the third saw.
    writeFileSync(path, EARLY);
    const still = clock();
    const skipping = watched(() => still.pass(400));
    expect(await readSettledStopTranscript(path, PAYLOAD, { ...still.options, read: skipping.read })).toEqual({
      looks: 4,
      waitedMs: 1_640,
    });
    expect(skipping.tails.map((tail) => tail?.text !== undefined)).toEqual([true, false, false, true]);
    expect(skipping.known.map((seen) => seen !== undefined)).toEqual([false, true, true, false]);
    expect(still.sleeps).toEqual([20, 20]);
  });

  it("reads the file at its last look whatever its size and time, and so a file replaced by one of the same size", async () => {
    // Not a captured case: the log is appended to. On a filesystem that stamps
    // coarsely, a file replaced by one of the same size inside one tick looks
    // unchanged to every look that compares; the last one does not compare.
    const path = join(scratch(), "events.jsonl");
    const stamp = new Date(1_797_640_079_000);
    expect(FILLER.length).toBe(BATCH.length);
    writeFileSync(path, EARLY + FILLER);
    utimesSync(path, stamp, stamp);
    const replaced = clock([
      {
        at: 500,
        run: () => {
          writeFileSync(path, EARLY + BATCH);
          utimesSync(path, stamp, stamp);
        },
      },
    ]);
    const read = watched();
    expect(await readSettledStopTranscript(path, PAYLOAD, { ...replaced.options, read: read.read })).toEqual({
      text: EARLY + BATCH,
      looks: 1 + STOP_TRANSCRIPT_WAIT_MS / STOP_TRANSCRIPT_POLL_MS,
      waitedMs: STOP_TRANSCRIPT_WAIT_MS,
    });
    // Every look but the first and the last was told what the one before saw, and read nothing.
    expect(read.known.map((seen) => seen !== undefined)).toEqual([
      false,
      ...Array.from({ length: 49 }, () => true),
      false,
    ]);
    expect(read.tails.slice(1, -1).every((tail) => tail?.text === undefined)).toBe(true);
  });

  it("looks again in full after a read that ended short, or whose bytes were not text", async () => {
    const path = join(scratch(), "events.jsonl");
    writeFileSync(path, EARLY);
    const stamp = new Date(1_797_640_079_000);
    utimesSync(path, stamp, stamp);
    // The first look's read ends short of the size it was told; the file then stays as it is.
    const short = clock();
    const known: unknown[] = [];
    let look = 0;
    /** The file's first ten bytes, and then its end. */
    const tenBytes: TranscriptIo["readSync"] = (descriptor, buffer, offset, length, position) =>
      position >= 10 ? 0 : readSync(descriptor, buffer, offset, Math.min(length, 10 - position), position);
    const read: typeof readTranscriptTail = (target, capBytes, seen) => {
      known.push(seen);
      look += 1;
      if (look > 1) return readTranscriptTail(target, capBytes, seen);
      // The size the platform reports for the file as it stands, and a read that ends before it.
      return readTranscriptTail(target, capBytes, seen, io({ readSync: tenBytes }));
    };
    const result = await readSettledStopTranscript(path, PAYLOAD, { ...short.options, read, waitMs: 60 });
    expect(result).toEqual({ looks: 4, waitedMs: 60 });
    // The second look was told nothing, though the size and time are the first's; the third was told the second's.
    expect(known).toEqual([undefined, undefined, { size: EARLY.length, mtimeMs: stamp.getTime() }, undefined]);
    // Bytes that are not UTF-8, then the same file made whole at the same size and time: read again, and held.
    const bad = Buffer.from(EARLY + BATCH);
    bad[bad.indexOf("final")] = 0xff;
    writeFileSync(path, bad);
    utimesSync(path, stamp, stamp);
    const mended = clock([
      {
        at: 30,
        run: () => {
          writeFileSync(path, EARLY + BATCH);
          utimesSync(path, stamp, stamp);
        },
      },
    ]);
    expect(await readSettledStopTranscript(path, PAYLOAD, mended.options)).toEqual({
      text: EARLY + BATCH,
      looks: 3,
      waitedMs: 40,
    });
  });

  it("shortens its last wait to what the bound leaves", async () => {
    const path = join(scratch(), "events.jsonl");
    const { sleeps, options } = clock();
    expect(await readSettledStopTranscript(path, PAYLOAD, { ...options, waitMs: 50 })).toEqual({
      looks: 4,
      waitedMs: 50,
    });
    expect(sleeps).toEqual([20, 20, 10]);
  });

  it("waits in real time when given no clock", async () => {
    // The one wall-clock wait here. Only its lower bound is asserted, which no
    // load can break: the reader returns only once its bound has passed.
    const startedAt = performance.now();
    const read = await readSettledStopTranscript(join(scratch(), "missing.jsonl"), PAYLOAD, { waitMs: 60 });
    expect(read).not.toHaveProperty("text");
    expect(read.waitedMs).toBeGreaterThanOrEqual(60);
    expect(performance.now() - startedAt).toBeGreaterThanOrEqual(55);
  });

  it("hands on only the capped tail of a long file", async () => {
    const path = join(scratch(), "events.jsonl");
    const filler = `${event("filler", { pad: "x".repeat(200) })}\n`.repeat(50);
    writeFileSync(path, filler + EARLY + BATCH);
    const cap = Buffer.byteLength(EARLY + BATCH) + 20;
    expect((await readSettledStopTranscript(path, PAYLOAD, { ...clock().options, capBytes: cap })).text).toBe(
      EARLY + BATCH,
    );
    // A cap that cuts the step's turn start off still settles: the batch holds every event the links reach.
    const short = await readSettledStopTranscript(path, PAYLOAD, {
      ...clock().options,
      capBytes: Buffer.byteLength(BATCH) + 5,
    });
    expect(short.text).toBe(BATCH);
    // One that cuts the linked message off settles too: the decoder then finds no message.
    const marker = BATCH.slice(BATCH.indexOf('{"type":"assistant.turn_end"'));
    const cut = await readSettledStopTranscript(path, PAYLOAD, {
      ...clock().options,
      capBytes: Buffer.byteLength(marker) + 5,
    });
    expect(cut.text).toBe(marker);
  });
});

describe("declaresStopLastMessage", () => {
  it("is a turn.stop hook's declaration of the field, and nothing else", () => {
    expect(declaresStopLastMessage([{ event: "turn.stop", fields: ["turn.stop.lastMessage"] }])).toBe(true);
    expect(
      declaresStopLastMessage([{ event: "tool.before" }, { event: "turn.stop", fields: ["turn.stop.lastMessage"] }]),
    ).toBe(true);
    for (const hooks of [
      [],
      [{ event: "turn.stop" }],
      [{ event: "turn.stop", fields: [] }],
      [{ event: "turn.stop", fields: ["agent.stop.lastMessage"] }],
      [{ event: "agent.stop", fields: ["agent.stop.lastMessage"] }],
      // A field of another event's id on another event is not a stop's declaration.
      [{ event: "agent.stop", fields: ["turn.stop.lastMessage"] }],
    ]) {
      expect(declaresStopLastMessage(hooks), JSON.stringify(hooks)).toBe(false);
    }
  });
});
