// Promote probe-sessions.mjs captures into the reference fixture directory,
// with account redaction. Each fixture is one captured native invocation
// `{event, ctx}`, exactly as the tee recorded it. Run from the repository root:
//   node --experimental-strip-types .capture/pi/promote-sessions.mjs
// then regenerate canonicals with make-canonical.mjs.
//
// `--later <version>` promotes a later build of the same line instead, for a
// payload that build changed (fixtures/pi/<dir>/README.md): only LATER_CASES,
// each written as `<fixture>-<major>.<minor>.input.json` beside the reference
// build's own, with an `.enrichment.json` naming its build (`harnessVersion`)
// for canonical generation and replay. The build must be newer than the
// reference build and inside the fixture directory's profile range, and no
// existing file is replaced (promote-later.mjs). HKN_PI_SESSION_OUTPUT names
// the capture folder, as for probe-sessions.mjs; the default is
// captured-sessions/win32.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { createRedaction } from "../shell-dialects/redaction.mjs";
import { laterBuild, laterSuffix, writeNewFiles } from "./promote-later.mjs";

register(new URL("../../scripts/ts-resolve-hook.mjs", import.meta.url).href);
const { piHarness } = await import("../../packages/adapter-pi/src/harness.ts");
const { piCapabilityProfiles } = await import("../../packages/adapter-pi/src/profile.ts");
const here = fileURLToPath(new URL("./", import.meta.url));
const fixtures = fileURLToPath(new URL(`../../fixtures/pi/${piHarness.fixtureDir}/`, import.meta.url));
const base = resolve(process.env.HKN_PI_SESSION_OUTPUT ?? join(here, "captured-sessions", "win32"));
const laterAt = process.argv.indexOf("--later");
/** The profile whose captured record names this fixture directory. */
const profile = piCapabilityProfiles.find((candidate) =>
  candidate.source.validatedOn.some(
    (record) => record.method === "captured" && record.artifact === `fixtures/pi/${piHarness.fixtureDir}`,
  ),
);
if (profile === undefined) throw new Error(`No profile records fixtures/pi/${piHarness.fixtureDir}`);
const later =
  laterAt === -1
    ? undefined
    : laterBuild(process.argv[laterAt + 1], { referenceVersion: piHarness.referenceVersion, range: profile.range });
const build = later ?? piHarness.referenceVersion;
const suffix = later === undefined ? "" : laterSuffix(later);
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

/** A later build's files, written together once every case has been read. */
const laterFiles = new Map();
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
  const text = redaction.published(JSON.stringify(redaction.redact(payload), null, 2) + "\n");
  if (later !== undefined) {
    laterFiles.set(join(fixtures, `${fixture}.input.json`), text);
    laterFiles.set(join(fixtures, `${fixture}.enrichment.json`), `${JSON.stringify({ harnessVersion: later }, null, 2)}\n`);
    continue;
  }
  writeFileSync(join(fixtures, `${fixture}.input.json`), text);
  console.log(`wrote ${fixture}.input.json`);
}
if (later !== undefined) {
  writeNewFiles(laterFiles);
  for (const path of laterFiles.keys()) console.log(`wrote ${path.slice(fixtures.length)}`);
}
