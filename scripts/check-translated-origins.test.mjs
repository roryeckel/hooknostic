import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { markerProblems, originProblems, readRecord } from "./check-translated-origins.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const sha256 = (text) => createHash("sha256").update(text).digest("hex");
const COMMIT = "c".repeat(40);

/** A record of one Codex-like origin with one translation, and its fixture files upstream and here. */
function fixture() {
  const upstream = { "src/parser.rs": "fn parse() {}\n", "src/trust.rs": "fn trust() {}\n" };
  const record = {
    origins: [
      {
        name: "example/origin",
        repository: "https://github.com/example/origin",
        tag: "rust-v1.2.3",
        commit: COMMIT,
        marker: "rust-v(\\d+\\.\\d+\\.\\d+) \\(commit ([0-9a-f]{40})\\)",
        translations: ["src/translated.ts"],
        reviewed: Object.fromEntries(Object.entries(upstream).map(([file, text]) => [file, sha256(text)])),
      },
    ],
  };
  const local = { "src/translated.ts": `/** Origin: example, as reviewed at rust-v1.2.3 (commit ${COMMIT}). */\n` };
  const fetched = [];
  const io = {
    lsRemote: (repository, tag) =>
      repository === "https://github.com/example/origin" && tag === "rust-v1.2.3" ? COMMIT : undefined,
    fetchRaw: async (repository, ref, file) => {
      fetched.push(`${ref} ${file}`);
      if (!(file in upstream)) throw new Error("HTTP 404");
      return Buffer.from(upstream[file]);
    },
  };
  return { record, upstream, local, io, fetched, read: (file) => local[file] };
}

describe("the translated code's reviewed origins", () => {
  it("passes when the upstream files at the recorded commit are the reviewed ones", async () => {
    const f = fixture();
    expect(markerProblems(f.record, f.read)).toEqual([]);
    expect(await originProblems(f.record, f.io)).toEqual([]);
    expect(f.fetched).toEqual([`${COMMIT} src/parser.rs`, `${COMMIT} src/trust.rs`]);
  });

  it("fails naming each upstream file that changed since it was reviewed", async () => {
    const f = fixture();
    f.upstream["src/trust.rs"] = "fn trust() { /* changed */ }\n";
    const problems = await originProblems(f.record, f.io);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("example/origin rust-v1.2.3: src/trust.rs changed since it was reviewed");
    expect(problems[0]).toContain(`https://github.com/example/origin/blob/${COMMIT}/src/trust.rs`);
    expect(problems[0]).toContain("review src/translated.ts against");
  });

  it("fails when an upstream file is gone", async () => {
    const f = fixture();
    delete f.upstream["src/parser.rs"];
    expect(await originProblems(f.record, f.io)).toEqual([
      "example/origin rust-v1.2.3: src/parser.rs could not be read (HTTP 404)",
    ]);
  });

  it("fails when the tag no longer names the recorded commit, and reads nothing", async () => {
    const f = fixture();
    f.record.origins[0].commit = "d".repeat(40);
    expect(await originProblems(f.record, f.io)).toEqual([
      `example/origin: rust-v1.2.3 names commit ${COMMIT}, but scripts/translated-origins.json records ${"d".repeat(40)}`,
    ]);
    expect(f.fetched).toEqual([]);
  });

  it("reads an origin without a commit at its tag", async () => {
    const f = fixture();
    delete f.record.origins[0].commit;
    f.record.origins[0].marker = "rust-v(\\d+\\.\\d+\\.\\d+)";
    expect(await originProblems(f.record, f.io)).toEqual([]);
    expect(f.fetched[0]).toBe("rust-v1.2.3 src/parser.rs");
  });

  it("fails when a translation's marker names another release or commit than the record", () => {
    const f = fixture();
    f.local["src/translated.ts"] = `/** as reviewed at rust-v1.2.4 (commit ${"e".repeat(40)}). */\n`;
    expect(markerProblems(f.record, f.read)).toEqual([
      "src/translated.ts: marks example/origin 1.2.4, but scripts/translated-origins.json records rust-v1.2.3",
      `src/translated.ts: marks example/origin commit ${"e".repeat(40)}, but scripts/translated-origins.json records ${COMMIT}`,
    ]);
  });

  it("fails when a translation has no marker, or two", () => {
    const f = fixture();
    f.local["src/translated.ts"] = "/** as reviewed at rust-v1.2.3. */\n";
    expect(markerProblems(f.record, f.read)[0]).toContain("0 markers of example/origin");
    f.local["src/translated.ts"] += `/** rust-v1.2.3 (commit ${COMMIT}) and rust-v1.2.3 (commit ${COMMIT}) */\n`;
    expect(markerProblems(f.record, f.read)[0]).toContain("2 markers of example/origin");
  });

  it("fails when a translation names another release of its origin beside the marker", () => {
    const f = fixture();
    f.local["src/translated.ts"] += "/** the file is the same at rust-v1.2.0 */\n";
    expect(markerProblems(f.record, f.read)).toEqual([
      "src/translated.ts: names 2 releases of example/origin (rust-v1.2.3, rust-v1.2.0); keep only the marker's, so Renovate's bump moves every one",
    ]);
  });

  it("does not count another origin's tags, whose prefix ends this one's", () => {
    const f = fixture();
    f.record.origins[0].tag = "v1.2.3";
    f.record.origins[0].marker = "origin` at v(\\d+\\.\\d+\\.\\d+)";
    f.local["src/translated.ts"] = "/** `origin` at v1.2.3, unlike rust-v0.1.0 */\n";
    expect(markerProblems(f.record, f.read)).toEqual([]);
  });

  it("compares upstream files in the dependency-policy job, the one lane given the network for it", () => {
    const ci = readFileSync(join(root, ".github/workflows/ci.yml"), "utf8");
    const job = ci.split("  dependency-policy:")[1].split(/\r?\n {2}\S/)[0];
    expect(job).toContain("run: node scripts/check-translated-origins.mjs --fetch");
    expect(ci.match(/check-translated-origins\.mjs/g)).toHaveLength(1);
  });

  it("holds for this repository's translations, offline", () => {
    const record = readRecord(root);
    expect(record.origins.map((origin) => origin.name)).toEqual(["openai/codex", "anomalyco/opencode"]);
    expect(markerProblems(record, (file) => readFileSync(join(root, file), "utf8"))).toEqual([]);
    for (const origin of record.origins) {
      expect(Object.keys(origin.reviewed).length, origin.name).toBeGreaterThan(0);
      for (const hash of Object.values(origin.reviewed)) expect(hash).toMatch(/^[0-9a-f]{64}$/);
    }
    // The emitted OpenCode notice and every NOTICE file name no release: only
    // the markers do, so a bump touches no generated artifact.
    for (const file of ["packages/sdk/NOTICE", "packages/core/NOTICE", "packages/adapter-opencode/NOTICE"]) {
      expect(readFileSync(join(root, file), "utf8"), file).not.toMatch(/\bv\d+\.\d+\.\d+/);
    }
  });
});
