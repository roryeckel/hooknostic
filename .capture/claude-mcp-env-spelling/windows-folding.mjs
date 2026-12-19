// Which spellings Windows' own environment API treats as one name, against
// String.prototype.toUpperCase(), which Node's spawn (and, as captured, Claude)
// merges spellings by. No harness involved. Windows only.
//
//   node .capture/claude-mcp-env-spelling/windows-folding.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

assert.equal(process.platform, "win32", "Windows' folding is only observable on Windows");

const pairs = [
  ["ASCII letters", "hkn_fold_ascii", "HKN_FOLD_ASCII"],
  ["e-acute, E-acute", "HKN_FOLD_é", "HKN_FOLD_É"],
  ["dotless i, I", "HKN_FOLD_ı", "HKN_FOLD_I"],
  ["I, dotless i", "HKN_FOLD2_I", "HKN_FOLD2_ı"],
  ["long s, S", "HKN_FOLD_ſ", "HKN_FOLD_S"],
  ["Kelvin sign, K", "HKN_FOLD_K", "HKN_FOLD_K"],
  ["dotted capital I, i", "HKN_FOLD_İ", "HKN_FOLD_i"],
  ["PLUGIN_ROOT with a dotless i", "PLUGıN_ROOT", "PLUGIN_ROOT"],
];

// process.env writes and reads go through SetEnvironmentVariableW and
// GetEnvironmentVariableW on Windows.
const lookups = pairs.map(([label, set, get]) => {
  delete process.env[get];
  process.env[set] = "set";
  const windows = process.env[get] === "set";
  delete process.env[set];
  return { label, set, get, windowsTreatsAsOneName: windows, toUpperCaseMerges: set.toUpperCase() === get.toUpperCase() };
});

// cmd.exe sets both spellings itself, with no Node in between, and lists
// what its environment then holds.
const block = spawnSync("cmd.exe", ["/d", "/u", "/c", "set PLUGıN_ROOT=dotless& set PLUGIN_ROOT=ascii& set PLUG"], {
  env: { SystemRoot: process.env.SystemRoot },
});
const cmdBlock = block.stdout.toString("utf16le").trim().split(/\r?\n/).sort();

// Node's spawn given both spellings.
const node = spawnSync(
  process.execPath,
  ["-e", "console.log(JSON.stringify(Object.keys(process.env).filter((k) => /^plug/i.test(k)).sort()))"],
  { encoding: "utf8", env: { SystemRoot: process.env.SystemRoot, PLUGIN_ROOT: "ascii", "PLUGıN_ROOT": "dotless" } },
);

const observation = {
  platform: process.platform,
  node: process.version,
  lookups,
  cmdBlockAfterSettingBoth: cmdBlock,
  nodeSpawnGivenBoth: JSON.parse(node.stdout),
};
writeFileSync(join(dirname(fileURLToPath(import.meta.url)), "windows-folding.json"), `${JSON.stringify(observation, null, 2)}\n`);
console.log(JSON.stringify(observation, null, 2));
