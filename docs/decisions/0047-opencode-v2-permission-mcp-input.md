# ADR-0047: OpenCode v2 permission requests could carry an MCP call's input

## Status

Proposed, 2026-12-09. A note, not an implementation: decoding this would add
a normalized field to `permission.request` on OpenCode v2, which needs the
owner's decision and one more capture.

## Context

On OpenCode v2, `permission.request` is approximate. A permission
evaluation's payload has the action, the resources and the call's id, but no
tool name or input. So the event's `tool` stays `kind: "other"` with no input,
and the native fields stay in `raw`. MCP identity is not normalized on v2 at
all: a custom tool can share a connected server's namespace (ADR-0032 and
`.capture/opencode-v2-mcp`).

From 2.3.0, an MCP tool's evaluation carries `metadata: { input: ... }`:

| Build | Evaluation for the MCP tool `hooknostic_hooknostic_echo` |
| --- | --- |
| 2.0.17 | `metadata: {}` |
| 2.3.0, 2.3.1, 2.4.6 | `metadata: { input: {} }` |

These come from the Code Mode drive (`drive.mjs codemode-ask`, local scratch
captures; the audit is in #337). The shell, read, skill and subagent
evaluations carried no `metadata` on any build from 2.0.17 to 2.4.6.

In every capture the MCP call's own arguments were `{}` (the server's
`tools/call` had `arguments: {}`). The evidence agrees with
`metadata.input` being the call's input, but does not show it. A call with
non-empty arguments has not been captured.

## Proposal

1. **Capture first.** Use an MCP tool with a required argument, called
   directly and through Code Mode, and compare `metadata.input` with the
   `tools/call` arguments, on the earliest build that carries it (2.3.0) and
   the newest.
2. **If they match, rate a new field** for `permission.request` on v2,
   version-split at the capture that proves it: `tool.input` from
   `metadata.input` (ADR-0027). The tool stays `kind: "other"` with
   `tool.nativeName` `"unknown"`, as the decoder sets it today; the
   evaluation's `action` stays in `raw`. This proposes no change to either.
   The input would not settle MCP identity, which ADR-0032 still governs. Raw
   forms survive as now.
3. **If they do not match** (Code Mode wraps or drops them), record that and
   leave the event as it is.

## Consequences if accepted

A permission hook on v2 could read what an MCP call is about to send, as a
`tool.before` hook can. It would still not see which server owns the tool.
For other tools the field stays absent, which is the documented signal to
fall back to `raw`.
