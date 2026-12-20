// Build the same standalone input for each native session host.
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("../../", import.meta.url));
export const schema = "https://agent-plugins.org/schemas/1.1.0/";
export const kinds = ["good", "good", "noisy", "invalid", "exit", "late", "overflow"];
export const literal = 'x & y "quoted" $HOME ${UNSET} 🧪';
export const read = (path) => JSON.parse(readFileSync(path, "utf8"));

export function installSdk(source) {
  const sdk = join(source, "node_modules/@hooknostic/sdk");
  mkdirSync(sdk, { recursive: true });
  for (const file of ["dist", "package.json", "LICENSE"])
    cpSync(join(repo, "packages/sdk", file), join(sdk, file), { recursive: true });
}

export function build(cwd, config) {
  writeFileSync(join(cwd, "hooknostic.config.ts"), `export default ${JSON.stringify(config)};`);
  try {
    return JSON.parse(
      execFileSync(process.execPath, [join(repo, "packages/cli/bin/hooknostic.mjs"), "build", "--json"], {
        cwd,
        encoding: "utf8",
      }),
    );
  } catch (error) {
    // Vitest otherwise prints only the command, hiding the failed route.
    if (error.stdout) error.message += `\n${error.stdout}`;
    throw error;
  }
}

export function sessionPackage({ work, json, capture, name, key, release, markers }) {
  const source = join(work, "source");
  const plugin = join(source, "plugin");
  installSdk(source);
  json(join(plugin, "plugin.json"), {
    $schema: `${schema}plugin.schema.json`,
    name,
    version: release,
    description: "Session probe",
  });
  const commands = kinds.map((kind) => ({
    command: "node",
    args: ["${PLUGIN_ROOT}/record.mjs", kind, "${PLUGIN_DATA}", "${PLUGIN_ROOT}", literal],
  }));
  json(join(plugin, "hooks.json"), {
    $schema: `${schema}hooks.schema.json`,
    hooks: { SessionStart: commands },
  });
  writeFileSync(
    join(plugin, "record.mjs"),
    `import {randomUUID} from "node:crypto";
       import {existsSync,readFileSync,writeFileSync} from "node:fs";
       import {join} from "node:path";
       const input=JSON.parse(readFileSync(0,"utf8"));
       const {PLUGIN_ROOT:root,PLUGIN_DATA:data}=process.env;
       const [kind,dataArg,rootArg,literal]=process.argv.slice(2);
       const state=join(data,"owner");
       const key=${JSON.stringify(key)}, token=randomUUID();
       const release=JSON.parse(readFileSync("plugin.json","utf8")).version;
       const previous=existsSync(state)?readFileSync(state,"utf8"):null;
       if(kind==="noisy"&&!previous)writeFileSync(state,key,{flag:"wx"});
       writeFileSync(join(${JSON.stringify(capture)},token+".json"),JSON.stringify({
         input,key,kind,token,root,data,rootArg,dataArg,literal,release,previous,cwd:process.cwd(),dir:import.meta.dirname
       }));
       const reply=JSON.stringify({additional_context:token});
       if(kind==="noisy")process.stderr.write("x".repeat(300000));
       if(kind==="overflow")process.stderr.write("x".repeat(1048576));
       process.stdout.write(kind==="invalid"?reply+reply:reply);
       if(kind==="exit")process.exitCode=1;
       if(kind==="late")setTimeout(()=>{},30000);`,
  );
  writeFileSync(
    join(source, "entry.ts"),
    `import {definePlugin,hook,addContext} from "@hooknostic/sdk";
       export default definePlugin({name:${JSON.stringify(name)},hooks:[
         hook("session.start",{id:"first",capabilities:{"context.add":"required"},run:()=>addContext("${markers[key]}:${release}")}),
         hook("session.start",{id:"second",capabilities:{"context.add":"required"},run:()=>addContext("after-${key}")})
       ]});`,
  );
  build(source, {
    entry: "entry.ts",
    components: { root: "plugin" },
    targets: { portable: { format: "agent-plugins", specVersion: "1.1.0", output: "export" } },
  });
  const consumer = join(work, `consumer-${release}`);
  cpSync(join(source, "export"), join(consumer, "input"), { recursive: true });
  return consumer;
}
