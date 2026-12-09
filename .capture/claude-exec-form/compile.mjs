#!/usr/bin/env node
// Reduce captured/<version>/results.json to observations.json: per build and
// route, which entries ran in each form, the args the exec entry received, and
// whether the build reported node reading the payload as a script.
//
//   node .capture/claude-exec-form/compile.mjs
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const CAPTURED = join(HERE, "captured");
const byVersion = (a, b) => a.localeCompare(b, undefined, { numeric: true });
const rows = [];
for (const version of readdirSync(CAPTURED).sort(byVersion)) {
  const path = join(CAPTURED, version, "results.json");
  if (!existsSync(path)) continue;
  const results = JSON.parse(readFileSync(path, "utf8"));
  for (const result of results.results) {
    rows.push({
      version,
      route: result.route,
      pluginDirFlag: results.pluginDirFlag,
      exec: result.exec,
      shell: result.shell,
      execArgs: result.execArgv,
      payloadAsScript: result.hookErrors.some((text) => text.startsWith("[stdin]:1")),
    });
  }
}
writeFileSync(join(HERE, "observations.json"), JSON.stringify(rows, null, 2) + "\n");
console.log(`observations: ${rows.length}`);
