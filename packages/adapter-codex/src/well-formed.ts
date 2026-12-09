/**
 * Codex parses every hook reply with serde_json, which refuses an unpaired
 * surrogate escape (`\ud83d` with no low half), so a reply carrying half an
 * emoji is dropped whole: the context is lost, an explicit deny lets the call
 * run, and under native `onFailure: "block"` an ordinary context hook blocks
 * (.capture/codex-reply-acceptance). `JSON.stringify` writes exactly that
 * escape for a lone surrogate. Claude Code and GitHub Copilot CLI accept such
 * a reply and put U+FFFD in place of the half themselves
 * (.capture/reply-surrogates), so this is the Codex encoder's boundary, not
 * the runtime's.
 */
const LONE_SURROGATE = "[\\ud800-\\udbff](?![\\udc00-\\udfff])|(?<![\\ud800-\\udbff])[\\udc00-\\udfff]";
const EVERY_LONE_SURROGATE = new RegExp(LONE_SURROGATE, "g");
const ANY_LONE_SURROGATE = new RegExp(LONE_SURROGATE);

/** Display text with each unpaired surrogate replaced by U+FFFD, as `String.prototype.toWellFormed` does. */
export function wellFormed(text: string): string {
  return text.replace(EVERY_LONE_SURROGATE, "�");
}

/**
 * Whether any string in plain JSON data, object keys included, holds an
 * unpaired surrogate. It walks arrays by index and objects by own keys, as
 * JSON.stringify does, and never calls a method of the value. Give it plain
 * data, such as dispatch's frozen copy of a rewrite (`copyJsonValue`): a hook's
 * rewrite is judged by that copy, not by the hook's object.
 */
export function hasLoneSurrogate(value: unknown): boolean {
  if (typeof value === "string") return ANY_LONE_SURROGATE.test(value);
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      if (hasLoneSurrogate(value[index])) return true;
    }
    return false;
  }
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      if (ANY_LONE_SURROGATE.test(key) || hasLoneSurrogate(record[key])) return true;
    }
  }
  return false;
}
