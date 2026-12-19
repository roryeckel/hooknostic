// The command line of run-capture.mjs: `[probe] [--scratch <dir>]`, in either
// order. A module of its own so a test can read it without starting Pi.
// --scratch is read as every Pi runner reads it (isolated-pi.mjs scratchOption):
// resolved against the folder the runner started in.
import { scratchOption } from "./isolated-pi.mjs";

/** @param {string[]} argv - the arguments after the script's path */
export function runCaptureArgs(argv) {
  const { scratch, rest } = scratchOption(argv);
  return { probe: rest[0] ?? "tee", scratch };
}
