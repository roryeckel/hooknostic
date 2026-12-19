// Constructed capture fixture for one event. probe.mjs supplies the three
// random markers and bundles this as a shim entry with core's dependencies.
import { readFileSync } from "node:fs";

import { dispatch } from "@hooknostic/runtime";
import { addContext, block, definePlugin, hook } from "@hooknostic/sdk";

const markers = JSON.parse(readFileSync(new URL("./markers.json", import.meta.url), "utf8"));

const source = definePlugin({
  name: "prompt-check-0",
  hooks: [
    hook("prompt.before", {
      id: "first",
      capabilities: { "context.add": "required" },
      run: () => addContext(markers.first),
    }),
    hook("prompt.before", {
      id: "gate",
      capabilities: { block: "required" },
      run: ({ prompt }) => (prompt.startsWith("Deny ") ? block(markers.reason) : undefined),
    }),
    hook("prompt.before", {
      id: "last",
      capabilities: { "context.add": "required" },
      run: () => addContext(markers.last),
    }),
  ],
});

const raw = JSON.parse(readFileSync(0, "utf8"));
const root = process.env.PLUGIN_ROOT;
if (process.argv[2] !== "UserPromptSubmit" || raw.hook_event_name !== process.argv[2] || root !== process.cwd()) {
  throw new Error("Unexpected prompt invocation");
}
const harness = { id: "agent-plugins", nativeEvent: raw.hook_event_name };
const result = await dispatch(
  source.hooks,
  {
    schemaVersion: 1,
    event: "prompt.before",
    harness,
    session: { id: raw.session_id, cwd: raw.cwd },
    correlation: {},
    prompt: raw.prompt,
    raw,
  },
  {
    targetId: "portable",
    harness,
    plugin: { root },
    capabilities: {
      "prompt.before.observe": "exact",
      "prompt.before.context.add": "exact",
      "prompt.before.block": "exact",
    },
  },
);
if (result.errors.length) throw new Error(JSON.stringify(result.errors));
const terminal = result.effects.at(-1)?.effect;
if (terminal?.kind === "block") {
  process.stdout.write(JSON.stringify({ decision: "deny", reason: terminal.reason }));
} else {
  const context = result.effects.flatMap(({ effect }) => (effect.kind === "addContext" ? [effect.context] : []));
  if (context.length) process.stdout.write(JSON.stringify({ additional_context: context.join("|") }));
}
