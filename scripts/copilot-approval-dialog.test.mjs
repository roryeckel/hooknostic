// .capture/copilot/approval-dialog.mjs with stand-ins: scripted screens, a
// recorded keyboard, a fake clock, a fake session log and a fake rm. No Copilot, terminal or process runs here.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import {
  answerNo,
  clearProbeRoot,
  dialogCursor,
  endSession,
  finishRun,
  keyWhenCursor,
  NO_NOTE,
  NO_PLANS,
  readyFor,
  REASON_PROMPT_EXIT,
  reasonPrompt,
  reasonPromptResult,
  reconcileSession,
  retrySubmit,
  selectedNoRow,
  SELECTION_MOVED,
  submitted,
  TEARDOWN_TIMEOUT_EXIT,
  TERMINAL_EXITED,
  unsubmitted,
} from "../.capture/copilot/approval-dialog.mjs";
import { reconcileFolder } from "../.capture/copilot/approval-reconcile.mjs";

const PROBE = fileURLToPath(new URL("../.capture/copilot/interactive-approval-probe.mjs", import.meta.url));
const INNER = fileURLToPath(new URL("../.capture/copilot/interactive-approval-inner.mjs", import.meta.url));
const RUN = fileURLToPath(new URL("../.capture/copilot/interactive-approval-run.mjs", import.meta.url));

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

describe("the No plans", () => {
  // The No row once NO_NOTE is typed into it.
  const noted = () => dialog("no").replace("2. No (Esc to stop)", `2. ${NO_NOTE}`);

  /**
   * A dialog that answers the keys as `react` says: given the key and the
   * screen, the next screen. Keys are recorded with the fake clock's time.
   */
  function scripted(react, time) {
    let screen = dialog("yes");
    const keys = [];
    return {
      keys,
      write(key) {
        keys.push({ key, at: time.now() });
        screen = react(key, screen) ?? screen;
      },
      read: () => screen,
    };
  }
  const moves = (key, screen) => (key === "\u001b[B" ? dialog("no") : key === "\r" || key === "\n" ? CLOSED : screen);

  it("lists the plans the batch runs, the 1.0.101 and 1.0.123 answer first", () => {
    expect(Object.keys(NO_PLANS)).toEqual(["down-enter", "digit", "down-lf", "down-pause-enter", "down-note-enter"]);
    expect(NO_PLANS["down-enter"].map((step) => step.key)).toEqual(["\u001b[B", "\r"]);
  });

  it("refuses an unknown plan before sending any key", async () => {
    const time = clock();
    const term = scripted(moves, time);
    await expect(answerNo(term, { plan: "down-tab", denied: log(1), clock: time })).rejects.toThrow(
      /unknown No plan down-tab/,
    );
    expect(term.keys).toEqual([]);
  });

  it("digit: sends the choice's number alone, with the cursor on Yes", async () => {
    const time = clock();
    const term = scripted((key) => (key === "2" ? CLOSED : undefined), time);
    const result = await answerNo(term, { plan: "digit", denied: log(1), clock: time });
    expect(term.keys.map((k) => k.key)).toEqual(["2"]);
    expect(dialogCursor(result.before)).toBe("yes");
    expect(result).toMatchObject({ plan: "digit", outcome: "closed", confirmed: true });
  });

  it("digit: records a cursor that only moved to No as unchanged, cursor on No", async () => {
    const time = clock();
    const term = scripted((key) => (key === "2" ? dialog("no") : undefined), time);
    const result = await answerNo(term, { plan: "digit", denied: log(undefined), settleMs: 2_000, clock: time });
    expect(term.keys.map((k) => k.key)).toEqual(["2"]);
    expect(result).toMatchObject({ plan: "digit", outcome: "unchanged", confirmed: false, cursorAfter: "no" });
  });

  it("down-lf: a line feed, not a carriage return, once the cursor is on No", async () => {
    const time = clock();
    const term = scripted(moves, time);
    const result = await answerNo(term, { plan: "down-lf", denied: log(1), clock: time });
    expect(term.keys.map((k) => k.key)).toEqual(["\u001b[B", "\n"]);
    expect(dialogCursor(result.before)).toBe("no");
    expect(result.outcome).toBe("closed");
  });

  it("down-pause-enter: Enter two seconds after the cursor shows on No, not before", async () => {
    const time = clock();
    const term = scripted(moves, time);
    await answerNo(term, { plan: "down-pause-enter", denied: log(1), clock: time });
    const [down, enter] = term.keys;
    expect([down.key, enter.key]).toEqual(["\u001b[B", "\r"]);
    expect(enter.at - down.at).toBeGreaterThanOrEqual(2_000);
  });

  it("down-note-enter: types the note on No, and Enter only once the dialog shows it", async () => {
    const time = clock();
    let typed = false;
    let closed = false;
    let reads = 0;
    const term = scripted((key) => {
      if (key === "\u001b[B") return dialog("no");
      if (key === NO_NOTE) typed = true;
      if (key === "\r") closed = true;
      return undefined;
    }, time);
    // The note shows only a few reads after it is typed, as a redraw would.
    const read = term.read;
    term.read = () => (closed ? CLOSED : typed && ++reads > 3 ? noted() : read());
    const result = await answerNo(term, { plan: "down-note-enter", denied: log(1), clock: time });
    expect(term.keys.map((k) => k.key)).toEqual(["\u001b[B", NO_NOTE, "\r"]);
    expect(reads).toBeGreaterThan(3);
    expect(result.before).toContain(NO_NOTE);
    expect(result.outcome).toBe("closed");
  });

  it("down-note-enter: sends no Enter when the dialog never shows the note", async () => {
    const time = clock();
    const term = scripted((key) => (key === "\u001b[B" ? dialog("no") : undefined), time);
    await expect(
      answerNo(term, { plan: "down-note-enter", denied: log(1), readyMs: 2_000, clock: time }),
    ).rejects.toThrow(/never showed HKNNOTE/);
    expect(term.keys.map((k) => k.key)).toEqual(["\u001b[B", NO_NOTE]);
  });

  it("types a note that is never taken for a reason input", () => {
    expect(reasonPrompt(dialog("no"), noted())).toBeUndefined();
  });

  it("down-pause-enter: sends no Enter when the selection moves during the pause", async () => {
    const time = clock();
    let screen = dialog("yes");
    const keys = [];
    const io = {
      write(key) {
        keys.push(key);
        if (key === "\u001b[B") screen = dialog("no");
      },
      read: () => screen,
    };
    // The pause's sleep: the cursor goes back to Yes while it lasts.
    const sleep = async (ms) => {
      if (ms === 2_000) screen = dialog("yes");
      await time.sleep(ms);
    };
    await expect(answerNo(io, { plan: "down-pause-enter", denied: log(1), clock: { ...time, sleep } })).rejects.toThrow(
      SELECTION_MOVED,
    );
    expect(keys).toEqual(["\u001b[B"]);
  });

  it("finds the note only on the selected No row", () => {
    expect(readyFor("note", noted())).toBe(true);
    // On the No row with the cursor on Yes.
    const unselected = dialog("yes").replace("2. No (Esc to stop)", `2. ${NO_NOTE}`);
    expect(readyFor("note", unselected)).toBe(false);
    // Elsewhere on the screen with the cursor on No.
    expect(readyFor("note", dialog("no").replace("│ approval probe │", `│ ${NO_NOTE} │`))).toBe(false);
    // A sent prompt line also starts with ❯; it is not the No row.
    expect(readyFor("note", `❯ ${NO_NOTE} typed 12:00\n${dialog("no")}`)).toBe(false);
    expect(selectedNoRow(dialog("no"))).toBe("No (Esc to stop)");
  });

  it("down-note-enter: sends no Enter when the note shows off the selected row", async () => {
    const time = clock();
    const term = scripted(
      (key) =>
        key === "\u001b[B"
          ? dialog("no")
          : key === NO_NOTE
            ? dialog("yes").replace("2. No (Esc to stop)", `2. ${NO_NOTE}`)
            : undefined,
      time,
    );
    await expect(
      answerNo(term, { plan: "down-note-enter", denied: log(1), readyMs: 2_000, clock: time }),
    ).rejects.toThrow(/selected No row never showed HKNNOTE/);
    expect(term.keys.map((k) => k.key)).toEqual(["\u001b[B", NO_NOTE]);
  });
});

describe("a terminal that exits", () => {
  it("is never read as an unchanged dialog: an exit while settling is its own outcome", async () => {
    const time = clock();
    let alive = true;
    const term = terminal([dialog("no")]);
    term.alive = () => alive;
    const read = term.read;
    // The process exits a few reads after Enter; its last frame still shows the dialog.
    let reads = 0;
    term.read = () => {
      if (term.keys.includes("\r") && ++reads > 3) alive = false;
      return read();
    };
    const result = await answerNo(term, { denied: log(undefined), settleMs: 2_000, clock: time });
    expect(result).toMatchObject({ outcome: "exited", confirmed: false });
  });

  it("is recorded as exited when it dies during the last read of the settling", async () => {
    const time = clock();
    let alive = true;
    const term = terminal([dialog("no")]);
    term.alive = () => alive;
    const read = term.read;
    // Alive when that poll checks, gone once it has read: only the check at
    // the end of the settling can see it.
    term.read = () => {
      if (term.keys.includes("\r") && time.now() >= 2_000) alive = false;
      return read();
    };
    const result = await answerNo(term, { denied: log(undefined), settleMs: 2_000, clock: time });
    expect(result.outcome).toBe("exited");
  });

  it("takes no frame painted after the exit for an answer, a reason line included", async () => {
    const time = clock();
    let alive = true;
    // After Enter: one frame of the dialog, then the process is gone and the
    // next frame shows a reason line.
    const term = terminal([dialog("no"), REASON_ONLY]);
    term.alive = () => alive;
    const read = term.read;
    let reads = 0;
    term.read = () => {
      const shown = read();
      if (term.keys.includes("\r") && ++reads === 1) alive = false;
      return shown;
    };
    const result = await answerNo(term, { denied: log(undefined), settleMs: 2_000, clock: time });
    expect(result.outcome).toBe("exited");
  });

  it("gets no key once it has exited", async () => {
    const time = clock();
    const term = terminal([CLOSED]);
    let alive = true;
    term.alive = () => alive;
    const write = term.write;
    term.write = (key) => {
      write(key);
      if (key === "\u001b[B") alive = false;
    };
    await expect(answerNo(term, { denied: log(1), clock: time })).rejects.toThrow(TERMINAL_EXITED);
    expect(term.keys).toEqual(["\u001b[B"]);
  });
});

describe("reconciling after the job has drained (approval-reconcile.mjs)", () => {
  const made = [];
  afterEach(() => {
    for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  function probeFolder({ approval = false } = {}) {
    const root = mkdtempSync(join(tmpdir(), "hkn-reconcile-"));
    made.push(root);
    const state = join(root, "project", ".copilot-home", "session-state", "s1");
    mkdirSync(state, { recursive: true });
    writeFileSync(
      join(state, "events.jsonl"),
      [
        { type: "session.start", data: { copilotVersion: "1.0.110" } },
        {
          type: "permission.requested",
          data: { requestId: "r1", permissionRequest: { kind: "hook", toolCallId: "c1" } },
        },
      ]
        .map((event) => JSON.stringify(event))
        .join("\n"),
    );
    if (approval) writeFileSync(join(root, "project", "approval.txt"), "approval-ok");
    return root;
  }

  it("reads the kept session and marker, and says it was drained", () => {
    expect(reconcileFolder(probeFolder({ approval: true }))).toMatchObject({
      drained: true,
      sessionState: true,
      approvalFile: true,
      copilotVersions: ["1.0.110"],
      requests: [{ requestId: "r1", toolCallId: "c1", kind: "hook" }],
      completions: [],
    });
  });

  it("refuses a link where it reads", () => {
    const root = probeFolder();
    const elsewhere = mkdtempSync(join(tmpdir(), "hkn-reconcile-elsewhere-"));
    made.push(elsewhere);
    symlinkSync(elsewhere, join(root, "project", ".copilot-home", "session-state", "linked"), "junction");
    expect(() => reconcileFolder(root)).toThrow(/a link/);
  });
});

describe("reconciling the session", () => {
  const events = [
    { type: "session.start", data: { copilotVersion: "1.0.106" } },
    { type: "permission.requested", data: { requestId: "r1", permissionRequest: { kind: "hook", toolCallId: "c1" } } },
    {
      type: "permission.completed",
      data: {
        requestId: "r1",
        toolCallId: "c1",
        result: { kind: "denied-interactively-by-user" },
        decisionSource: "human_response",
      },
    },
    { type: "tool.execution_complete", data: { toolCallId: "c1", success: false } },
    { type: "assistant.message", data: {} },
  ];

  it("records the build, each request and completion by its ids, and the marker file", () => {
    expect(reconcileSession(events, { approvalFile: false })).toEqual({
      approvalFile: false,
      copilotVersions: ["1.0.106"],
      requests: [{ requestId: "r1", toolCallId: "c1", kind: "hook" }],
      completions: [
        {
          requestId: "r1",
          toolCallId: "c1",
          kind: "denied-interactively-by-user",
          decisionSource: "human_response",
          feedback: null,
        },
      ],
      toolCompletions: [{ toolCallId: "c1", success: false }],
    });
  });

  it("reads feedback where either form carries it, and keeps a request with no completion open", () => {
    const withFeedback = [
      ...events.slice(0, 2),
      {
        type: "permission.completed",
        data: {
          requestId: "r1",
          toolCallId: "c1",
          result: { kind: "denied-interactively-by-user", feedback: "HKNNOTE" },
        },
      },
    ];
    expect(reconcileSession(withFeedback, { approvalFile: false }).completions[0].feedback).toBe("HKNNOTE");
    expect(reconcileSession(events.slice(0, 2), { approvalFile: true })).toMatchObject({
      approvalFile: true,
      completions: [],
    });
  });
});

describe("ending the session", () => {
  function session({ exitsOnExit = false, exitsOnKill = true } = {}) {
    const state = { exited: false, writes: [], kills: 0 };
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
    };
  }

  it("never sends /exit into an unresolved dialog, and goes straight to the terminal's end", async () => {
    const s = session();
    const result = await endSession(s.child, s.exited, { confirmed: false, clock: clock() });
    expect(s.state.writes).toEqual([]);
    expect(s.state.kills).toBe(1);
    expect(result).toEqual({ exitSent: false, exited: true, timedOut: false });
  });

  it("sends /exit when the dialog is resolved, then ends the terminal", async () => {
    const s = session({ exitsOnExit: true });
    const result = await endSession(s.child, s.exited, { confirmed: true, clock: clock() });
    expect(s.state.writes).toEqual(["/exit\r"]);
    expect(result).toEqual({ exitSent: true, exited: true, timedOut: false });
  });

  it("times out, bounded, on a terminal that never exits", async () => {
    const s = session({ exitsOnKill: false });
    const result = await endSession(s.child, s.exited, { confirmed: false, clock: clock() });
    expect(result.timedOut).toBe(true);
  });
});

describe("retrying the prompt's Enter", () => {
  const TYPED = "Run the shell command: echo approval-ok > approval.txt. Then reply DONE.";
  const INPUT = `❯ ${TYPED}`;
  const SENT_ECHO = `❯ ${TYPED}                     01:23\n❯`;

  function screens(sequence) {
    let i = 0;
    const keys = [];
    return { keys, write: (key) => keys.push(key), read: () => sequence[Math.min(i++, sequence.length - 1)] };
  }

  it("sends a second Enter when the prompt is still on the input line, unsent, with no turn begun", async () => {
    const s = screens([INPUT]);
    expect(await retrySubmit({ ...s, typed: TYPED, clock: clock() })).toBe("retried");
    expect(s.keys).toEqual(["\r"]);
  });

  it.each([
    ["a redraw that hides everything, title included", ""],
    ["a screen that shows neither the prompt nor a turn", "● loading\n"],
    ["the prompt shown as a sent message", `❯ ${TYPED}   01:23`],
    ["a turn begun with the prompt still visible", `${INPUT}\n● Shell approval probe`],
  ])("sends none on %s", async (_, screen) => {
    const s = screens([screen]);
    const result = await retrySubmit({ ...s, typed: TYPED, settleMs: 1_000, clock: clock() });
    expect(s.keys).toEqual([]);
    expect(result).not.toBe("retried");
  });

  it("sends none once the prompt is seen submitted, even if a redraw then shows it again", async () => {
    const s = screens([INPUT, SENT_ECHO, INPUT]);
    expect(await retrySubmit({ ...s, typed: TYPED, clock: clock() })).toBe("submitted");
    expect(s.keys).toEqual([]);
  });

  it("reads the evidence directly", () => {
    expect(unsubmitted(INPUT, TYPED)).toBe(true);
    expect(unsubmitted(SENT_ECHO, TYPED)).toBe(false);
    expect(submitted(SENT_ECHO, TYPED)).toBe(true);
    expect(submitted(dialog("yes"), TYPED)).toBe(true);
    expect(submitted("", TYPED)).toBe(false);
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
    const done = await finishRun({ writes: [], teardown: async () => ({ timedOut: true }) });
    expect(done.exitCode).toBe(TEARDOWN_TIMEOUT_EXIT);
    expect(done.exitCode).not.toBe(0);
    expect(done.messages.join("\n")).toMatch(/^TEARDOWN TIMED OUT/m);
    const thrown = await finishRun({
      teardown: async () => {
        throw new Error("terminal host gone");
      },
    });
    expect(thrown.exitCode).toBe(TEARDOWN_TIMEOUT_EXIT);
  });

  it("gives a reason-input inspection result its own exit code, only with every write done and a clean teardown", async () => {
    const clean = async () => ({ timedOut: false });
    const reason = () => reasonPromptResult("│ Tell Copilot why: │");
    const done = await finishRun({ failure: reason(), writes: [["evidence.json", () => {}]], teardown: clean });
    expect(done.exitCode).toBe(REASON_PROMPT_EXIT);
    expect(REASON_PROMPT_EXIT).not.toBe(1);
    expect(done.messages).toEqual([expect.stringMatching(/^INSPECTION: after No and Enter: a reason input/)]);
    // A failed write is never taken for the inspection result.
    const unwritten = await finishRun({
      failure: reason(),
      writes: [
        [
          "evidence.json",
          () => {
            throw new Error("ENOSPC");
          },
        ],
      ],
      teardown: clean,
    });
    expect(unwritten.exitCode).toBe(1);
    // Nor is a run whose teardown timed out.
    expect((await finishRun({ failure: reason(), teardown: async () => ({ timedOut: true }) })).exitCode).toBe(
      TEARDOWN_TIMEOUT_EXIT,
    );
    // And no other failure gives it.
    expect((await finishRun({ failure: new Error("after No and Enter: unconfirmed"), teardown: clean })).exitCode).toBe(
      1,
    );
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
  const held = () => Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });

  it("retries, itself, while the folder is held, then clears it", () => {
    let calls = 0;
    const sleeps = [];
    const rm = () => {
      if (++calls < 3) throw held();
    };
    expect(clearProbeRoot("C:\\t\\probe", { rm, sleep: (ms) => sleeps.push(ms) })).toBe(3);
    expect(sleeps).toEqual([200, 200]);
  });

  it("fails, bounded and with the likely cause, when it is still held", () => {
    let calls = 0;
    const rm = () => {
      calls += 1;
      throw held();
    };
    expect(() => clearProbeRoot("C:\\t\\probe", { rm, sleep: () => {}, tries: 4 })).toThrow(
      /EPERM\) after 4 attempt\(s\).*Copilot process tree is probably still running/s,
    );
    expect(calls).toBe(4);
  });

  it("does not retry an error that is not a held folder", () => {
    const rm = () => {
      throw Object.assign(new Error("ENAMETOOLONG"), { code: "ENAMETOOLONG" });
    };
    expect(() => clearProbeRoot("C:\\t\\probe", { rm, sleep: () => {} })).toThrow(/after 1 attempt/);
  });

  // rmSync's own maxRetries does not retry this on Node 24 (EPERM at once).
  it.skipIf(process.platform !== "win32")(
    "clears a real folder another process holds as its working folder, once it lets go",
    { timeout: 30_000 },
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "hkn-clear-held-"));
      writeFileSync(join(dir, "f.txt"), "x");
      const holder = spawn(process.execPath, ["-e", "console.log('ready'); setTimeout(() => {}, 2000)"], {
        cwd: dir,
        stdio: ["ignore", "pipe", "ignore"],
      });
      // Running, with the folder as its working folder, before the clear starts.
      await new Promise((running) => holder.stdout.once("data", running));
      expect(clearProbeRoot(dir)).toBeGreaterThan(1);
      expect(existsSync(dir)).toBe(false);
    },
  );
});

describe("the probe", () => {
  const source = readFileSync(RUN, "utf8");
  const outer = readFileSync(PROBE, "utf8");
  const inner = readFileSync(INNER, "utf8");

  it("runs, on Windows, only through the dedicated inner entry, which checks its job before anything else", () => {
    expect(outer).toContain("process.exit(await runEntryInJob({ entry, args }));");
    expect(outer).not.toMatch(/HKN_CAPTURE_IN_JOB|reexecInJob/);
    const check = inner.indexOf("await assertInOwnJob(taken.jobName);");
    expect(check).toBeGreaterThan(-1);
    expect(inner.indexOf("interactive-approval-run.mjs")).toBeGreaterThan(check);
    // The inner entry imports nothing at load but the job check.
    expect(inner.match(/^import .*$/gm)).toEqual(['import { assertInOwnJob, takeJobName } from "./job-launch.mjs";']);
  });

  it("does nothing when the probe's body is loaded, so it cannot be run around the job", () => {
    // Everything but the header comment and the import statements.
    const afterImports = source
      .replace(/^\/\/.*\n/gm, "")
      .replace(/^import [^;]*?from\s+"[^"]+";\n/gm, "")
      .trim();
    expect(afterImports.startsWith("/** One probe run")).toBe(true);
    expect(afterImports).toMatch(/^\/\*\*[^]*?\*\/\nexport async function runApproval\(argv\) \{[^]*\n\}$/);
    expect(source).not.toMatch(/process\.argv|process\.exit\(/);
  });

  it("answers No by the plan --no-plan names, in folders of its own, the no mode only", () => {
    expect(source).toMatch(/answer = await answerNo\(screen, \{\s*plan,/);
    expect(source).toContain('if (planAt !== -1 && (mode !== "no" || !Object.hasOwn(NO_PLANS, plan ?? ""))) {');
    expect(source).toContain('const suffix = mode === "no" && plan !== "down-enter" ? `-${plan}` : "";');
    // Both folders carry the plan's suffix, so one plan's run never clears another's.
    expect(source).toContain('join(process.env.TEMP ?? ".", `hooknostic-copilot-approval-${mode}${suffix}`)');
    expect(source).toContain('`interactive-approval-${mode}${suffix}${loopback ? "-loopback" : ""}`');
    // The session log's state is recorded with the answer, whatever the screen showed.
    expect(source).toContain("log: permissionInLog(callId),");
  });

  it("tells the dialog reader whether the terminal is still alive", () => {
    expect(source).toContain(
      "const screen = { write: (data) => child.write(data), read: () => terminal.plain(), alive: () => !exited };",
    );
    expect(source).toContain("child.onExit(() => {\n  exited = true;");
  });

  it("reconciles the marker file and the session log after teardown, on every path", () => {
    const finished = source.indexOf("const done = await finishRun({");
    const final = source.indexOf('writeFileSync(join(OUT, "final.json")');
    expect(finished).toBeGreaterThan(-1);
    expect(final).toBeGreaterThan(finished);
    expect(source).toContain(
      '...reconcileSession(events, { approvalFile: existsSync(join(SCRATCH, "approval.txt")) }),',
    );
    // No return between finishRun's end and the reconcile.
    const after = source.indexOf("for (const message of done.messages) console.error(message);");
    expect(after).toBeGreaterThan(finished);
    expect(source.slice(after, final)).not.toMatch(/\breturn\b/);
  });

  it("confirms No by the log, and ends through finishRun", () => {
    expect(source).toContain("denied: () => deniedInLog((callId ??= requestedCallId())),");
    expect(source).toContain("await endSession(child, () => exited, { confirmed: resolved });");
    expect(source).toContain("const done = await finishRun({");
    expect(source).toContain("return done.exitCode;");
    // A reason input stops the run as an inspection result, not a failure.
    expect(source).toContain('if (answer.outcome === "reason-prompt") throw reasonPromptResult(answer.prompt);');
  });

  it("assigns nothing by PID, and retries the prompt only through retrySubmit", () => {
    expect(source).not.toMatch(/openJob|assign\(|taskkill|child\.kill\(\)|rmSync\(|\/exit\\r/);
    expect(source).toContain("evidence.submit = await retrySubmit({");
    expect(source).not.toMatch(/if \(!DIALOG\.test\(terminal\.plain\(\)\)\) child\.write\("\\r"\)/);
  });

  it("sends Esc for deny only after a confirmed close, and no key on a timer", () => {
    const deny = source.indexOf('if (mode === "deny") child.write("\\u001b");');
    expect(deny).toBeGreaterThan(source.indexOf("if (!answer.confirmed) {"));
    expect(source).not.toMatch(/child\.write\("\\u001b\[B"\);\s*await sleep/);
  });
});
