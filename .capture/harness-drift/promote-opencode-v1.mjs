#!/usr/bin/env node
// Promote a reviewed opencode-v1 drift artifact to fixtures: one verbatim
// envelope per drifted variant with any capturing account redacted, plus the
// canonical event today's decoder produces from it.
//
//   gh run download <run-id> -n drift-verdict-opencode-v1 -D <dir>
//   node --experimental-strip-types .capture/harness-drift/promote-opencode-v1.mjs <dir>
//
// Only for a playback-transport artifact a human has reviewed: the envelopes
// are the harness's own, the model side (and so argument values) is scripted.
//
// `--recheck` instead decodes the committed inputs the same way and exits 1
// unless each canonical comes out byte for byte as committed.
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { homedir, tmpdir, userInfo } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { capturingHomes, redactHomes, unredactedHomes } from "../../scripts/redact-capture.mjs";

const REPO = resolve(fileURLToPath(new URL("../..", import.meta.url)));
register(new URL("../../scripts/ts-resolve-hook.mjs", import.meta.url).href);
const { opencodeAdapter } = await import("../../packages/adapter-opencode/src/index.ts");
const { opencodeHarness } = await import("../../packages/adapter-opencode/src/harness.ts");
const { resolveTargetAdapter } = await import("../../packages/core/src/index.ts");

const STEMS = ["chat-message", "session-created", "session-idle", "tool-before", "tool-after"];

// fixtures/opencode/1.18 is decoded for the recommended range, the range the
// adapter contract reads it against, as a shim built for it decodes: the model
// sources included (ADR-0049).
const RANGE = opencodeHarness.recommendedRange;
const v1 = resolveTargetAdapter(opencodeAdapter(), { id: "opencode", version: RANGE, delivery: "project", output: "." })
  .adapter;
const decode = (row) =>
  v1.runtime.decode(row, { targetId: "opencode", harnessVersion: opencodeHarness.referenceVersion, targetRange: RANGE });

async function canonicalText(input) {
  const { raw, ...canonical } = await decode(input);
  void raw;
  delete canonical.harness.version;
  return JSON.stringify(canonical, null, 2) + "\n";
}

if (process.argv[2] === "--recheck") {
  const fixtures = join(REPO, "fixtures/opencode/1.18");
  let differs = false;
  for (const stem of STEMS) {
    const input = JSON.parse(readFileSync(join(fixtures, `${stem}.input.json`), "utf8"));
    const same = (await canonicalText(input)) === readFileSync(join(fixtures, `${stem}.canonical.json`), "utf8");
    console.log(`${same ? "same" : "DIFFERS"} fixtures/opencode/1.18/${stem}.canonical.json`);
    differs ||= !same;
  }
  process.exit(differs ? 1 : 0);
}

const artifact = process.argv[2];
if (artifact === undefined) throw new Error("usage: promote-opencode-v1.mjs <downloaded artifact dir> | --recheck");
const CAPTURED = join(resolve(artifact), "captured-opencode-v1");
const homes = capturingHomes({ home: homedir(), temp: tmpdir(), realpath: realpathSync.native });
const username = userInfo().username;

// The artifact was captured on another machine (a CI container runs as
// `node`), so this machine's home and username are not the only accounts
// that can appear: any home-directory segment other than the redacted `user`
// fails the promotion. Matched on JSON text, where a Windows backslash is `\\`.
const FOREIGN_HOME = /(?:\/home\/|\/Users\/|\\\\Users\\\\)([^/\\"]+)/g;

/** Fail-closed redaction (scripts/redact-capture.mjs), as .capture/file-tools/promote.mjs. */
function redact(text, stem) {
  const { text: redacted, nearMisses } = redactHomes(text, homes);
  if (nearMisses.length > 0) throw new Error(`${stem}: ambiguous home paths, review by hand: ${nearMisses.join(", ")}`);
  if (unredactedHomes(redacted, homes).length > 0 || redacted.includes(username)) {
    throw new Error(`${stem}: the capturing account survived redaction`);
  }
  const foreign = [...redacted.matchAll(FOREIGN_HOME)].map((m) => m[1]).filter((name) => name !== "user");
  if (foreign.length > 0) {
    throw new Error(`${stem}: home paths of another account, redact by hand: ${[...new Set(foreign)].join(", ")}`);
  }
  return redacted;
}

function first(file, predicate) {
  const path = join(CAPTURED, file);
  if (!existsSync(path)) throw new Error(`missing capture ${path}`);
  const row = readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
    .find(predicate);
  if (row === undefined) throw new Error(`${file}: no matching row`);
  return row;
}

// Select, redact, and decode every case before writing anything, so a missing
// capture or a decode failure leaves the fixtures untouched rather than an
// input paired with a stale canonical or a partly promoted set.
const selected = {
  "chat-message": ["chat.message.jsonl", () => true],
  "session-created": ["event.jsonl", (r) => r.input?.event?.type === "session.created"],
  "session-idle": ["event.jsonl", (r) => r.input?.event?.type === "session.idle"],
  "tool-before": ["tool.execute.before.jsonl", (r) => r.input?.tool === "bash"],
  "tool-after": ["tool.execute.after.jsonl", (r) => r.input?.tool === "bash"],
};
const staged = await Promise.all(
  STEMS.map(async (stem) => {
    const [file, predicate] = selected[stem];
    const input = redact(JSON.stringify(first(file, predicate), null, 2), stem) + "\n";
    return { stem, input, canonical: await canonicalText(JSON.parse(input)) };
  }),
);

for (const { stem, input, canonical } of staged) {
  writeFileSync(join(REPO, "fixtures/opencode/1.18", `${stem}.input.json`), input, "utf8");
  writeFileSync(join(REPO, "fixtures/opencode/1.18", `${stem}.canonical.json`), canonical, "utf8");
  console.log(`fixtures/opencode/1.18/${stem}`);
}
