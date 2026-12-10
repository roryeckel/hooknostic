#!/usr/bin/env node
// Check that evidence.mjs redacts the same way whatever the capturing account
// was called. Reruns it on temporary copies of the raw captures with the account
// renamed (a dotted name, one with a space, one with an apostrophe), each with
// and without --account, and requires output byte-identical to the committed
// evidence.json with no trace of the name. It also plants a notice line holding
// the name in every path form the captures use (raw, escaped and doubly escaped
// backslashes, forward slashes), a /home path, a path slug and a plain mention:
// the paths and the slug must come out as `user`, the mention unchanged.
//
//   node .capture/codex-stop-notice/check-redaction.mjs [--scratch <dir>] [--real <account>] <version>...
//
// The account the captures were taken under is read from the captures (the
// first home-path segment a separator closes) unless --real names it. Needs
// the git-ignored captured/ directory, so it runs where the probe ran.
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { scratchOption } from "../codex-model-request/runner.mjs";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const { scratch: SCRATCH, rest: argv } = scratchOption(process.argv.slice(2));
const real = argv.includes("--real") ? argv[argv.indexOf("--real") + 1] : undefined;
const versions = argv.filter((arg, index) => arg !== "--real" && argv[index - 1] !== "--real");
if (versions.length === 0) {
  throw new Error("usage: check-redaction.mjs [--scratch <dir>] [--real <account>] <version>...");
}
const slugOf = (name) => name.replace(/[^A-Za-z0-9]/g, "-");
const files = (dir) =>
  readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    return statSync(path).isDirectory() ? files(path) : [path];
  });

function capturingAccount() {
  if (real !== undefined) return real;
  for (const path of files(join(HERE, "captured", versions[0]))) {
    const match = /[A-Za-z]:(?:\\+|\/)Users(?:\\+|\/)([^\\/:*?"<>|\r\n]+?)(?:\\+|\/)/.exec(readFileSync(path, "utf8"));
    if (match) return match[1];
  }
  throw new Error("no home path in the captures; pass --real <account>");
}

const account = capturingAccount();
const committed = readFileSync(join(HERE, "evidence.json"), "utf8");
// Its own folder, in --scratch or the OS temp folder, removed when done.
mkdirSync(SCRATCH ?? tmpdir(), { recursive: true });
const scratch = mkdtempSync(join(SCRATCH ?? tmpdir(), "hkn-stop-notice-redaction-"));
let failures = 0;
try {
  for (const name of ["Jane.Doe", "Two Words", "Ann O'Brien"]) {
    for (const explicit of [false, true]) {
      const dir = join(scratch, `${slugOf(name)}-${explicit ? "explicit" : "derived"}`);
      cpSync(join(HERE, "evidence.mjs"), join(dir, "evidence.mjs"));
      for (const version of versions) cpSync(join(HERE, "captured", version), join(dir, "captured", version), { recursive: true });
      for (const path of files(join(dir, "captured"))) {
        const text = readFileSync(path, "utf8");
        const renamed = text.replaceAll(`Users-${slugOf(account)}`, `Users-${slugOf(name)}`).replaceAll(account, name);
        if (renamed !== text) writeFileSync(path, renamed);
      }
      const label = `${name} (${explicit ? "--account" : "derived"})`;
      const args = [join(dir, "evidence.mjs"), ...(explicit ? ["--account", name] : []), ...versions];
      execFileSync(process.execPath, args, { stdio: "ignore" });
      const produced = readFileSync(join(dir, "evidence.json"), "utf8");
      const same = produced === committed && !produced.includes(name);
      if (!same) failures += 1;
      console.log(`${label}: ${same ? "identical" : "DIFFERS"}`);

      // A planted notice line: every path form redacted, the plain mention kept.
      const viewport = join(dir, "captured", versions[0], "notify", "tui-after-second-turn.viewport.txt");
      const planted = (who) =>
        `HKN-NOTICE planted: ask ${name} about C:\\Users\\${who}\\x, C:\\\\Users\\\\${who}\\\\y, ` +
        `C:\\\\\\\\Users\\\\\\\\${who}\\\\\\\\z, C:/Users/${who}/w, /home/${who}/v and C--Users-${slugOf(who)}-AppData`;
      writeFileSync(viewport, `${readFileSync(viewport, "utf8")}\n${planted(name)}\n`);
      execFileSync(process.execPath, args, { stdio: "ignore" });
      const lines = JSON.parse(readFileSync(join(dir, "evidence.json"), "utf8")).builds[versions[0]].notify.tui.noticeLines;
      const got = lines.find((line) => line.startsWith("HKN-NOTICE planted:"));
      const expected = planted("user").replace("ask user about", `ask ${name} about`);
      if (got !== expected) failures += 1;
      console.log(`${label} planted line: ${got === expected ? "paths and slug redacted, mention kept" : `WRONG: ${got}`}`);
    }
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
console.log(failures === 0 ? "redaction check: ok" : `redaction check: ${failures} failures`);
process.exit(failures === 0 ? 0 : 1);
