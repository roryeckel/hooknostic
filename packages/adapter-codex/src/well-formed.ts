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

/** Whether any string in a JSON value, object keys included, holds an unpaired surrogate. */
export function hasLoneSurrogate(value: unknown): boolean {
  if (typeof value === "string") return ANY_LONE_SURROGATE.test(value);
  if (Array.isArray(value)) return value.some(hasLoneSurrogate);
  if (value !== null && typeof value === "object") {
    return Object.entries(value).some(([key, member]) => hasLoneSurrogate(key) || hasLoneSurrogate(member));
  }
  return false;
}
