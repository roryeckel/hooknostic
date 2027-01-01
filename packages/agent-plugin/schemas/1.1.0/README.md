# Agent Plugins 1.1.0 schemas

`plugin.schema.json`, `mcp.schema.json` and `hooks.schema.json` are unmodified
copies from the [Agent Plugins v1.1.0 release](https://github.com/agentplugins/agent-plugins-spec/tree/3d00b03add3144cf21697ece5b233cb2af41d886/schemas/1.1.0).
The upstream [licensing terms](https://github.com/agentplugins/agent-plugins-spec/blob/3d00b03add3144cf21697ece5b233cb2af41d886/LICENSE.md)
place the schemas under [Apache-2.0](../../LICENSE).

The [specification](https://github.com/agentplugins/agent-plugins-spec/blob/3d00b03add3144cf21697ece5b233cb2af41d886/spec/1.1.0.md)
also governs semantic validation and recovery. In particular, rejecting a
whole file on the first schema error would lose valid sibling servers or
handlers (§§7.2.2, 7.3.2). The loader uses local rules and never fetches a
schema from an input document.
