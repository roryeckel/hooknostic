import { readFileSync } from "node:fs";
import { stdout } from "node:process";

const { prompt } = JSON.parse(readFileSync(0, "utf8"));
if (/\brelease\b/i.test(prompt)) {
  stdout.write(JSON.stringify({ additional_context: "Compare the changelog with the latest tag." }));
}
