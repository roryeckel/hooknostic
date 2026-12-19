// Command-line arguments of the claude-hook-surface runners:
//
//   [--scratch <dir> | --scratch=<dir>] [case ...]
//
// The scratch option and its operand are taken first, so a scratch folder's
// name is never read as a case (.capture/README.md, "`--scratch <dir>`"). A
// case is one of the runner's names, matched exactly; anything else is an
// error, so a misspelt case does not quietly run every case. No case named
// runs them all. Plain JavaScript with no imports from the runners, so a test
// reads it without starting a harness.
import { resolve } from "node:path";

/**
 * @param {readonly string[]} args the runner's arguments (process.argv.slice(2))
 * @param {readonly string[]} names the runner's case names
 * @param {string} [cwd] what a relative scratch folder is resolved against
 * @returns {{ scratch: string | undefined, cases: string[] }}
 */
export function parseRunnerArgs(args, names, cwd = process.cwd()) {
  let scratch;
  const rest = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--scratch" || arg.startsWith("--scratch=")) {
      const operand = arg === "--scratch" ? args[(i += 1)] : arg.slice("--scratch=".length);
      if (operand === undefined || operand === "" || operand.startsWith("--")) {
        throw new Error("--scratch needs a folder");
      }
      if (scratch !== undefined) throw new Error("--scratch given twice");
      scratch = resolve(cwd, operand);
    } else {
      rest.push(arg);
    }
  }
  const unknown = rest.filter((arg) => !names.includes(arg));
  if (unknown.length > 0) {
    throw new Error(`unknown argument ${unknown.join(", ")}; the cases are ${names.join(", ")}`);
  }
  return { scratch, cases: rest.length > 0 ? rest : [...names] };
}
