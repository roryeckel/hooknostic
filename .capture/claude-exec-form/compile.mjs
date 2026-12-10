#!/usr/bin/env node
// Reduce captured/<version>[-generated]/results.json to observations.json: per
// build and route, which entries ran in each form, the args the exec entry
// received, and whether the build reported node reading the payload as a
// script. Rows from a --generated run carry `entries: "generated"` and, in
// place of the exec and shell forms, whether the generated entries ran and
// the script path their placeholder expanded to.
//
//   node .capture/claude-exec-form/compile.mjs
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = fileURLToPath(new URL(".", import.meta.url));
const CAPTURED = join(HERE, "captured");
const byVersion = (a, b) => a.localeCompare(b, undefined, { numeric: true });
const rows = [];
for (const directory of readdirSync(CAPTURED).sort(byVersion)) {
  const path = join(CAPTURED, directory, "results.json");
  if (!existsSync(path)) continue;
  const results = JSON.parse(readFileSync(path, "utf8"));
  for (const result of results.results) {
    const payloadAsScript = result.hookErrors.some((text) => text.startsWith("[stdin]:1"));
    rows.push(
      results.generated
        ? {
            version: results.version,
            entries: "generated",
            route: result.route,
            pluginDirFlag: results.pluginDirFlag,
            generated: result.generated,
            scripts: result.generatedScripts,
            payloadAsScript,
          }
        : {
            version: directory,
            route: result.route,
            pluginDirFlag: results.pluginDirFlag,
            exec: result.exec,
            shell: result.shell,
            execArgs: result.execArgv,
            payloadAsScript,
          },
    );
  }
}
writeFileSync(join(HERE, "observations.json"), JSON.stringify(rows, null, 2) + "\n");
console.log(`observations: ${rows.length}`);
