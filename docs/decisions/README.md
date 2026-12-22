# Design decisions

The load-bearing choices behind Hooknostic, each written down with the context that
forced it and the consequences it commits us to. (In software-architecture circles
these are called *architecture decision records*, or ADRs — code comments and the
design document reference them by their `ADR-000N` ids.)

Read these when you want to know *why* something works the way it does, not just how:

| Decision | The question it answers |
| --- | --- |
| [0001 — Capabilities are separate from events](0001-semantic-capability-model.md) | Why doesn't "the event exists" mean "you can block it"? |
| [0002 — Hooks can't keep state between calls](0002-invocation-stateless-contract.md) | Why is there no place to stash data between hook invocations? |
| [0003 — One entry point runs all your hooks, in order](0003-one-dispatcher-composition.md) | Who decides the order when several hooks match the same event? |
| [0004 — Agent Plugins is a peer, not a dependency](0004-agent-plugins-relationship.md) | How does Hooknostic relate to the Agent Plugins packaging standard? |
| [0005 — Which effects end a dispatch, stated once](0005-terminal-effects.md) | Which effects stop the remaining hooks, and which just add to the result? |
| [0006 — Commit the built artifacts](0006-artifact-distribution.md) | Should build output be checked into the consumer's repository, or generated? |
| [0007 — Portable shell write-back](0007-portable-shell-write-back.md) | How does a hook rewrite a shell command without knowing each harness's native key? |
| [0008 — Harness version metadata](0008-harness-version-metadata.md) | Where do harness version facts live, and what keeps every other mention honest? |
| [0009 — Rolling scheduled-playback record](0009-rolling-scheduled-validation-record.md) | Why does one profile validation record get rewritten in place while every other stays append-only? |
| [0010 — Capability coverage policy](0010-capability-coverage-policy.md) | What does "full automated coverage" of the capability profiles mean, and what enforces it? |
| [0011 — Project Agent Plugins into native plugins](0011-agent-plugin-native-projection.md) | How are portable Agent Plugins compiled into harness-native plugins? |
| [0012 — Claude plugin runtime dependencies](0012-claude-plugin-runtime-dependencies.md) | How can projected Claude MCP servers resolve Node dependencies? |
| [0013 — Explicit executable files](0013-portable-file-permissions.md) | Why does a file need declaring to be executable, rather than inheriting the bit it has on disk? |
| [0014 — First publication bootstrap](0014-first-publication-bootstrap.md) | How does a package reach npm the first time, when trusted publishing requires it to exist already? |
| [0015 — First-class repository-local integration](0015-project-integration.md) | Who wires generated artifacts into a project — the consumer, or Hooknostic? |
| [0016 — A portable model.request.before event](0016-model-request-before-event.md) | Why does a moment only OpenCode exposes a hook at get its own normalized event? |
| [0017 — Package materialization is provider-owned and component-neutral](0017-mcp-runtime-dependencies.md) | How can a build produce portable package content without teaching Hooknostic each ecosystem? |
| [0018 — A packaged MCP server's environment is declared in build config](0018-packaged-mcp-environment.md) | How does a packaged MCP server receive an ambient variable on a harness that withholds one? |
| [0019 — Harness deviations from Agent Plugins](0019-agent-plugin-spec-deviations.md) | What happens when a harness treats a package differently from the specification, and how do I make that fail the build? |
| [0020 — A hook finds its own package](0020-hook-plugin-root.md) | How does a hook reach a file its package ships, on every harness and delivery? |
| [0021 — OpenCode package skills are named for their plugin](0021-opencode-skill-names.md) | Why is my `status` skill called `my-plugin-status` on OpenCode? |
| [0022 — Every shortfall has a class, a default, and an id to accept](0022-shortfall-policy.md) | Which build shortfalls fail by default, and how do I accept one I understand? |
| [0023 — Consumers test hooks by dispatching portable events](0023-dispatch-portable-events.md) | How do I test what my hooks decide on each target without writing a harness's wire format? |
| [0024 — OpenCode version families](0024-opencode-version-families.md) | How does one adapter target incompatible native implementations without conflating their evidence? |
| [0025 — A handler may return an ordered list of effects](0025-effect-lists.md) | How does one hook both notify the user and keep the agent working? |
| [0026 — A normalized, read-only view of the files a tool targets](0026-normalized-file-view.md) | How does a file guard read the target path when every harness names it differently? |
| [0027 — Hooks declare the optional event fields they read](0027-event-field-fidelity.md) | How do I find out which harness never sends `lastMessage`, before my hook ships there? |
| [0028 — A portable token for a skill's own directory](0028-skill-directory-token.md) | How does a skill name a script it ships, so every harness finds it? |
| [0029 — The shell view names its grammar family, where a harness lets it](0029-shell-dialect.md) | How does a hook know whether a command is bash, PowerShell or cmd, and what does it do when nothing says? |
| [0030 — A skill declares whether it permits implicit invocation](0030-skill-invocation-policy.md) | How does a skill require explicit user invocation across harnesses, and what happens when its gate cannot be applied? |
| [0031 — Unsupported components can have named, accepted omissions](0031-named-component-omissions.md) | How does a package deliberately omit one unsupported component without relaxing every target's policy? |
| [0032 — An MCP tool's server and tool may come from what the harness states](0032-stated-mcp-identity.md) | Why does a pi `tool.before` hook see an MCP call without its server, and where does the server come from? |
| [0033 — Each harness runs only the output generated for it](0033-no-cross-harness-compatibility-reads.md) | Why does Copilot ignore my `.claude/settings.json` hooks, and what happens when one harness reads another's files? |
| [0036 — A session-start notification](0036-session-start-notify.md) | Why can a hook tell the user something when a session starts, and where does that not work? |
| [0037 — Build-time harness and sibling skill references](0037-skill-context-tokens.md) | How can skill text identify its projection and name a sibling skill? |
| [0038 — Per-target component exclusions](0038-per-target-component-exclusions.md) | How does one config intentionally omit content on a target, including when project discovery is shared? |
| [0039 — A native deadline has two parts](0039-process-allowance.md) | Why does a hook budget not cover starting the hook process, and what does? |
| [0040 — The SDK's Zod schemas are a subpath](0040-sdk-schemas-subpath.md) | Why does writing hooks need no Zod, and where did the schemas go? |
| [0041 — Yarn Plug'n'Play builds run under Yarn's runtime](0041-yarn-pnp-runtime.md) | Why does `npx hooknostic` fail with HN504 in a Yarn Plug'n'Play project, and what runs instead? |
| [0043 — Every capability rating names its evidence](0043-capability-evidence.md) | What establishes that a harness supports a capability at the level its profile claims, and how is that checked? |
| [0044 — A portable `turn.interrupt` event (proposed)](0044-interrupt-event.md) | Should hooks see a turn that was interrupted, and should `turn.stop` still fire for one? |
| [0045 — How a tool event names its working directory](0045-tool-working-directory.md) | Which directory does `session.cwd` name on each harness, and how should an event name a call's base directory apart from the session's? |
| [0046 — OpenCode v2 stop prevention at the idle boundary (proposed)](0046-opencode-v2-idle-stop.md) | Should OpenCode v2's stop come from its idle hook, and what would that change? |
| [0047 — OpenCode v2 permission requests could carry an MCP call's input (proposed)](0047-opencode-v2-permission-mcp-input.md) | Can a v2 permission hook see what an MCP call is about to send? |
| [0048 — A `nativeName` selection covers its harness's captured aliases (proposed)](0048-native-name-aliases.md) | Why can a Bash-only guard on Claude Code miss Monitor commands, and how should a hook say "this tool and its aliases"? |
| [0049 — An event can carry the model the harness reports](0049-harness-reported-model.md) | How does a hook read which model the harness says it is running, and where is that not sent? |
| [0050 — Import a package, build it in, or copy it](0050-third-party-code.md) | When does Hooknostic depend on a package, when does it build one into what it ships, and when may it copy code? |
| [0051 — Agent Plugins tool profiles](0051-agent-plugins-tool-profiles.md) | How can a guard see every tool call when a client may omit the profile or combine operations? |
| [0052 — Agent Plugins stop continuations](0052-agent-plugins-stop.md) | What does `preventStop()` send, and how can a hook tell when the agent is already continuing? |
| [0053 — Agent Plugins event selection](0053-agent-plugins-event-selection.md) | How can one package omit an authored event while keeping a guard in the same file? |
| [0054 — Checking generated groups](0054-agent-plugins-generated-groups.md) | When can a client run a generated tool group but not an opaque command on the same event? |
| [0055 — Hosting portable commands](0055-agent-plugins-command-host.md) | Who opts in to native translation, and how are independent commands budgeted? |
| [0056 — One translated continuation per chain](0056-agent-plugins-stop-bridge.md) | When do translated `Stop` commands still run but receive no further follow-up? |
| [0057 — Installation-name uniqueness](0057-agent-plugins-installation-assumption.md) | When must an installer keep plugin names unique for translated hooks to run? |
| [0058 — Portable prompt origin](0058-agent-plugins-prompt-origin.md) | Why can a checked prompt hook receive a task the user never typed? |
| [0059 — Stable portable declarations](0059-agent-plugins-stable-declarations.md) | What happens if an installed command loads different hooks from the ones the compiler checked? |
| [0060 — Private events in standard commands](0060-agent-plugins-private-events.md) | Can redacting a log entry change what the next guard sees? |
| [0061 — Original number text](0061-agent-plugins-number-text.md) | How can a guard distinguish two numeric ids that round to the same JavaScript number? |
| [0062 — Object fixtures for standard commands](0062-agent-plugins-object-fixtures.md) | What happens when a test passes a JavaScript value that JSON would drop or change? |
| [0063 — Numeric overflow in MCP profiles](0063-agent-plugins-mcp-overflow.md) | Does one very large number hide the tool name from a guard? |
| [0064 — Number agreement in JSON Lines](0064-agent-plugins-fixture-number-agreement.md) | What if a fixture gives a number twice and the spellings differ? |
| [0065 — Repeated keys in hook requests](0065-agent-plugins-repeated-input-keys.md) | Which release should a guard check when the request has two `release` keys? |

Each record is immutable once accepted; a change of course gets a new record that
supersedes the old one rather than a silent edit.
