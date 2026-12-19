import type { CapabilityLevels } from "@hooknostic/runtime";
import { dispatch, isInstance, reportHandlerErrors, reportInternalError } from "@hooknostic/runtime";
import type { HookEventName, ModelSources, PluginSpec, RuntimePolicy, SupportLevel } from "@hooknostic/sdk";
// Value imports must stay on the SDK/runtime: pulling `@hooknostic/core` into
// the shim bundles esbuild into every generated artifact (see docs/design.md).
import { copyJsonValue, hookAppliesToTarget } from "@hooknostic/sdk";

import { type PiApplication, planPiApplication } from "./apply.js";
import type { PiEnrichment, PiNativeEvent } from "./decode.js";
import { decodePi, PiDecodeError } from "./decode.js";
import { PiRunTracker, type PiSettledRun } from "./settle.js";
import { PI_MCP_PREFIX, piFileCodec, piShellCodec } from "./toolmap.js";
import { isPlainRecord, validatePiEffect } from "./validate.js";

export interface PiShimOptions {
  targetId?: string;
  capabilities: CapabilityLevels;
  minimumCapabilityLevel?: SupportLevel;
  policy?: RuntimePolicy;
  harnessVersion?: string;
  /**
   * Whether the target is within pi's 1.x line, settled by the generated entry
   * from the target range (ADR-0032). Absent: the reference build's line.
   */
  nativeMcp?: boolean;
  /**
   * Absolute Agent Plugin root, surfaced to handlers as `ctx.plugin.root`
   * (ADR-0020). The generated entry resolves it from its own location.
   */
  pluginRoot?: string;
  /**
   * The native sources of each model field the build's target range rates
   * (ADR-0049), settled at build time. Absent: no model.
   */
  model?: ModelSources;
}

/**
 * Minimal structural view of the pi ExtensionAPI the shim needs beyond event
 * handlers. Described locally rather than imported: this package deliberately
 * has no dependency on `@earendil-works/pi-coding-agent`, and everything is
 * optional because the guard that matters is the runtime feature-detect, not
 * the type.
 */
export interface PiExtensionApi {
  on?: (event: string, handler: (event: unknown, ctx: unknown) => Promise<unknown> | unknown) => void;
  sendMessage?: (message: unknown, options?: { triggerTurn?: boolean }) => void;
  /** The registered tools, each with the `sourceInfo` of the registration pi runs. */
  getAllTools?: () => unknown;
}

/** The source pi reports for the tool registered under `name`, if it can be read. */
function registeredToolSource(pi: PiExtensionApi, name: string): unknown {
  const tools = pi.getAllTools?.();
  if (!Array.isArray(tools)) return undefined;
  const registered: unknown = tools.find((tool) => isPlainRecord(tool) && tool["name"] === name);
  return isPlainRecord(registered) ? registered["sourceInfo"] : undefined;
}

/**
 * The settled session's branch, from ctx.sessionManager.getBranch(), or
 * undefined when ctx cannot give it: ctx is the host's live object and may be
 * stale (.capture/pi/README.md), so it is read here, never cached.
 */
function settledBranch(ctx: unknown): unknown {
  try {
    return (ctx as { sessionManager?: { getBranch?: () => unknown } } | undefined)?.sessionManager?.getBranch?.();
  } catch {
    return undefined;
  }
}

/** The subscription set returned by `createHooknosticExtension`. */
export interface HooknosticExtension {
  (pi: PiExtensionApi): void;
}

type PiHandler = (event: unknown, ctx: unknown) => Promise<unknown> | unknown;

function isMutablePlainRecord(value: unknown): value is Record<string, unknown> {
  return (
    isPlainRecord(value) &&
    Object.isExtensible(value) &&
    Reflect.ownKeys(value).every((key) => Object.getOwnPropertyDescriptor(value, key)?.configurable === true)
  );
}

/**
 * Build the pi event subscriptions for a portable plugin. pi imports the
 * extension module in-process and calls the default factory with the
 * ExtensionAPI; every handler invocation decodes and dispatches independently
 * (ADR-0002) and no ctx is cached across invocations, respecting pi's
 * stale-ctx discipline (captured: a captured ctx used after a reload errors).
 * The one thing kept between pi events is the run tracker (settle.ts), which
 * decides how a stop prevention lowers and is never shown to a hook.
 */
export function createHooknosticExtension(plugin: PluginSpec, options: PiShimOptions): HooknosticExtension {
  const targetId = options.targetId ?? "pi";
  const invocation = {
    targetId,
    ...(options.harnessVersion !== undefined ? { harnessVersion: options.harnessVersion } : {}),
  };

  const events = new Set<HookEventName>(
    plugin.hooks.filter((hook) => hookAppliesToTarget(hook, invocation.targetId)).map((hook) => hook.event),
  );
  const readsTurnFields = plugin.hooks.some(
    (h) =>
      h.event === "turn.stop" &&
      hookAppliesToTarget(h, targetId) &&
      h.fields?.some((field) => field === "turn.stop.lastMessage" || field === "turn.stop.correlation.turnId"),
  );
  // Only a hook that declares turn.stop.prevent can have its stop lowered to a
  // continuation, so only then does the shim follow pi's runs.
  const mayPreventStop = plugin.hooks.some(
    (h) =>
      h.event === "turn.stop" && hookAppliesToTarget(h, targetId) && h.capabilities["turn.stop.prevent"] !== undefined,
  );

  /**
   * One dispatch: decode → dispatch → plan. Returns the native handler
   * result pi should see plus the planned application (the shim applies
   * post-turn effects through the ExtensionAPI itself).
   */
  const run = async (
    native: PiNativeEvent,
    enrichment: PiEnrichment,
    settledRun: PiSettledRun | undefined,
  ): Promise<{ result: unknown; application: PiApplication }> => {
    let event;
    try {
      event = decodePi(native, invocation, enrichment, {
        ...(options.nativeMcp === undefined ? {} : { nativeMcp: options.nativeMcp }),
        ...(options.model === undefined ? {} : { model: options.model }),
      });
    } catch (error) {
      if (isInstance(error, PiDecodeError)) return { result: undefined, application: {} }; // fail-open
      throw error;
    }
    const dispatchResult = await dispatch(plugin.hooks, event, {
      targetId,
      harness: event.harness,
      capabilities: options.capabilities,
      ...(options.minimumCapabilityLevel !== undefined
        ? { minimumCapabilityLevel: options.minimumCapabilityLevel }
        : {}),
      ...(options.policy !== undefined ? { policy: options.policy } : {}),
      shellCodec: piShellCodec,
      fileCodec: piFileCodec,
      validateEffect(effect) {
        if (effect.kind === "replaceInput" && !isMutablePlainRecord(native.event["input"])) {
          return "pi cannot apply a rewrite because the live tool input is not a mutable plain object";
        }
        // Refused here, before preventStop becomes terminal, so the hooks
        // after it still run on a run that did not complete, or on a stop with
        // no run of its own to judge; a continuation would restart a run or
        // continue a newer one (.capture/pi/README.md). The refusal is an
        // HN401, as for the rewrite above.
        if (effect.kind === "preventStop" && settledRun?.outcome === "incomplete") {
          return "the run did not complete (it was aborted or failed), and continuing would restart it";
        }
        if (effect.kind === "preventStop" && settledRun?.outcome === "unattributed") {
          return "the shim cannot tell which run this stop ends (pi 0.84 delivers stops late and out of order behind a slower extension), so continuing could restart a run that did not complete";
        }
        return validatePiEffect(effect);
      },
      ...(options.pluginRoot !== undefined ? { plugin: { root: options.pluginRoot } } : {}),
    });
    const application = planPiApplication(dispatchResult);

    // In-process: no stdout of our own, and a stray write corrupts the TUI's
    // alternate screen mid-turn. console.error is the one channel that does not.
    reportHandlerErrors(dispatchResult);

    const piEvent = native.event as Record<string, unknown>;

    const result = {
      ...(application.block !== undefined ? { block: true, reason: application.block.reason } : {}),
      ...(application.resultReplacement !== undefined ? application.resultReplacement : {}),
      ...(application.injectedMessage !== undefined ? { message: application.injectedMessage } : {}),
      ...(application.systemPrompt !== undefined ? { systemPrompt: application.systemPrompt } : {}),
      ...(application.compactCancel !== undefined ? { cancel: true } : {}),
    } as Record<string, unknown>;

    if (application.inputReplacement !== undefined) {
      // pi executes the live `event.input` after the handler returns and
      // performs no re-validation (0.84.4 type docs; verified by effect:
      // .capture/pi). The dispatcher has already rejected payloads that cannot
      // use this channel; reassignment is not an established channel.
      const existing = piEvent["input"];
      const replacement = application.inputReplacement;
      if (!isMutablePlainRecord(existing) || !isPlainRecord(replacement)) {
        throw new Error("pi input replacement escaped dispatch validation");
      }
      // A deep copy that keeps every value as the hook wrote it (-0, null
      // prototypes): dispatch's copy is frozen all the way down, and pi may
      // write into the live JavaScript arguments it runs.
      const replacementSnapshot = copyJsonValue(replacement, { freeze: false }) as Record<string, unknown>;
      for (const key of Reflect.ownKeys(existing)) {
        delete existing[key as keyof typeof existing];
      }
      Object.defineProperties(existing, Object.getOwnPropertyDescriptors(replacementSnapshot));
    }
    if (application.contextMessages !== undefined) {
      // pi honors the RETURN value here (unlike tool_call, whose documented
      // channel is in-place mutation): merge the context strings in and
      // return the array. The array is AgentMessage[] -- pi's converter drops
      // a system-role entry (observed live on 0.84.4), so the context rides
      // as a custom message the model sees verbatim (verified by effect:
      // .capture/pi context-inject probe; the same shape the prompt.before
      // channel uses). When the event carried no messages array there is
      // nothing to merge into, and the channel is a no-op.
      const messages = piEvent["messages"];
      if (Array.isArray(messages)) {
        result["messages"] = [
          ...messages,
          ...application.contextMessages.map((text) => ({
            role: "custom",
            customType: "hooknostic",
            content: text,
            display: false,
          })),
        ];
      }
    }

    return { result: Object.keys(result).length > 0 ? result : undefined, application };
  };

  /**
   * Fail open: an unintended throw here would deny the user's action (pi
   * treats a handler throw as an error surface, and an in-process bug must
   * never break the session). `prepare` reads the host's live objects, so it
   * runs inside the boundary too. A payload that is not ours returned from
   * `run` before this, silently; anything else is a Hooknostic defect, said
   * on console.error, the channel handler errors use, every time.
   */
  const runFailingOpen = async (
    name: string,
    prepare: () => { native: PiNativeEvent; enrichment: PiEnrichment },
    settledRun?: PiSettledRun,
  ): Promise<{ result: unknown; application: PiApplication }> => {
    try {
      const { native, enrichment } = prepare();
      return await run(native, enrichment, settledRun);
    } catch (error) {
      reportInternalError(error, name);
      return { result: undefined, application: {} };
    }
  };

  return (pi: PiExtensionApi) => {
    const runs = new PiRunTracker();
    /** A tracker update, failing open: it reads the host's live event. */
    const tracking =
      (update: (event: unknown) => void): PiHandler =>
      (event) => {
        try {
          update(event);
        } catch (error) {
          reportInternalError(error, "run tracking");
        }
        return undefined;
      };

    const handler =
      (name: string): PiHandler =>
      async (event, ctx) => {
        // Judged as the settle arrives, before any hook runs or awaits.
        let settledRun: PiSettledRun | undefined;
        if (name === "agent_settled" && mayPreventStop) {
          try {
            settledRun = runs.settled(event, ctx);
          } catch (error) {
            reportInternalError(error, name);
          }
        }
        const { result, application } = await runFailingOpen(
          name,
          () => {
            const ctxCwd = (ctx as { cwd?: unknown } | undefined)?.cwd;
            const ctxMode = (ctx as { mode?: unknown } | undefined)?.mode;
            const eventCwd = (event as { cwd?: unknown }).cwd;
            const cwd = typeof ctxCwd === "string" ? ctxCwd : typeof eventCwd === "string" ? eventCwd : process.cwd();
            const native: PiNativeEvent = {
              event: event as Record<string, unknown>,
              ctx: { cwd, ...(typeof ctxMode === "string" ? { mode: ctxMode } : {}) },
            };
            const enrichment: PiEnrichment = {};
            if (name === "agent_settled" && readsTurnFields) {
              // An unavailable native read leaves optional fields absent; the hook still runs.
              const branch = settledBranch(ctx);
              if (branch !== undefined) enrichment.branch = branch;
            }
            // Whose `details` an MCP-named result carries: pi's MCP extension, or
            // another extension under the same kind of name (.capture/pi-mcp).
            const toolName = (event as { toolName?: unknown }).toolName;
            if (
              name === "tool_result" &&
              options.nativeMcp !== false &&
              typeof toolName === "string" &&
              toolName.startsWith(PI_MCP_PREFIX)
            ) {
              try {
                const source = registeredToolSource(pi, toolName);
                if (source !== undefined) enrichment.toolSource = source;
              } catch {
                // An unavailable native read leaves the split absent; the hook still runs.
              }
            }
            return { native, enrichment };
          },
          settledRun,
        );

        // Warning, not info: Pi's own status line replaced an info notice after
        // reload, resume and fork (.capture/pi/README.md). Print mode has no UI
        // and shows nothing. A missing ctx.ui is a silent no-op, and so is one
        // that cannot be read: ctx is the host's live object, read in the try.
        if (name === "session_start" && application.notices !== undefined) {
          for (const message of application.notices) {
            try {
              const ui = (ctx as { ui?: { notify?: (message: string, level: string) => void } } | undefined)?.ui;
              ui?.notify?.(message, "warning");
            } catch {
              // Fail open.
            }
          }
        }

        // preventStop posts back into the session after the settled run.
        // Verified by effect (.capture/pi): sendMessage({triggerTurn: true})
        // starts another turn. A missing sendMessage is a silent no-op.
        // Only after a run that completed: after one that did not, that turn
        // would restart work the user cancelled or a request that failed, as
        // it did by effect on 0.84.4, 1.3.0 and 1.8.0 (.capture/pi/README.md).
        // Dispatch already refused preventStop for such a run (validateEffect
        // above), so no sendMessage is planned for it.
        // And only while pi still holds that run: the hooks awaited, and pi
        // had already marked it idle, so a newer run, session or branch would
        // otherwise get a stale continuation (settle.ts, stillCurrent).
        if (
          name === "agent_settled" &&
          application.sendMessage !== undefined &&
          settledRun?.outcome === "completed" &&
          runs.stillCurrent(settledRun, ctx)
        ) {
          for (const message of application.sendMessage) {
            try {
              pi.sendMessage?.(
                {
                  customType: "hooknostic",
                  content: message.content,
                  display: false,
                },
                { triggerTurn: true },
              );
            } catch {
              // Fail open.
            }
          }
        }
        return result;
      };

    // Run tracking first, so a run is known before any hook of this extension sees its events.
    if (events.has("turn.stop") && mayPreventStop) {
      pi.on?.(
        "before_agent_start",
        tracking(() => runs.runRequested()),
      );
      pi.on?.(
        "agent_start",
        tracking(() => runs.runStarted()),
      );
      pi.on?.(
        "message_end",
        tracking((event) => runs.messageEnded(event)),
      );
    }
    if (events.has("session.start")) pi.on?.("session_start", handler("session_start"));
    if (events.has("session.end")) pi.on?.("session_shutdown", handler("session_shutdown"));
    if (events.has("prompt.before")) pi.on?.("before_agent_start", handler("before_agent_start"));
    if (events.has("model.request.before")) pi.on?.("context", handler("context"));
    if (events.has("tool.before")) pi.on?.("tool_call", handler("tool_call"));
    if (events.has("tool.after") || events.has("tool.error")) pi.on?.("tool_result", handler("tool_result"));
    if (events.has("context.compact.before")) pi.on?.("session_before_compact", handler("session_before_compact"));
    if (events.has("context.compact.after")) {
      pi.on?.("session_compact", handler("session_compact"));
      pi.on?.("session_compact_failed", handler("session_compact_failed"));
    }
    if (events.has("turn.stop")) pi.on?.("agent_settled", handler("agent_settled"));
  };
}

// The generated entry resolves `pluginRoot` with this; it imports only the
// shim subpath, so the helper is re-exported here rather than from the runtime.
export { pluginRootFrom } from "@hooknostic/runtime";
