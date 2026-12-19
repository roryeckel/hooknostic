// The case root's containment rule for OpenCode v2's drive (drive.mjs). The
// same rule, with the same name, as the plugin-route modes' in #355
// (.capture/opencode-v2/isolation.mjs there): one rule for one folder.
//
// Plain JavaScript with no side effects on import.
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";

import { canonicalPath } from "../codex-model-request/runner.mjs";

/**
 * Throws if anything under `root` is a link (a symbolic link or, on Windows, a
 * junction) whose real location is outside `root`, or one that does not
 * resolve. A case root can hold what an earlier run, or anyone, left there:
 * `project/.opencode/plugins` or `captured` planted as a junction would take
 * the drive's writes, or the tee's, elsewhere. The drive calls this before it
 * writes into the root and again before every phase that starts a child.
 * Links are not followed; every real folder is.
 *
 * Also throws for a regular file with more than one hard link. Every write
 * the drive makes into the root goes to its name in place (writeFile,
 * appendFile, copyFile, the diagnostics, the tee), so a file in the root that
 * is also named outside it would be truncated or appended to wherever its
 * other name is. Refusing every such file in the root, not only those the
 * drive names today, covers what OpenCode and the tee write as well. A reused
 * root stays usable, so a caller can still place files in it.
 *
 * @param {string} root
 */
export function assertNoOutwardLinks(root) {
  const base = canonicalPath(root);
  const visit = (folder) => {
    for (const name of readdirSync(folder)) {
      const path = join(folder, name);
      const stat = lstatSync(path);
      if (stat.isSymbolicLink()) {
        let target;
        try {
          target = realpathSync.native(path);
        } catch {
          throw new Error(`${path} is a link that does not resolve; the case root must hold none`);
        }
        const rest = relative(base, target);
        if (rest === "" || rest.startsWith("..") || isAbsolute(rest))
          throw new Error(`${path} is a link to ${target}, outside the case root ${root}`);
      } else if (stat.isDirectory()) visit(path);
      else if (stat.isFile() && stat.nlink > 1)
        throw new Error(`${path} has ${stat.nlink} hard links; a file in the case root may have no other name`);
    }
  };
  visit(base);
}
