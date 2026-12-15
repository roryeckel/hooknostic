import type { CapabilityLevels } from "@hooknostic/runtime";
import { dispatch, isInstance, reportInternalError } from "@hooknostic/runtime";
import type { HookEvent, HookEventName, ModelSources, PluginSpec, RuntimePolicy, SupportLevel } from "@hooknostic/sdk";
// Value imports must stay on the SDK/runtime: pulling `@hooknostic/core` into
// the shim bundles esbuild into every generated artifact (see docs/design.md).
import { copyJsonValue, DEFAULT_RUNTIME, hookAppliesToTarget } from "@hooknostic/sdk";

import { planOpenCodeApplication } from "./apply.js";
import { POST_TIMEOUT_MS, withTimeout } from "./bounded-post.js";
import type { OpenCodeEnrichment, OpenCodeNativeEvent } from "./decode.js";
import { decodeOpenCode, OpenCodeDecodeError } from "./decode.js";
import { reportHandlerErrors } from "./diagnostics.js";
import { dialectOfStatedShell, statedShellV1 } from "./shell-statement.js";
import { opencodeFileCodec, opencodeShellCodec } from "./toolmap.js";
import { validateOpenCodeRewrite, writeRewrite } from "./validate.js";

export { setupOpenCodeV2 } from "./v2/shim.js";

export interface OpenCodeShimOptions {
  targetId?: string;
  capabilities: CapabilityLevels;
  minimumCapabilityLevel?: SupportLevel;
  policy?: RuntimePolicy;
  harnessVersion?: string;
  /**
   * Absolute Agent Plugin root, surfaced to handlers as `ctx.plugin.root`
   * (ADR-0020). The generated entry resolves it from its own location.
   */
  pluginRoot?: string;
  /**
   * OpenCode 2.x: whether the build's target range rates `tool.cwd` (ADR-0045),
   * settled at build time, as the shim bundles no semver library.
   */
  toolCwd?: boolean;
  /**
   * The native sources of each model field the build's target range rates
   * (ADR-0049), settled at build time like `toolCwd`. Absent: no model.
   */
  model?: ModelSources;
}

/** Long enough to read a toast; the duration the capture rendered. */
const TOAST_DURATION_MS = 15_000;

/**
 * Minimal structural view of the OpenCode SDK client. Described locally rather
 * than imported: this package deliberately has no dependency on
 * `@opencode-ai/plugin`, and everything is optional because the guard that
 * matters is the runtime feature-detect, not the type.
 */
export interface OpenCodeClient {
  session?: {
    /**
     * Posts a message into a session (answers 204). Without `noReply` the agent
     * takes another turn — verified live on 1.18.25.
     */
    promptAsync?: (options: {
      path: { id: string };
      body: { parts: { type: "text"; text: string }[]; noReply?: boolean };
    }) => unknown;
    /**
     * Reads a session's messages; answers `{ data, request, response }` with
     * `data` an array of `{ info, parts }` (captured on 1.18.32,
     * .capture/opencode-turn-fields). Prototype method, same `this` caveat.
     */
    messages?: (options: { path: { id: string } }) => unknown;
  };
  tui?: {
    /**
     * Shows a toast and answers true whether or not anything rendered
     * (.capture/opencode-notice). Prototype method, same `this` caveat.
     */
    showToast?: (options: { body: { title?: string; message: string; variant: "info"; duration?: number } }) => unknown;
  };
  /**
   * Answers a pending permission request ("Respond to a permission request",
   * SDK method postSessionIdPermissionsPermissionId; answers 200 with the
   * boolean handled). Verified live on 1.18.25: response "reject" makes the
   * pending ask throw, the tool call is denied, and the command does not run.
   * Called as `client.postSessionIdPermissionsPermissionId(...)` — prototype
   * method, same `this` caveat as promptAsync.
   */
  postSessionIdPermissionsPermissionId?: (options: {
    path: { id: string; permissionID: string };
    body: { response: "once" | "always" | "reject" };
  }) => unknown;
}

/** Minimal structural type for the OpenCode PluginInput we rely on. */
export interface OpenCodePluginInput {
  directory: string;
  worktree?: string;
  /**
   * Present in every real PluginInput; optional here so a caller can construct
   * one without it, and so a host that stops supplying it degrades to a no-op
   * rather than throwing inside a lifecycle callback.
   */
  client?: OpenCodeClient;
}

type Callback = (input: unknown, output: unknown) => Promise<void>;

/**
 * The native Hooks object the shim returns: one callback per OpenCode hook it
 * registers, and `dispose`.
 *
 * `dispose` is a documented extension of `@opencode-ai/plugin`'s `Hooks` type,
 * which (through 1.4.10) does not declare it. The measured OpenCode build calls
 * it when it disposes the instance and awaits it (captured on 1.18.33,
 * .capture/opencode-dispose): the instance finalizer runs
 * `Promise.resolve(hooks.dispose?.())` for each plugin, and a rejection is only
 * logged. Earlier supported builds have not been verified to call or await
 * it. It is present whenever the shim registers a callback.
 */
export interface OpenCodeHooks {
  [hook: string]: Callback | undefined;
  dispose?: () => Promise<void>;
}

/**
 * The longest `dispose` waits for in-flight hooks. OpenCode does not bound a
 * plugin's dispose itself (a dispose that took 25 s held `opencode run` open for
 * 25 s, .capture/opencode-dispose), so this is the only bound on how long a
 * one-shot run outlives its turn.
 */
export const DISPOSE_CAP_MS = 15_000;

/**
 * Build the native OpenCode Hooks object for a portable plugin. Persistent
 * module lifetime is deliberately not surfaced: every callback invocation
 * decodes and dispatches independently (ADR-0002).
 */
export function createHooknosticHooks(
  plugin: PluginSpec,
  options: OpenCodeShimOptions,
  pluginInput: OpenCodePluginInput,
): OpenCodeHooks {
  const targetId = options.targetId ?? "opencode";
  const invocation = {
    targetId,
    ...(options.harnessVersion !== undefined ? { harnessVersion: options.harnessVersion } : {}),
  };

  const events = new Set<HookEventName>(
    plugin.hooks.filter((hook) => hookAppliesToTarget(hook, invocation.targetId)).map((hook) => hook.event),
  );

  // session.idle carries only the session id, so the turn's last message and
  // prompt id cost a session read. Only a hook that declares one pays for it
  // (ADR-0027): a read on every idle would be wasted on every other plugin.
  const readsTurn = plugin.hooks.some(
    (hook) =>
      hook.event === "turn.stop" &&
      hookAppliesToTarget(hook, invocation.targetId) &&
      (hook.fields ?? []).some(
        (field) => field === "turn.stop.lastMessage" || field === "turn.stop.correlation.turnId",
      ),
  );

  /**
   * Read the session's messages for a `session.idle`, so the pure decoder can
   * report the finished turn. Handed to it beside the envelope, never inside
   * it: `event.raw` stays what the callback received, and a hook that never
   * declared a turn field does not get the session's history in it. Read
   * rather than buffered from message.* bus events: in a captured aborted turn
   * a message.updated arrived after session.idle (.capture/opencode-client).
   * Best-effort and bounded: a missing client or a failed or slow read leaves
   * the fields absent.
   */
  const enrich = async (native: OpenCodeNativeEvent): Promise<OpenCodeEnrichment> => {
    if (!readsTurn || native.hook !== "event") return {};
    const busEvent = (native.input as { event?: { type?: unknown; properties?: { sessionID?: unknown } } } | undefined)
      ?.event;
    const id = busEvent?.properties?.sessionID;
    // Called as `session.messages(...)`, never detached: see postPrompts.
    const session = pluginInput.client?.session;
    if (busEvent?.type !== "session.idle" || typeof id !== "string" || typeof session?.messages !== "function") {
      return {};
    }
    try {
      const response = await withTimeout(Promise.resolve(session.messages({ path: { id } })));
      const data = response !== null && typeof response === "object" && "data" in response ? response.data : undefined;
      return Array.isArray(data) ? { messages: data } : {};
    } catch {
      return {}; // Fail open: the turn still stops, without its fields.
    }
  };

  /**
   * The shell the harness last said its `bash` tool runs (ADR-0029). The host
   * calls `tool.definition` for every tool on each model step, before any call
   * of that step, and the description it hands over names the shell; no tool
   * callback does. Kept per plugin instance, since the callback carries no
   * session, and replaced on every statement so a description that stops
   * naming a shell clears it.
   *
   * One value for every session of the instance is sound only if they share a
   * shell. That rests on source reading, not a capture: 1.18.34 resolves the
   * tool's shell once per project instance, and a configuration change builds
   * a new instance, which loads this plugin afresh. Two sessions of one
   * instance running different shells has no captured case either way.
   */
  let statedShell: string | undefined;

  /** A block the plugin meant to deliver, as opposed to a bug escaping. */
  class HooknosticBlock extends Error {}

  const run = async (native: OpenCodeNativeEvent): Promise<void> => {
    // The args object the host handed a tool call, which is the one it runs
    // (a reassigned output.args is ignored, verified on 1.18.18). Read once,
    // before anything else and only for a tool call, and decoded from this
    // read: hooks see a copy of these very args, a rewrite is checked against
    // them and written into them, and checking any other effect reads nothing,
    // whatever a hook has since put in the slot. Args the decoder cannot clone
    // (a proxy) end the call here, unhooked, before any write.
    const toolCall = native.hook === "tool.execute.before";
    const handedArgs = toolCall ? (native.output as Record<string, unknown> | undefined)?.["args"] : undefined;
    const enrichment: OpenCodeEnrichment = {
      ...(await enrich(native)),
      ...(statedShell !== undefined ? { shell: statedShell } : {}),
      ...(toolCall ? { toolInput: { value: handedArgs } } : {}),
    };
    // Also given to dispatch, which re-derives the view after a rewrite and
    // could not otherwise know a dialect the first input had no view to carry.
    const shellDialect = dialectOfStatedShell(enrichment.shell);
    let event;
    try {
      event = decodeOpenCode(
        native,
        invocation,
        enrichment,
        options.model === undefined ? {} : { model: options.model },
      );
    } catch (error) {
      if (isInstance(error, OpenCodeDecodeError)) return; // fail-open
      throw error;
    }
    const output = (native.output ?? {}) as Record<string, unknown>;
    const result = await dispatch(plugin.hooks, event, {
      targetId,
      harness: event.harness,
      capabilities: options.capabilities,
      ...(options.minimumCapabilityLevel !== undefined
        ? { minimumCapabilityLevel: options.minimumCapabilityLevel }
        : {}),
      ...(options.policy !== undefined ? { policy: options.policy } : {}),
      shellCodec: opencodeShellCodec,
      ...(shellDialect !== undefined ? { shellDialect } : {}),
      fileCodec: opencodeFileCodec,
      // A rewrite is written into the host's args object in place, below. One
      // that cannot be is refused here, as HN401 under onHookError, before it
      // changes the event: later hooks then see the input that will run.
      validateEffect: (effect) => validateOpenCodeRewrite(effect, handedArgs),
      ...(options.pluginRoot !== undefined ? { plugin: { root: options.pluginRoot } } : {}),
    });
    const application = planOpenCodeApplication(result);
    // Reported before anything is applied, as on v2, so a write that then
    // fails (an internal error) does not hide what the hooks did wrong; and
    // never throwing, so a failing report cannot drop a block or a rewrite.
    reportHandlerErrors(result);

    if (application.mutations?.args !== undefined) {
      // OpenCode reads the *original* args object after the callback, so the
      // replacement must mutate it in place (verified live on 1.18.18:
      // reassigning output.args is ignored, and the original call runs).
      // Anything that would stop the write, a hook having put other args in
      // the slot or another input on the event included, is an internal error
      // before anything is changed.
      writeRewrite(
        handedArgs,
        () => output["args"],
        application.mutations.args,
        () => (event as { tool?: { input?: unknown } }).tool?.input,
        // A deep copy that keeps every value as the hook wrote it (-0, null
        // prototypes): dispatch's copy is frozen all the way down, and OpenCode
        // may write into the live JavaScript arguments it runs.
        (value) => copyJsonValue(value, { freeze: false }),
      );
    }
    if (application.mutations?.output !== undefined) {
      output["output"] = application.mutations.output;
    }
    if (application.mutations?.context !== undefined) {
      const context = output["context"];
      if (Array.isArray(context)) context.push(...application.mutations.context);
      else output["context"] = [...application.mutations.context];
    }
    if (application.mutations?.system !== undefined) {
      // Push rather than reassign. prepare() passes the same array it goes on
      // to build the request messages from, so mutating in place is known to
      // work (.capture/opencode-context-channel). Whether a replacement array
      // would also be honoured is NOT established -- pushing avoids the
      // question, and matches the in-place discipline used for output.args.
      const system = output["system"];
      if (Array.isArray(system)) system.push(...application.mutations.system);
      else output["system"] = [...application.mutations.system];
    }

    await postPrompts(event, application);
    await showToast(application);
    await replyPermission(event, native, application);

    if (application.throwMessage !== undefined) {
      throw new HooknosticBlock(application.throwMessage);
    }
  };

  /**
   * Fail open, the way the command-hook shims do.
   *
   * Throwing is how a block is delivered on this harness, so an *unintended*
   * throw out of `run` denies the user's tool call. Claude and Codex force
   * `exitCode = 0` on any internal error and the call proceeds; here the same
   * bug did the opposite, which is the worse direction and the one this
   * project's fail-open contract exists to rule out. Only a deliberate
   * `HooknosticBlock` propagates. `prepare` builds the envelope from the host's
   * PluginInput, so it runs inside the boundary too.
   */
  const runFailingOpen = async (hook: string, prepare: () => OpenCodeNativeEvent): Promise<void> => {
    try {
      await run(prepare());
    } catch (error) {
      if (isInstance(error, HooknosticBlock)) throw error;
      // Only Hooknostic's own failures land here: a decode, dispatch or apply
      // bug, or a host object that refuses the in-place mutation. A handler's
      // failure never does: dispatch records it in HookResult.errors and run
      // reports it on console.error. A payload that is not ours returned
      // before this, silently. The rest is a defect, so it is said, on the
      // same channel, every time.
      reportInternalError(error, hook);
    }
  };

  /**
   * Deliver notifications and stop-prevention. Best-effort by design: a
   * hooknostic problem must never break the user's session, and a stop event is
   * the worst possible place to throw. A missing client or a failed post is a
   * silent no-op, which the capability rationales state explicitly.
   */
  const postPrompts = async (
    event: HookEvent,
    application: ReturnType<typeof planOpenCodeApplication>,
  ): Promise<void> => {
    if (application.prompts === undefined) return;
    // HookResult carries no session id, so it comes from the decoded event.
    const id = event.session.id;
    // Called as `session.promptAsync(...)`, never detached: the real SDK client
    // carries these as prototype methods that use `this`, so a destructured
    // reference throws at call time. A plain test double hides that, and the
    // fail-open catch below would swallow it into a silent no-op.
    const session = pluginInput.client?.session;
    if (id === undefined || session === undefined || typeof session.promptAsync !== "function") {
      return;
    }

    for (const prompt of application.prompts) {
      try {
        // Awaited, not fired and forgotten: a floating rejection in OpenCode's
        // host is an unhandled rejection. promptAsync answers 204 immediately,
        // so this does not stall the event bus in the normal case -- but the
        // host awaits this callback, and dispatch's own timeout does not reach
        // here, so a post that never settles would hang the session. Bounded.
        await withTimeout(
          Promise.resolve(
            session.promptAsync({
              path: { id },
              body: {
                parts: [{ type: "text", text: prompt.text }],
                ...(prompt.reply ? {} : { noReply: true }),
              },
            }),
          ),
        );
      } catch {
        // Fail open.
      }
    }
  };

  /**
   * Show a session-start notice. Best-effort like postPrompts: a missing client
   * or a failed call is a silent no-op. Bounded for the same reason.
   */
  const showToast = async (application: ReturnType<typeof planOpenCodeApplication>): Promise<void> => {
    if (application.toast === undefined) return;
    // Called as `tui.showToast(...)`, never detached: see postPrompts.
    const tui = pluginInput.client?.tui;
    if (tui === undefined || typeof tui.showToast !== "function") return;
    try {
      await withTimeout(
        Promise.resolve(
          tui.showToast({
            body: { title: "hooknostic", message: application.toast, variant: "info", duration: TOAST_DURATION_MS },
          }),
        ),
      );
    } catch {
      // Fail open.
    }
  };

  /**
   * Deliver a permission denial through the client reply API. Best-effort like
   * postPrompts: a missing client or a failed reply is a silent no-op (the
   * user answers the ask themselves), which the capability rationale states.
   * The permission id and session live only on the native bus event (the
   * portable event carries them as correlation/tool input, not as reply keys),
   * so they are read from `raw` here — the same split as postPrompts.
   */
  const replyPermission = async (
    event: HookEvent,
    native: OpenCodeNativeEvent,
    application: ReturnType<typeof planOpenCodeApplication>,
  ): Promise<void> => {
    if (application.permissionReply === undefined) return;
    const properties = ((native.input as { event?: { properties?: Record<string, unknown> } })?.event?.properties ??
      {}) as { id?: unknown; sessionID?: unknown };
    const permissionID = typeof properties.id === "string" ? properties.id : undefined;
    const sessionID = typeof properties.sessionID === "string" ? properties.sessionID : undefined;
    if (permissionID === undefined || sessionID === undefined) return;
    // Called as `client.postSessionIdPermissionsPermissionId(...)` — the SDK
    // client carries these as prototype methods that use `this`, so a
    // destructured reference throws at call time (same as promptAsync).
    const client = pluginInput.client;
    if (client === undefined || typeof client.postSessionIdPermissionsPermissionId !== "function") {
      return;
    }
    try {
      await withTimeout(
        Promise.resolve(
          client.postSessionIdPermissionsPermissionId({
            path: { id: sessionID, permissionID },
            body: { response: "reject" },
          }),
        ),
      );
    } catch {
      // Fail open: the ask stays pending and the user answers it.
    }
  };

  /**
   * Every dispatch still running, whichever callback started it. OpenCode 1.x
   * starts `event` handlers without awaiting them, and `opencode run` exits
   * once the session is idle, so a turn.stop dispatched at session.idle was
   * killed mid-flight: its session read and its handlers never finished
   * (.capture/opencode-dispose). The host awaits `dispose` before it exits,
   * which is where these are drained.
   */
  const inflight = new Set<Promise<void>>();

  /**
   * How long `dispose` may wait. Handlers matching one native event run in
   * turn, each under its own budget (RuntimePolicy.timeoutMs), so the longest
   * dispatch is the busiest event's sum. One host round trip is added for the
   * bounded session read before dispatch or post after it. Clamped to
   * DISPOSE_CAP_MS.
   */
  const disposeBudgetMs = (() => {
    const policyMs = options.policy?.timeoutMs ?? DEFAULT_RUNTIME.timeoutMs;
    const perEvent = new Map<HookEventName, number>();
    for (const hook of plugin.hooks) {
      if (!hookAppliesToTarget(hook, invocation.targetId)) continue;
      perEvent.set(hook.event, (perEvent.get(hook.event) ?? 0) + (hook.timeoutMs ?? policyMs));
    }
    return Math.min(DISPOSE_CAP_MS, Math.max(0, ...perEvent.values()) + POST_TIMEOUT_MS);
  })();

  /**
   * Wait, bounded, for the dispatches in flight. A dispatch that starts while
   * this waits is waited for too: the host removes its bus listener only after
   * dispose. Never rejects, since the host would only log it, and clears its
   * timer so it cannot hold a process open on its own.
   */
  const dispose = async (): Promise<void> => {
    const deadline = Date.now() + disposeBudgetMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      while (inflight.size > 0) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) return;
        const expired = await Promise.race([
          Promise.allSettled([...inflight]).then(() => false),
          new Promise<boolean>((resolvePromise) => {
            timer = setTimeout(() => resolvePromise(true), remaining);
          }),
        ]);
        clearTimeout(timer);
        if (expired) return;
      }
    } catch {
      // Fail open: a dispose that throws is logged by the host and changes nothing.
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };

  const hooks: OpenCodeHooks = {};
  const callback =
    (hook: string): Callback =>
    async (input, output) => {
      const pending = runFailingOpen(
        hook,
        () =>
          ({
            hook,
            directory: pluginInput.directory,
            ...(pluginInput.worktree !== undefined ? { worktree: pluginInput.worktree } : {}),
            input,
            output,
          }) as OpenCodeNativeEvent,
      );
      inflight.add(pending);
      const settle = () => void inflight.delete(pending);
      void pending.then(settle, settle);
      await pending;
    };

  if (events.has("tool.before")) hooks["tool.execute.before"] = callback("tool.execute.before");
  if (events.has("tool.after")) hooks["tool.execute.after"] = callback("tool.execute.after");
  // Read only, and never dispatched: this hook exists to let a plugin rewrite a
  // definition, and the shim only listens for the shell it names.
  if (events.has("tool.before") || events.has("tool.after") || events.has("permission.request")) {
    hooks["tool.definition"] = async (input, output) => {
      // Fail open, and to unknown: these are the host's live objects, and a
      // listener that threw would break its tool listing over a dialect.
      try {
        const toolID = (input as { toolID?: unknown } | null | undefined)?.toolID;
        if (typeof toolID !== "string" || toolID.toLowerCase() !== "bash") return;
        statedShell = statedShellV1((output as { description?: unknown } | null | undefined)?.description);
      } catch {
        statedShell = undefined;
      }
    };
  }
  // permission.request arrives on the generic event bus as
  // `permission.asked` (the dedicated permission.ask callback never fires on
  // 1.18.x — captured live, .capture/opencode-permission). Denial goes
  // through the client reply API, not an output mutation.
  if (events.has("permission.request")) hooks["event"] = callback("event");
  if (events.has("prompt.before")) hooks["chat.message"] = callback("chat.message");
  if (events.has("context.compact.before")) {
    hooks["experimental.session.compacting"] = callback("experimental.session.compacting");
  }
  if (events.has("model.request.before")) {
    hooks["experimental.chat.system.transform"] = callback("experimental.chat.system.transform");
  }
  if (
    events.has("session.start") ||
    events.has("session.end") ||
    events.has("turn.stop") ||
    events.has("context.compact.after")
  ) {
    hooks["event"] = callback("event");
  }
  if (Object.keys(hooks).length > 0) hooks.dispose = dispose;
  return hooks;
}

// The generated entry resolves `pluginRoot` with this; it imports only the
// shim subpath, so the helper is re-exported here rather than from the runtime.
export { pluginRootFrom } from "@hooknostic/runtime";
