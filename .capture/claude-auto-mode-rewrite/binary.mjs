// The pinned binary's version check: `--version`, started through the
// launcher of .capture/claude-hook-outputs (scrubbed environment, scratch home
// and working folder, DISABLE_AUTOUPDATER=1), and compared with the pinned
// version. Kept out of probe.mjs so a test can drive it with a stand-in.
import { checkVersion } from "./preflight.mjs";

/** The binary's version if it is `pinned`; throws otherwise, before any project or session exists. */
export function verifyBinary(launcher, binary, pinned) {
  return checkVersion(launcher.version(binary), pinned);
}
