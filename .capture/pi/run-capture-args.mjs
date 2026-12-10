// The command line of run-capture.mjs: `[probe] [--scratch <dir>]`, in either
// order. A module of its own so a test can read it without starting Pi.

/** @param {string[]} argv - the arguments after the script's path */
export function runCaptureArgs(argv) {
  const at = argv.indexOf("--scratch");
  if (at !== -1 && argv[at + 1] === undefined) throw new Error("--scratch needs a folder");
  const positional = at === -1 ? argv : argv.filter((_, index) => index !== at && index !== at + 1);
  return { probe: positional[0] ?? "tee", scratch: at === -1 ? undefined : argv[at + 1] };
}
