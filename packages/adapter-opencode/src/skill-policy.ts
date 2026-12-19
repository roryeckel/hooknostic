import { type SkillPolicyFileProjector, type SkillPolicyValidation } from "@hooknostic/agent-plugin";

// The v1 gate is supplied by the generated config callback, not by SKILL.md.
export const opencodeSkillPolicy: SkillPolicyFileProjector = (files) => [...files];
export const opencodeProjectSkillPolicyValidation: SkillPolicyValidation = {
  version: "1.18.18",
  date: "2026-10-11",
  method: "live-probe",
  artifact: ".capture/skill-invocation",
  what: "permission.skill deny withheld discovery and rejected forced model loading, while run --command explicitly invoked the same gated skill and delivered its body over loopback; allow restored discovery. Separate ordinary-discovery probes loaded .claude/skills, .opencode/skills and .opencode/skill.",
};
export const opencodePackageSkillPolicyValidation: SkillPolicyValidation = {
  version: opencodeProjectSkillPolicyValidation.version,
  date: "2026-10-11",
  method: "live-probe",
  artifact: ".capture/skill-invocation",
  what: "Installed a relocated local npm package whose config callback supplied skills.paths and permission.skill using qualified gate-probe-* names: deny withheld discovery and forced loading, explicit run --command still delivered the gated body, and allow restored discovery over loopback.",
};
export const opencodeNewerSkillPolicyValidation: SkillPolicyValidation = {
  version: "1.18.34",
  date: "2026-10-11",
  method: "live-probe",
  artifact: ".capture/skill-invocation",
  what: "Repeated the installed-package deny probe: ordinary discovery and forced skill calls were withheld while native slash-command invocation still loaded the body; the installed config callback's allow control restored discovery.",
};
export const opencodePermissionOrderValidation: SkillPolicyValidation = {
  version: opencodeProjectSkillPolicyValidation.version,
  date: "2026-10-12",
  method: "live-probe",
  artifact: ".capture/skill-invocation/evidence/opencode-v1-permission-order.json",
  what: "The generated callback's deny and allow rules win over pre-existing trailing skill and top-level permission wildcards; ordinary discovery was checked over credential-free loopback.",
};
export const opencodePermissionPreservationValidation: SkillPolicyValidation = {
  version: opencodeProjectSkillPolicyValidation.version,
  date: "2026-10-12",
  method: "live-probe",
  artifact: ".capture/skill-invocation/evidence/opencode-v1-permission-preservation.json",
  what: "Twelve project loopback controls preserve unrelated skill discovery while applying named allow/deny overrides across trailing scalar, map and patterned tool rules, including optional trailing wildcards; the shared callback is exercised, not installed-package loading.",
};
export const opencodeNumericPermissionValidation: SkillPolicyValidation = {
  version: opencodeProjectSkillPolicyValidation.version,
  date: "2026-10-12",
  method: "live-probe",
  artifact: ".capture/skill-invocation/evidence/opencode-v1-permission-numeric.json",
  what: "Nine project loopback controls verify numeric skill allow/deny overrides and preservation of an unrelated numeric skill permission. The shared callback uses an optional-space wildcard tail to preserve rule order; installed-package loading and forced tool calls were not exercised.",
};
export const OPENCODE_SKILL_POLICY_RATIONALE =
  "A generated config callback sets a named permission.skill deny/allow rule. Deny withholds automatic selection and forced skill-tool loading; explicit slash invocation still loads the skill body.";

/**
 * The notice the copied matcher carries into every generated module that
 * holds it, as OpenCode's MIT licence asks of a copy (packages/adapter-opencode/NOTICE
 * holds the same text).
 */
export const OPENCODE_WILDCARD_NOTICE = `    /*
     * The pattern match below is OpenCode's Wildcard.match (https://github.com/anomalyco/opencode,
     * packages/core/src/util/wildcard.ts), copied under this licence:
     *
     * MIT License
     *
     * Copyright (c) 2025 opencode
     *
     * Permission is hereby granted, free of charge, to any person obtaining a copy
     * of this software and associated documentation files (the "Software"), to deal
     * in the Software without restriction, including without limitation the rights
     * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
     * copies of the Software, and to permit persons to whom the Software is
     * furnished to do so, subject to the following conditions:
     *
     * The above copyright notice and this permission notice shall be included in all
     * copies or substantial portions of the Software.
     *
     * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
     * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
     * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
     * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
     * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
     * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
     * SOFTWARE.
     */`;

/**
 * Merge named rules without losing native shorthand or unrelated permissions.
 *
 * The tool-pattern match in the emitted code is OpenCode's own `Wildcard.match`
 * (anomalyco/opencode `packages/core/src/util/wildcard.ts` at v1.19.6, as
 * `packages/opencode/src/permission/index.ts` applies it there), copied
 * with light changes: inlined into the emitted
 * source, matched against the one tool name `skill`, and `{}` moved within
 * the escaped set so the template holds no `${`. MIT, Copyright (c) 2025
 * opencode; the emitted code carries its full notice
 * ({@link OPENCODE_WILDCARD_NOTICE}), and this package's NOTICE, which the
 * CLI's bundled notices carry, holds the same. Copied because OpenCode
 * publishes its matcher in no package a generated plugin could import, and
 * the rule order must match OpenCode's exactly (ADR-0050,
 * .capture/skill-invocation). Renovate moves the release above along
 * OpenCode's 1.x line; the dependency-policy job fails until the files it
 * names are reviewed again (scripts/translated-origins.json).
 */
export function skillPermissionSource(policies: Readonly<Record<string, boolean>>): string {
  if (Object.keys(policies).length === 0) return "";
  // Replay all rules matching the skill tool before moving its block last.
  // Otherwise a trailing tool wildcard stops overriding unrelated skill rules.
  // Native ordering/wildcards: .capture/skill-invocation permission-preservation.
  return String.raw`
  const permission = typeof config.permission === "string" ? { "*": config.permission } : { ...(config.permission ?? {}) };
  const skillRules = {};
  const setSkillRule = (pattern, action) => {
    // Integer keys enumerate before wildcards regardless of insertion order.
    // The native optional-space tail matches the same valid skill name while
    // retaining rule order; Agent Skills names cannot contain spaces.
    if (/^(0|[1-9][0-9]*)$/.test(pattern)) pattern += " *";
    delete skillRules[pattern];
    Object.defineProperty(skillRules, pattern, { value: action, enumerable: true, configurable: true, writable: true });
  };
  for (const [tool, value] of Object.entries(permission)) {
${OPENCODE_WILDCARD_NOTICE}
    let pattern = tool.replaceAll("\\", "/").replace(/[.+^$()|[\]{}\\]/g, "\\$&").replaceAll("*", ".*").replaceAll("?", ".");
    if (pattern.endsWith(" .*")) pattern = pattern.slice(0, -3) + "( .*)?";
    if (!new RegExp("^" + pattern + "$", process.platform === "win32" ? "si" : "s").test("skill")) continue;
    for (const [name, action] of Object.entries(typeof value === "string" ? { "*": value } : value)) {
      setSkillRule(name, action);
    }
  }
  for (const [name, allowed] of Object.entries(${JSON.stringify(policies)})) {
    setSkillRule(name, allowed ? "allow" : "deny");
  }
  delete permission.skill;
  permission.skill = skillRules;
  config.permission = permission;
`;
}
