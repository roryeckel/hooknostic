#!/usr/bin/env node
/**
 * Check the code Hooknostic translated or copied from another project
 * against the release of its origin it was last reviewed at (ADR-0050 point
 * 3, scripts/translated-origins.json).
 *
 * Renovate moves each origin's release, in the record and in the provenance
 * comment of every translation, through the custom managers in renovate.json.
 * That bump alone reviews nothing, so this check gives it its meaning:
 *
 * - offline (always): each translation carries its origin's release exactly
 *   once, in its marker, equal to the record's, and no other release of it;
 * - `--fetch` (the dependency-policy job, which has the network): the
 *   record's tag still names its commit, and every upstream file the record
 *   lists has, at that release, the SHA-256 recorded when it was reviewed. A
 *   bump that left those files alone passes; one that changed any fails,
 *   naming each file, until someone has reviewed the translation against it
 *   and recorded the new hash (docs/dependencies.md, "Reviewing a translated
 *   origin").
 *
 * The record says which release was reviewed, not which harness versions
 * work: those are the adapters' validatedOn records (ADR-0008).
 */
import { Buffer } from "node:buffer";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { isMainModule } from "./is-main-module.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
export const RECORD = "scripts/translated-origins.json";

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The version part of a tag (`rust-v0.179.0` -> `0.179.0`) and what precedes it. */
function splitTag(tag) {
  const match = /^(.*?)(\d+\.\d+\.\d+)$/.exec(tag);
  if (!match) throw new Error(`${RECORD}: tag ${JSON.stringify(tag)} does not end in a version`);
  return { prefix: match[1], version: match[2] };
}

/** Why a translation's provenance comment does not carry exactly its origin's reviewed release. */
export function markerProblems(record, read) {
  const problems = [];
  for (const origin of record.origins) {
    const { prefix, version } = splitTag(origin.tag);
    const marker = new RegExp(origin.marker, "g");
    // Any release of this origin, spelled as its tags are: a second one would
    // be bumped with the first, or left behind by it.
    const release = new RegExp(`(?<![\\w-])${escape(prefix)}\\d+\\.\\d+\\.\\d+`, "g");
    for (const file of origin.translations) {
      const text = read(file);
      const markers = [...text.matchAll(marker)];
      const releases = [...text.matchAll(release)];
      if (markers.length !== 1) {
        problems.push(`${file}: ${markers.length} markers of ${origin.name} (/${origin.marker}/), not one`);
        continue;
      }
      const [, markedVersion, markedCommit] = markers[0];
      if (markedVersion !== version) {
        problems.push(`${file}: marks ${origin.name} ${markedVersion}, but ${RECORD} records ${origin.tag}`);
      }
      if (markedCommit !== undefined && markedCommit !== origin.commit) {
        problems.push(`${file}: marks ${origin.name} commit ${markedCommit}, but ${RECORD} records ${origin.commit}`);
      }
      if (releases.length !== 1) {
        problems.push(
          `${file}: names ${releases.length} releases of ${origin.name} (${releases.map((match) => match[0]).join(", ")}); keep only the marker's, so Renovate's bump moves every one`,
        );
      }
    }
  }
  return problems;
}

/** The commit a tag names on a remote, peeled, through `git ls-remote`. */
export function lsRemote(repository, tag) {
  const result = spawnSync("git", ["ls-remote", repository, `refs/tags/${tag}`, `refs/tags/${tag}^{}`], {
    encoding: "utf8",
  });
  if (result.status !== 0)
    throw new Error(`git ls-remote ${repository} ${tag} failed: ${result.stderr || result.error}`);
  const refs = Object.fromEntries(
    result.stdout
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => line.split("\t").reverse()),
  );
  return refs[`refs/tags/${tag}^{}`] ?? refs[`refs/tags/${tag}`];
}

/** The bytes of `file` in `repository` (a GitHub URL) at `ref`. */
export async function fetchRaw(repository, ref, file) {
  const slug = new URL(repository).pathname.replace(/^\/|\.git$/g, "");
  const url = `https://raw.githubusercontent.com/${slug}/${ref}/${file}`;
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

/**
 * Why an origin's files at the recorded release are not the ones reviewed.
 * `io` supplies `lsRemote` and `fetchRaw`, so tests run offline.
 */
export async function originProblems(record, io = { lsRemote, fetchRaw }) {
  const problems = [];
  for (const origin of record.origins) {
    let ref = origin.tag;
    if (origin.commit !== undefined) {
      const tagged = io.lsRemote(origin.repository, origin.tag);
      if (tagged !== origin.commit) {
        problems.push(
          `${origin.name}: ${origin.tag} names commit ${tagged ?? "(no such tag)"}, but ${RECORD} records ${origin.commit}`,
        );
        continue;
      }
      ref = origin.commit;
    }
    for (const [file, reviewed] of Object.entries(origin.reviewed)) {
      let actual;
      try {
        actual = sha256(await io.fetchRaw(origin.repository, ref, file));
      } catch (error) {
        problems.push(`${origin.name} ${origin.tag}: ${file} could not be read (${error.message})`);
        continue;
      }
      if (actual !== reviewed) {
        problems.push(
          `${origin.name} ${origin.tag}: ${file} changed since it was reviewed (sha256 ${actual}, reviewed ${reviewed}); ` +
            `review ${origin.translations.join(" and ")} against ${origin.repository}/blob/${ref}/${file}, then record the new hash in ${RECORD}`,
        );
      }
    }
  }
  return problems;
}

export function readRecord(base = root) {
  return JSON.parse(readFileSync(join(base, RECORD), "utf8"));
}

if (isMainModule(import.meta.url, process.argv[1])) {
  const record = readRecord();
  const problems = markerProblems(record, (file) => readFileSync(join(root, file), "utf8"));
  if (process.argv.includes("--fetch")) problems.push(...(await originProblems(record)));
  if (problems.length > 0) {
    console.error(`Translated code and its reviewed origins disagree:\n${problems.map((p) => `- ${p}`).join("\n")}`);
    process.exit(1);
  }
  const files = record.origins.reduce((count, origin) => count + Object.keys(origin.reviewed).length, 0);
  console.log(
    `Translated code matches its reviewed origins: ${record.origins.map((origin) => `${origin.name} ${origin.tag}`).join(", ")}` +
      (process.argv.includes("--fetch")
        ? ` (${files} upstream files unchanged)`
        : " (markers only; --fetch compares upstream files)"),
  );
}
