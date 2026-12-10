#!/usr/bin/env node
// Reviewed captures -> fixtures. Reads drive.mjs's git-ignored
// captured/<version>/<scenario>/tee.json, redacts the capturing account name to
// `user`, and writes <stem>.input.json plus, for an event the adapter maps, the
// canonical (decodeCodex minus raw and harness.version, which the decode test
// supplies). A declined event gets an input only.
//
//   node --experimental-strip-types .capture/codex-model-request/promote.mjs
import { readFileSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { userInfo } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO = resolve(fileURLToPath(new URL("../..", import.meta.url)));
register(new URL("../../scripts/ts-resolve-hook.mjs", import.meta.url).href);
const { CodexDecodeError, decodeCodex } = await import(
  pathToFileURL(join(REPO, "packages/adapter-codex/src/decode.ts")).href
);

/** stem -> where it was captured: fixture dir, build, scenario, tee label, and which occurrence. */
const PROMOTIONS = {
  "pre-model-request-sampling": { dir: "0.171", version: "0.175.0", scenario: "cadence", label: "PreModelRequest", index: 0 },
  "pre-model-request-compaction": { dir: "0.171", version: "0.175.0", scenario: "compact", label: "PreModelRequest", index: 1 },
  "pre-model-request-retry": { dir: "0.171", version: "0.175.0", scenario: "retry", label: "PreModelRequest", index: 1 },
  "post-model-request": { dir: "0.171", version: "0.175.0", scenario: "cadence", label: "PostModelRequest", index: 0 },
  "pre-compact-auto": { dir: "0.148", version: "0.148.0", scenario: "compact", label: "PreCompact", index: 0 },
  "post-compact-auto": { dir: "0.148", version: "0.148.0", scenario: "compact", label: "PostCompact", index: 0 },
};

const account = userInfo().username;
const redact = (value) =>
  JSON.parse(
    JSON.stringify(value)
      .split(`\\\\Users\\\\${account}\\\\`)
      .join("\\\\Users\\\\user\\\\"),
  );

/** The canonical's conventional key order: schemaVersion, event, harness, session, correlation, then the rest. */
function canonicalOf(decoded) {
  const { raw: _raw, schemaVersion, event, harness, session, correlation, ...rest } = decoded;
  const { version: _version, ...harnessWithoutVersion } = harness;
  return { schemaVersion, event, harness: harnessWithoutVersion, session, correlation, ...rest };
}

for (const [stem, spec] of Object.entries(PROMOTIONS)) {
  const tee = JSON.parse(
    readFileSync(join(REPO, ".capture/codex-model-request/captured", spec.version, spec.scenario, "tee.json"), "utf8"),
  );
  const entry = tee.filter((record) => record.label === spec.label)[spec.index];
  if (entry === undefined) throw new Error(`${stem}: no ${spec.label}[${spec.index}] in ${spec.version}/${spec.scenario}`);
  const input = redact(entry.received);
  if (JSON.stringify(input).includes(account)) throw new Error(`${stem}: account name survived redaction`);
  const fixtures = join(REPO, "fixtures/codex", spec.dir);
  writeFileSync(join(fixtures, `${stem}.input.json`), `${JSON.stringify(input, null, 2)}\n`);
  try {
    const decoded = decodeCodex(input, { targetId: "codex" });
    writeFileSync(join(fixtures, `${stem}.canonical.json`), `${JSON.stringify(canonicalOf(decoded), null, 2)}\n`);
    console.log(`${stem}: input + canonical (${decoded.event})`);
  } catch (error) {
    if (!(error instanceof CodexDecodeError)) throw error;
    console.log(`${stem}: input only (declined: ${error.message})`);
  }
}
