// The Copilot capture runners' `--scratch <dir>` option (.capture/README.md),
// in a module of its own so a runner can read it before anything else loads:
// surface-probe.mjs, which also uses it, starts Copilot for `--version` as it
// loads. Nothing here starts a process or touches the filesystem.
import { resolve } from "node:path";

/**
 * `--scratch <dir>` taken out of `argv`, resolved against this process's
 * working folder; the other arguments in order.
 */
export function takeScratch(argv) {
  const at = argv.indexOf("--scratch");
  if (at === -1) return { scratch: undefined, rest: argv };
  if (argv[at + 1] === undefined || argv[at + 1].startsWith("--")) throw new Error("--scratch needs a folder");
  return { scratch: resolve(argv[at + 1]), rest: [...argv.slice(0, at), ...argv.slice(at + 2)] };
}
