// Every reply the Codex shim can send must be one Codex accepts.
//
// Codex marks a hook run "Failed" when its reply breaks a parser rule, and then
// drops the decision: a deny with an empty reason lets the call run, an empty
// decision:block lets the prompt or the stop go ahead, and `updatedInput: null`
// runs the original call (.capture/codex-reply-acceptance, 0.148.0 and
// 0.175.0). Under `onFailure: "block"` (ADR-0039, 2026-12-08 amendment) the
// same rejection becomes a hard block. So the built shim is fed every effect a
// Codex-rated capability admits, including the degenerate ones, under both
// onHookError policies, and each reply must pass the parser's rules below, or
// be a clean refusal: empty stdout, exit 0, and HN401 on stderr.
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { bundleRuntime } from "@hooknostic/core";
import type { RuntimePolicy } from "@hooknostic/sdk";

// @ts-expect-error The shared environment-name helper is plain JavaScript.
import { withoutNames } from "../../../scripts/environment-names.mjs";
import { codexAdapter, codexShimEntrySource } from "./index.js";

const PACKAGES = resolve(fileURLToPath(new URL(".", import.meta.url)), "../..");
const REPO = resolve(PACKAGES, "..");
const ALIAS = {
  "@hooknostic/sdk": join(PACKAGES, "sdk/src/index.ts"),
  "@hooknostic/runtime": join(PACKAGES, "runtime/src/index.ts"),
  "@hooknostic/adapter-codex/shim": join(PACKAGES, "adapter-codex/src/shim.ts"),
};

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
/** serde reads a JSON null for an `Option<_>` field as absent. */
const present = (value: unknown) => value !== undefined && value !== null;
/**
 * Empty after Rust's `str::trim`, which strips `char::is_whitespace`, the
 * Unicode White_Space property. JavaScript's `trim()` differs: it keeps U+0085
 * (NEXT LINE), which Rust strips, and strips U+FEFF, which Rust keeps.
 */
const rustBlank = (text: string) => /^\p{White_Space}*$/u.test(text);
const blank = (value: unknown) => typeof value !== "string" || rustBlank(value);
/**
 * serde_json refuses an unpaired surrogate escape (`\ud83d` not followed by a
 * low half), which `JSON.parse` accepts and `JSON.stringify` writes for a lone
 * surrogate. Codex parses every reply with serde_json.
 */
const loneSurrogate = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
function hasLoneSurrogate(value: unknown): boolean {
  if (typeof value === "string") return loneSurrogate.test(value);
  if (Array.isArray(value)) return value.some(hasLoneSurrogate);
  if (isObject(value))
    return Object.entries(value).some(([key, member]) => loneSurrogate.test(key) || hasLoneSurrogate(member));
  return false;
}

/**
 * Why Codex would reject `stdout` as `nativeEvent`'s reply, or undefined if it
 * accepts it. Transcribed from codex-rs hooks/src/engine/output_parser.rs and
 * the `*CommandOutputWire` structs in hooks/src/schema.rs (all
 * deny_unknown_fields), identical at rust-v0.148.0 and rust-v0.175.0, for the
 * events and fields this adapter emits. The capture test below holds it to
 * what Codex did with each captured reply.
 */
export function codexReplyProblem(nativeEvent: string, stdout: string): string | undefined {
  if (rustBlank(stdout)) return undefined;
  let reply: unknown;
  try {
    reply = JSON.parse(stdout);
  } catch {
    return "not JSON";
  }
  if (hasLoneSurrogate(reply)) return "an unpaired surrogate, which serde_json refuses";
  if (!isObject(reply)) return "not a JSON object";
  const universal = ["continue", "stopReason", "suppressOutput", "systemMessage"];
  const topLevel: Record<string, string[]> = {
    PreToolUse: ["decision", "reason", "hookSpecificOutput"],
    PostToolUse: ["decision", "reason", "hookSpecificOutput"],
    UserPromptSubmit: ["decision", "reason", "hookSpecificOutput"],
    Stop: ["decision", "reason"],
    SubagentStop: ["decision", "reason"],
    SessionStart: ["hookSpecificOutput"],
    PermissionRequest: ["hookSpecificOutput"],
  };
  const specific: Record<string, string[]> = {
    PreToolUse: ["permissionDecision", "permissionDecisionReason", "updatedInput", "additionalContext"],
    PostToolUse: ["additionalContext", "updatedMCPToolOutput"],
    UserPromptSubmit: ["additionalContext"],
    SessionStart: ["additionalContext"],
    PermissionRequest: ["decision"],
  };
  const allowed = topLevel[nativeEvent];
  if (allowed === undefined) return `no rules transcribed for ${nativeEvent}`;
  const unknown = Object.keys(reply).filter((key) => !universal.includes(key) && !allowed.includes(key));
  if (unknown.length > 0) return `unknown field ${unknown.join(", ")}`;
  for (const key of ["stopReason", "systemMessage", "reason"]) {
    if (present(reply[key]) && typeof reply[key] !== "string") return `${key} is not a string`;
  }
  const hso = reply["hookSpecificOutput"];
  if (present(hso)) {
    if (!isObject(hso)) return "hookSpecificOutput is not an object";
    if (hso["hookEventName"] !== nativeEvent) return "hookSpecificOutput.hookEventName does not name the event";
    const extra = Object.keys(hso).filter((key) => key !== "hookEventName" && !specific[nativeEvent]!.includes(key));
    if (extra.length > 0) return `unknown hookSpecificOutput field ${extra.join(", ")}`;
    for (const key of ["additionalContext", "permissionDecisionReason"]) {
      if (present(hso[key]) && typeof hso[key] !== "string") return `${key} is not a string`;
    }
  }
  const specificOutput = isObject(hso) ? hso : {};
  const stops = reply["continue"] === false;
  const block = reply["decision"] === "block";
  if (
    present(reply["decision"]) &&
    !["block", ...(nativeEvent === "PreToolUse" ? ["approve"] : [])].includes(reply["decision"] as string)
  )
    return "unknown decision";

  switch (nativeEvent) {
    case "PreToolUse": {
      if (stops) return "unsupported continue:false";
      if (present(reply["stopReason"])) return "unsupported stopReason";
      if (reply["suppressOutput"] === true) return "unsupported suppressOutput";
      const decision = specificOutput["permissionDecision"];
      const reason = specificOutput["permissionDecisionReason"];
      const updated = specificOutput["updatedInput"];
      if (present(decision) || present(reason) || present(updated)) {
        if (present(updated) && decision !== "allow") return "updatedInput without permissionDecision:allow";
        if (decision === "allow") return present(updated) ? undefined : "unsupported permissionDecision:allow";
        if (decision === "ask") return "unsupported permissionDecision:ask";
        if (decision === "deny") return blank(reason) ? "deny without a non-empty permissionDecisionReason" : undefined;
        if (present(decision)) return "unknown permissionDecision";
        return "permissionDecisionReason without permissionDecision";
      }
      if (reply["decision"] === "approve") return "unsupported decision:approve";
      if (block) return blank(reply["reason"]) ? "decision:block without a non-empty reason" : undefined;
      return present(reply["reason"]) ? "reason without decision" : undefined;
    }
    case "PostToolUse": {
      if (reply["suppressOutput"] === true) return "unsupported suppressOutput";
      if (present(specificOutput["updatedMCPToolOutput"])) return "unsupported updatedMCPToolOutput";
      if (block) return blank(reply["reason"]) ? "decision:block without a non-empty reason" : undefined;
      return !stops && present(reply["reason"]) ? "reason without decision" : undefined;
    }
    case "UserPromptSubmit":
    case "Stop":
    case "SubagentStop":
      return block && blank(reply["reason"]) ? "decision:block without a non-empty reason" : undefined;
    case "PermissionRequest": {
      if (stops) return "unsupported continue:false";
      if (present(reply["stopReason"])) return "unsupported stopReason";
      if (reply["suppressOutput"] === true) return "unsupported suppressOutput";
      const decision = specificOutput["decision"];
      if (!present(decision)) return undefined;
      if (!isObject(decision)) return "decision is not an object";
      const fields = ["behavior", "updatedInput", "updatedPermissions", "message", "interrupt"];
      if (Object.keys(decision).some((key) => !fields.includes(key))) return "unknown decision field";
      if (decision["behavior"] !== "allow" && decision["behavior"] !== "deny") return "unknown behavior";
      if (present(decision["message"]) && typeof decision["message"] !== "string") return "message is not a string";
      if (present(decision["updatedInput"])) return "unsupported updatedInput";
      if (present(decision["updatedPermissions"])) return "unsupported updatedPermissions";
      if (decision["interrupt"] === true) return "unsupported interrupt:true";
      return undefined;
    }
    default:
      return undefined;
  }
}

interface Observation {
  version: string;
  case: string;
  event: string;
  reply: Json;
  fired: boolean;
  status: string | null;
}

describe("the Codex reply oracle", () => {
  it("agrees with what Codex did with every captured reply", async () => {
    // "Failed" is Codex rejecting the reply; Blocked or Completed accepting it.
    // (An array, string or {cmd} rewrite passes the parser and is then refused
    // by Codex's tool router, which the adapter's validator covers.)
    const observations = JSON.parse(
      await readFile(join(REPO, ".capture/codex-reply-acceptance/observations.json"), "utf8"),
    ) as Observation[];
    const judged = observations.filter((row) => row.fired);
    expect(judged.length).toBeGreaterThan(30);
    for (const row of judged) {
      const problem = codexReplyProblem(row.event, JSON.stringify(row.reply));
      expect(problem === undefined ? "accepted" : "rejected", `${row.version} ${row.case}: ${problem}`).toBe(
        row.status === "Failed" ? "rejected" : "accepted",
      );
    }
  });
});

/**
 * The hook source: one hook per Codex-rated event, each returning what
 * HKN_EFFECTS names for its event (an effect or a list of them), or nothing.
 */
const PLUGIN = `import { definePlugin, hook } from "@hooknostic/sdk";
// Rewrites JSON cannot carry through HKN_EFFECTS, built here inside the hook.
// An Array subclass can override its own methods, which is why nothing judges
// a rewrite by them; the SDK's JSON-value rules now refuse such an array
// outright (ADR-0003, 2026-12-09 amendment), so these cases stay refused.
class Hidden extends Array { some() { return false; } every() { return true; } }
let mutateTo;
let blockAfter = false;
let reportSeen = false;
// A rewrite whose command is described as \`before\` until the nth look at its
// descriptor, then as \`after\`; its get trap answers "via get", which nothing
// may send. Each walk looks once (the SDK pins it): the effect check (1), then
// dispatch's single copy (2). Nothing looks at the hook's object after the
// copy: later hooks, the validator and the encoder all see the copy.
const describedFrom = (n, before, after) => {
  let looks = 0;
  return new Proxy({ command: before }, {
    get(target, key, receiver) {
      return key === "command" ? "via get" : Reflect.get(target, key, receiver);
    },
    getOwnPropertyDescriptor(target, key) {
      const descriptor = Reflect.getOwnPropertyDescriptor(target, key);
      if (key !== "command" || descriptor === undefined) return descriptor;
      return { ...descriptor, value: ++looks >= n ? after : before };
    },
  });
};
const MADE = {
  // The effect check sees "ls"; the copy holds half a character, and Codex's rules refuse the copy.
  "dirty-at-the-copy": () => ({ kind: "replaceInput", input: describedFrom(2, "ls", "ls \\ud83d") }),
  // Dirty only after the copy: nothing looks again, so "ls" is sent.
  "dirty-after-the-copy": () => ({ kind: "replaceInput", input: describedFrom(3, "ls", "ls \\ud83d") }),
  // Valid both times: what later hooks checked must be what Codex runs.
  "changes-at-the-copy": () => {
    reportSeen = true;
    return { kind: "replaceInput", input: describedFrom(2, "dir", "whoami") };
  },
  "changes-after-the-copy": () => {
    reportSeen = true;
    return { kind: "replaceInput", input: describedFrom(3, "dir", "whoami") };
  },
  "hidden-array": () => ({ kind: "replaceInput", input: { command: "ls", nested: Hidden.from(["\\ud83d"]) } }),
  "hidden-array-key": () => ({ kind: "replaceInput", input: { command: "ls", nested: Hidden.from([{ ["k\\ud83d"]: 1 }]) } }),
  // Accepted clean; the next hook then tries to edit it in place.
  "edited-in-place-after-check": () => {
    mutateTo = "ls \\ud83d";
    return { kind: "replaceInput", input: { command: "ls" } };
  },
  // The same, and then the next hook blocks: the block must be sent.
  "edited-then-blocked": () => {
    mutateTo = "ls \\ud83d";
    blockAfter = true;
    return { kind: "replaceInput", input: { command: "ls" } };
  },
};
const made = (value) => (value && typeof value === "object" && typeof value.$make === "string" ? MADE[value.$make]() : value);
const chosen = (event) => made(JSON.parse(process.env.HKN_EFFECTS ?? "{}")[event]);
const optional = (...ids) => Object.fromEntries(ids.map((id) => [id, "optional"]));
export default definePlugin({ name: "reply-acceptance", hooks: [
  hook("tool.before", { id: "pre", capabilities: optional("tool.before.block", "tool.before.input.replace", "tool.before.context.add"), async run() { return chosen("tool.before"); } }),
  hook("tool.before", { id: "later", capabilities: optional("tool.before.block", "tool.before.context.add"), async run(event) {
    // An accepted rewrite is read-only; the edit is expected to fail.
    if (mutateTo !== undefined) try { event.tool.input.command = mutateTo; } catch {}
    if (blockAfter) return { kind: "block", reason: "no" };
    if (reportSeen) return { kind: "addContext", context: "saw " + event.tool.input.command + " | " + event.tool.shell?.command };
    return undefined;
  } }),
  hook("prompt.before", { id: "prompt", capabilities: optional("prompt.before.block", "prompt.before.context.add"), async run() { return chosen("prompt.before"); } }),
  hook("tool.after", { id: "post", capabilities: optional("tool.after.blockContinuation", "tool.after.context.add"), async run() { return chosen("tool.after"); } }),
  hook("permission.request", { id: "perm", capabilities: optional("permission.request.block"), async run() { return chosen("permission.request"); } }),
  hook("turn.stop", { id: "stop", capabilities: optional("turn.stop.prevent"), async run() { return chosen("turn.stop"); } }),
  hook("agent.stop", { id: "agent-stop", capabilities: optional("agent.stop.prevent"), async run() { return chosen("agent.stop"); } }),
  hook("session.start", { id: "start", capabilities: optional("session.start.context.add", "session.start.notify"), async run() { return chosen("session.start"); } }),
] });
`;

/** Each portable event, the captured native payload it decodes from, and its native name. */
const FIXTURE: Record<string, [string, string]> = {
  "tool.before": ["pre-tool-bash", "PreToolUse"],
  "prompt.before": ["prompt-submit", "UserPromptSubmit"],
  "tool.after": ["post-tool-bash", "PostToolUse"],
  "permission.request": ["permission-request", "PermissionRequest"],
  "turn.stop": ["stop", "Stop"],
  "agent.stop": ["subagent-stop", "SubagentStop"],
  "session.start": ["session-start", "SessionStart"],
};

const ctx = (context: string) => ({ kind: "addContext", context });
const block = (reason: string) => ({ kind: "block", reason });
/** 15,999 characters and an emoji: the default 16,000 budget cuts inside the pair. */
const PAST_BUDGET = "a".repeat(15_999) + "👋 and more";
/** Half an emoji, as `"👋".slice(0, 1)` leaves it: a lone high surrogate, and a lone low one. */
const HIGH = "\ud83d";
const LOW = "\udc4b";
/**
 * [event, effect(s), what the reply must still do, and the display text it must
 * carry where that is not the case's default].
 */
const CASES: [
  string,
  Json,
  "deny" | "block" | "rewrite" | "context" | "clipped" | "notify" | "refused" | "consistent",
  string?,
][] = [
  // Built inside the hook (see PLUGIN). Dispatch reads a rewrite once, into a
  // frozen copy, and that one copy is what is validated, what later hooks see,
  // and what is sent (ADR-0003, 2026-12-09 amendment).
  ["tool.before", { $make: "hidden-array" }, "refused"],
  ["tool.before", { $make: "hidden-array-key" }, "refused"],
  ["tool.before", { $make: "dirty-at-the-copy" }, "refused"],
  ["tool.before", { $make: "dirty-after-the-copy" }, "rewrite", "ls"],
  ["tool.before", { $make: "changes-at-the-copy" }, "consistent", "whoami"],
  ["tool.before", { $make: "changes-after-the-copy" }, "consistent", "dir"],
  // A later hook cannot edit the accepted rewrite in place, and a later block still wins.
  ["tool.before", { $make: "edited-in-place-after-check" }, "rewrite", "ls"],
  ["tool.before", { $make: "edited-then-blocked" }, "deny", "no"],
  // Text a hook wrote with half a surrogate pair, not clipped by any budget.
  // Display text reaches Codex with U+FFFD in place of the half, and a reason
  // keeps its own words rather than the default; a rewrite is refused.
  ["tool.before", ctx(`why${HIGH}`), "context", "why�"],
  ["prompt.before", ctx(`why${LOW}`), "context", "why�"],
  ["tool.after", ctx(`${LOW}why${HIGH}`), "context", "�why�"],
  ["tool.before", block(`no${HIGH}`), "deny", "no�"],
  ["prompt.before", block(`no${HIGH}`), "block", "no�"],
  ["tool.after", { kind: "blockContinuation", reason: `stop${LOW}` }, "block", "stop�"],
  ["permission.request", block(`no${HIGH}`), "deny", "no�"],
  ["turn.stop", { kind: "preventStop", reason: `go on${HIGH}` }, "block", "go on�"],
  ["agent.stop", { kind: "preventStop", reason: HIGH }, "block", "�"],
  ["session.start", { kind: "notify", message: `hello${HIGH}` }, "notify", "hello�"],
  ["session.start", ctx(`why${HIGH}`), "context", "why�"],
  // A whole pair is left alone.
  ["tool.before", ctx("why👋"), "context", "why👋"],
  ["tool.before", { kind: "replaceInput", input: { command: `ls ${HIGH}` } }, "refused"],
  ["tool.before", { kind: "replaceInput", input: { [`command${LOW}`]: "ls" } }, "refused"],
  ["tool.before", { kind: "replaceInput", input: { command: "ls", nested: { list: [HIGH] } } }, "refused"],
  ["tool.before", { kind: "updateShell", command: `ls ${HIGH}` }, "refused"],
  ["tool.before", block("not here"), "deny"],
  ["tool.before", block(""), "deny"],
  ["tool.before", block("   "), "deny"],
  // U+0085 NEXT LINE: whitespace to Rust's trim, not to JavaScript's.
  ["tool.before", block("\u0085"), "deny"],
  ["tool.before", ctx(PAST_BUDGET), "clipped"],
  ["prompt.before", ctx(PAST_BUDGET), "clipped"],
  ["prompt.before", block("\u0085"), "block"],
  ["turn.stop", { kind: "preventStop", reason: "\u0085" }, "block"],
  ["tool.before", [ctx("why"), block("")], "deny"],
  ["tool.before", { kind: "replaceInput", input: { command: "ls" } }, "rewrite"],
  ["tool.before", { kind: "updateShell", command: "ls -a" }, "rewrite"],
  ["tool.before", [{ kind: "replaceInput", input: { command: "ls" } }, ctx("why")], "rewrite"],
  ["tool.before", { kind: "replaceInput", input: null }, "refused"],
  ["tool.before", { kind: "replaceInput", input: [] }, "refused"],
  ["tool.before", { kind: "replaceInput", input: "ls" }, "refused"],
  ["tool.before", ctx("why"), "context"],
  ["prompt.before", block("not now"), "block"],
  ["prompt.before", block(""), "block"],
  ["prompt.before", [ctx("why"), block(" ")], "block"],
  ["prompt.before", ctx("why"), "context"],
  ["tool.after", { kind: "blockContinuation", reason: "stop there" }, "block"],
  ["tool.after", { kind: "blockContinuation", reason: "" }, "block"],
  ["tool.after", ctx("why"), "context"],
  ["permission.request", block("no"), "deny"],
  ["permission.request", block(""), "deny"],
  ["turn.stop", { kind: "preventStop" }, "block"],
  ["turn.stop", { kind: "preventStop", reason: "" }, "block"],
  ["turn.stop", { kind: "preventStop", reason: "keep going" }, "block"],
  ["agent.stop", { kind: "preventStop", reason: "  " }, "block"],
  ["session.start", ctx("why"), "context"],
  ["session.start", { kind: "notify", message: "hello" }, "notify"],
  ["session.start", [{ kind: "notify", message: "hello" }, ctx("why")], "context"],
];

const cleanup: string[] = [];
const bundles: Partial<Record<"continue" | "block", string>> = {};
let capabilities: Record<string, string> = {};

beforeAll(async () => {
  const resolved = codexAdapter().capabilities({
    id: "codex",
    version: codexAdapter().harness.recommendedRange,
    delivery: "project",
    output: ".",
  });
  capabilities = Object.fromEntries(Object.entries(resolved.matrix ?? {}).map(([id, entry]) => [id, entry.level]));
  const dir = await mkdtemp(join(tmpdir(), "hooknostic-codex-replies-"));
  cleanup.push(dir);
  await writeFile(join(dir, "hooks.ts"), PLUGIN, "utf8");
  for (const onHookError of ["continue", "block"] as const) {
    const policy: RuntimePolicy = { onHookError, timeoutMs: 5_000, contextCharLimit: 16_000 };
    const bundle = await bundleRuntime({
      source: codexShimEntrySource({
        entryImportPath: join(dir, "hooks.ts").replaceAll("\\", "/"),
        capabilities: capabilities as never,
        minimumCapabilityLevel: "approximate",
        policy,
      }),
      resolveDir: dir,
      alias: ALIAS,
    });
    const path = join(dir, `hooknostic-${onHookError}.mjs`);
    await writeFile(path, bundle.code, "utf8");
    bundles[onHookError] = path;
  }
}, 120_000);

afterAll(async () => {
  await Promise.all(cleanup.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

async function runShim(bundle: string, event: string, effects: Json) {
  const input = await readFile(join(REPO, "fixtures/codex/0.148", `${FIXTURE[event]![0]}.input.json`), "utf8");
  return new Promise<{ stdout: string; stderr: string; code: number | null }>((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [bundle], {
      stdio: ["pipe", "pipe", "pipe"],
      // Every inherited spelling of the two names goes first: on Windows a
      // `Hooknostic_Debug` beside HOOKNOSTIC_DEBUG would leave the shim reading either.
      env: {
        ...withoutNames(process.env, ["HOOKNOSTIC_DEBUG", "HKN_EFFECTS"]),
        HOOKNOSTIC_DEBUG: "",
        HKN_EFFECTS: JSON.stringify({ [event]: effects }),
      },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    child.on("error", rejectRun);
    child.on("close", (code) => resolveRun({ stdout, stderr, code }));
    child.stdin.end(input);
  });
}

describe.each(["continue", "block"] as const)("the built Codex shim under onHookError %s", (policy) => {
  // Titles show the effect with long text elided, so a budget case stays readable.
  const titled = CASES.map(([event, effects, expected, text]) => ({
    event,
    effects,
    expected,
    text,
    shown: JSON.stringify(effects).replace(/a{20,}/g, (run) => `a×${run.length}`),
  }));
  it.each(titled)("$event $shown sends a reply Codex accepts", async ({ event, effects, expected, text }) => {
    const nativeEvent = FIXTURE[event]![1];
    const { stdout, stderr, code } = await runShim(bundles[policy]!, event, effects);
    expect(code, stderr).toBe(0);
    expect(codexReplyProblem(nativeEvent, stdout), stdout).toBeUndefined();
    const reply = stdout.trim() === "" ? {} : (JSON.parse(stdout) as Record<string, Record<string, unknown>>);
    const specific = reply["hookSpecificOutput"] ?? {};
    const decision = specific["decision"] as { behavior?: string; message?: string } | undefined;
    switch (expected) {
      case "deny":
        expect(specific["permissionDecision"] === "deny" || decision?.behavior === "deny", stdout).toBe(true);
        if (text !== undefined) expect(specific["permissionDecisionReason"] ?? decision?.message, stdout).toBe(text);
        break;
      case "block":
        expect(reply["decision"], stdout).toBe("block");
        if (text !== undefined) expect(reply["reason"], stdout).toBe(text);
        break;
      case "rewrite":
        expect(specific["permissionDecision"], stdout).toBe("allow");
        if (text !== undefined) expect((specific["updatedInput"] as { command?: unknown }).command, stdout).toBe(text);
        break;
      case "consistent":
        // Codex runs the command the later guard checked, raw and through the shell view.
        expect(specific["permissionDecision"], stdout).toBe("allow");
        expect((specific["updatedInput"] as { command?: unknown }).command, stdout).toBe(text);
        expect(specific["additionalContext"], stdout).toBe(`saw ${text} | ${text}`);
        break;
      case "context":
        expect(specific["additionalContext"], stdout).toBe(text ?? "why");
        break;
      case "clipped":
        // Clipped to the budget, before the emoji rather than through it.
        expect(specific["additionalContext"]).toBe("a".repeat(15_999));
        break;
      case "notify":
        expect(reply["systemMessage"], stdout).toBe(text ?? "hello");
        break;
      case "refused":
        // Refused at dispatch: onHookError decides. Under "continue" nothing is
        // sent and the call runs as it was; under "block" the call is denied.
        expect(stderr).toContain("HN401");
        if (policy === "continue") expect(stdout).toBe("");
        else expect(specific["permissionDecision"], stdout).toBe("deny");
        break;
    }
  });
});
