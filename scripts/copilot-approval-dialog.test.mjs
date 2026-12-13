// .capture/copilot/approval-dialog.mjs with stand-ins: scripted screens, a
// recorded keyboard, a fake clock, a fake process tree and a fake rm. No
// Copilot, terminal or process runs here.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  answerNo,
  clearProbeRoot,
  dialogCursor,
  endSession,
  keyWhenCursor,
  reasonPrompt,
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

/** A fake clock: sleep advances time, so a wait never takes real time. */
function clock() {
  let t = 0;
  return { now: () => t, sleep: async (ms) => void (t += ms), pollMs: 100 };
}

/**
 * A scripted terminal: `react(key, screen)` returns the screen after a key,
 * and `lag` reads pass before a change shows. Keys are recorded.
 */
function terminal(first, react, lag = 0) {
  let screen = first;
  let pending;
  let wait = 0;
  const keys = [];
  return {
    keys,
    write(key) {
      keys.push(key);
      pending = react(key, screen);
      wait = lag;
    },
    read() {
      if (pending !== undefined) {
        if (wait === 0) {
          screen = pending;
          pending = undefined;
        } else wait -= 1;
      }
      return screen;
    },
  };
}

describe("reading the dialog", () => {
  it("finds the cursor on Yes or No, and none without a dialog", () => {
    expect(dialogCursor(dialog("yes"))).toBe("yes");
    expect(dialogCursor(dialog("no"))).toBe("no");
    expect(dialogCursor(CLOSED)).toBeUndefined();
  });

  it("finds a new reason or feedback line, not one already shown", () => {
    expect(reasonPrompt(dialog("no"), dialog("no", ["│ Tell Copilot why (optional): │"]))).toBe(
      "│ Tell Copilot why (optional): │",
    );
    expect(reasonPrompt(dialog("no"), dialog("no"))).toBeUndefined();
  });
});

describe("answering No", () => {
  const react = (key, screen) =>
    key === "\u001b[B" ? dialog("no") : key === "\r" && dialogCursor(screen) === "no" ? CLOSED : screen;

  it("sends Enter only once the screen shows the cursor on No, then sees the dialog close", async () => {
    // The Down arrow takes several reads to show: an Enter sent on a timer
    // before then is the one 1.0.106 dropped.
    const term = terminal(dialog("yes"), react, 5);
    let enterSeenOn;
    const write = (key) => {
      if (key === "\r") enterSeenOn = term.read();
      term.write(key);
    };
    const result = await answerNo({ write, read: () => term.read() }, { clock: clock() });
    expect(term.keys).toEqual(["\u001b[B", "\r"]);
    expect(dialogCursor(enterSeenOn)).toBe("no");
    expect(result).toMatchObject({ outcome: "closed", prompt: null });
  });

  it("records a reason input, and types nothing into it", async () => {
    const term = terminal(dialog("yes"), (key, screen) =>
      key === "\u001b[B" ? dialog("no") : key === "\r" ? dialog("no", ["│ Tell Copilot why (optional): │"]) : screen,
    );
    const result = await answerNo(term, { clock: clock() });
    expect(term.keys).toEqual(["\u001b[B", "\r"]);
    expect(result).toMatchObject({ outcome: "reason-prompt", prompt: "│ Tell Copilot why (optional): │" });
  });

  it("records a dialog left unchanged after Enter, and sends no other key", async () => {
    const term = terminal(dialog("yes"), (key, screen) => (key === "\u001b[B" ? dialog("no") : screen));
    const result = await answerNo(term, { settleMs: 2_000, clock: clock() });
    expect(term.keys).toEqual(["\u001b[B", "\r"]);
    expect(result.outcome).toBe("unchanged");
  });

  it("sends no Enter when the cursor never reaches No", async () => {
    const term = terminal(dialog("yes"), (_, screen) => screen);
    await expect(answerNo(term, { readyMs: 2_000, clock: clock() })).rejects.toThrow(/cursor was never on no/);
    expect(term.keys).toEqual(["\u001b[B"]);
  });

  it("holds a key for Yes until the dialog shows its cursor", async () => {
    const term = terminal("loading", () => "", 0);
    let reads = 0;
    const read = () => (++reads < 4 ? "● running the tool" : dialog("yes"));
    await keyWhenCursor({ write: term.write, read }, "\r", "yes", 2_000, clock());
    expect(reads).toBeGreaterThanOrEqual(4);
    expect(term.keys).toEqual(["\r"]);
  });
});

describe("ending the session", () => {
  function child({ exitsOnExit = false, exitsOnTreeKill = true } = {}) {
    const state = { exited: false, writes: [], kills: 0, treeKills: [] };
    return {
      state,
      child: {
        pid: 4242,
        write(data) {
          state.writes.push(data);
          if (exitsOnExit && data === "/exit\r") state.exited = true;
        },
        kill() {
          state.kills += 1;
        },
      },
      exited: () => state.exited,
      kill: (pid) => {
        state.treeKills.push(pid);
        if (exitsOnTreeKill) state.exited = true;
        return true;
      },
    };
  }

  it("leaves a TUI that exits on /exit alone", async () => {
    const s = child({ exitsOnExit: true });
    const result = await endSession(s.child, s.exited, { platform: "win32", kill: s.kill, clock: clock() });
    expect(result).toEqual({ how: "exit", exited: true });
    expect(s.state.treeKills).toEqual([]);
  });

  it("ends Copilot's whole tree on Windows when /exit does not, then the terminal, and waits for it", async () => {
    const s = child();
    const result = await endSession(s.child, s.exited, { platform: "win32", kill: s.kill, clock: clock() });
    expect(s.state.treeKills).toEqual([4242]);
    expect(s.state.kills).toBe(1);
    expect(result).toEqual({ how: "tree-killed", exited: true });
  });

  it("waits for a tree that takes a while to exit after the kill", async () => {
    const s = child({ exitsOnTreeKill: false });
    let checks = 0;
    const exited = () => s.state.treeKills.length > 0 && ++checks > 5;
    const result = await endSession(s.child, exited, { platform: "win32", kill: s.kill, clock: clock() });
    expect(result).toEqual({ how: "tree-killed", exited: true });
  });

  it("reports a tree that did not exit within the bound", async () => {
    const s = child({ exitsOnTreeKill: false });
    const result = await endSession(s.child, s.exited, { platform: "win32", kill: s.kill, clock: clock() });
    expect(result).toEqual({ how: "tree-killed", exited: false });
  });

  it("kills only the terminal elsewhere", async () => {
    const s = child();
    const result = await endSession(s.child, s.exited, { platform: "linux", kill: s.kill, clock: clock() });
    expect(s.state.treeKills).toEqual([]);
    expect(result.how).toBe("terminal-killed");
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

  it("clears its folders, answers and ends the session through approval-dialog.mjs", () => {
    expect(source).toContain("clearProbeRoot(ROOT);");
    expect(source).toContain("answer = await answerNo(screen);");
    expect(source).toContain('await keyWhenCursor(screen, "\\r", "yes", 30_000);');
    expect(source).toContain('await keyWhenCursor(screen, "\\u001b", "yes", 30_000);');
    expect(source).toContain("await endSession(child, () => exited);");
  });

  it("sends no key on a timer and removes nothing without retries", () => {
    expect(source).not.toMatch(/child\.write\("\\u001b\[B"\);\s*await sleep/);
    expect(source).not.toMatch(/rmSync\(/);
    expect(source).not.toMatch(/child\.kill\(\)/);
  });
});
