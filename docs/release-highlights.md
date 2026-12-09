# Codex approval is reported unsupported

This release corrects a Codex capability claim and records Codex hook behaviour
through 0.175.0. **One change can fail a build that passed before:** a hook that
declares `tool.before.requestApproval` as `required` now fails on a Codex target
with HN201. Every other Codex rating, the decoders and the generated artifact
shapes are unchanged.

## What is included

- **Codex cannot ask for approval from a hook.** Codex's hook engine rejects
  `permissionDecision: "ask"`: the hook run is marked failed, no approval
  prompt appears, and the tool call runs as if the hook had not answered. The
  adapter rated the capability exact from the wire schema, which lists `ask`.
  Observed by effect on Codex 0.148.0, 0.174.0 and 0.175.0, in `codex exec` and
  the interactive TUI ([capture record](../.capture/codex-hook-ask/README.md)).
  `tool.before.requestApproval` is now `unsupported` on Codex, so `check` and
  `build` report it, and at runtime the effect is refused (HN401) rather than
  sent.
- **Codex tool events report the call's working directory.** From Codex
  0.166.0, a PreToolUse, PostToolUse or PermissionRequest for a call with its
  own `workdir` reports that directory as `cwd`, which reaches hooks as
  `session.cwd`; the session's other events keep the session's directory.
  Codex 0.175.0 adds `workspace_cwd`, `parent_tool_use_id` and
  `tool_target_is_remote` only on an `apply_patch` it intercepts from a shell
  command. Decoding is unchanged and the new fields stay in `event.raw`; see
  [concepts](concepts.md) and the
  [capture record](../.capture/codex-tool-cwd/README.md).
- **Inverted watches that can fail.** The scheduled Codex lane now sends the
  adapter's own `ask` and `updatedMCPToolOutput` wire through raw native hooks
  and requires Codex to keep rejecting both. The earlier output-replacement
  watch never sent the field, so it could not have noticed a change
  ([testing](testing.md)).
- **Captured fixtures.** Codex's PermissionRequest fixture is now a live
  capture (it was schema-derived), and new fixtures cover the per-call `cwd`
  and the 0.175.0 intercepted patch.

## Upgrading from 0.14.2

- **Upgrade the SDK and the CLI together**, to the same release; the CLI warns
  HN110 when they differ.
- **A Codex hook that requires approval no longer builds.** If a `tool.before`
  hook declares `requestApproval: "required"` and Codex is a target, `check`
  and `build` fail with HN201. Choose what the hook should do on Codex:

  - Declare approval `optional` and feature-detect it. Declare `block` too
    wherever the call must not proceed unreviewed, and use it explicitly when
    approval is unavailable:

    ```ts
    hook("tool.before", {
      id: "review-migrations",
      match: { kind: "shell" },
      capabilities: { requestApproval: "optional", block: "required" },
      run(event, ctx) {
        if (!event.tool.shell?.command.includes("migrate")) return;
        return ctx.capabilities.has("requestApproval")
          ? requestApproval("Database migration needs review")
          : block("Database migration needs review, and this harness cannot ask");
      },
    });
    ```

  - Or exclude Codex from that hook.

  An optional `requestApproval` that is returned without that check is refused
  at runtime on Codex (HN401) and handled by `onHookError`; with the default
  `continue`, the call runs, which is what Codex already did with `ask`.
- **Rebuild or re-sync.** Generated Codex artifacts carry the corrected
  capability map, so their bytes change. Until a project rebuilds, its Codex
  artifact keeps sending `ask`, which Codex rejects before running the call.
- **Re-approve Codex plugin hooks after updating.** From Codex 0.164.0, plugin
  hook approval is bound to the plugin's file contents; an update that changes
  the bundle needs the hooks approved again before they run
  ([installation](installing-artifacts.md#agent-plugins-layout)).

## Limits

- **The approval watch is headless.** It runs `codex exec` under
  `approval_policy = "on-request"`. A Codex change that honoured `ask` only in
  the interactive TUI would not fail it; the manual capture drive covers that
  surface.
- **Which directory `session.cwd` names on Codex tool events is an open
  decision.** Hooks that need the session's directory should not take it from
  a Codex tool event on 0.166.0 or later.
- **Some notes are source-read.** The Codex plugin re-approval rule, the
  `additionalContext` size limit (about 2,500 tokens before Codex substitutes a
  preview and a file path) and the 0.174.0 `SessionEnd` fix for child threads
  were read from upstream source, not reproduced here.
- **Captures ran on Windows.** macOS and Linux were not re-captured for these
  changes.

Start with the [README](../README.md); the [release runbook](releases.md)
describes preparation, draft creation, and publication.
