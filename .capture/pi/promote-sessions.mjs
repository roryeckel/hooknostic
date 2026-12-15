// Promote probe-sessions.mjs captures into the reference fixture directory,
// with account redaction. Each fixture is one captured native invocation
// `{event, ctx}`, exactly as the tee recorded it. Run from the repository root:
//   node --experimental-strip-types .capture/pi/promote-sessions.mjs
// then regenerate canonicals with make-canonical.mjs.
//
// `--later <version>` promotes a later build of the same line instead, for a
// payload that build changed (fixtures/pi/<dir>/README.md): only LATER_CASES,
// each written as `<fixture>-<major>.<minor>.input.json` beside the reference
// build's own. HKN_PI_SESSION_OUTPUT names the capture folder, as for
// probe-sessions.mjs; the default is captured-sessions/win32.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { createRedaction } from "../shell-dialects/redaction.mjs";

register(new URL("../../scripts/ts-resolve-hook.mjs", import.meta.url).href);
const { piHarness } = await import("../../packages/adapter-pi/src/harness.ts");
const here = fileURLToPath(new URL("./", import.meta.url));
const fixtures = fileURLToPath(new URL(`../../fixtures/pi/${piHarness.fixtureDir}/`, import.meta.url));
const base = resolve(process.env.HKN_PI_SESSION_OUTPUT ?? join(here, "captured-sessions", "win32"));
const laterAt = process.argv.indexOf("--later");
const later = laterAt === -1 ? undefined : process.argv[laterAt + 1];
if (laterAt !== -1 && (later === undefined || !/^\d+\.\d+\.\d+$/.test(later))) {
  throw new Error("--later needs a version such as 1.10.0");
}
if (later !== undefined && later === piHarness.referenceVersion) {
  throw new Error(`${later} is the reference build: promote it without --later`);
}
const build = later ?? piHarness.referenceVersion;
const suffix = later === undefined ? "" : `-${later.split(".").slice(0, 2).join(".")}`;
const metadata = JSON.parse(readFileSync(join(base, "metadata.json"), "utf8"));
if (metadata.version !== build) throw new Error(`Unexpected harness build: ${metadata.version}`);
const redaction = createRedaction(metadata.account);
redaction.recordCapture(metadata);

/** [fixture, session, native event, pick] -- pick selects one captured invocation. */
const first = (rows) => rows[0];
const custom = (rows) => rows.find((row) => row.event.messageType === "custom");
const CASES = [
  ["session-start", "basic", "session_start", first],
  ["before-agent-start-isolated", "basic", "before_agent_start", first],
  ["context", "basic", "context", first],
  ["tool-call-bash", "basic", "tool_call", first],
  ["tool-result-bash", "basic", "tool_result", first],
  ["agent-settled", "basic", "agent_settled", first],
  ["session-shutdown", "basic", "session_shutdown", first],
  ["tool-call-powershell", "powershell", "tool_call", first],
  ["tool-result-powershell", "powershell", "tool_result", first],
  ["before-agent-start", "populated", "before_agent_start", first],
  ["tool-result-error", "populated", "tool_result", first],
  ["session-before-compact", "compact-run", "session_before_compact", first],
  ["session-compact", "compact-run", "session_compact", first],
  ["session-compact-failed", "compact-cancel", "session_compact_failed", first],
  ["before-agent-start-custom", "continuation", "before_agent_start", custom],
];

/**
 * The cases a later build re-records: 1.10.0 captures carry
 * `systemPromptOptions.model` in every before_agent_start variant (the 1.9.1
 * changelog dates it; 1.3.0 had none).
 */
const LATER_CASES = new Set(["before-agent-start-isolated", "before-agent-start", "before-agent-start-custom"]);

for (const [stem, session, event, pick] of CASES) {
  if (later !== undefined && !LATER_CASES.has(stem)) continue;
  const fixture = `${stem}${suffix}`;
  const dir = join(base, session);
  const observation = JSON.parse(readFileSync(join(dir, "observation.json"), "utf8"));
  redaction.recordCapture(observation);
  if (observation.exitCode !== 0) throw new Error(`Unsuccessful capture: ${session}`);
  if (observation.version !== build) throw new Error(`Unexpected harness build: ${session}`);
  const path = join(dir, "events", `${event}.jsonl`);
  if (!existsSync(path)) throw new Error(`${session}: no ${event} captured`);
  const rows = readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line).payload);
  const payload = pick(rows);
  if (payload === undefined) throw new Error(`${fixture}: no matching ${event} in ${session}`);
  const text = JSON.stringify(redaction.redact(payload), null, 2) + "\n";
  writeFileSync(join(fixtures, `${fixture}.input.json`), redaction.published(text));
  console.log(`wrote ${fixture}.input.json`);
}
