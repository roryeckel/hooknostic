import type * as ChildProcess from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { runProcess, type RunProcessOptions } from "./process.js";
import type * as Vendor from "./vendor/cross-spawn/escape.js";
import { batchArgument, batchCommand } from "./vendor/cross-spawn/escape.js";

// Lets a test make taskkill refuse, as it does under a restricted token or a
// job object, without needing such an environment, and see which program
// runProcess handed to Node.
const killer = vi.hoisted(() => ({ refuse: false, started: [] as string[] }));
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof ChildProcess>();
  return {
    ...actual,
    spawn: (command: string, args: readonly string[], options: ChildProcess.SpawnOptions) => {
      if (command !== "taskkill") killer.started.push(command);
      return killer.refuse && command === "taskkill"
        ? actual.spawn(process.execPath, ["-e", "console.error('ERROR: Access is denied.'); process.exit(1)"], options)
        : actual.spawn(command, args, options);
    },
  };
});
// cross-spawn's own quoting, watched: a refusal must come before it.
vi.mock("./vendor/cross-spawn/escape.js", async (importOriginal) => {
  const actual = await importOriginal<typeof Vendor>();
  return { batchCommand: vi.fn(actual.batchCommand), batchArgument: vi.fn(actual.batchArgument) };
});

const node = process.execPath;
const cleanup: string[] = [];
afterEach(() => {
  for (const dir of cleanup.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "hooknostic-process-"));
  cleanup.push(dir);
  return dir;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function until(condition: () => boolean, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

describe("runProcess", () => {
  it("captures both streams and the exit code, feeding input and honouring cwd", async () => {
    const cwd = scratch();
    const result = await runProcess(
      node,
      [
        "-e",
        `let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{
          console.log(JSON.stringify({ input: s, cwd: require("path").basename(process.cwd()) }));
          console.error("to stderr");
        })`,
      ],
      { cwd, input: "héllo" },
    );
    expect(result).toMatchObject({ ok: true, exitCode: 0, stderr: "to stderr\n" });
    expect(JSON.parse(result.stdout)).toEqual({ input: "héllo", cwd: basename(cwd) });
    expect(result.failure).toBeUndefined();
  });

  it("reports a non-zero exit as a result, not a failure", async () => {
    const result = await runProcess(node, ["-e", "process.exit(3)"]);
    expect(result).toMatchObject({ ok: false, exitCode: 3 });
    expect(result.failure).toBeUndefined();
  });

  it("never throws, even for a command that is not a string, as a plain-JavaScript hook can pass", async () => {
    for (const command of [undefined, 42, Symbol("x"), { toString: () => "x" }]) {
      const result = await runProcess(command as unknown as string, ["x"]);
      expect(result.ok, String(typeof command)).toBe(false);
      expect(result.failure?.kind).toBe("spawn");
    }
  });

  it("never throws, even when an option's getter throws an error with no printable message", async () => {
    const error = new Error();
    Object.defineProperty(error, "message", { value: Symbol("unprintable") });
    const options = {
      get signal(): AbortSignal {
        throw error;
      },
    };
    const result = await runProcess(node, ["-e", "0"], options);
    expect(result.ok).toBe(false);
    expect(result.failure?.kind).toBe("spawn");
  });

  it("honours options an object inherits, such as a class's getters", async () => {
    const dir = scratch();
    const controller = new AbortController();
    controller.abort();
    class Aborted {
      get signal() {
        return controller.signal;
      }
      get cwd() {
        return dir;
      }
    }
    const marker = join(dir, "started");
    const refused = await runProcess(
      node,
      ["-e", `require("fs").writeFileSync(${JSON.stringify(marker)}, "")`],
      new Aborted() as RunProcessOptions,
    );
    expect(refused.failure?.kind).toBe("aborted");
    expect(existsSync(marker)).toBe(false);
    class InDir {
      get cwd() {
        return dir;
      }
    }
    const ran = await runProcess(node, ["-e", "console.log(process.cwd())"], new InDir() as RunProcessOptions);
    expect(realpathSync(ran.stdout.trim())).toBe(realpathSync(dir));
  });

  it.runIf(process.platform !== "win32")(
    "gives the child its working directory as given, so `..` after a symlink is the link target's parent",
    async () => {
      // Resolving the path by its text would collapse `..` before the
      // filesystem sees the link, and run the child somewhere else.
      const root = scratch();
      const real = join(root, "real");
      mkdirSync(join(real, "sub"), { recursive: true });
      symlinkSync(join(real, "sub"), join(root, "link"));
      const result = await runProcess(node, ["-e", "console.log(process.cwd())"], { cwd: `${join(root, "link")}/..` });
      expect(result.failure).toBeUndefined();
      expect(realpathSync(result.stdout.trim())).toBe(realpathSync(real));
    },
  );

  it("never throws for a program that does not exist", async () => {
    const result = await runProcess("hooknostic-no-such-program", ["x"]);
    expect(result.ok).toBe(false);
    expect(result.failure?.kind).toBe("spawn");
  });

  it("kills the whole tree when the signal aborts, and resolves at once", async (context) => {
    // A shell in the middle, the way an az.cmd or a hook script wraps the real
    // program: killing only the direct child leaves the grandchild running
    // and, holding the pipes, the call pending. (A Node child is no test: on
    // Windows libuv ties a Node process's own children to it with a job object.)
    const dir = scratch();
    const pidFile = join(dir, "grandchild.pid");
    writeFileSync(
      join(dir, "grand.js"),
      `require("fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);\n`,
    );
    let command: string;
    let args: string[];
    if (process.platform === "win32") {
      writeFileSync(join(dir, "wrap.cmd"), `@"${node}" "%~dp0grand.js"\r\n@echo done\r\n`);
      [command, args] = [join(dir, "wrap.cmd"), []];
    } else {
      writeFileSync(join(dir, "wrap.sh"), `"${node}" "$(dirname "$0")/grand.js"\necho done\n`);
      [command, args] = ["sh", [join(dir, "wrap.sh")]];
    }
    const controller = new AbortController();
    const pending = runProcess(command, args, { signal: controller.signal });
    await until(() => {
      try {
        return readFileSync(pidFile, "utf8") !== "";
      } catch {
        return false;
      }
    });
    const grandchild = Number(readFileSync(pidFile, "utf8"));
    controller.abort();
    const result = await pending;
    expect(result.failure?.kind).toBe("aborted");
    expect(result.exitCode).toBeNull();
    if (result.failure?.treeKilled === false) {
      // Where taskkill is denied (a restricted token or job object) the
      // documented fallback applies instead: say so, and leave no grandchild
      // behind. The tree kill itself cannot be observed here, so the test is
      // reported skipped rather than passed.
      expect(result.failure.message).toContain("only the direct child was terminated");
      try {
        process.kill(grandchild);
      } catch {
        // Already gone, or out of reach for this process too.
      }
      context.skip();
    }
    expect(result.failure?.treeKilled).toBe(true);
    await until(() => !alive(grandchild), 5_000);
  });

  /** Start a child that records its own pid and runs until killed. */
  async function lingering(signal: AbortSignal) {
    const pidFile = join(scratch(), "child.pid");
    const pending = runProcess(
      node,
      [
        "-e",
        `require("fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`,
      ],
      { signal },
    );
    await until(() => {
      try {
        return readFileSync(pidFile, "utf8") !== "";
      } catch {
        return false;
      }
    });
    return { pending, pid: Number(readFileSync(pidFile, "utf8")) };
  }

  it.runIf(process.platform === "win32")(
    "terminates the direct child when taskkill refuses, and says the tree may survive",
    async () => {
      killer.refuse = true;
      try {
        const controller = new AbortController();
        const { pending, pid } = await lingering(controller.signal);
        controller.abort();
        const result = await pending;
        expect(result.failure).toMatchObject({ kind: "aborted", treeKilled: false });
        expect(result.failure?.message).toContain("Access is denied");
        expect(result.failure?.message).toContain("only the direct child was terminated");
        await until(() => !alive(pid), 5_000);
      } finally {
        killer.refuse = false;
      }
    },
  );

  it.runIf(process.platform !== "win32")(
    "terminates the direct child when its process group is out of reach, and says so",
    async () => {
      const realKill = process.kill.bind(process);
      const spy = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
        if (typeof pid === "number" && pid < 0)
          throw Object.assign(new Error("operation not permitted"), { code: "EPERM" });
        return realKill(pid, signal);
      });
      try {
        const controller = new AbortController();
        const { pending, pid } = await lingering(controller.signal);
        controller.abort();
        const result = await pending;
        expect(result.failure).toMatchObject({ kind: "aborted", treeKilled: false });
        expect(result.failure?.message).toContain("only the direct child was terminated");
        spy.mockRestore();
        await until(() => !alive(pid), 5_000);
      } finally {
        spy.mockRestore();
      }
    },
  );

  it("does not start a program for an already-aborted signal", async () => {
    const controller = new AbortController();
    controller.abort();
    const result = await runProcess(node, ["-e", "require('fs').writeFileSync('should-not-exist', '')"], {
      signal: controller.signal,
      cwd: scratch(),
    });
    expect(result.failure?.kind).toBe("aborted");
  });

  it("stops at its own timeout", async () => {
    const started = Date.now();
    const result = await runProcess(node, ["-e", "setInterval(() => {}, 1000)"], { timeoutMs: 200 });
    expect(result.failure?.kind).toBe("timeout");
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("cuts off a child that writes more than the limit", async () => {
    const result = await runProcess(node, ["-e", "setInterval(() => process.stdout.write('x'.repeat(4096)), 1)"], {
      maxOutputBytes: 10_000,
    });
    expect(result.failure?.kind).toBe("output-limit");
    expect(result.stdout.length).toBe(10_000);
  });

  /** The shape of an npm or az shim: a .cmd in `dir` that forwards %* to a program printing its arguments. */
  function echoShim(dir: string): string {
    writeFileSync(join(dir, "echo.mjs"), "console.log(JSON.stringify(process.argv.slice(2)));\n");
    writeFileSync(join(dir, "hn-echo.cmd"), `@"${node}" "%~dp0echo.mjs" %*\r\n`);
    return join(dir, "hn-echo.cmd");
  }
  const withPath = (dir: string) => ({ ...process.env, PATH: `${dir}${delimiter}${process.env["PATH"] ?? ""}` });

  it.runIf(process.platform === "win32")(
    "runs a batch-file shim found on PATH, passing arguments through it unaltered",
    async () => {
      const dir = scratch();
      echoShim(dir);
      const args = [
        // Quote-flipping cases: cmd.exe parses the line twice, its own and the
        // shim's, and a metacharacter outside quotes on either is live.
        "plain",
        "with space",
        'a "quoted" word',
        'he said "a & b"',
        '" & echo INJECTED & "',
        "a&b|c",
        "(parens)",
        "caret^",
        "<angle>",
        "",
        // Backslashes count only before a quote, the closing one included
        // (CVE-2026-137198). Each case is followed by another argument, so one
        // that split, or swallowed its neighbour, shows.
        'x\\\\" --evil', // two backslashes, then a quote
        'x\\" --evil',
        'x\\\\\\" --evil',
        "one\\",
        "next",
        "two\\\\",
        "next",
        "three\\\\\\",
        "next",
        "\\\\",
        "next",
        "\\\\server\\share\\",
        "C:\\",
        "C:\\dir with space\\file",
        // cmd.exe expands these on its own line, even inside quotes.
        "%PATH%",
        "%PATH:a=b%",
        "100%",
        "%%",
        "%cd:~,%",
        "%~dp0",
        "!PATH!",
        "a!b!c",
        "héllo wörld",
        "日本語 ✓",
        "😀",
        '"',
        '""',
        "tab\there",
        "a,b;c=d",
        "`tick` $dollar 'single' ~tilde",
      ];
      const result = await runProcess("hn-echo", args, { env: withPath(dir) });
      expect(result.stderr).toBe("");
      expect(JSON.parse(result.stdout)).toEqual(args);
    },
  );

  it.runIf(process.platform === "win32")(
    "passes every character cmd.exe or the C runtime treats specially, before or after any run of backslashes",
    async () => {
      const dir = scratch();
      echoShim(dir);
      const special = ['"', "\\", "%", "!", "^", "&", "|", "<", ">", "(", ")", " ", "\t", ",", ";", "=", "`", "*", "?"];
      const args = special.flatMap((char) =>
        ["", "\\", "\\\\", "\\\\\\"].flatMap((run) => [`a${run}${char}b`, `${run}${char}`, `${char}${run}`]),
      );
      const result = await runProcess("hn-echo", args, { env: withPath(dir) });
      expect(result.stderr).toBe("");
      expect(JSON.parse(result.stdout)).toEqual(args);
    },
  );

  it.runIf(process.platform === "win32")(
    "refuses an argument holding a line break for a batch file, and starts nothing",
    async () => {
      // cmd.exe ends the command at a line feed, dropping every later argument,
      // and deletes a carriage return: neither reaches the program intact.
      const dir = scratch();
      writeFileSync(join(dir, "mark.cmd"), `@echo ran>"%~dp0ran"\r\n`);
      for (const broken of ["a\nb", "a\rb", "a\r\nb"]) {
        const result = await runProcess(join(dir, "mark.cmd"), ["before", broken, "after"]);
        expect(result.failure?.kind, JSON.stringify(broken)).toBe("spawn");
        expect(result.failure?.message).toContain("argument 2 holds a line break");
        expect(result.failure?.message).toContain("through the input option when the program reads stdin");
        expect(result.exitCode).toBeNull();
      }
      expect(existsSync(join(dir, "ran"))).toBe(false);
    },
  );

  it.runIf(process.platform === "win32")(
    "starts cmd.exe with /d /e:on /v:off /s /c, whatever the registry sets as its defaults",
    async () => {
      // %CMDCMDLINE% is the command line cmd.exe was started with, read with
      // delayed expansion so that nothing in it is parsed again.
      const dir = scratch();
      writeFileSync(join(dir, "cmdline.cmd"), "@setlocal EnableDelayedExpansion\r\n@echo(!CMDCMDLINE!\r\n");
      const result = await runProcess(join(dir, "cmdline.cmd"), ["x"]);
      expect(result.stdout).toMatch(/cmd\.exe"? \/d \/e:on \/v:off \/s \/c ""/i);
    },
  );

  it.runIf(process.platform === "win32")(
    "finds a shim in a quoted or relative PATH entry, so that its %~dp0 is its own folder",
    async () => {
      // cmd.exe reads each PATH entry without its quotes, and a relative one
      // from its working directory. Were the lookup to miss the shim there,
      // cmd.exe would find it itself under a quoted bare name, and set %~dp0
      // to the working directory: the shim's `"%~dp0echo.mjs"` would then name
      // a file that is not there, as in pnpm, Yarn and az shims.
      const root = scratch();
      const bin = join(root, "bin dir");
      const work = join(root, "work");
      const tools = join(work, "tools");
      mkdirSync(bin);
      mkdirSync(tools, { recursive: true });
      echoShim(bin);
      echoShim(tools);
      for (const [entry, name] of [
        [`"${bin}"`, "hn-echo.cmd"],
        [`"${bin}"`, "hn-echo"],
        [`${root}\\"bin dir"`, "hn-echo.cmd"],
        ["tools", "hn-echo.cmd"],
        ["tools", "hn-echo"],
      ] as const) {
        const result = await runProcess(name, ["ok"], {
          cwd: work,
          env: { ...process.env, PATH: `${entry}${delimiter}${process.env["PATH"] ?? ""}` },
        });
        expect(result.stderr, `${entry} ${name}`).toBe("");
        expect(JSON.parse(result.stdout), `${entry} ${name}`).toEqual(["ok"]);
      }
    },
  );

  it.runIf(process.platform === "win32")("runs a batch file whose path cmd.exe would split", async () => {
    // cmd.exe ends an unquoted command name at `=`, and treats `&`, `(` and
    // `!` specially; the quoted path carries them all.
    const dir = join(scratch(), "a,b;c=d (x) & y !z! é");
    mkdirSync(dir);
    const result = await runProcess(echoShim(dir), ["ok"]);
    expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout)).toEqual(["ok"]);
  });

  it.runIf(process.platform === "win32")(
    "refuses a batch file whose path holds ^ or %, saying why and starting nothing",
    async () => {
      // cross-spawn 8 refuses them: a batch file that reads its own path, as
      // through %~dp0, would have cmd.exe expand a % and drop a ^ in it.
      for (const name of ["100%", "%PATH%", "a^b"]) {
        const dir = join(scratch(), name);
        mkdirSync(dir);
        writeFileSync(join(dir, "mark.cmd"), `@echo ran>"%~dp0ran"\r\n`);
        const plain = join(dir, "..", "plain");
        mkdirSync(plain, { recursive: true });
        writeFileSync(join(plain, "mark.cmd"), `@echo ran>"%~dp0ran"\r\n`);
        // Named by its full path, by a path relative to the working directory,
        // and bare, found by cmd.exe in the working directory alone: each time
        // the batch file reads the folder as its own.
        for (const [command, cwd] of [
          [join(dir, "mark.cmd"), undefined],
          [".\\mark.cmd", dir],
          ["mark.cmd", dir],
          // A path that names such a folder only to leave it for one without:
          // cross-spawn checks the path as given, which still holds it.
          [`${dir}\\..\\plain\\mark.cmd`, undefined],
        ] as const) {
          const context = `${name}: ${command} in ${cwd ?? "the process's own directory"}`;
          const result = await runProcess(command, ["ok"], cwd === undefined ? {} : { cwd });
          expect(result.failure?.kind, context).toBe("spawn");
          expect(result.exitCode, context).toBeNull();
          expect(result.failure?.message, context).toContain(
            "its path holds ^ or %, which cross-spawn refuses for a batch file",
          );
          expect(result.failure?.message, context).toContain("Move or rename it to a path without them");
          expect(existsSync(join(dir, "ran")) || existsSync(join(plain, "ran")), context).toBe(false);
        }
      }
    },
  );

  it.runIf(process.platform === "win32")(
    "refuses a batch-file path holding a double quote, which would end its quoting",
    async () => {
      const dir = scratch();
      const marker = join(dir, "injected");
      const result = await runProcess(`${dir}\\" & echo hit>"${marker}" & ".cmd`);
      expect(result.failure?.kind).toBe("spawn");
      expect(existsSync(marker)).toBe(false);
    },
  );

  it.runIf(process.platform === "win32")(
    "runs a batch file for a caller whose environment names no ComSpec and no System32",
    async () => {
      const dir = scratch();
      writeFileSync(join(dir, "ok.cmd"), "@echo ran\r\n");
      const result = await runProcess(join(dir, "ok.cmd"), [], { env: { PATH: dir } });
      expect(result.failure).toBeUndefined();
      expect(result.stdout.trim()).toBe("ran");
    },
  );

  it.runIf(process.platform === "win32")(
    "runs a batch file past a stale ComSpec, in the caller's environment or this process's",
    async () => {
      const dir = scratch();
      writeFileSync(join(dir, "ok.cmd"), "@echo ran\r\n");
      const stale = join(dir, "gone", "cmd.exe");
      const inherited = process.env["ComSpec"];
      process.env["ComSpec"] = stale;
      try {
        for (const env of [{ PATH: dir }, { PATH: dir, ComSpec: stale }]) {
          const result = await runProcess(join(dir, "ok.cmd"), [], { env });
          expect(result.failure, JSON.stringify(env)).toBeUndefined();
          expect(result.stdout.trim()).toBe("ran");
        }
      } finally {
        if (inherited === undefined) delete process.env["ComSpec"];
        else process.env["ComSpec"] = inherited;
      }
    },
  );

  it.runIf(process.platform === "win32")(
    "looks a command up in the same PATH the child receives when the environment spells it twice",
    async () => {
      // `{ ...process.env, PATH: x }` over an inherited `Path` yields both
      // spellings. Whichever one the caller wrote last is the one they meant,
      // in either order, and the lookup and the child must agree on it.
      const dir = scratch();
      // Reports the first PATH entry the child itself sees, alongside its args.
      writeFileSync(
        join(dir, "echo.mjs"),
        `console.log(JSON.stringify([process.env.PATH.split(${JSON.stringify(delimiter)})[0], ...process.argv.slice(2)]));\n`,
      );
      writeFileSync(join(dir, "hn-echo.cmd"), `@"${node}" "%~dp0echo.mjs" %*\r\n`);
      const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== "PATH"));
      const stale = process.env["PATH"] ?? "";
      const fresh = `${dir}${delimiter}${stale}`;
      for (const env of [
        { ...inherited, Path: stale, PATH: fresh },
        { ...inherited, PATH: stale, Path: fresh },
      ]) {
        const result = await runProcess("hn-echo", ["ok"], { env });
        expect(result.failure, JSON.stringify(Object.keys(env).filter((k) => /^path$/i.test(k)))).toBeUndefined();
        expect(JSON.parse(result.stdout)).toEqual([dir, "ok"]);
      }
    },
  );

  // The cases below pin what a generated round trip cannot tell apart
  // (process-batch-files.test.ts): which of several candidates the lookup
  // takes, which interpreter is started, and that a refusal comes before the
  // quoting rather than leaning on cross-spawn's own throw.

  /** A batch file `name` in `dir` that says which one it is. */
  function identified(dir: string, name: string): void {
    writeFileSync(join(dir, name), `@echo ${basename(dir)}\\${name}\r\n`);
  }

  it.runIf(process.platform === "win32")(
    "takes PATH entries in order and PATHEXT in order within each, as cmd.exe does",
    async () => {
      const root = scratch();
      const [first, second] = [join(root, "first"), join(root, "second")];
      mkdirSync(first);
      mkdirSync(second);
      identified(first, "hn-id.bat");
      identified(second, "hn-id.cmd");
      identified(second, "hn-id.bat");
      const run = async (path: string, pathext: string) =>
        (await runProcess("hn-id", [], { env: { ...process.env, PATH: path, PATHEXT: pathext } })).stdout.trim();
      // Directory first: the .bat in the first entry beats a .cmd PATHEXT prefers.
      expect(await run(`${first}${delimiter}${second}`, ".CMD;.BAT")).toBe("first\\hn-id.bat");
      // Within one directory, PATHEXT's order, either way round.
      expect(await run(second, ".CMD;.BAT")).toBe("second\\hn-id.cmd");
      expect(await run(second, ".BAT;.CMD")).toBe("second\\hn-id.bat");
      // An extension PATHEXT leaves out is not tried.
      const result = await runProcess("hn-id", [], { env: { ...process.env, PATH: first, PATHEXT: ".CMD" } });
      expect(result.failure?.kind).toBe("spawn");
    },
  );

  it.runIf(process.platform === "win32")(
    "starts the caller's ComSpec when it is a file, and the system's cmd.exe in place of a directory",
    async () => {
      const dir = scratch();
      writeFileSync(join(dir, "ok.cmd"), "@echo ran\r\n");
      const systemRoot = process.env["SystemRoot"] ?? "C:\\Windows";
      const spelled = join(systemRoot, "SYSTEM32", "CMD.EXE");
      for (const [comspec, expected] of [
        [spelled, spelled],
        [dir, join(systemRoot, "System32", "cmd.exe")],
      ] as const) {
        killer.started.length = 0;
        const result = await runProcess(join(dir, "ok.cmd"), [], { env: { ...process.env, ComSpec: comspec } });
        expect(result.stdout.trim(), comspec).toBe("ran");
        expect(killer.started, comspec).toEqual([expected]);
      }
    },
  );

  it.runIf(process.platform === "win32")(
    "refuses a line break in a batch file's path or arguments before it quotes anything",
    async () => {
      const dir = scratch();
      writeFileSync(join(dir, "mark.cmd"), `@echo ran>"%~dp0ran"\r\n`);
      vi.mocked(batchCommand).mockClear();
      vi.mocked(batchArgument).mockClear();
      killer.started.length = 0;
      for (const [command, args, said] of [
        [join(dir, "mark.cmd"), ["ok", "a\nb"], "argument 2 holds a line break"],
        [join(dir, "mark.cmd"), ["a\rb"], "argument 1 holds a line break"],
        [`${dir}\\x\n.cmd`, [], "cannot hold a double quote or a line break"],
        [`${dir}\\x\r.cmd`, [], "cannot hold a double quote or a line break"],
      ] as const) {
        const result = await runProcess(command, args);
        expect(result.failure?.kind, JSON.stringify(command)).toBe("spawn");
        expect(result.failure?.message).toContain(said);
      }
      expect(batchCommand).not.toHaveBeenCalled();
      expect(batchArgument).not.toHaveBeenCalled();
      expect(killer.started).toEqual([]);
      expect(existsSync(join(dir, "ran"))).toBe(false);
    },
  );

  it("passes a line break to a program that is not a batch file", async () => {
    // Only cmd.exe cannot carry one; a native program gets it as given.
    const args = ["a\nb", "c\r\nd", "e\rf"];
    const result = await runProcess(node, ["-e", "console.log(JSON.stringify(process.argv.slice(1)))", "--", ...args]);
    expect(result.failure).toBeUndefined();
    expect(JSON.parse(result.stdout)).toEqual(args);
  });

  it.runIf(process.platform === "win32")(
    "fails closed for a batch file named with trailing dots or spaces, which only cmd.exe would run",
    async () => {
      // Windows drops them, so `x.cmd.` is x.cmd to cmd.exe; it is not a
      // batch file name to runProcess, and Node refuses it.
      const dir = scratch();
      writeFileSync(join(dir, "mark.cmd"), `@echo ran>"%~dp0ran"\r\n`);
      for (const name of ["mark.cmd.", "mark.cmd ", "mark.cmd. ."]) {
        const result = await runProcess(join(dir, name), ["ok"]);
        expect(result.failure?.kind, JSON.stringify(name)).toBe("spawn");
      }
      expect(existsSync(join(dir, "ran"))).toBe(false);
    },
  );

  it.runIf(process.platform === "win32")(
    "runs a batch file in the directory current at the call, whatever the process changes after",
    async () => {
      // The quoting is loaded before the child starts: the lookup and the
      // child must still share the directory the call was made in.
      const [first, second] = [scratch(), scratch()];
      writeFileSync(join(first, "where.cmd"), "@echo %CD%\r\n");
      const before = process.cwd();
      process.chdir(first);
      try {
        const pending = runProcess("where.cmd", [], { env: { ...process.env, PATH: "." } });
        process.chdir(second);
        const result = await pending;
        expect(result.failure).toBeUndefined();
        expect(result.stdout.trim().toLowerCase()).toBe(first.toLowerCase());
      } finally {
        process.chdir(before);
      }
    },
  );

  it.runIf(process.platform === "win32")(
    "runs the arguments it was given, whatever the caller changes after",
    async () => {
      // The quoting is loaded on first use; what is checked must be what runs.
      const dir = scratch();
      const shim = echoShim(dir);
      const args = ["one", "two"];
      const options = { env: withPath(dir) };
      const pending = runProcess(shim, args, options);
      args[0] = "a\nchanged";
      args.push("added");
      options.env = { PATH: "" };
      const result = await pending;
      expect(result.failure).toBeUndefined();
      expect(JSON.parse(result.stdout)).toEqual(["one", "two"]);
    },
  );
});
