import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

type PhaseDetails = { command?: string; args?: string[]; cwd?: string; code?: number | null; error?: string };

/** The files the diagnostics write in their root, besides each phase's output log. */
export const DIAGNOSTIC_FILES = ["phases.jsonl", "current-phase.json", "failure.json"] as const;

/** The file a phase's output on one stream is appended to. */
export const outputLog = (phase: string, stream: "stdout" | "stderr"): string => `${phase}.${stream}.log`;

/** How the diagnostics write a file in their root, by name: whole, or by append. */
export interface DiagnosticsWriter {
  write(name: string, data: string): void;
  append(name: string, data: string): void;
}

/**
 * Persist progress immediately: the test's outer timeout can kill the driver before finally runs.
 * `writer` writes each file (default: plainly, in `root`); OpenCode v2's drive passes its run's
 * writeOutput and appendOutput, which create each file as the run's own and check it before every
 * later write.
 */
export function createPlaybackDiagnostics(
  root: string,
  effect: string,
  writer: DiagnosticsWriter = {
    write: (name, data) => writeFileSync(join(root, name), data),
    append: (name, data) => appendFileSync(join(root, name), data),
  },
) {
  let currentPhase = "bootstrap";
  let failed = false;
  const started = Date.now();

  function record(phase: string, status: "started" | "completed" | "failed", details: PhaseDetails = {}) {
    currentPhase = phase;
    const entry = {
      timestamp: new Date().toISOString(),
      elapsedMs: Date.now() - started,
      effect,
      phase,
      status,
      ...details,
    };
    const line = JSON.stringify(entry) + "\n";
    writer.append(DIAGNOSTIC_FILES[0], line);
    writer.write(DIAGNOSTIC_FILES[1], line);
    process.stderr.write(`[opencode-v2 phase] ${line}`);
  }

  function fail(error: unknown) {
    if (failed) return;
    failed = true;
    const message = error instanceof Error ? (error.stack ?? error.message) : String(error);
    record(currentPhase, "failed", { error: message });
    writer.write(DIAGNOSTIC_FILES[2], JSON.stringify({ phase: currentPhase, error: message }) + "\n");
  }

  return {
    start(phase: string, details: PhaseDetails = {}) {
      record(phase, "started", details);
    },
    complete(phase: string, details: PhaseDetails = {}) {
      record(phase, "completed", details);
    },
    fail,
    async run<T>(phase: string, operation: () => Promise<T>, details: PhaseDetails = {}): Promise<T> {
      record(phase, "started", details);
      try {
        const result = await operation();
        record(phase, "completed", details);
        return result;
      } catch (error) {
        fail(error);
        throw error;
      }
    },
    output(phase: string, stream: "stdout" | "stderr", chunk: string) {
      writer.append(outputLog(phase, stream), chunk);
      process.stderr.write(`[opencode-v2 ${phase} ${stream}] ${chunk}`);
    },
    snapshot(name: string, value: unknown) {
      writer.write(name, JSON.stringify(value, null, 2) + "\n");
    },
  };
}
