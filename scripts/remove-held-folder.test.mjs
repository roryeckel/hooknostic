// scripts/remove-held-folder.mjs: a bounded retry on EPERM and EBUSY only.
import { describe, expect, it } from "vitest";

import { removeHeldFolder } from "./remove-held-folder.mjs";

const failing = (codes) => {
  const calls = [];
  return {
    calls,
    remove: (dir) => {
      calls.push(dir);
      const code = codes.shift();
      if (code !== undefined) throw Object.assign(new Error(`${code}: held`), { code });
    },
  };
};

describe("removeHeldFolder", () => {
  it("retries a held folder until it goes", async () => {
    const { calls, remove } = failing(["EPERM", "EBUSY", "EPERM"]);
    await removeHeldFolder("/held", { delayMs: 0, remove });
    expect(calls).toHaveLength(4);
  });

  it("throws any other error at once", async () => {
    const { calls, remove } = failing(["ENOTDIR"]);
    await expect(removeHeldFolder("/odd", { delayMs: 0, remove })).rejects.toThrow("ENOTDIR");
    expect(calls).toHaveLength(1);
  });

  it("throws the last error once the bound is spent: a folder never released is a leak", async () => {
    const { calls, remove } = failing(Array.from({ length: 10 }, () => "EPERM"));
    await expect(removeHeldFolder("/leaked", { attempts: 3, delayMs: 0, remove })).rejects.toThrow("EPERM");
    expect(calls).toHaveLength(4);
  });
});
