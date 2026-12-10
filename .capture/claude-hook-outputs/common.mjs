// Shared plumbing for the probes in this directory (and the Claude probes
// beside it that import it). See README.md.
//
// Every probe runs the real Claude Code binary against the repository's
// loopback playback model (packages/cli/test/harness-playback.ts): no
// credentials, no model spend. Hooks are user-settings command hooks in an
// isolated CLAUDE_CONFIG_DIR. One hook script (hook.mjs, written per run) tees
// the stdin payload of every dispatch and answers from answers.json, keyed by a
// per-entry label, so a probe states exactly what each hook emitted.
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { homedir, tmpdir, userInfo } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { assertInsideScratch, cleanEnv, isolatedHome, runnerArgs, withValues } from "./environment.mjs";
import { claudeBinary, claudeVersion, HOOK, hooksBlock, prepareRun } from "./run.mjs";

export { assertInsideScratch, claudeBinary, claudeVersion, cleanEnv, HOOK, hooksBlock, isolatedHome, prepareRun, runnerArgs, withValues };
export const REPO = resolve(fileURLToPath(new URL("../..", import.meta.url)));
register(new URL("../../scripts/ts-resolve-hook.mjs", import.meta.url).href);
export const { describeTools, runProcess, startModelPlayback } = await import(
  pathToFileURL(join(REPO, "packages/cli/test/harness-playback.ts")).href
);

/**
 * The playback pty lane's environment rule (withoutClaudeSession in
 * harness-playback.test.ts): no model credentials, no enclosing Claude
 * session's variables except the Windows shell locator, in any spelling on
 * Windows (cleanEnv, environment.mjs), then the loopback.
 */
export function probeEnv(baseUrl, configDir, extra = {}) {
  return withValues(cleanEnv(), {
    CLAUDE_CONFIG_DIR: configDir,
    ANTHROPIC_API_KEY: "hooknostic-playback",
    ANTHROPIC_BASE_URL: baseUrl,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    CLAUDE_CODE_DISABLE_UNKNOWN_MODEL_WINDOW_ENFORCEMENT: "1",
    DISABLE_AUTOUPDATER: "1",
    DISABLE_TELEMETRY: "1",
    ...extra,
  });
}

export function readLabel(captured, label) {
  const path = join(captured, `${label}.jsonl`);
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line));
}

/** Which recorded model requests carry `needle` anywhere in their JSON, with a little surrounding text. */
export function requestsCarrying(requests, needle) {
  return requests.flatMap((request, index) => {
    const text = JSON.stringify(request);
    const at = text.indexOf(needle);
    return at === -1 ? [] : [{ index, excerpt: redact(text.slice(Math.max(0, at - 240), at + needle.length + 80)) }];
  });
}

/** Every tool_result block the recorded requests carry, in order, with the request it came in. */
export function toolResults(requests) {
  return requests.flatMap((request, index) =>
    (Array.isArray(request?.messages) ? request.messages : [])
      .flatMap((message) => (Array.isArray(message?.content) ? message.content : []))
      .filter((part) => part?.type === "tool_result")
      .map((part) => ({ index, tool_use_id: part.tool_use_id, content: part.content, is_error: part.is_error })),
  );
}

const { capturingHomes, redactHomes, unredactedHomes } = await import(
  pathToFileURL(join(REPO, "scripts/redact-capture.mjs")).href
);
const homes = capturingHomes({ home: homedir(), temp: tmpdir(), realpath: realpathSync.native });
const account = userInfo().username;

/**
 * The capture skill's one redaction, through the shared fail-closed module
 * (scripts/redact-capture.mjs, as .capture/file-tools/promote.mjs uses it):
 * the account segment of the home path becomes `user`, and Claude's mangled
 * project directory (`C--Users-<name>-…`) gets the same rewrite. Throws if
 * the account survives.
 */
export function redact(text) {
  const { text: redacted, nearMisses } = redactHomes(String(text), homes);
  if (nearMisses.length > 0) throw new Error(`ambiguous home paths, review by hand: ${nearMisses.join(", ")}`);
  const out = redacted.replaceAll(`-Users-${account}-`, "-Users-user-");
  if (unredactedHomes(out, homes).length > 0 || out.includes(account)) {
    throw new Error("the capturing account survived redaction");
  }
  return out;
}

export function outDir(...parts) {
  const root = resolve(process.env["HKN_PROBE_OUT"] ?? join(REPO, ".capture/claude-hook-outputs/captured"));
  const path = join(root, ...parts);
  mkdirSync(path, { recursive: true });
  return path;
}

/** The folder runs go in, `runnerArgs(...).scratch`, created if missing. */
export function scratchRoot(root) {
  mkdirSync(root, { recursive: true });
  return root;
}

export function writeJson(path, value) {
  writeFileSync(path, redact(JSON.stringify(value, null, 2)) + "\n", "utf8");
}

/** A marker file's content, or null when the scripted command never wrote it. */
export function readMarker(project, name) {
  const path = join(project, name);
  return existsSync(path) ? readFileSync(path, "utf8") : null;
}
