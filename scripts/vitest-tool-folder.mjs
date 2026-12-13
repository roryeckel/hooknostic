// After each test file, remove the tool folder (toolFolder's hkn-tool-*) its
// worker made. A Vitest worker is ended without an `exit` event, so the
// removal toolFolder registers for that event never runs there, and every
// worker that started a tool used to leave its folder in the temp folder.
import { afterAll } from "vitest";

import { releaseToolFolder } from "./isolated-launch.mjs";

afterAll(() => releaseToolFolder());
