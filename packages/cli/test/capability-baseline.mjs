// Writes capability-baseline.json: {family: {range: digest}} for one checkout's
// own profiles and resolver (capability-digest.mjs). The committed file is
// c127b259's, the commit ADR-0049's implementation starts from, made in a
// separate installed and bundled worktree of that commit:
//
//   node --experimental-strip-types packages/cli/test/capability-baseline.mjs \
//     <that worktree> packages/cli/test/capability-digest.mjs packages/cli/test/capability-baseline.json
import { register } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const [root, digestPath, outPath] = process.argv.slice(2);
const at = (path) => pathToFileURL(join(root, path)).href;
register(at("scripts/ts-resolve-hook.mjs"));
const { digestResolution, sweepRanges } = await import(pathToFileURL(digestPath).href);
const { resolveCapabilityMatrix } = await import(at("packages/core/src/index.ts"));
const { claudeCapabilityProfiles, claudeRangeRemediation } = await import(at("packages/adapter-claude/src/index.ts"));
const { codexCapabilityProfiles } = await import(at("packages/adapter-codex/src/index.ts"));
const { copilotCapabilityProfiles } = await import(at("packages/adapter-copilot/src/index.ts"));
const { opencodeCapabilityProfiles, opencodeV2CapabilityProfiles } = await import(
  at("packages/adapter-opencode/src/index.ts")
);
const { piCapabilityProfiles } = await import(at("packages/adapter-pi/src/index.ts"));

const families = {
  claude: [claudeCapabilityProfiles, { rangeRemediation: claudeRangeRemediation }],
  codex: [codexCapabilityProfiles, {}],
  copilot: [copilotCapabilityProfiles, {}],
  opencode: [opencodeCapabilityProfiles, {}],
  "opencode-v2": [opencodeV2CapabilityProfiles, {}],
  pi: [piCapabilityProfiles, {}],
};
const out = {};
for (const [family, [profiles, options]] of Object.entries(families)) {
  out[family] = {};
  for (const range of sweepRanges(profiles)) {
    out[family][range] = digestResolution(resolveCapabilityMatrix(family, profiles, range, options));
  }
}
(await import("node:fs")).writeFileSync(outPath, JSON.stringify(out, null, 2) + "\n");
