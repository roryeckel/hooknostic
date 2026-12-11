// The parts of drive.mjs that decide what it launches and what the scripted
// model calls, apart from the drive so scripts/codex-hook-ask-drive.test.mjs
// can pin them: plain JavaScript with no side effects.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  assertCaseLaunch,
  assertScratchInstall,
  caseEnvironment,
  caseLaunch,
  npmGlobalModules,
  reportProfileLimit,
} from "../../scripts/isolated-launch.mjs";

export const MARKER = "hkn-ask-marker.txt";
/** How long the background command waits before writing the marker. */
export const BACKGROUND_DELAY_MS = 15_000;
/** write_stdin polls scripted before the drive gives up on the command finishing. */
export const BACKGROUND_POLLS = 4;

/**
 * One launch of the harness from the run folder `root`: every child, the
 * `--version` and `--help` reads included, gets a home, application data,
 * temp, git and XDG folders inside `root`, `CODEX_HOME` = `home`, and the
 * caller's environment scrubbed of credentials and other harnesses' settings
 * (scripts/isolated-launch.mjs). Throws unless `cwd` is inside `root`.
 *
 * @param {{ root: string, home: string, cwd: string, extra?: Record<string, string>, env?: Record<string, string | undefined> }} options
 */
export function codexLaunch({ root, home, cwd, extra = {}, env = process.env }) {
  const launch = caseLaunch({ scratch: root, caseRoot: join(root, "launch"), set: { CODEX_HOME: home } });
  const built = caseEnvironment(launch, extra, env);
  assertCaseLaunch(launch, cwd, built.env, built.expected);
  return built.env;
}

/**
 * The build's version and help text, read only after `bin` is shown to be the
 * native binary of the scratch install `prefix` (assertScratchInstall: its
 * canonical location inside `<prefix>/node_modules`, which is neither a link out of
 * the prefix nor the account's global modules folder, `npm root -g`), and with a run folder of
 * its own: neither read starts the binary with the caller's environment.
 *
 * @param {string} bin
 * @param {string} prefix the folder the build was installed into with npm install --prefix
 * @param {{ env?: Record<string, string | undefined>, parent?: string, exec?: typeof execFileSync,
 *   reportLimit?: typeof reportProfileLimit, npmRoot?: typeof npmGlobalModules }} [options] `reportLimit` prints what the launch cannot redirect.
 */
export function probeBinary(
  bin,
  prefix,
  {
    env = process.env,
    parent = tmpdir(),
    exec = execFileSync,
    reportLimit = reportProfileLimit,
    npmRoot = npmGlobalModules,
  } = {},
) {
  assertScratchInstall(bin, prefix, npmRoot({ env }));
  const root = mkdtempSync(join(parent, "hkn-codex-ask-version-"));
  const home = join(root, "codex-home");
  const cwd = join(root, "work");
  mkdirSync(home, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  reportLimit("codex", cwd);
  const options = { cwd, env: codexLaunch({ root, home, cwd, env }), encoding: "utf8" };
  const version = String(exec(bin, ["--version"], options)).trim().replace(/^codex-cli\s+/, "");
  const help = String(exec(bin, ["--help"], options));
  return { version, help, root };
}

/**
 * Sets the call's workdir per `mode`: `sub` the project's sub/ directory,
 * `omit` no key, `empty` the key with "". In `sub` mode a build whose shell
 * tool declares no workdir key gets the call without one, as before the
 * option existed; `omit` and `empty` need the key and refuse without it.
 */
export function setWorkdir(found, mode, subdir, args) {
  if (mode === "omit") return args;
  if (found.workdirKey === undefined) {
    if (mode === "sub") return args;
    throw new Error(`--workdir ${mode} needs a workdir key; ${found.shell.name} declares ${found.shell.properties}`);
  }
  args[found.workdirKey] = mode === "empty" ? "" : subdir;
  return args;
}

/** The text of each function_call_output a Responses request carries, oldest first. */
export function toolOutputs(request) {
  const input = Array.isArray(request?.["input"]) ? request["input"] : [];
  return input
    .filter((item) => item?.["type"] === "function_call_output")
    .map((item) => ({
      callId: item["call_id"],
      output: typeof item["output"] === "string" ? item["output"] : JSON.stringify(item["output"]),
    }));
}

/**
 * A command that outlives exec_command's first yield (on Windows 0.175.0
 * floors it at 10 s, `WINDOWS_INITIAL_EXEC_YIELD_TIME_FLOOR_MS`), then empty
 * write_stdin polls. The session id comes from the harness's own output:
 * 0.175.0 draws it at random. A poll step turns into the closing text once the
 * latest output reports the process exited.
 */
export function backgroundScript(found, mode, subdir) {
  if (found.shell.name !== "exec_command") throw new Error(`background needs exec_command, not ${found.shell.name}`);
  if (!found.shell.properties.includes("yield_time_ms"))
    throw new Error(`exec_command declares no yield_time_ms: ${found.shell.properties}`);
  if (found.stdin === undefined) throw new Error("no write_stdin advertised");
  for (const key of ["session_id", "chars", "yield_time_ms"]) {
    if (!found.stdin.properties.includes(key)) throw new Error(`write_stdin declares no ${key}: ${found.stdin.properties}`);
  }
  const args = setWorkdir(found, mode, subdir, {
    [found.commandKey]: `node -e "setTimeout(() => require('node:fs').writeFileSync('${MARKER}', process.cwd()), ${BACKGROUND_DELAY_MS})"`,
    yield_time_ms: 1_000,
  });
  const poll = (index) => ({
    kind: "tool",
    resolve(request) {
      const outputs = toolOutputs(request);
      const latest = outputs.at(-1)?.output ?? "";
      const session = outputs.map((entry) => entry.output.match(/session ID (\d+)/)).findLast(Boolean);
      if (/Process exited with code/.test(latest) || session === undefined) return { kind: "text", text: "done" };
      return {
        kind: "tool",
        toolName: "write_stdin",
        callId: `call_poll_${index}`,
        arguments: { session_id: Number(session[1]), chars: "", yield_time_ms: 30_000 },
      };
    },
  });
  return [
    { kind: "tool", toolName: found.shell.name, callId: "call_exec", arguments: args },
    ...Array.from({ length: BACKGROUND_POLLS }, (_, index) => poll(index + 1)),
    { kind: "text", text: "done" },
  ];
}

/**
 * The one scripted call of the shell and patch modes. The native control asks
 * for escalation through the tool's own argument, which is how a model makes
 * Codex prompt under on-request.
 */
export function shellScript(found, { call, mode, subdir, variant }) {
  const command =
    call === "patch"
      ? `apply_patch <<'EOF'\n*** Begin Patch\n*** Add File: ${MARKER}\n+hkn-patched\n*** End Patch\nEOF\n`
      : `node -e "require('node:fs').writeFileSync('${MARKER}', process.cwd())"`;
  const args = {
    [found.commandKey]:
      found.shell.name === "shell"
        ? ["node", "-e", `require('node:fs').writeFileSync('${MARKER}', process.cwd())`]
        : command,
  };
  setWorkdir(found, mode, subdir, args);
  if (variant === "native") {
    if (!found.shell.properties.includes("sandbox_permissions"))
      throw new Error(`${found.shell.name} has no sandbox_permissions`);
    args["sandbox_permissions"] = "require_escalated";
    if (found.shell.properties.includes("justification")) args["justification"] = "HKN native approval control";
  }
  return [{ kind: "tool", toolName: found.shell.name, arguments: args }, { kind: "text", text: "done" }];
}
