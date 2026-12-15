/**
 * The canonicals each harness keeps for a range that rates `model` (ADR-0049),
 * outside its reference fixture directory: the adapter contract reads that
 * directory against the recommended range, which reaches builds where the
 * field is not rated, so a decoder leaves it off there. Keyed by display name,
 * which tells OpenCode's two families apart.
 *
 * Each set names the canonicals it decodes. An input lives in `dir`, else in
 * `inputDir`, else in the harness's reference directory; `inputs` maps a
 * canonical to another stem's input, the same captured payload decoded as its
 * other portable event, which the canonical's own enrichment file names.
 * `harnessVersion`, when set, is passed to the decode and kept in the
 * canonical, as that harness's reference canonicals keep it.
 *
 * `model-canonicals.test.ts` writes them with each adapter's own decoder
 * (`HKN_WRITE_CANONICAL=1`), and the contract suite holds every one to that
 * decode for its range (`modelCanonicals`).
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { CLAUDE_MODEL_RANGE } from "@hooknostic/adapter-claude";
import {
  CODEX_LEGACY_RANGE,
  CODEX_MODEL_0175_RANGE,
  CODEX_MODEL_0177_RANGE,
  CODEX_MODEL_REQUEST_NO_TOOL_CWD_RANGE,
  CODEX_TOOL_CWD_RANGE,
} from "@hooknostic/adapter-codex";
import { opencodeV2CapabilityProfiles } from "@hooknostic/adapter-opencode";
import { PI_MODEL_RANGE } from "@hooknostic/adapter-pi";

export interface ModelCanonicalSet {
  dir: string;
  range: string;
  stems: readonly string[];
  inputDir?: string;
  inputs?: Readonly<Record<string, string>>;
  harnessVersion?: string;
}

const FIXTURES = resolve(import.meta.dirname, "../../../fixtures");
const at = (path: string) => resolve(FIXTURES, path);

/** OpenCode 2.x's profiles that rate model.request.before's model: before 2.0.29, and from 2.2.0. */
export const OPENCODE_V2_MODEL_RANGES = opencodeV2CapabilityProfiles
  .filter((profile) => profile.fields?.["model.request.before.model.id"] !== undefined)
  .map((profile) => profile.range) as [string, string];

/** The build a later-build fixture states in its enrichment file (promote-sessions.mjs --later). */
const enrichedBuild = (path: string) =>
  (JSON.parse(readFileSync(at(path), "utf8")) as { harnessVersion: string }).harnessVersion;

export const MODEL_CANONICALS: Readonly<Record<string, readonly ModelCanonicalSet[]>> = {
  "Claude Code": [
    {
      dir: at("claude/2.1/model"),
      range: CLAUDE_MODEL_RANGE,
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
      range: CODEX_MODEL_0175_RANGE,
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
    {
      // The "from 0.171 except 0.175.0" row's approval on 0.177.4: its retained
      // payload is 0.174.0's, decoded for 0.177.4.
      dir: at("codex/0.177/model"),
      range: CODEX_MODEL_0177_RANGE,
      inputDir: at("codex/0.148"),
      stems: ["permission-request-workdir"],
    },
  ],
  "OpenCode v2": [
    {
      dir: at("opencode/2.0/model-2.0.17"),
      range: OPENCODE_V2_MODEL_RANGES[0],
      stems: [
        "context",
        "title",
        "generate",
        "compaction",
        "compaction-model-request",
        "compaction-ended",
        "context-max-tokens",
      ],
      inputs: { "compaction-model-request": "compaction" },
    },
    {
      dir: at("opencode/2.0/model-2.2"),
      range: OPENCODE_V2_MODEL_RANGES[1],
      stems: ["context-watch-linux", "context-watch-linux-246"],
    },
  ],
  pi: [
    {
      dir: at("pi/1.3/model"),
      range: PI_MODEL_RANGE,
      stems: ["before-agent-start-1.10", "before-agent-start-isolated-1.10"],
      harnessVersion: enrichedBuild("pi/1.3/before-agent-start-1.10.enrichment.json"),
    },
  ],
};

/** The contract suite's `modelCanonicals` for one harness. */
export function modelCanonicalsFor(displayName: string) {
  return (MODEL_CANONICALS[displayName] ?? []).map(({ stems: _stems, ...set }) => set);
}
