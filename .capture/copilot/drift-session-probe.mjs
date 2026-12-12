// The drift lane's own Copilot session, in both spellings.
//
// usage, inside the drift job's phase-2 container (README, "The drift session
// in both spellings"):
//   node --experimental-strip-types .capture/copilot/drift-session-probe.mjs --scratch <dir>
//
// --scratch is required and read as the other Copilot capture runners read it
// (scratch-option.mjs, .capture/README.md); any other argument gets the usage
// message, before anything loads or starts.
//
// Drives the session scripts/drive-capture-session.mjs drives for copilot (its
// prepareScratch, the "rewrite" playback on openai-chat, and driveCopilot) and
// adds a PascalCase tee entry beside its camelCase ones, so one session yields
// both spellings of the payloads the lane compares. As the driver does with a
// given --scratch, it works in a fresh <dir>/copilot-XXXXXX folder
// (freshRunFolder), printed first, so nothing already in <dir> is emptied.
// driveCopilot starts the harness through the driver's checked launch
// (driveLaunch), with its own COPILOT_HOME. Writes the tees to
// <run>/captured/ and, in surface-probe.mjs's readCaptured shape,
// <run>/captured.json, which `surface-probe.mjs promote` reads once copied to
// captured/surface/<build>/drift-session/.
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { freshRunFolder } from "../../scripts/drive-capture-session-utils.mjs";
import { takeScratch } from "./scratch-option.mjs";

const USAGE = "usage: drift-session-probe.mjs --scratch <dir>";
let parsed;
try {
  parsed = takeScratch(process.argv.slice(2));
} catch (error) {
  console.error(`${error.message}\n${USAGE}`);
  process.exit(2);
}
if (parsed.scratch === undefined || parsed.rest.length > 0) {
  console.error(USAGE);
  process.exit(2);
}
const scratchArg = parsed.scratch;
const drive = await import(new URL("../../scripts/drive-capture-session.mjs", import.meta.url).href);
const { startModelPlayback } = await import(
  new URL("../../packages/cli/test/harness-playback.ts", import.meta.url).href
);

const scratch = drive.prepareScratch(
  fileURLToPath(new URL("../..", import.meta.url)),
  "copilot",
  freshRunFolder(scratchArg, "copilot"),
);
console.log(`run folder: ${scratch}`);
const hooksPath = join(scratch, ".github", "hooks", "drift.json");
const config = JSON.parse(readFileSync(hooksPath, "utf8"));
const tee = (label) => ({
  type: "command",
  exec: "node",
  args: [join(scratch, "capture-tee.mjs"), join(scratch, "captured"), label, "", "0"],
  timeoutSec: 30,
});
for (const event of [
  "SessionStart",
  "SessionEnd",
  "UserPromptSubmit",
  "PreToolUse",
  "PermissionRequest",
  "PostToolUse",
  "PostToolUseFailure",
  "Stop",
]) {
  config.hooks[event] = [tee(`pascal-${event}`)];
}
writeFileSync(hooksPath, `${JSON.stringify(config, null, 2)}\n`);

const server = await startModelPlayback("openai-chat", "rewrite");
let result;
try {
  result = await drive.driveCopilot(scratch, { baseUrl: server.baseUrl, name: "hooknostic-playback", key: "playback" });
} finally {
  await server.close();
}
console.log(`harness exit ${result.code}`);
if (result.code !== 0) {
  console.log((result.stdout + result.stderr).slice(-1500));
  process.exit(result.code);
}

const captured = join(scratch, "captured");
const records = Object.fromEntries(
  readdirSync(captured)
    .filter((name) => name.endsWith(".jsonl"))
    .map((name) => [
      name.slice(0, -".jsonl".length),
      readFileSync(join(captured, name), "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          const record = JSON.parse(line);
          return { at: record.at, input: JSON.parse(record.input) };
        }),
    ]),
);
writeFileSync(join(scratch, "captured.json"), `${JSON.stringify(records, null, 2)}\n`);
console.log(`labels: ${Object.keys(records).sort().join(", ")}`);
