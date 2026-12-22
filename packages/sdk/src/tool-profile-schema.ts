import * as z from "zod/v4";

import { copyReportedObject } from "./json.js";
import type { ToolProfile } from "./tools.js";

// A Zod record would silently strip "__proto__". Keep opaque keys and
// detach each occurrence separately, just as JSON decoding does.
function reportedObject(numbers: "finite" | "decoded") {
  return z.transform((value, ctx) => {
    const state: { stoppedAt?: string } = {};
    const copy = copyReportedObject(value, state, numbers);
    if (copy !== undefined) return copy;
    const numeric = numbers === "finite" ? "finite numbers" : "numbers";
    ctx.addIssue({
      code: "custom",
      message: state.stoppedAt
        ? `Invalid JSON data at ${state.stoppedAt}. Use null, booleans, ${numeric}, strings, arrays or plain objects.`
        : "Expected a JSON object at $.",
    });
    return z.NEVER;
  });
}

/** Object fixtures supply data directly, before the protocol decoder. */
export const reportedObjectSchema = /* @__PURE__ */ reportedObject("finite");

// Both the wire projection and its SDK schema describe decoded MCP data.
// A numeric overflow must not hide the tool name from a guard (ADR-0063).
const mcpObject = /* @__PURE__ */ reportedObject("decoded");

/** The canonical schema is closed. A wire reader ignores additive fields
 * recursively (§7.3.3), but never drops individual operations or items. */
function profiles(strict: boolean) {
  const object = <T extends z.ZodRawShape>(shape: T) => (strict ? z.strictObject(shape) : z.object(shape));
  const path = z.string().refine((s) => !s.includes("\0") && /^(?:\/|[a-z]:[\\/]|\\\\[^\\]+\\[^\\]+)/i.test(s));
  const url = z.string().refine((s) => /^https?:\/\/[^\s/\\?#]/i.test(s) && !/\s/.test(s) && URL.canParse(s));
  const operation = z.union([
    object({ kind: z.enum(["edit", "write", "delete"]), path }).readonly(),
    object({ kind: z.literal("move"), from: path, to: path }).readonly(),
  ]);
  const text = object({ type: z.literal("text"), text: z.string() }).readonly();
  const binary = object({ type: z.literal("binary"), media_type: z.string().min(1), data: z.base64() }).readonly();
  const item = object({ url: z.string().min(1), title: z.string(), snippet: z.string().optional() }).readonly();
  const failure = object({ error: z.string() }).readonly();
  // Both keys are known: stripping one branch's discriminator would turn a
  // conflicting result into a success or a failure depending on union order.
  const outcome = <T extends z.ZodType>(key: string, success: T) =>
    z
      .unknown()
      .refine((v) => !(v && typeof v === "object" && Object.hasOwn(v, key) && Object.hasOwn(v, "error")))
      .pipe(z.union([success, failure]));
  const profile = <N extends string, I extends z.ZodRawShape, R extends z.ZodType>(name: N, input: I, result: R) =>
    object({ name: z.literal(name), input: object(input).readonly(), result: result.optional() });
  return z
    .discriminatedUnion("name", [
      profile("mcp", { name: z.string(), arguments: mcpObject }, mcpObject),
      profile("shell", { command: z.string() }, object({ output: z.string(), exit_code: z.number().int() }).readonly()),
      profile(
        "file.read",
        { path },
        outcome("content", object({ content: z.array(z.union([text, binary])).readonly() }).readonly()),
      ),
      profile(
        "file.modify",
        { operations: z.array(operation).min(1).readonly() },
        object({ error: z.string().optional() }).readonly(),
      ),
      profile(
        "web.fetch",
        { url },
        object({ status_code: z.number().int().min(100).max(599), content: z.array(text).readonly() }).readonly(),
      ),
      profile(
        "web.search",
        { queries: z.array(z.string()).min(1).readonly() },
        outcome("items", object({ items: z.array(item).readonly() }).readonly()),
      ),
    ])
    .readonly();
}

export const toolProfileSchema = /* @__PURE__ */ z.lazy(() => profiles(true));
const wireProfile = /* @__PURE__ */ z.lazy(() => profiles(false));

/** Unknown or incomplete projections leave the whole native call available. */
export function readToolProfile(value: unknown, event: "PreToolUse" | "PostToolUse"): ToolProfile | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const { name, input, result } = value as Record<string, unknown>;
  if (event === "PostToolUse" && result === undefined) return;
  const parsed = wireProfile.safeParse(event === "PreToolUse" ? { name, input } : { name, input, result });
  // JSON has no explicit undefined. The schema twin in schemas.ts checks
  // every member modulo Zod's extra undefined on optional properties.
  if (parsed.success) return parsed.data as ToolProfile;
}
