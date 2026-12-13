// Text for one cell of a Markdown table row, as docs/harness-support.md renders
// record text, rationales and summaries (scripts/generate-harness-support.mjs).
// The capability-evidence audit's report escapes its own cells.
//
// A `|` in the text would end the cell, even inside a code span (GitHub
// Flavored Markdown splits the row first), so each one not already escaped
// becomes `\|`, which renders as `|` in text and in code spans alike. A row is
// one line, so a line break becomes a space.

/** @param {unknown} text */
export function tableCell(text) {
  return String(text)
    .replace(/\r?\n/g, " ")
    .replace(/(?<!\\)\|/g, "\\|");
}

/**
 * The cells of one Markdown table row, split at each unescaped `|` the way a
 * renderer does, without the outer pipes. For checking generated tables.
 *
 * @param {string} row
 */
export function tableCells(row) {
  return row
    .trim()
    .replace(/^\|/, "")
    .replace(/(?<!\\)\|$/, "")
    .split(/(?<!\\)\|/)
    .map((cell) => cell.trim());
}
