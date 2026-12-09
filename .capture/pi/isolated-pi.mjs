// Shared by the pi probes: which pi binary they drive, and its version,
// established without the user's home. Before pi handles --version it resolves
// its agent directory and reads the global settings there (pi 1.8.0's
// SettingsManager takes a lockfile beside an existing settings.json), cleans
// its own package's Windows self-update quarantine, and cleans a managed
// install's staging directory (installed dist/main.js, schema-derived). So the
// version check runs in a disposable home and agent directory, like a probe
// session, and never from the user's home or the checkout.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

/**
 * The environment a pi process gets inside `root`: that home and agent
 * directory, offline, with no inherited session directory, which would
 * otherwise place sessions outside the agent directory.
 */
export function isolatedPiEnvironment(baseEnv, root) {
  const env = {
    ...baseEnv,
    HOME: root,
    USERPROFILE: root,
    PI_CODING_AGENT_DIR: join(root, "agent"),
    PI_OFFLINE: "1",
    PI_SKIP_VERSION_CHECK: "1",
  };
  delete env.PI_CODING_AGENT_SESSION_DIR;
  return env;
}

/**
 * The pi a probe drives, from `HKN_PI_BINARY`, which must be set and must name
 * a build installed with `npm install --prefix <scratch>`
 * (`<scratch>/node_modules/.bin/pi`), never the one on PATH: pi cleans its own
 * package directory when it starts.
 */
export function scratchPiBinary(variable = "HKN_PI_BINARY") {
  const value = process.env[variable];
  if (!value) {
    throw new Error(`Set ${variable} to a pi installed with npm install --prefix <scratch> (<scratch>/node_modules/.bin/pi).`);
  }
  const binary = resolve(value);
  if (!/[\\/]node_modules[\\/]\.bin[\\/]pi(?:\.cmd|\.ps1)?$/i.test(binary)) {
    throw new Error(`${variable} must name <scratch>/node_modules/.bin/pi from npm install --prefix <scratch>, not ${binary}`);
  }
  return binary;
}

/** `executable --version`, run in a disposable home and agent directory. */
export async function isolatedPiVersion(runProcess, executable, baseEnv) {
  const root = mkdtempSync(join(tmpdir(), "hkn-pi-version-"));
  try {
    const result = await runProcess(executable, ["--version"], {
      cwd: root,
      env: isolatedPiEnvironment(baseEnv, root),
      timeoutMs: 30000,
    });
    if (result.code !== 0) throw new Error(`${executable} --version exited ${result.code}: ${result.stderr}`);
    return result.stdout.trim();
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}
