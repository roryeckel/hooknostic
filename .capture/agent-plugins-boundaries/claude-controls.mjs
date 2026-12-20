import { copyFileSync } from "node:fs";
import { join } from "node:path";

export const names = ["harbor", "control"];

// Use two independently installed plugins with distinct names. Neither
// recorder can inspect or combine the other's return value.
export async function installControls({ run, json, plugin, list }, recorder, events) {
  const market = join(run, "market");
  for (const key of names) {
    const root = join(market, key);
    json(join(root, ".claude-plugin/plugin.json"), { name: key, version: "1.0.0", description: "Native control" });
    json(join(root, "probe.json"), { run, key });
    copyFileSync(new URL(recorder, import.meta.url), join(root, "record.mjs"));
    const hook = { type: "command", command: "node", args: ["${CLAUDE_PLUGIN_ROOT}/record.mjs"], timeout: 10 };
    const hooks = Object.fromEntries(events.map((name) => [name, [{ hooks: [hook] }]]));
    json(join(root, "hooks/hooks.json"), { hooks });
  }
  json(join(market, ".claude-plugin/marketplace.json"), {
    name: "tests",
    owner: { name: "Hooknostic" },
    plugins: names.map((name) => ({ name, source: `./${name}`, description: "Native control" })),
  });
  await plugin(["marketplace", "add", market]);
  for (const name of names) await plugin(["install", `${name}@tests`, "--scope", "user"]);
  return list();
}
