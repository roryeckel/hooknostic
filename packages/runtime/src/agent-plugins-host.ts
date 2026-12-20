import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, mkdir, realpath } from "node:fs/promises";
import { isAbsolute } from "node:path";

// A private build input of the shim, never resolved from the author's SDK.
import { killTree, TREE_KILL_TIMEOUT_MS } from "../../sdk/src/process-tree.js";
import { aggregateStandardReplies } from "./agent-plugins-results.js";

export { standardText } from "./agent-plugins-results.js";

/** One installation, one event. Each array is the argv of a verified `node` occurrence. */
export interface StandardSessionPlan {
  commands: readonly (readonly string[])[];
  timeoutMs: number;
  maxOutputBytes: number;
}

export const STANDARD_COMMAND_CONCURRENCY = 4;

/** The process start/flush allowance for the bridge itself is added by the adapter. */
export function standardCommandBudgetMs(count: number, timeoutMs: number): number {
  return Math.ceil(count / STANDARD_COMMAND_CONCURRENCY) * (timeoutMs + TREE_KILL_TIMEOUT_MS);
}

interface Invocation {
  status: number | null;
  stdout: Uint8Array;
  problem?: string;
}

function failed(problem: string): Invocation {
  return { status: null, stdout: Buffer.alloc(0), problem };
}

/** Unlike SDK runProcess, keep stdout as bytes and charge stderr against the same limit. */
function invoke(
  args: readonly string[],
  input: string,
  env: NodeJS.ProcessEnv & { PLUGIN_ROOT: string },
  plan: StandardSessionPlan,
  signal: AbortSignal,
): Promise<Invocation> {
  if (signal.aborted) return Promise.resolve(failed("cancelled"));
  let child: ChildProcessWithoutNullStreams;
  try {
    child = spawn("node", args, {
      cwd: env.PLUGIN_ROOT,
      env,
      windowsHide: true,
      detached: process.platform !== "win32",
    });
  } catch {
    return Promise.resolve(failed("launch failed"));
  }

  return new Promise((resolve) => {
    const stdout: Buffer[] = [];
    let bytes = 0;
    let finished = false;
    const timer = setTimeout(() => stop("timeout"), plan.timeoutMs);
    const abort = () => stop("cancelled");
    signal.addEventListener("abort", abort, { once: true });

    function finish(result: Invocation | Promise<Invocation>) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      resolve(result);
    }
    function stop(reason: string) {
      if (finished) return;
      // A descendant can hold a pipe open even after its parent exits. Latch
      // the failure before close can race the asynchronous Windows tree kill.
      finish(killTree(child).then((warning) => failed(warning ? `${reason}; tree termination unconfirmed` : reason)));
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
    }

    for (const stream of [child.stdout, child.stderr]) {
      stream.on("error", () => stop("read failed"));
      stream.on("data", (chunk: Buffer) => {
        if (finished) return;
        bytes += chunk.length;
        if (bytes > plan.maxOutputBytes) stop("output limit exceeded");
        else if (stream === child.stdout) stdout.push(chunk);
      });
    }
    child.on("error", () => finish(failed("launch failed")));
    child.once("close", (status) => {
      if (!finished)
        finish(status === 0 ? { status, stdout: Buffer.concat(stdout) } : failed(`exit ${status ?? "by signal"}`));
    });
    child.stdin.on("error", () => stop("write failed"));
    child.stdin.end(input);
  });
}

function absolute(path: string) {
  // On Windows isAbsolute also accepts a path rooted on the *current* drive.
  return isAbsolute(path) && (process.platform !== "win32" || /^(?:[a-z]:|[\\/]{2})/i.test(path));
}

interface Session {
  id: string;
  cwd: string;
}

interface Installation {
  root: string;
  data: string;
}

/** §§7.3.3 and 9. Construct exactly the portable input, never copy the
 * native envelope or use the plugin's name as an installation binding. */
async function runCommands(
  plan: StandardSessionPlan,
  session: Session,
  installation: Installation,
  signal: AbortSignal,
  event: { hook_event_name: "SessionStart" } | { hook_event_name: "Stop"; continuation_active: boolean },
) {
  const { root, data } = installation;
  if (!absolute(root) || !absolute(data)) throw new Error("Expected absolute plugin root and data paths.");
  if (!session.id || !absolute(session.cwd) || session.cwd.includes("\0")) throw new Error("Invalid session input.");
  const input = JSON.stringify({ ...event, session_id: session.id, cwd: session.cwd });
  const bindings = { PLUGIN_ROOT: await realpath(root), PLUGIN_DATA: data };
  await mkdir(data, { recursive: true });
  await access(data, constants.W_OK);
  const base = { ...process.env };
  if (process.platform === "win32") {
    for (const key of Object.keys(base)) if (Object.hasOwn(bindings, key.toUpperCase())) delete base[key];
  }
  const env = { ...base, ...bindings };
  const expand = (arg: string) =>
    arg.replace(/\$\{(PLUGIN_ROOT|PLUGIN_DATA)\}/g, (_, key: keyof typeof bindings) => bindings[key]);
  const values: string[] = [];
  const failures: { index: number; reason: string }[] = [];
  for (let offset = 0; offset < plan.commands.length; offset += STANDARD_COMMAND_CONCURRENCY) {
    const wave = plan.commands.slice(offset, offset + STANDARD_COMMAND_CONCURRENCY);
    const results = await Promise.all(wave.map((args) => invoke(args.map(expand), input, env, plan, signal)));
    const reply = aggregateStandardReplies(event.hook_event_name, results);
    for (const index of reply.failures)
      failures.push({ index: offset + index, reason: results[index]!.problem ?? "invalid reply" });
    // These events each have a single result channel. Release the raw
    // buffers between waves without clipping values to an SDK group budget.
    if (reply.contexts) values.push(...reply.contexts);
    if (reply.reasons) values.push(...reply.reasons);
  }
  return { values, failures };
}

/** The adapter establishes the new root session boundary (§7.3.4). */
export async function hostStandardSession(
  plan: StandardSessionPlan,
  session: Session,
  installation: Installation,
  signal: AbortSignal,
) {
  const { values: contexts, failures } = await runCommands(plan, session, installation, signal, {
    hook_event_name: "SessionStart",
  });
  return { contexts, failures };
}

/** §7.3.8, ADR-0056: limit the request, never the invocations. Every
 * installation sees the same aggregate flag, even if another hook
 * requested the current work. No local counter can establish that. */
export async function hostStandardStop(
  plan: StandardSessionPlan,
  session: Session & { continuationActive: boolean },
  installation: Installation,
  signal: AbortSignal,
) {
  const { continuationActive } = session;
  if (typeof continuationActive !== "boolean") throw new Error("Expected a boolean continuation_active.");
  const { values, failures } = await runCommands(plan, session, installation, signal, {
    hook_event_name: "Stop",
    continuation_active: continuationActive,
  });
  return {
    reasons: continuationActive || signal.aborted ? [] : values,
    limited: continuationActive && values.length > 0,
    failures,
  };
}
