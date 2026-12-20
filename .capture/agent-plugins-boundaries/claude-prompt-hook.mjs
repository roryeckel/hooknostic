// Record entry separately from completion. The fast plugin must see the
// slow plugin enter before it is allowed to deny the request.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const { run, key } = JSON.parse(readFileSync(new URL("./probe.json", import.meta.url)));
const event = JSON.parse(readFileSync(0, "utf8"));
const { label, slow, deny, mode } = JSON.parse(readFileSync(join(run, "plan.json")));
const entered = (name) => join(run, "captured", `${label}-${name}.json`);
const token = randomUUID();
const record = { key, token, event, label, started: Date.now() };
writeFileSync(entered(key), JSON.stringify(record), { flag: "wx" });
if (key === slow) {
  await delay(2000);
} else {
  for (let i = 0; i < 200 && !existsSync(entered(slow)); i++) await delay(10);
  assert(existsSync(entered(slow)));
}
const decision = key === deny ? "block" : "context";
writeFileSync(
  join(run, "finished", `${label}-${key}.json`),
  JSON.stringify({ ...record, decision, finished: Date.now() }),
  { flag: "wx" },
);
if (decision === "context") {
  process.stdout.write(
    JSON.stringify({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: token } }),
  );
} else if (mode === "json") {
  process.stdout.write(JSON.stringify({ decision: "block", reason: token }));
} else {
  process.stderr.write(token);
  process.exitCode = 2;
}
