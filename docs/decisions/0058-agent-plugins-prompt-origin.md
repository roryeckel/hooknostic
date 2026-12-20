# ADR-0058: Check portable prompt delivery without promising user origin

## Status

Chosen for Agent Plugins 1.1, 2026-12-20. Clarifies the checked delivery
contract in [proposed ADR-0042](https://github.com/roryeckel/hooknostic/pull/332).

## Context

[§7.3.5](https://github.com/agentplugins/agent-plugins-spec/blob/v1.1.0/spec/1.1.0.md#735-userpromptsubmit)
says `UserPromptSubmit` **MUST** run for every external submission,
including programmatic requests and submissions directly to a subagent
when the client controls delivery. Internal delegation, agent reports
and automatic continuations **SHOULD NOT** trigger the event.

In the [Copilot comparison](../../.capture/agent-plugins-copilot/README.md#can-a-guard-identify-a-delegated-prompt),
delegating a task and submitting its text externally in the same session
produced identical portable inputs. All handlers ran in both cases. A
denial could prevent the child request while the parent continued, or
prevent the external submission before any model request.

## Decision

An extra call on delegation departs from a recommendation. It does not
skip a required guard. Keep verified `UserPromptSubmit` delivery available
for both authored and generated commands on these builds. Report the extra calls in `check`,
`build` and `inspect` for direct packages and `checkAgainst`. The check
covers delivery and handling of results under the stated conditions.
It cannot establish that a person wrote or approved the prompt.

Do not require an installation assumption: the recipient cannot configure
an origin field into these inputs. Never suppress a repeated prompt or
invent an agent ID. An identical resubmission is a new request. Native
hooks can declare the [optional child and parent IDs](0027-event-field-fidelity.md);
their absence cannot establish user origin either.

Missing required submissions, dropped denials or leaked context still
disqualify a route. The [separate restriction on native prompt hooks beside
portable Stop](0053-agent-plugins-event-selection.md#direct-coexistence-2026-12-20)
still applies: those hooks can block the continuation itself.
