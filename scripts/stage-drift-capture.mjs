#!/usr/bin/env node
// Stages one drift invocation's records where another user can read them:
//
//   node scripts/stage-drift-capture.mjs <manifest> <root> <staging>
//
// harness-watch runs this in a container as the same user the drive ran as
// (the drive's run folders are 0700 and that user's), with <root> the mounted
// /drift. <manifest> is the drive's --capture-manifest; the capture folder it
// names must be strictly inside <root> by real location. <staging> must not
// exist: it is made readable to everyone (0755), and only the capture folder's
// regular files are copied there (0644). Links, folders and anything else in it
// are skipped, and nothing is deleted anywhere.
//
// Exit 0 when staged (possibly zero files: the host decides what counts as
// evidence), 1 when refused (a folder outside <root>, an existing <staging>),
// 3 when there is nothing to stage (no manifest, an empty one, or a capture
// folder the run never made).
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, realpathSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve } from "node:path";

import { readCaptureManifest } from "./drive-capture-session-utils.mjs";
import { isMainModule } from "./is-main-module.mjs";

/**
 * Stages `manifest`'s capture folder into `staging`; returns what it did.
 *
 * @param {string} manifest
 * @param {string} root
 * @param {string} staging
 * @returns {{ status: "staged", files: string[], skipped: number, from: string } | { status: "nothing", reason: string }}
 */
export function stageDriftCapture(manifest, root, staging) {
  const entry = readCaptureManifest(manifest);
  if (entry === undefined) return { status: "nothing", reason: `no capture folder in ${manifest}` };
  if (!existsSync(entry.captured))
    return { status: "nothing", reason: `the capture folder ${entry.captured} was never made` };
  const rest = relative(realpathSync.native(root), realpathSync.native(entry.captured));
  if (rest === "" || rest.startsWith("..") || isAbsolute(rest))
    throw new Error(`${entry.captured} is not inside ${root}`);
  // A plain name directly in <root>, made here by a plain mkdir: an existing one fails.
  if (resolve(staging, "..") !== resolve(root) || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(basename(staging))) {
    throw new Error(`${staging} is not a plainly named folder directly in ${root}`);
  }
  if (existsSync(staging)) throw new Error(`${staging} exists; staging needs a new folder`);
  mkdirSync(staging, { recursive: false });
  chmodSync(staging, 0o755);
  const files = [];
  let skipped = 0;
  for (const name of readdirSync(entry.captured).sort()) {
    const source = join(entry.captured, name);
    if (!lstatSync(source).isFile()) {
      skipped += 1;
      continue;
    }
    copyFileSync(source, join(staging, name));
    chmodSync(join(staging, name), 0o644);
    files.push(name);
  }
  return { status: "staged", files, skipped, from: rest.split("\\").join("/") };
}

if (isMainModule(import.meta.url, process.argv[1])) {
  const [manifest, root, staging] = process.argv.slice(2);
  if (!manifest || !root || !staging) {
    console.error("usage: node scripts/stage-drift-capture.mjs <manifest> <root> <staging>");
    process.exit(2);
  }
  try {
    const result = stageDriftCapture(resolve(manifest), resolve(root), resolve(staging));
    if (result.status === "nothing") {
      console.log(`stage-drift-capture: nothing to stage: ${result.reason}`);
      process.exit(3);
    }
    console.log(
      `stage-drift-capture: staged ${result.files.length} file(s) from ${result.from}` +
        (result.skipped > 0 ? ` (skipped ${result.skipped} entries that are not regular files)` : ""),
    );
  } catch (error) {
    console.error(`stage-drift-capture: ${error.message}`);
    process.exit(1);
  }
}
