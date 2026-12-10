#!/usr/bin/env node
// Which account skills does a Codex `exec` list from a scratch CODEX_HOME, and
// what keeps them out? No model spend: the loopback playback model answers.
//
//   node --experimental-strip-types .capture/harness-playback/codex-account-skills.mjs [codex binary] [--scratch <dir>]
//
// The binary defaults to `codex` on PATH. --scratch names the folder the runs
// go in, as a new folder of their own with one per case inside it; without it
// that folder is made in the temporary folder (.capture/README.md). Every run has a fresh project holding
// one project skill and a scratch CODEX_HOME, and starts from this shell's own
// environment minus credentials; each variant changes only what its name says.
// The account's own ~/.codex is never used: its config.toml can start MCP
// servers. Prints counts and booleans only: no path or skill contents from the
// account leave this process.
//
// Part one: the account's skills, with the home moved or not, and with the
// rules the lane writes into CODEX_HOME/config.toml (writeCodexAccountSkillRules)
// plus 100 more that match nothing. Part two, in scratch directories only: a
// project skill reached through a junction, disabled by a rule naming the path
// it was found by, or its canonical one. Part three, in scratch directories
// only: which skills Codex lists from a tree with skills at depth six and seven
// below the root, a hidden directory, and two targets each linked from deep in
// the tree and from the top, against what codexSkillDocuments predicts. A
// project root is walked as a user root is: links followed, hidden
// directories skipped.
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { homedir, tmpdir, userInfo } from "node:os";
import { join, resolve } from "node:path";

register(new URL("../../scripts/ts-resolve-hook.mjs", import.meta.url));
const {
  codexSkillDocuments,
  runProcess,
  startModelPlayback,
  withOwnSettings,
  withoutCredentials,
  writeCodexAccountSkillRules,
} = await import("../../packages/cli/test/harness-playback.ts");

const args = process.argv.slice(2);
const scratchAt = args.indexOf("--scratch");
if (scratchAt !== -1 && (args[scratchAt + 1] === undefined || args[scratchAt + 1].startsWith("--"))) {
  throw new Error("--scratch needs a folder");
}
// Resolved against this process's working folder (.capture/README.md).
const scratch = scratchAt === -1 ? tmpdir() : resolve(args[scratchAt + 1]);
if (scratchAt !== -1) args.splice(scratchAt, 2);
mkdirSync(scratch, { recursive: true });
const binary = args[0] ?? "codex";
const root = mkdtempSync(join(scratch, "hooknostic-codex-account-skills-"));
const scratchHome = join(root, "home");
mkdirSync(scratchHome);
const skill = (dir, name) => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${name} skill.\n---\nbody\n`);
};
const rule = (path) => `[[skills.config]]\npath = ${JSON.stringify(path)}\nenabled = false\n`;
// Where an account's skills live: the profile the operating system reports,
// and the environment's home.
const accountRoots = [...new Set([userInfo().homedir, homedir()])].flatMap((home) =>
  [".agents", ".codex"].map((name) => join(home, name).replaceAll("\\", "/").toLowerCase()),
);

async function drive(name, { moved = {}, prepare = () => {}, check = () => "" } = {}) {
  const slug = name.replaceAll(/\W+/g, "-");
  const project = join(root, slug);
  const codexHome = join(root, `${slug}-codex-home`);
  mkdirSync(codexHome);
  skill(join(project, ".agents", "skills", "project-probe"), "project-probe");
  prepare({ project, codexHome });
  await runProcess("git", ["init", "-q"], { cwd: project, env: process.env, timeoutMs: 30_000 });
  const server = await startModelPlayback("openai-responses", "rewrite", [{ kind: "text", text: "ready" }]);
  try {
    const result = await runProcess(
      binary,
      [
        "exec", "-", "--skip-git-repo-check", "--color", "never",
        "-c", 'model="hooknostic-playback"', "-c", 'model_provider="p"', "-c", 'approval_policy="never"',
        "-c", 'sandbox_mode="danger-full-access"', "-c", "analytics.enabled=false",
        "-c", `model_providers.p.base_url=${JSON.stringify(`${server.baseUrl}/v1`)}`,
        "-c", 'model_providers.p.name="p"', "-c", 'model_providers.p.wire_api="responses"',
        "-c", "model_providers.p.requires_openai_auth=false",
        "-c", "model_providers.p.request_max_retries=0", "-c", "model_providers.p.stream_max_retries=0",
        "-c", `projects={${JSON.stringify(project)}={trust_level="trusted"}}`,
      ],
      {
        cwd: project,
        input: "Reply with ready.",
        timeoutMs: 120_000,
        // Each name set here replaces every inherited spelling of it.
        env: withOwnSettings(withoutCredentials(), { CODEX_HOME: codexHome }, moved),
      },
    );
    const text = JSON.stringify(server.requests).replaceAll("\\\\", "/").toLowerCase();
    const mentions = accountRoots.reduce((count, path) => count + text.split(path).length - 1, 0);
    console.log(
      `${name.padEnd(34)} exit=${result.code} account skill-root mentions=${mentions} ` +
        `project-probe=${text.includes("project-probe")} linked-probe=${text.includes("linked-probe")}` +
        check(text, { project }),
    );
  } finally {
    await server.close();
  }
}

const homes = { HOME: scratchHome, USERPROFILE: scratchHome };
const synthetic = Array.from({ length: 100 }, (_, index) =>
  rule(join(root, "synthetic", `skill-${String(index).padStart(3, "0")}-${"x".repeat(60)}`, "SKILL.md")),
).join("\n");
// A project skill reached through a junction to a directory outside the project.
const linked = ({ project }) => {
  skill(join(root, `${project.split(/[\\/]/).at(-1)}-outside`, "linked"), "linked-probe");
  symlinkSync(join(root, `${project.split(/[\\/]/).at(-1)}-outside`, "linked"), join(project, ".agents", "skills", "linked"), "junction");
};
const walkNames = ["walk-six", "walk-seven", "walk-hidden", "walk-target-5", "walk-nested-5", "walk-target-6", "walk-nested-6"];
const walkTree = ({ project }) => {
  const skills = join(project, ".agents", "skills");
  skill(join(skills, "1", "2", "3", "4", "5", "walk-six"), "walk-six");
  skill(join(skills, "1", "2", "3", "4", "5", "6", "walk-seven"), "walk-seven");
  skill(join(skills, ".hidden", "walk-hidden"), "walk-hidden");
  for (const depth of [5, 6]) {
    const target = join(root, `walk-target-${depth}`);
    skill(target, `walk-target-${depth}`);
    skill(join(target, "nested"), `walk-nested-${depth}`);
    const parent = join(skills, ...["a", "b", "c", "d", "e"].slice(0, depth - 1));
    mkdirSync(parent, { recursive: true });
    symlinkSync(target, join(parent, `deep-${depth}`), "junction");
    symlinkSync(target, join(skills, `z-${depth}`), "junction");
  }
};
const walkCheck = (text, { project }) => {
  const predicted = codexSkillDocuments(join(project, ".agents", "skills"))
    .map((path) => /^name: (.+)$/m.exec(readFileSync(path, "utf8"))?.[1])
    .filter((name) => walkNames.includes(name))
    .sort();
  const listed = walkNames.filter((name) => text.includes(`${name} skill.`)).sort();
  return `\n  listed by Codex: ${listed.join(", ")}\n  predicted:       ${predicted.join(", ")}\n  match=${listed.join() === predicted.join()}`;
};
try {
  await drive("walk", { moved: homes, prepare: walkTree, check: walkCheck });
  await drive("account home");
  await drive("scratch home", { moved: homes });
  await drive("scratch home and config rules", {
    moved: homes,
    prepare: ({ project, codexHome }) => {
      const rules = writeCodexAccountSkillRules({ codexHome, projectDir: project, platform: "win32" });
      console.log(`account skill rules written: ${rules.length}`);
      writeFileSync(join(codexHome, "config.toml"), `\n${synthetic}`, { flag: "a" });
    },
  });
  await drive("linked, no rule", { moved: homes, prepare: linked });
  await drive("linked, rule by found path", {
    moved: homes,
    prepare: (paths) => {
      linked(paths);
      writeFileSync(join(paths.codexHome, "config.toml"), rule(join(paths.project, ".agents", "skills", "linked", "SKILL.md")));
    },
  });
  await drive("linked, rule by canonical path", {
    moved: homes,
    prepare: (paths) => {
      linked(paths);
      const canonical = realpathSync.native(join(paths.project, ".agents", "skills", "linked", "SKILL.md"));
      writeFileSync(join(paths.codexHome, "config.toml"), rule(canonical));
    },
  });
} finally {
  rmSync(root, { recursive: true, force: true });
}
