/**
 * cross-spawn's own batch-file quoting and validation, built into the
 * published SDK.
 *
 * Origin: `src/util/escape.js` and `src/util/validate.js` of cross-spawn, MIT,
 * at the version the SDK's devDependency resolves (the lockfile pins it).
 * Nothing here is copied: the SDK's build (`scripts/inline-vendored.mjs`)
 * bundles the package's own two files over this module's output, writes
 * cross-spawn's LICENSE beside it, checks that the functions still behave as
 * `runProcess` relies on, and fails if either file moved, grew a dependency,
 * or changed (ADR-0050). Consumers install nothing for it.
 *
 * cross-spawn 8's `exports` map exports neither file, so they are imported by
 * their path in node_modules, which tsc, vitest and esbuild all resolve. 8's
 * `command` only quotes a path, and its `batchArgument` only quotes an
 * argument: each relies on `validate.js` having refused first what cmd.exe
 * cannot carry, as 8's own `parse.js` does. So each function below validates
 * and then quotes, and throws cross-spawn's TypeError (code
 * `ERR_INVALID_ARG_VALUE`) for what it refuses.
 *
 * `runProcess` loads this module only when it runs a batch file on Windows,
 * so a hook that never calls it carries none of it.
 */
import {
  batchArgument as quoteArgument,
  command as quoteCommand,
  // @ts-expect-error cross-spawn ships no types for its internal files.
} from "../../../node_modules/cross-spawn/src/util/escape.js";
// @ts-expect-error cross-spawn ships no types for its internal files.
import { assertValidArgument, assertValidCommand } from "../../../node_modules/cross-spawn/src/util/validate.js";

const validCommand = assertValidCommand as (command: string) => void;
const validArgument = assertValidArgument as (argument: string) => void;
const quotedCommand = quoteCommand as (command: string) => string;
const quotedArgument = quoteArgument as (argument: string) => string;

/**
 * A batch file's path, quoted for cmd.exe. Refused when it holds `"`, `^`,
 * `%`, a line break, or ends in a dot or whitespace.
 */
export function batchCommand(command: string): string {
  validCommand(command);
  return quotedCommand(command);
}

/** One argument for a batch file that forwards `%*`, quoted so that it arrives as given. Refused with a line break. */
export function batchArgument(argument: string): string {
  validArgument(argument);
  return quotedArgument(argument);
}
