// The screens probe.mjs writes to disk (screen-<name>.txt), captured so a
// value the terminal wrapped is redacted whole. A headless terminal of the
// same size as the session's, fed the same data, is read as logical lines: a
// row xterm marks as the soft-wrapped continuation of the row before
// (IBufferLine.isWrapped) is joined to it, without the newline a row-by-row
// read would insert, before anything is redacted. Only those soft wraps are
// joined; every newline the program printed stays. A logical line that
// starts above the visible rows is read from its first row in the
// scrollback, so a wrapped value is never cut at the top of the screen.
//
// Kept apart from .capture/claude-hook-outputs/pty.mjs, whose runners hold no
// credential and whose row-by-row read stays as it is.
import { mkdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

const requireCli = createRequire(new URL("../../packages/cli/package.json", import.meta.url));
const { Terminal } = requireCli("@xterm/headless");

/** A headless terminal whose visible screen reads as logical lines. */
export function createLogicalScreen({ cols = 110, rows = 34 } = {}) {
  const terminal = new Terminal({ cols, rows, allowProposedApi: true });
  return {
    write: (data) => new Promise((resolveWrite) => terminal.write(data, resolveWrite)),
    /** The visible rows, soft wraps joined, each logical line trimmed at its end only. */
    readLogical: () => {
      const buffer = terminal.buffer.active;
      let first = buffer.baseY;
      // A visible first row that continues a row above starts its line there.
      while (first > 0 && buffer.getLine(first)?.isWrapped) first -= 1;
      const lines = [];
      for (let row = first; row < buffer.baseY + terminal.rows; row += 1) {
        const line = buffer.getLine(row);
        // Untrimmed: a row that wraps on is full, and its last cell belongs to the value.
        const text = line?.translateToString(false) ?? "";
        if (line?.isWrapped && lines.length > 0) lines[lines.length - 1] += text;
        else lines.push(text);
      }
      return lines.map((line) => line.trimEnd()).join("\n");
    },
    dispose: () => terminal.dispose(),
  };
}

/**
 * Write each of `screens` ({ name: text }) to `<dir>/screen-<name>.txt`,
 * `redact` applied to the whole text before the first write.
 */
export function writeScreenCaptures(dir, screens, redact) {
  mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries(screens)) writeFileSync(join(dir, `screen-${name}.txt`), redact(text), "utf8");
}
