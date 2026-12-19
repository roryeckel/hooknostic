#!/usr/bin/env node
// Promote reviewed file-tool captures (drive.mjs output) to fixtures: one
// verbatim hook payload per case with the account name redacted, plus the
// canonical event today's decoder produces from it.
//
//   node --experimental-strip-types .capture/file-tools/promote.mjs [<opencode-v2 capture root>]
//
// The optional argument is the run root that
// `HKN_MODEL_ID=gpt-5-playback .capture/opencode-v2/drive.mjs tools-patch`
// printed ({"root": ...}): a fresh folder under its HKN_CAPTURE_ROOT.
//
// `--recheck` instead decodes the committed inputs of every case the same way
// and exits 1 unless each canonical comes out byte for byte as committed.
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { homedir, tmpdir, userInfo } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { capturingHomes, redactHomes, unredactedHomes } from "../../scripts/redact-capture.mjs";

const REPO = resolve(fileURLToPath(new URL("../..", import.meta.url)));
register(new URL("../../scripts/ts-resolve-hook.mjs", import.meta.url).href);
const { claudeAdapter } = await import("../../packages/adapter-claude/src/index.ts");
const { codexAdapter } = await import("../../packages/adapter-codex/src/index.ts");
const { opencodeAdapter } = await import("../../packages/adapter-opencode/src/index.ts");
const { resolveTargetAdapter } = await import("../../packages/core/src/index.ts");

/**
 * The decode a shim built for the adapter's recommended range runs, the range
 * the adapter contract reads each reference directory against: model sources
 * included (ADR-0049), so a rerun keeps the model those canonicals carry.
 * `family` picks OpenCode's family by its recommended range.
 */
function decoderFor(registered, family = registered.harness) {
  const range = family.recommendedRange;
  const adapter = resolveTargetAdapter(registered, { id: registered.id, version: range, delivery: "project", output: "." })
    .adapter;
  return (row) =>
    adapter.runtime.decode(row, {
      targetId: adapter.id,
      harnessVersion: adapter.harness.referenceVersion,
      targetRange: range,
    });
}
const opencode = opencodeAdapter();
const [v1Family, v2Family] = opencode.harnessFamilies;
const claude = decoderFor(claudeAdapter());
const codex = decoderFor(codexAdapter());
const v1 = decoderFor(opencode, v1Family);
const v2 = decoderFor(opencode, v2Family);

/** Every case this script writes: its fixture directory, stem, decoder, and whether its canonical keeps the version. */
const CASES = [
  ...["pre-tool-write", "pre-tool-edit", "pre-tool-notebookedit"].map((stem) => ["claude/2.1", stem, claude, false]),
  ...["patch-add", "patch-update-move", "patch-delete", "patch-multi"].map((name) => [
    "codex/0.148",
    `pre-tool-apply-${name}`,
    codex,
    false,
  ]),
  ["codex/0.148", "post-tool-apply-patch-add", codex, false],
  ["codex/0.148", "pre-tool-view-image", codex, false],
  ...["read", "write", "edit", "apply-patch"].map((tool) => ["opencode/1.18", `tool-${tool}-before`, v1, false]),
  // The v2 fixtures keep the version in their canonical form (promote-tools.mjs).
  ...["before", "after"].map((phase) => ["opencode/2.0", `tool-patch-${phase}`, v2, true]),
];

async function canonicalText(input, decode, keepVersion) {
  const { raw, ...canonical } = await decode(input);
  void raw;
  if (!keepVersion) delete canonical.harness.version;
  return JSON.stringify(canonical, null, 2) + "\n";
}

if (process.argv[2] === "--recheck") {
  let differs = false;
  for (const [dir, stem, decode, keepVersion] of CASES) {
    const input = JSON.parse(readFileSync(join(REPO, "fixtures", dir, `${stem}.input.json`), "utf8"));
    const committed = readFileSync(join(REPO, "fixtures", dir, `${stem}.canonical.json`), "utf8");
    const same = (await canonicalText(input, decode, keepVersion)) === committed;
    console.log(`${same ? "same" : "DIFFERS"} fixtures/${dir}/${stem}.canonical.json`);
    differs ||= !same;
  }
  process.exit(differs ? 1 : 0);
}

const CAPTURED = join(REPO, ".capture/file-tools/captured");
const homes = capturingHomes({ home: homedir(), temp: tmpdir(), realpath: realpathSync.native });
const username = userInfo().username;

/**
 * The capturing home's account segment to `user`, through the shared,
 * fail-closed redaction (scripts/redact-capture.mjs). Claude's mangled
 * project directory (`C--Users-<name>-…`) joins segments with dashes, which
 * that module's separator match does not cover, so it gets one rewrite of its
 * own; the whole-name check after both is the backstop for any other form.
 */
function redact(text, stem) {
  const { text: redacted, nearMisses } = redactHomes(text, homes);
  if (nearMisses.length > 0) throw new Error(`${stem}: ambiguous home paths, review by hand: ${nearMisses.join(", ")}`);
  const out = redacted.replaceAll(`-Users-${username}-`, "-Users-user-");
  if (unredactedHomes(out, homes).length > 0 || out.includes(username)) {
    throw new Error(`${stem}: the capturing account survived redaction`);
  }
  return out;
}

function rows(file) {
  if (!existsSync(file)) throw new Error(`missing capture ${file}`);
  return readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line));
}

async function write(dir, stem, input, decode, keepVersion = false) {
  const text = redact(JSON.stringify(input, null, 2), stem) + "\n";
  const canonical = await canonicalText(JSON.parse(text), decode, keepVersion);
  writeFileSync(join(REPO, "fixtures", dir, `${stem}.input.json`), text, "utf8");
  writeFileSync(join(REPO, "fixtures", dir, `${stem}.canonical.json`), canonical, "utf8");
  console.log(`fixtures/${dir}/${stem}`);
}

for (const [caseName, tool, stem] of [
  ["write", "Write", "pre-tool-write"],
  ["edit", "Edit", "pre-tool-edit"],
  ["notebookedit", "NotebookEdit", "pre-tool-notebookedit"],
]) {
  const row = rows(join(CAPTURED, "claude", caseName, "PreToolUse.jsonl")).find((r) => r.tool_name === tool);
  await write("claude/2.1", stem, row, claude);
}

for (const caseName of ["patch-add", "patch-update-move", "patch-delete", "patch-multi"]) {
  const row = rows(join(CAPTURED, "codex", caseName, "PreToolUse.jsonl")).find((r) => r.tool_name === "apply_patch");
  await write("codex/0.148", `pre-tool-apply-${caseName}`, row, codex);
}
await write(
  "codex/0.148",
  "post-tool-apply-patch-add",
  rows(join(CAPTURED, "codex", "patch-add", "PostToolUse.jsonl")).find((r) => r.tool_name === "apply_patch"),
  codex,
);
await write(
  "codex/0.148",
  "pre-tool-view-image",
  rows(join(CAPTURED, "codex", "view-image", "PreToolUse.jsonl")).find((r) => r.tool_name === "view_image"),
  codex,
);

for (const [caseName, tool] of [
  ["read", "read"],
  ["write", "write"],
  ["edit", "edit"],
  ["apply_patch@gpt-5-playback", "apply_patch"],
]) {
  const row = rows(join(CAPTURED, "opencode-v1", caseName, "tool.execute.before.jsonl")).find((r) => r.input?.tool === tool);
  await write("opencode/1.18", `tool-${tool.replaceAll("_", "-")}-before`, row, v1);
}

const v2Root = process.argv[2];
if (v2Root !== undefined) {
  const events = rows(join(v2Root, "captured/events.jsonl"));
  for (const phase of ["before", "after"]) {
    const row = events.find((r) => r.hook === `execute.${phase}` && r.event.tool === "patch");
    // The v2 fixtures keep the version in their canonical form (promote-tools.mjs).
    await write("opencode/2.0", `tool-patch-${phase}`, row, v2, true);
  }
}
