// The environment of a Copilot reply-surrogates case (drive.mjs), importable
// on its own so a test can check it without starting the drive.
import { register } from "node:module";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { surrogateEnvironment, surrogateSettings } from "./environment.mjs";

const REPO = resolve(fileURLToPath(new URL("../..", import.meta.url)));
register(new URL("../../scripts/ts-resolve-hook.mjs", import.meta.url).href);
const { withoutCredentials } = await import(pathToFileURL(join(REPO, "scripts/drive-capture-session.mjs")).href);
const { copilotCaptureEnv } = await import(pathToFileURL(join(REPO, ".capture/copilot/isolation.mjs")).href);

/**
 * The case's environment, without any spelling of an inherited session name
 * (environment.mjs); then, through the builder every Copilot process uses,
 * the case's own settings as `extra`, set after its credential filter (a
 * provider key and token limits are credential-shaped names, and a base loses
 * them), a
 * scratch account home in its root and no inherited XDG_* directory; it
 * refuses a home or state location outside the root (isolation.mjs).
 *
 * @param {{ root: string, home: string, baseUrl: string }} where
 */
export function copilotSurrogateEnvironment({ root, home, baseUrl }) {
  const where = { harness: "copilot", root, home, baseUrl };
  return copilotCaptureEnv({
    scratch: root,
    home,
    accountHome: join(root, "account-home"),
    base: surrogateEnvironment(withoutCredentials(), where),
    extra: surrogateSettings(where),
  });
}
