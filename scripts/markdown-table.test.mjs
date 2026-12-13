// Table cells in the generated docs: a `|` in record text, a rationale or a
// summary is escaped (scripts/markdown-table.mjs), so it cannot end its cell
// and shift the rest of the row. docs/harness-support.md is checked as
// committed; CI regenerates it and fails on any difference.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { tableCell, tableCells } from "./markdown-table.mjs";

describe("a Markdown table cell", () => {
  it("escapes every pipe once, and keeps the row on one line", () => {
    expect(tableCell("allow|esc")).toBe("allow\\|esc");
    expect(tableCell("a | b | c")).toBe("a \\| b \\| c");
    expect(tableCell("already \\| escaped")).toBe("already \\| escaped");
    expect(tableCell("two\nlines")).toBe("two lines");
    expect(tableCell("plain")).toBe("plain");
  });

  it("splits a row where a renderer does, not at an escaped pipe", () => {
    expect(tableCells("| 1.0.106 | `x` | allow\\|esc mode |")).toEqual(["1.0.106", "`x`", "allow\\|esc mode"]);
    expect(tableCells(`| a | ${tableCell("b|c")} |`)).toHaveLength(2);
  });
});

describe("docs/harness-support.md", () => {
  const doc = readFileSync(fileURLToPath(new URL("../docs/harness-support.md", import.meta.url)), "utf8");

  it("has, in every table, as many cells in each row as in its header", () => {
    const lines = doc.split("\n");
    const misshapen = [];
    let width;
    for (const [index, line] of lines.entries()) {
      if (!line.startsWith("|")) {
        width = undefined;
        continue;
      }
      const cells = tableCells(line).length;
      if (width === undefined) width = cells;
      else if (cells !== width) misshapen.push(`line ${index + 1}: ${cells} cells, header ${width}`);
    }
    expect(misshapen).toEqual([]);
  });
});
