// The Copilot surface probes' shared environment (.capture/copilot/surface-probe.mjs)
// follows the capture conventions (.capture/README.md): an enclosing Claude
// session's variables and an inherited LOCALAPPDATA go in every spelling a
// child reads, and --scratch names where each case's own folder is made. No
// harness runs: COPILOT_BINARY is this Node, which answers the probe's
// `--version` call.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterAll, expect, it } from "vitest";

import { withoutNames } from "./environment-names.mjs";

const probe = pathToFileURL(fileURLToPath(new URL("../.capture/copilot/surface-probe.mjs", import.meta.url))).href;
const root = mkdtempSync(join(tmpdir(), "hooknostic-surface-probe-env-"));
const account = join(root, "account-local-app-data");

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

/** What the probe module leaves in its own environment and builds for a session, run in a child that inherits `planted`. */
function loadProbe(planted, args) {
  const script = join(root, "load-probe.mjs");
  writeFileSync(
    script,
    `const probe = await import(${JSON.stringify(probe)});
const paths = probe.prepareProject("env-test");
process.stdout.write(JSON.stringify({
  names: Object.keys(process.env),
  env: probe.copilotEnv("http://127.0.0.1:9", paths.home),
  args: probe.PROBE_ARGS,
  root: paths.root,
}));
`,
  );
  // The host without the names under test, in any spelling, so only the planted ones decide.
  const host = withoutNames(
    process.env,
    [/^CLAUDE/, "AI_AGENT", "LOCALAPPDATA", "HOME", "USERPROFILE", "APPDATA", /^XDG_/],
    {
      except: ["CLAUDE_CODE_GIT_BASH_PATH"],
    },
  );
  const result = spawnSync(process.execPath, ["--experimental-strip-types", script, ...args], {
    cwd: root,
    env: { ...host, ...planted, COPILOT_BINARY: process.execPath },
    encoding: "utf8",
    timeout: 120_000,
  });
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout.trim().split("\n").at(-1));
}

it("drops a Claude session's variables and replaces LOCALAPPDATA in every spelling a child reads", () => {
  const scratch = join(root, "scratch");
  const loaded = loadProbe(
    {
      Claude_Code_Entrypoint: "claude-desktop",
      CLAUDE_CODE_SESSION_ID: "outer",
      Ai_Agent: "agent",
      LocalAppData: account,
    },
    ["mode-under-test", "--scratch", scratch, "model-id"],
  );
  const spellings = (name) => loaded.names.filter((key) => key.toUpperCase() === name);
  expect(spellings("CLAUDE_CODE_SESSION_ID")).toEqual([]);
  if (process.platform === "win32") {
    // A Windows child reads Claude_Code_Entrypoint as CLAUDE_CODE_ENTRYPOINT.
    expect(spellings("CLAUDE_CODE_ENTRYPOINT")).toEqual([]);
    expect(spellings("AI_AGENT")).toEqual([]);
    // One LOCALAPPDATA, the probe's own, in the scratch folder.
    const local = Object.keys(loaded.env).filter((key) => key.toUpperCase() === "LOCALAPPDATA");
    expect(local).toEqual(["LOCALAPPDATA"]);
    expect(loaded.env.LOCALAPPDATA.startsWith(scratch)).toBe(true);
  } else {
    // Elsewhere another spelling is another variable, which no harness reads.
    expect(spellings("CLAUDE_CODE_ENTRYPOINT")).toEqual(["Claude_Code_Entrypoint"]);
    expect(loaded.env.LOCALAPPDATA).toBeUndefined();
  }
  // --scratch is the probe's, not a mode argument, and each case gets its own folder in it.
  expect(loaded.args).toEqual(["mode-under-test", "model-id"]);
  expect(loaded.root.startsWith(scratch)).toBe(true);
}, 150_000);

it("gives a probe session a scratch account: no inherited home, application data or XDG directory", () => {
  const scratch = join(root, "s2");
  const home = join(root, "acct");
  const loaded = loadProbe(
    {
      // The account's directories, as this shell holds them.
      HOME: home,
      UserProfile: home,
      AppData: join(home, "AppData", "Roaming"),
      XDG_CONFIG_HOME: join(home, ".config"),
      XDG_DATA_HOME: join(home, ".local", "share"),
      Xdg_State_Home: join(home, ".local", "state"),
    },
    ["mode-under-test", "--scratch", scratch],
  );
  const named = (name) =>
    Object.entries(loaded.env).filter(([key]) => (process.platform === "win32" ? key.toUpperCase() : key) === name);
  // Every home the session gets is the case's own, in the case's folder.
  for (const name of [
    "HOME",
    "USERPROFILE",
    "COPILOT_HOME",
    ...(process.platform === "win32" ? ["APPDATA", "LOCALAPPDATA"] : []),
  ]) {
    const values = named(name);
    expect(values.length, name).toBe(1);
    expect(values[0][1].startsWith(loaded.root), `${name}=${values[0][1]}`).toBe(true);
  }
  // Redirected into the case's scratch account, one spelling each.
  for (const name of ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME"]) {
    const values = named(name);
    expect(values.length, name).toBe(1);
    expect(values[0][1].startsWith(loaded.root), `${name}=${values[0][1]}`).toBe(true);
  }
  // Nothing in the session's environment names the account's home.
  expect(Object.entries(loaded.env).filter(([, value]) => value.startsWith(home))).toEqual([]);
}, 150_000);
