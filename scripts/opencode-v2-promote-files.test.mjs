// .capture/opencode-v2/promote-files.mjs: the approval and prompt-context
// promotions write all of their files or none, under a lock, each by rename,
// and never replace another record. No harness runs here.
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const written = [];
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    writeFile: async (path, ...rest) => {
      written.push(String(path));
      return actual.writeFile(path, ...rest);
    },
  };
});

const { PROMOTE_LOCK, promoteFiles } = await import("../.capture/opencode-v2/promote-files.mjs");

let directory;
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "hkn-promote-"));
  written.length = 0;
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

  it("refuses a file outside its folder before taking the lock", async () => {
    await expect(promoteFiles(directory, [["../escaped.json", "x\n"]])).rejects.toThrow(/must stay inside/);
    await expect(promoteFiles(directory, [["approval/../../escaped.json", "x\n"]])).rejects.toThrow(/must stay inside/);
    expect(await tree()).toEqual([]);
  });
});
