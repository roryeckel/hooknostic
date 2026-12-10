import { formatHandlerErrors } from "@hooknostic/runtime";
import type { HookResult } from "@hooknostic/sdk";

/**
 * Report a dispatch's handler errors on console.error, the in-process channel
 * (stdout is not the plugin's, and a stray write corrupts the TUI). Both shims
 * report before applying the dispatch, so a handler's failure is named even
 * when a block, a failed write or an approval follows. Never throws: reporting
 * must not decide the call, so a sink that fails leaves the outcome to the
 * dispatch, a block, a rewrite or an approval due included.
 */
export function reportHandlerErrors(result: HookResult): void {
  try {
    const diagnostics = formatHandlerErrors(result);
    if (diagnostics !== undefined) console.error(diagnostics);
  } catch {
    // Nowhere left to report it.
  }
}
