// Types for scripts/smoke-home.mjs, as the smoke tests in packages/*/src use it.

export type SmokeHarness = "claude" | "codex" | "copilot" | "opencode";

export type SmokeAvailability =
  { run: true; source: string | undefined; pass: Record<string, string> } | { run: false; reason: string };

/** A contained run's result, once its whole process tree is gone. `output` is for check() only. */
export interface SmokeRun {
  code: number | null;
  signal: string | null;
  timedOut: boolean;
  stopped: boolean;
  teardown: "confirmed" | "unconfirmed";
  output: string;
}

/** What a test may report about a run: its status in words and which markers its output holds. */
export interface SmokeCheck<M extends string> {
  status: string;
  markers: Record<M, boolean>;
}

export interface SmokeHome {
  readonly harness: SmokeHarness;
  readonly scratch: string;
  readonly project: string;
  run(
    command: string,
    args: string[],
    options?: { cwd?: string; timeoutMs?: number; extra?: Record<string, string> },
  ): Promise<SmokeRun>;
  start(
    command: string,
    args: string[],
    options: {
      cwd?: string;
      ready: RegExp;
      readyMs?: number;
      settleMs?: number;
      timeoutMs?: number;
      extra?: Record<string, string>;
    },
  ): Promise<{ match: RegExpExecArray; stop(): Promise<unknown> }>;
  check<M extends string>(result: SmokeRun, markers: Record<M, string>): SmokeCheck<M>;
  environment(cwd?: string, extra?: Record<string, string>): Record<string, string | undefined>;
  initRepository(options?: { git?: string }): Promise<void>;
  /** Verified Git root, discovery inside the scratch home, and a 1.x `opencode`; returns its version. */
  prepareOpenCodeV1(options?: { opencode?: string; git?: string }): Promise<string>;
  withCredential<T>(fn: () => Promise<T>): Promise<T>;
  dispose(): void;
}

export function smokeAvailability(harness: SmokeHarness): SmokeAvailability;
export function smokeHome(harness: SmokeHarness): SmokeHome;
export function opencodeV1Version(versionOutput: string): string;
export function opencodeV1Discovery(options: {
  env: Record<string, string | undefined>;
  project: string;
  worktree: string;
  platform?: string;
}): string[];
