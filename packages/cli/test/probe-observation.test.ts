import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { probeDriveRecorder, probeReport, readProbeObservation, withRootsNamed } from "./probe-observation.js";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function probeDir(): Promise<{ dir: string; tracePath: string }> {
  const dir = await mkdtemp(join(tmpdir(), "hooknostic-probe-report-"));
  dirs.push(dir);
  return { dir, tracePath: join(dir, "hook-trace.jsonl") };
}

/** Folds slashes, JSON's doubled backslashes and case, so no spelling of a root hides. */
const fold = (text: string) => text.replaceAll("\\\\", "/").replaceAll("\\", "/").toLowerCase();
/** The thrown report of a read that must fail. */
function failure(read: () => unknown): string {
  try {
    read();
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error("the read did not fail");
}
/** A synthetic account name; no real account's. */
const USER = "someone";
/** The report's budget, as a literal: what a report may never exceed. */
const BUDGET = 10_000;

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
    const { dir, tracePath } = await probeDir();
    await writeFile(join(dir, "interpreter.cjs"), "");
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
              {
                role: "tool",
                tool_call_id: "call_1",
                content: [{ type: "text", text: `exit 1 in ${dir}\n\nCommand exited with code 1` }],
              },
            ],
          },
        ],
        errors: [],
      },
    });
    const message = failure(() =>
      readProbeObservation({
        dir,
        file: "interpreter.json",
        probe: "interpreter.cjs",
        tracePath,
        drive: recorder.drive,
      }),
    );
    expect(message).toContain('"reason": "ENOENT"');
    expect(message).toContain('"probe": "present"');
    expect(message).toContain('"exit": 0');
    expect(message).toContain('"lastResultExitCode": 1');
    // Named before the cut: 5000 + "done in <dir>" is 5013 characters, 1200 kept.
    expect(message).toContain("[3813 earlier characters]");
    expect(message).toContain('"call": "powershell"');
    expect(message).toContain("exit 1 in <dir>");
    expect(message).toContain('"event": "tool.after"');
    expect(message).toContain("Access denied at <dir>");
    expect(message).toContain("an entry that is not JSON");
    expect(fold(message).includes(fold(dir)), "the probe's folder").toBe(false);
  });

  it("names the home folder, and says what the drive never recorded", async () => {
    const { dir, tracePath } = await probeDir();
    const home = join(tmpdir(), "hooknostic-probe-synthetic-home");
    const report = probeReport({
      dir,
      file: "interpreter.json",
      probe: "interpreter.cjs",
      tracePath,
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

  it("names a sibling temp path, an 8.3 alias, the bare account name, doubled backslashes and a listing entry, in every field", async () => {
    const { dir, tracePath } = await probeDir();
    // A lane's TEMP is the probe folder's parent: another file there is a sibling.
    const sibling = join(tmpdir(), "hkn-other-run", "pi-powershell-1234.log");
    const alias = "C:\\Users\\SOMEON~1\\AppData\\Local\\Temp";
    await writeFile(join(dir, `${USER}-notes.txt`), "");
    await writeFile(
      tracePath,
      JSON.stringify({
        event: "tool.after",
        toolNativeName: "powershell",
        shellCwd: `${alias}\\x`,
        output: `by ${USER}`,
      }) + "\n",
    );
    const report = probeReport({
      dir,
      file: "interpreter.json",
      probe: "interpreter.cjs",
      tracePath,
      reason: "ENOENT",
      names: [USER],
      platform: "win32",
      drive: {
        run: { code: 0, stdout: `running as ${USER}\nlog at ${sibling}`, stderr: `cache in ${alias}\\pi` },
        requests: [
          {
            messages: [
              {
                role: "assistant",
                tool_calls: [
                  { id: `call-${USER}`, function: { name: "powershell", arguments: JSON.stringify({ log: sibling }) } },
                ],
              },
              { role: "tool", tool_call_id: `call-${USER}`, content: `wrote ${sibling}` },
            ],
          },
        ],
        serverErrors: [`could not read ${sibling}`],
      },
    });
    const folded = fold(report);
    expect.soft(folded.includes(USER), "the bare account name").toBe(false);
    expect.soft(folded.includes("someon~1"), "the 8.3 alias").toBe(false);
    expect.soft(folded.includes(fold(tmpdir())), "the temp folder").toBe(false);
    expect.soft(folded.includes(fold(dir)), "the probe's folder").toBe(false);
    expect.soft(report).toContain("<tmp>");
    expect.soft(report).toContain("<short>");
    expect.soft(report).toContain("<user>-notes.txt");
    expect.soft(report).toContain("running as <user>");
    expect.soft(report).toContain("call-<user>");
    expect.soft(report).toContain("could not read <tmp>");
  });

  it("names file URLs, dotted 8.3 aliases and an account in angle brackets, for an account name with a space", async () => {
    const { dir, tracePath } = await probeDir();
    // Synthetic folders and account: no real path or account of anyone.
    const home = "C:\\Users\\Example Person";
    const temp = "C:\\Temp\\Lane Run";
    const repoUrl = new URL("../../..", import.meta.url).href;
    const stdout = [
      "at file:///C:/Users/Example%20Person/pi/index.js:10:5",
      "at file:///c:/users/example%20person/pi/other.js:1:1",
      "log file:///C:/Temp/Lane%20Run/other.log",
      `probe ${pathToFileURL(join(dir, "interpreter.cjs")).href}`,
      `bundle ${repoUrl}packages/cli/dist/shims/pi.mjs`,
      "cache C:\\Users\\EXAMPL~1.PER\\AppData",
      "signed by <Example Person>",
      "running as Example Person now",
    ].join("\n");
    const report = probeReport({
      dir,
      file: "interpreter.json",
      probe: "interpreter.cjs",
      tracePath,
      reason: "ENOENT",
      home,
      temp,
      names: ["Example Person"],
      platform: "win32",
      drive: { run: { code: 0, stdout, stderr: "" } },
    });
    const folded = fold(report);
    expect.soft(folded.includes("example person"), "the account name").toBe(false);
    expect.soft(folded.includes("example%20person"), "the encoded account name").toBe(false);
    expect.soft(folded.includes("exampl~1"), "the dotted 8.3 alias").toBe(false);
    expect.soft(folded.includes("lane%20run"), "the encoded temp folder").toBe(false);
    expect.soft(folded.includes(fold(fileURLToPath(repoUrl)).replace(/\/$/, "")), "the checkout").toBe(false);
    expect.soft(folded.includes(fold(dir)), "the probe's folder").toBe(false);
    expect.soft(report).toContain("file:///<home>/pi/index.js:10:5");
    expect.soft(report).toContain("file:///<tmp>/other.log");
    expect.soft(report).toContain("<dir>/interpreter.cjs");
    expect.soft(report).toContain("<repo>/packages/cli/dist/shims/pi.mjs");
    expect.soft(report).toContain("cache C:\\\\Users\\\\<short>\\\\AppData");
    expect.soft(report).toContain("signed by <<user>>");
    expect.soft(report).toContain("running as <user> now");
  });

  it("stays within its budget with huge inputs, keeping the reason and counts and saying what went", async () => {
    const { dir, tracePath } = await probeDir();
    await Promise.all(Array.from({ length: 60 }, (_, i) => writeFile(join(dir, `entry-${i}.txt`), "")));
    await writeFile(
      tracePath,
      Array.from({ length: 500 }, (_, i) =>
        JSON.stringify({ event: `event-${i % 30}`, toolNativeName: "t".repeat(500), output: "o".repeat(5000) }),
      ).join("\n"),
    );
    const report = probeReport({
      dir,
      file: "interpreter.json",
      probe: "interpreter.cjs",
      tracePath,
      reason: "ENOENT",
      drive: {
        run: { code: 0, stdout: "s".repeat(1_000_000), stderr: "e".repeat(1_000_000) },
        requests: [
          {
            messages: Array.from({ length: 200 }, (_, i) => ({
              role: "assistant",
              tool_calls: [{ id: "i".repeat(1000), function: { name: `tool-${i}`, arguments: "a".repeat(5000) } }],
            })),
          },
        ],
        serverErrors: Array.from({ length: 256 }, () => "r".repeat(2000)),
      },
    });
    expect(report.length).toBeLessThanOrEqual(BUDGET);
    expect(report).toContain('"reason": "ENOENT"');
    expect(report).toContain('"serverErrors": 256');
    expect(report).toContain('"toolCalls": 200');
    expect(report).toMatch(/omitted for size|more server errors/);
    // An omitted list gives its count before capping, not the capped list's.
    expect(report).toContain("omitted for size (500 trace entries)");
    expect(report).toContain("omitted for size (200 tool calls and results)");
    // A call id is capped like any name.
    expect(report).not.toContain("i".repeat(200));
  });

  it("reports the failure when the model evidence holds null or garbage entries", async () => {
    const { dir, tracePath } = await probeDir();
    const drive = {
      run: { code: 0, stdout: "", stderr: "" },
      requests: [
        null,
        42,
        {
          messages: [
            null,
            "garbage",
            { role: "assistant", tool_calls: [null, 7, "x", { function: null }, { id: 5, function: { name: 9 } }] },
            { role: "assistant", tool_calls: "not a list" },
            { role: "tool", tool_call_id: null, content: { weird: true } },
          ],
        },
      ],
      serverErrors: [null, 3] as unknown as string[],
    };
    const message = failure(() =>
      readProbeObservation({ dir, file: "interpreter.json", probe: "interpreter.cjs", tracePath, drive }),
    );
    expect(message).toContain('"reason": "ENOENT"');
    expect(message).toContain("malformed");
  });

  it("still gives the reason when a section, or the whole report, cannot be rendered", async () => {
    const { dir, tracePath } = await probeDir();
    const throwing = {
      get messages(): unknown[] {
        throw new TypeError("boom");
      },
    };
    const sectionMessage = failure(() =>
      readProbeObservation({
        dir,
        file: "interpreter.json",
        probe: "interpreter.cjs",
        tracePath,
        drive: { requests: [throwing] },
      }),
    );
    expect(sectionMessage).toContain('"reason": "ENOENT"');
    expect(sectionMessage).toContain("unavailable (TypeError");
    const drive = {
      get run(): never {
        throw new TypeError("boom");
      },
    };
    const reportMessage = failure(() =>
      readProbeObservation({ dir, file: "interpreter.json", probe: "interpreter.cjs", tracePath, drive }),
    );
    expect(reportMessage).toContain('"reason":"ENOENT"');
    expect(reportMessage).toContain("unavailable (TypeError while rendering the report)");
  });
});
