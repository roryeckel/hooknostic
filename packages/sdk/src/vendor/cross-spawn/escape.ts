/**
 * cross-spawn's own batch-file quoting, built into the published SDK.
 *
 * Origin: `cross-spawn/lib/util/escape.js`, MIT, at the version the SDK's
 * devDependency resolves (the lockfile pins it). Nothing here is copied: the
 * SDK's build (`scripts/inline-vendored.mjs`) bundles the package's own file
 * over this module's output, writes cross-spawn's LICENSE beside it, checks
 * that the two functions still behave as `runProcess` relies on, and fails if
 * the file moved, grew a dependency, or changed (ADR-0050). Consumers install
 * nothing for it.
 *
 * `runProcess` loads this module only when it runs a batch file on Windows,
 * so a hook that never calls it carries none of it.
 */
import escape from "cross-spawn/lib/util/escape.js";

/** A batch file's path, quoted for cmd.exe with every `%` neutralized. */
export const batchCommand: (command: string) => string = escape.batchCommand;
/** One argument for a batch file that forwards `%*`, quoted so that it arrives as given. */
export const batchArgument: (argument: string) => string = escape.batchArgument;
