import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import {
  readSettledStopTranscript,
  readTranscriptTail,
  STOP_TRANSCRIPT_POLL_MS,
  STOP_TRANSCRIPT_READ_CAP_BYTES,
  STOP_TRANSCRIPT_WAIT_MS,
} from "./transcript-read.js";

const REPO = resolve(import.meta.dirname, "../../..");

// Constructed logs, as in transcript.test.ts: the captured event shapes,
// reduced to what the rule reads.
const STAMP = 1_797_640_079_391;
const PAYLOAD = { timestamp: STAMP };
const event = (type: string, data: Record<string, unknown> = {}) => JSON.stringify({ type, data });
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
/** The batch Copilot writes about 100 ms later: the final message, the turn end and this stop's hook.start. */
const BATCH = [
  event("assistant.message", { content: "final" }),
  event("assistant.turn_end", { turnId: "1" }),
  event("hook.start", { hookType: "agentStop", input: { timestamp: STAMP } }),
]
  .map((line) => `${line}\n`)
  .join("");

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
function clock(due: { at: number; run: () => void }[] = []) {
  let time = 0;
  const pending = [...due].sort((a, b) => a.at - b.at);
  const sleeps: number[] = [];
  return {
    sleeps,
    options: {
      now: () => time,
      sleep: (ms: number) => {
        sleeps.push(ms);
        time += ms;
        while (pending.length > 0 && pending[0]!.at <= time) pending.shift()!.run();
        return Promise.resolve();
      },
    },
  };
}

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
    expect(readTranscriptTail(path, 1_048_576, first)).toEqual({ size: first!.size, mtimeMs: first!.mtimeMs });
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
    // A cap that cuts the step's turn start off still settles: the decoder then finds no message.
    const short = await readSettledStopTranscript(path, PAYLOAD, {
      ...clock().options,
      capBytes: Buffer.byteLength(BATCH) + 5,
    });
    expect(short.text).toBe(BATCH);
  });
});
