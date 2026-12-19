// The Copilot surface probe's agent file survives any scratch path: the YAML
// frontmatter parses, and each shell command it holds splits back into the
// exact command and arguments the probe meant (.capture/copilot/hook-files.mjs).
import { createRequire } from "node:module";

import { describe, expect, it } from "vitest";

import { scopedStopAgentFile } from "../.capture/copilot/hook-files.mjs";

// The workspace's YAML parser, from a package that depends on it.
const { parse } = createRequire(new URL("../packages/core/package.json", import.meta.url))("yaml");

/** POSIX sh words: single-quoted runs, backslash-escaped characters, unquoted text. */
function shWords(command) {
  const words = [];
  let word;
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index];
    if (char === " ") {
      if (word !== undefined) words.push(word);
      word = undefined;
    } else if (char === "'") {
      const end = command.indexOf("'", index + 1);
      if (end === -1) throw new Error(`unterminated quote in ${command}`);
      word = (word ?? "") + command.slice(index + 1, end);
      index = end;
    } else if (char === "\\") {
      word = (word ?? "") + command[index + 1];
      index += 1;
    } else if (char === '"') {
      throw new Error(`a double quote outside single quotes would be read by the shell: ${command}`);
    } else {
      word = (word ?? "") + char;
    }
  }
  if (word !== undefined) words.push(word);
  return words;
}

/** PowerShell `& 'a' 'b'`: the call operator, then single-quoted words with '' for a quote. */
function powershellWords(command) {
  expect(command.startsWith("& ")).toBe(true);
  const words = [];
  const pattern = /'((?:[^']|'')*)'(?: |$)/y;
  pattern.lastIndex = 2;
  while (pattern.lastIndex < command.length) {
    const match = pattern.exec(command);
    if (match === null) throw new Error(`not a list of single-quoted words: ${command}`);
    words.push(match[1].replaceAll("''", "'"));
  }
  return words;
}

describe("the scoped Stop agent file", () => {
  it.each([
    ["an apostrophe", "C:\\scratch\\it's here"],
    ["a backslash and a double quote", '/tmp/scr"atch\\dir'],
    ["all three, a colon and a hash", '/tmp/it\'s \\ "q": #x'],
  ])("parses with %s in the scratch path", (_label, root) => {
    const parts = [
      "node",
      `${root}/answer.mjs`,
      `${root}/answer-log.jsonl`,
      "scoped-Stop",
      `${root}/answer-specs.json`,
    ];
    const file = scopedStopAgentFile(parts);
    const frontmatter = /^---\n([\s\S]*?)\n---\n/.exec(file)?.[1];
    expect(frontmatter).toBeTypeOf("string");
    const agent = parse(frontmatter);
    expect(agent.name).toBe("probe");
    const [hook] = agent.hooks.Stop;
    expect(hook.type).toBe("command");
    expect(shWords(hook.command)).toEqual(parts);
    expect(powershellWords(hook.windows)).toEqual(parts);
  });
});
