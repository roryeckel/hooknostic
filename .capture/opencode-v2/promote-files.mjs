// Writes one promotion's fixture files, all or none of them. Used by the
// `approval` and `prompt-context` modes of promote-audits.mjs.
//
// - Under a lock: `.promote.lock` in the destination folder, created
//   exclusively, so two promotions into one folder cannot interleave. A lock
//   left by a promotion that crashed names itself in the error.
// - Never dropping a record: every file is checked before any is written. A
//   file that exists with other content stops the promotion, and nothing is
//   written. The same content again is not a change.
// - Atomically: each file is written beside its target and renamed over it,
//   so a reader never sees half a fixture.
import { mkdir, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, normalize, sep } from "node:path";

export const PROMOTE_LOCK = ".promote.lock";

/**
 * @param {string} directory the destination folder.
 * @param {[string, string][]} files each file's path relative to `directory` (forward slashes) and its text.
 */
export async function promoteFiles(directory, files) {
  for (const [name] of files) {
    const relative = normalize(name);
    if (isAbsolute(name) || relative === ".." || relative.startsWith(`..${sep}`) || relative.split(sep).includes(".."))
      throw new Error(`${name}: a promoted file must stay inside ${directory}`);
  }
  await mkdir(directory, { recursive: true });
  const lock = join(directory, PROMOTE_LOCK);
  let held;
  try {
    held = await open(lock, "wx");
  } catch (error) {
    if (error?.code === "EEXIST")
      throw new Error(`another promotion holds ${lock}; if none is running, remove it and promote again`);
    throw error;
  }
  try {
    for (const [name, text] of files) {
      const existing = await readFile(join(directory, name), "utf8").catch((error) =>
        error?.code === "ENOENT" ? undefined : Promise.reject(error),
      );
      if (existing !== undefined && existing !== text)
        throw new Error(`${name} already holds another record; promote it under another name, or remove it first`);
    }
    for (const [name, text] of files) {
      const target = join(directory, name);
      await mkdir(dirname(target), { recursive: true });
      const temporary = `${target}.${process.pid}.tmp`;
      await writeFile(temporary, text, { flag: "wx" });
      try {
        await rename(temporary, target);
      } catch (error) {
        await rm(temporary, { force: true });
        throw error;
      }
    }
  } finally {
    await held.close();
    await rm(lock, { force: true });
  }
}
