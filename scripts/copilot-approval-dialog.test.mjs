// .capture/copilot/approval-dialog.mjs with stand-ins: scripted screens, a
// recorded keyboard, a fake clock, a fake session log, a fake job and a fake
// rm. No Copilot, terminal or process runs here.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  answerNo,
  clearProbeRoot,
  dialogCursor,
  endSession,
  finishRun,
  keyWhenCursor,
  reasonPrompt,
  TEARDOWN_TIMEOUT_EXIT,
} from "../.capture/copilot/approval-dialog.mjs";

const PROBE = fileURLToPath(new URL("../.capture/copilot/interactive-approval-probe.mjs", import.meta.url));

// The dialog as 1.0.106 drew it on 2026-12-12 (kept final.txt), frame trimmed.
const dialog = (cursor, extra = []) =>
  [
    "│ Hook permission request │",
    "│ approval probe │",
    "│ Do you want to allow this tool call? │",
    `│ ${cursor === "yes" ? "❯" : " "} 1. Yes │`,
    `│ ${cursor === "no" ? "❯" : " "} 2. No (Esc to stop) │`,
    ...extra,
    "│ ↑/↓ to navigate · enter to select · esc to cancel │",
  ].join("\n");
const CLOSED = "● Shell approval probe\n  Denied by user via preToolUse hook prompt\n❯ ";
const REDRAW = "";
// A reason input that replaces the dialog's list and title.
const REASON_ONLY = "│ Tell Copilot what to do differently: │\n│ > │";

/** A fake clock: sleep advances time, so a wait never takes real time. */
function clock() {
  let t = 0;
  return { now: () => t, sleep: async (ms) => void (t += ms), pollMs: 100 };
}

/**
 * A scripted terminal. Before Enter the dialog follows the arrow; after Enter
 * each read takes the next screen of `afterEnter` (the last one repeats).
 * Keys are recorded.
 */
function terminal(afterEnter) {
  let screen = dialog("yes");
  let step = -1;
  const keys = [];
  return {
    keys,
    write(key) {
      keys.push(key);
      if (key === "\u001b[B") screen = dialog("no");
      if (key === "\r") step = 0;
    },
    read() {
      if (step < 0) return screen;
      const shown = afterEnter[Math.min(step, afterEnter.length - 1)];
      step += 1;
      return shown;
    },
  };
}

/** A session log that holds the denial from the `at`th check on (never, when undefined). */
function log(at) {
  let checks = 0;
  return () => at !== undefined && ++checks >= at;
}

describe("reading the dialog", () => {
  it("finds the cursor on Yes or No, and none without a dialog", () => {
    expect(dialogCursor(dialog("yes"))).toBe("yes");
    expect(dialogCursor(dialog("no"))).toBe("no");
    expect(dialogCursor(CLOSED)).toBeUndefined();
  });

  it("finds a new reason or feedback line, not one already shown", () => {
    expect(reasonPrompt(dialog("no"), REASON_ONLY)).toBe("│ Tell Copilot what to do differently: │");
    expect(reasonPrompt(dialog("no"), dialog("no"))).toBeUndefined();
  });

  it("holds a key for Yes until the dialog shows its cursor", async () => {
    let reads = 0;
    const keys = [];
    const read = () => (++reads < 4 ? "● running the tool" : dialog("yes"));
    await keyWhenCursor({ write: (key) => keys.push(key), read }, "\r", "yes", 2_000, clock());
    expect(reads).toBeGreaterThanOrEqual(4);
    expect(keys).toEqual(["\r"]);
  });
});

describe("answering No", () => {
  it("sends Enter only with the cursor on No, and confirms a close by the correlated denial", async () => {
    const term = terminal([CLOSED]);
    const result = await answerNo(term, { denied: log(1), clock: clock() });
    expect(term.keys).toEqual(["\u001b[B", "\r"]);
    expect(dialogCursor(result.before)).toBe("no");
    expect(result).toMatchObject({ outcome: "closed", confirmed: true, prompt: null });
  });

  it("does not take a redraw that briefly hides the title for a close", async () => {
    // The title vanishes for two reads, the dialog comes back, and only later
    // does the log hold the denial with the dialog gone.
    const term = terminal([REDRAW, REDRAW, dialog("no"), dialog("no"), CLOSED]);
    let checks = 0;
    const denied = () => ++checks >= 3;
    const result = await answerNo(term, { denied, clock: clock() });
    expect(result).toMatchObject({ outcome: "closed", confirmed: true });
    expect(checks).toBeGreaterThanOrEqual(3);
  });

  it("calls a title that stays gone without a denial unconfirmed, not closed", async () => {
    const term = terminal([REDRAW]);
    const result = await answerNo(term, { denied: log(undefined), settleMs: 2_000, clock: clock() });
    expect(result).toMatchObject({ outcome: "unconfirmed", confirmed: false });
  });

  it("puts a reason field that replaces the list ahead of a close, even with a denial logged", async () => {
    const term = terminal([REASON_ONLY]);
    const result = await answerNo(term, { denied: log(1), clock: clock() });
    expect(term.keys).toEqual(["\u001b[B", "\r"]);
    expect(result).toMatchObject({
      outcome: "reason-prompt",
      confirmed: false,
      prompt: "│ Tell Copilot what to do differently: │",
    });
  });

  it("records a dialog left unchanged after Enter, and sends no other key", async () => {
    const term = terminal([dialog("no")]);
    const result = await answerNo(term, { denied: log(undefined), settleMs: 2_000, clock: clock() });
    expect(term.keys).toEqual(["\u001b[B", "\r"]);
    expect(result).toMatchObject({ outcome: "unchanged", confirmed: false });
  });

  it("persists the answer the moment it is known, before returning", async () => {
    const recorded = [];
    let returned = false;
    const pending = answerNo(terminal([REASON_ONLY]), {
      denied: log(undefined),
      record: (answer) => recorded.push({ outcome: answer.outcome, returned }),
      clock: clock(),
    });
    await pending.then(() => (returned = true));
    expect(recorded).toEqual([{ outcome: "reason-prompt", returned: false }]);
  });

  it("sends no Enter when the cursor never reaches No", async () => {
    const keys = [];
    const io = { write: (key) => keys.push(key), read: () => dialog("yes") };
    await expect(answerNo(io, { denied: log(1), readyMs: 2_000, clock: clock() })).rejects.toThrow(
      /cursor was never on no/,
    );
    expect(keys).toEqual(["\u001b[B"]);
  });
});

describe("ending the session", () => {
  function session({ exitsOnExit = false, exitsOnKill = true } = {}) {
    const state = { exited: false, writes: [], kills: 0, terminated: [] };
    return {
      state,
      child: {
        write(data) {
          state.writes.push(data);
          if (exitsOnExit && data === "/exit\r") state.exited = true;
        },
        kill() {
          state.kills += 1;
          if (exitsOnKill) state.exited = true;
        },
      },
      exited: () => state.exited,
      job: (answer) => ({
        terminate: async (ms) => {
          state.terminated.push(ms);
          if (answer instanceof Error) throw answer;
          return answer;
        },
      }),
    };
  }

  it("never sends /exit into an unresolved dialog, and goes straight to the job", async () => {
    const s = session();
    const result = await endSession(s.child, s.exited, {
      confirmed: false,
      job: s.job({ ok: true, active: 0 }),
      clock: clock(),
    });
    expect(s.state.writes).toEqual([]);
    expect(s.state.terminated).toHaveLength(1);
    expect(result).toMatchObject({ exitSent: false, jobEmpty: true, exited: true, timedOut: false });
  });

  it("sends /exit when the dialog is resolved, then still ends the job and confirms it empty", async () => {
    const s = session({ exitsOnExit: true });
    const result = await endSession(s.child, s.exited, {
      confirmed: true,
      job: s.job({ ok: true, active: 0 }),
      clock: clock(),
    });
    expect(s.state.writes).toEqual(["/exit\r"]);
    expect(s.state.terminated).toHaveLength(1);
    expect(result).toMatchObject({ exitSent: true, jobEmpty: true, timedOut: false });
  });

  it.each([
    ["a job still holding processes", { ok: false, active: 2 }, { exitsOnKill: true }],
    ["a job helper that does not answer", new Error("the job helper did not answer"), { exitsOnKill: true }],
    ["a terminal that never exits", { ok: true, active: 0 }, { exitsOnKill: false }],
  ])("times out on %s", async (_, answer, options) => {
    const s = session(options);
    const result = await endSession(s.child, s.exited, { confirmed: false, job: s.job(answer), clock: clock() });
    expect(result.timedOut).toBe(true);
  });
});

describe("finishing a run", () => {
  it("cleans up after a failed evidence write, and still runs the other writes", async () => {
    const order = [];
    const done = await finishRun({
      writes: [
        [
          "evidence.json",
          () => {
            order.push("evidence");
            throw new Error("ENOSPC");
          },
        ],
        ["final.txt", () => order.push("final")],
      ],
      teardown: async () => {
        order.push("teardown");
        return { timedOut: false };
      },
    });
    expect(order).toEqual(["evidence", "final", "teardown"]);
    expect(done.exitCode).toBe(1);
    expect(done.messages).toEqual(["WRITE FAILED (evidence.json): ENOSPC"]);
  });

  it("fails a run whose teardown timed out, nonzero and labelled, whatever else happened", async () => {
    const done = await finishRun({ writes: [], teardown: async () => ({ timedOut: true, jobActive: 1 }) });
    expect(done.exitCode).toBe(TEARDOWN_TIMEOUT_EXIT);
    expect(done.exitCode).not.toBe(0);
    expect(done.messages.join("\n")).toMatch(/^TEARDOWN TIMED OUT/m);
    const thrown = await finishRun({
      teardown: async () => {
        throw new Error("helper gone");
      },
    });
    expect(thrown.exitCode).toBe(TEARDOWN_TIMEOUT_EXIT);
  });

  it("keeps the run's own failure, and passes a clean run", async () => {
    const failed = await finishRun({
      failure: new Error("ask was not denied"),
      teardown: async () => ({ timedOut: false }),
    });
    expect(failed).toMatchObject({ exitCode: 1, messages: ["PROBE FAILED: ask was not denied"] });
    expect((await finishRun({ teardown: async () => ({ timedOut: false }) })).exitCode).toBe(0);
  });
});

describe("clearing the probe's folder", () => {
  it("retries a folder Windows still holds", () => {
    const calls = [];
    clearProbeRoot("C:\\t\\probe", { rm: (path, options) => calls.push([path, options]) });
    expect(calls).toEqual([["C:\\t\\probe", { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }]]);
  });

  it("fails with the likely cause when it still cannot", () => {
    const rm = () => {
      throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
    };
    expect(() => clearProbeRoot("C:\\t\\probe", { rm })).toThrow(
      /EPERM.*Copilot process tree is probably still running/s,
    );
  });
});

describe("the probe", () => {
  const source = readFileSync(PROBE, "utf8");

  it("holds Copilot in a job, confirms No by the log, and ends through finishRun", () => {
    expect(source).toContain("const job = await openJob();");
    expect(source).toContain("await job.assign(pid, { sinceMs: spawnedAt, image: realpathSync.native(BIN) });");
    expect(source).toContain("denied: () => deniedInLog((callId ??= requestedCallId())),");
    expect(source).toContain("await endSession(child, () => exited, { confirmed: resolved, job });");
    expect(source).toContain("const done = await finishRun({");
    expect(source).toContain("process.exit(done.exitCode);");
  });

  it("sends Esc for deny only after a confirmed close, and nothing by PID or on a timer", () => {
    const deny = source.indexOf('if (mode === "deny") child.write("\\u001b");');
    expect(deny).toBeGreaterThan(source.indexOf("if (!answer.confirmed) {"));
    expect(source).not.toMatch(/taskkill|child\.kill\(\)|rmSync\(|\/exit\\r/);
    expect(source).not.toMatch(/child\.write\("\\u001b\[B"\);\s*await sleep/);
  });
});
