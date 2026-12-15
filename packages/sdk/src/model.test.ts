import { describe, expect, it } from "vitest";

import type { HookEvent } from "./events.js";
import { canonicalField, fieldEvent, fieldPath, fieldsForEvent, isEventFieldId, isModelField } from "./fields.js";
import { withReportedModel } from "./model.js";
import { baseHookEventSchema } from "./schemas.js";

const event = (nativeEvent: string): HookEvent => ({
  schemaVersion: 1,
  event: "model.request.before",
  harness: { id: "fake", nativeEvent },
  session: { cwd: "/w" },
  correlation: {},
  raw: { model: { id: "m", providerID: "p" } },
});

const reads = (id: unknown, provider?: unknown) => ({ id: () => id, provider: () => provider });
const throwing = () => {
  throw new Error("read a native model path on an ineligible event");
};

describe("withReportedModel (ADR-0049)", () => {
  const sources = {
    "model.request.before.model.id": ["context", "title"],
    "model.request.before.model.provider": ["context"],
  };

  it("sets each part only from a source declared for it, verbatim", () => {
    expect(withReportedModel(event("context"), sources, reads(" M/1 ", "p")).model).toEqual({
      id: " M/1 ",
      provider: "p",
    });
    // title fills the id but not the provider.
    expect(withReportedModel(event("title"), sources, reads("m", "p")).model).toEqual({ id: "m" });
    // Not a source, no sources, or another event's: nothing.
    expect(withReportedModel(event("generate"), sources, reads("m")).model).toBeUndefined();
    expect(withReportedModel(event("context"), undefined, reads("m")).model).toBeUndefined();
    expect(
      withReportedModel(event("context"), { "turn.stop.model.id": ["context"] }, reads("m")).model,
    ).toBeUndefined();
  });

  it("reads no native model path where the event is not eligible", () => {
    expect(() => withReportedModel(event("generate"), sources, { id: throwing, provider: throwing })).not.toThrow();
    expect(() => withReportedModel(event("context"), undefined, { id: throwing })).not.toThrow();
    // title is no source of the provider, so its reader never runs.
    expect(withReportedModel(event("title"), sources, { id: () => "m", provider: throwing }).model).toEqual({
      id: "m",
    });
  });

  it("sets nothing without a string id, and leaves raw as it was", () => {
    const original = event("context");
    expect(withReportedModel(original, sources, reads(undefined, "p"))).toBe(original);
    expect(withReportedModel(original, sources, reads(1)).model).toBeUndefined();
    const filled = withReportedModel(original, sources, reads("m", 2));
    expect(filled.model).toEqual({ id: "m" });
    expect(filled.raw).toBe(original.raw);
    expect(original.model).toBeUndefined();
  });
});

describe("the model fields (ADR-0049)", () => {
  it("are registered on every event, and spelled apart from the event names", () => {
    expect(fieldsForEvent("session.end")).toEqual(expect.arrayContaining(["model.id", "model.provider"]));
    expect(isEventFieldId("model.request.before.model.id")).toBe(true);
    expect(canonicalField("model.request.before", "model.id")).toBe("model.request.before.model.id");
    expect(fieldPath("model.request.before.model.provider")).toBe("model.provider");
    expect(fieldEvent("model.request.before.model.id")).toBe("model.request.before");
    expect(isModelField("turn.stop.model.id")).toBe(true);
    expect(isModelField("turn.stop.lastMessage")).toBe(false);
  });

  it("take an id, an optional provider, and nothing else, in the strict envelope schema", () => {
    const base = { ...event("context") };
    expect(baseHookEventSchema.safeParse({ ...base, model: { id: "m", provider: "p" } }).success).toBe(true);
    expect(baseHookEventSchema.safeParse({ ...base, model: { id: "m" } }).success).toBe(true);
    expect(baseHookEventSchema.safeParse({ ...base, model: { provider: "p" } }).success).toBe(false);
    expect(baseHookEventSchema.safeParse({ ...base, model: { id: "m", name: "n" } }).success).toBe(false);
    expect(baseHookEventSchema.safeParse({ ...base, model: "m" }).success).toBe(false);
  });
});
