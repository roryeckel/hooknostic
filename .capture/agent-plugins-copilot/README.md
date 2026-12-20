# Can Copilot run exported and mixed Agent Plugins 1.1 packages?

**Live probe, 2026-12-19.** Copilot CLI x64 in headless `-p` mode. Windows
and Linux (Ubuntu under WSL2), Node 24.20.0. [Captured protocol inputs](../../fixtures/copilot/agent-plugins-1.1/README.md).

## Reproduce

Run `pnpm run bundle` in the workspace. Use a separate empty absolute prefix
per version and a scratch directory outside the checkout. For Linux:

```sh
npm install --prefix "$prefix" --ignore-scripts --no-save --package-lock=false @github/copilot-linux-x64@1.0.129
node --experimental-strip-types .capture/agent-plugins-copilot/drive.mjs --prefix "$prefix" --scratch "$scratch" --route dir
```

On Windows install `@github/copilot-win32-x64` instead. Repeat for `--route local`
and `--route git`, and for 1.0.128. For each positive case run a second
drive with `--named-version 1.0.129` (use the installed version). Repeat
that named drive with `--stop-companion session`, `--stop-companion stop`
and `--stop-companion both`. Repeat `stop` and `both` with
`--without-portable-stop` to request follow-ups only from native hooks.
For a native prompt guard in the same package, replace those two options
with `--probe-native-stop pair` or `--probe-native-stop full`
([named builds](#native-prompt-and-stop-in-one-named-build)).
Omit `--stop-companion` and add
`--probe-mixed-stop` to that named command for the **separate**, manually
assembled continuation counterexample below. Use `--probe-sibling-stop`
instead to test a continuation from a second package after excluding the
first package's `Stop`. Other independent controls on the named command:
`--probe-native-stop solo` or `--probe-native-stop overlay` for a
[native continuation](#can-a-plugins-own-prompt-guard-block-preventstop),
`--probe-names` for installation identity and `--probe-delegation standard`
or `--probe-delegation mixed` for [delegated prompts](#can-a-guard-identify-a-delegated-prompt).
For the negative control install 1.0.127 and
use `--route dir --negative`. The runner checks the binary location and prints
its version and a fresh run folder. `captured/` contains command observations;
each `<verb>.json` holds only that invocation's rows, model traffic and result.
Keep these files local. The drive uses the playback launch's fresh homes,
offline mode and loopback chat-completions provider. It checks the process logs
for account use and a new offline-mode indication on each prompt. The git
marketplace serves a disposable fixture repository on loopback. The Linux
drives ran with only loopback up in a private network namespace.

## Method and observations

The packaged CLI builds one mixed plugin and one authored-only plugin.
Move each output, build again from `components.root` alone, compare the
complete file lists and bytes, then load only the second copies. Both
declare `SessionStart`, `UserPromptSubmit` and `Stop` Node commands; the mixed
package also generates one dispatcher for each of the five events. The
second plugin has authored tool commands. Record stdin through EOF,
process directories, roots, data paths and random markers. Check model
messages, including history, rather than trusting a successful exit.

On **1.0.127** on both systems the denying submission reached the model,
exit 0, with no command records. On **1.0.128 and 1.0.129** all three routes
on both systems passed these checks:

- `Describe`: the first model request contained all three session contexts and
  both authored prompt contexts plus the two ordered SDK additions.
  Three handlers per session and prompt event saw equal input once each. The event `cwd`
  was the project, the process `cwd` the plugin root.
- `Deny` and `Sibling`: on resume all three prompt handlers still ran.
  A TypeScript denial alongside a nonzero sibling, then a denial from
  the other plugin, each gave exit 1, the corresponding reason on stderr
  and zero requests. `Later` proceeded without either denied prompt or
  its context. No resume fired `SessionStart`.
- `Fail`: the nonzero handler's otherwise valid context was absent while
  its siblings' contexts arrived. `Abstain`: zero-byte replies let the
  request through without adding the markers.
- `Updated`: start a fresh session after updating one plugin from 1.0.0 to
  1.0.1. `--plugin-dir` and the local marketplace ran live from the source.
  The git marketplace ran from copies under the launch's homes and required
  an explicit `plugin update` in the drive. Commands saw the new manifest
  and the unchanged sibling, with a single registration per occurrence.
  `${PLUGIN_DATA}` matched the environment, differed between plugins and
  retained each owner's file across the update.

### Tool delivery in a standard package

The [tool steps](tools.mjs) use a generated guard and two ordered post
hooks in the first package. None needs a call id. The second package's
commands make independent decisions. The ids in **this** drive are distinct
so the verifier can compare both commands' inputs with the expected calls.
The [separate collision control](../agent-plugins-boundaries/README.md#does-the-call-id-identify-a-unique-pending-call)
tests what happens when the models reuse an id.

- `Describe`: the sibling returned `allow` on both shell calls. Only
  `accepted.txt` was written. The first model follow-up included the
  generated denial reason; the second received both ordered additions
  from one dispatcher and the other plugin's context.
- `Later` on resume: the guard denied `glob` without a profile. A read of
  a missing file completed with an error. The SDK received the native
  failure and `file.read` profile and supplied context. The sibling's
  context on exit 1 was absent.
- `Updated`: the unprofiled `task` delegated a search and a read. The
  child received the search denial, then the read contexts. The root
  received the delegation contexts. Each agent's markers were absent
  from the other's next request. All three prompt commands also saw
  the internal delegation prompt.

Both commands saw equal inputs on each call. Only completed calls
produced post events. The drive checks the SDK inputs, profiles,
outputs and roots, the actual files, and the next model messages. A
byte-identical re-export tests execution; it cannot recover the original
TypeScript field declarations from the command.

### What does onHookError cover in a generated command?

**Live probe, 2026-12-20.** Copilot CLI 1.0.128 and 1.0.129, Windows
and Linux x64, headless `-p`, `--plugin-dir`. Fresh homes and loopback
chat completions as above. Build a checked portable export containing
`prompt.before` and `tool.before`, each with required `block`. Run
separately with `runtime.onHookError` set to `"continue"` and `"block"`.
Move the package to a new directory. Change the test instruction in an
external file, so each policy's package stays byte-identical across cases.

For the prompt check, count actual model requests. For the tool check,
script one `view` of a fresh file with a random marker and look for
the marker in the tool reply in the model's next request. Use a new
session per case. Record entry into the module or handler. Replay the
generated command with the same input (the allowed control's input for
a module that never loaded) to distinguish a successful empty reply
from a nonzero exit.

- Explicit `block` denied under either policy. A successful handler
  returning nothing let the prompt or read through.
- Throwing in `run` and exceeding a 100 ms handler timeout yielded
  exit 0 and a `deny` under `"block"`. Copilot printed the reason and
  made no request for a blocked prompt. A blocked read returned the
  reason instead of the marker. Under `"continue"` the command exited
  0 with no reply and the action proceeded.
- Throwing at module load, before `run`, produced exit 1, no stdout,
  and an internal error on stderr. Both policies let the prompt reach
  the model and the read return the marker.

The standard assigns no decision to a failed process. It leaves the
choice of preventing a [prompt](https://github.com/agentplugins/agent-plugins-spec/blob/v1.1.0/spec/1.1.0.md#735-userpromptsubmit)
or a [tool call](https://github.com/agentplugins/agent-plugins-spec/blob/v1.1.0/spec/1.1.0.md#736-pretooluse)
on that failure to the client. These runs tested a caught import error,
not a missing executable, client deadline or process crash.

### Continuations in a standard package

`Stop` has no prompt. A file outside the installed packages tells the
handlers which test step is running. Both builds on both systems passed
on all three routes:

- On `Describe`, both plugins and the generated TypeScript command returned
  distinct reasons. Exactly one more model request contained all three
  once each. Each command received the same `Stop` input, first with
  `continuation_active: false`, then `true`. The TypeScript hook saw both
  values. Neither portable prompt nor session handlers ran again.
- The denied prompts produced no `Stop`. `Later` on resume started with
  `false`. Only the other plugin's reason arrived; the first command's
  valid-looking output on exit 1 was absent from the continuation and
  later requests.
- `Fail` (both authored commands exit 1) and `Abstain` (all silent)
  each produced one model request and no continuation. `Updated` continued
  once with only the updated plugin's reason.

The [boundary probe](../agent-plugins-boundaries/README.md) separately
covers consecutive requests and client limits on `--plugin-dir`.

### Named package with native TypeScript hooks

`--named-version` builds the first plugin for Copilot with the session
and prompt handlers only. Check its root registrations contain just
the authored commands, and the native file contains one entry per event.
Move the result. For the second plugin, deliver the portable export as a
named package without an entry, comparing all the bytes before installation.

On **1.0.128 and 1.0.129**, Windows and Linux x64, all three routes:

- Each new session ran both portable `SessionStart` commands once and
  Copilot's native `sessionStart` once. Only the native event ran again
  on resume, with `source: "resume"`; a distinct resumed context reached
  the model in place of the native new-session context.
- All three prompt handlers ran once per submission. The SDK dispatcher
  saw the native Copilot event and the same plugin root as the portable
  command beside it. The two SDK additions retained their order.
- `Deny` (native), `Own` (same package's portable command) and `Sibling`
  (other package) each yielded their reason, exit 1 and zero requests.
  The next successful submission had none of those prompts or contexts.
  The nonzero, abstention, state and update controls also passed.

### Can a guard identify a delegated prompt?

**Live probe, 2026-12-20.** Copilot CLI 1.0.128 and 1.0.129, Windows and
Linux x64, headless `-p`, all three installation routes. In
[`--probe-delegation standard`](delegation.mjs), build both plugins with
`checkAgainst` at the installed version, then move and re-export them. In
`mixed`, the first plugin instead runs its TypeScript hooks natively.
Both have authored portable guards. Neither registers tool or stop hooks.

Script an `explore` task. Resume the parent session with the exact task
text as an external prompt, then resume again with fresh text.

- `Open`: the child received the task and all three handlers' context.
  Its answer reached the parent as the tool result. The external replay
  received the same context additions.
- `Own`, `Sibling`, `Deny`: either authored guard or the TypeScript
  dispatcher could block the task. All three ran. No child request reached
  the model. The parent received a tool result with no answer and went on
  to finish its turn (exit 0). The external replay was blocked before any
  model request (exit 1). Each denial printed the corresponding reason.
  On resume the task remained only in the parent's original tool call.
  Neither the withheld context nor a denied user message appeared.

The [portable input](../../fixtures/copilot/agent-plugins-1.1/prompt-delegated.input.json)
was identical for the task and the external replay, including the root
session ID. [§7.3.5](https://github.com/agentplugins/agent-plugins-spec/blob/v1.1.0/spec/1.1.0.md#735-userpromptsubmit)
says internal delegation **SHOULD NOT** trigger `UserPromptSubmit`. It
requires that external submissions do trigger it. Matching on content
cannot tell them apart.

The [native input](../../fixtures/copilot/1.0/prompt-before-delegated.input.json)
for that same task carried `agentId` (the child's `sessionId`) and
`parentAgentId` (the parent's `sessionId`). The native dispatcher declared
both correlation fields and received those exact values. Neither ID appeared
on root submissions. Also repeat with `--route dir --probe-delegation native`
and the corresponding `--named-version` on Linux x64, builds 1.0.101,
1.0.106 and 1.0.129. This installs one native 1.0 package alone. `Open`
and `Deny` gave the same native ID and denial results on all three
profiles, independent of whether the client can read 1.1. The two ordered
additions followed the prompt as text on 1.0.101 and 1.0.106, and in a
system reminder on 1.0.129.

### Native session and stop hooks alongside portable Stop

**Live probe, 2026-12-20.** Copilot CLI 1.0.128 and 1.0.129, Windows
and Linux x64, headless `-p`, directory, local and copied git marketplace
installs. In all three `--stop-companion` cases the first named package
has authored `SessionStart`, `UserPromptSubmit` and `Stop` commands
alongside the selected native dispatcher. The second has the same
portable events and no native hooks. Both are production compiler
outputs. The native `turn.stop` cases explicitly accept `approximate`
prevention. These are normal root completions.

- `Describe`: both portable commands and, when present, native `turn.stop`
  each supplied a distinct reason. They reached one follow-up, once each.
  Every stop handler saw `false`, then `true`. Neither session nor prompt
  registration ran again. Native hooks saw the portable command's plugin
  root, including on copied installs.
- `Own` and `Sibling`: either portable guard denied the prompt. There was
  no model request or stop event. Neither denied prompt nor its context
  appeared on resume.
- `Later`: the new submission reset both flags. Only the sibling's reason
  arrived; the first plugin's reason on exit 1 was absent. `Fail`: both
  commands exited 1 and there was no follow-up.
- `Abstain`: the portable commands had no opinion. Native `turn.stop`
  alone requested a follow-up where installed. The session-only case
  ended after one response. Only native session hooks repeated on resume.
- `Updated`: the updated plugin's portable command alone asked to continue.
  Both plugins retained their own data. The new session ran each selected
  start once.

The verifier checks flag order within each handler across responses.
It makes no assumption about the order of independent handlers or reasons.

### Native stop without portable Stop

**Live probe, 2026-12-20.** Same two builds, systems, `-p` and three
installation routes. With `--without-portable-stop`, both packages
declare only `SessionStart` and `UserPromptSubmit` in their source
`hooks.json`. The first package also has native `turn.stop` alone
(`--stop-companion stop`) or with `session.start` (`both`). Neither
package has native prompt hooks. Install the compiler outputs directly
after relocation; the second package goes through re-import as above.

- `Describe`, `Later` on resume and `Updated` after the version change:
  the native reason reached one follow-up, exactly once. The native
  `stop_hook_active` and SDK `continuationActive` were both `false`,
  then `true`. No portable command ran on the follow-up.
- `Own` and `Sibling`: either portable guard prevented the model request
  and the native stop. The next request included neither denied prompt
  nor its context.
- `Fail` and `Abstain`: one response, one native stop with `false`, no
  continuation. A failing prompt command's context was discarded.
- Both plugins retained their own data after the update. With `both`,
  the native session context changed on resume while the portable starts
  ran only on new sessions. With `stop`, there was no native session context.

### Native prompt hooks and portable Stop

`--probe-mixed-stop` adds an authored `Stop` to each named package **after**
compilation, then runs `Describe`. This is a client experiment, not an
output accepted by the compiler. On both builds, both systems and all
three routes, the two reasons reached one continuation. Copilot also called
native `userPromptSubmitted` a second time with those reasons joined by a
blank line. The two additions from the native dispatcher reached the model
again. Portable `UserPromptSubmit` ran only for the original submission.

This additional native invocation has no equivalent in an all-standard
package. It is not evidence of a duplicate portable registration. The
checked `Stop` route excludes packages with a native **prompt** hook. A
package check cannot inspect the other plugins a user has installed.

### Can a sibling's Stop reach a native guard?

**Live probe, 2026-12-20.** `--probe-sibling-stop` on Copilot CLI
1.0.128 and 1.0.129, Windows and Linux x64, each with `--route dir`,
`local` and `git`. Both packages
passed the production compiler. The first used `excludeHookEventsFor` to
remove its own `Stop`; the second installed a relocated standard export.
Only the second had a `Stop` registration. Neither output was edited.

1. `Describe`: the second plugin's reason reached the first plugin's
   native `userPromptSubmitted` hook. The follow-up request included the
   reason and both native context additions. The two portable
   `UserPromptSubmit` commands ran only for the external submission.
2. `Intercept`: after the first model response the native guard blocked
   the new reason. The CLI returned 1 with the guard's message. There
   was no follow-up request or second `Stop`.
3. `Abstain`: resume with a fresh prompt. The request contained none of
   the blocked instruction, the guard's message or the context added
   before the block. `Stop` saw `false` again and returned nothing.
4. `Repeat`: submit the exact blocked instruction with `-p`. Both portable
   prompt commands ran. The native guard blocked it before any request.
   Its input was identical to the continuation's except for `timestamp`:
   same `sessionId`, `cwd` and `prompt`, no indication of origin.

The [standard (§7.3.8)](https://github.com/agentplugins/agent-plugins-spec/blob/v1.1.0/spec/1.1.0.md#738-stop)
allows a client-specific hook to prevent a continuation. An exclusion
controls registrations in one package. It cannot prevent native hooks
from seeing instructions from other packages. Filtering a repeated
string would also skip a real prompt.

### Can a plugin's own prompt guard block preventStop?

**Live probe, 2026-12-20.** Repeat the four [sibling scenarios](#can-a-siblings-stop-reach-a-native-guard)
with the same native prompt chain. This time that plugin's own native
`turn.stop` returns `preventStop(reason)` on the initial response to
`Describe` and `Intercept`. Neither installation has a portable `Stop`.

- `--probe-native-stop solo` installs just one native package built from
  a 1.0 manifest, with `compatibility.minimum: "approximate"` for native
  prevention. There is no portable command.
- `--probe-native-stop overlay` copies a 1.1 manifest, `hooks.json` and
  script onto that native output after compilation. It adds a second,
  re-imported plugin. Each has just `SessionStart` and `UserPromptSubmit`
  as portable events. This control tests the client independently of
  the named 1.1 package compiler.

On Copilot CLI 1.0.128 and 1.0.129, Windows and Linux x64, `-p` via
directory, local and git marketplaces, both cases produced the same
native behavior. `Describe` delivered the instruction to `userPromptSubmitted`
and the model received both ordered context additions on the follow-up.
`agentStop` saw `false`, then `true`. `Intercept` blocked the continuation
after the first response. On `Abstain`, neither the blocked instruction,
reason nor context reached the model. `Repeat` submitted the identical
instruction externally and was blocked before any model request. Only
`timestamp` differed between those two native prompt inputs. In the
overlay, both portable prompt handlers ran on the external replay and
neither ran on the continuation.

The `solo` directory control on Linux x64 also passed on 1.0.101 and
1.0.106. A native prompt hook can block the same plugin's requested
follow-up even on clients that don't need to read a 1.1 package.

### Native prompt and stop in one named build

**Live probe, 2026-12-20.** Copilot CLI 1.0.128 and 1.0.129, Windows
and Linux x64, headless `-p` via `--plugin-dir`, local and git marketplaces.
Use the compiler output directly. `--probe-native-stop pair` selects
native `prompt.before` and `turn.stop`; `full` adds `session.start`.
Both use the approximate floor for native prevention. The two plugins
declare only `SessionStart` and `UserPromptSubmit` as portable commands.
The second plugin is re-imported after relocation as above.

- `Describe` and `Updated`: one native follow-up with both ordered
  native context additions. The raw and SDK stop flags went from `false`
  to `true`. No portable prompt command ran on that follow-up.
- `Deny`, `Own`, `Sibling`: the native guard and each portable guard
  could independently block a submission before any request or stop.
  All three prompt handlers ran, including those in the other plugin.
- `Intercept`: the native guard blocked its own plugin's instruction after
  one response. `Abstain` resumed with a fresh `false` flag. `Repeat`
  submitted the blocked instruction externally and the same guard blocked
  it before any request. Its inputs differed only by `timestamp`. Both
  portable prompt commands ran on the external replay.
- `Fail`: the second plugin's failed prompt command contributed no
  context. The first plugin's context reached the model. No denied
  prompt, instruction or associated context appeared in later requests.
- Each new session had both portable start contexts once. Only `full`
  added native session context and replaced it on resume. After updating
  the first plugin, both retained their own data.

The two native hooks interact just as they do in the `solo` control.
Selecting this combination requires its own evidence. It does not
qualify a package containing portable `Stop` and native `prompt.before`.

### What if two plugins have the same name?

**Live probe, 2026-12-20.** `--named-version` with `--probe-names`,
Copilot CLI 1.0.128 and 1.0.129, Windows and Linux x64, headless `-p`.
[The probe](names.mjs) builds A with native session and prompt hooks and
B from a relocated standard export. Both declare the same `plugin.json`
name. A's portable guard denies `Own`, B's denies `Sibling`. Each test
uses a fresh session. Check the invocations, exit status, specific reason
and actual requests to the loopback model.

- `--route dir`: given two `--plugin-dir` arguments pointing to differently
  named folders, Copilot warned that the name was already loaded and skipped
  the second directory. Only A ran. `Own` was blocked; `Sibling` reached
  the model. Reversing the arguments reversed both outcomes. B also
  worked alone. Changing only B's manifest name with both paths fixed made
  both guards run and both submissions fail before a model request.
- `--route local` and `--route git`: install A from one marketplace and
  supply B with `--plugin-dir`. Then install B from a second marketplace
  and omit the directory argument. In both cases both plugins ran and
  received distinct data directories. Either guard could block a prompt.

The directory conflict happens at loading. Unlike the
[Claude Code marketplace control](../agent-plugins-boundaries/README.md#which-claude-code-installations-run-hooks),
these runs did not show a skipped guard among two enabled marketplace
plugins. Report the distinct-name condition specifically for `--plugin-dir`.

### Scope

These observations support a **scoped** direct check for those exact builds.
They do not establish general client conformance, interactive behavior,
other delegation modes, attachments, arbitrary command forms, authored native
overlays, MCP or skill loading, other events, timeout behavior, host
limits, or the correctness of the author's executable. Scheduled playback
repeats the supported package checks on newer builds, not the separate
`--probe-…` experiments. A pass does not widen the profile.
