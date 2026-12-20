// Coexistence controls: A starts with a session chain, B with a prompt
// guard. Updating A adds a prompt guard to that same dispatcher.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { delegatedRequest, task } from "./codex-sessions.mjs";

export function writeCompanion(consumer, key, release, capture) {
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
     export default definePlugin({name:"state",hooks:[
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

// Check native input, ownership and effects separately, then pass the
// portable records back to the unmodified independent-command assertions.
export function verifyCompanion({ first, resume, updated, denyA, denyB, failure }, project, scripts) {
  const portable = (step) => ({
    ...step,
    rows: step.rows.filter((row) => row.kind !== "native"),
  });
  const session = portable(first).rows[0].input.session_id;
  for (const step of [first, resume, updated, denyA, denyB, failure]) {
    const { result, errors, prompt, requests } = step;
    const { rows } = portable(step);
    const beforeUpdate = step === first || step === resume;
    const start = step !== resume && step !== denyB;
    const denied = step === denyA || step === denyB || step === failure;
    const typed = step.rows.filter((row) => row.kind === "native");
    const children = typed.filter((row) => row.e.correlation.agentId);
    const roots = typed.filter((row) => !row.e.correlation.agentId);
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(errors, []);
    if (denied) {
      assert.equal(requests.length, 0);
      assert.deepEqual(
        rows.map((row) => row.key).sort(),
        start ? [...Array(scripts).fill("a"), ...Array(scripts).fill("b")] : [],
      );
    }
    assert.deepEqual(children.map((row) => row.key).sort(), step === updated ? ["a", "b"] : []);
    assert.deepEqual(
      roots.map((row) => `${row.key}:${row.e.event}`).sort(),
      step === failure
        ? ["b:prompt.before"]
        : beforeUpdate
          ? ["a:session.start", "b:prompt.before"]
          : ["a:prompt.before", "a:session.start", "b:prompt.before"],
    );
    for (const { e, key, root, release, token, client } of typed) {
      const installation = portable(beforeUpdate ? first : updated).rows.find((row) => row.key === key);
      assert.equal(client, "codex");
      assert.equal(root, installation.root);
      assert.equal(release, installation.release);
      assert.equal(e.session.id, start ? rows[0].input.session_id : session);
      assert.equal(e.session.cwd, project);
      const child = !!e.correlation.agentId;
      if (child) assert.equal(e.event, "prompt.before");
      if (e.event === "session.start") assert.equal(e.how, start ? "startup" : "resume");
      else assert.equal(e.prompt, child ? task : prompt);
      if (denied) continue;
      const request = child ? delegatedRequest(requests) : requests[0];
      if (child) {
        for (const parent of requests.filter((r) => r !== request))
          assert(!JSON.stringify(parent.input).includes(token));
      }
      const contexts = request.input.filter((m) => m.role === "developer").flatMap((m) => m.content.map((p) => p.text));
      const expected = e.event === "session.start" ? `${token}\nnative-${key}` : token;
      assert.deepEqual(
        contexts.filter((text) => text?.includes(token)),
        [expected],
      );
    }
  }
  return {
    first: portable(first),
    resume: portable(resume),
    updated: portable(updated),
  };
}
