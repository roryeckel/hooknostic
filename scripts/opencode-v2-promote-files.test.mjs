// .capture/opencode-v2/promote-files.mjs: the approval and prompt-context
// promotions write all of their files or none, under a lock, each by rename,
// and never replace another record. No harness runs here.
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const written = [];
/**
 * The call, counted from 1, at which staging or rename fails; none by default.
 * Staging is an exclusive create of a `.tmp` file, by writeFile with flag
 * "wx" or by open(path, "wx"); a failing one fails after the file exists, as
 * a full disk or an interrupted write does.
 */
const failAt = { stage: 0, rename: 0 };
const calls = { stage: 0, rename: 0 };
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal();
  const failure = (name) => Object.assign(new Error(`${name} failed (test)`), { code: "EIO" });
  const stages = (path, flag) => flag === "wx" && String(path).endsWith(".tmp");
  const stage = (path) => {
    calls.stage += 1;
    written.push(String(path));
    return calls.stage === failAt.stage;
  };
  return {
    ...actual,
    writeFile: async (path, data, options) => {
      if (stages(path, options?.flag) && stage(path)) {
        await actual.writeFile(path, "", { flag: "wx" });
        throw failure("staging write");
      }
      return actual.writeFile(path, data, options);
    },
    open: async (path, flags, ...rest) => {
      const handle = await actual.open(path, flags, ...rest);
      if (!stages(path, flags) || !stage(path)) return handle;
      return {
        writeFile: async () => {
          throw failure("staging write");
        },
        close: () => handle.close(),
      };
    },
    rename: async (...args) => {
      calls.rename += 1;
      if (calls.rename === failAt.rename) throw failure("rename");
      return actual.rename(...args);
    },
  };
});

const { PROMOTE_LOCK, promoteFiles } = await import("../.capture/opencode-v2/promote-files.mjs");

let directory;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "hkn-promote-"));
  written.length = 0;
  failAt.stage = failAt.rename = 0;
  calls.stage = calls.rename = 0;
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

/** Every file under `directory`, relative, with forward slashes. */
const tree = async () =>
  (await readdir(directory, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) =>
      join(entry.parentPath, entry.name)
        .slice(directory.length + 1)
        .replaceAll("\\", "/"),
    )
    .sort();

describe("promoteFiles", () => {
  it("writes every file, into its subfolder, and leaves no lock or temporary file", async () => {
    await promoteFiles(directory, [
      ["approval/evaluate-2.0.29.json", "evaluate\n"],
      ["approval/asked-2.0.29.json", "asked\n"],
    ]);
    expect(await tree()).toEqual(["approval/asked-2.0.29.json", "approval/evaluate-2.0.29.json"]);
    expect(await readFile(join(directory, "approval/evaluate-2.0.29.json"), "utf8")).toBe("evaluate\n");
  });

  it("writes each file beside its target and renames it over, never into the target itself", async () => {
    await promoteFiles(directory, [["approval/asked-2.0.29.json", "asked\n"]]);
    const target = join(directory, "approval", "asked-2.0.29.json");
    expect(written.length).toBe(1);
    expect(written[0]).not.toBe(target);
    expect(written[0].startsWith(join(directory, "approval"))).toBe(true);
  });

  it("refuses to replace another record, and then writes none of the promotion's files", async () => {
    await mkdir(join(directory, "instructions"));
    await writeFile(join(directory, "instructions/prompt-context-2.2.0.json"), "earlier\n");
    await expect(
      promoteFiles(directory, [
        ["instructions/updated-2.2.0.json", "updated\n"],
        ["instructions/prompt-context-2.2.0.json", "later\n"],
      ]),
    ).rejects.toThrow(/already holds another record/);
    expect(await readFile(join(directory, "instructions/prompt-context-2.2.0.json"), "utf8")).toBe("earlier\n");
    expect(existsSync(join(directory, "instructions/updated-2.2.0.json"))).toBe(false);
    expect(existsSync(join(directory, PROMOTE_LOCK))).toBe(false);
  });

  it("accepts the same record again", async () => {
    const files = [["approval/asked-2.4.6.json", "asked\n"]];
    await promoteFiles(directory, files);
    await promoteFiles(directory, files);
    expect(await tree()).toEqual(["approval/asked-2.4.6.json"]);
  });

  it("writes nothing while another promotion holds the lock, and leaves that lock", async () => {
    await writeFile(join(directory, PROMOTE_LOCK), "");
    await expect(promoteFiles(directory, [["approval/asked-2.4.6.json", "asked\n"]])).rejects.toThrow(
      /another promotion holds/,
    );
    expect(await tree()).toEqual([PROMOTE_LOCK]);
  });

  it("publishes nothing when the second rename fails, and leaves a file that was there before", async () => {
    await mkdir(join(directory, "approval"));
    const before = join(directory, "approval/evaluate-2.4.6.json");
    await writeFile(before, "evaluate\n");
    const { mtimeMs } = await stat(before);
    failAt.rename = 2;
    await expect(
      promoteFiles(directory, [
        ["instructions/updated-2.4.6.json", "updated\n"],
        ["instructions/prompt-context-2.4.6.json", "context\n"],
        ["approval/evaluate-2.4.6.json", "evaluate\n"],
      ]),
    ).rejects.toThrow(/rename failed/);
    expect(await tree()).toEqual(["approval/evaluate-2.4.6.json"]);
    expect(await readFile(before, "utf8")).toBe("evaluate\n");
    expect((await stat(before)).mtimeMs, "the earlier file was not rewritten").toBe(mtimeMs);
    expect(existsSync(join(directory, "instructions")), "the folder it made, empty again").toBe(false);
  });

  it("publishes nothing when staging fails, and leaves nothing staged", async () => {
    failAt.stage = 2;
    await expect(
      promoteFiles(directory, [
        ["approval/evaluate-2.0.29.json", "evaluate\n"],
        ["approval/asked-2.0.29.json", "asked\n"],
      ]),
    ).rejects.toThrow(/staging write failed/);
    expect(await tree()).toEqual([]);
    expect(calls.rename, "nothing renamed before every file was staged").toBe(0);
  });

  it("leaves no .tmp when a staging write fails after the file was created", async () => {
    failAt.stage = 1;
    await expect(promoteFiles(directory, [["approval/asked-2.4.6.json", "asked\n"]])).rejects.toThrow(
      /staging write failed/,
    );
    expect(written, "the staged file was created").toHaveLength(1);
    expect(existsSync(written[0]), "and removed").toBe(false);
    expect(await tree()).toEqual([]);
  });

  it("refuses a file outside its folder before taking the lock", async () => {
    await expect(promoteFiles(directory, [["../escaped.json", "x\n"]])).rejects.toThrow(/must stay inside/);
    await expect(promoteFiles(directory, [["approval/../../escaped.json", "x\n"]])).rejects.toThrow(/must stay inside/);
    expect(await tree()).toEqual([]);
  });
});
