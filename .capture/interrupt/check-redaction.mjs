#!/usr/bin/env node
// Check that compile.mjs redacts the same way whatever the capturing account
// was called. Replays the reducer on temporary copies of the raw captures with
// the account renamed (a dotted name, one with a space, one with an
// apostrophe), each with and without --account, and requires observations
// byte-identical to the committed ones with no trace of the name. It also
// injects a plain mention of the name beside a home path and a Claude project
// slug: the mention must survive, the path and the slug must not.
//
//   node .capture/interrupt/check-redaction.mjs [--real <account>]
//
// The account the captures were taken under is read from the captures (the
// first string that begins with a home path) unless --real names it. Needs the
// git-ignored captured/ directory, so it runs where the capture was taken.
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const argv = process.argv.slice(2);
const slugOf = (name) => name.replace(/[^A-Za-z0-9]/g, "-");
const files = (dir) =>
  readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    return statSync(path).isDirectory() ? files(path) : [path];
  });
const summaryOf = (dir) => join(dir, "captured", "claude", "2.1.337", "summary.json");

function capturingAccount() {
  if (argv.includes("--real")) return argv[argv.indexOf("--real") + 1];
  let found;
  const walk = (value) => {
    if (found !== undefined) return;
    if (typeof value === "string") found = /^[A-Za-z]:[\\/]Users[\\/]([^\\/]+)[\\/]/.exec(value)?.[1];
    else if (Array.isArray(value)) value.forEach(walk);
    else if (value && typeof value === "object") Object.values(value).forEach(walk);
  };
  walk(JSON.parse(readFileSync(summaryOf(HERE), "utf8")));
  if (found === undefined) throw new Error("no home path in the captures; pass --real <account>");
  return found;
}

const real = capturingAccount();
const scratch = mkdtempSync(join(tmpdir(), "hkn-interrupt-redaction-"));
let failures = 0;
try {
  for (const name of ["Jane.Doe", "Two Words", "Ann O'Brien"]) {
    for (const explicit of [false, true]) {
      const dir = join(scratch, `${slugOf(name)}-${explicit ? "explicit" : "derived"}`);
      cpSync(join(HERE, "compile.mjs"), join(dir, "compile.mjs"));
      cpSync(join(HERE, "captured"), join(dir, "captured"), { recursive: true });
      for (const file of files(join(dir, "captured"))) {
        const text = readFileSync(file, "utf8");
        const renamed = text.replaceAll(`Users-${real}`, `Users-${slugOf(name)}`).replaceAll(real, name);
        if (renamed !== text) writeFileSync(file, renamed);
      }
      const label = `${name} (${explicit ? "--account" : "derived"})`;
      const args = [join(dir, "compile.mjs"), ...(explicit ? ["--account", name] : [])];
      execFileSync(process.execPath, args, { stdio: "ignore" });
      for (const out of readdirSync(HERE).filter((file) => /^observations-.*\.json$/.test(file))) {
        const produced = readFileSync(join(dir, out), "utf8");
        const ok = produced === readFileSync(join(HERE, out), "utf8") && !produced.includes(name);
        if (!ok) failures += 1;
        console.log(`${label} ${out}: ${ok ? "identical" : "DIFFERS"}`);
      }
      const summary = JSON.parse(readFileSync(summaryOf(dir), "utf8"));
      const withHooks = (summary.cases ?? summary.processes.flatMap((p) => p.cases)).find((c) => (c.hooks ?? []).length > 0);
      withHooks.hooks[0].received.note = `ask ${name} about C:\\Users\\${name}\\x and C--Users-${slugOf(name)}-AppData`;
      writeFileSync(summaryOf(dir), JSON.stringify(summary));
      execFileSync(process.execPath, args, { stdio: "ignore" });
      const note = JSON.parse(readFileSync(join(dir, "observations-claude-2.1.337.json"), "utf8"))
        .cases.flatMap((c) => c.hooks.map((hook) => hook.payload.note))
        .find((value) => value !== undefined);
      const expected = `ask ${name} about C:\\Users\\user\\x and C--Users-user-AppData`;
      if (note !== expected) failures += 1;
      console.log(`${label} plain mention: ${note === expected ? "kept, path and slug redacted" : `WRONG: ${note}`}`);
    }
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
console.log(failures === 0 ? "redaction check: ok" : `redaction check: ${failures} failures`);
process.exit(failures === 0 ? 0 : 1);
