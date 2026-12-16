#!/usr/bin/env node
// Compile captured/surface/<build>/patch-rewrite/summary.json, from every
// build that has one, into patch-rewrite-observations.json: for each case the
// modifiedArgs the hook answered, which file the call wrote, what Copilot's
// tool hooks reported, the call as the model was shown it afterwards, and what
// the session's process logs said about offline mode. Every path up to a case's
// project folder becomes <project>, and the file is refused if anything still
// names a home folder.
//
//   node .capture/copilot/compile-patch-rewrite.mjs [--replace]
//
// The committed file is evidence its raw runs may no longer back (captured/ is
// git-ignored): without --replace, a compile that finds no run, or would drop
// a build or case the file holds, writes nothing.
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const SURFACE = join(HERE, "captured", "surface");
const OUT = join(HERE, "patch-rewrite-observations.json");
const REPLACE = process.argv.includes("--replace");

/** A path through a case's project folder, in either slash, to `<project>`. */
const PROJECT = /[A-Za-z]:[\\/]+(?:[^\s"'\\/]+[\\/]+)*?project(?=[\\/])/g;

function redact(value) {
  if (typeof value === "string") return value.replace(PROJECT, "<project>");
  if (Array.isArray(value)) return value.map(redact);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, redact(entry)]));
  }
  return value;
}

const builds = existsSync(SURFACE)
  ? readdirSync(SURFACE)
      .filter((build) => existsSync(join(SURFACE, build, "patch-rewrite", "summary.json")))
      .sort((a, b) => a.localeCompare(b, "en", { numeric: true }))
  : [];
if (builds.length === 0) throw new Error(`no patch-rewrite run under ${SURFACE}; nothing written`);
const observations = builds.map((build) => {
  const summary = JSON.parse(readFileSync(join(SURFACE, build, "patch-rewrite", "summary.json"), "utf8"));
  return {
    build: summary.build,
    offline: summary.offline,
    cases: Object.fromEntries(
      Object.entries(summary.summary).map(([name, run]) => [
        name,
        redact({
          exit: run.exit,
          playbackErrors: run.errors.length,
          advertisedApplyPatch: run.advertisedApplyPatch,
          answer: run.answer,
          ran: run.ran,
          files: run.files,
          hooks: run.hooks.map((hook) => Object.fromEntries(Object.entries(hook).filter(([, value]) => value !== undefined))),
          replayed: run.replayed,
          processLogs: run.accountCheck.logs,
          offlineIndicators: run.offline ?? null,
        }),
      ]),
    ),
  };
});

if (!REPLACE && existsSync(OUT)) {
  const held = JSON.parse(readFileSync(OUT, "utf8"));
  const dropped = held.flatMap((entry) => {
    const now = observations.find((build) => build.build === entry.build);
    return Object.keys(entry.cases)
      .filter((name) => now === undefined || !Object.hasOwn(now.cases, name))
      .map((name) => `${entry.build} ${name}`);
  });
  if (dropped.length > 0) throw new Error(`this compile would drop ${dropped.join(", ")}; pass --replace to mean it`);
}

const text = `${JSON.stringify(observations, null, 2)}\n`;
if (/[\\/](?:Users|home)[\\/]/i.test(text)) throw new Error("a home folder survived redaction; nothing written");
writeFileSync(OUT, text);
console.log(`patch-rewrite observations: ${builds.join(", ")}`);
