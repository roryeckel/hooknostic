import { createHash } from "node:crypto";

import { dispatch, isInstance, reportInternalError } from "@hooknostic/runtime";
import type { HookEvent, PluginSpec } from "@hooknostic/sdk";
import { hookAppliesToTarget } from "@hooknostic/sdk";

import { withTimeout } from "../bounded-post.js";
import { reportHandlerErrors } from "../diagnostics.js";
import { dialectOfStatedShell, statedShellV2 } from "../shell-statement.js";
import type { OpenCodeShimOptions } from "../shim.js";
import { clone, validateOpenCodeRewrite, writeRewrite } from "../validate.js";
import type { OpenCodeV2Application } from "./apply.js";
import { planOpenCodeV2Application } from "./apply.js";
import type { OpenCodeV2Child, OpenCodeV2Execution } from "./decode.js";
import { decodeOpenCodeV2, OpenCodeV2DecodeError, record } from "./decode.js";
import { opencodeV2FileCodec, opencodeV2ShellCodec, opencodeV2ToolCwd } from "./toolmap.js";

type Callback = (event: Record<string, unknown>) => Promise<void>;
interface Registration {
  dispose(): Promise<void>;
}
export interface OpenCodeV2Context {
  location: { directory: string };
  session: {
    hook(name: string, callback: Callback): Promise<Registration>;
    /** Admits a user-role message; `resume: false` leaves it pending without starting an execution. */
    synthetic?(input: { sessionID: string; text: string; resume: boolean }): unknown;
    /** The session's stored record, with `parentID` and `agent` for a child (probed on 2.0.17, 2.2.6 and 2.3.0). */
    get?(input: { sessionID: string }): unknown;
    /**
     * The session's instruction entries (2.2.0 and later; absent on 2.1.4). An
     * entry put before the session's first model request is rendered in the
     * system message; a later one is announced to the model as a user-role
     * system update at the next step (.capture/opencode-v2-routes).
     */
    instructions?: {
      entry?: { put?(input: { sessionID: string; key: string; value: string }): unknown };
    };
  };
  tool: { hook(name: string, callback: Callback): Promise<Registration> };
  permission?: {
    hook(name: string, callback: Callback): Promise<Registration>;
    /**
     * Evaluates the session's permission rules for `action` and, where they
     * ask, asks the user and waits (2.0.29 and later; absent on 2.0.28). It
     * rejects on a deny rule or a rejection, and the host's own documentation
     * says to rethrow that rejection (.capture/opencode-v2-routes).
     */
    assert?(input: OpenCodeV2Assertion): unknown;
  };
  event: { subscribe(options: { signal: AbortSignal }): AsyncIterable<Record<string, unknown>> };
}
/** The `ctx.permission.assert` input the shim sends, as the probe sent it. */
export interface OpenCodeV2Assertion {
  sessionID: string;
  agent?: string;
  action: string;
  resources: string[];
  source?: { type: "tool"; messageID: string; id: string };
  metadata: Record<string, unknown>;
}

/**
 * The action of a tool.before hook's approval request. Its own action, not the
 * tool's: the user's rules for the tool keep their meaning, and the dialog
 * names the request ("Call tool hooknostic-approval").
 */
export const APPROVAL_ACTION = "hooknostic-approval";
/** Marks the shim's own approval request in the permission evaluation. */
const APPROVAL_METADATA = { hooknostic: "approval" } as const;
/**
 * The id each approval request carries in its metadata, which the host hands
 * on to the evaluation (2.0.29 and 2.4.6 passed the request's metadata through
 * unchanged), so the evaluate hook and the permission.asked confirmation can
 * tell this instance's request from another instance's, or one this instance
 * never made. It correlates; it is no uniqueness guarantee across bundles: a
 * random prefix per loaded bundle and a counter, so two bundles' ids could
 * coincide, which is negligible but possible. Then a request for the same call,
 * session and action (pendingFor) could be taken for the other's.
 */
let approvalRequests = 0;
// Made on first use: a top-level call would stay in every bundle that shares this module.
let approvalPrefix: string | undefined;
const approvalRequestId = (): string =>
  `${(approvalPrefix ??= Math.random().toString(36).slice(2, 10))}-${(approvalRequests += 1).toString(36)}`;
/**
 * How long, after assert resolves, the shim waits for the host's
 * permission.asked if its subscription has not delivered it yet. In every
 * capture it had arrived before assert settled; past this the call is blocked.
 */
export const APPROVAL_CONFIRM_MS = 2_000;
/** A prompt's context entry is this, the plugin's part, `-`, then the prompt's (promptContextKey). */
export const PROMPT_CONTEXT_KEY = "hooknostic-prompt-";
/** The instruction keys the host accepts (probed on 2.2.0 and 2.4.6, .capture/opencode-v2-routes). */
const INSTRUCTION_KEY = /^[a-z0-9][a-z0-9._-]*$/;

/**
 * The id OpenCode knows a generated v2 plugin by: what the shim entry exports
 * as `HooknosticPlugin.id` (opencodeV2ShimEntrySource), from the plugin's name
 * and its target id. The host keeps one plugin per id, so two plugins that
 * both serve a session have different ids, and it is the same across a reload
 * or a restart of one installed plugin.
 */
export function openCodeV2PluginId(name: string, targetId: string): string {
  return `hooknostic.${name}.${targetId}`;
}

/**
 * A plugin's part of its prompt-context keys: the first 12 hex digits of the
 * SHA-256 of its {@link openCodeV2PluginId}, the generator's own way of making
 * a checkout path into an id (v2/project.ts). A plugin's name can hold any
 * character, so it cannot be written into the key's `[a-z0-9._-]` one to one
 * and stay short; the digest is lower-case hex, inside that grammar whatever
 * the name, and the same every time for one plugin.
 *
 * The digest is of the id's UTF-16 code units, not its UTF-8: a name may hold
 * a lone surrogate, which UTF-8 encoding turns into U+FFFD's bytes, so two
 * distinct ids would hash alike. Distinct ids can still share the part: it is
 * a 48-bit prefix of a hash, so two plugins installed together sharing it is
 * negligible but possible, and then the later put replaces the earlier
 * plugin's context, as every put did before the key named the plugin.
 */
export function promptContextPlugin(pluginId: string): string {
  return createHash("sha256").update(pluginId, "utf16le").digest("hex").slice(0, 12);
}

/**
 * The prompt's part of the key. Message ids carry capitals, which the host
 * rejects, so each capital becomes `.` and its lower case: one to one over the
 * ids' `[A-Za-z0-9_]`, where `.` never occurs. Anything else has none.
 */
export function promptMessageKey(messageID: string): string | undefined {
  if (/[^A-Za-z0-9_]/.test(messageID) || messageID === "") return undefined;
  return messageID.replace(/[A-Z]/g, (letter) => `.${letter.toLowerCase()}`);
}

/**
 * The entry key for one plugin's context for one prompt:
 * `hooknostic-prompt-<plugin>-<prompt>`. A put under an existing key
 * supersedes its value, and distinct keys coexist (captured), so each plugin
 * keeps its own entry for the prompt rather than replacing another's, unless
 * two plugins' parts coincide ({@link promptContextPlugin}). Neither
 * part holds a `-` (hex digits; the message id's `[a-z0-9._]`), so a key names
 * one plugin and one prompt. Undefined where the host's grammar cannot carry it.
 */
export function promptContextKey(messageID: string, plugin: string): string | undefined {
  const prompt = promptMessageKey(messageID);
  if (prompt === undefined || !/^[0-9a-f]+$/.test(plugin)) return undefined;
  const key = `${PROMPT_CONTEXT_KEY}${plugin}-${prompt}`;
  return INSTRUCTION_KEY.test(key) ? key : undefined;
}

/**
 * A deliberate block, the one throw the shim means. OpenCode 2.x treats every
 * throw alike (.capture/opencode-v2-plugin-throw): it denies the call, or fails
 * the request, with the message model-visible. So anything else a callback
 * throws is a Hooknostic defect, reported and swallowed rather than let
 * through as a block.
 */
class HooknosticBlock extends Error {}

/** Proxy-safe: `instanceof` on a revoked proxy throws, and that would fail closed. */
const isBlock = (error: unknown): boolean => isInstance(error, HooknosticBlock);

/**
 * The host's own answer to an approval request: rethrown as it came, the one
 * error besides a block the shim lets out. A rejection ends the step, and a
 * deny rule or a rejection with feedback becomes the tool's error, by object
 * identity; wrapping it would turn either into an ordinary tool failure.
 */
const hostAnswers = new WeakSet<object>();
const isHostAnswer = (error: unknown): boolean => typeof error === "object" && error !== null && hostAnswers.has(error);

/** Fail open on an internal error from `work`; a deliberate block, or the host's answer, still propagates. */
async function failingOpen(hook: string, work: () => Promise<void>): Promise<void> {
  try {
    await work();
  } catch (error) {
    if (isBlock(error) || isHostAnswer(error)) throw error;
    reportInternalError(error, hook);
  }
}

/**
 * The live instances of one plugin in one location, shared through
 * `globalThis`: a reload re-evaluates the plugin's modules, so module state
 * does not outlive it, but the process does. After a reload during a running
 * execution, OpenCode keeps the old instance until that execution ends (2.2.6,
 * 2.3.0) or for good (2.0.17), and both hear every event (#236).
 *
 * This symbol is a protocol between Hooknostic releases loaded into one
 * process, first released in 0.13.0. Any change to the shapes below, or to
 * what `claimed` and `inherited` mean, must bump the `/1` suffix: releases with
 * different suffixes never meet, and each dispatches, as before #236.
 */
const INSTANCES = Symbol.for("hooknostic.opencode.v2.instances/1");
/** Claimed event ids per group. A duplicate arrives within milliseconds of the first. */
const CLAIMED_EVENTS = 1024;
/** Sessions a disposed instance hands to the instances after it. */
const INHERITED_SESSIONS = 256;
interface Peer {
  generation: number;
  /**
   * Whether this instance would report the event: any session.created, since
   * it may be a new session of this location, or a session it has made its
   * own. Only an instance with a subscribing hook is in `live` at all; its own
   * hook set is not consulted, so the newest such instance decides, with the
   * hooks as last loaded.
   */
  knows(type: string, sessionID: string): boolean;
  child(sessionID: string): OpenCodeV2Child | undefined;
  /** The session's running execution as this instance buffers it, if it does. */
  running(sessionID: string): Inherited["execution"];
}
interface Inherited {
  child?: OpenCodeV2Child;
  execution?: { prompt?: NonNullable<OpenCodeV2Execution["prompt"]>; text: Record<string, unknown>[] };
}
interface InstanceGroup {
  generations: number;
  live: Set<Peer>;
  claimed: Set<string>;
  inherited: Map<string, Inherited>;
}
function instanceGroup(key: string): InstanceGroup {
  const shared = globalThis as unknown as Record<symbol, Map<string, InstanceGroup> | undefined>;
  const groups = (shared[INSTANCES] ??= new Map());
  let group = groups.get(key);
  if (group === undefined) {
    group = { generations: 0, live: new Set(), claimed: new Set(), inherited: new Map() };
    groups.set(key, group);
  }
  return group;
}
/** Forgets the oldest entries past `limit`; Set and Map iterate in insertion order. */
function bound<T>(collection: { size: number; keys(): Iterator<T>; delete(key: T): boolean }, limit: number) {
  while (collection.size > limit) {
    const oldest = collection.keys().next();
    if (oldest.done === true) return;
    collection.delete(oldest.value);
  }
}
/**
 * The handed-over sessions past `limit` go oldest first, but those without a
 * running execution before any with one, across every handover: only a
 * running execution can still end unheard.
 */
function boundInherited(inherited: Map<string, Inherited>, limit: number) {
  while (inherited.size > limit) {
    const idle = [...inherited].find(([, entry]) => entry.execution === undefined)?.[0];
    inherited.delete(idle ?? inherited.keys().next().value!);
  }
}

/** A host callback guarded as a whole, so its own bookkeeping fails open too. */
const guarded =
  (hook: string, callback: (event: Record<string, unknown>) => Promise<void>) => (event: Record<string, unknown>) =>
    failingOpen(hook, () => callback(event));

export async function setupOpenCodeV2(
  plugin: PluginSpec,
  options: OpenCodeShimOptions,
  ctx: OpenCodeV2Context,
): Promise<() => Promise<void>> {
  const targetId = options.targetId ?? "opencode";
  // This plugin's part of its prompt-context keys, from the id OpenCode knows it
  // by: two plugins serving one session write separate entries for a prompt,
  // unless their 48-bit parts coincide (promptContextPlugin).
  const contextPlugin = promptContextPlugin(openCodeV2PluginId(plugin.name, targetId));
  const events = new Set(plugin.hooks.filter((h) => hookAppliesToTarget(h, targetId)).map((h) => h.event));
  const registrations: Registration[] = [];
  const controller = new AbortController();
  let task: Promise<void> | undefined;
  // Each child session's parent and agent, from its session.created.
  const children = new Map<string, OpenCodeV2Child>();
  const queues = new Map<string, Promise<void>>();
  // The event subscription delivers every location's sessions to each plugin
  // instance, but prompt hooks are location-scoped: a session is ours once it
  // is created in this location or prompted through this instance.
  const local = new Set<string>();
  const comparable = (path: string) => {
    const trimmed = path.replace(/[\\/]+/g, "/").replace(/\/$/, "");
    return process.platform === "win32" ? trimmed.toLowerCase() : trimmed;
  };
  const here = comparable(ctx.location.directory);
  // Instances of this plugin in this location (#236). The newest that knows a
  // session reports it: it took the latest prompt, so it has the turn's ids,
  // and it runs the hooks as last loaded. An older one yields to it. A claim on
  // the event id is the backstop when both would still report.
  const group = instanceGroup([plugin.name, targetId, here, options.pluginRoot ?? ""].join("\0"));
  const generation = ++group.generations;
  const peer: Peer = {
    generation,
    knows: (type, sessionID) => type === "session.created" || local.has(sessionID),
    child: (sessionID) => children.get(sessionID),
    // Read only after setup, when `executions` (declared below) exists.
    running: (sessionID) => executions.get(sessionID),
  };
  const superseded = (type: string, sessionID: string) =>
    [...group.live].some((other) => other.generation > generation && other.knows(type, sessionID));
  /** No live instance of this bundle is newer: only the newest takes a handover. */
  const newest = () => ![...group.live].some((other) => other.generation > generation);
  // In `live` from the subscription's start: set then, cleared by the handover.
  let joined = false;
  // Adopted from a handover without a child link: its next prompt still looks it up (#232).
  const unlinked = new Set<string>();
  /**
   * Written only while two or more instances live. Read always: a claim an
   * instance wrote while it had company still holds when the instance after it
   * is alone, which is how a completion the old instance reported stays
   * reported once the new one adopts its session. An instance that joins later
   * never hears an event published before its subscription (no replay was
   * observed). An event without an id is never claimed: the newest instance
   * that knows its session still decides alone.
   */
  const claim = (id: unknown): boolean => {
    if (typeof id !== "string") return true;
    if (group.claimed.has(id)) return false;
    if (group.live.size < 2) return true;
    group.claimed.add(id);
    bound(group.claimed, CLAIMED_EVENTS);
    return true;
  };
  /** A child this instance never saw created: another instance saw it, or left it behind. */
  const childElsewhere = (sessionID: string): OpenCodeV2Child | undefined => {
    for (const other of group.live) {
      const found = other === peer ? undefined : other.child(sessionID);
      if (found !== undefined) return found;
    }
    return group.inherited.get(sessionID)?.child;
  };
  /**
   * An execution another live instance of this bundle is still running for
   * the session, from the newest that has one: the latest loaded hooks, and
   * so the instance most likely to hold the prompt id. If that execution had
   * in fact ended unheard, the prompt taking the copy drops its own id, which
   * then goes missing, never wrong.
   */
  const runningElsewhere = (sessionID: string): Inherited["execution"] => {
    const others = [...group.live].filter((other) => other !== peer).sort((a, b) => b.generation - a.generation);
    for (const other of others) {
      const found = other.running(sessionID);
      if (found !== undefined) return found;
    }
    return undefined;
  };
  // An execution's completion carries only the session id, so the turn's
  // fields are assembled from what came before it, and only when a hook
  // declares one (ADR-0027). The prompt hook's ids wait here for the
  // execution they start; each running execution collects its text.
  const declares = (event: "turn.stop" | "agent.stop", field: string) =>
    plugin.hooks.some(
      (h) =>
        h.event === event &&
        hookAppliesToTarget(h, targetId) &&
        (h.fields ?? []).includes(`${event}.${field}` as never),
    );
  // A child's agent.stop reports the same buffered text as its own turn.stop.
  const readsText = declares("turn.stop", "lastMessage") || declares("agent.stop", "lastMessage");
  const readsPrompt = declares("turn.stop", "correlation.turnId");
  const pendingPrompts = new Map<string, NonNullable<OpenCodeV2Execution["prompt"]>>();
  const executions = new Map<
    string,
    { prompt?: NonNullable<OpenCodeV2Execution["prompt"]>; text: Record<string, unknown>[] }
  >();
  const completions = new Set([
    "session.execution.succeeded",
    "session.execution.failed",
    "session.execution.interrupted",
  ]);
  // A child's stop is reported only for succeeded and failed completions; an
  // interrupted child is not claimed.
  const childStops = new Set(["session.execution.succeeded", "session.execution.failed"]);
  const subscribes =
    events.has("session.start") ||
    events.has("turn.stop") ||
    events.has("agent.start") ||
    events.has("agent.stop") ||
    events.has("context.compact.after");
  // The shell each session's `shell` tool was last said to run (ADR-0029). The
  // context hook precedes every model request and carries the tool's
  // description, which names the shell; no tool hook does. Kept per session and
  // replaced on every request, so a description that stops naming a shell
  // clears it. Bounded: sessions outlive executions, and nothing here ends one.
  // The session forgotten is the one stated longest ago, and each request
  // restates, so a call loses its dialect only if 256 other sessions state
  // theirs between its own request and the call. It then reports none.
  const readsShell = events.has("tool.before") || events.has("tool.after") || events.has("tool.error");
  const statedShells = new Map<string, string>();
  const STATED_SHELL_SESSIONS = 256;
  const noteShell = (e: Record<string, unknown>) => {
    // Fail open, and to unknown: the event is the host's live object, and a
    // throw from the context hook fails the execution
    // (.capture/opencode-v2-plugin-throw), here over a dialect. Caught here,
    // not by the callback's guard, so dispatch still runs; and silently, as
    // an unreadable description is not a defect. The old statement goes
    // first, so a read that throws leaves none behind.
    try {
      const sessionID = e.sessionID;
      if (typeof sessionID !== "string") return;
      statedShells.delete(sessionID);
      const name = statedShellV2(record(record(e.tools).shell).description);
      if (name === undefined) return;
      statedShells.set(sessionID, name);
      const oldest = statedShells.keys().next();
      if (statedShells.size > STATED_SHELL_SESSIONS && !oldest.done) statedShells.delete(oldest.value);
    } catch {
      // Nothing to report it to; the session's dialect is unknown until the next request.
    }
  };
  // Posting after an interrupted or failed execution would override it. A child
  // posts nothing either: its result goes to its parent. Up to 2.2.7 a subagent
  // runs in the foreground by default and its result is the tool result; from
  // 2.3.0 it always runs in the background, as one given the opt-in background
  // argument did on 2.0.17 and 2.2.6, and its result is a later user message
  // that may start another parent execution, whose stop does post. Only a turn.stop posts: a child's
  // agent.stop carries its parent's session id, and a post there would steer
  // the parent, which already has the child's result or has it queued.
  const post = async (
    native: Record<string, unknown>,
    event: HookEvent,
    messages: NonNullable<OpenCodeV2Application["synthetic"]>,
  ) => {
    if (event.event !== "turn.stop") return;
    const sessionID = event.session.id;
    if (native.type !== "session.execution.succeeded" || sessionID === undefined || children.has(sessionID)) return;
    if (typeof ctx.session.synthetic !== "function") return;
    for (const { text, resume } of messages) {
      try {
        await withTimeout(Promise.resolve(ctx.session.synthetic({ sessionID, text, resume })));
      } catch {
        // Fail open: a stop event is the worst place to break the session.
      }
    }
  };
  // A tool.before hook's requestApproval: the user decides through the host's
  // own permission prompt, which the evaluate hook below makes ask even where
  // the session's rules allow the request. `assert` resolving is not enough:
  // it also resolves, unasked, for an evaluation left at allow (probed). Nor is
  // any one evaluation: the host may evaluate more than once, and a later
  // permission hook can turn ask back into allow. What counts is that the host
  // made the request pending, which it says with permission.asked, carrying
  // the request's metadata: on 2.0.29 and 2.4.6 that event reached the plugin's
  // subscription before assert settled whenever the host asked, and never when
  // it did not (.capture/opencode-v2-routes). So the call proceeds only once
  // that event, for this request id, session, action and tool call, has been heard. Any
  // rejection is the host's answer and goes back as it came. Everything else
  // fails closed, since failing open would run the call unapproved: no
  // `assert` (before 2.0.29, where the capability is not claimed), no
  // permission.asked within APPROVAL_CONFIRM_MS of assert resolving, or an
  // error building the request.
  interface PendingApproval {
    sessionID: string;
    /** The call the request is about, as its `source` names it. */
    messageID: string;
    callID: string;
    admitted: boolean;
    admit: () => void;
  }
  const approvals = new Map<string, PendingApproval>();
  /**
   * The pending request a permission evaluation or permission.asked payload is
   * about: its metadata names a request this instance is waiting on, and its
   * session, action and source (the tool call: type, message id and call id,
   * carried by both on 2.0.29 and 2.4.6) are that request's. The metadata id is
   * only a correlation, which any plugin can read and copy; the call it names
   * must match too.
   */
  const pendingFor = (payload: Record<string, unknown>): PendingApproval | undefined => {
    const metadata = record(payload.metadata);
    if (payload.action !== APPROVAL_ACTION || metadata.hooknostic !== APPROVAL_METADATA.hooknostic) return undefined;
    const pending = typeof metadata.request === "string" ? approvals.get(metadata.request) : undefined;
    const source = record(payload.source);
    if (
      pending === undefined ||
      payload.sessionID !== pending.sessionID ||
      source.type !== "tool" ||
      source.messageID !== pending.messageID ||
      source.id !== pending.callID
    )
      return undefined;
    return pending;
  };
  /** The host's permission.asked for a request this instance is waiting on admits it; nothing else does. */
  const noteAsked = (event: Record<string, unknown>) => {
    if (event.type !== "permission.asked" || approvals.size === 0) return;
    const pending = pendingFor(record(event.data));
    if (pending === undefined) return;
    pending.admitted = true;
    pending.admit();
  };
  const approve = async (native: Record<string, unknown>, reason: string | undefined) => {
    const because = reason === undefined ? "" : `: ${reason}`;
    const request = approvalRequestId();
    let assert: NonNullable<NonNullable<OpenCodeV2Context["permission"]>["assert"]>;
    let input: OpenCodeV2Assertion & { source: NonNullable<OpenCodeV2Assertion["source"]> };
    try {
      const found = ctx.permission?.assert;
      const sessionID = native.sessionID;
      if (typeof found !== "function" || typeof sessionID !== "string")
        throw new HooknosticBlock(`approval was requested, but this OpenCode build cannot ask for it${because}`);
      assert = found;
      const { agent, messageID, id } = native;
      // Every captured execute.before carries both; without them the request
      // could not be told from another call's, so it is not made.
      if (typeof messageID !== "string" || typeof id !== "string")
        throw new HooknosticBlock(`approval was requested, but the call carries no id to ask for it by${because}`);
      input = {
        sessionID,
        ...(typeof agent === "string" ? { agent } : {}),
        action: APPROVAL_ACTION,
        resources: [String(native.tool)],
        source: { type: "tool", messageID, id },
        metadata: { ...APPROVAL_METADATA, request, ...(reason === undefined ? {} : { reason }) },
      };
    } catch (error) {
      if (isBlock(error)) throw error;
      reportInternalError(error, "execute.before");
      throw new HooknosticBlock(`approval was requested, but it could not be asked for${because}`);
    }
    let admit!: () => void;
    const heard = new Promise<true>((resolve) => (admit = () => resolve(true)));
    const pending: PendingApproval = {
      sessionID: input.sessionID,
      messageID: input.source.messageID,
      callID: input.source.id,
      admitted: false,
      admit,
    };
    approvals.set(request, pending);
    let admitted = false;
    try {
      await assert.call(ctx.permission, input);
      // The event normally came first; a subscription running late gets a bounded wait.
      admitted = pending.admitted || (await withTimeout(heard, APPROVAL_CONFIRM_MS, controller.signal)) === true;
    } catch (error) {
      if (typeof error !== "object" || error === null) throw new HooknosticBlock(String(error));
      hostAnswers.add(error);
      throw error;
    } finally {
      approvals.delete(request);
    }
    if (!admitted) throw new HooknosticBlock(`approval was requested, but OpenCode did not ask for it${because}`);
  };
  // Off the subscription loop and serial per session: a turn.stop hook may run
  // for minutes, and awaiting it inline would hold every later event behind it.
  // Fails open in its own catch, as failingOpen would: wrapping `work` instead
  // costs the chain a microtask per event, which lets another session's event
  // overtake this session's next one. A block here has nowhere to go.
  const enqueue = (key: string, work: () => Promise<void>) => {
    const next = (queues.get(key) ?? Promise.resolve())
      .then(() => (controller.signal.aborted ? undefined : work()))
      .catch((error: unknown) => {
        if (!isBlock(error)) reportInternalError(error, "event");
      });
    queues.set(key, next);
    void next.then(() => {
      if (queues.get(key) === next) queues.delete(key);
    });
  };
  const run = async (
    hook: string,
    native: Record<string, unknown>,
    modelRequest = false,
    execution?: OpenCodeV2Execution,
    child?: OpenCodeV2Child,
    subagent?: OpenCodeV2Child,
  ) => {
    let event: HookEvent;
    // The input object the host handed a tool call. Read once, before
    // decoding and only for a tool call, and decoded from this read: hooks see
    // a copy of this very object, a rewrite is checked against it and written
    // into it, and checking any other effect reads nothing, whatever a hook has
    // since put in the slot. An input the decoder cannot clone (a proxy) ends
    // the call here, reported, before any write.
    const toolCall = hook === "execute.before";
    const handedInput = toolCall ? native.input : undefined;
    const shell = typeof native.sessionID === "string" ? statedShells.get(native.sessionID) : undefined;
    // Also given to dispatch, which re-derives the view after a rewrite and
    // could not otherwise know a dialect the first input had no view to carry.
    const shellDialect = dialectOfStatedShell(shell);
    try {
      event = decodeOpenCodeV2(
        { hook, directory: ctx.location.directory, event: native },
        { targetId, ...(options.harnessVersion ? { harnessVersion: options.harnessVersion } : {}) },
        {
          ...(execution ? { execution } : {}),
          ...(shell !== undefined ? { shell } : {}),
          ...(child ? { child } : {}),
          ...(subagent ? { subagent } : {}),
          ...(toolCall ? { toolInput: { value: handedInput } } : {}),
        },
        {
          toolCwd: options.toolCwd === true,
          ...(options.model === undefined ? {} : { model: options.model }),
          // The decoder names the event, so a model is filled from that event's sources (ADR-0049).
          ...(modelRequest ? { modelRequest: true } : {}),
        },
      );
    } catch (error) {
      if (isInstance(error, OpenCodeV2DecodeError)) return;
      throw error;
    }
    if (!events.has(event.event)) return;
    const result = await dispatch(plugin.hooks, event, {
      targetId,
      harness: event.harness,
      capabilities: options.capabilities,
      shellCodec: opencodeV2ShellCodec,
      ...(shellDialect !== undefined ? { shellDialect } : {}),
      fileCodec: opencodeV2FileCodec,
      // tool.cwd follows the input's workdir through a rewrite, where the
      // target's range rates it; elsewhere a rewrite leaves none (ADR-0045).
      ...(options.toolCwd === true ? { toolCwd: opencodeV2ToolCwd } : {}),
      // A rewrite is written into the host's input object in place, below. One
      // that cannot be is refused here, as HN401 under onHookError, before it
      // changes the event: later hooks then see the input that will run.
      validateEffect: (effect) => validateOpenCodeRewrite(effect, handedInput),
      ...(options.policy ? { policy: options.policy } : {}),
      ...(options.minimumCapabilityLevel ? { minimumCapabilityLevel: options.minimumCapabilityLevel } : {}),
      ...(options.pluginRoot ? { plugin: { root: options.pluginRoot } } : {}),
    });
    // Reported before any block returns or throws, so a failed handler is
    // named even when another hook blocks; and never throwing, so a failing
    // report cannot drop a block or a rewrite.
    reportHandlerErrors(result);
    const application = planOpenCodeV2Application(result);
    if (application.throwMessage !== undefined) {
      if (event.event === "permission.request") {
        // A deny is written onto the evaluation, not thrown. A write that
        // throws is an internal error: the callback's guard reports it and the
        // host's own evaluation stands, as if no hook had run. The host reads
        // only `effect`, so it goes last, and a write that throws partway puts
        // back what the host had: a deny half written must not deny.
        const effect = native.effect;
        const message = Object.hasOwn(native, "message") ? { value: native.message } : undefined;
        try {
          native.message = application.throwMessage;
          native.effect = "deny";
        } catch (error) {
          const restores = [
            () => (native.effect = effect),
            () => (message ? (native.message = message.value) : delete native.message),
          ];
          for (const restore of restores) {
            try {
              restore();
            } catch {
              // Nothing more to put back; the first error is the one reported.
            }
          }
          throw error;
        }
        return;
      }
      throw new HooknosticBlock(application.throwMessage);
    }
    // With an approval due, a rewrite that is not applied would have the user
    // approve, and the host run, the original call: a write that fails is
    // reported and blocks the call instead. A replacement the shim cannot
    // write in place (replaceInput(null), a string, an array, or anything for
    // an input that is not a plain object) never gets here: dispatch refuses
    // it first (HN401), and the call is asked about as it stands.
    const approvalDue = application.approval !== undefined && hook === "execute.before";
    const unapplied = () =>
      new HooknosticBlock(
        `approval was requested, but the call's rewritten input could not be applied${application.approval?.reason === undefined ? "" : `: ${application.approval.reason}`}`,
      );
    if (application.input !== undefined) {
      // The writer rereads the host's input slot in here too, so with an
      // approval due an input that throws when read again or inspected blocks
      // without asking, like any write that cannot complete.
      try {
        // Anything that would stop the write, a hook having put another input
        // in the slot included, is an internal error before anything is changed.
        writeRewrite(
          handedInput,
          () => native.input,
          application.input,
          () => (event as { tool?: { input?: unknown } }).tool?.input,
          clone,
        );
      } catch (error) {
        // Without an approval due, a rewrite that cannot be applied fails
        // open, as if no hook had run.
        if (!approvalDue) throw error;
        reportInternalError(error, hook);
        throw unapplied();
      }
    }
    if (application.approval !== undefined && hook === "execute.before")
      await approve(native, application.approval.reason);
    // A prompt has no system array: its context is put as an instruction entry
    // of its own, keyed by this plugin and the prompt's message id, before the
    // prompt is admitted. A put that fails is the shim's error, reported by the
    // guard; the prompt goes ahead without the context.
    if (hook === "prompt" && application.system) {
      const put = ctx.session.instructions?.entry?.put;
      const { sessionID, messageID } = native;
      const key = typeof messageID === "string" ? promptContextKey(messageID, contextPlugin) : undefined;
      if (typeof put === "function" && typeof sessionID === "string" && key !== undefined)
        await put.call(ctx.session.instructions?.entry, {
          sessionID,
          key,
          value: application.system.map((part) => part.text).join("\n\n"),
        });
    }
    if (application.content !== undefined && native.result && typeof native.result === "object")
      (native.result as Record<string, unknown>).content = application.content;
    if (application.system && Array.isArray(native.system)) native.system.push(...application.system);
    if (application.synthetic) await post(native, event, application.synthetic);
  };
  const runFailingOpen = (...args: Parameters<typeof run>) => failingOpen(args[0], () => run(...args));
  // Any session whose session.created this instance never saw (a child created
  // before its setup or before a reload, but also a top-level session created
  // before lazy setup, and every existing session's first prompt after a
  // reload) is looked up when its prompt reaches this instance's prompt hook,
  // and only there: the prompt hook goes to one live instance, so the lookup
  // cannot report a child twice. Never from the event subscription, which also
  // reaches an old instance still running the child. Recover, never claim: a
  // lookup that throws, times out, or finds no parent in this location leaves
  // the session as it was, silently, since not found and slow are expected
  // states and nothing here can tell the user. Cleanup settles it at once, so
  // disposal never waits on it and no timer outlives the instance.
  const LOOKUP_TIMEOUT_MS = 2_000;
  const lookups = new Map<string, Promise<OpenCodeV2Child | undefined>>();
  const readsLink = events.has("turn.stop") || events.has("agent.stop");
  const lookUp = (sessionID: string) => {
    const get = ctx.session.get;
    if (typeof get !== "function") return;
    const pending = withTimeout(
      Promise.resolve().then(() => get.call(ctx.session, { sessionID })),
      LOOKUP_TIMEOUT_MS,
      controller.signal,
    )
      .then((info): OpenCodeV2Child | undefined => {
        const session = record(info);
        const parentID = session.parentID;
        const directory = record(session.location).directory;
        if (typeof parentID !== "string" || typeof directory !== "string" || comparable(directory) !== here)
          return undefined;
        // Stored, so the post guard keeps stop prevention and notices off it too.
        const found = children.get(sessionID) ?? { parentID, agent: session.agent };
        children.set(sessionID, found);
        return found;
      })
      .catch(() => undefined)
      .finally(() => {
        if (lookups.get(sessionID) === pending) lookups.delete(sessionID);
      });
    lookups.set(sessionID, pending);
  };
  /**
   * Takes over a session a disposed instance of this bundle handed on (#236):
   * its child link and its running execution, which may end only now. Only the
   * newest instance takes it, from its subscription. A merge, never an overwrite: a session this instance already knows
   * (its prompt came first) keeps its own link and execution, and gains only
   * what it lacked. A running execution taken over that way is the one the
   * prompt was steered into, so that prompt's id waits for no execution.
   */
  const adopt = (sessionID: string): boolean => {
    const inherited = group.inherited.get(sessionID);
    if (inherited === undefined) return false;
    group.inherited.delete(sessionID);
    local.add(sessionID);
    if (inherited.child !== undefined && !children.has(sessionID)) children.set(sessionID, inherited.child);
    if (!children.has(sessionID)) unlinked.add(sessionID);
    // Every instance tracks each execution's end, so an execution taken over
    // here always ends here too. A prompt this instance took meanwhile was
    // steered into it, or queued behind it, which cannot be told apart here;
    // either way its id is dropped: missing, never wrong, even if the
    // execution had in fact ended unheard and the prompt started the next one.
    if (inherited.execution !== undefined && !executions.has(sessionID)) {
      executions.set(sessionID, inherited.execution);
      pendingPrompts.delete(sessionID);
    }
    return true;
  };
  /**
   * The sessions it knew go to the instances after it, each with its running
   * execution: on 2.2.6 and 2.3.0 that execution can end after this, and only
   * they would hear it (#236). Running executions first, then the sessions seen
   * most recently, up to the bound.
   */
  const handOver = () => {
    const running = [...local].filter((sessionID) => executions.has(sessionID));
    const idle = [...local].filter((sessionID) => !executions.has(sessionID));
    const handed = [...idle.slice(Math.max(0, idle.length - (INHERITED_SESSIONS - running.length))), ...running];
    for (const sessionID of handed.slice(-INHERITED_SESSIONS)) {
      const child = children.get(sessionID);
      const execution = executions.get(sessionID);
      group.inherited.delete(sessionID);
      group.inherited.set(sessionID, { ...(child ? { child } : {}), ...(execution ? { execution } : {}) });
    }
    boundInherited(group.inherited, INHERITED_SESSIONS);
  };
  const cleanup = async () => {
    // Synchronous, before the abort, so no event falls between the two: a
    // successor reading a completion while this cleanup still waits on a busy
    // queue already finds the session handed over.
    group.live.delete(peer);
    if (joined) {
      joined = false;
      handOver();
    }
    unlinked.clear();
    controller.abort();
    await Promise.allSettled(registrations.map((r) => r.dispose()));
    await task;
    await Promise.allSettled(queues.values());
  };
  try {
    if (events.has("prompt.before") || subscribes)
      registrations.push(
        // Guarded as a whole: the bookkeeping before dispatch reads the host's
        // object too, and a throw there would fail the prompt.
        await ctx.session.hook(
          "prompt",
          guarded("prompt", async (e) => {
            const sessionID = typeof e.sessionID === "string" ? e.sessionID : undefined;
            // A session never seen here, or adopted from a handover that had no
            // child link: a handover waiting for it, or another instance of this
            // bundle, may know its parent; otherwise it is looked up (#232),
            // not awaited, so the prompt does not wait for it. The handover
            // itself, with any running execution, is taken by the subscription
            // at the session's next event, which a prompt's execution brings.
            if (
              sessionID !== undefined &&
              !children.has(sessionID) &&
              (!local.has(sessionID) || unlinked.delete(sessionID))
            ) {
              const known = childElsewhere(sessionID);
              if (known !== undefined) children.set(sessionID, known);
              else if (readsLink) lookUp(sessionID);
            }
            if (sessionID !== undefined) local.add(sessionID);
            // Steered into an execution another live instance of this bundle
            // still runs (#236): this instance, which reports the session from
            // now on, takes over that execution's prompt id and text, so the
            // stop reports them, and this prompt then waits for no execution
            // (below), as it would if this instance had run it all along. A
            // copy: both instances keep buffering the same events, and a
            // segment buffered twice is kept once. Every instance tracks its
            // running executions, whatever its hooks, so this holds even when
            // the other was loaded with hooks that read no turn fields: the copy
            // then has no prompt id, and the turn id is missing, never wrong.
            if (sessionID !== undefined && !executions.has(sessionID)) {
              const running = runningElsewhere(sessionID);
              if (running !== undefined)
                executions.set(sessionID, {
                  ...(running.prompt ? { prompt: running.prompt } : {}),
                  text: [...running.text],
                });
            }
            // Recorded before dispatch: the execution it starts cannot begin until
            // this hook returns. A blocked prompt starts none, so it is dropped.
            // A prompt admitted while an execution runs is steered into that one,
            // or queued behind it, and which cannot be told apart here; carrying
            // it forward could hand its id to a synthetic continuation, which
            // runs no prompt hook. So it waits for no execution: absent, never
            // wrong. A pending id from before is dropped for the same reason.
            if (readsPrompt && sessionID !== undefined) {
              if (executions.has(sessionID)) pendingPrompts.delete(sessionID);
              else pendingPrompts.set(sessionID, { sessionID, messageID: e.messageID });
            }
            try {
              // Only a block reaches the catch: an internal error has failed open.
              if (events.has("prompt.before")) await runFailingOpen("prompt", e);
            } catch (error) {
              if (sessionID !== undefined) pendingPrompts.delete(sessionID);
              throw error;
            }
          }),
        ),
      );
    if (events.has("tool.before"))
      registrations.push(
        await ctx.tool.hook(
          "execute.before",
          guarded("execute.before", (e) => run("execute.before", e)),
        ),
      );
    if (events.has("tool.after") || events.has("tool.error"))
      registrations.push(
        await ctx.tool.hook(
          "execute.after",
          guarded("execute.after", (e) => run("execute.after", e)),
        ),
      );
    // Registered for tool hooks too, where it only listens for the stated shell.
    if (events.has("model.request.before") || readsShell)
      registrations.push(
        await ctx.session.hook(
          "context",
          guarded("context", async (e) => {
            if (readsShell) noteShell(e);
            await run("context", e); // dispatches only where a hook takes the event
          }),
        ),
      );
    // Title too: a throw there drops the title request (.capture/opencode-v2-plugin-throw).
    if (events.has("model.request.before"))
      for (const name of ["title", "generate"])
        registrations.push(
          await ctx.session.hook(
            name,
            guarded(name, (e) => run(name, e)),
          ),
        );
    if (events.has("model.request.before") || events.has("context.compact.before"))
      registrations.push(
        await ctx.session.hook(
          "compaction",
          // Each pass fails open alone, so an internal error in the first cannot
          // skip the second. Neither pass has a block capability on v2; a block
          // would still propagate and skip the second, if a pass ever gained one.
          guarded("compaction", async (e) => {
            if (events.has("model.request.before")) await runFailingOpen("compaction", e, true);
            await runFailingOpen("compaction", e);
          }),
        ),
      );
    // The shim's own approval request (approve, above) must ask even where the
    // session's rules allow it, as a hook's ask overrides an allow rule on
    // Claude: only allow becomes ask. A deny rule never reaches this hook
    // (probed on 2.0.29 and 2.4.6), and every other evaluation is left alone.
    // Every evaluation of a pending request is made to ask, however many the
    // host makes, and none of them decides anything here: a write the host
    // refuses, a later hook turning ask back into allow, or a further
    // evaluation left at allow all end with the host not asking, so no
    // permission.asked comes and approve blocks the call. It is no native
    // permission request, so no permission.request hook sees it.
    const approvalLevel = options.capabilities["tool.before.requestApproval"];
    const approves =
      approvalLevel !== undefined &&
      approvalLevel !== "unsupported" &&
      typeof ctx.permission?.assert === "function" &&
      plugin.hooks.some(
        (h) =>
          h.event === "tool.before" &&
          hookAppliesToTarget(h, targetId) &&
          h.capabilities["tool.before.requestApproval"] !== undefined,
      );
    if (events.has("permission.request") || approves) {
      if (!ctx.permission) throw new Error("OpenCode v2 permission domain is unavailable");
      registrations.push(
        await ctx.permission.hook(
          "evaluate",
          guarded("evaluate", async (e) => {
            const metadata = record(e.metadata);
            if (e.action === APPROVAL_ACTION && metadata.hooknostic === APPROVAL_METADATA.hooknostic) {
              // Only the evaluation of the very call a pending request is about.
              if (approves && pendingFor(e) !== undefined && e.effect === "allow") e.effect = "ask";
              return;
            }
            if (events.has("permission.request")) await run("evaluate", e);
          }),
        ),
      );
    }
    // Approval alone also needs the subscription, for the host's
    // permission.asked, but takes no part in the reload group's claims.
    if (subscribes || approves) {
      // Before the task starts, though its first step runs synchronously
      // anyway: an older instance must already yield to this one for the
      // first event this subscription can hear. The other way round is not
      // covered: an event an older instance had already received but not yet
      // read when this one joined is yielded by it, though this one never
      // hears it. No such lag was seen in any capture (no event the old
      // instance heard after this setup was missing here); closing it would
      // need the host to say when each subscription started.
      if (subscribes) {
        group.live.add(peer);
        joined = true;
      }
      task = (async () => {
        try {
          for await (const event of ctx.event.subscribe({ signal: controller.signal })) {
            // A claim after the abort would be work nobody runs.
            if (controller.signal.aborted) break;
            // Per event: one the shim cannot read must not end the subscription,
            // and with it every later session.start and turn.stop.
            try {
              noteAsked(event);
              if (!subscribes) continue;
              const data =
                event.data !== null && typeof event.data === "object" ? (event.data as Record<string, unknown>) : {};
              const sessionID = typeof data.sessionID === "string" ? data.sessionID : "";
              const type = String(event.type);
              // A session a disposed instance handed on, taken over by the newest
              // instance only: an older one that still hears the event must not
              // consume what it would then yield. Even into a session this
              // instance already knows, as a merge, so the handed-over text and
              // child link are not lost.
              if (group.inherited.has(sessionID) && newest()) adopt(sessionID);
              if (event.type === "session.created") {
                const location = (data.location ?? event.location) as { directory?: unknown } | undefined;
                if (typeof location?.directory !== "string" || comparable(location.directory) !== here) continue;
                local.add(sessionID);
                // Recorded before queueing, so the child's later stop already sees it.
                if (typeof data.parentID === "string")
                  children.set(sessionID, { parentID: data.parentID, agent: data.agent });
              }
              // Not ours: neither created in this location, prompted here, nor
              // handed over. A child known only to another instance was linked
              // at its prompt here (the prompt hook asks the others).
              else if (!local.has(sessionID)) continue;
              // Buffered here, in subscription order, not in the per-session queue:
              // a completion is queued behind a slow hook, but the text it reports
              // must be the text that ended before it (captured on 2.0.18:
              // session.text.ended, then session.step.ended, then succeeded).
              // Every execution's start and end is tracked, whatever the hooks
              // declare (#236): another instance of this bundle, loaded with
              // hooks that read the turn's fields, may take a prompt steered into
              // this execution and must learn that it runs, so that prompt's id
              // waits for none. One small entry per running session. Its text
              // is kept only when a hook reads it, and a prompt id only when a
              // hook reads that (pendingPrompts is filled only then).
              let execution: OpenCodeV2Execution | undefined;
              if (event.type === "session.execution.started") {
                const prompt = pendingPrompts.get(sessionID);
                pendingPrompts.delete(sessionID);
                executions.set(sessionID, { ...(prompt ? { prompt } : {}), text: [] });
              } else if (event.type === "session.text.ended" && readsText) {
                const running = executions.get(sessionID);
                if (running !== undefined) {
                  // Only the latest assistant message's segments are kept: a memory
                  // bound, since the decoder reports only the last message anyway.
                  if (running.text.at(-1)?.["assistantMessageID"] !== data.assistantMessageID) running.text = [];
                  // Kept once: text taken over from another instance (#236) may
                  // already hold it. A segment without a numeric ordinal is kept.
                  if (
                    typeof data.ordinal !== "number" ||
                    !running.text.some((segment) => segment["ordinal"] === data.ordinal)
                  )
                    running.text.push({
                      assistantMessageID: data.assistantMessageID,
                      ordinal: data.ordinal,
                      text: data.text,
                    });
                }
              } else if (completions.has(String(event.type))) {
                const finished = executions.get(sessionID);
                executions.delete(sessionID);
                // Passed on only when a hook reads it, as before (ADR-0027).
                if (finished !== undefined && (readsText || readsPrompt)) execution = finished;
              }
              // Only these dispatch from the subscription; hooks reach one instance
              // already. Before agent.start and the pending lookup, so an instance
              // that yields reports neither (#236).
              if (
                (type === "session.created" || completions.has(type) || type === "session.compaction.ended") &&
                (superseded(type, sessionID) || !claim(event.id))
              )
                continue;
              const child = children.get(sessionID);
              // The subagent's start, then the child's own session.start: the
              // agent's lifecycle encloses the child session's.
              if (event.type === "session.created" && child !== undefined && events.has("agent.start"))
                enqueue(sessionID, () => run("event", event, false, undefined, child));
              const pending =
                child === undefined && completions.has(String(event.type)) ? lookups.get(sessionID) : undefined;
              if (pending !== undefined) {
                // Its prompt hook started a lookup that has not settled: wait for
                // it, bounded, in this session's own queue only, then report as
                // for a known child, or as before if it found none. The session
                // may be top-level, whose turn.stop then waits too (at most 2 s).
                enqueue(sessionID, async () => {
                  const found = await pending;
                  // Cleanup settles this wait at once; work queued before cleanup
                  // does not start after it, so nothing is dispatched then.
                  if (controller.signal.aborted) return;
                  await runFailingOpen("event", event, false, execution, undefined, found);
                  // Checked again: cleanup may have begun while the turn.stop hook
                  // ran. A known child's agent.stop is its own queued job, checked
                  // before it starts; this one follows inline, in the same order.
                  if (controller.signal.aborted) return;
                  if (found !== undefined && events.has("agent.stop") && childStops.has(String(event.type)))
                    await run("event", event, false, execution, found);
                });
                continue;
              }
              enqueue(sessionID, () => run("event", event, false, execution, undefined, child));
              // The child's own turn.stop first, then its agent.stop, in the
              // same queue. Both report the same execution.
              if (child !== undefined && events.has("agent.stop") && childStops.has(String(event.type)))
                enqueue(sessionID, () => run("event", event, false, execution, child));
            } catch (error) {
              reportInternalError(error, "event");
            }
          }
        } catch (error) {
          // Subscription disposal and host shutdown must not create an unhandled
          // rejection. Only our own abort is expected; anything else that ends
          // the subscription ends every later stop and start hook, so it is said.
          if (!controller.signal.aborted) reportInternalError(error, "event");
        } finally {
          // Ended without cleanup, by an error or by the host: this instance
          // hears no more events, so an older one must not keep yielding to it.
          // No handover yet: it is still set up and still takes prompts; its
          // cleanup hands over what it knows.
          if (!controller.signal.aborted) group.live.delete(peer);
        }
      })();
    }
    return cleanup;
  } catch (error) {
    await cleanup();
    throw error;
  }
}
