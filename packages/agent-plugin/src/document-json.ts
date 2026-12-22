import { isBoxedPrimitive } from "node:util/types";

// The standard documents have no numeric fields of their own, but an
// extension can use a 64-bit ID or a decimal outside JavaScript's range.
// Keep ordinary numbers in the public model. Track only spellings that
// would change, on their original holder so filtering handlers or moving
// an extension to a new document cannot mix up their values.
const numberSources = new WeakMap<object, Map<string, string>>();

// A reviver or replacer lowers V8's nesting limit, including for an
// otherwise ignored field in a 1.0 manifest. Walk two ordinary parses
// iteratively instead. Match by key, not position: integer-like property
// names can enumerate in a different order from the source text.
type Container = Record<string, unknown>;

function rememberNumbers(model: unknown, copy: unknown) {
  const pending: [unknown, unknown][] = [[model, copy]];
  while (pending.length) {
    const [original, counterpart] = pending.pop()!;
    if (!original || typeof original !== "object" || !counterpart || typeof counterpart !== "object") continue;
    const holder = original as Container;
    const other = counterpart as Container;
    for (const [key, value] of Object.entries(holder)) {
      if (!Object.hasOwn(other, key)) continue;
      const token = other[key];
      if (typeof value === "number" && typeof token === "string") {
        const fields = numberSources.get(holder);
        if (fields) fields.set(key, token);
        else numberSources.set(holder, new Map([[key, token]]));
      } else if (value && typeof value === "object") pending.push([value, token]);
    }
  }
}

export type DuplicateKeys = WeakMap<object, Set<string>>;

// JSON.parse keeps only the last value for a key. Walk the validated text
// alongside the model so the caller can reject an ambiguous member at its
// own recovery boundary. Only a string followed by a colon names a key.
function collectDuplicateKeys(text: string, model: unknown) {
  const duplicates: DuplicateKeys = new WeakMap();
  // A legacy reader can tolerate the same version twice, but must never
  // select a version by property order. Account for non-string values too.
  let schemas = 0;
  let matchingSchemas = 0;
  type Frame = { holder: Container | undefined; key: string | number; seen: Set<string> };
  const stack: Frame[] = [];
  let frame: Frame = { holder: { "": model }, key: "", seen: new Set() };
  for (const [token, name, colon] of text.matchAll(/("[^"\\]*(?:\\.[^"\\]*)*")(\s*:)?|[[\]{},]/g)) {
    if (token === "{" || token === "[") {
      const { holder, key } = frame;
      const child = holder && Object.hasOwn(holder, key) ? holder[key] : undefined;
      stack.push(frame);
      frame = {
        holder: child && typeof child === "object" ? (child as Container) : undefined,
        key: 0,
        seen: new Set(),
      };
    } else if (token === "}" || token === "]") {
      frame = stack.pop()!;
    } else if (token === "," && typeof frame.key === "number") {
      frame.key++;
    } else if (colon && frame.holder) {
      const key: string = JSON.parse(name!);
      if (stack.length === 1 && key === "$schema") schemas++;
      if (frame.seen.has(key)) {
        const repeated = duplicates.get(frame.holder) ?? new Set<string>();
        repeated.add(key);
        duplicates.set(frame.holder, repeated);
      }
      frame.seen.add(key);
      frame.key = key;
    } else if (
      name &&
      stack.length === 1 &&
      frame.key === "$schema" &&
      JSON.parse(name) === frame.holder?.["$schema"]
    ) {
      matchingSchemas++;
    }
  }
  return { duplicates, conflictingSchema: schemas > 1 && matchingSchemas !== schemas };
}

export function parseDocumentJson(contents: Uint8Array) {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(contents);
  const model: unknown = JSON.parse(text);
  const document = { value: model, ...collectDuplicateKeys(text, model) };
  // Only tokenize valid JSON. Skip entire strings, including escaped
  // quotes, and quote numbers that would not survive a Number round trip.
  const quoted = text.replace(/"[^"\\]*(?:\\.[^"\\]*)*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g, (token) =>
    token.startsWith('"') || String(Number(token)) === token ? token : `"${token}"`,
  );
  if (quoted !== text) rememberNumbers(model, JSON.parse(quoted));
  return document;
}

// Node 22 supports rawJSON; our TS lib targets ES2022.
const json = JSON as JSON & { isRawJSON(value: unknown): boolean };

// Leave containers for the iterative writer. Delegate escaping and ordinary
// scalar formatting to JSON.stringify, including values edited by a caller.
function member(holder: Container, key: string): object | string | undefined {
  let value = holder[key];
  if (typeof value === "number") {
    const token = numberSources.get(holder)?.get(key);
    if (token !== undefined && Object.is(Number(token), value)) return token;
  }
  // Only library edits can introduce a method. A loaded "toJSON" key is data.
  if (value && typeof value === "object") {
    const method = (value as Container)["toJSON"];
    if (typeof method === "function") value = Reflect.apply(method, value, [key]);
  }
  if (value && typeof value === "object" && !json.isRawJSON(value) && !isBoxedPrimitive(value)) return value;
  return JSON.stringify(value);
}

// The reader can accept deeper extensions than JSON.stringify can write.
// Keep ordinary documents indented by two spaces. Switch to compact JSON
// after 32 levels so a long chain doesn't require quadratic whitespace.
export function stringifyDocumentJson(document: object): string {
  const parts: string[] = [];
  const ancestors = new Set<object>();
  const stack: {
    holder: Container;
    keys: Iterator<string | number>;
    indent: string;
    wrote: boolean;
  }[] = [];
  function open(value: object) {
    if (ancestors.has(value)) throw new TypeError("Converting circular structure to JSON");
    ancestors.add(value);
    const array = Array.isArray(value);
    const keys = array ? Array.prototype.keys.call(value) : Object.keys(value).values();
    const indent = stack.length < 32 ? "\n" + "  ".repeat(stack.length) : "";
    parts.push(array ? "[" : "{");
    stack.push({ holder: value as Container, keys, indent, wrote: false });
  }
  open(document);
  while (stack.length) {
    const frame = stack.at(-1)!;
    const { holder, keys, indent } = frame;
    const next = keys.next();
    if (next.done) {
      if (frame.wrote) parts.push(indent);
      parts.push(Array.isArray(holder) ? "]" : "}");
      ancestors.delete(holder);
      stack.pop();
      continue;
    }
    const key = next.value;
    const item = member(holder, String(key));
    if (item === undefined && typeof key === "string") continue;
    if (frame.wrote) parts.push(",");
    if (indent) parts.push(indent, "  ");
    if (typeof key === "string") parts.push(JSON.stringify(key), indent ? ": " : ":");
    frame.wrote = true;
    if (typeof item === "object") open(item);
    else parts.push(item ?? "null");
  }
  return parts.join("");
}
