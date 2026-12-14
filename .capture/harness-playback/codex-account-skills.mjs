#!/usr/bin/env node
// Which account skills does a Codex `exec` list from a scratch CODEX_HOME, and
// what keeps them out? No model spend: the loopback playback model answers.
//
//   node --experimental-strip-types .capture/harness-playback/codex-account-skills.mjs [codex binary] [--scratch <dir>]
//
// The binary defaults to `codex` on PATH. --scratch names the folder the runs
// go in, as a new folder of their own with one per case inside it; without it
// that folder is made in the temporary folder (.capture/README.md).
//
// Every case runs under a disposable profile inside that folder, in a launch
// of its own (scripts/isolated-launch.mjs): HOME, USERPROFILE, APPDATA,
// LOCALAPPDATA and CODEX_HOME are scratch directories of its own, temp, git
// and XDG folders are the launch's, no credential or other inherited setting a
// launch removes reaches Codex, and launchedEnvironment checks all of that
// before each start, git init included. The
// account's skills are synthetic ones planted in the disposable profile's
// ~/.agents/skills. The account's own home is never read or written.
//
// Warned, not refused, on Windows (docs/testing.md, "Before you run a lane").
// There Codex finds ~/.agents/skills through the operating system's profile
// folder, whatever HOME and USERPROFILE say (.capture/harness-playback/README.md,
// "Account home"), so a run also reads that account's own skills. Before each
// Codex starts, the runner prints a "[launch] limit:" line naming that folder
// when it exists (reportProfileLimit, scripts/isolated-launch.mjs), and runs.
// Measuring without it needs a separate operating system account, such as the
// one Windows CI's lane wrapper creates (scripts/without-network.ps1).
//
// Part one: the planted account skills, with and without the rules the lane
// writes into CODEX_HOME/config.toml (writeCodexAccountSkillRules), plus 100
// more that match nothing. Part two: a project skill reached through a link,
// disabled by a rule naming the path it was found by, or its canonical one.
// Part three: which skills Codex lists from a tree with skills at depth six
// and seven below the root, a hidden directory, and two targets each linked
// from deep in the tree and from the top, against what codexSkillDocuments
// predicts. A project root is walked as a user root is: links followed,
// hidden directories skipped.
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { caseLaunch, launchedEnvironment, reportProfileLimit } from "../../scripts/isolated-launch.mjs";

register(new URL("../../scripts/ts-resolve-hook.mjs", import.meta.url));
const { codexSkillDocuments, runProcess, startModelPlayback, writeCodexAccountSkillRules } = await import(
  "../../packages/cli/test/harness-playback.ts"
);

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
const skill = (dir, name) => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${name} skill.\n---\nbody\n`);
};
const rule = (path) => `[[skills.config]]\npath = ${JSON.stringify(path)}\nenabled = false\n`;
/** The synthetic skills planted as the account's own in each case's profile. */
const accountSkills = ["account-probe-one", "account-probe-two"];

/**
 * A case's disposable profile: a launch of `caseRoot` (scripts/isolated-launch.mjs)
 * whose home, application data and CODEX_HOME are the profile's, all inside
 * `caseRoot`, with the account skills planted in its ~/.agents/skills. Temp,
 * git and XDG folders are the launch's own, in `<caseRoot>/launch`. Every
 * location is checked where it is on disk before any folder is made.
 */
function disposableProfile(caseRoot) {
  const profile = join(caseRoot, "profile");
  const codexHome = join(caseRoot, "codex-home");
  mkdirSync(caseRoot, { recursive: true });
  const launch = caseLaunch({
    scratch: caseRoot,
    caseRoot: join(caseRoot, "launch"),
    set: {
      HOME: profile,
      USERPROFILE: profile,
      APPDATA: join(profile, "AppData", "Roaming"),
      LOCALAPPDATA: join(profile, "AppData", "Local"),
      CODEX_HOME: codexHome,
    },
  });
  // The check, before the profile's folders are made.
  launchedEnvironment(launch, join(caseRoot, "project"));
  for (const name of ["HOME", "APPDATA", "LOCALAPPDATA", "CODEX_HOME"]) mkdirSync(launch.values[name], { recursive: true });
  for (const name of accountSkills) skill(join(profile, ".agents", "skills", name), name);
  return { profile, codexHome, launch };
}

async function drive(name, { prepare = () => {}, check = () => "" } = {}) {
  const slug = name.replaceAll(/\W+/g, "-");
  const caseRoot = join(root, slug);
  const project = join(caseRoot, "project");
  const { profile, codexHome, launch } = disposableProfile(caseRoot);
  skill(join(project, ".agents", "skills", "project-probe"), "project-probe");
  prepare({ project, codexHome, profile, caseRoot });
  await runProcess("git", ["init", "-q"], { cwd: project, env: launchedEnvironment(launch, project), timeoutMs: 30_000 });
  const server = await startModelPlayback("openai-responses", "rewrite", [{ kind: "text", text: "ready" }]);
  try {
    // Checked again as it starts: every home and state location in the case.
    const env = launchedEnvironment(launch, project);
    // What this launch cannot redirect, said in the run's own output.
    reportProfileLimit("codex", project);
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
      { cwd: project, input: "Reply with ready.", timeoutMs: 120_000, env },
    );
    const text = JSON.stringify(server.requests);
    const listedAccount = accountSkills.filter((skillName) => text.includes(`${skillName} skill.`));
    console.log(
      `${name.padEnd(34)} exit=${result.code} account skills listed=${listedAccount.length}/${accountSkills.length} ` +
        `project-probe=${text.includes("project-probe")} linked-probe=${text.includes("linked-probe")}` +
        check(text, { project }),
    );
  } finally {
    await server.close();
  }
}

const synthetic = Array.from({ length: 100 }, (_, index) =>
  rule(join(root, "synthetic", `skill-${String(index).padStart(3, "0")}-${"x".repeat(60)}`, "SKILL.md")),
).join("\n");
// A project skill reached through a link to a directory outside the project.
const linked = ({ project, caseRoot }) => {
  skill(join(caseRoot, "outside", "linked"), "linked-probe");
  symlinkSync(join(caseRoot, "outside", "linked"), join(project, ".agents", "skills", "linked"), "junction");
};
const walkNames = ["walk-six", "walk-seven", "walk-hidden", "walk-target-5", "walk-nested-5", "walk-target-6", "walk-nested-6"];
const walkTree = ({ project, caseRoot }) => {
  const skills = join(project, ".agents", "skills");
  skill(join(skills, "1", "2", "3", "4", "5", "walk-six"), "walk-six");
  skill(join(skills, "1", "2", "3", "4", "5", "6", "walk-seven"), "walk-seven");
  skill(join(skills, ".hidden", "walk-hidden"), "walk-hidden");
  for (const depth of [5, 6]) {
    const target = join(caseRoot, `walk-target-${depth}`);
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
  await drive("walk", { prepare: walkTree, check: walkCheck });
  await drive("account skills");
  await drive("account skills and config rules", {
    prepare: ({ project, codexHome, profile }) => {
      // The Windows rule set, written here against the disposable profile.
      const rules = writeCodexAccountSkillRules({ codexHome, projectDir: project, profile, platform: "win32" });
      console.log(`account skill rules written: ${rules.length}`);
      writeFileSync(join(codexHome, "config.toml"), `\n${synthetic}`, { flag: "a" });
    },
  });
  await drive("linked, no rule", { prepare: linked });
  await drive("linked, rule by found path", {
    prepare: (paths) => {
      linked(paths);
      writeFileSync(join(paths.codexHome, "config.toml"), rule(join(paths.project, ".agents", "skills", "linked", "SKILL.md")));
    },
  });
  await drive("linked, rule by canonical path", {
    prepare: (paths) => {
      linked(paths);
      const canonical = realpathSync.native(join(paths.project, ".agents", "skills", "linked", "SKILL.md"));
      writeFileSync(join(paths.codexHome, "config.toml"), rule(canonical));
    },
  });
} finally {
  rmSync(root, { recursive: true, force: true });
}
