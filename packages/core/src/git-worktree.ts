import { lstat, readFile, realpath, stat } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";

// Git writes these files; anything larger is not one.
const MAX_GIT_METADATA_FILE_BYTES = 64 * 1024;

export interface LinkedWorktree {
  /** Top of the linked worktree that contains the inspected directory. */
  checkout: string;
  /** The main checkout that owns the worktree's common git directory. */
  rootCheckout: string;
}

async function metadataFile(path: string): Promise<string | undefined> {
  try {
    const stats = await lstat(path);
    if (!stats.isFile() || stats.size > MAX_GIT_METADATA_FILE_BYTES) return undefined;
    return (await readFile(path, "utf8")).trim();
  } catch {
    return undefined;
  }
}

async function gitdirTarget(dotGit: string): Promise<string | undefined> {
  const contents = await metadataFile(dotGit);
  const target = contents?.startsWith("gitdir:") ? contents.slice("gitdir:".length).trim() : "";
  return target === "" ? undefined : resolve(dirname(dotGit), target);
}

async function canonical(path: string): Promise<string | undefined> {
  try {
    return await realpath(path);
  } catch {
    return undefined;
  }
}

/**
 * The root checkout a harness resolves `dir` to when `dir` is inside a linked
 * git worktree, or `undefined` for a regular checkout, no repository, or any
 * layout that does not verify.
 *
 * Mirrors codex-rs `resolve_root_git_project_for_trust`
 * (`git-utils/src/trust.rs`) step for step, because what
 * matters is exactly when Codex redirects, not what `git` would call a
 * worktree: it reads files and never runs `git`, and it declines bare
 * repositories and unverifiable metadata. Every failure here returns
 * `undefined`, so a warning built on it errs towards silence.
 *
 * One divergence is left in place: Codex carries paths as URIs, and a POSIX
 * path shaped like a drive (`/C:/repo`) becomes an opaque URI it cannot walk
 * up from, so Codex never redirects there. This follows plain paths and would
 * warn. Source-derived and not worth mirroring for such a layout.
 *
 * Origin: openai/codex `codex-rs/git-utils/src/trust.rs`,
 * `resolve_root_git_project_for_trust`, with the `find_up.rs` it walks up
 * with, translated from Rust, as reviewed at rust-v0.179.0 (commit def35dcf1e9d26e96d542cbe87d9db15d088cb6b).
 * From 0.179.0 Codex routes its native lookup through a private
 * `resolve_root` it shares with a new URI variant; the native steps, which
 * Codex's config loader calls, are the same as at 0.156.1. Apache-2.0,
 * Copyright 2025 OpenAI; Codex's NOTICE is reproduced in this package's
 * NOTICE, which the CLI's bundled notices carry. Translated because Codex
 * publishes no package this could use (ADR-0050). Renovate moves the release
 * above; the dependency-policy job fails until the files it names are
 * reviewed again (scripts/translated-origins.json).
 */
export async function linkedWorktree(dir: string): Promise<LinkedWorktree | undefined> {
  // The nearest `.git`, skipping a `.git` directory without HEAD (not a
  // repository). Codex's directory tests follow symlinks, so `stat` here; only
  // its metadata-file reads refuse them, which `metadataFile` mirrors.
  let checkout: string | undefined;
  for (let base = resolve(dir); ;) {
    try {
      const dotGit = join(base, ".git");
      if (!(await stat(dotGit)).isDirectory()) {
        checkout = base;
        break;
      }
      await stat(join(dotGit, "HEAD"));
      checkout = base;
      break;
    } catch {
      // No usable `.git` here; keep walking up.
    }
    const parent = dirname(base);
    if (parent === base) return undefined;
    base = parent;
  }
  // A `.git` directory is a regular checkout; a symlinked `.git` file is refused.
  try {
    if (!(await lstat(join(checkout, ".git"))).isFile()) return undefined;
  } catch {
    return undefined;
  }

  const gitDir = await gitdirTarget(join(checkout, ".git"));
  if (gitDir === undefined) return undefined;
  try {
    const stats = await lstat(gitDir);
    if (!stats.isDirectory()) return undefined;
  } catch {
    return undefined;
  }
  const canonicalGitDir = await canonical(gitDir);
  if (canonicalGitDir === undefined || basename(dirname(canonicalGitDir)) !== "worktrees") return undefined;
  const commonDir = dirname(dirname(canonicalGitDir));

  // The worktree's own metadata must point back at this checkout and at the
  // same common directory, so an unrelated `.git` file cannot borrow a root.
  const registeredDotGit = await metadataFile(join(canonicalGitDir, "gitdir"));
  if (!registeredDotGit) return undefined;
  const registered = resolve(canonicalGitDir, registeredDotGit);
  if (basename(registered) !== ".git") return undefined;
  const commondir = await metadataFile(join(canonicalGitDir, "commondir"));
  if (!commondir) return undefined;
  const [registeredCheckout, actualCheckout, linkedCommonDir] = await Promise.all([
    canonical(dirname(registered)),
    canonical(checkout),
    canonical(resolve(canonicalGitDir, commondir)),
  ]);
  if (registeredCheckout === undefined || registeredCheckout !== actualCheckout || linkedCommonDir !== commonDir)
    return undefined;

  // The main checkout must own the common directory; a bare repository's
  // parent does not, and neither does a stray directory beside it.
  const rootCheckout = dirname(dirname(dirname(gitDir)));
  const mainDotGit = join(rootCheckout, ".git");
  let mainGitDir: string | undefined;
  try {
    mainGitDir = (await stat(mainDotGit)).isDirectory() ? mainDotGit : await gitdirTarget(mainDotGit);
  } catch {
    return undefined;
  }
  if (mainGitDir === undefined || (await canonical(mainGitDir)) !== commonDir) return undefined;
  return { checkout, rootCheckout };
}
