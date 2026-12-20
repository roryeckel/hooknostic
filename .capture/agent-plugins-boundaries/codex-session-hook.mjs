// Installed in two native plugins. Each gets a different marker. Establish
// whether Codex has prepared a directory before doing any work in it.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";

const { key, release, capture, home, marker } = JSON.parse(readFileSync(new URL("./probe.json", import.meta.url)));
const event = JSON.parse(readFileSync(0, "utf8"));
const { PLUGIN_ROOT, PLUGIN_DATA } = process.env;
const row = { event, key, release, PLUGIN_ROOT, PLUGIN_DATA, root: import.meta.dirname, cwd: process.cwd() };
if (event.hook_event_name === "SessionStart") {
  const local = relative(home, PLUGIN_DATA);
  assert(local && !local.startsWith("..") && !isAbsolute(local) && isAbsolute(PLUGIN_DATA));
  row.existed = existsSync(PLUGIN_DATA);
  mkdirSync(PLUGIN_DATA, { recursive: true });
  assert.equal(realpathSync.native(PLUGIN_DATA), PLUGIN_DATA);
  const file = join(PLUGIN_DATA, "probe-state");
  row.previous = existsSync(file) ? readFileSync(file, "utf8") : null;
  if (row.previous === null) writeFileSync(file, marker, { flag: "wx" });
  row.token = randomUUID();
  row.fail = key === "a" && existsSync(join(capture, "fail-a"));
}
writeFileSync(join(capture, randomUUID() + ".json"), JSON.stringify(row));
if (row.token) {
  process.stdout.write(
    JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: row.token } }),
  );
  if (row.fail) process.exitCode = 1;
}
