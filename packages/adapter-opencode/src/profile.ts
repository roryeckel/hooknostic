import type { CapabilityProfile } from "@hooknostic/core";

/**
 * OpenCode capability data. OpenCode plugins are persistent in-process
 * modules, not subprocesses; the generated shim never exposes module lifetime
 * as portable state (ADR-0002). Version facts live in `source.validatedOn`,
 * not prose.
 */
export const opencodeCapabilityProfiles: CapabilityProfile[] = [
  {
    range: ">=1.10 <2",
    source: {
      date: "2026-08-29",
      validatedOn: [
        {
          version: "1.18.18",
          date: "2026-08-20",
          method: "captured",
          artifact: "fixtures/opencode/1.18",
          what: "live plugin hook payloads incl. in-place args-mutation behaviour",
        },
        {
          version: "1.18.19",
          date: "2026-08-20",
          method: "type-derived",
          artifact: "fixtures/opencode/1.18",
          what: "@opencode-ai/plugin published Hooks type definitions (dist/index.d.ts)",
        },
        {
          id: "opencode-client-1.18.25",
          version: "1.18.25",
          date: "2026-08-29",
          method: "live-probe",
          artifact: ".capture/opencode-client",
          what: "plugin-client probe: promptAsync notification channel and session.idle timing",
        },
        {
          version: "1.18.25",
          date: "2026-08-30",
          method: "live-probe",
          what:
            "PWD env precedence: opencode trusts an inherited PWD over the process cwd " +
            "and runs the session in PWD's project -- where plugins may not exist. " +
            "Spawners must set PWD to agree with cwd (see the smoke's runCommand).",
        },
        {
          version: "1.18.25",
          date: "2026-09-01",
          method: "captured",
          artifact: ".capture/opencode-permission",
          what:
            "permission.ask plugin hook NEVER fires (upstream anomalyco/opencode #7006, which #9229 duplicates): " +
            "observe arrives via the permission.asked bus event on the generic event " +
            "callback, and denial works via client.postSessionIdPermissionsPermissionId " +
            'response "reject" (API true, command not executed, turn halts). The 1.18 ' +
            "permission fixtures' callback-envelope shape is type-derived, not captured.",
        },
        {
          version: "1.18.30",
          date: "2026-09-15",
          method: "live-probe",
          artifact: ".capture/opencode-context-channel",
          what:
            "experimental.chat.system.transform is a real model-visible channel: a string " +
            'pushed into output.system arrived as its own role:"system" message in the ' +
            "recorded request body. The sibling chat.params channel is NOT one -- " +
            "output.options.systemPrompt landed as a top-level JSON key beside model and " +
            "max_tokens, which no OpenAI-compatible API reads (this retires the widely " +
            "copied plugin approach whose success log is non-evidence). " +
            "Cadence is per model request, not per session: one user turn produced two " +
            "invocations, for the title-generation and build agents. input.sessionID was " +
            "present on both, though the published typings declare it optional, so the " +
            "decoder tolerates its absence. output carries exactly the one key system.",
        },
        {
          version: "1.14.17",
          date: "2026-09-15",
          method: "type-derived",
          artifact: ".capture/opencode-context-channel",
          what:
            "experimental.chat.system.transform is declared with an identical signature " +
            "(input { sessionID?, model }, output { system: string[] }) in the published " +
            "@opencode-ai/plugin typings at 1.14.17, 1.16.0 and 1.18.18. opencode-ai " +
            "publishes no 1.10.x-1.13.x release, so 1.14.17 is this profile range's floor in " +
            "practice and the callback is declared across all of it. Only the 1.18.30 " +
            "delivery behaviour is live-probed; the intervening versions rest on the type " +
            "declaration, which is why observe/context.add cite both records.",
        },
        {
          version: "1.18.30",
          date: "2026-09-15",
          method: "live-probe",
          artifact: ".capture/opencode-context-channel",
          what:
            "OpenAI-OAuth path: the same output.system push reaches the model even though " +
            "prepare() sends no system messages on it, joining the array into the " +
            "provider-options instructions field instead. Captured effect-level rather than " +
            "on the wire, because the OAuth path ignores a baseURL override and reaches " +
            "OpenAI directly: with no plugin the model answered the prompt normally, and " +
            "with an injected directive it returned the directive's token instead. So the " +
            "channel is provider-path independent, but its delivered shape is not.",
        },
        {
          version: "1.18.31",
          date: "2026-09-15",
          method: "live-probe",
          artifact: ".capture/harness-playback",
          what:
            "model.request.before delivery still holds on a build past the one it was " +
            "established on, through the repeatable offline lane rather than a one-off " +
            "probe: driven against a loopback model server, a string pushed into " +
            'output.system arrived as a role:"system" message in EVERY recorded request ' +
            "of the session, which is the per-request cadence cell itself and not merely " +
            "presence somewhere among them. Deliberately SCOPED -- openai-compatible " +
            "provider path, wire-level, one capability family. It re-confirms neither the " +
            "OpenAI-OAuth delivery shape nor the chat.params negative, both of which rest " +
            "on the 1.18.30 records above; and being a scoped record it does not raise the " +
            "scheduled-playback baseline, so harness-watch still owes this build a full " +
            "lane sweep (ADR-0009).",
        },
        {
          version: "1.18.31",
          date: "2026-09-27",
          method: "captured",
          artifact: "fixtures/opencode/1.18",
          what: "read, write, edit and apply_patch tool.execute.before payloads over the loopback model (.capture/file-tools): read/write/edit name the path filePath; a GPT-like model id swaps edit/write for apply_patch, whose patchText carries a Codex-grammar patch",
        },
        {
          version: "1.18.32",
          date: "2026-09-28",
          method: "captured",
          artifact: ".capture/opencode-turn-fields",
          what:
            "turn fields over the loopback model: at session.idle, client.session.messages answers { data, request, response } " +
            "with data a list of { info, parts }; one assistant message per model step, each with parentID = the user " +
            "message id, and the final text part holds the last reply. chat.message input carried no messageID; " +
            "output.message.id is the user message id (fixtures/opencode/1.18 session-idle-with-messages, " +
            "chat-message-without-message-id).",
        },
        {
          version: "1.18.33",
          date: "2026-09-29",
          method: "captured",
          artifact: "fixtures/opencode/1.18",
          what: "chat.message, session.created, session.idle and bash tool.execute.before/after envelopes from a harness-watch drift session over the loopback model (.capture/harness-drift), replacing type-derived shapes: chat.message input carries model instead of agent/messageID, bus events carry event.id, the bash tool offers no description arg, and tool.execute.after metadata carries output/exit/truncated",
        },
        {
          version: "1.18.33",
          date: "2026-09-30",
          method: "live-probe",
          artifact: ".capture/opencode-dispose",
          what:
            "one-shot opencode run over the loopback model, isolated state: the event handler is not awaited, and without " +
            "dispose the process exited 41 ms after session.idle with a 3 s idle task unfinished. A plugin's dispose is " +
            "called about 45 ms after idle and awaited: the task finished and the process exited 3.07 s after idle; a " +
            "dispose that took 25 s more held it 28 s, so the host does not bound dispose. With the generated shim, a " +
            "3 s turn.stop hook declaring lastMessage finished before exit; with its dispose removed it never did. " +
            "Whether earlier supported builds call and await dispose was not established.",
        },
        // scheduled-playback: at most one rolling live-probe record, rewritten
        // in place by scripts/record-playback-validation.mjs (harness-watch
        // workflow). Git history is the audit trail; see ADR-0009 and
        // .capture/harness-playback/README.md. Keep field order stable.
        // scheduled-playback:begin
        {
          version: "1.19.6",
          date: "2026-11-23",
          method: "live-probe",
          artifact: ".capture/harness-playback",
          what: "scheduled model-free playback vs a newer build: artifact discovery, rewrite/block markers, and lifecycle events verified",
        },
        // scheduled-playback:end
        {
          version: "1.18.34",
          date: "2026-10-04",
          method: "live-probe",
          artifact: ".capture/shell-dialects",
          what: "Windows loopback shell interpreter probe: tool.execute.before bash payload and executed Node process ancestry establish Windows powershell.exe for this isolated configuration.",
        },
        {
          version: "1.18.34",
          date: "2026-10-04",
          method: "live-probe",
          artifact: ".capture/shell-dialects",
          what: "macOS loopback shell interpreter probe: captured tool.execute.before bash payload and executed Node process ancestry establish /bin/bash for this isolated GitHub runner configuration.",
        },
        {
          version: "1.18.34",
          date: "2026-10-10",
          method: "captured",
          artifact: "fixtures/opencode/1.18",
          what: "tool-before-shell-cmd and tool-before-shell-tcsh: tool.execute.before payloads from sessions whose tool.definition hook stated the bash tool's shell, cmd on Windows and tcsh on Linux. Pins the stated shell as the source of tool.shell.dialect, and tcsh as a shell with none (ADR-0029).",
        },
        {
          version: "1.18.0",
          date: "2026-10-10",
          method: "live-probe",
          artifact: ".capture/shell-dialects",
          what: "Windows loopback shell interpreter probe on the floor of the recommended range: the bash tool.definition description stated Shell: powershell before the call, and powershell.exe ran.",
        },
        {
          version: "1.18.18",
          date: "2026-10-10",
          method: "live-probe",
          artifact: ".capture/shell-dialects",
          what: "Windows loopback shell interpreter probe on the reference build: the bash tool.definition description stated Shell: powershell before the call, and powershell.exe ran.",
        },
        {
          version: "1.18.34",
          date: "2026-10-10",
          method: "live-probe",
          artifact: ".capture/shell-dialects",
          what: "Linux container shell interpreter probe: the bash tool ran bash, zsh and tcsh by SHELL, and bash where SHELL named fish or was unset; the tool.definition hook stated each by name before the call.",
        },
        {
          version: "1.18.34",
          date: "2026-10-10",
          method: "live-probe",
          artifact: ".capture/shell-dialects",
          what: "Windows loopback shell interpreter probe: one bash tool ran powershell.exe, Git for Windows bash.exe, cmd.exe and pwsh.exe by host configuration under identical tool.execute.before input, and the tool.definition hook stated each shell by name before the call.",
        },
        {
          version: "1.18.34",
          date: "2026-10-11",
          method: "live-probe",
          artifact: ".capture/shell-dialects",
          what: "macOS runner shell interpreter recapture: with SHELL naming bash, the bash tool ran bash and the tool.definition hook stated bash before the call, naming the platform darwin. No other macOS configuration was captured.",
        },
        {
          id: "opencode-notice-1.18.18",
          version: "1.18.18",
          date: "2026-10-30",
          method: "live-probe",
          artifact: ".capture/opencode-notice",
          what: "Windows loopback session-start notice probe: client.tui.showToast and tui.publish(tui.toast.show) at session.created render on the TUI screen, local or attached to serve, and appear in no model request. Under opencode run they return true and nothing appears; under serve they are only tui.toast.show events. A toast sent during plugin init is lost under the TUI, and awaiting it inside init hung opencode run. promptAsync noReply is shown as a user message and reaches the model.",
        },
        {
          id: "opencode-notice-1.19.5",
          version: "1.19.5",
          date: "2026-10-30",
          method: "live-probe",
          artifact: ".capture/opencode-notice",
          what: "The 1.18.18 session-start notice probe repeated on the latest 1.x with the same results: the TUI-only toast at session.created is shown and is invisible to the model, it is inert under run, appendPrompt text reaches the model with the next submission, and noReply reaches the model.",
        },
        {
          version: "1.18.18",
          date: "2026-12-09",
          method: "live-probe",
          artifact: "packages/cli/test/harness-playback.test.ts",
          what: "Windows loopback playback, isolated state: a tool.execute.before hook answered the shell call with replaceInput(null), built with onHookError block. Before the shim refused such a rewrite it assigned output.args = null, and the original command still ran, unreported: OpenCode ignored the reassigned args. Refused at dispatch as HN401, the call was blocked and the command did not run.",
        },
        {
          version: "1.15.11",
          date: "2026-12-08",
          method: "type-derived",
          artifact: ".capture/opencode-dispose",
          what: "@opencode-ai/plugin dist/index.d.ts first declares Hooks.dispose?: () => Promise<void> at 1.15.11 (1.15.10 has none). The type does not establish whether or when a host calls it; that rests on the 1.18.33 live probe.",
        },
        {
          version: "1.19.6",
          date: "2026-12-08",
          method: "type-derived",
          artifact: ".capture/opencode-dispose",
          what: "@opencode-ai/plugin dist/index.d.ts still declares Hooks.dispose?: () => Promise<void> at the latest 1.x, as at 1.18.18 and 1.18.33.",
        },
        {
          id: "opencode-model-1.18.33",
          version: "1.18.33",
          date: "2026-12-14",
          method: "captured",
          artifact: "fixtures/opencode/1.18",
          what: 'The retained chat.message envelopes of 1.18.33 (chat-message, the Linux drift lane) and 1.18.32 (chat-message-without-message-id, Windows) carry input.model as {providerID, modelID} ({"providerID":"drift","modelID":"hooknostic-playback"} on 1.18.33); decoded for this range they carry modelID as model.id and providerID as model.provider (ADR-0049). experimental.chat.system.transform\'s input.model in its fixture is type-derived, so it backs no rating.',
        },
      ],
      notes: [
        "https://opencode.ai/docs/plugins (fetched 2026-08-20); that page now documents v2, and the v1 plugin docs are at https://opencode.ai/v1/docs/plugins/ (read 2026-12-08)",
        'anomalyco/opencode#7006 (#9229 is its duplicate) was closed on 2026-10-01: upstream replaced permission.ask with permission.evaluate in v2 only, and "The 1.x permission.ask hook still doesn\'t fire" (.capture/opencode-permission/README.md)',
      ],
    },
    // Optional event fields (ADR-0027). Tool callbacks carry callID; the
    // permission.asked bus event carries tool.callID. The turn fields rest on
    // .capture/opencode-turn-fields (1.18.32).
    fields: {
      "tool.before.correlation.toolCallId": { level: "exact" },
      "tool.after.correlation.toolCallId": { level: "exact" },
      "permission.request.correlation.toolCallId": { level: "exact" },
      "prompt.before.correlation.turnId": {
        level: "exact",
        rationale:
          "the id of the user message chat.message creates (output.message.id), which every assistant message of the turn names as its parentID. Not input.messageID: that is the caller-supplied id, absent in the 1.18.32 capture.",
      },
      // ADR-0049: chat.message's own input.model, verbatim.
      "prompt.before.model.id": {
        level: "exact",
        rationale:
          "chat.message's input.model.modelID, copied verbatim: the model OpenCode reports for the prompt (the loopback model in every capture). Only on prompt.before; experimental.chat.system.transform's input.model is not captured, so model.request.before carries none.",
        evidence: [{ record: "opencode-model-1.18.33" }],
        sources: ["chat.message"],
      },
      "prompt.before.model.provider": {
        level: "exact",
        rationale:
          "chat.message's input.model.providerID, copied verbatim: the provider OpenCode states apart from the model id, set only beside model.id.",
        evidence: [{ record: "opencode-model-1.18.33" }],
        sources: ["chat.message"],
      },
      "turn.stop.lastMessage": {
        level: "emulated",
        rationale:
          "session.idle carries only the session id, so the shim reads the session back with client.session.messages and joins the text parts of the latest assistant message of the turn that has any (synthetic and ignored parts skipped). One assistant message per model step, as on Claude. Absent when the host supplies no client, the read fails or exceeds its 10 s bound, or the turn produced no text. Read only when a turn.stop hook declares this field or correlation.turnId. On an aborted turn the text is whatever was stored at the first of its two idles.",
      },
      "turn.stop.correlation.turnId": {
        level: "emulated",
        rationale:
          "the parentID of the turn's last assistant message, from the same session read as lastMessage: the id prompt.before reports for the prompt that started the turn. Absent under the same conditions as lastMessage, or when no assistant message followed the last user message.",
      },
    },
    matrix: {
      "session.start.observe": {
        level: "emulated",
        rationale:
          "observed via plugin initialization and session.created on the server event bus; there is no per-session subprocess start.",
      },
      // No context channel at session start → session.start.context.add unsupported.
      "session.start.notify": {
        level: "approximate",
        rationale:
          "client.tui.showToast at session.created is user-only, but only under a TUI, local or attached to serve: it reached no model request, and under opencode run the call succeeds and nothing appears. The toast is transient and a newer toast replaces it. Best-effort: a silent no-op without a client or if the call fails (.capture/opencode-notice).",
        evidence: [{ record: "opencode-notice-1.18.18" }, { record: "opencode-notice-1.19.5" }],
      },

      "session.end.observe": {
        level: "approximate",
        rationale:
          'closest signals are session.deleted/session.idle on the event bus; OpenCode sessions persist and may resume, so "end" is not a native concept.',
      },

      "prompt.before.observe": {
        level: "emulated",
        rationale:
          "observed via the chat.message callback when a user message is received; the callback cannot veto the prompt.",
      },
      // prompt.before.block / context.add unsupported.

      "model.request.before.observe": {
        level: "exact",
        rationale:
          "via experimental.chat.system.transform (experimental-prefixed upstream API), which " +
          "fires once per model request -- exactly what the portable event names.",
      },
      "model.request.before.context.add": {
        level: "exact",
        rationale:
          "strings pushed into output.system reach the model as its system instructions on " +
          "both provider paths; only the wire SHAPE differs, so a hook must not assume one. " +
          "On an api-key/openai-compatible provider each string becomes its own " +
          'role:"system" message (captured live on 1.18.30, wire-level). On the ' +
          "OpenAI-OAuth path prepare() joins the same array into the provider-options " +
          "`instructions` field and sends NO system messages; that path ignores a baseURL " +
          "override and reaches OpenAI directly, so it was captured effect-level instead -- " +
          "an injected directive changed the model's answer (.capture/opencode-context-channel). " +
          "Push, never reassign: the harness passes the array it builds the request from. " +
          "Delivery is live-probed on 1.18.30 only; the callback and its signature are " +
          "type-derived across the range from 1.14.17, the earliest published release in it. " +
          "NOTE the sibling chat.params channel is NOT this -- its output.options bag is " +
          "spread into the request body as top-level JSON keys, so a systemPrompt written " +
          "there reaches the wire as a field no OpenAI-compatible API reads.",
      },

      "tool.before.observe": { level: "exact" },
      "tool.before.block": {
        level: "exact",
        rationale: "throwing inside tool.execute.before aborts the tool call.",
      },
      // No ask-from-hook mechanism → requestApproval unsupported.
      "tool.before.input.replace": {
        level: "exact",
        rationale:
          "mutating output.args in tool.execute.before rewrites the tool input. OpenCode ignores a reassigned output.args (1.18.18), so the replacement is written into it in place, and only a plain object replacing plain-object args can be: null, a string, a number or an array, or any replacement for args that are not a plain object, is refused at dispatch as HN401 under onHookError, before any later hook sees it. Under continue the call goes on with the last input accepted; under block it is blocked. A write that cannot complete (args that take no new keys, have a key that cannot be removed, or were replaced in output.args by a hook) is checked before anything changes and reported as an internal error, with the args left whole.",
      },
      // No model-visible context channel on tool events → context.add unsupported.

      "tool.after.observe": { level: "exact" },
      "tool.after.output.replace": {
        level: "approximate",
        rationale:
          "mutating output.output replaces string results exactly, but non-string replacements are JSON-serialized and therefore change type and semantics.",
      },
      // No block-continuation channel → unsupported.

      // No tool-failure callback → tool.error unsupported.

      "permission.request.observe": {
        level: "emulated",
        rationale:
          "observed via the permission.asked bus event on the generic event callback -- NOT " +
          "via the documented permission.ask hook, which never fires on 1.18.x (captured live " +
          "on 1.18.25, .capture/opencode-permission; upstream anomalyco/opencode #7006, closed " +
          'for 1.x as "The 1.x permission.ask hook still doesn\'t fire"). The ' +
          "emulation covers the normalizing view only: a permission.ask registration in a " +
          "user plugin would also never fire.",
      },
      "permission.request.block": {
        level: "approximate",
        rationale:
          'denial posts client.postSessionIdPermissionsPermissionId { response: "reject" } ' +
          "from the permission.asked bus event (captured live on 1.18.25: API answers true, " +
          "the command does not run, the turn halts). Approximate because it is a round-trip " +
          "through the server API rather than an in-callback mutation, it is a silent no-op " +
          "without a client, and the documented output.status channel is unreachable on " +
          "1.18.x (the permission.ask callback never fires; upstream anomalyco/opencode #7006, " +
          "where upstream replaced it only in v2, with permission.evaluate).",
      },

      "context.compact.before.observe": {
        level: "exact",
        rationale: "via experimental.session.compacting (experimental-prefixed upstream API).",
      },
      "context.compact.before.context.add": {
        level: "exact",
        rationale: "output.context strings are appended to the compaction prompt (experimental-prefixed upstream API).",
      },
      // Compaction cannot be blocked → context.compact.before.block unsupported.

      "context.compact.after.observe": {
        level: "emulated",
        rationale: "observed via session.compacted on the server event bus.",
      },

      // No subagent lifecycle callbacks → agent.start / agent.stop unsupported.

      "turn.stop.observe": {
        level: "approximate",
        rationale:
          "session.idle on the event bus approximates turn completion: it is one per turn when a turn ends normally, but an aborted turn fires it twice, so one turn ending can dispatch turn.stop more than once. The bus event carries only the session id; lastMessage and correlation.turnId come from a session read, see the field ratings. In the build measured by .capture/opencode-dispose (see its validatedOn record), OpenCode does not await event handlers, and a one-shot `opencode run` exits at idle after awaiting the plugin's dispose. Whether earlier supported builds call and await dispose is unverified: in-flight hooks may still be cut off at idle on those targets. If the host calls dispose, the shim waits for in-flight hooks for up to their budgets plus one 10 s host round trip, 15 s at most. A hook still running then is cut off.",
      },

      "turn.stop.prevent": {
        // approximate, not emulated: the mechanism does not merely differ, its
        // observable behaviour depends on how OpenCode was launched. Note this
        // sits at the same level as turn.stop.notify below, which is deliberate
        // -- notify still lands its message under `opencode run`, so rating
        // prevent higher would invert the two.
        level: "approximate",
        rationale:
          "no native stop-prevention channel; the reason is posted back into the session with client.session.promptAsync (no noReply), which makes the agent take another turn. Requires a session that outlives the event: under `opencode run` the process exits at session.idle before the posted turn can start, so prevention is inert there -- it works in an interactive session or against `opencode serve`. Also a silent no-op if the host supplies no client, if the bus event carries no session id, or if the post fails. Unlike Claude and Codex there is no stop_hook_active flag and no block cap, so a hook that always prevents will loop -- it must carry its own terminating condition.",
        evidence: [{ record: "opencode-client-1.18.25" }],
      },

      "turn.stop.notify": {
        level: "approximate",
        rationale:
          "no user-only message channel; the message is posted with client.session.promptAsync noReply:true, which reaches the user without driving a turn but also appends it to the conversation as a user-role message, so the model reads it on the next turn. Best-effort: a silent no-op without a client, without a session id on the bus event, or if the post fails.",
      },
    },
  },
];
