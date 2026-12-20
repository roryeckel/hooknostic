# Examples

Six runnable projects, each the companion to a [tutorial](../docs/tutorials/) that
walks through it line by line. Choose the package or repository path, or start with a hook:

| Example | Shows | Tutorial |
| --- | --- | --- |
| [`basic/`](basic/) | Block a dangerous shell command; observe session end | [1 — Your first hook](../docs/tutorials/01-your-first-hook.md) |
| [`rewrite-shell/`](rewrite-shell/) | Required vs optional capabilities; rewrite `npm` → `pnpm` with runtime feature detection | [2 — Rewriting tool input](../docs/tutorials/02-rewriting-tool-input.md) |
| [`context-injection/`](context-injection/) | Inject model-visible context at two lifecycle points; narrow targets when one can't comply | [3 — Injecting context](../docs/tutorials/03-injecting-context.md) |
| [`agent-plugin/`](agent-plugin/) | Standards-based package, bundled MCP, hooks, skills, and marketplace installation | [4 — Packaging with Agent Plugins](../docs/tutorials/04-packaging-with-agent-plugins.md) |
| [`portable-hooks/`](portable-hooks/) | An authored prompt command, a TypeScript guard and a second build from the output alone | [5 — Ship portable hooks](../docs/tutorials/05-portable-hooks.md) |
| [`local-project/`](local-project/) | Direct hooks, skills, and MCP with sync/verify and owned native wiring | [Repository integration](../docs/project-integration.md) |

## Running them

`basic/` and `rewrite-shell/` include Pi project targets. The default
`agent-plugin/` and `local-project/` configurations include Pi's hooks and skills
and accept only `pi:mcp-stdio-omitted`; MCP is delivered to the other harnesses.
`context-injection/` requires session-start context injection, unavailable on
Pi and OpenCode.

From the repository root:

```bash
pnpm install && pnpm build
```

then, inside any example directory:

```bash
node ../../packages/cli/bin/hooknostic.mjs check
```

```bash
node ../../packages/cli/bin/hooknostic.mjs build
```

`rewrite-shell/` and `agent-plugin/` commit their built output (`dist/` and
`dist/hooknostic-build.json`), so you can inspect what a
build produces without running one — and so this
repository practises the committed-artifact model that
[ADR-0006](../docs/decisions/0006-artifact-distribution.md) recommends to
consumers. CI rebuilds it and fails on any diff, which is what keeps the two
honest: an unreproducible build is caught here rather than in someone else's
repository.

`agent-plugin/` is committed specifically because it uses a `components`
materializer, and that config shape is where a machine-specific path can reach
the build report — a gate that rebuilds only `rewrite-shell` cannot see it.

Pi output is also rebuilt by `pnpm build:examples` and committed under `dist/pi/`
in both examples; each default build report includes its Pi target.

The basic, context-injection and portable-hooks examples are built on demand and their output is gitignored.

To load the output into a real harness, see
[Installing built output](../docs/installing-artifacts.md).
