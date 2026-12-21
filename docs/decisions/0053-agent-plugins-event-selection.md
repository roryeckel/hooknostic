# ADR-0053: Exclude authored hook events per package target

## Status

Chosen for Agent Plugins 1.1, 2026-12-19. This resolves the selection
question in [proposed ADR-0042](https://github.com/roryeckel/hooknostic/pull/332)
and extends [ADR-0038](0038-per-target-component-exclusions.md).

## Context

An author can ship a prompt guard and a `Stop` command in one portable
package. A [mixed Copilot package](../../.capture/agent-plugins-copilot/README.md#native-prompt-hooks-and-portable-stop)
can deliver the guard alongside native prompt hooks, but adding `Stop` would
send continuation instructions through the native prompt chain again.
Excluding `hooks.json` would lose the guard too. An inclusion list would
silently skip any guard added to a new event later.

## Decision

`components.excludeHookEventsFor: { editor: ["Stop"] }` removes every
authored `Stop` occurrence on `editor`. All other events remain selected.
Use configured target names and exact 1.1 wire names. Selecting individual
indices would make a reorder change which commands run.

- Apply file exclusions first. Require a 1.1 source for a nonempty event
  list. Check the document, event names and nonempty arrays, then omit
  excluded occurrences before validating handlers and contained executables.
  Unknown events and invalid retained commands still fail the build.
- Apply TypeScript selectors independently. A re-imported dispatcher is an
  authored command. `checkAgainst` checks the exporting target's actual
  files, even when the referenced target has different rules.
- Report requested events and omitted source pointers under
  `authorExclusions.hookEvents`. An unmatched name has no occurrences.
  File matches, adapter omissions and support counts describe different
  decisions. The source digest covers the original inventoried bytes;
  each package digest covers its own emitted files.

Authors must keep events that share state together when needed. Excluding
a declaration neither removes scripts nor disables providers. The remaining
package must still qualify for its delivery route.

## Repeated keys in hooks.json

Two `UserPromptSubmit` keys can silently replace a guard with a reminder
when a JSON reader keeps the last value. Reject the ambiguity rather than
choosing one list or activating both. A single array may contain any number
of independent commands, including identical entries.

Check outer keys and event names before event selection. Compare decoded
names, so a JSON escape cannot make a second spelling distinct. Check
settings such as `args` and extension namespace names only on retained
handlers. Contents within a namespace are opaque. As with other hook
errors, the loader recovers valid siblings and the build fails with HN503
at the repeated key.

## Process arguments

Reject NUL and unpaired surrogates in each selected hook's `command` and
`args`. JSON can represent both with escapes, but a NUL can prevent launch
and a replacement character can change a guard's decision. Report the
offending field without printing its contents. Keep the same recovery
boundary as other handler errors, including when validating the final
package. Arguments are separate tokens; never join or repair them.

## Source dependencies (2026-12-20)

Project files and target outputs are excluded from the inventory even
for targets the author did not select. An output set to `plugin/hooks.json`
could therefore hide a guard from another target's `checkAgainst`. When
reading or exporting 1.1, require an explicit file exclusion for any root
`hooks.json` or `mcp.json` such a filter would hide. An event exclusion
cannot authorize skipping the whole file. A 1.0 upgrade still requires an
explicit choice about its opaque `hooks.json`.

A package may ship a prompt guard that imports a policy from `node_modules`.
Re-importing it used to keep the command but omit the policy. A failed
import gives the client no denial. The same directory in a development
checkout might contain only build tools. Hooknostic cannot tell which by
inspecting a command's arguments.

If any authored 1.1 command survives file and event selection, require
an explicit `components.exclude` or `components.excludeFor` match for
each `node_modules` pruned by default in that target's source. Fail
before entry evaluation or materialization, including for standalone
exports. Keep the loader's exclusions: do not traverse installed trees
or copy them implicitly. A materializer can still supply a replacement
after a global source exclusion. As in ADR-0038, a target-specific
exclusion would also filter that replacement.

For a direct `node ${PLUGIN_ROOT}/review.mjs` hook, removing `review.mjs`
can turn a denial into a failed invocation or even run `review.mjs.js`
instead. Require the exact file in a standalone export. Check selected
commands before materialization, defer only files under declared provider
destinations, and check again against the filtered output. This is a
compiler rule for explicit Node entry files. The format reader still
treats arguments as opaque (§4.1), and client profiles check their own
supported launches.

Apply the same rule to `node review.mjs` and `node ./review.mjs` because
the handler starts in the package root (§7.3.3). Require a file, even
when Node could resolve a directory or infer an extension. An actual
extensionless file is valid. Leave external paths and installation-dependent
arguments alone.

## Direct coexistence (2026-12-20)

Check the selected portable events and the whole target's native chain
against one combination verified over the full requested range. Evidence
for two different packages cannot be pooled. Apply this before providers
run and check the resulting inventory again. File paths establish
ownership only for artifacts the compiler actually generated.

On the [tested Copilot builds](../../.capture/agent-plugins-copilot/README.md#native-session-and-stop-hooks-alongside-portable-stop),
portable `Stop` can run beside native `session.start`, `turn.stop` or both.
Keep refusing native `prompt.before` in that combination. The client
can submit the combined instructions to a native guard, which could
mistake them for user input. There is no reliable origin signal, and a
text filter would also skip a matching user request. Use a checked
all-standard export for that combination. A package cannot control a
native guard in a sibling installation.

Without portable `Stop`, the [native stop case](../../.capture/agent-plugins-copilot/README.md#native-stop-without-portable-stop)
requires a selected `turn.stop` hook. It can include `session.start`.
A session hook alone still qualifies under the original session and
prompt evidence. Excluding `Stop` can therefore change which evidence
is needed even though it never removes a TypeScript hook.

Qualify [native `prompt.before` and `turn.stop` together](../../.capture/agent-plugins-copilot/README.md#native-prompt-and-stop-in-one-named-build)
with independent evidence, optionally with `session.start`, when no
portable `Stop` remains. The guard can block the same plugin's requested
follow-up even in a native-only installation. Adding a portable session
reminder should preserve that behavior. Report the interaction for this
combination and retain the `approximate` rating for native prevention.
Never skip the guard based on matching prompt text.
