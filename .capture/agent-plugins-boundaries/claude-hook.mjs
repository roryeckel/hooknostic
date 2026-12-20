// Each package gets a different filename, marker and key. Record invocation
// before relying on any Claude-specific input, environment or reply shape.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";

import { capture, config, key, release } from "./case.mjs";

const token = randomUUID();
const path = join(capture, `${token}.json`);
writeFileSync(path, JSON.stringify({ key, token }), { flag: "wx" });
const event = JSON.parse(readFileSync(0, "utf8"));
const { CLAUDE_PLUGIN_ROOT: root, CLAUDE_PLUGIN_DATA: data } = process.env;
const row = {
  key,
  release,
  event,
  token,
  root,
  data,
  args: process.argv.slice(2),
  cwd: process.cwd(),
  here: import.meta.dirname,
};
if (key === "portable") {
  writeFileSync(path, JSON.stringify(row));
} else {
  if (event.hook_event_name === "SessionStart") {
    // The client must have created the folder. Never create it here. Keep
    // one immutable marker per installation, even in the shared-path case.
    assert(isAbsolute(data));
    assert.equal(realpathSync.native(data), data);
    const local = relative(config, data);
    assert(local && !local.startsWith("..") && !isAbsolute(local));
    const file = (id) => join(data, `probe-${id}`);
    const read = (id) => (existsSync(file(id)) ? readFileSync(file(id), "utf8") : null);
    row.previous = read(key);
    if (key === "second") row.first = read("first");
    if (key === "overlap") row.second = read("second");
    if (row.previous === null) writeFileSync(file(key), token, { flag: "wx" });
  }
  writeFileSync(path, JSON.stringify(row));
  if (event.hook_event_name !== "Stop")
    process.stdout.write(
      JSON.stringify({ hookSpecificOutput: { hookEventName: event.hook_event_name, additionalContext: token } }),
    );
}
