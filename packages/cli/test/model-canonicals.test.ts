// The canonicals of MODEL_CANONICALS (ADR-0049): each input decoded by its
// adapter's own decoder for the set's range, minus `raw`, the way a shim built
// for that range decodes it. Kept for reproducibility; regenerate from the
// repo root inside vitest after `pnpm run bundle`:
//   HKN_WRITE_CANONICAL=1 pnpm vitest run packages/cli/test/model-canonicals.test.ts
// Without the variable it checks that every listed canonical is current, and
// that each set's directory holds no canonical it does not list. Nothing is
// skipped silently: a missing input, malformed JSON or a decoder failure fails
// the run.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import type { HarnessAdapter } from "@hooknostic/core";
import { resolveTargetAdapter } from "@hooknostic/core";
import { adapterFixturesDir } from "@hooknostic/testkit";

import { defaultAdapterRegistry } from "../src/registry.js";
import { MODEL_CANONICALS, type ModelCanonicalSet } from "./model-canonicals.js";

const write = process.env["HKN_WRITE_CANONICAL"] === "1";

/** The adapter whose harness family is `displayName`, resolved for `range`. */
function adapterFor(displayName: string, range: string): HarnessAdapter {
  for (const adapter of Object.values(defaultAdapterRegistry())) {
    const resolved = resolveTargetAdapter(adapter, {
      id: adapter.id,
      version: range,
      delivery: "project",
      output: ".",
    });
    if (resolved.adapter?.harness.displayName === displayName) return resolved.adapter;
  }
  throw new Error(`no registered adapter is ${displayName} for ${range}`);
}

const readJson = (path: string): unknown => JSON.parse(readFileSync(path, "utf8"));

/** The hint an enrichment file names beside a payload: the event a shim registered it for. */
function hintIn(dir: string, stem: string): string | undefined {
  const path = join(dir, `${stem}.enrichment.json`);
  if (!existsSync(path)) return undefined;
  const hint = (readJson(path) as { nativeEvent?: unknown }).nativeEvent;
  return typeof hint === "string" ? hint : undefined;
}

/** One canonical: the decode of its input for the set's range, minus raw. Every failure propagates. */
export async function canonicalOf(
  adapter: HarnessAdapter,
  set: Pick<ModelCanonicalSet, "dir" | "range" | "inputDir" | "inputs" | "harnessVersion">,
  stem: string,
  referenceDir = adapterFixturesDir(adapter),
): Promise<unknown> {
  const inputStem = set.inputs?.[stem] ?? stem;
  const inputDir = [set.dir, set.inputDir, referenceDir].find(
    (dir): dir is string => dir !== undefined && existsSync(join(dir, `${inputStem}.input.json`)),
  );
  if (inputDir === undefined) throw new Error(`${inputStem}.input.json is in none of ${set.dir}'s input directories`);
  const input = readJson(join(inputDir, `${inputStem}.input.json`));
  const { raw: _raw, ...canonical } = await adapter.runtime.decode(
    input,
    {
      targetId: adapter.id,
      targetRange: set.range,
      ...(set.harnessVersion === undefined ? {} : { harnessVersion: set.harnessVersion }),
    },
    hintIn(set.dir, stem) ?? hintIn(inputDir, inputStem),
  );
  return JSON.parse(JSON.stringify(canonical));
}

/** `canonical` with its top-level keys in the order a canonical already at `path` has them, new keys last. */
function inExistingOrder(path: string, canonical: unknown): unknown {
  if (!existsSync(path)) return canonical;
  const existing = Object.keys(readJson(path) as object);
  const fresh = canonical as Record<string, unknown>;
  const keys = [...existing.filter((key) => Object.hasOwn(fresh, key)), ...Object.keys(fresh)];
  return Object.fromEntries([...new Set(keys)].map((key) => [key, fresh[key]]));
}

/** Every harness family the default registry ships, as its recommended range resolves it. */
function families(): HarnessAdapter[] {
  return Object.values(defaultAdapterRegistry()).flatMap((adapter) =>
    (adapter.harnessFamilies ?? [adapter.harness]).map(
      (harness) =>
        resolveTargetAdapter(adapter, {
          id: adapter.id,
          version: harness.recommendedRange,
          delivery: "project",
          output: ".",
        }).adapter!,
    ),
  );
}

describe("reference canonicals' model (ADR-0049)", () => {
  // A reference directory's canonicals are its harness's decode, read by the
  // contract against the recommended range: their `model` is that range's.
  // Only `model` is written; every other key stays as its own tests pin it.
  for (const adapter of families()) {
    it(`${adapter.harness.displayName}: model as decoded for ${adapter.harness.recommendedRange}`, async () => {
      const dir = adapterFixturesDir(adapter);
      for (const name of readdirSync(dir).filter((file) => file.endsWith(".canonical.json"))) {
        const stem = name.slice(0, -".canonical.json".length);
        // A canonical with no captured input file (OpenCode 1.x's type-derived
        // permission-ask) is not a decode this run can repeat.
        if (!existsSync(join(dir, `${stem}.input.json`))) continue;
        const path = join(dir, name);
        const existing = readJson(path) as { model?: unknown; harness: { version?: string } };
        const decoded = (await canonicalOf(
          adapter,
          {
            dir,
            range: adapter.harness.recommendedRange,
            ...(existing.harness.version === undefined ? {} : { harnessVersion: existing.harness.version }),
          },
          stem,
        )) as { model?: unknown };
        if (write) {
          const { model: _old, ...rest } = existing;
          const next = decoded.model === undefined ? rest : { ...rest, model: decoded.model };
          if (JSON.stringify(next) !== JSON.stringify(existing))
            writeFileSync(path, `${JSON.stringify(next, null, 2)}\n`, "utf8");
        } else expect(existing.model, path).toEqual(decoded.model);
      }
    });
  }
});

describe("model canonicals (ADR-0049)", () => {
  for (const [displayName, sets] of Object.entries(MODEL_CANONICALS)) {
    for (const set of sets) {
      it(`${displayName}: ${set.dir} is the decode for ${set.range}`, async () => {
        const adapter = adapterFor(displayName, set.range);
        if (write) mkdirSync(set.dir, { recursive: true });
        for (const stem of set.stems) {
          const canonical = await canonicalOf(adapter, set, stem);
          const path = join(set.dir, `${stem}.canonical.json`);
          if (write) writeFileSync(path, `${JSON.stringify(inExistingOrder(path, canonical), null, 2)}\n`, "utf8");
          else expect(readJson(path), path).toEqual(canonical);
        }
        const unlisted = readdirSync(set.dir)
          .filter((name) => name.endsWith(".canonical.json"))
          .map((name) => name.slice(0, -".canonical.json".length))
          .filter((stem) => !set.stems.includes(stem));
        expect(unlisted, `${set.dir}: canonicals no set lists`).toEqual([]);
      });
    }
  }

  it("fails on a malformed input, a missing one, or one its decoder refuses, rather than skipping it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hkn-model-canonicals-"));
    try {
      const adapter = adapterFor("Codex CLI", MODEL_CANONICALS["Codex CLI"]![0]!.range);
      const set = { dir, range: MODEL_CANONICALS["Codex CLI"]![0]!.range };
      writeFileSync(join(dir, "malformed.input.json"), "{ not json", "utf8");
      await expect(canonicalOf(adapter, set, "malformed", dir)).rejects.toThrow(SyntaxError);
      await expect(canonicalOf(adapter, set, "absent", dir)).rejects.toThrow(/in none of/);
      writeFileSync(join(dir, "refused.input.json"), JSON.stringify({ hook_event_name: "Nope", cwd: "/w" }), "utf8");
      await expect(canonicalOf(adapter, set, "refused", dir)).rejects.toThrow(/unmapped native event/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
