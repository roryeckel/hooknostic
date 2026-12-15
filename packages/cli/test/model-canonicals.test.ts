// The canonicals of MODEL_CANONICALS (ADR-0049): each input decoded by its
// adapter's own decoder for the set's range, minus `raw`, the way a shim built
// for that range decodes it. Kept for reproducibility; regenerate from the
// repo root inside vitest after `pnpm run bundle`:
//   HKN_WRITE_CANONICAL=1 pnpm vitest run packages/cli/test/model-canonicals.test.ts
// Without the variable it checks that every listed canonical is current, and
// that each set's directory holds no canonical it does not list.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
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

async function canonicalOf(adapter: HarnessAdapter, set: ModelCanonicalSet, stem: string): Promise<unknown> {
  const inputDir = [set.dir, set.inputDir, adapterFixturesDir(adapter)].find(
    (dir): dir is string => dir !== undefined && existsSync(join(dir, `${stem}.input.json`)),
  );
  if (inputDir === undefined) throw new Error(`${stem}.input.json is in none of ${set.dir}'s input directories`);
  const input = JSON.parse(readFileSync(join(inputDir, `${stem}.input.json`), "utf8")) as unknown;
  const enrichment = join(inputDir, `${stem}.enrichment.json`);
  const hint = existsSync(enrichment)
    ? (JSON.parse(readFileSync(enrichment, "utf8")) as { nativeEvent?: unknown }).nativeEvent
    : undefined;
  const { raw: _raw, ...canonical } = await adapter.runtime.decode(
    input,
    {
      targetId: adapter.id,
      targetRange: set.range,
      ...(set.harnessVersion === undefined ? {} : { harnessVersion: set.harnessVersion }),
    },
    typeof hint === "string" ? hint : undefined,
  );
  return JSON.parse(JSON.stringify(canonical));
}

/** `canonical` with its top-level keys in the order a canonical already at `path` has them, new keys last. */
function inExistingOrder(path: string, canonical: unknown): unknown {
  if (!existsSync(path)) return canonical;
  const existing = Object.keys(JSON.parse(readFileSync(path, "utf8")) as object);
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
        if (!existsSync(join(dir, `${stem}.input.json`))) continue;
        const path = join(dir, name);
        const existing = JSON.parse(readFileSync(path, "utf8")) as { model?: unknown; harness: { version?: string } };
        const decoded = (await canonicalOf(
          adapter,
          {
            dir,
            range: adapter.harness.recommendedRange,
            stems: [stem],
            ...(existing.harness.version === undefined ? {} : { harnessVersion: existing.harness.version }),
          },
          stem,
          // The contract's sweep skips a payload this decode cannot read without its shim's enrichment.
        ).catch(() => undefined)) as { model?: unknown } | undefined;
        if (decoded === undefined) continue;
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
          else expect(JSON.parse(readFileSync(path, "utf8")), path).toEqual(canonical);
        }
        const unlisted = readdirSync(set.dir)
          .filter((name) => name.endsWith(".canonical.json"))
          .map((name) => name.slice(0, -".canonical.json".length))
          .filter((stem) => !set.stems.includes(stem));
        expect(unlisted, `${set.dir}: canonicals no set lists`).toEqual([]);
      });
    }
  }
});
