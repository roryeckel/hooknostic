# @hooknostic/agent-plugin

Load and validate Agent Plugins 1.0 and 1.1 packages offline, inventory their
files, serialize 1.1 packages and consume native projection contracts for 1.0. Requires Node.js
`^22.22.2 || ^24.15.0 || >=26.0.0`.

```sh
npm install @hooknostic/agent-plugin
```

```ts
import { loadAgentPlugin } from "@hooknostic/agent-plugin";

const result = await loadAgentPlugin({ root: "./my-plugin" });
if (!result.package) throw new Error(JSON.stringify(result.issues));
console.log(result.package.manifest.name, result.package.contentDigest);
if (result.package.specVersion === "1.1.0") {
  for (const { event, index, handler } of result.package.hooks ?? []) {
    console.log(`hooks.json#/hooks/${event}/${index}`, handler.command);
  }
}
```

The root must contain a valid `plugin.json`. Inspect `issues` even when loading
succeeds: invalid optional components can be omitted. To retain an executable,
pass `executableFiles: ["bin/tool"]` with the exact included file path; files
default to 0644 and declared executables use 0755 on every build platform.

`plugin.json` selects the rules by its exact `$schema`, independently of
the plugin's own version. The original schema constants still name 1.0.0.
The 1.1.0 schemas are available under `@hooknostic/agent-plugin/schemas/1.1.0/`
as `plugin.schema.json`, `mcp.schema.json` and `hooks.schema.json`.

Conflicting `$schema` declarations invalidate the document on either
version. In 1.1 a repeated standard manifest field rejects the package.
A repeated `mcpServers` key disables MCP; a repeated server name or setting
skips just that server. The CLI treats MCP issues as errors by default.
With `components.onInvalid: "warn"` it reports the omission and continues.

For 1.1, `icons` lists root `assets/icon.png`, `.svg` and `.webp` candidates
without rendering them. `hooks` contains one entry per valid declaration,
including identical array entries, in source order. A missing, excluded or invalid outer
document leaves `hooks` absent. An empty configuration yields `[]`.
Individual errors identify the original JSON pointer and preserve valid
siblings. `./` commands must name included, declared executables. Bare
commands and arguments are kept literally. A NUL or unpaired surrogate
in a command or argument skips its handler. The issue points to `/command`
or `/args/N`. Loading never executes a handler.

Use each JSON key once in `hooks.json`. A repeated outer key disables the
component, a repeated event skips that event, and a repeated setting such
as `args` skips its handler. The CLI rejects all three with HN503. Put all
commands for one event in a single array. Keys inside an extension namespace
belong to that extension and are not checked.

The CLI's `format: "agent-plugins"` target writes **1.1.0** packages.
`serializeAgentPlugin` assembles their files in memory. Check the loader's
issues before passing a `source`: a recovered package alone cannot tell you
whether a guard was skipped. The CLI fails on every skipped hook. The writer
appends the supplied commands, revalidates all documents and `./` commands
against the final inventory, and returns `files`, `directories` and `issues`.
Do not emit a result with issues.

Loading accepts arbitrary extension names. When writing 1.1, including
upgrades from 1.0, use reverse-domain names such as `org.example.editor`
in the manifest and on each MCP server and hook handler. The writer requires
at least two nonempty dot-separated parts without whitespace, control
characters, `/` or `\`. It checks only the names in the emitted `extensions`
maps, leaving their contents to the extension.

Pass the loaded extension objects through to `serializeAgentPlugin` to
preserve numeric IDs and decimals. For example, JavaScript reads the JSON
number `9007199254740993` as `9007199254740992`. The writer retains the
original number in `plugin.json`, `mcp.json` and `hooks.json`. Cloning the
objects or using `JSON.stringify` yourself loses that information.

Native projectors require **1.0.0** input. A 1.0 package's root `hooks.json`
is an ordinary file, so migrate or exclude it before exporting to 1.1.
Use `loadAgentPlugin({ root, forExport: true })` for a 1.1 export to catch
repeated keys before upgrading a 1.0 source. The writer checks the original
documents too. A 1.0-only load keeps its previous last-value behavior when
all version declarations agree.

See the [packaging tutorial](https://github.com/roryeckel/hooknostic/blob/master/docs/tutorials/04-packaging-with-agent-plugins.md)
and [project documentation](https://github.com/roryeckel/hooknostic#readme).
Licensed under Apache-2.0.
