// Writes one promotion's fixture files, all or none of them. Used by the
// `approval` and `prompt-context` modes of promote-audits.mjs.
//
// - Under a lock: `.promote.lock` in the destination folder, created
//   exclusively, so two promotions into one folder cannot interleave. A lock
//   left by a promotion that crashed names itself in the error.
// - Never dropping a record: every file is checked before any is written. A
//   file that exists with other content stops the promotion, and nothing is
//   written. One that exists with the same content is left alone.
// - All or none: every new file is staged beside its target first, and only
//   then is each renamed over its target. A failure while staging removes what
//   was staged and publishes nothing. A failure while publishing removes the
//   files this promotion published and what it staged, and the folders it made
//   that are empty again. A file that existed before is never touched.
import { lstat, mkdir, open, readFile, rename, rm, rmdir } from "node:fs/promises";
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
    const fresh = [];
    for (const [name, text] of files) {
      const existing = await readFile(join(directory, name), "utf8").catch((error) =>
        error?.code === "ENOENT" ? undefined : Promise.reject(error),
      );
      if (existing !== undefined && existing !== text)
        throw new Error(`${name} already holds another record; promote it under another name, or remove it first`);
      if (existing === undefined) fresh.push({ target: join(directory, name), text });
    }
    await publish(fresh);
  } finally {
    await held.close();
    await rm(lock, { force: true });
  }
}

/** Stages every file, then renames each over its target; on failure, undoes this run's work. */
async function publish(files) {
  const made = [];
  const staged = [];
  const published = [];
  const undo = async () => {
    for (const path of [...published, ...staged]) await rm(path, { force: true });
    // Deepest first; a folder something else has since put a file in stays.
    for (const folder of made.reverse()) await rmdir(folder).catch(() => {});
  };
  try {
    for (const file of files) {
      made.push(...(await missingFolders(dirname(file.target))));
      await mkdir(dirname(file.target), { recursive: true });
      file.temporary = `${file.target}.${process.pid}.tmp`;
      // Ours from the moment the exclusive open creates it, before a byte is
      // written: a write or close that fails afterwards still leaves it to undo.
      const handle = await open(file.temporary, "wx");
      staged.push(file.temporary);
      try {
        await handle.writeFile(file.text);
      } finally {
        await handle.close();
      }
    }
    for (const file of files) {
      await rename(file.temporary, file.target);
      staged.splice(staged.indexOf(file.temporary), 1);
      published.push(file.target);
    }
  } catch (error) {
    await undo();
    throw error;
  }
}

/** The folders between `folder` and its nearest existing ancestor, outermost first. */
async function missingFolders(folder) {
  const missing = [];
  for (let current = folder; ; current = dirname(current)) {
    try {
      await lstat(current);
      return missing;
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
      missing.unshift(current);
      if (dirname(current) === current) return missing;
    }
  }
}
