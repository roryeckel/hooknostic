/**
 * The canonicals each harness keeps for a profile range that rates `model`
 * (ADR-0049), outside its reference fixture directory: the adapter contract
 * reads that directory against the recommended range, which reaches builds
 * where the field is not rated, so a decoder leaves it off there. Keyed by
 * display name, which tells OpenCode's two families apart.
 *
 * Each set names the inputs it decodes. An input lives in `dir`, else in
 * `inputDir`, else in the harness's reference directory. `harnessVersion`, when
 * set, is passed to the decode and kept in the canonical, as that harness's
 * reference canonicals keep it.
 *
 * `model-canonicals.test.ts` writes them with each adapter's own decoder
 * (`HKN_WRITE_CANONICAL=1`), and the contract suite holds every one to that
 * decode for its range (`modelCanonicals`).
 */
import { resolve } from "node:path";

import { CLAUDE_MODEL_FLOOR, claudeCapabilityProfiles } from "@hooknostic/adapter-claude";
import {
  CODEX_LEGACY_RANGE,
  CODEX_MODEL_REQUEST_NO_TOOL_CWD_RANGE,
  CODEX_TOOL_CWD_RANGE,
} from "@hooknostic/adapter-codex";
import { opencodeV2CapabilityProfiles } from "@hooknostic/adapter-opencode";
import { PI_MODEL_RANGE } from "@hooknostic/adapter-pi";

/** The profile range starting at `floor`: where a split profile starts rating model. */
const profileFrom = (profiles: readonly { range: string }[], floor: string) => {
  const profile = profiles.find((candidate) => candidate.range.startsWith(`>=${floor} `));
  if (profile === undefined) throw new Error(`no profile starts at ${floor}`);
  return profile.range;
};

export interface ModelCanonicalSet {
  dir: string;
  range: string;
  stems: readonly string[];
  inputDir?: string;
  harnessVersion?: string;
}

const FIXTURES = resolve(import.meta.dirname, "../../../fixtures");
const at = (path: string) => resolve(FIXTURES, path);

export const MODEL_CANONICALS: Readonly<Record<string, readonly ModelCanonicalSet[]>> = {
  "Claude Code": [
    {
      dir: at("claude/2.1/model"),
      range: profileFrom(claudeCapabilityProfiles, CLAUDE_MODEL_FLOOR),
      stems: ["pre-tool-bash-model", "post-tool-bash-model", "stop-model"],
    },
  ],
  "Codex CLI": [
    {
      dir: at("codex/0.148/model-0.148"),
      range: CODEX_LEGACY_RANGE,
      stems: [
        "session-start",
        "prompt-submit",
        "pre-tool-bash",
        "post-tool-bash",
        "permission-request",
        "pre-compact-auto",
        "post-compact-auto",
        "stop",
      ],
    },
    {
      dir: at("codex/0.148/model-0.174"),
      range: CODEX_MODEL_REQUEST_NO_TOOL_CWD_RANGE,
      stems: ["pre-tool-workdir", "post-tool-workdir", "permission-request-workdir"],
    },
    {
      dir: at("codex/0.175"),
      range: CODEX_TOOL_CWD_RANGE,
      stems: [
        "pre-tool-bash",
        "post-tool-bash-projected",
        "pre-tool-apply-patch-intercepted",
        "post-tool-apply-patch-intercepted",
      ],
    },
    {
      dir: at("codex/0.175/model"),
      range: CODEX_TOOL_CWD_RANGE,
      inputDir: at("codex/0.171"),
      stems: [
        "session-start",
        "prompt-submit",
        "stop",
        "pre-model-request-sampling",
        "pre-model-request-compaction",
        "pre-model-request-retry",
      ],
    },
    {
      dir: at("codex/0.177"),
      range: CODEX_TOOL_CWD_RANGE,
      stems: [
        "pre-tool-bash",
        "post-tool-bash",
        "pre-tool-bash-workdir",
        "post-tool-bash-workdir",
        "post-tool-bash-background",
        "pre-tool-apply-patch-intercepted",
        "post-tool-apply-patch-intercepted",
      ],
    },
  ],
  "OpenCode v2": [
    {
      dir: at("opencode/2.0/model-2.0.17"),
      range: profileFrom(opencodeV2CapabilityProfiles, "2.0.17"),
      stems: ["context", "title", "generate", "compaction", "compaction-ended", "context-max-tokens"],
    },
    {
      dir: at("opencode/2.0/model-2.2"),
      range: profileFrom(opencodeV2CapabilityProfiles, "2.2.0"),
      stems: ["context-watch-linux", "context-watch-linux-246"],
    },
  ],
  pi: [
    {
      dir: at("pi/1.3/model"),
      range: PI_MODEL_RANGE,
      stems: ["before-agent-start-1.10", "before-agent-start-isolated-1.10"],
      harnessVersion: "1.10.0",
    },
  ],
};

/** The contract suite's `modelCanonicals` for one harness. */
export function modelCanonicalsFor(displayName: string) {
  return (MODEL_CANONICALS[displayName] ?? []).map(({ stems: _stems, ...set }) => set);
}
