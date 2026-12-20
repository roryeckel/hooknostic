// A starts with a session chain, B with a prompt guard. Updating A adds
// a prompt guard to that same dispatcher.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { installSdk, read } from "./session-package.mjs";

export function writeCompanion(consumer, key, release, capture) {
  installSdk(consumer);
  const { name } = read(join(consumer, "input/plugin.json"));
  const start = key === "a";
  const prompt = !start || release !== "1.0.0";
  writeFileSync(
    join(consumer, "entry.ts"),
    `import { definePlugin, hook, addContext, block } from "@hooknostic/sdk";
     import { readFileSync, writeFileSync } from "node:fs";
     import { join } from "node:path";
     import { randomUUID } from "node:crypto";
     const key=${JSON.stringify(key)};
     function record(e,ctx) {
       const token=randomUUID();
       const root=ctx.plugin.root;
       const release=JSON.parse(readFileSync(join(root,"plugin.json"),"utf8")).version;
       writeFileSync(join(${JSON.stringify(capture)},token+".json"),
         JSON.stringify({e,key,root,release,token,kind:"native",client:ctx.harness.id}));
       return token;
     }
     export default definePlugin({name:${JSON.stringify(name)},hooks:[
       ...(${start} ? [
         hook("session.start",{id:"start",fields:["how"],capabilities:{"context.add":"required"},
           run:(e,ctx)=>addContext(record(e,ctx))}),
         hook("session.start",{id:"follow",capabilities:{"context.add":"required"},
           run:()=>addContext("native-"+key)})
       ] : []),
       ...(${prompt} ? [
         hook("prompt.before",{id:"prompt",capabilities:{block:"required","context.add":"required"},
           run:(e,ctx)=>{
             const token=record(e,ctx);
             return e.prompt.startsWith("deny-"+key)?block(token):addContext(token);
           }})
       ] : [])
     ]});`,
  );
  return { entry: "entry.ts", runtime: { onHookError: "block" } };
}
