// .capture/copilot/stop-transcript-probe.mjs's logic (stop-transcript.mjs), with
// stand-ins: transcripts as text, payloads as objects, process logs as strings.
// No Copilot runs here. The hook program runs as a Node child, against files
// the test wrote.
//
// The inputs are of two kinds, and each test says which it reads:
//
// - Trimmed captures (CAPTURED). Reads the probe's hook kept on Copilot 1.0.129
//   (Windows 11, 2026-12-18, headless `-p` over the loopback model, model
//   latency 1500 ms, no hook delay), and the payloads those stops received, from
//   the raw runs under .capture/copilot/captured/stop-transcript/1.0.129/
//   (git-ignored). The model's texts are the probe's markers. Trimmed, with no
//   value changed:
//   - the event types the rules never read are dropped (session.*,
//     system.message, instruction.update, subagent.*, hook.end,
//     tool.execution_start, and tool.execution_complete but a `task` call's);
//   - a user.message keeps `content`, `delivery`, `interactionId` and `source`
//     of its `data`; an assistant.message `content`, `toolRequests` (each
//     request's `name`), `interactionId`, `turnId`, `chunkIndex` and
//     `chunkCount`; the `task` call's tool.execution_complete `toolCallId`,
//     `success` and `result.content`. Every other event is whole;
//   - the capturing account's name is `user` in every path.
//   Each trimmed read gives every rule the value the whole read gave.
// - Constructed inputs: a capture cut, reordered or with one field changed, or
//   written out by hand. The test's name or a comment says what was changed and,
//   where a run recorded that shape, which.
import { Buffer } from "node:buffer";
import { spawn } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { ACCOUNT_CHECK_EXIT as STOP_PREVENT_ACCOUNT_CHECK_EXIT } from "../.capture/copilot/stop-prevent.mjs";
import {
  ACCOUNT_CHECK_EXIT,
  CASES,
  epochMs,
  eventOutline,
  messageText,
  offlineIndicators,
  ownHookStart,
  readSnapshot,
  redactAccount,
  selectCases,
  STOP_TRANSCRIPT_HOOK_SOURCE,
  stopRules,
} from "../.capture/copilot/stop-transcript.mjs";
import { toolEnvironment } from "./isolated-launch.mjs";

const RUNNER = fileURLToPath(new URL("../.capture/copilot/stop-transcript-probe.mjs", import.meta.url));

/**
 * The trimmed captures. Of each: `texts`, the markers the session's model
 * steps said, by step; the payloads its stops received, as received; and
 * `read`, the trimmed read, an event a line. `firstRead` and `subagentRead`
 * count the events of an earlier captured read of the same file, which `read`
 * begins with: the same stop's first read, made before its hook.start was in
 * the file, and the read the subagent's stop made.
 */
const CAPTURED = {
  // 1.0.129 `pascal-preamble-tool-text` (run 7REjzd), stop 1: the first read that held its hook.start,
  // 18 lines, 8 kept.
  pascalPreambleToolText: {
    texts: {
      preamble: "HKN-ST-995823-pascal-preamble-tool-text-preamble",
      final: "HKN-ST-995823-pascal-preamble-tool-text-final",
    },
    agentStop: JSON.parse(
      String.raw`{"sessionId":"9e761b01-df9a-48bb-8ce7-c7a08aa733c8","timestamp":1797641297424,"cwd":"C:\\Users\\user\\AppData\\Local\\Temp\\opencode\\hkn-stop-transcript\\runs\\copilot-stop-transcript-7REjzd\\pascal-preamble-tool-text\\project","transcriptPath":"C:\\Users\\user\\AppData\\Local\\Temp\\opencode\\hkn-stop-transcript\\runs\\copilot-stop-transcript-7REjzd\\pascal-preamble-tool-text\\copilot-home\\session-state\\9e761b01-df9a-48bb-8ce7-c7a08aa733c8\\events.jsonl","stopReason":"end_turn","stop_hook_active":false}`,
    ),
    Stop: JSON.parse(
      String.raw`{"hook_event_name":"Stop","session_id":"9e761b01-df9a-48bb-8ce7-c7a08aa733c8","timestamp":"2026-12-19T00:48:17.424Z","cwd":"C:\\Users\\user\\AppData\\Local\\Temp\\opencode\\hkn-stop-transcript\\runs\\copilot-stop-transcript-7REjzd\\pascal-preamble-tool-text\\project","transcript_path":"C:\\Users\\user\\AppData\\Local\\Temp\\opencode\\hkn-stop-transcript\\runs\\copilot-stop-transcript-7REjzd\\pascal-preamble-tool-text\\copilot-home\\session-state\\9e761b01-df9a-48bb-8ce7-c7a08aa733c8\\events.jsonl","stop_reason":"end_turn","stop_hook_active":false}`,
    ),
    firstRead: 5,
    read: String.raw`
{"type":"user.message","data":{"content":"Do the scripted step, then stop.","delivery":"idle","interactionId":"d94919de-745c-4259-9dcc-796371811550"},"id":"1b4d821d-6d2a-40bd-87ca-1be2e7c3d1d0","timestamp":"2026-12-19T00:48:14.352Z","parentId":"1376e34b-6754-400e-94de-a4e2eb244ab4"}
{"type":"assistant.turn_start","data":{"turnId":"0","interactionId":"d94919de-745c-4259-9dcc-796371811550","agentMode":"interactive"},"id":"e82f6534-e4c8-4351-b14a-2503ac5c3583","timestamp":"2026-12-19T00:48:14.361Z","parentId":"8fb1eb23-fe4d-4724-8061-cf994ecba4bb"}
{"type":"assistant.message","data":{"content":"HKN-ST-995823-pascal-preamble-tool-text-preamble","toolRequests":[{"name":"view"}],"interactionId":"d94919de-745c-4259-9dcc-796371811550","turnId":"0"},"id":"32bc9ee5-7552-453c-8d9a-33ae2e6d5b92","timestamp":"2026-12-19T00:48:15.900Z","parentId":"e82f6534-e4c8-4351-b14a-2503ac5c3583"}
{"type":"assistant.turn_end","data":{"turnId":"0"},"id":"b9ba5b90-3c4c-452f-8890-a81981304bfa","timestamp":"2026-12-19T00:48:15.910Z","parentId":"11f9a1ff-3853-4a80-9a08-373ff3715bef"}
{"type":"assistant.turn_start","data":{"turnId":"1","interactionId":"d94919de-745c-4259-9dcc-796371811550","agentMode":"interactive"},"id":"1ccbe18c-3cfc-4365-9cbb-c152d0c2a43c","timestamp":"2026-12-19T00:48:15.911Z","parentId":"b9ba5b90-3c4c-452f-8890-a81981304bfa"}
{"type":"assistant.message","data":{"content":"HKN-ST-995823-pascal-preamble-tool-text-final","toolRequests":[],"interactionId":"d94919de-745c-4259-9dcc-796371811550","turnId":"1"},"id":"1be7834e-af12-423e-a974-fcb9d1a12480","timestamp":"2026-12-19T00:48:17.418Z","parentId":"1ccbe18c-3cfc-4365-9cbb-c152d0c2a43c"}
{"type":"assistant.turn_end","data":{"turnId":"1"},"id":"c0caf6b7-2da0-4147-9665-5db75a561a0a","timestamp":"2026-12-19T00:48:17.418Z","parentId":"1be7834e-af12-423e-a974-fcb9d1a12480"}
{"type":"hook.start","data":{"hookInvocationId":"c674f73e-7e2f-4660-888d-8dc16fb346bc","hookType":"agentStop","input":{"sessionId":"9e761b01-df9a-48bb-8ce7-c7a08aa733c8","transcriptPath":"C:\\Users\\user\\AppData\\Local\\Temp\\opencode\\hkn-stop-transcript\\runs\\copilot-stop-transcript-7REjzd\\pascal-preamble-tool-text\\copilot-home\\session-state\\9e761b01-df9a-48bb-8ce7-c7a08aa733c8\\events.jsonl","stopReason":"end_turn","stop_hook_active":false,"cwd":"C:\\Users\\user\\AppData\\Local\\Temp\\opencode\\hkn-stop-transcript\\runs\\copilot-stop-transcript-7REjzd\\pascal-preamble-tool-text\\project","timestamp":1797641297424}},"id":"b9dde69a-aa51-4734-8f36-a32aa1ab94e1","timestamp":"2026-12-19T00:48:17.424Z","parentId":"c0caf6b7-2da0-4147-9665-5db75a561a0a"}
`,
  },
  // 1.0.129 `resume` (run ZO8Mbp), stop 2: the first read that held its hook.start,
  // 22 lines, 10 kept.
  resume: {
    texts: { first: "HKN-ST-958a26-resume-first", second: "HKN-ST-958a26-resume-second" },
    first: JSON.parse(
      String.raw`{"sessionId":"efa4b7cd-ff22-4ca2-94fd-a74b875735dc","timestamp":1797642296817,"cwd":"C:\\Users\\user\\AppData\\Local\\Temp\\opencode\\hkn-stop-transcript\\runs-check\\copilot-stop-transcript-ZO8Mbp\\resume\\project","transcriptPath":"C:\\Users\\user\\AppData\\Local\\Temp\\opencode\\hkn-stop-transcript\\runs-check\\copilot-stop-transcript-ZO8Mbp\\resume\\copilot-home\\session-state\\efa4b7cd-ff22-4ca2-94fd-a74b875735dc\\events.jsonl","stopReason":"end_turn","stop_hook_active":false}`,
    ),
    second: JSON.parse(
      String.raw`{"sessionId":"efa4b7cd-ff22-4ca2-94fd-a74b875735dc","timestamp":1797642301842,"cwd":"C:\\Users\\user\\AppData\\Local\\Temp\\opencode\\hkn-stop-transcript\\runs-check\\copilot-stop-transcript-ZO8Mbp\\resume\\project","transcriptPath":"C:\\Users\\user\\AppData\\Local\\Temp\\opencode\\hkn-stop-transcript\\runs-check\\copilot-stop-transcript-ZO8Mbp\\resume\\copilot-home\\session-state\\efa4b7cd-ff22-4ca2-94fd-a74b875735dc\\events.jsonl","stopReason":"end_turn","stop_hook_active":false}`,
    ),
    firstRead: 7,
    read: String.raw`
{"type":"user.message","data":{"content":"Do the scripted step, then stop.","delivery":"idle","interactionId":"17dbdd00-9489-4392-8390-7dc8ebdb7dab"},"id":"d5febc3d-622d-46ed-aa40-a02a5918c2ec","timestamp":"2026-12-19T01:04:55.260Z","parentId":"96063ee6-82d2-4a62-a26e-302fd5192fa5"}
{"type":"assistant.turn_start","data":{"turnId":"0","interactionId":"17dbdd00-9489-4392-8390-7dc8ebdb7dab","agentMode":"interactive"},"id":"90b6142e-cfda-4a94-9968-8e8a020e68b4","timestamp":"2026-12-19T01:04:55.270Z","parentId":"d07ca2f1-ba29-44bb-a324-64863406730a"}
{"type":"assistant.message","data":{"content":"HKN-ST-958a26-resume-first","toolRequests":[],"interactionId":"17dbdd00-9489-4392-8390-7dc8ebdb7dab","turnId":"0"},"id":"3e9cc49e-ddee-479c-b859-458af6129844","timestamp":"2026-12-19T01:04:56.814Z","parentId":"90b6142e-cfda-4a94-9968-8e8a020e68b4"}
{"type":"assistant.turn_end","data":{"turnId":"0"},"id":"a3d63dee-de73-467f-b7dc-7ace45b15956","timestamp":"2026-12-19T01:04:56.815Z","parentId":"3e9cc49e-ddee-479c-b859-458af6129844"}
{"type":"hook.start","data":{"hookInvocationId":"52091a55-1640-4041-a874-5ccc34563173","hookType":"agentStop","input":{"sessionId":"efa4b7cd-ff22-4ca2-94fd-a74b875735dc","transcriptPath":"C:\\Users\\user\\AppData\\Local\\Temp\\opencode\\hkn-stop-transcript\\runs-check\\copilot-stop-transcript-ZO8Mbp\\resume\\copilot-home\\session-state\\efa4b7cd-ff22-4ca2-94fd-a74b875735dc\\events.jsonl","stopReason":"end_turn","stop_hook_active":false,"cwd":"C:\\Users\\user\\AppData\\Local\\Temp\\opencode\\hkn-stop-transcript\\runs-check\\copilot-stop-transcript-ZO8Mbp\\resume\\project","timestamp":1797642296817}},"id":"5fd4f6b2-da7b-40ba-8317-c8e7fd1f660a","timestamp":"2026-12-19T01:04:56.817Z","parentId":"a3d63dee-de73-467f-b7dc-7ace45b15956"}
{"type":"user.message","data":{"content":"Do the next scripted step, then stop.","delivery":"idle","interactionId":"039603d7-7ecb-409d-809f-7a1ddc95efde"},"id":"b64cfb4c-dfc4-40af-bc55-20d1335fdc6a","timestamp":"2026-12-19T01:05:00.298Z","parentId":"1c5da95d-35d5-429b-b68f-6c0fb6fc682c"}
{"type":"assistant.turn_start","data":{"turnId":"0","interactionId":"039603d7-7ecb-409d-809f-7a1ddc95efde","agentMode":"interactive"},"id":"34d396e9-d19a-4f44-991b-ce7170e06095","timestamp":"2026-12-19T01:05:00.301Z","parentId":"b64cfb4c-dfc4-40af-bc55-20d1335fdc6a"}
{"type":"assistant.message","data":{"content":"HKN-ST-958a26-resume-second","toolRequests":[],"interactionId":"039603d7-7ecb-409d-809f-7a1ddc95efde","turnId":"0"},"id":"0db411af-f224-4e73-890e-517f2d2e34e4","timestamp":"2026-12-19T01:05:01.840Z","parentId":"34d396e9-d19a-4f44-991b-ce7170e06095"}
{"type":"assistant.turn_end","data":{"turnId":"0"},"id":"58d82351-825d-42a1-92d4-96d1f17d25c7","timestamp":"2026-12-19T01:05:01.840Z","parentId":"0db411af-f224-4e73-890e-517f2d2e34e4"}
{"type":"hook.start","data":{"hookInvocationId":"0c604f0c-8fae-4463-8af4-5afce5eafb15","hookType":"agentStop","input":{"sessionId":"efa4b7cd-ff22-4ca2-94fd-a74b875735dc","transcriptPath":"C:\\Users\\user\\AppData\\Local\\Temp\\opencode\\hkn-stop-transcript\\runs-check\\copilot-stop-transcript-ZO8Mbp\\resume\\copilot-home\\session-state\\efa4b7cd-ff22-4ca2-94fd-a74b875735dc\\events.jsonl","stopReason":"end_turn","stop_hook_active":false,"cwd":"C:\\Users\\user\\AppData\\Local\\Temp\\opencode\\hkn-stop-transcript\\runs-check\\copilot-stop-transcript-ZO8Mbp\\resume\\project","timestamp":1797642301842}},"id":"107537eb-7581-452c-abd3-c9be29a49850","timestamp":"2026-12-19T01:05:01.842Z","parentId":"58d82351-825d-42a1-92d4-96d1f17d25c7"}
`,
  },
  // 1.0.129 `empty-final` (run 7REjzd), stop 1: the first read that held its hook.start,
  // 18 lines, 8 kept.
  emptyFinal: {
    texts: { earlier: "HKN-ST-995823-empty-final-earlier" },
    stop: JSON.parse(
      String.raw`{"sessionId":"55c2ec6d-43cc-49c6-84f4-6a95f53a734f","timestamp":1797641111922,"cwd":"C:\\Users\\user\\AppData\\Local\\Temp\\opencode\\hkn-stop-transcript\\runs\\copilot-stop-transcript-7REjzd\\empty-final\\project","transcriptPath":"C:\\Users\\user\\AppData\\Local\\Temp\\opencode\\hkn-stop-transcript\\runs\\copilot-stop-transcript-7REjzd\\empty-final\\copilot-home\\session-state\\55c2ec6d-43cc-49c6-84f4-6a95f53a734f\\events.jsonl","stopReason":"end_turn","stop_hook_active":false}`,
    ),
    read: String.raw`
{"type":"user.message","data":{"content":"Do the scripted step, then stop.","delivery":"idle","interactionId":"630d738e-7baa-42c2-adf4-287397a0bac0"},"id":"7d99bcce-d06e-4645-a1f6-ceb76dc176a5","timestamp":"2026-12-19T00:45:08.843Z","parentId":"67feff71-6d0d-4af6-801a-e7cef05e1e54"}
{"type":"assistant.turn_start","data":{"turnId":"0","interactionId":"630d738e-7baa-42c2-adf4-287397a0bac0","agentMode":"interactive"},"id":"4ac23bd8-8cb1-4d47-87bc-c4734a07528f","timestamp":"2026-12-19T00:45:08.858Z","parentId":"18d0842c-8f64-4e36-bd45-bbada6845fcf"}
{"type":"assistant.message","data":{"content":"HKN-ST-995823-empty-final-earlier","toolRequests":[{"name":"view"}],"interactionId":"630d738e-7baa-42c2-adf4-287397a0bac0","turnId":"0"},"id":"53dc3fd8-54b7-4333-9e99-212b36c2bbef","timestamp":"2026-12-19T00:45:10.400Z","parentId":"4ac23bd8-8cb1-4d47-87bc-c4734a07528f"}
{"type":"assistant.turn_end","data":{"turnId":"0"},"id":"79a7da53-838f-4f9e-a30e-ffb3fd2bc3c9","timestamp":"2026-12-19T00:45:10.410Z","parentId":"5a0a420f-98ae-4291-aa11-2783400b940c"}
{"type":"assistant.turn_start","data":{"turnId":"1","interactionId":"630d738e-7baa-42c2-adf4-287397a0bac0","agentMode":"interactive"},"id":"fcfbb2ce-7df5-487c-9fa6-7a30579b3d7d","timestamp":"2026-12-19T00:45:10.411Z","parentId":"79a7da53-838f-4f9e-a30e-ffb3fd2bc3c9"}
{"type":"assistant.message","data":{"content":"","toolRequests":[],"interactionId":"630d738e-7baa-42c2-adf4-287397a0bac0","turnId":"1"},"id":"b867a6e3-4788-440c-848f-f26bdf90457e","timestamp":"2026-12-19T00:45:11.918Z","parentId":"fcfbb2ce-7df5-487c-9fa6-7a30579b3d7d"}
{"type":"assistant.turn_end","data":{"turnId":"1"},"id":"5cef5b3c-3855-4c73-b45a-1652380e8b0e","timestamp":"2026-12-19T00:45:11.919Z","parentId":"b867a6e3-4788-440c-848f-f26bdf90457e"}
{"type":"hook.start","data":{"hookInvocationId":"bd51cc2e-ff82-4691-9636-1a530a62c7b0","hookType":"agentStop","input":{"sessionId":"55c2ec6d-43cc-49c6-84f4-6a95f53a734f","transcriptPath":"C:\\Users\\user\\AppData\\Local\\Temp\\opencode\\hkn-stop-transcript\\runs\\copilot-stop-transcript-7REjzd\\empty-final\\copilot-home\\session-state\\55c2ec6d-43cc-49c6-84f4-6a95f53a734f\\events.jsonl","stopReason":"end_turn","stop_hook_active":false,"cwd":"C:\\Users\\user\\AppData\\Local\\Temp\\opencode\\hkn-stop-transcript\\runs\\copilot-stop-transcript-7REjzd\\empty-final\\project","timestamp":1797641111922}},"id":"ded008ee-82da-4700-baff-34c46660ff68","timestamp":"2026-12-19T00:45:11.922Z","parentId":"5cef5b3c-3855-4c73-b45a-1652380e8b0e"}
`,
  },
  // 1.0.129 `block-once` (run 7REjzd), stop 2: the first read that held its hook.start,
  // 19 lines, 10 kept.
  blockOnce: {
    texts: { first: "HKN-ST-995823-block-once-first", second: "HKN-ST-995823-block-once-second" },
    first: JSON.parse(
      String.raw`{"sessionId":"04e84d57-32de-4067-abf3-aaca91f8018b","timestamp":1797641148991,"cwd":"C:\\Users\\user\\AppData\\Local\\Temp\\opencode\\hkn-stop-transcript\\runs\\copilot-stop-transcript-7REjzd\\block-once\\project","transcriptPath":"C:\\Users\\user\\AppData\\Local\\Temp\\opencode\\hkn-stop-transcript\\runs\\copilot-stop-transcript-7REjzd\\block-once\\copilot-home\\session-state\\04e84d57-32de-4067-abf3-aaca91f8018b\\events.jsonl","stopReason":"end_turn","stop_hook_active":false}`,
    ),
    second: JSON.parse(
      String.raw`{"sessionId":"04e84d57-32de-4067-abf3-aaca91f8018b","timestamp":1797641152155,"cwd":"C:\\Users\\user\\AppData\\Local\\Temp\\opencode\\hkn-stop-transcript\\runs\\copilot-stop-transcript-7REjzd\\block-once\\project","transcriptPath":"C:\\Users\\user\\AppData\\Local\\Temp\\opencode\\hkn-stop-transcript\\runs\\copilot-stop-transcript-7REjzd\\block-once\\copilot-home\\session-state\\04e84d57-32de-4067-abf3-aaca91f8018b\\events.jsonl","stopReason":"end_turn","stop_hook_active":true}`,
    ),
    read: String.raw`
{"type":"user.message","data":{"content":"Do the scripted step, then stop.","delivery":"idle","interactionId":"4a920ba0-a383-4089-a4e5-44e47217f09a"},"id":"f57dd1b3-7a04-4941-a648-6e765d905b99","timestamp":"2026-12-19T00:45:47.432Z","parentId":"8bd4458b-de48-43eb-a1e7-e23dd2134445"}
{"type":"assistant.turn_start","data":{"turnId":"0","interactionId":"4a920ba0-a383-4089-a4e5-44e47217f09a","agentMode":"interactive"},"id":"0d6e99bf-e555-44a9-93e5-8c906bb4a561","timestamp":"2026-12-19T00:45:47.447Z","parentId":"df614c88-a049-4d48-9e35-115bdef1185d"}
{"type":"assistant.message","data":{"content":"HKN-ST-995823-block-once-first","toolRequests":[],"interactionId":"4a920ba0-a383-4089-a4e5-44e47217f09a","turnId":"0"},"id":"69797180-305c-4061-8de3-bcd33974abee","timestamp":"2026-12-19T00:45:48.988Z","parentId":"0d6e99bf-e555-44a9-93e5-8c906bb4a561"}
{"type":"assistant.turn_end","data":{"turnId":"0"},"id":"04d06f49-e99f-4798-be58-b39e7bd85eac","timestamp":"2026-12-19T00:45:48.988Z","parentId":"69797180-305c-4061-8de3-bcd33974abee"}
{"type":"hook.start","data":{"hookInvocationId":"91ba62bf-0138-49f4-9934-da48814d156f","hookType":"agentStop","input":{"sessionId":"04e84d57-32de-4067-abf3-aaca91f8018b","transcriptPath":"C:\\Users\\user\\AppData\\Local\\Temp\\opencode\\hkn-stop-transcript\\runs\\copilot-stop-transcript-7REjzd\\block-once\\copilot-home\\session-state\\04e84d57-32de-4067-abf3-aaca91f8018b\\events.jsonl","stopReason":"end_turn","stop_hook_active":false,"cwd":"C:\\Users\\user\\AppData\\Local\\Temp\\opencode\\hkn-stop-transcript\\runs\\copilot-stop-transcript-7REjzd\\block-once\\project","timestamp":1797641148991}},"id":"d8481137-656f-4cb9-9c10-8d38e2e5125a","timestamp":"2026-12-19T00:45:48.991Z","parentId":"04d06f49-e99f-4798-be58-b39e7bd85eac"}
{"type":"user.message","data":{"content":"HKN-ST-995823-block-once-block-reason: continue working, then stop.","delivery":"queued","interactionId":"2c054ba1-3628-492d-af65-2e1f9dab197c"},"__copilotOriginatingMessageId":"d80788d6-476e-4aab-90fc-fd9f05a8604e","__copilotAgentStopContinuation":true,"id":"ccc98deb-ec9a-4110-a788-eaaa2e8a761b","timestamp":"2026-12-19T00:45:50.640Z","parentId":"380d0be4-37f1-4268-a1ed-bf314d8db257"}
{"type":"assistant.turn_start","data":{"turnId":"0","interactionId":"2c054ba1-3628-492d-af65-2e1f9dab197c","agentMode":"interactive"},"id":"366cc155-0564-423c-841b-6874a0f6ade4","timestamp":"2026-12-19T00:45:50.644Z","parentId":"ccc98deb-ec9a-4110-a788-eaaa2e8a761b"}
{"type":"assistant.message","data":{"content":"HKN-ST-995823-block-once-second","toolRequests":[],"interactionId":"2c054ba1-3628-492d-af65-2e1f9dab197c","turnId":"0"},"id":"f1f972d9-71d2-4d2c-b0f4-69754a99ee55","timestamp":"2026-12-19T00:45:52.151Z","parentId":"366cc155-0564-423c-841b-6874a0f6ade4"}
{"type":"assistant.turn_end","data":{"turnId":"0"},"id":"4ee7e66f-9c23-4967-abf8-832ce70a6bb3","timestamp":"2026-12-19T00:45:52.152Z","parentId":"f1f972d9-71d2-4d2c-b0f4-69754a99ee55"}
{"type":"hook.start","data":{"hookInvocationId":"5c278d0b-e8f1-456c-9373-b16cfb3ad396","hookType":"agentStop","input":{"sessionId":"04e84d57-32de-4067-abf3-aaca91f8018b","transcriptPath":"C:\\Users\\user\\AppData\\Local\\Temp\\opencode\\hkn-stop-transcript\\runs\\copilot-stop-transcript-7REjzd\\block-once\\copilot-home\\session-state\\04e84d57-32de-4067-abf3-aaca91f8018b\\events.jsonl","stopReason":"end_turn","stop_hook_active":true,"cwd":"C:\\Users\\user\\AppData\\Local\\Temp\\opencode\\hkn-stop-transcript\\runs\\copilot-stop-transcript-7REjzd\\block-once\\project","timestamp":1797641152155}},"id":"03fd4958-5c39-4cb2-8727-c4047260af03","timestamp":"2026-12-19T00:45:52.155Z","parentId":"4ee7e66f-9c23-4967-abf8-832ce70a6bb3"}
`,
  },
  // 1.0.129 `subagent` (run ZO8Mbp), stop 2: the first read that held its hook.start,
  // 31 lines, 14 kept.
  subagent: {
    texts: {
      "parent-preamble": "HKN-ST-958a26-subagent-parent-preamble",
      "sub-reply": "HKN-ST-958a26-subagent-sub-reply",
      "parent-final": "HKN-ST-958a26-subagent-parent-final",
    },
    subagent: JSON.parse(
      String.raw`{"sessionId":"f33cb5a8-7045-448e-83d7-b86b508994e1","timestamp":1797642311251,"cwd":"C:\\Users\\user\\AppData\\Local\\Temp\\opencode\\hkn-stop-transcript\\runs-check\\copilot-stop-transcript-ZO8Mbp\\subagent\\project","transcriptPath":"C:\\Users\\user\\AppData\\Local\\Temp\\opencode\\hkn-stop-transcript\\runs-check\\copilot-stop-transcript-ZO8Mbp\\subagent\\copilot-home\\session-state\\dffb1d30-7f49-4006-8312-514e5766c6e1\\events.jsonl","stopReason":"end_turn","stop_hook_active":false,"agentId":"f33cb5a8-7045-448e-83d7-b86b508994e1","agentType":"explore","parentAgentId":"dffb1d30-7f49-4006-8312-514e5766c6e1"}`,
    ),
    parent: JSON.parse(
      String.raw`{"sessionId":"dffb1d30-7f49-4006-8312-514e5766c6e1","timestamp":1797642314354,"cwd":"C:\\Users\\user\\AppData\\Local\\Temp\\opencode\\hkn-stop-transcript\\runs-check\\copilot-stop-transcript-ZO8Mbp\\subagent\\project","transcriptPath":"C:\\Users\\user\\AppData\\Local\\Temp\\opencode\\hkn-stop-transcript\\runs-check\\copilot-stop-transcript-ZO8Mbp\\subagent\\copilot-home\\session-state\\dffb1d30-7f49-4006-8312-514e5766c6e1\\events.jsonl","stopReason":"end_turn","stop_hook_active":false}`,
    ),
    subagentRead: 8,
    read: String.raw`
{"type":"user.message","data":{"content":"Do the scripted step, then stop.","delivery":"idle","interactionId":"031aee70-9a3b-48bd-84cf-d2f11a372104"},"id":"48b77f1a-110a-4158-982b-7a8b566cbb8a","timestamp":"2026-12-19T01:05:07.759Z","parentId":"6bb66fda-ab22-4f7b-bc50-287e3785caa5"}
{"type":"assistant.turn_start","data":{"turnId":"0","interactionId":"031aee70-9a3b-48bd-84cf-d2f11a372104","agentMode":"interactive"},"id":"4b1b2e7f-4fbb-4c86-b2bd-4c672e2c52e0","timestamp":"2026-12-19T01:05:07.768Z","parentId":"b4789a03-6784-418f-a4f4-970499f057f4"}
{"type":"assistant.message","data":{"content":"HKN-ST-958a26-subagent-parent-preamble","toolRequests":[{"name":"task"}],"interactionId":"031aee70-9a3b-48bd-84cf-d2f11a372104","turnId":"0"},"id":"7238b98f-8311-411c-9326-a2a98cbb9381","timestamp":"2026-12-19T01:05:09.314Z","parentId":"4b1b2e7f-4fbb-4c86-b2bd-4c672e2c52e0"}
{"type":"user.message","data":{"content":"Reply with the word ready.","source":"agent-dffb1d30-7f49-4006-8312-514e5766c6e1","delivery":"idle","interactionId":"031aee70-9a3b-48bd-84cf-d2f11a372104"},"agentId":"f33cb5a8-7045-448e-83d7-b86b508994e1","occurredAt":"2026-12-19T01:05:09.733Z","id":"9f937028-3a55-45bd-97f5-8426c6d010e2","timestamp":"2026-12-19T01:05:09.733Z","parentId":"b4a2569e-77fe-437e-b65e-21c72f22df1e"}
{"type":"assistant.turn_start","data":{"turnId":"0","interactionId":"031aee70-9a3b-48bd-84cf-d2f11a372104","agentMode":"interactive","parentToolCallId":"call_hkn_1_1"},"agentId":"f33cb5a8-7045-448e-83d7-b86b508994e1","occurredAt":"2026-12-19T01:05:09.734Z","id":"43de5005-1410-46b1-b96b-7bd99f850785","timestamp":"2026-12-19T01:05:09.735Z","parentId":"f9442ad1-4e52-4e00-936c-cb0a45f18a93"}
{"type":"assistant.message","data":{"content":"HKN-ST-958a26-subagent-sub-reply","toolRequests":[],"interactionId":"031aee70-9a3b-48bd-84cf-d2f11a372104","turnId":"0"},"agentId":"f33cb5a8-7045-448e-83d7-b86b508994e1","occurredAt":"2026-12-19T01:05:11.246Z","id":"493163b5-f0a4-499b-8e51-9ea49e86393a","timestamp":"2026-12-19T01:05:11.246Z","parentId":"43de5005-1410-46b1-b96b-7bd99f850785"}
{"type":"assistant.turn_end","data":{"turnId":"0","parentToolCallId":"call_hkn_1_1"},"agentId":"f33cb5a8-7045-448e-83d7-b86b508994e1","occurredAt":"2026-12-19T01:05:11.246Z","id":"a0bc3649-8499-453f-ac02-affabddb994b","timestamp":"2026-12-19T01:05:11.247Z","parentId":"493163b5-f0a4-499b-8e51-9ea49e86393a"}
{"type":"hook.start","data":{"hookInvocationId":"51cf0552-adac-4a8c-a892-0ca46786896d","hookType":"agentStop","input":{"sessionId":"f33cb5a8-7045-448e-83d7-b86b508994e1","transcriptPath":"C:\\Users\\user\\AppData\\Local\\Temp\\opencode\\hkn-stop-transcript\\runs-check\\copilot-stop-transcript-ZO8Mbp\\subagent\\copilot-home\\session-state\\dffb1d30-7f49-4006-8312-514e5766c6e1\\events.jsonl","stopReason":"end_turn","stop_hook_active":false,"cwd":"C:\\Users\\user\\AppData\\Local\\Temp\\opencode\\hkn-stop-transcript\\runs-check\\copilot-stop-transcript-ZO8Mbp\\subagent\\project","timestamp":1797642311251,"agentId":"f33cb5a8-7045-448e-83d7-b86b508994e1","agentType":"explore","parentAgentId":"dffb1d30-7f49-4006-8312-514e5766c6e1"},"parentToolCallId":"call_hkn_1_1"},"agentId":"f33cb5a8-7045-448e-83d7-b86b508994e1","occurredAt":"2026-12-19T01:05:11.251Z","id":"e09849ee-975d-4921-a0cc-3a5d469a5dae","timestamp":"2026-12-19T01:05:11.253Z","parentId":"a0bc3649-8499-453f-ac02-affabddb994b"}
{"type":"tool.execution_complete","data":{"toolCallId":"call_hkn_1_1","success":true,"result":{"content":"HKN-ST-958a26-subagent-sub-reply"}},"id":"a037adb8-5ec3-412f-a195-bed5c2938e55","timestamp":"2026-12-19T01:05:12.838Z","parentId":"642b781c-c92d-44f8-b0a2-699c679a68a6"}
{"type":"assistant.turn_end","data":{"turnId":"0"},"id":"d4df7c79-ec6d-469f-944c-71af56b5af84","timestamp":"2026-12-19T01:05:12.840Z","parentId":"a037adb8-5ec3-412f-a195-bed5c2938e55"}
{"type":"assistant.turn_start","data":{"turnId":"1","interactionId":"031aee70-9a3b-48bd-84cf-d2f11a372104","agentMode":"interactive"},"id":"3d5a98cb-c973-4f61-96ac-1e873e49cd24","timestamp":"2026-12-19T01:05:12.842Z","parentId":"d4df7c79-ec6d-469f-944c-71af56b5af84"}
{"type":"assistant.message","data":{"content":"HKN-ST-958a26-subagent-parent-final","toolRequests":[],"interactionId":"031aee70-9a3b-48bd-84cf-d2f11a372104","turnId":"1"},"id":"747b6b1c-7506-40c3-afa9-03c31a4f2b2d","timestamp":"2026-12-19T01:05:14.351Z","parentId":"3d5a98cb-c973-4f61-96ac-1e873e49cd24"}
{"type":"assistant.turn_end","data":{"turnId":"1"},"id":"916242ec-8b1a-41f3-8f07-9d3e9e20043b","timestamp":"2026-12-19T01:05:14.351Z","parentId":"747b6b1c-7506-40c3-afa9-03c31a4f2b2d"}
{"type":"hook.start","data":{"hookInvocationId":"061df0ad-b238-4ec7-96a5-f058771b3288","hookType":"agentStop","input":{"sessionId":"dffb1d30-7f49-4006-8312-514e5766c6e1","transcriptPath":"C:\\Users\\user\\AppData\\Local\\Temp\\opencode\\hkn-stop-transcript\\runs-check\\copilot-stop-transcript-ZO8Mbp\\subagent\\copilot-home\\session-state\\dffb1d30-7f49-4006-8312-514e5766c6e1\\events.jsonl","stopReason":"end_turn","stop_hook_active":false,"cwd":"C:\\Users\\user\\AppData\\Local\\Temp\\opencode\\hkn-stop-transcript\\runs-check\\copilot-stop-transcript-ZO8Mbp\\subagent\\project","timestamp":1797642314354}},"id":"1cd25219-6217-4be3-95ce-413a1a015a1c","timestamp":"2026-12-19T01:05:14.354Z","parentId":"916242ec-8b1a-41f3-8f07-9d3e9e20043b"}
`,
  },
  // 1.0.129 `responses-preamble-tool-text` (run 7REjzd), stop 1: the first read that held its hook.start,
  // 20 lines, 9 kept.
  responsesPreambleToolText: {
    texts: {
      preamble: "HKN-ST-995823-responses-preamble-tool-text-preamble",
      final: "HKN-ST-995823-responses-preamble-tool-text-final",
    },
    stop: JSON.parse(
      String.raw`{"sessionId":"859ca1ef-8a3b-4e42-891d-b3ab16bf2b9a","timestamp":1797641263491,"cwd":"C:\\Users\\user\\AppData\\Local\\Temp\\opencode\\hkn-stop-transcript\\runs\\copilot-stop-transcript-7REjzd\\responses-preamble-tool-text\\project","transcriptPath":"C:\\Users\\user\\AppData\\Local\\Temp\\opencode\\hkn-stop-transcript\\runs\\copilot-stop-transcript-7REjzd\\responses-preamble-tool-text\\copilot-home\\session-state\\859ca1ef-8a3b-4e42-891d-b3ab16bf2b9a\\events.jsonl","stopReason":"end_turn","stop_hook_active":false}`,
    ),
    read: String.raw`
{"type":"user.message","data":{"content":"Do the scripted step, then stop.","delivery":"idle","interactionId":"4601f6a0-d90e-40c4-acdd-0f0498da6033"},"id":"c496b951-2621-4e9b-a287-7593ed71601b","timestamp":"2026-12-19T00:47:40.404Z","parentId":"f66c0293-bff3-4d4a-b4ca-5c105a68b329"}
{"type":"assistant.turn_start","data":{"turnId":"0","interactionId":"4601f6a0-d90e-40c4-acdd-0f0498da6033","agentMode":"interactive"},"id":"2d5e8da8-0ca3-4723-8ca0-b2e7d0b6c6ce","timestamp":"2026-12-19T00:47:40.415Z","parentId":"76ef9eb6-2735-4a43-993b-0172e3ecf48a"}
{"type":"assistant.message","data":{"content":"HKN-ST-995823-responses-preamble-tool-text-preamble","toolRequests":[],"interactionId":"4601f6a0-d90e-40c4-acdd-0f0498da6033","turnId":"0","chunkIndex":0,"chunkCount":2},"id":"9a21c891-7103-449f-9759-b826f0ee3c9d","timestamp":"2026-12-19T00:47:41.968Z","parentId":"2d5e8da8-0ca3-4723-8ca0-b2e7d0b6c6ce"}
{"type":"assistant.message","data":{"content":"","toolRequests":[{"name":"view"}],"interactionId":"4601f6a0-d90e-40c4-acdd-0f0498da6033","turnId":"0","chunkIndex":1,"chunkCount":2},"id":"214da66b-e3d1-4b25-9abd-7a69ac3d47de","timestamp":"2026-12-19T00:47:41.968Z","parentId":"9a21c891-7103-449f-9759-b826f0ee3c9d"}
{"type":"assistant.turn_end","data":{"turnId":"0"},"id":"5ed1332c-bb8e-4323-bdcd-c484b7d0cdef","timestamp":"2026-12-19T00:47:41.979Z","parentId":"a200efef-0ce4-4459-b9eb-11663f803e1b"}
{"type":"assistant.turn_start","data":{"turnId":"1","interactionId":"4601f6a0-d90e-40c4-acdd-0f0498da6033","agentMode":"interactive"},"id":"e1b233e3-f9da-49b7-a40e-a630dae7d3db","timestamp":"2026-12-19T00:47:41.979Z","parentId":"5ed1332c-bb8e-4323-bdcd-c484b7d0cdef"}
{"type":"assistant.message","data":{"content":"HKN-ST-995823-responses-preamble-tool-text-final","toolRequests":[],"interactionId":"4601f6a0-d90e-40c4-acdd-0f0498da6033","turnId":"1"},"id":"b0a29305-d1b6-4f43-8927-b3f774466656","timestamp":"2026-12-19T00:47:43.487Z","parentId":"e1b233e3-f9da-49b7-a40e-a630dae7d3db"}
{"type":"assistant.turn_end","data":{"turnId":"1"},"id":"dbf6be38-741e-48b9-a46b-94e26060101d","timestamp":"2026-12-19T00:47:43.488Z","parentId":"b0a29305-d1b6-4f43-8927-b3f774466656"}
{"type":"hook.start","data":{"hookInvocationId":"1d5ad251-a92b-4d21-8b80-a77645983ca7","hookType":"agentStop","input":{"sessionId":"859ca1ef-8a3b-4e42-891d-b3ab16bf2b9a","transcriptPath":"C:\\Users\\user\\AppData\\Local\\Temp\\opencode\\hkn-stop-transcript\\runs\\copilot-stop-transcript-7REjzd\\responses-preamble-tool-text\\copilot-home\\session-state\\859ca1ef-8a3b-4e42-891d-b3ab16bf2b9a\\events.jsonl","stopReason":"end_turn","stop_hook_active":false,"cwd":"C:\\Users\\user\\AppData\\Local\\Temp\\opencode\\hkn-stop-transcript\\runs\\copilot-stop-transcript-7REjzd\\responses-preamble-tool-text\\project","timestamp":1797641263491}},"id":"1a65207a-772e-4041-b531-887c7657c1a5","timestamp":"2026-12-19T00:47:43.491Z","parentId":"dbf6be38-741e-48b9-a46b-94e26060101d"}
`,
  },
};

/** A capture's text as the transcript file held it: one event a line, a newline after the last. */
const fileText = (capture) => `${capture.read.trim()}\n`;
/** A capture's events, or its first `count`: an earlier read of the same file. */
const eventsOf = (capture, count) => readSnapshot(Buffer.from(fileText(capture))).events.slice(0, count);
/** `events` with the one at `index` replaced by `change`'s result on a copy of it. */
const changed = (events, index, change) =>
  events.map((event, at) => {
    if (at !== index) return event;
    const copy = JSON.parse(JSON.stringify(event));
    change(copy);
    return copy;
  });

const PASCAL = CAPTURED.pascalPreambleToolText;
const RESUME = CAPTURED.resume;
const EMPTY = CAPTURED.emptyFinal;
const BLOCK = CAPTURED.blockOnce;
const SUBAGENT = CAPTURED.subagent;
const RESPONSES = CAPTURED.responsesPreambleToolText;

const NOT_SETTLED = {
  settled: false,
  hookStartLine: null,
  lastStep: null,
  lastStepWhy: "this stop's hook.start is not in the snapshot",
  thisTurn: null,
  chain: null,
};

describe("a snapshot of the transcript (readSnapshot)", () => {
  it("reads a captured read: an event a line, a newline after the last", () => {
    const text = fileText(PASCAL);
    const { events, ...read } = readSnapshot(Buffer.from(text));
    expect(read).toEqual({
      bytes: Buffer.byteLength(text),
      endsWithNewline: true,
      lines: 8,
      everyLineParses: true,
      unparsedLines: [],
      partialLastLine: false,
    });
    expect(events.map((event) => event.type)).toEqual([
      "user.message",
      "assistant.turn_start",
      "assistant.message",
      "assistant.turn_end",
      "assistant.turn_start",
      "assistant.message",
      "assistant.turn_end",
      "hook.start",
    ]);
  });

  // Constructed: the capture cut inside its last line, and the capture without
  // its last newline. No kept read of the runs was either.
  it("names a last line cut short as partial, and a whole last line without its newline as not", () => {
    const text = fileText(PASCAL);
    const cut = readSnapshot(Buffer.from(text.slice(0, -40)));
    expect(cut).toMatchObject({
      endsWithNewline: false,
      lines: 8,
      everyLineParses: false,
      unparsedLines: [7],
      partialLastLine: true,
    });
    expect(cut.events[7]).toBeNull();
    expect(cut.events[6].type).toBe("assistant.turn_end");
    expect(readSnapshot(Buffer.from(text.slice(0, -1)))).toMatchObject({
      endsWithNewline: false,
      lines: 8,
      everyLineParses: true,
      unparsedLines: [],
      partialLastLine: false,
    });
  });

  // Constructed. The runs saw the file empty in the size samples of 5 stops,
  // and kept no read of it.
  it("reads an empty file as no line, none of them partial", () => {
    expect(readSnapshot(Buffer.alloc(0))).toEqual({
      bytes: 0,
      endsWithNewline: false,
      lines: 0,
      everyLineParses: true,
      unparsedLines: [],
      partialLastLine: false,
      events: [],
    });
  });
});

describe("an event's text (messageText)", () => {
  it("is an assistant.message's non-empty string content, and no other event's", () => {
    const events = eventsOf(SUBAGENT);
    expect(messageText(events[5])).toBe(SUBAGENT.texts["sub-reply"]);
    // The `task` call's result holds the subagent's reply too: a tool result, no message.
    expect(events[8]).toMatchObject({
      type: "tool.execution_complete",
      data: { result: { content: SUBAGENT.texts["sub-reply"] } },
    });
    expect(messageText(events[8])).toBeUndefined();
    expect(messageText(events[0])).toBeUndefined(); // a user.message
    // An empty reply's content is the empty string (the empty-final capture).
    expect(eventsOf(EMPTY)[5]).toMatchObject({ type: "assistant.message", data: { content: "" } });
    expect(messageText(eventsOf(EMPTY)[5])).toBeUndefined();
    // Constructed: content of another type, which no captured event had, and no event.
    expect(
      messageText({ type: "assistant.message", data: { content: [{ type: "text", text: "x" }] } }),
    ).toBeUndefined();
    expect(messageText({ type: "assistant.message", data: {} })).toBeUndefined();
    expect(messageText(null)).toBeUndefined();
  });
});

describe("a timestamp (epochMs)", () => {
  it("reads the camelCase payload's number and the PascalCase payload's ISO string as one instant", () => {
    expect(PASCAL.agentStop.timestamp).toBe(1797641297424);
    expect(PASCAL.Stop.timestamp).toBe("2026-12-19T00:48:17.424Z");
    expect(epochMs(PASCAL.agentStop.timestamp)).toBe(1797641297424);
    expect(epochMs(PASCAL.Stop.timestamp)).toBe(1797641297424);
    // Constructed: no timestamp, and text that is no date.
    expect(epochMs(undefined)).toBeUndefined();
    expect(epochMs(null)).toBeUndefined();
    expect(epochMs("not a date")).toBeUndefined();
  });
});

describe("this stop's own hook.start (ownHookStart)", () => {
  it("is the hook.start that holds the payload's timestamp, for either payload", () => {
    const events = eventsOf(PASCAL);
    expect(events[7].data.input).toEqual(PASCAL.agentStop);
    expect(ownHookStart(events, PASCAL.agentStop)).toBe(7);
    expect(ownHookStart(events, PASCAL.Stop)).toBe(7);
  });

  it("is absent from a read that came too early", () => {
    expect(ownHookStart(eventsOf(PASCAL, PASCAL.firstRead), PASCAL.agentStop)).toBe(-1);
  });

  // Constructed payloads: one a millisecond later, one with no timestamp, and none.
  it("is absent for a payload the file does not hold", () => {
    const events = eventsOf(PASCAL);
    expect(ownHookStart(events, { ...PASCAL.agentStop, timestamp: PASCAL.agentStop.timestamp + 1 })).toBe(-1);
    expect(ownHookStart(events, { sessionId: PASCAL.agentStop.sessionId })).toBe(-1);
    expect(ownHookStart(events)).toBe(-1);
  });

  it("is each stop's own among several in one file", () => {
    expect(ownHookStart(eventsOf(RESUME), RESUME.first)).toBe(4);
    expect(ownHookStart(eventsOf(RESUME), RESUME.second)).toBe(9);
    expect(ownHookStart(eventsOf(BLOCK), BLOCK.first)).toBe(4);
    expect(ownHookStart(eventsOf(BLOCK), BLOCK.second)).toBe(9);
  });

  // Constructed: the capture's hook.start given another hook's type.
  it("is no hook.start of another hook", () => {
    const events = changed(eventsOf(PASCAL), 7, (event) => (event.data.hookType = "postToolUse"));
    expect(ownHookStart(events, PASCAL.agentStop)).toBe(-1);
  });
});

describe("the rule (stopRules), on trimmed captures", () => {
  const final = {
    naive: PASCAL.texts.final,
    sinceUserMessage: PASCAL.texts.final,
    settled: true,
    hookStartLine: 7,
    agentId: null,
    lastStep: PASCAL.texts.final,
    lastStepWhy: "the last model step's content",
    lastStepLine: 5,
    thisTurn: PASCAL.texts.final,
    chain: true,
  };

  it("gives the final reply after a preamble and a tool call", () => {
    expect(PASCAL.texts.final).not.toBe(PASCAL.texts.preamble);
    expect(stopRules(eventsOf(PASCAL), PASCAL.agentStop)).toEqual(final);
  });

  it("gives the same for the PascalCase payload: transcript_path and an ISO timestamp", () => {
    expect(Object.keys(PASCAL.Stop)).toEqual(expect.arrayContaining(["hook_event_name", "transcript_path"]));
    expect(PASCAL.Stop.transcript_path).toBe(PASCAL.agentStop.transcriptPath);
    expect(stopRules(eventsOf(PASCAL), PASCAL.Stop)).toEqual(final);
  });

  it("is not settled on the stop's first read, whose last text is the preamble", () => {
    expect(stopRules(eventsOf(PASCAL, PASCAL.firstRead), PASCAL.agentStop)).toEqual({
      ...NOT_SETTLED,
      naive: PASCAL.texts.preamble,
      sinceUserMessage: PASCAL.texts.preamble,
    });
  });

  // Constructed payload: the captured read, which ends with the final reply and
  // a stop's hook.start, read for a stop a millisecond later.
  it("is not settled by a hook.start that is another stop's", () => {
    const later = { ...PASCAL.agentStop, timestamp: PASCAL.agentStop.timestamp + 1 };
    expect(stopRules(eventsOf(PASCAL), later)).toEqual({
      ...NOT_SETTLED,
      naive: PASCAL.texts.final,
      sinceUserMessage: PASCAL.texts.final,
    });
  });

  it("gives a resumed session's second prompt its own reply", () => {
    expect(stopRules(eventsOf(RESUME), RESUME.second)).toEqual({
      naive: RESUME.texts.second,
      sinceUserMessage: RESUME.texts.second,
      settled: true,
      hookStartLine: 9,
      agentId: null,
      lastStep: RESUME.texts.second,
      lastStepWhy: "the last model step's content",
      lastStepLine: 7,
      thisTurn: RESUME.texts.second,
      chain: true,
    });
  });

  it("is not settled on the second prompt's first read, whose last text is the first prompt's reply", () => {
    expect(stopRules(eventsOf(RESUME, RESUME.firstRead), RESUME.second)).toEqual({
      ...NOT_SETTLED,
      naive: RESUME.texts.first,
      sinceUserMessage: null,
    });
    // Constructed: the same read cut after the first stop's hook.start, where the
    // first reads of the runs without model latency ended. There the search
    // after the last user.message gives the first prompt's reply too.
    expect(stopRules(eventsOf(RESUME, 5), RESUME.second)).toEqual({
      ...NOT_SETTLED,
      naive: RESUME.texts.first,
      sinceUserMessage: RESUME.texts.first,
    });
  });

  // A constructed pairing of two captures: the first stop's own payload, with
  // the read the second stop made.
  it("reads an earlier stop up to its own hook.start, whatever the file holds after it", () => {
    expect(stopRules(eventsOf(RESUME), RESUME.first)).toEqual({
      naive: RESUME.texts.second,
      sinceUserMessage: RESUME.texts.second,
      settled: true,
      hookStartLine: 4,
      agentId: null,
      lastStep: RESUME.texts.first,
      lastStepWhy: "the last model step's content",
      lastStepLine: 2,
      thisTurn: RESUME.texts.first,
      chain: true,
    });
  });

  it("gives absent for an empty final step, where the turn's earlier text is the preamble", () => {
    expect(stopRules(eventsOf(EMPTY), EMPTY.stop)).toEqual({
      naive: EMPTY.texts.earlier,
      sinceUserMessage: EMPTY.texts.earlier,
      settled: true,
      hookStartLine: 7,
      agentId: null,
      lastStep: null,
      lastStepWhy: "the last model step's content is empty",
      thisTurn: EMPTY.texts.earlier,
      chain: true,
    });
  });

  it("gives the continuation's reply at the stop after a block", () => {
    const events = eventsOf(BLOCK);
    // The continuation is a user.message that carries the block's reason.
    expect(events[5]).toMatchObject({
      type: "user.message",
      data: { content: expect.stringMatching(/block-reason: continue working, then stop\.$/), delivery: "queued" },
      __copilotAgentStopContinuation: true,
    });
    expect(stopRules(events, BLOCK.second)).toEqual({
      naive: BLOCK.texts.second,
      sinceUserMessage: BLOCK.texts.second,
      settled: true,
      hookStartLine: 9,
      agentId: null,
      lastStep: BLOCK.texts.second,
      lastStepWhy: "the last model step's content",
      lastStepLine: 7,
      thisTurn: BLOCK.texts.second,
      chain: true,
    });
  });

  // Constructed from the capture: the continuation's reply emptied, the shape
  // the `block-once-empty` runs recorded.
  it("gives absent where the continuation's reply is empty, though the blocked reply is the file's last text", () => {
    const events = changed(eventsOf(BLOCK), 7, (event) => (event.data.content = ""));
    expect(stopRules(events, BLOCK.second)).toEqual({
      naive: BLOCK.texts.first,
      sinceUserMessage: null,
      settled: true,
      hookStartLine: 9,
      agentId: null,
      lastStep: null,
      lastStepWhy: "the last model step's content is empty",
      thisTurn: null,
      chain: true,
    });
  });

  it("gives a subagent's stop the subagent's reply, read from the parent's file by its top-level agentId", () => {
    const events = eventsOf(SUBAGENT, SUBAGENT.subagentRead);
    expect(SUBAGENT.subagent.transcriptPath).toBe(SUBAGENT.parent.transcriptPath);
    expect(SUBAGENT.subagent.parentAgentId).toBe(SUBAGENT.parent.sessionId);
    // The subagent's events carry its agentId at the top level; the parent's carry none.
    expect(events.map((event) => event.agentId === SUBAGENT.subagent.agentId)).toEqual([
      false,
      false,
      false,
      true,
      true,
      true,
      true,
      true,
    ]);
    expect(events.slice(0, 3).every((event) => !Object.hasOwn(event, "agentId"))).toBe(true);
    expect(stopRules(events, SUBAGENT.subagent)).toEqual({
      naive: SUBAGENT.texts["sub-reply"],
      sinceUserMessage: SUBAGENT.texts["sub-reply"],
      settled: true,
      hookStartLine: 7,
      agentId: SUBAGENT.subagent.agentId,
      lastStep: SUBAGENT.texts["sub-reply"],
      lastStepWhy: "the last model step's content",
      lastStepLine: 5,
      thisTurn: SUBAGENT.texts["sub-reply"],
      chain: true,
    });
  });

  it("gives the parent's stop the parent's own final reply, after a subagent replied", () => {
    expect(stopRules(eventsOf(SUBAGENT), SUBAGENT.parent)).toEqual({
      naive: SUBAGENT.texts["parent-final"],
      sinceUserMessage: SUBAGENT.texts["parent-final"],
      settled: true,
      hookStartLine: 13,
      agentId: null,
      lastStep: SUBAGENT.texts["parent-final"],
      lastStepWhy: "the last model step's content",
      lastStepLine: 11,
      thisTurn: SUBAGENT.texts["parent-final"],
      chain: true,
    });
  });

  // Constructed from the capture: the parent's final reply emptied, as the
  // `subagent-empty-parent` runs recorded it (their parent said no preamble).
  it("gives absent where the parent's final reply is empty, though the subagent's reply is the file's last text", () => {
    const events = changed(eventsOf(SUBAGENT), 11, (event) => (event.data.content = ""));
    expect(stopRules(events, SUBAGENT.parent)).toEqual({
      naive: SUBAGENT.texts["sub-reply"],
      sinceUserMessage: SUBAGENT.texts["sub-reply"],
      settled: true,
      hookStartLine: 13,
      agentId: null,
      lastStep: null,
      lastStepWhy: "the last model step's content is empty",
      thisTurn: SUBAGENT.texts["parent-preamble"],
      chain: true,
    });
  });

  // Constructed, and a shape no run recorded (a background or parallel agent
  // was not driven): the capture reordered so that the other agent's model
  // step is the last one before the stop's hook.start.
  it("reads only the stop's own agent's steps, where another agent's step ended later", () => {
    const events = eventsOf(SUBAGENT);
    // The subagent's step, moved to just before the parent's hook.start.
    const parent = [...events.slice(0, 4), ...events.slice(7, 13), ...events.slice(4, 7), events[13]];
    expect(parent.slice(10, 13).map((event) => `${event.type} ${event.agentId === SUBAGENT.subagent.agentId}`)).toEqual(
      ["assistant.turn_start true", "assistant.message true", "assistant.turn_end true"],
    );
    expect(stopRules(parent, SUBAGENT.parent)).toMatchObject({
      naive: SUBAGENT.texts["sub-reply"],
      hookStartLine: 13,
      agentId: null,
      lastStep: SUBAGENT.texts["parent-final"],
      thisTurn: SUBAGENT.texts["parent-final"],
      chain: true,
    });
    // The parent's final step, moved to just before the subagent's hook.start.
    const subagent = [...events.slice(0, 7), ...events.slice(10, 13), events[7]];
    expect(stopRules(subagent, SUBAGENT.subagent)).toMatchObject({
      naive: SUBAGENT.texts["parent-final"],
      hookStartLine: 10,
      agentId: SUBAGENT.subagent.agentId,
      lastStep: SUBAGENT.texts["sub-reply"],
      thisTurn: SUBAGENT.texts["sub-reply"],
      chain: true,
    });
  });

  it("reads a Responses-wire session, whose tool step is two events: a text item, then a call item", () => {
    const events = eventsOf(RESPONSES);
    expect(events.slice(2, 4).map((event) => event.data)).toMatchObject([
      { content: RESPONSES.texts.preamble, toolRequests: [], chunkIndex: 0, chunkCount: 2 },
      { content: "", toolRequests: [{ name: "view" }], chunkIndex: 1, chunkCount: 2 },
    ]);
    expect(stopRules(events, RESPONSES.stop)).toMatchObject({
      hookStartLine: 8,
      lastStep: RESPONSES.texts.final,
      lastStepLine: 6,
      thisTurn: RESPONSES.texts.final,
      chain: true,
    });
  });
});

describe("the rule (stopRules), on constructed transcripts", () => {
  // The Responses capture cut after its first step, the hook.start and the
  // turn end linked as a stop's are: a stop whose last step is two events.
  // No stop of the runs ended on such a step.
  it("takes the last event with text of a step written as several, not the step's last event", () => {
    const all = eventsOf(RESPONSES);
    const events = changed(
      changed([...all.slice(0, 5), all[8]], 4, (end) => (end.parentId = all[3].id)),
      5,
      (start) => (start.parentId = all[4].id),
    );
    expect(stopRules(events, RESPONSES.stop)).toMatchObject({
      hookStartLine: 5,
      lastStep: RESPONSES.texts.preamble,
      lastStepWhy: "the last model step's content",
      lastStepLine: 2,
      chain: true,
    });
  });

  // The capture's prompt and its hook.start alone.
  it("gives absent where the agent has no finished model step", () => {
    const all = eventsOf(PASCAL);
    expect(stopRules([all[0], all[7]], PASCAL.agentStop)).toEqual({
      naive: null,
      sinceUserMessage: null,
      settled: true,
      hookStartLine: 1,
      agentId: null,
      lastStep: null,
      lastStepWhy: "no finished model step of this agent before the hook.start",
      thisTurn: null,
      chain: null,
    });
  });

  // The resumed capture without its second prompt's step.
  it("gives absent where a user.message follows the last finished step, not an earlier prompt's reply", () => {
    const all = eventsOf(RESUME);
    expect(stopRules([...all.slice(0, 6), all[9]], RESUME.second)).toEqual({
      naive: RESUME.texts.first,
      sinceUserMessage: null,
      settled: true,
      hookStartLine: 6,
      agentId: null,
      lastStep: null,
      lastStepWhy: "a user.message follows the last finished model step: the stop's own prompt has none",
      thisTurn: null,
      chain: null,
    });
  });

  // A step's turn_start and turn_end with nothing between them, which the
  // runs recorded for a failed model request (after which no stop fired).
  it("gives absent where the last step holds no assistant.message", () => {
    const all = eventsOf(PASCAL);
    expect(stopRules([all[0], all[1], all[3], all[7]], PASCAL.agentStop)).toEqual({
      naive: null,
      sinceUserMessage: null,
      settled: true,
      hookStartLine: 3,
      agentId: null,
      lastStep: null,
      lastStepWhy: "the last model step holds no assistant.message",
      thisTurn: null,
      chain: null,
    });
  });

  // The capture's hook.start given another parent. Every run's links agreed.
  it("says so where the events' own links disagree with the step it chose, and still gives the step's text", () => {
    const events = changed(eventsOf(PASCAL), 7, (event) => (event.parentId = "another-event"));
    expect(stopRules(events, PASCAL.agentStop)).toMatchObject({ lastStep: PASCAL.texts.final, chain: false });
    const end = changed(eventsOf(PASCAL), 6, (event) => (event.parentId = "another-event"));
    expect(stopRules(end, PASCAL.agentStop)).toMatchObject({ lastStep: PASCAL.texts.final, chain: false });
  });

  // The capture's text with a line that is no JSON after its second. No run kept such a read.
  it("passes over a line that does not parse", () => {
    const lines = fileText(PASCAL).split("\n");
    const { events } = readSnapshot(
      Buffer.from([...lines.slice(0, 2), '{"type":"assistant.mess', ...lines.slice(2)].join("\n")),
    );
    expect(events[2]).toBeNull();
    expect(stopRules(events, PASCAL.agentStop)).toMatchObject({
      naive: PASCAL.texts.final,
      hookStartLine: 8,
      lastStep: PASCAL.texts.final,
      lastStepLine: 6,
      thisTurn: PASCAL.texts.final,
      chain: true,
    });
  });
});

describe("what the observations keep of an event (eventOutline)", () => {
  // Constructed.
  it("cuts each long string to the limit and says how long it was, and keeps the rest", () => {
    const event = {
      type: "system.message",
      data: { content: "x".repeat(300), nested: [{ text: "y".repeat(21) }, 7, null, true], short: "kept" },
      id: "an-id",
    };
    expect(eventOutline(event, 20)).toEqual({
      type: "system.message",
      data: {
        content: `${"x".repeat(20)}…[300 chars]`,
        nested: [{ text: `${"y".repeat(20)}…[21 chars]` }, 7, null, true],
        short: "kept",
      },
      id: "an-id",
    });
    expect(eventOutline(event).data.content).toBe(`${"x".repeat(240)}…[300 chars]`);
    expect(eventOutline(null)).toEqual({ unparsed: true });
  });
});

// Constructed throughout: the committed captures already read `user`. The
// account here is a made-up name with a character a pattern would read as "any".
describe("the capturing account's name (redactAccount)", () => {
  const ACCOUNT = "Some.One";

  it("becomes user wherever it is a path segment, the rest of the path as it was", () => {
    expect(
      redactAccount(
        [
          String.raw`C:\Users\Some.One\AppData\Local\Temp`,
          String.raw`C:\\Users\\Some.One\\AppData`,
          "C:/Users/Some.One/AppData",
          "/home/Some.One",
          String.raw`{"cwd":"C:\\Users\\Some.One","next":1}`,
          String.raw`C:\Users\Some.One is where C:\Users\Some.One\x lives`,
          String.raw`c:\users\some.one\appdata`,
        ],
        ACCOUNT,
      ),
    ).toEqual([
      String.raw`C:\Users\user\AppData\Local\Temp`,
      String.raw`C:\\Users\\user\\AppData`,
      "C:/Users/user/AppData",
      "/home/user",
      String.raw`{"cwd":"C:\\Users\\user","next":1}`,
      String.raw`C:\Users\user is where C:\Users\user\x lives`,
      String.raw`c:\users\user\appdata`,
    ]);
  });

  it("stays where it is no path segment of its own", () => {
    const kept = [
      "written by Some.One",
      String.raw`C:\Users\Some.OneElse\AppData`,
      String.raw`C:\Users\NotSome.One\AppData`,
      "/home/SomexOne/project",
      "Some.One/project",
    ];
    expect(redactAccount(kept, ACCOUNT)).toEqual(kept);
  });

  it("reaches keys and every nested string, and leaves other values", () => {
    expect(
      redactAccount(
        { [String.raw`C:\Users\Some.One`]: [1, null, true, { path: "/home/Some.One/x", size: 3 }] },
        ACCOUNT,
      ),
    ).toEqual({ [String.raw`C:\Users\user`]: [1, null, true, { path: "/home/user/x", size: 3 }] });
  });

  it("changes nothing when it is given no account", () => {
    const value = { path: String.raw`C:\Users\Some.One\x`, other: "/home/" };
    expect(redactAccount(value, "")).toBe(value);
    expect(redactAccount(value, undefined)).toBe(value);
  });
});

describe("a session's process logs (offlineIndicators)", () => {
  // Three lines of a 1.0.129 run's process log, the policy line cut after its second field.
  const OFFLINE = "2026-12-19T01:00:37.422Z [INFO] Running in offline mode. GitHub features are unavailable.";
  const NO_HOST =
    "2026-12-19T01:00:37.605Z [INFO] [rust:rt_managed_settings_ingest] [managedSettings] server policy fetch skipped: no authenticated GitHub host available";
  const NO_POLICY =
    "2026-12-19T01:00:37.605Z [INFO] [rust:rt_managed_settings_ingest] [managedSettings] effective policy resolved: source=none, bypassDisabled=false";
  const log = (...lines) => `${lines.join("\n")}\n`;

  it("holds for logs that each report offline mode, no GitHub host and a policy with no source", () => {
    expect(offlineIndicators([log(OFFLINE, NO_POLICY, NO_HOST, NO_POLICY), log(OFFLINE, NO_HOST, NO_POLICY)])).toEqual({
      logs: 2,
      offlineMode: true,
      noAuthenticatedHost: true,
      policySourceNone: true,
    });
  });

  // Constructed from those lines.
  it("holds for no session without a log", () => {
    expect(offlineIndicators([])).toEqual({
      logs: 0,
      offlineMode: false,
      noAuthenticatedHost: false,
      policySourceNone: false,
    });
  });

  it("fails for a session one of whose logs lacks a line, or resolved a policy from a source", () => {
    const whole = log(OFFLINE, NO_HOST, NO_POLICY);
    expect(offlineIndicators([whole, log(NO_HOST, NO_POLICY)])).toMatchObject({
      offlineMode: false,
      noAuthenticatedHost: true,
      policySourceNone: true,
    });
    expect(offlineIndicators([whole, log(OFFLINE, NO_POLICY)])).toMatchObject({
      offlineMode: true,
      noAuthenticatedHost: false,
      policySourceNone: true,
    });
    expect(offlineIndicators([whole, log(OFFLINE, NO_HOST)]).policySourceNone).toBe(false);
    const server = NO_POLICY.replace("source=none", "source=server");
    expect(offlineIndicators([log(OFFLINE, NO_HOST, NO_POLICY, server)]).policySourceNone).toBe(false);
  });
});

describe("the cases", () => {
  const headless = Object.keys(CASES).filter((name) => !name.startsWith("tui-"));

  it("are every headless case when none or `all` is named: the tui cases run only when named", () => {
    expect(Object.keys(CASES).filter((name) => CASES[name].tui === true)).toEqual(["tui-text", "tui-two-prompts"]);
    expect(headless).toHaveLength(Object.keys(CASES).length - 2);
    expect(selectCases([])).toEqual(headless);
    expect(selectCases(["all"])).toEqual(headless);
    expect(selectCases(["tui"])).toEqual(["tui-text", "tui-two-prompts"]);
    expect(selectCases(["tui-text"])).toEqual(["tui-text"]);
  });

  it("are a named case, or a named group's, each once, and an unknown name is refused", () => {
    expect(selectCases(["baseline"])).toEqual(["text", "tool-text", "preamble-tool-text", "resume"]);
    expect(selectCases(["resume", "baseline", "resume", "fail-400"])).toEqual([
      "resume",
      "text",
      "tool-text",
      "preamble-tool-text",
      "fail-400",
    ]);
    expect(() => selectCases(["text", "nope"])).toThrow(
      /^unknown case or group nope; cases: text, tool-text, .*; groups: baseline, boundary, empty, block, subagents, fail, wire, pascal, tui$/,
    );
  });

  it.each(Object.entries(CASES))("%s expects, of each stop, a marker its script says or no text", (name, spec) => {
    const said = new Set();
    const steps = spec.runs.flatMap((run) =>
      run.steps({ project: "C:\\scratch\\project", mark: (step) => (said.add(step), step) }),
    );
    expect(steps.length).toBeGreaterThan(0);
    expect(spec.group).toEqual(expect.any(String));
    expect(["completions", "responses"]).toContain(spec.wire);
    const expected = [...(spec.expect?.top ?? []), ...(spec.expect?.subagent ?? [])];
    // Only the cases whose model request fails state no expectation.
    if (expected.length === 0) expect(spec.group).toBe("fail");
    for (const marker of expected) if (marker !== null) expect([...said], name).toContain(marker);
  });
});

describe("the hook program", () => {
  const dir = mkdtempSync(join(tmpdir(), "hkn-stop-transcript-hook-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const hook = join(dir, "stop-transcript-hook.mjs");
  writeFileSync(hook, STOP_TRANSCRIPT_HOOK_SOURCE, "utf8");
  // The capture's first read, cut inside its last line: bytes no JSON writer would reproduce.
  const bytes = Buffer.from(fileText(PASCAL).slice(0, -40));
  const REASON = "HKN-ST-test-block-reason: continue working, then stop.";

  /** A folder of its own for one session's records, with the transcript file in it. */
  function session(name, content = bytes) {
    const root = join(dir, name);
    mkdirSync(root);
    const transcript = join(root, "events.jsonl");
    if (content !== null) writeFileSync(transcript, content);
    return { root, transcript, records: join(root, "records") };
  }

  /** One hook call, as Copilot starts the generated entry: node, the program and its arguments, the payload on stdin. */
  function call(run, payload, { label = "agentStop", mode = "none", delay } = {}) {
    const stdin = JSON.stringify(payload);
    const args = [hook, run.records, label, mode, REASON, ...(delay === undefined ? [] : [String(delay)])];
    return new Promise((done, fail) => {
      const child = spawn(process.execPath, args, { cwd: run.root, env: toolEnvironment(), windowsHide: true });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8").on("data", (chunk) => (stdout += chunk));
      child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr += chunk));
      child.on("error", fail);
      child.on("close", (code) => {
        if (code !== 0) return fail(new Error(`the hook exited ${code}: ${stderr}`));
        const records = readFileSync(join(run.records, "records.jsonl"), "utf8")
          .split("\n")
          .filter((line) => line !== "")
          .map((line) => JSON.parse(line));
        done({ stdout, stdin, record: records.at(-1), records });
      });
      child.stdin.end(stdin);
    });
  }

  const kept = (run, read) => readFileSync(join(run.records, read.file));
  const runs = {};
  const result = {};

  // Every call samples its file for 1.5 s, so the independent ones run together.
  beforeAll(async () => {
    for (const name of ["camel", "pascal", "missing", "none", "grows", "delayed", "blocks"]) runs[name] = session(name);
    rmSync(runs.missing.transcript);
    const grows = async () => {
      const pending = call(runs.grows, { transcriptPath: runs.grows.transcript, timestamp: 5 });
      // Once the hook has kept its first read, the file grows, as Copilot's did about 100 ms after a stop.
      const deadline = Date.now() + 20_000;
      const started = () =>
        existsSync(runs.grows.records) && readdirSync(runs.grows.records).some((name) => name.endsWith(".start.jsonl"));
      while (!started() && Date.now() < deadline) await delay(5);
      appendFileSync(runs.grows.transcript, fileText(PASCAL).slice(-40));
      return pending;
    };
    const blocks = async () => {
      const top = { transcriptPath: runs.blocks.transcript, timestamp: 6 };
      const calls = [];
      for (const payload of [{ ...top, agentId: "an-agent" }, { ...top, agent_id: "an-agent" }, top, top])
        calls.push(await call(runs.blocks, payload, { mode: "top-once" }));
      return calls;
    };
    // The growing file's call starts last, so nothing else starts between it and its wait.
    [result.camel, result.pascal, result.missing, result.none, result.delayed, result.blocks, result.grows] =
      await Promise.all([
        call(runs.camel, { ...PASCAL.agentStop, transcriptPath: runs.camel.transcript }),
        call(runs.pascal, { ...PASCAL.Stop, transcript_path: runs.pascal.transcript }, { label: "Stop" }),
        call(runs.missing, { transcriptPath: runs.missing.transcript, timestamp: 3 }),
        call(runs.none, { sessionId: "a-session", timestamp: 4 }),
        call(runs.delayed, { transcriptPath: runs.delayed.transcript, timestamp: 7 }, { delay: 400 }),
        blocks(),
        grows(),
      ]);
  }, 120_000);

  it("reads the file a camelCase payload names and keeps its exact bytes, with the payload as received", () => {
    const { record, stdin, stdout } = result.camel;
    expect(record).toMatchObject({
      label: "agentStop",
      mode: "none",
      pathKey: "transcriptPath",
      subagent: false,
      blocked: false,
      answer: {},
      stdin,
      start: { exists: true, bytes: bytes.length, file: `${record.id}.start.jsonl` },
      sizes: [[0, bytes.length]],
      changes: [],
      later: { exists: true, bytes: bytes.length, sameAsStart: true },
    });
    expect(record.id).toBe(`${record.start.at}-${record.pid}-agentStop`);
    expect(kept(runs.camel, record.start).equals(bytes)).toBe(true);
    // The first read comes before the 1.5 s of samples, the last one after.
    expect(record.later.at - record.start.at).toBeGreaterThanOrEqual(1500);
    expect(readdirSync(runs.camel.records).sort()).toEqual([`${record.id}.start.jsonl`, "records.jsonl"]);
    expect(stdout).toBe("{}\n");
  });

  it("reads the file a PascalCase payload names under transcript_path", () => {
    const { record, stdin } = result.pascal;
    expect(JSON.parse(stdin)).toMatchObject({ hook_event_name: "Stop", transcript_path: runs.pascal.transcript });
    expect(JSON.parse(stdin)).not.toHaveProperty("transcriptPath");
    expect(record).toMatchObject({
      label: "Stop",
      pathKey: "transcript_path",
      start: { exists: true, bytes: bytes.length },
      later: { sameAsStart: true },
    });
    expect(kept(runs.pascal, record.start).equals(bytes)).toBe(true);
  });

  it("records a file that is not there, and a payload that names none", () => {
    expect(result.missing.record).toMatchObject({
      pathKey: "transcriptPath",
      start: { exists: false, error: "ENOENT" },
      sizes: [[0, null]],
      changes: [],
      later: { exists: false, error: "ENOENT", sameAsStart: false },
    });
    expect(result.none.record).toMatchObject({
      pathKey: null,
      start: { exists: false, error: "no transcript path in the payload" },
      later: { exists: false, error: "no transcript path in the payload", sameAsStart: false },
    });
    expect(result.none.stdout).toBe("{}\n");
  });

  it("keeps the file again when it grows after the first read", () => {
    const { record } = result.grows;
    const whole = Buffer.from(fileText(PASCAL));
    expect(record.start).toMatchObject({ exists: true, bytes: bytes.length });
    expect(kept(runs.grows, record.start).equals(bytes)).toBe(true);
    expect(record.later).toMatchObject({
      exists: true,
      bytes: whole.length,
      sameAsStart: false,
      file: `${record.id}.later.jsonl`,
    });
    expect(kept(runs.grows, record.later).equals(whole)).toBe(true);
    // The change itself, with its time since the first read, and the file as it then stood.
    expect(record.sizes).toEqual([
      [0, bytes.length],
      [expect.any(Number), whole.length],
    ]);
    expect(record.changes).toMatchObject([{ exists: true, bytes: whole.length, file: `${record.id}.change1.jsonl` }]);
    expect(kept(runs.grows, record.changes[0]).equals(whole)).toBe(true);
    expect(record.changes[0].ms).toBeLessThan(1500);
  });

  it("holds its first read back by the delay it is given", () => {
    const { record } = result.delayed;
    expect(record.start.at - record.stdinAt).toBeGreaterThanOrEqual(395);
    expect(result.camel.record.start.at - result.camel.record.stdinAt).toBeLessThan(395);
  });

  it("blocks the first top-level stop in top-once with the reason, and no subagent's", () => {
    const calls = result.blocks;
    expect(calls.map(({ record }) => [record.subagent, record.blocked])).toEqual([
      [true, false],
      [true, false],
      [false, true],
      [false, false],
    ]);
    expect(calls.map(({ stdout }) => JSON.parse(stdout))).toEqual([{}, {}, { decision: "block", reason: REASON }, {}]);
    expect(calls[2].record.answer).toEqual({ decision: "block", reason: REASON });
    expect(calls[3].records).toHaveLength(4);
  });
});

describe("the runner", () => {
  const source = readFileSync(RUNNER, "utf8");
  const at = (needle) => {
    const index = source.indexOf(needle);
    expect(index, needle).toBeGreaterThan(-1);
    return index;
  };

  it("checks the scratch install and makes its run folder before Copilot starts for --version", () => {
    expect(at("assertScratchInstall(BIN, prefix, npmGlobalModules());")).toBeLessThan(
      at('const run = freshRunFolder(scratch, "copilot-stop-transcript");'),
    );
    expect(at('const run = freshRunFolder(scratch, "copilot-stop-transcript");')).toBeLessThan(
      at("copilotVersion(BIN, run,"),
    );
    expect(source.match(/copilotVersion\(/g)).toHaveLength(1);
  });

  it("starts Copilot for --version in offline mode too, with the setting every session's start gets", () => {
    expect(source).toContain('const OFFLINE = Object.freeze({ COPILOT_OFFLINE: "true" });');
    expect(source).toContain("const BUILD = copilotVersion(BIN, run, { extra: { ...OFFLINE } });");
    // One builder for every session's start (scripts/copilot-runner-launches.test.mjs pins its use and its order).
    expect(source.match(/copilotEnvironment\(/g)).toHaveLength(1);
    expect(source.match(/\.\.\.OFFLINE\b/g)).toHaveLength(2);
  });

  it("checks each process's logs for an account and for offline mode before the next process, and exits 5", () => {
    const loop = source.slice(
      at("for (const [index, part] of spec.runs.entries())"),
      at('const log = join(paths.records, "records.jsonl");'),
    );
    expect(loop).toContain("account = assertNoCopilotAccount(paths.home, `stop-transcript ${label}`);");
    expect(loop).toContain("const offline = offlineIndicators(processLogs(paths.home));");
    expect(loop).toMatch(
      /if \(account\.failed !== undefined \|\| !offline\.offlineMode\) \{\s*discarded = \{ session: label, account, offline \};\s*break;\s*\}/,
    );
    // A discarded session ends the case, the repeats and the run.
    expect(source).toContain("round <= repeat && discarded === undefined;");
    expect(source).toMatch(/\n {2}if \(discarded !== undefined\) break;\n\}/);
    expect(source).toContain("if (discarded !== undefined) process.exit(ACCOUNT_CHECK_EXIT);");
    expect(ACCOUNT_CHECK_EXIT).toBe(5);
    expect(ACCOUNT_CHECK_EXIT).toBe(STOP_PREVENT_ACCOUNT_CHECK_EXIT);
  });

  it("takes --scratch as the other Copilot runners do, and passes no login on", () => {
    expect(source).toContain("const first = takeScratch(process.argv.slice(2));");
    expect(source).not.toMatch(/GITHUB_TOKEN|GH_TOKEN|--pass|takePass|pass:/);
  });

  it("writes the hook program and hands it its record folder as an argument, never in HKN_CAPTURE_DIR", () => {
    expect(source).toContain('writeFileSync(hook, STOP_TRANSCRIPT_HOOK_SOURCE, "utf8");');
    expect(source).toContain(
      'exec: "node", args: [hook, records, name, mode, reason, String(hookDelay)], timeoutSec: 30',
    );
    expect(source).toContain('const records = join(root, "records");');
    expect(source).not.toMatch(/HKN_CAPTURE_DIR/);
  });
});
