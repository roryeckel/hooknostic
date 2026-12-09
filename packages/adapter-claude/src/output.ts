import { CLAUDE_MCP_TOOL } from "./toolmap.js";

/**
 * Lowering a portable `replaceOutput` onto PostToolUse's
 * `hookSpecificOutput.updatedToolOutput`.
 *
 * Claude Code gives the model a replacement only in the tool's own output
 * shape. Anything else it ignores without a word and gives the model the
 * original (.capture/claude-hook-outputs, 2.1.238 and 2.1.337): for Bash a
 * bare string, `{stdout}` alone, a foreign object and the MCP-only
 * `updatedMCPToolOutput` all left the original in place; for Read a string
 * did. An MCP tool takes a string or content blocks; an object reached the
 * model JSON-encoded on 2.1.337 and failed the call on 2.1.238.
 */
export type ClaudeOutputEncoding = { output: unknown } | { undeliverable: string };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

/**
 * Content blocks in the one shape a capture established: text blocks that
 * carry their text. Anything else in an array (a block without its text, an
 * image, an empty list) is JSON-encoded instead: 2.1.238 failed the call on
 * `[{type: "text"}]`, its sizing path reading `text.length`
 * (.capture/claude-hook-outputs).
 */
function isTextBlocks(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every((block) => isPlainObject(block) && block["type"] === "text" && typeof block["text"] === "string")
  );
}

/**
 * Where a string replacement lands in a built-in tool's captured output shape,
 * read from the live `tool_response` so no key is invented. A tool not listed
 * here is uncaptured, and a string for it is declined rather than guessed into
 * a shape.
 *
 * Bash: an allowlisted result, never the original spread. Its `tool_response`
 * can carry other channels to the original result, `structuredContent` and a
 * `persistedOutputPath`, which Claude's Bash renderers can use in place of
 * `stdout`; carried over, a redaction would still deliver what it hid. The
 * replacement is the form that reached the model on 2.1.238 and 2.1.337:
 * `stdout` the replacement, `stderr` intentionally empty, the original's
 * `interrupted` flag, and `isImage: false` (optional in both builds' schemas;
 * a replacement without it reached the model too).
 *
 * Read: a text file's `file.content` (its line counts stay the original's, as
 * they did in the capture that reached the model).
 */
const STRING_SHAPES: Readonly<Record<string, (response: Record<string, unknown>, text: string) => unknown>> = {
  Bash: (response, text) =>
    typeof response["stdout"] === "string"
      ? { stdout: text, stderr: "", interrupted: response["interrupted"] === true, isImage: false }
      : undefined,
  Read: (response, text) => {
    const file = response["file"];
    return response["type"] === "text" && isPlainObject(file) && typeof file["content"] === "string"
      ? { ...response, file: { ...file, content: text } }
      : undefined;
  },
};

/**
 * The Bash result fields the adapter passes through, each with the type both
 * builds' Bash output schemas give it (read from the 2.1.238 and 2.1.337
 * binaries): `stdout` and `stderr` required strings, `interrupted` a required
 * boolean, `isImage` and `noOutputExpected` optional booleans.
 */
const BASH_RESULT_FIELDS: Readonly<Record<string, { type: "string" | "boolean"; required: boolean }>> = {
  stdout: { type: "string", required: true },
  stderr: { type: "string", required: true },
  interrupted: { type: "boolean", required: true },
  isImage: { type: "boolean", required: false },
  noOutputExpected: { type: "boolean", required: false },
};

/**
 * A Bash result object the adapter can vouch for. Claude Code ignores an
 * object that fails the schema and the model reads the original: `{stdout}`
 * alone, `{stdout, stderr}`, a foreign `{text}` and an otherwise valid result
 * with `noOutputExpected: "no"` all did on both builds
 * (.capture/claude-hook-outputs). Any field outside BASH_RESULT_FIELDS is
 * refused too. The two builds strip a field their schema does not name
 * (captured), but they name different optional fields (2.1.337 has some
 * 2.1.238 lacks) and the builds between and after are unread, so a field the
 * adapter cannot check against every build is one it cannot promise Claude
 * takes; several, such as `persistedOutputPath`, would also point at the
 * original result.
 */
function isBashResult(value: Record<string, unknown>): boolean {
  return (
    Object.entries(BASH_RESULT_FIELDS).every(([field, { type, required }]) =>
      value[field] === undefined ? !required : typeof value[field] === type,
    ) && Object.keys(value).every((field) => Object.hasOwn(BASH_RESULT_FIELDS, field))
  );
}

export function encodeClaudeToolOutput(nativeEvent: unknown, value: unknown): ClaudeOutputEncoding {
  const payload = isPlainObject(nativeEvent) ? nativeEvent : {};
  const tool = typeof payload["tool_name"] === "string" ? payload["tool_name"] : "";
  if (CLAUDE_MCP_TOOL.test(tool)) {
    if (typeof value === "string" || isTextBlocks(value)) return { output: value };
    // The text other adapters send for a non-string (Copilot, OpenCode).
    return { output: JSON.stringify(value) ?? "" };
  }
  // The author's own native shape; Claude decides whether it matches, except
  // where a capture shows which objects it ignores.
  if (isPlainObject(value)) {
    if (tool === "Bash" && !isBashResult(value)) {
      return {
        undeliverable:
          "Claude Code takes a Bash replacement object only with stdout and stderr strings and an interrupted " +
          "boolean, and the adapter passes only those and the optional isImage and noOutputExpected booleans, " +
          "each checked against both captured builds' schemas; this one is not that, so it was not sent and the " +
          "original output reaches the model",
      };
    }
    return { output: value };
  }
  const response = payload["tool_response"];
  const shaped =
    typeof value === "string" && isPlainObject(response) && Object.hasOwn(STRING_SHAPES, tool)
      ? STRING_SHAPES[tool]!(response, value)
      : undefined;
  if (shaped !== undefined) return { output: shaped };
  return {
    undeliverable:
      `Claude Code replaces ${tool || "this tool"}'s output only with a value in that tool's own ` +
      "output shape, which this replacement is not; it was not sent, so the original output reaches the model",
  };
}
