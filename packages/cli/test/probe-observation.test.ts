import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { probeDriveRecorder, probeReport, readProbeObservation, withRootsNamed } from "./probe-observation.js";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/** Folds slashes, JSON's doubled backslashes and case, so no spelling of a root hides. */
const fold = (text: string) => text.replaceAll("\\\\", "/").replaceAll("\\", "/").toLowerCase();

describe("a probe observation's failure report", () => {
  it("names a root in either slash direction, doubled backslashes, and any case under Windows rules", () => {
    // Synthetic roots: no real path of any account.
    const roots = [
      ["C:\\Temp\\hkn-probe-x", "<dir>"],
      ["C:\\Users\\someone", "<home>"],
    ] as const;
    const text = '{"cwd":"c:\\\\TEMP\\\\hkn-probe-x","from":"C:/Users/Someone/AppData/npm/pi.cmd"}';
    expect(withRootsNamed(text, roots, "win32")).toBe('{"cwd":"<dir>","from":"<home>/AppData/npm/pi.cmd"}');
    // POSIX keeps case.
    expect(withRootsNamed("/tmp/x/a and /TMP/X/b", [["/tmp/x", "<dir>"]], "linux")).toBe("<dir>/a and /TMP/X/b");
  });

  it("says why the probe wrote no file: exit, output tails, tool exchange and trace, with the folder named", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hooknostic-probe-report-"));
    dirs.push(dir);
    await writeFile(join(dir, "interpreter.cjs"), "");
    const tracePath = join(dir, "hook-trace.jsonl");
    await writeFile(
      tracePath,
      [
        {
          event: "tool.before",
          toolNativeName: "powershell",
          shellDialect: "powershell",
          shellCwd: dir,
          toolInput: { command: "node interpreter.cjs" },
        },
        {
          event: "tool.after",
          toolNativeName: "powershell",
          output: `Error: Access denied at ${join(dir, "interpreter.cjs")}`,
        },
      ]
        .map((entry) => JSON.stringify(entry))
        .join("\n") + "\nnot json\n",
    );
    const recorder = probeDriveRecorder();
    recorder.capture({ code: 0, stdout: `${"x".repeat(5000)}done in ${dir}`, stderr: "a warning" });
    await recorder.verify({
      server: {
        requests: [
          {},
          {
            messages: [
              { role: "user", content: "run it" },
              {
                role: "assistant",
                tool_calls: [
                  {
                    id: "call_1",
                    function: { name: "powershell", arguments: JSON.stringify({ command: "node interpreter.cjs" }) },
                  },
                ],
              },
              { role: "tool", tool_call_id: "call_1", content: [{ type: "text", text: `exit 1 in ${dir}` }] },
            ],
          },
        ],
        errors: [],
      },
    });
    let message = "";
    try {
      readProbeObservation({
        dir,
        file: "interpreter.json",
        probe: "interpreter.cjs",
        tracePath,
        drive: recorder.drive,
      });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain('"reason": "ENOENT"');
    expect(message).toContain('"probe": "present"');
    expect(message).toContain('"exit": 0');
    // Named before the cut: 5000 + "done in <dir>" is 5013 characters, 1500 kept.
    expect(message).toContain("[3513 earlier characters]");
    expect(message).toContain('"call": "powershell"');
    expect(message).toContain('"text": "exit 1 in <dir>"');
    expect(message).toContain('"event": "tool.after"');
    expect(message).toContain("Access denied at <dir>");
    expect(message).toContain("an entry that is not JSON");
    expect(fold(message).includes(fold(dir)), "the probe's folder").toBe(false);
  });

  it("names the home folder, and says what the drive never recorded", async () => {
    const dir = await mkdtemp(join(tmpdir(), "hooknostic-probe-report-"));
    dirs.push(dir);
    const home = join(tmpdir(), "hooknostic-probe-synthetic-home");
    const report = probeReport({
      dir,
      file: "interpreter.json",
      probe: "interpreter.cjs",
      tracePath: join(dir, "hook-trace.jsonl"),
      reason: "ENOENT",
      drive: { run: { code: null, stdout: "", stderr: `at ${join(home, "pi.js")}` } },
      home,
    });
    expect(report).toContain("<home>");
    expect(report).toContain('"probe": "missing"');
    expect(report).toContain("ended by a signal");
    expect(report).toContain("no requests recorded");
    expect(report).toContain("no hook trace (ENOENT)");
    expect(fold(report).includes(fold(home)), "the home folder").toBe(false);
  });
});
