import type {
  CapabilityId,
  CapabilitySet,
  Effect,
  FileCodec,
  HandlerError,
  HookContext,
  HookDefinition,
  HookEvent,
  HookResult,
  PluginContext,
  RuntimePolicy,
  ShellCodec,
  ShellDialect,
  SupportLevel,
  ToolInvocation,
  ToolProfile,
} from "@hooknostic/sdk";
import {
  canonicalCapability,
  capabilityForEffect,
  copyJsonValue,
  DEFAULT_RUNTIME,
  hookAppliesToTarget,
  isTerminalEffect,
  matchesTool,
  meetsMinimum,
} from "@hooknostic/sdk";
import { effectSchema } from "@hooknostic/sdk/schemas";

import { errorMessage } from "./report.js";

/** Support levels for the executing target, as data (capability → level). */
export type CapabilityLevels = Partial<Record<CapabilityId, SupportLevel>>;

export function createCapabilitySet(levels: CapabilityLevels): CapabilitySet {
  // Own-property lookup: an id like "constructor" (reachable from untyped
  // callers) must not resolve an Object.prototype member as a support level.
  const levelOf = (id: CapabilityId): SupportLevel =>
    (Object.hasOwn(levels, id) ? levels[id] : undefined) ?? "unsupported";
  return {
    has: (id) => levelOf(id) !== "unsupported",
    level: levelOf,
  };
}

export interface DispatchOptions {
  /** The executing target's id, for intentional hook target scoping. */
  targetId: string;
  harness: { id: string; version?: string };
  capabilities: CapabilityLevels;
  /** Compatibility floor applied to optional capabilities for this target. */
  minimumCapabilityLevel?: SupportLevel;
  policy?: RuntimePolicy;
  /**
   * This target's two-way knowledge of shell tool argument shapes, supplied by
   * the adapter's shim. Without it, `updateShell` is rejected everywhere and a
   * raw `replaceInput` drops `tool.shell` (absent, never stale).
   */
  shellCodec?: ShellCodec;
  /**
   * Target-specific application check after portable validation and shell
   * lowering, before an effect changes the canonical event. A returned reason
   * is an HN401 failure governed by onHookError. updateShell reaches this
   * check as its lowered replaceInput effect. A replacement payload arrives as
   * dispatch's frozen copy of it (`copyJsonValue`), the same value later hooks see and the
   * adapter emits, never the hook's own object.
   */
  validateEffect?: (effect: Effect, event: HookEvent) => string | undefined;
  /**
   * The dialect the adapter established for this event's shell tool from
   * outside the codec, such as a shell the harness stated (ADR-0029). The codec
   * cannot restate it after a rewrite, so the shim hands it over here, for a
   * call that arrives with no view to carry it. A dialect the event's shell
   * view arrived with is what the hooks were shown, and is kept over this one.
   */
  shellDialect?: ShellDialect;
  /**
   * This target's file-view codec (ADR-0026). Without it an input rewrite
   * drops `tool.file` rather than leaving it stale.
   */
  fileCodec?: FileCodec;
  /**
   * Where this target takes `tool.cwd` from the tool input (ADR-0045): the
   * directory a rewritten input names, or `undefined`. Without it, any input
   * rewrite drops `tool.cwd`: a directory the harness stated beside the call
   * describes the call as it arrived, and is kept after a rewrite only where a
   * capture shows the rewritten call still runs there.
   */
  toolCwd?: (nativeName: string, input: unknown, eventDirectory: string) => string | undefined;
  /** The executing artifact's Agent Plugin package, surfaced as `ctx.plugin` (ADR-0020). */
  plugin?: PluginContext;
}

function toolOf(event: HookEvent): ToolInvocation | undefined {
  return "tool" in event ? event.tool : undefined;
}

// A client-reported projection cannot be re-derived from a new native
// payload. Only the dispatcher may invalidate this read-only hook view.
function invalidateProfile(tool: { profile?: ToolProfile }): void {
  delete tool.profile;
}

/**
 * Replace a tool invocation's input and re-derive the normalized views (shell
 * and file) and `tool.cwd` from it. `tool.shell` is documented as derived from `input`; leaving the
 * pre-rewrite value in place would let a rewrite smuggle a command past a
 * later guard hook reading `event.tool.shell.command`. When the new input no
 * longer classifies (or no codec was supplied), the view is deleted -- absence
 * tells a hook to fall back to `input`, where a stale value tells it a lie.
 *
 * The dialect is the exception that survives (ADR-0029): it describes the tool
 * and its host, not the input, so a rewrite keeps `established` -- the one the
 * adapter established for this event -- where the codec does not restate it.
 * An input that no longer classifies still drops the whole view, dialect
 * included; a later rewrite that classifies again gets it back.
 */
function setToolInput(
  tool: ToolInvocation,
  input: unknown,
  options: DispatchOptions,
  established: ShellDialect | undefined,
  /** The event's `session.cwd`, which `options.toolCwd` may read the executor's path convention from. */
  eventDirectory: string,
): void {
  tool.input = input;
  invalidateProfile(tool);
  const shell = options.shellCodec?.classify(tool.nativeName, input);
  if (shell !== undefined)
    tool.shell = shell.dialect === undefined && established !== undefined ? { ...shell, dialect: established } : shell;
  else delete tool.shell;
  // The same rule for the file view: a rewrite must not leave a later guard
  // reading the paths of an input that no longer exists.
  const file = options.fileCodec?.classify(tool.nativeName, input);
  if (file !== undefined) tool.file = file;
  else delete tool.file;
  // And for the working directory (ADR-0045): restated from the new input
  // where the target takes it from the input, and otherwise gone, whether it
  // came from the old input or from what the harness said about the call.
  const cwd = options.toolCwd?.(tool.nativeName, input, eventDirectory);
  if (cwd !== undefined) tool.cwd = cwd;
  else delete tool.cwd;
}

/**
 * Clamp model- or user-visible text to `limit` UTF-16 code units without
 * splitting a surrogate pair. Every budget that clips text goes through here.
 *
 * A lone surrogate is not merely a replacement character on screen: a JSON
 * reply carrying one (`JSON.stringify` writes it as `\ud83d`) is rejected by a
 * strict parser. Codex parses hook replies with serde_json, which refuses an
 * unpaired surrogate escape, so the whole reply was dropped, and under native
 * `onFailure: "block"` an ordinary clipped `addContext` denied the call
 * (.capture/codex-reply-acceptance). The result can be shorter than `limit`,
 * and empty when the first character alone does not fit.
 *
 * Text a hook wrote with half a pair already in it is not repaired here: Claude
 * Code and Copilot accept it (.capture/reply-surrogates), so the Codex encoder
 * repairs display text and its validator refuses such a rewrite.
 */
function clipText(text: string, limit: number): string {
  const units = Math.max(0, Math.floor(limit));
  if (text.length <= units) return text;
  const code = units > 0 ? text.charCodeAt(units - 1) : 0;
  const splitsPair = code >= 0xd800 && code <= 0xdbff; // high surrogate at the cut
  return text.slice(0, splitsPair ? units - 1 : units);
}

/**
 * A replacement payload read exactly once, into a frozen structural copy
 * (`copyJsonValue`) that keeps every value the SDK accepts as it is.
 *
 * The copy is made in the same walk as the SDK's JSON-value check, by the same
 * rules, applied to every object it meets before any value is read; values
 * come from data descriptors, so no getter and no Proxy `get` trap runs. What
 * the copy holds is exactly what it checked, whatever the effect check saw
 * earlier, and the input an `updateShell` lowers to, which no effect check
 * sees, is held to the same rules.
 *
 * The hook's own value is not used after this. A Proxy can answer differently
 * on each read, and the hook keeps a reference it can edit after returning it,
 * so reading it again (a later hook, the target's validator, the adapter's
 * encoder) could each see a different payload. This one copy is what
 * `validateEffect` judges, what later hooks see as `event.tool.input` or
 * `event.output` (and the views derived from it), and what every adapter
 * emits. Frozen, a later hook cannot edit it in place either: it changes a
 * payload by returning a replacement of its own, which goes through the same
 * checks. Throws, naming the first path, when the value is not a JSON value.
 */
function detachPayload(value: unknown): unknown {
  return copyJsonValue(value, { freeze: true });
}

/** `effect` with its replacement payload, if it has one, read once (`detachPayload`). */
function readOnce(effect: Effect): { effect: Effect } | { error: string } {
  try {
    if (effect.kind === "replaceInput") return { effect: { kind: "replaceInput", input: detachPayload(effect.input) } };
    if (effect.kind === "replaceOutput")
      return { effect: { kind: "replaceOutput", output: detachPayload(effect.output) } };
    return { effect };
  } catch (error) {
    return { error: errorMessage(error) };
  }
}

/**
 * Dispatch one decoded native event through all matching portable handlers
 * (ADR-0003): sequential declaration order, immediate mutation visibility,
 * first terminal effect wins, fail-open by default. Effects whose capability
 * is undeclared or unavailable on this target are HN401 runtime contract
 * violations handled per the hook-error policy — never silently applied.
 */
export async function dispatch(
  hooks: readonly HookDefinition[],
  event: HookEvent,
  options: DispatchOptions,
): Promise<HookResult> {
  const policy = { ...DEFAULT_RUNTIME, ...options.policy };
  const targetCapabilities = createCapabilitySet(options.capabilities);

  const result: HookResult = {
    schemaVersion: 1,
    event: event.event,
    effects: [],
    errors: [],
  };

  // Coalesced, not just spread: `{...DEFAULT_RUNTIME, ...options.policy}` lets a
  // caller passing an explicit `undefined` clobber the default, after which
  // `budget -= n` is NaN and the cap is silently off for the rest of the
  // dispatch. Guarding only the new field would read as if the other were
  // deliberately unguarded.
  let contextBudget = policy.contextCharLimit ?? DEFAULT_RUNTIME.contextCharLimit;
  // RuntimePolicy is public and dispatch() can be called without config-schema
  // validation. NaN would otherwise produce an empty notification after slice(),
  // while Infinity would disable the cap entirely.
  let notifyBudget =
    typeof policy.notifyCharLimit === "number" && Number.isFinite(policy.notifyCharLimit) && policy.notifyCharLimit > 0
      ? policy.notifyCharLimit
      : DEFAULT_RUNTIME.notifyCharLimit;

  // Fixed before any hook runs: a rewrite can remove the view that carried it.
  // The view's own dialect comes first, so no rewrite changes the grammar a
  // hook was already told the command runs in.
  const establishedDialect = toolOf(event)?.shell?.dialect ?? options.shellDialect;

  const matching = hooks.filter((hook) => {
    if (hook.event !== event.event) return false;
    if (!hookAppliesToTarget(hook, options.targetId)) return false;
    const tool = toolOf(event);
    if (hook.match && tool && !matchesTool(hook.match, tool)) return false;
    return true;
  });

  /**
   * Record a handler failure and, under `onHookError: "block"`, end the
   * dispatch with a block where `capabilities` says this event can block.
   *
   * Which set decides depends on the failure. A handler that throws or times
   * out is judged against the target's own ratings (`targetCapabilities`),
   * unfiltered by the compatibility floor (ADR-0039, 2026-12-15 amendment):
   * the floor tells a hook which effects it may rely on, and the policy's
   * block is the consumer's choice, not an effect any hook returned. A
   * returned effect the dispatcher refuses (HN401) is judged against that
   * hook's own view, so a block below the floor cannot reach the harness by
   * way of a refused `block(...)`.
   */
  const failDispatch = (hookId: string, error: HandlerError, capabilities: CapabilitySet): boolean => {
    result.errors.push(error);
    if (policy.onHookError === "block") {
      const blockCapability = capabilityForEffect(event.event, "block");
      if (blockCapability && capabilities.has(blockCapability)) {
        result.effects.push({
          hookId,
          effect: { kind: "block", reason: `hook "${hookId}" failed: ${error.message}` },
        });
        result.terminatedBy = hookId;
        return true; // terminal
      }
    }
    return false; // fail-open: continue with remaining handlers
  };

  /**
   * Validate one value a handler returned as an effect. A throw during
   * validation -- a throwing getter, or a proxy trap that schema inspection
   * reaches before jsonValueSchema can reject the value -- is itself an HN401:
   * validation is part of the handler boundary and must not break the
   * fail-open contract. (Zod 4 reports the hostile proxy in schemas.test.ts as
   * an ordinary failed parse; other traps can still throw.)
   */
  const parseReturned = (hookId: string, value: unknown): { effect: Effect } | { error: HandlerError } => {
    let parsed: ReturnType<typeof effectSchema.safeParse>;
    try {
      parsed = effectSchema.safeParse(value);
    } catch (error) {
      return {
        error: {
          hookId,
          kind: "unsupported-effect",
          code: "HN401",
          message: `hook "${hookId}" returned a value that could not be validated as an effect: ${errorMessage(error)}`,
        },
      };
    }
    if (!parsed.success) {
      const detail = parsed.error.issues[0]?.message;
      return {
        error: {
          hookId,
          kind: "unsupported-effect",
          code: "HN401",
          message: `hook "${hookId}" returned a value that is not a valid effect${detail !== undefined ? `: ${detail}` : "."}`,
        },
      };
    }
    return { effect: parsed.data as Effect };
  };

  /**
   * Check one validated effect against the event, the hook's declaration and
   * the target, then apply it (mutations become visible to later effects and
   * handlers). Type information can be bypassed, so every rung is enforced
   * here regardless of the compile-time story. Returns true when the dispatch
   * ends here: a terminal effect, or a failure the error policy made terminal.
   */
  const applyEffect = (hook: HookDefinition, capabilities: CapabilitySet, returned: Effect): boolean => {
    const capability = capabilityForEffect(event.event, returned.kind);
    if (capability === undefined) {
      return failDispatch(
        hook.id,
        {
          hookId: hook.id,
          kind: "unsupported-effect",
          code: "HN401",
          message: `effect "${returned.kind}" is not defined for event "${event.event}".`,
        },
        capabilities,
      );
    }
    if (hook.capabilities[capability] === undefined) {
      return failDispatch(
        hook.id,
        {
          hookId: hook.id,
          kind: "unsupported-effect",
          code: "HN401",
          message: `hook "${hook.id}" returned "${returned.kind}" without declaring capability "${capability}".`,
        },
        capabilities,
      );
    }
    if (!capabilities.has(capability)) {
      return failDispatch(
        hook.id,
        {
          hookId: hook.id,
          kind: "unsupported-effect",
          code: "HN401",
          message: `capability "${capability}" is unavailable on target "${options.targetId}"; feature-detect with ctx.capabilities.has().`,
        },
        capabilities,
      );
    }

    // Read a replacement payload once, here (detachPayload): from now on only
    // the frozen copy is validated, shown to later hooks, and recorded.
    const read = readOnce(returned);
    if ("error" in read) {
      return failDispatch(
        hook.id,
        {
          hookId: hook.id,
          kind: "unsupported-effect",
          code: "HN401",
          message: `hook "${hook.id}" returned "${returned.kind}" with a payload that could not be read as a JSON value: ${read.error}`,
        },
        capabilities,
      );
    }
    const effect = read.effect;

    // Lower a portable shell rewrite before the apply switch, so its failure
    // path shares the ladder's semantics above (record the error, then move on
    // or stop, per the error policy). encode() declines exactly
    // when classify() does, so this failing implies event.tool.shell was
    // undefined -- the documented feature-detect signal.
    let loweredShellInput: unknown;
    if (effect.kind === "updateShell") {
      const tool = toolOf(event);
      loweredShellInput =
        tool !== undefined
          ? options.shellCodec?.encode(tool.nativeName, tool.input, { command: effect.command })
          : undefined;
      if (loweredShellInput === undefined) {
        return failDispatch(
          hook.id,
          {
            hookId: hook.id,
            kind: "unsupported-effect",
            code: "HN401",
            message:
              `hook "${hook.id}" returned "updateShell" for tool ` +
              `"${toolOf(event)?.nativeName ?? "<none>"}", whose argument shape this target has ` +
              `not captured; guard with event.tool.shell !== undefined, and use ` +
              `replaceInput for uncaptured shapes.`,
          },
          capabilities,
        );
      }
      // The lowering is a replacement payload too: read it once, frozen.
      try {
        loweredShellInput = detachPayload(loweredShellInput);
      } catch (error) {
        return failDispatch(
          hook.id,
          {
            hookId: hook.id,
            kind: "unsupported-effect",
            code: "HN401",
            message: `hook "${hook.id}" returned "updateShell", and the input it lowers to could not be read as a JSON value: ${errorMessage(error)}`,
          },
          capabilities,
        );
      }
    }

    if (options.validateEffect !== undefined) {
      const nativeEffect: Effect =
        effect.kind === "updateShell" ? { kind: "replaceInput", input: loweredShellInput } : effect;
      let rejection: string | undefined;
      try {
        rejection = options.validateEffect(nativeEffect, event);
      } catch (error) {
        rejection = `target validation failed: ${errorMessage(error)}`;
      }
      if (rejection !== undefined) {
        return failDispatch(
          hook.id,
          {
            hookId: hook.id,
            kind: "unsupported-effect",
            code: "HN401",
            message: `hook "${hook.id}" returned "${effect.kind}" that target "${options.targetId}" cannot apply: ${rejection}`,
          },
          capabilities,
        );
      }
    }

    // Apply the effect (mutations become visible to subsequent handlers).
    switch (effect.kind) {
      case "replaceInput": {
        const tool = toolOf(event);
        if (tool) setToolInput(tool, effect.input, options, establishedDialect, event.session.cwd);
        result.effects.push({ hookId: hook.id, effect });
        break;
      }
      case "updateShell": {
        const tool = toolOf(event);
        if (tool === undefined) break; // unreachable: lowering above required it
        setToolInput(tool, loweredShellInput, options, establishedDialect, event.session.cwd);
        // Two entries: the portable effect as the hook returned it, then the
        // lowering the adapters actually consume. apply() implementations keep
        // resolving the last replaceInput with no knowledge of updateShell,
        // and mixed updateShell/replaceInput ordering stays one ordered list.
        result.effects.push({ hookId: hook.id, effect });
        result.effects.push({
          hookId: hook.id,
          effect: { kind: "replaceInput", input: loweredShellInput },
          loweredFrom: "updateShell",
        });
        break;
      }
      case "replaceOutput": {
        if (event.event === "tool.after") {
          event.output = effect.output;
          invalidateProfile(event.tool);
        }
        result.effects.push({ hookId: hook.id, effect });
        break;
      }
      case "addContext": {
        // Recorded, not dropped in silence. The argument the notify case below
        // makes -- a clipped message is a changed behaviour, so say so -- is
        // just as true of context: a hook whose house-rules injection was cut
        // at the cap behaves differently and nothing told anyone.
        if (contextBudget <= 0) {
          result.errors.push({
            hookId: hook.id,
            kind: "budget-exceeded",
            code: "HN103",
            message:
              `context addition dropped; no context budget remained in this ` +
              `dispatch (limit ${policy.contextCharLimit} characters).`,
          });
          break;
        }
        const context = clipText(effect.context, contextBudget);
        if (context.length === 0 && effect.context.length > 0) {
          // The budget left cannot hold even the first character whole.
          result.errors.push({
            hookId: hook.id,
            kind: "budget-exceeded",
            code: "HN103",
            message:
              `context addition dropped; the ${contextBudget} characters of context budget left ` +
              `cannot hold its first character.`,
          });
          break;
        }
        if (context.length < effect.context.length) {
          result.errors.push({
            hookId: hook.id,
            kind: "budget-exceeded",
            code: "HN103",
            message:
              `context addition truncated to ${context.length} of ` +
              `${effect.context.length} characters by the context budget.`,
          });
        }
        contextBudget -= context.length;
        result.effects.push({ hookId: hook.id, effect: { kind: "addContext", context } });
        break;
      }
      case "notify": {
        // Unlike the context budget above, exhaustion is recorded as a
        // budget-exceeded HandlerError rather than dropped without a trace:
        // "the user sees this" is the entire semantic of a notification.
        // Every generated shim reports HookResult.errors through
        // formatHandlerErrors(), on stderr from a command hook and on
        // console.error in-process, so this record names the clipped hook.
        // Whether the user sees an in-process report is up to the harness.
        //
        // Floored because a fractional budget would let slice(0, 0.5) produce
        // an EMPTY message, which effectSchema rejects (message: min(1)).
        // Config values are guarded by .int().positive(); the direct dispatch()
        // API is not.
        const remaining = Math.floor(notifyBudget);
        if (remaining <= 0) {
          result.errors.push({
            hookId: hook.id,
            kind: "budget-exceeded",
            code: "HN103",
            message:
              `notification dropped; no notification budget remained in ` +
              `this dispatch (limit ${policy.notifyCharLimit} characters).`,
          });
          break;
        }
        const message = clipText(effect.message, remaining);
        if (message.length === 0) {
          // An empty notification is not a valid effect (message: min(1)).
          result.errors.push({
            hookId: hook.id,
            kind: "budget-exceeded",
            code: "HN103",
            message:
              `notification dropped; the ${remaining} characters of notification budget left ` +
              `cannot hold its first character.`,
          });
          break;
        }
        if (message.length < effect.message.length) {
          result.errors.push({
            hookId: hook.id,
            kind: "budget-exceeded",
            code: "HN103",
            message:
              `notification truncated to ${message.length} of ` +
              `${effect.message.length} characters by the notification budget.`,
          });
        }
        notifyBudget -= message.length;
        result.effects.push({ hookId: hook.id, effect: { kind: "notify", message } });
        break;
      }
      default: {
        result.effects.push({ hookId: hook.id, effect });
        break;
      }
    }

    if (isTerminalEffect(effect)) {
      result.terminatedBy = hook.id;
      return true;
    }
    return false;
  };

  for (const hook of matching) {
    // Authors probe with the same keys they declared, which may be spelled
    // relative to the event ("input.replace"); resolve before either lookup.
    // Closures rather than `this`-methods, so `const { has } = ctx.capabilities`
    // works.
    const levelOf = (id: string): SupportLevel => {
      const capability = canonicalCapability(event.event, id) as CapabilityId;
      const level = targetCapabilities.level(capability);
      const minimum = options.minimumCapabilityLevel;
      if (minimum !== undefined && hook.capabilities[capability] !== "required" && !meetsMinimum(level, minimum)) {
        return "unsupported";
      }
      return level;
    };
    const capabilities: CapabilitySet<string> = {
      has: (id) => levelOf(id) !== "unsupported",
      level: levelOf,
    };
    const controller = new AbortController();
    const ctx: HookContext = {
      capabilities,
      harness: { ...options.harness },
      signal: controller.signal,
      // A copy per hook, like `harness`: a handler that mutates it must not
      // move the root under the hooks after it.
      ...(options.plugin === undefined ? {} : { plugin: { ...options.plugin } }),
    };

    let outcome: unknown;
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Per hook, not per dispatch: a hook that shells out to a linter can declare
    // minutes without licensing a string matcher beside it to hang for the same.
    // The second `??` is the same guard the two char budgets above carry -- an
    // explicitly-`undefined` policy key survives the spread, and `setTimeout`
    // with `undefined` fires in about a millisecond while reporting
    // "timed out after undefinedms".
    const budgetMs = hook.timeoutMs ?? policy.timeoutMs ?? DEFAULT_RUNTIME.timeoutMs;
    try {
      outcome = await Promise.race([
        Promise.resolve(hook.run(event, ctx)),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            timedOut = true;
            // Rejected before the abort: a handler whose own promise settles in
            // an abort listener would otherwise be first in line, and the race
            // would take its result as if it had finished in time.
            reject(new Error(`timed out after ${budgetMs}ms`));
            controller.abort();
          }, budgetMs);
        }),
      ]);
    } catch (error) {
      // The target's own ratings, not this hook's view: a thrown or timed-out
      // handler blocks under onHookError "block" wherever the target can
      // block, a block rated below the compatibility floor included.
      const terminal = failDispatch(
        hook.id,
        {
          hookId: hook.id,
          kind: timedOut ? "timeout" : "error",
          message: errorMessage(error),
        },
        targetCapabilities,
      );
      if (terminal) break;
      continue;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }

    if (outcome === undefined) continue; // no effect means continue unchanged

    // A list is the effects consecutive handlers would have returned, applied
    // in order under this hook's id (ADR-0025). Reading it is part of the
    // handler boundary: a hostile or revoked proxy must fail open, not throw.
    let returned: unknown[];
    try {
      returned = Array.isArray(outcome) ? Array.from(outcome as readonly unknown[]) : [outcome];
    } catch (error) {
      const terminal = failDispatch(
        hook.id,
        {
          hookId: hook.id,
          kind: "unsupported-effect",
          code: "HN401",
          message: `hook "${hook.id}" returned a value that could not be validated as an effect: ${errorMessage(error)}`,
        },
        capabilities,
      );
      if (terminal) break;
      continue;
    }
    const parsed = returned.filter((value) => value !== undefined).map((value) => parseReturned(hook.id, value));

    // Rejected whole, before anything applies: applying the prefix and dropping
    // the tail would hide the mistake, and applying the tail after a terminal
    // would break "the terminal effect is the last entry", which every adapter
    // relies on.
    const terminalAt = parsed.findIndex((entry) => "effect" in entry && isTerminalEffect(entry.effect));
    if (terminalAt !== -1 && terminalAt < parsed.length - 1) {
      const early = parsed[terminalAt] as { effect: Effect };
      const trailing = parsed.length - 1 - terminalAt;
      const terminal = failDispatch(
        hook.id,
        {
          hookId: hook.id,
          kind: "unsupported-effect",
          code: "HN401",
          message:
            `hook "${hook.id}" returned "${early.effect.kind}" followed by ${trailing} more ` +
            `effect${trailing === 1 ? "" : "s"}; a terminal effect ends the dispatch, so it must be last in the list.`,
        },
        capabilities,
      );
      if (terminal) break;
      continue;
    }

    let ended = false;
    for (const entry of parsed) {
      ended =
        "error" in entry
          ? failDispatch(hook.id, entry.error, capabilities)
          : applyEffect(hook, capabilities, entry.effect);
      if (ended) break;
    }
    if (ended) break;
  }

  return result;
}

/**
 * Handler failures rendered for a human, or undefined when there are none.
 *
 * `HookResult.errors` was recorded and then discarded by every adapter, so a
 * hook that timed out, returned an effect its target cannot support, or had a
 * notification clipped produced *no output on any harness*. Fail-open is the
 * contract; fail-silent was not, and it cost the first real consumer two
 * production defects that a single line of stderr would have named.
 *
 * Adapters route this to whatever channel they own -- the structured array
 * stays the source of truth for anything programmatic.
 */
export function formatHandlerErrors(result: HookResult): string | undefined {
  if (result.errors.length === 0) return undefined;
  return result.errors.map((e) => `hooknostic ${e.code ?? e.kind} [${e.hookId}]: ${e.message}`).join("\n");
}

/**
 * Report a dispatch's handler errors on console.error, the in-process channel.
 * Never throws: a shim that reports before it applies the dispatch must not
 * let a sink that fails (an extension can replace console.error) decide the
 * call, so the block, the rewrite or the context the hooks returned still
 * applies.
 */
export function reportHandlerErrors(result: HookResult): void {
  try {
    const diagnostics = formatHandlerErrors(result);
    if (diagnostics !== undefined) console.error(diagnostics);
  } catch {
    // Nowhere left to report it.
  }
}

/** Accumulated model-visible context additions, in application order. */
export function contextAdditions(result: HookResult): string[] {
  return result.effects
    .filter((e) => e.effect.kind === "addContext")
    .map((e) => (e.effect as { context: string }).context);
}

/** Accumulated user-visible notifications, in application order. */
export function notifications(result: HookResult): string[] {
  return result.effects.filter((e) => e.effect.kind === "notify").map((e) => (e.effect as { message: string }).message);
}

/** The terminal effect, when dispatch was terminated. */
export function terminalEffect(result: HookResult): Effect | undefined {
  if (result.terminatedBy === undefined) return undefined;
  return result.effects[result.effects.length - 1]?.effect;
}

/** The final replaced input, when any handler replaced it. */
export function replacedInput(result: HookResult): { value: unknown } | undefined {
  const last = [...result.effects].reverse().find((e) => e.effect.kind === "replaceInput");
  return last ? { value: (last.effect as { input: unknown }).input } : undefined;
}

/** The final replaced output, when any handler replaced it. */
export function replacedOutput(result: HookResult): { value: unknown } | undefined {
  const last = [...result.effects].reverse().find((e) => e.effect.kind === "replaceOutput");
  return last ? { value: (last.effect as { output: unknown }).output } : undefined;
}
