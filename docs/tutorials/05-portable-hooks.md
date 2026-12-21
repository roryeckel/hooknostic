# Tutorial 5 — Ship hooks in an Agent Plugins 1.1 package

**Example:** [`examples/portable-hooks`](../../examples/portable-hooks/).
You can run this walkthrough without installing an agent or calling a model.

Suppose you already have a script that adds a changelog reminder to release
requests. You want to add a TypeScript hook that can stop a request. You'll
ship both in one directory, then build a second copy using just that directory.

## Build the package

From the repository root:

```sh
pnpm install --frozen-lockfile
pnpm build
cd examples/portable-hooks
node ../../packages/cli/bin/hooknostic.mjs check
node ../../packages/cli/bin/hooknostic.mjs build
```

`agent compatibility: not checked` is expected. You asked whether the
package can express the hooks, without choosing an agent to run them.
The [config](../../examples/portable-hooks/hooknostic.config.ts) has two inputs:

```ts
export default defineConfig({
  components: { root: "./plugin" },
  entry: "./src/hooks.ts",
  targets: {
    portable: { format: "agent-plugins", specVersion: "1.1.0", output: "./dist/portable" },
  },
});
```

- `components.root` points to the existing package. Its
  [`hooks.json`](../../examples/portable-hooks/plugin/hooks.json) tells the
  client to run [`review.mjs`](../../examples/portable-hooks/plugin/review.mjs)
  on `UserPromptSubmit`. The script reads the prompt from standard input and
  writes a reminder if it sees the word “release”.
- `entry` points to [the TypeScript hook](../../examples/portable-hooks/src/hooks.ts).
  Its `prompt.before` event maps to the same `UserPromptSubmit` event.
  It blocks the exact text `Release now` to demonstrate a denial.

With both inputs, the plugin names must match. You can also use either input
alone. Keep the TypeScript source outside `plugin/` so it isn't copied as
package content.

Open `dist/portable/hooks.json`. The event now has **two commands**:

```json
[
  { "command": "node", "args": ["${PLUGIN_ROOT}/review.mjs"] },
  { "command": "node", "args": ["${PLUGIN_ROOT}/runtime/hooknostic.mjs", "UserPromptSubmit"] }
]
```

The client gives each command the same input. Neither receives the other's
reply. If you add another TypeScript hook on this event, it joins the second
command in declaration order. The client can run the two commands in either order.

When editing `plugin/hooks.json`, put all prompt commands in **one**
`UserPromptSubmit` array. Two identical entries run twice. Two keys named
`UserPromptSubmit` can hide a guard, so `check` and `build` stop with HN503
and point to the repeated key. If the pointer ends in `/args`, give that
command a single argument list.

## Try both prompts

Still in `examples/portable-hooks`, simulate the TypeScript command:

```sh
node ../../packages/cli/bin/hooknostic.mjs dispatch --target portable --events prompts.jsonl
```

Look at `native` on each output line. For **Review the release**, the
TypeScript hook has no opinion (`exitCode: 0`, no body). For **Release now**
it returns this body:

```json
{ "decision": "deny", "reason": "Request a review first." }
```

Where is the reminder? `dispatch` runs only the TypeScript hooks. Try the
authored command separately with the input a client would send:

```sh
node -e "console.log(JSON.stringify({hook_event_name:'UserPromptSubmit', session_id:'demo', cwd:process.cwd(), prompt:'Release now'}))" | node dist/portable/review.mjs
```

You'll see `additional_context` with the reminder “Compare the changelog
with the latest tag.” A client running the whole package gets that reply
on **both** prompts. For **Review the release**, it includes the reminder
in the model's context. For **Release now**, the denial wins: the client
must keep both the request and the reminder out of the model's input.

If you replace the text check with a policy file, [read it inside
`run`](../writing-hooks-safely.md#load-a-portable-guards-policy-inside-run).
With `runtime.onHookError: "block"`, a failed read there denies the prompt.
A failed import gives the client no decision, so the prompt can still reach
the model.

## Use the output as input

Distribute the **whole `dist/portable/` directory**. Both commands need
`node` on the client's executable search path. Neither needs this checkout.

```sh
node ../../packages/cli/bin/hooknostic.mjs build --config reimport.config.json
```

The [second config](../../examples/portable-hooks/reimport.config.json) points
`components.root` at `./dist/portable` and has no `entry`. Compare
`dist/copy/hooks.json` with the first one: still two commands. In the new
`hooknostic-build.json`, `targets.copy.standard.authored` lists both and
`groups` is empty. The second build sees commands, not the TypeScript source
that produced one of them.

Try leaving out `review.mjs` or `runtime/hooknostic.mjs` when copying
the first package. `check` and `build` report HN503 at the command that
needs the missing script. Restore the file with the same spelling, or
use `components.materialize` to supply it during the build.

### What if a command imports a dependency?

Hooknostic skips `node_modules` even inside a previously built package.
If a `hooks.json` command remains, HN503 asks you to confirm that omission.
For example, if only your build tools use the package's root `node_modules`,
set `components: { root: "./plugin", exclude: ["node_modules"] }`.

If a guard imports a policy from that directory, bundle the policy into
the script first. Otherwise a missing import can leave the client with no
denial. For a standalone export you can also explicitly exclude the source
directory and supply the files again with `components.materialize`. Use
`exclude` for this: `excludeFor` would omit the replacement files too.

## Check a specific client

To check the same portable package against Copilot, replace `targets` in
the original config with these entries. This uses a
[tested Copilot CLI build](../../.capture/agent-plugins-copilot/README.md).

```ts
targets: {
  portable: {
    format: "agent-plugins",
    specVersion: "1.1.0",
    output: "./dist/portable",
    checkAgainst: ["editor"],
  },
  editor: { adapter: "copilot", version: "1.0.129", delivery: "package", output: "./dist/editor" },
},
```

```sh
node ../../packages/cli/bin/hooknostic.mjs check --target portable
```

Read the conditions after `agent compatibility: checked`. Hooknostic checks
the package against recorded evidence for that client and version. It
doesn't start Copilot. `--target portable` selects only the standard package.
Building `editor` itself would instead put the TypeScript hook in
[Copilot's native registration](../design.md#named-agent-plugins-11-packages).

**What if Copilot asks a helper to “Review the release”?** On the tested
builds the portable command sees exactly what it would see if you typed
those words yourself. The reminder makes sense either way. Recording the
prompt as your personal approval would be a mistake. A checked build tells
you that the guard runs, not who asked. See
[prompt origin and continuations](../writing-hooks-safely.md#who-sent-this-prompt).

Next: [tool guards](../design.md#tool-hooks-in-a-standard-package),
[asking for another turn](../design.md#continuing-after-a-response) and
[translation for named clients](../configuration.md#choose-your-sources-and-delivery).
