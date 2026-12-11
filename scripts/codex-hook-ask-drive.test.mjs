// .capture/codex-hook-ask/calls.mjs: what the Codex ask/cwd drive launches and
// what its scripted model calls. The drive itself runs a real binary; these
// pin its launch isolation and its call builders without one.
import { Buffer } from "node:buffer";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { backgroundScript, probeBinary, setWorkdir, shellScript } from "../.capture/codex-hook-ask/calls.mjs";

const made = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const tempDir = (prefix) => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  made.push(dir);
  return dir;
};
const inside = (path, root) => {
  const rest = relative(root, path);
  return rest !== "" && !rest.startsWith("..");
};

const execCommand = {
  shell: { name: "exec_command", properties: ["cmd", "workdir", "yield_time_ms"] },
  commandKey: "cmd",
  workdirKey: "workdir",
  stdin: { name: "write_stdin", properties: ["session_id", "chars", "yield_time_ms"] },
};
const noWorkdir = {
  ...execCommand,
  shell: { name: "exec_command", properties: ["cmd", "yield_time_ms"] },
  workdirKey: undefined,
};

describe("the call's workdir", () => {
  it("sets sub/ or an empty workdir, and leaves the key out for omit", () => {
    expect(setWorkdir(execCommand, "sub", "/p/sub", {})).toEqual({ workdir: "/p/sub" });
    expect(setWorkdir(execCommand, "empty", "/p/sub", {})).toEqual({ workdir: "" });
    expect(setWorkdir(execCommand, "omit", "/p/sub", {})).toEqual({});
  });

  it("sends the default call without a workdir where the build declares no workdir key", () => {
    // Review finding: the --workdir change made the default mode throw on such
    // a build, where the drive used to send the call without one.
    expect(setWorkdir(noWorkdir, "sub", "/p/sub", { cmd: "x" })).toEqual({ cmd: "x" });
    expect(
      shellScript(noWorkdir, { call: "shell", mode: "sub", subdir: "/p/sub", variant: "none" })[0].arguments,
    ).toEqual({
      cmd: `node -e "require('node:fs').writeFileSync('hkn-ask-marker.txt', process.cwd())"`,
    });
  });

  it("refuses omit and empty where the build declares no workdir key", () => {
    expect(() => setWorkdir(noWorkdir, "empty", "/p/sub", {})).toThrow(/--workdir empty needs a workdir key/);
    expect(setWorkdir(noWorkdir, "omit", "/p/sub", {})).toEqual({});
  });
});

describe("the background command's polls", () => {
  it("polls the session id the harness reported until the output says the process exited", () => {
    const [exec, poll, , , , close] = backgroundScript(execCommand, "sub", "/p/sub");
    expect(exec).toMatchObject({ toolName: "exec_command", callId: "call_exec", arguments: { workdir: "/p/sub" } });
    const running = {
      input: [{ type: "function_call_output", call_id: "call_exec", output: "Process running with session ID 24015" }],
    };
    expect(poll.resolve(running)).toEqual({
      kind: "tool",
      toolName: "write_stdin",
      callId: "call_poll_1",
      arguments: { session_id: 24015, chars: "", yield_time_ms: 30_000 },
    });
    const exited = {
      input: [
        ...running.input,
        { type: "function_call_output", call_id: "call_poll_1", output: "Process exited with code 0" },
      ],
    };
    expect(poll.resolve(exited)).toEqual({ kind: "text", text: "done" });
    expect(close).toEqual({ kind: "text", text: "done" });
  });
});

describe("reading the build's version and help", () => {
  const host = (root) => {
    // The account's npm install, and a scratch install made with --prefix.
    const PE = Buffer.from([0x4d, 0x5a, 0x90, 0x00]);
    const install = (prefix) => {
      const bin = join(prefix, "node_modules", "@openai", "codex", "bin");
      mkdirSync(bin, { recursive: true });
      writeFileSync(join(bin, "codex.exe"), PE);
      return join(bin, "codex.exe");
    };
    const global = join(root, "npm");
    const prefix = join(root, "scratch");
    const env = {
      PATH: global,
      HOME: join(root, "account"),
      USERPROFILE: join(root, "account"),
      CODEX_HOME: join(root, "account", ".codex"),
      OPENAI_API_KEY: "sk-host",
      NODE_OPTIONS: "--import=/host/preload.mjs",
    };
    return { global: install(global), scratch: install(prefix), prefix, env };
  };
  it("refuses the account's global install before starting anything", () => {
    const root = tempDir("hooknostic-ask-global-");
    const { global, prefix, env } = host(root);
    const calls = [];
    expect(() =>
      probeBinary(global, prefix, {
        env,
        parent: root,
        exec: (...args) => calls.push(args),
        reportLimit: () => undefined,
        npmRoot: () => join(root, "npm", "node_modules"),
      }),
    ).toThrow(/outside the install prefix/);
    // The global prefix itself, passed as --prefix: npm root -g names it.
    expect(() =>
      probeBinary(global, join(root, "npm"), {
        env,
        parent: root,
        exec: (...args) => calls.push(args),
        reportLimit: () => undefined,
        npmRoot: () => join(root, "npm", "node_modules"),
      }),
    ).toThrow(/global npm modules folder/);
    expect(calls).toEqual([]);
  });

  it("runs --version and --help in a run folder of their own, with the caller's settings removed", () => {
    const root = tempDir("hooknostic-ask-version-");
    const { scratch, prefix, env } = host(root);
    const calls = [];
    const exec = (file, args, options) => {
      calls.push({ file, args, options });
      return args[0] === "--version" ? "codex-cli 9.9.9\n" : "help text";
    };
    const read = probeBinary(scratch, prefix, {
      env,
      parent: root,
      exec,
      reportLimit: () => undefined,
      npmRoot: () => join(root, "npm", "node_modules"),
    });
    expect(read).toMatchObject({ version: "9.9.9", help: "help text" });
    expect(calls.map((call) => call.args)).toEqual([["--version"], ["--help"]]);
    for (const { options } of calls) {
      expect(inside(options.cwd, read.root)).toBe(true);
      for (const name of ["HOME", "USERPROFILE", "TEMP", "CODEX_HOME"]) {
        expect(inside(options.env[name], read.root), name).toBe(true);
      }
      expect(options.env["OPENAI_API_KEY"]).toBeUndefined();
      expect(options.env["NODE_OPTIONS"]).toBeUndefined();
    }
  });
});
