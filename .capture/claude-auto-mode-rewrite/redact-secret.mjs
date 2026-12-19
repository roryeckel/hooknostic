// Redacting the paid run's credential from every record the runner owns, at
// the record's first write. Pure: nothing here starts a process.
//
// The runner holds the token and replaces it exactly (exactRedactor). The hook
// (hook.mjs) and the MCP server (echo-server.mjs) are Claude Code's children:
// they must not be handed the token to find it, since whatever holds it can
// leak it. They get only its SHA-256 digest and length, as command-line
// arguments the runner writes into the scratch project's settings and MCP
// config (digestArgs), and replace every run of token characters whose
// window of that length hashes to the digest (digestRedactor). They never read
// a credential from their own environment.
import { createHash } from "node:crypto";

export const REDACTED = "<redacted-credential>";

/** The characters a token may hold (base64, base64url, and the separators OAuth tokens use). */
export const TOKEN_CHARS = "A-Za-z0-9._~+/=-";
const RUN = new RegExp(`[${TOKEN_CHARS}]+`, "g");
const SHAPE = new RegExp(`^[${TOKEN_CHARS}]{16,}$`);

/** Throws unless `token` can be found by digestRedactor: token characters only, 16 or more. */
export function assertRedactable(token) {
  if (typeof token !== "string" || !SHAPE.test(token)) {
    throw new Error(`the token must be 16 or more of [${TOKEN_CHARS}] so the hook and MCP server can redact it by digest`);
  }
}

const sha256 = (text) => createHash("sha256").update(text, "utf8").digest("hex");

/** The arguments that tell the hook and the MCP server what to redact, without the token. */
export function digestArgs(token) {
  assertRedactable(token);
  return ["--redact-sha256", sha256(token), "--redact-length", String(token.length)];
}

/** `argv` split into the digest arguments (or null) and the rest. */
export function readDigestArgs(argv) {
  const rest = [];
  let digest;
  let length;
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === "--redact-sha256") digest = argv[(index += 1)];
    else if (argv[index] === "--redact-length") length = Number(argv[(index += 1)]);
    else rest.push(argv[index]);
  }
  if (digest === undefined && length === undefined) return { target: null, rest };
  if (!/^[0-9a-f]{64}$/.test(digest ?? "") || !Number.isInteger(length) || length < 16) {
    throw new Error("--redact-sha256 needs a SHA-256 hex digest and --redact-length a length of 16 or more");
  }
  return { target: { digest, length }, rest };
}

/** `text` with every occurrence of the token whose digest and length are `target` replaced. */
export function digestRedactor(target) {
  if (target === null) return (text) => String(text);
  const { digest, length } = target;
  return (text) =>
    String(text).replace(RUN, (run) => {
      if (run.length < length) return run;
      let out = "";
      let from = 0;
      for (let at = 0; at + length <= run.length; ) {
        if (sha256(run.slice(at, at + length)) === digest) {
          out += run.slice(from, at) + REDACTED;
          at += length;
          from = at;
        } else {
          at += 1;
        }
      }
      return out + run.slice(from);
    });
}

/** The runner's own redaction: it holds the token, so it replaces it exactly. */
export function exactRedactor(token) {
  return token === undefined ? (text) => String(text) : (text) => String(text).replaceAll(token, REDACTED);
}
