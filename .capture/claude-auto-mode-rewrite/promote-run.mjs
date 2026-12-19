// One run's entry in observations-<version>.json, built from that run's own
// folder (promote.mjs writes the file). Kept apart from promote.mjs, which
// writes into the checkout when it runs, so a test can build an entry alone.
//
// The entry is redacted once more before it is returned: a paid run records
// its token's digest and length (summary.redaction; never the token), and any
// run of token characters matching them is replaced (redact-secret.mjs).
// The runner already wrote every input redacted; this is the last check
// before anything reaches the committed file.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { digestRedactor } from "./redact-secret.mjs";

const rows = (path) =>
  existsSync(path)
    ? readFileSync(path, "utf8")
        .split("\n")
        .filter((line) => line.trim() !== "")
        .map((line) => JSON.parse(line))
    : [];

/** One of the run's own screens, as lines; missing is an error once the prompt went out. */
const screenLines = (dir, summary, name) => {
  const file = join(dir, `screen-${name}.txt`);
  if (existsSync(file)) return readFileSync(file, "utf8").split("\n");
  if (summary.promptSent) throw new Error(`${file} is missing: promote reads each run's screens from its own directory`);
  return [];
};

/** The entry for the run in `dir`, whose summary.raw.json is `summary`. */
export function runEntry(dir, summary) {
  const transcript = rows(join(dir, "transcript.jsonl"));
  const messages = [
    ...new Map(transcript.filter((entry) => entry.type === "assistant" && entry.message?.usage).map((entry) => [entry.message.id, entry.message])).values(),
  ];
  const usage = messages.map(({ id, model, usage: u }) => ({
    id,
    model,
    input_tokens: u.input_tokens ?? 0,
    output_tokens: u.output_tokens ?? 0,
    cache_creation_input_tokens: u.cache_creation_input_tokens ?? 0,
    cache_read_input_tokens: u.cache_read_input_tokens ?? 0,
  }));
  const totals = usage.reduce(
    (sum, u) => Object.fromEntries(Object.keys(sum).map((key) => [key, sum[key] + u[key]])),
    { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
  );
  const finalText = transcript
    .filter((entry) => entry.type === "assistant")
    .flatMap((entry) => (Array.isArray(entry.message?.content) ? entry.message.content : []))
    .filter((part) => part?.type === "text")
    .map((part) => part.text);
  const cost = screenLines(dir, summary, "cost")
    .map((line) => line.trim())
    .filter((line) => /^(Estimated cost|Total duration|claude-|hooknostic-)/.test(line));
  const afterTurn = screenLines(dir, summary, "afterTurn")
    .map((line) => line.trimEnd())
    .filter((line) => /Bash\(|Not run|Allowed by auto mode|⎿\s+HKN-|auto mode on|Update installed|mcp__|hkn_echo/.test(line));
  const entry = {
    ...(summary.binary === undefined ? {} : { binary: summary.binary }),
    command: summary.command,
    env: summary.env,
    prompt: summary.prompt,
    ...(summary.featureFlags == null ? {} : { featureFlags: summary.featureFlags }),
    ...(summary.autoModeServerBeforePrompt === undefined ? {} : { autoModeServerBeforePrompt: summary.autoModeServerBeforePrompt }),
    ...(summary.autoModeServerAfterTurn === undefined ? {} : { autoModeServerAfterTurn: summary.autoModeServerAfterTurn }),
    ...(summary.otherBilledModels === undefined ? {} : { otherBilledModels: summary.otherBilledModels }),
    promptSent: summary.promptSent,
    exitedOnItsOwn: summary.exitedOnItsOwn,
    ...(summary.error ? { error: summary.error } : {}),
    preToolUse: summary.preToolUse,
    postToolUse: summary.postToolUse.map(({ tool, input, response }) => ({ tool, input, response })),
    permissionDenied: summary.permissionDenied.map(({ tool_name, tool_input, reason, permission_mode }) => ({ tool_name, tool_input, reason, permission_mode })),
    permissionRequest: summary.permissionRequest,
    mcpServerRan: summary.mcpServerRan,
    toolUses: summary.toolUses,
    toolResults: summary.toolResults,
    denialTextSeen: summary.denialTextSeen,
    finalText,
    screenAfterTurn: afterTurn,
    usagePerMessage: usage,
    totals,
    costScreen: cost,
    configChanges: summary.configChanges,
    ...(summary.realHomeChanges === undefined ? {} : { realHomeChanges: summary.realHomeChanges, pinnedBinaryUnchanged: summary.pinnedBinaryUnchanged }),
  };
  return JSON.parse(digestRedactor(summary.redaction ?? null)(JSON.stringify(entry)));
}
