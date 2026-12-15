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

describe("withReportedModel (ADR-0049)", () => {
  const sources = {
    "model.request.before.model.id": ["context", "title"],
    "model.request.before.model.provider": ["context"],
  };

  it("sets each part only from a source declared for it, verbatim", () => {
    expect(withReportedModel(event("context"), sources, { id: " M/1 ", provider: "p" }).model).toEqual({
      id: " M/1 ",
      provider: "p",
    });
    // title fills the id but not the provider.
    expect(withReportedModel(event("title"), sources, { id: "m", provider: "p" }).model).toEqual({ id: "m" });
    // Not a source, no sources, or another event's: nothing.
    expect(withReportedModel(event("generate"), sources, { id: "m" }).model).toBeUndefined();
    expect(withReportedModel(event("context"), undefined, { id: "m" }).model).toBeUndefined();
    expect(
      withReportedModel(event("context"), { "turn.stop.model.id": ["context"] }, { id: "m" }).model,
    ).toBeUndefined();
  });

  it("sets nothing without a string id, and leaves raw as it was", () => {
    const original = event("context");
    expect(withReportedModel(original, sources, { provider: "p" })).toBe(original);
    expect(withReportedModel(original, sources, { id: 1 }).model).toBeUndefined();
    const filled = withReportedModel(original, sources, { id: "m", provider: 2 });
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
