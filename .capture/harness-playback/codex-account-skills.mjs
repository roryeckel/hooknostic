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
// Every case runs under a disposable profile inside that folder: HOME,
// USERPROFILE, APPDATA, LOCALAPPDATA and CODEX_HOME are scratch directories of
// its own, no inherited XDG_* directory or credential reaches Codex, and the
// runner checks all of that before it starts Codex (assertScratchEnv). The
// account's skills are synthetic ones planted in the disposable profile's
// ~/.agents/skills. The account's own home is never read or written.
//
// Refused on Windows. There Codex finds ~/.agents/skills through the operating
// system's profile folder, whatever HOME and USERPROFILE say
// (.capture/harness-playback/README.md, "Account home"). So a run there would
// read the real account's profile. Measuring that needs a separate operating
// system account, such as the one Windows CI's lane wrapper creates
// (scripts/without-network.ps1). This runner does not create one.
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

if (process.platform === "win32") {
  console.error(
    "codex-account-skills.mjs refuses to run on Windows: Codex reads ~/.agents/skills from the operating system's " +
      "profile folder there, whatever HOME says, so the run would read this account's own profile. It needs a " +
      "separate, disposable operating system account (.capture/harness-playback/README.md, \"Account home\").",
  );
  process.exit(3);
}

register(new URL("../../scripts/ts-resolve-hook.mjs", import.meta.url));
const {
  assertScratchEnv,
  assertScratchFolder,
  codexSkillDocuments,
  helperProcessEnv,
  runProcess,
  scratchHomeEnv,
  startModelPlayback,
  withOwnSettings,
  withoutCredentials,
  writeCodexAccountSkillRules,
} = await import("../../packages/cli/test/harness-playback.ts");
const { withoutNames } = await import("../../scripts/environment-names.mjs");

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
 * A case's disposable profile: home, application data and CODEX_HOME, all
 * inside `caseRoot`, with the account skills planted in its ~/.agents/skills.
 */
function disposableProfile(caseRoot) {
  const profile = join(caseRoot, "profile");
  const codexHome = join(caseRoot, "codex-home");
  const env = withOwnSettings(
    withoutNames(withoutCredentials(), [/^XDG_/]),
    scratchHomeEnv(profile, { create: false }),
    {
      APPDATA: join(profile, "AppData", "Roaming"),
      LOCALAPPDATA: join(profile, "AppData", "Local"),
      CODEX_HOME: codexHome,
    },
  );
  // Checked where each location is on disk before any folder is made.
  mkdirSync(caseRoot, { recursive: true });
  assertScratchEnv(env, caseRoot, { required: ["CODEX_HOME", "APPDATA", "LOCALAPPDATA"] });
  for (const name of ["HOME", "APPDATA", "LOCALAPPDATA", "CODEX_HOME"]) mkdirSync(env[name], { recursive: true });
  for (const name of accountSkills) skill(join(profile, ".agents", "skills", name), name);
  return { profile, codexHome, env };
}

async function drive(name, { prepare = () => {}, check = () => "" } = {}) {
  const slug = name.replaceAll(/\W+/g, "-");
  const caseRoot = join(root, slug);
  const project = join(caseRoot, "project");
  const { profile, codexHome, env } = disposableProfile(caseRoot);
  skill(join(project, ".agents", "skills", "project-probe"), "project-probe");
  prepare({ project, codexHome, profile, caseRoot });
  assertScratchFolder(project, caseRoot);
  await runProcess("git", ["init", "-q"], { cwd: project, env: helperProcessEnv({ scratch: caseRoot }), timeoutMs: 30_000 });
  const server = await startModelPlayback("openai-responses", "rewrite", [{ kind: "text", text: "ready" }]);
  try {
    // Checked again as it starts: every home and state location in the case.
    assertScratchEnv(env, caseRoot, { required: ["CODEX_HOME", "APPDATA", "LOCALAPPDATA"] });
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
