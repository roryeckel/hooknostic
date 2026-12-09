// Pure helpers for the harness-watch surface lane (scripts/harness-surface.mjs).
//
// Everything here reads published package bytes or declaration files; nothing
// loads or runs harness code. The TypeScript checker parses `.d.ts` files, and
// the byte scanners find JSON text inside tarballs and binaries.
//
// A surface is plain JSON: objects keyed by name, string arrays for name lists,
// and type descriptors (below). `stableStringify` sorts every object's keys, so
// a snapshot is byte-identical across runs and platforms, and formatting-only
// upstream changes (whitespace, member order, doc comments) never show.
//
// Type descriptor: a string ("string", "\"allow\" | \"deny\"", "Foo[]", a named
// type's text, or "function"), or an object:
//   { fields: { <name>: { type, optional?, readonly? } }, closed? }  an object
//   { anyOf: [descriptor, ...] }                                    a union with object members
//   { array: descriptor }                                           an array of objects
import { Buffer } from "node:buffer";

import ts from "typescript";

// ---------------------------------------------------------------------------
// Canonical JSON
// ---------------------------------------------------------------------------

/** Deep copy with every object's keys sorted; undefined members dropped. */
export function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) out[key] = canonicalize(value[key]);
    }
    return out;
  }
  return value;
}

/** The snapshot file format: sorted keys, two-space indent, trailing newline. */
export const stableStringify = (value) => `${JSON.stringify(canonicalize(value), null, 2)}\n`;

const sortKey = (value) => JSON.stringify(canonicalize(value));

/** Sorted, de-duplicated copy (by canonical JSON for non-strings). */
export function sortedUnique(values) {
  const byKey = new Map();
  for (const value of values) byKey.set(sortKey(value), value);
  return [...byKey.keys()].sort().map((key) => byKey.get(key));
}

// ---------------------------------------------------------------------------
// Unions and compaction
// ---------------------------------------------------------------------------

/** A union of descriptors: nested unions flatten, duplicates collapse. */
export function unionOf(members) {
  const flat = [];
  for (const member of members) {
    if (member !== null && typeof member === "object" && Array.isArray(member.anyOf)) flat.push(...member.anyOf);
    else flat.push(member);
  }
  const unique = sortedUnique(flat);
  return unique.length === 1 ? unique[0] : { anyOf: unique };
}

/**
 * Final form of a descriptor: a union whose members are all strings becomes
 * one "a | b" string (one diff line shows the old and new member set), and an
 * array of a string descriptor becomes "T[]".
 */
export function compact(desc) {
  if (typeof desc === "string" || desc === null || typeof desc !== "object") return desc;
  if (Array.isArray(desc.anyOf)) {
    const members = sortedUnique(desc.anyOf.map(compact));
    if (members.every((member) => typeof member === "string")) return members.join(" | ");
    return members.length === 1 ? members[0] : { anyOf: members };
  }
  if (desc.array !== undefined) {
    const inner = compact(desc.array);
    if (typeof inner === "string") return inner.includes(" | ") ? `(${inner})[]` : `${inner}[]`;
    return { array: inner };
  }
  if (desc.fields !== undefined) {
    const fields = {};
    for (const [name, field] of Object.entries(desc.fields)) fields[name] = { ...field, type: compact(field.type) };
    return { ...desc, fields };
  }
  return desc;
}

/** Fields of `desc` that `base` does not declare identically (shared envelope fields drop out). */
export function withoutFields(desc, base) {
  if (desc?.fields === undefined || base?.fields === undefined) return desc;
  const fields = {};
  for (const [name, field] of Object.entries(desc.fields)) {
    if (base.fields[name] === undefined || sortKey(base.fields[name]) !== sortKey(field)) fields[name] = field;
  }
  return { ...desc, fields };
}

// ---------------------------------------------------------------------------
// Tarballs and binaries
// ---------------------------------------------------------------------------

function parseOctal(field) {
  // GNU base-256 for sizes beyond the octal field (not seen in npm tarballs).
  if (field[0] & 0x80) {
    let value = 0n;
    for (const byte of field.subarray(1)) value = (value << 8n) | BigInt(byte);
    return Number(value);
  }
  const text = field.toString("latin1").replace(/\0.*$/s, "").trim();
  return text === "" ? 0 : Number.parseInt(text, 8);
}

function paxPath(data) {
  const text = data.toString("utf8");
  let at = 0;
  while (at < text.length) {
    const space = text.indexOf(" ", at);
    if (space < 0) break;
    const length = Number(text.slice(at, space));
    if (!Number.isInteger(length) || length <= 0) break;
    const record = text.slice(space + 1, at + length - 1);
    if (record.startsWith("path=")) return record.slice(5);
    at += length;
  }
  return undefined;
}

/** Entries of an uncompressed tar archive (ustar, GNU long names, pax paths). */
export function* tarEntries(buffer) {
  let offset = 0;
  let longName;
  let pax;
  while (offset + 512 <= buffer.length) {
    const header = buffer.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const text = (start, length) => {
      const raw = header.subarray(start, start + length);
      const end = raw.indexOf(0);
      return raw.subarray(0, end < 0 ? length : end).toString("utf8");
    };
    const size = parseOctal(header.subarray(124, 136));
    const type = header[156] === 0 ? "0" : String.fromCharCode(header[156]);
    let name = text(0, 100);
    if (text(257, 6).startsWith("ustar")) {
      const prefix = text(345, 155);
      if (prefix !== "") name = `${prefix}/${name}`;
    }
    const start = offset + 512;
    const data = buffer.subarray(start, start + size);
    offset = start + Math.ceil(size / 512) * 512;
    if (type === "L") {
      longName = data.toString("utf8").replace(/\0.*$/s, "");
      continue;
    }
    if (type === "x") {
      pax = paxPath(data);
      continue;
    }
    if (type === "g") continue;
    yield { name: pax ?? longName ?? name, type, data };
    pax = undefined;
    longName = undefined;
  }
}

/**
 * A Node single-executable-application asset. The SEA blob serializes its
 * asset map as (size_t key length, key bytes, size_t value length, value
 * bytes); requiring the 8 bytes before the key to hold the key's own length
 * rejects every other occurrence of the name, such as the loader's string
 * literal that asks for it.
 */
export function findSeaAsset(buffer, key) {
  const needle = Buffer.from(key, "utf8");
  let at = buffer.indexOf(needle);
  while (at >= 0) {
    const valueAt = at + needle.length;
    if (at >= 8 && valueAt + 8 <= buffer.length && buffer.readBigUInt64LE(at - 8) === BigInt(needle.length)) {
      const size = buffer.readBigUInt64LE(valueAt);
      const start = valueAt + 8;
      if (size > 0n && BigInt(start) + size <= BigInt(buffer.length)) {
        return buffer.subarray(start, start + Number(size));
      }
    }
    at = buffer.indexOf(needle, at + 1);
  }
  return undefined;
}

const OPEN_BRACE = 0x7b;
const CLOSE_BRACE = 0x7d;
const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const MAX_EMBEDDED_JSON = 1 << 20;

/** End offset (exclusive) of the balanced JSON object starting at `start`, or -1. */
function balancedObjectEnd(buffer, start) {
  let depth = 0;
  let inString = false;
  const limit = Math.min(buffer.length, start + MAX_EMBEDDED_JSON);
  for (let i = start; i < limit; i += 1) {
    const byte = buffer[i];
    if (inString) {
      if (byte === BACKSLASH) i += 1;
      else if (byte === QUOTE) inString = false;
    } else if (byte === QUOTE) inString = true;
    else if (byte === OPEN_BRACE) depth += 1;
    else if (byte === CLOSE_BRACE) {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

/** Codex's generated hook wire schemas are titled `<event>.command.input|output`. */
export const CODEX_SCHEMA_TITLE = /^[a-z][a-z-]*\.command\.(?:input|output)$/;

/**
 * JSON Schemas embedded verbatim in a binary, keyed by `title`. A candidate
 * is an object whose first key is `$schema`; it must parse, and its title
 * must match `titlePattern`. Two different schemas under one title throw.
 */
export function scanEmbeddedSchemas(buffer, titlePattern = CODEX_SCHEMA_TITLE) {
  const needle = Buffer.from('"$schema"');
  const found = new Map();
  for (let at = buffer.indexOf(needle); at >= 0; at = buffer.indexOf(needle, at + needle.length)) {
    const start = buffer.lastIndexOf(OPEN_BRACE, at);
    if (
      start < 0 ||
      buffer
        .subarray(start + 1, at)
        .toString("latin1")
        .trim() !== ""
    )
      continue;
    const end = balancedObjectEnd(buffer, start);
    if (end < 0) continue;
    let schema;
    try {
      schema = JSON.parse(buffer.subarray(start, end).toString("utf8"));
    } catch {
      continue;
    }
    if (typeof schema?.title !== "string" || !titlePattern.test(schema.title)) continue;
    const previous = found.get(schema.title);
    if (previous !== undefined && sortKey(previous) !== sortKey(schema)) {
      throw new Error(`two different embedded schemas are titled ${schema.title}`);
    }
    found.set(schema.title, schema);
  }
  return found;
}

// ---------------------------------------------------------------------------
// JSON Schema descriptors
// ---------------------------------------------------------------------------

const MAX_SCHEMA_DEPTH = 6;

function resolveRef(ref, root) {
  const match = /^#\/(definitions|\$defs)\/(.+)$/.exec(ref);
  if (match === null) return undefined;
  return root?.[match[1]]?.[match[2].replaceAll("~1", "/").replaceAll("~0", "~")];
}

/** Descriptor of a JSON Schema (draft-07 subset: refs, enums, unions, objects, arrays). */
export function describeJsonSchema(schema, root = schema, depth = 0, refs = []) {
  return compact(describeSchemaNode(schema, root, depth, refs));
}

function describeSchemaNode(schema, root, depth, refs) {
  if (schema === true || schema === undefined) return "unknown";
  if (schema === false) return "never";
  if (typeof schema.$ref === "string") {
    const name = schema.$ref.replace(/^#\/(?:definitions|\$defs)\//, "");
    const target = resolveRef(schema.$ref, root);
    if (target === undefined || refs.includes(schema.$ref) || depth >= MAX_SCHEMA_DEPTH) return name;
    return describeSchemaNode(target, root, depth, [...refs, schema.$ref]);
  }
  if (Array.isArray(schema.enum)) return unionOf(schema.enum.map((value) => JSON.stringify(value)));
  if (schema.const !== undefined) return JSON.stringify(schema.const);
  for (const key of ["anyOf", "oneOf"]) {
    if (Array.isArray(schema[key])) return unionOf(schema[key].map((s) => describeSchemaNode(s, root, depth, refs)));
  }
  if (Array.isArray(schema.allOf)) {
    // schemars wraps a described $ref as allOf: [ref]; one member is that member.
    if (schema.allOf.length === 1) return describeSchemaNode(schema.allOf[0], root, depth, refs);
    return { allOf: sortedUnique(schema.allOf.map((s) => compact(describeSchemaNode(s, root, depth, refs)))) };
  }
  const types = Array.isArray(schema.type) ? schema.type : schema.type === undefined ? [] : [schema.type];
  if (types.length === 0 && schema.properties !== undefined) types.push("object");
  if (types.length === 0) return "unknown";
  return unionOf(
    types.map((type) => {
      if (type === "object") return describeSchemaObject(schema, root, depth, refs);
      if (type === "array") {
        const items = depth >= MAX_SCHEMA_DEPTH ? "unknown" : describeSchemaNode(schema.items, root, depth + 1, refs);
        return { array: items };
      }
      return type;
    }),
  );
}

function describeSchemaObject(schema, root, depth, refs) {
  if (depth >= MAX_SCHEMA_DEPTH) return "object";
  const required = new Set(schema.required ?? []);
  const fields = {};
  for (const [name, property] of Object.entries(schema.properties ?? {})) {
    fields[name] = { type: compact(describeSchemaNode(property, root, depth + 1, refs)) };
    if (!required.has(name)) fields[name].optional = true;
  }
  const desc = { fields };
  if (schema.additionalProperties === false) desc.closed = true;
  else if (schema.additionalProperties !== undefined && schema.additionalProperties !== true) {
    desc.additional = compact(describeSchemaNode(schema.additionalProperties, root, depth + 1, refs));
  }
  return desc;
}

// ---------------------------------------------------------------------------
// TypeScript declaration descriptors
// ---------------------------------------------------------------------------

const TYPE_TEXT_FLAGS =
  ts.TypeFormatFlags.NoTruncation |
  ts.TypeFormatFlags.UseAliasDefinedOutsideCurrentScope |
  ts.TypeFormatFlags.WriteArrayAsGenericType;

/** Nested anonymous object types expand this many levels below a root type. */
export const MAX_TYPE_DEPTH = 2;

/**
 * A type checker over declaration files only. No emit, no lib checking, and
 * no automatic `@types`: the reader sees exactly the files reachable from
 * `rootFiles` through their imports. Nothing is executed.
 */
export function createTypeReader(rootFiles) {
  const options = {
    noEmit: true,
    strict: true,
    skipLibCheck: true,
    types: [],
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    allowImportingTsExtensions: true,
    lib: ["lib.es2023.d.ts", "lib.dom.d.ts"],
  };
  const program = ts.createProgram(rootFiles, options);
  const checker = program.getTypeChecker();

  const sourceFile = (file) => {
    const found = program.getSourceFile(file);
    if (found === undefined) throw new Error(`declaration file not loaded: ${file}`);
    return found;
  };

  const resolve = (symbol) => (symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol);

  /** Exported declarations of a module: types by declared type, values by value type. */
  const exportsOf = (file) => {
    const moduleSymbol = checker.getSymbolAtLocation(sourceFile(file));
    const out = new Map();
    if (moduleSymbol === undefined) return out;
    for (const exported of checker.getExportsOfModule(moduleSymbol)) {
      const symbol = resolve(exported);
      const kind =
        symbol.flags & ts.SymbolFlags.Interface
          ? "interface"
          : symbol.flags & ts.SymbolFlags.TypeAlias
            ? "type"
            : symbol.flags & ts.SymbolFlags.Class
              ? "class"
              : "value";
      const isType = kind !== "value";
      out.set(exported.name, {
        symbol,
        kind,
        isType,
        type: isType ? checker.getDeclaredTypeOfSymbol(symbol) : checker.getTypeOfSymbol(symbol),
      });
    }
    return out;
  };

  /** A declaration in a file, exported or not (an unexported alias such as OpenCode's EventType). */
  const localType = (file, name) => {
    for (const statement of sourceFile(file).statements) {
      if (
        (ts.isTypeAliasDeclaration(statement) || ts.isInterfaceDeclaration(statement)) &&
        statement.name.text === name
      ) {
        return checker.getTypeAtLocation(statement.name);
      }
    }
    return undefined;
  };

  const typeText = (type) => checker.typeToString(type, undefined, TYPE_TEXT_FLAGS).replace(/import\("[^"]*"\)\./g, "");

  const isNamed = (type) => {
    if (type.aliasSymbol !== undefined) return true;
    const name = type.getSymbol()?.getName();
    return name !== undefined && name !== "__type" && name !== "__object";
  };

  const isSimple = (type) =>
    Boolean(
      type.flags &
      (ts.TypeFlags.StringLike |
        ts.TypeFlags.NumberLike |
        ts.TypeFlags.BooleanLike |
        ts.TypeFlags.BigIntLike |
        ts.TypeFlags.Null |
        ts.TypeFlags.Undefined |
        ts.TypeFlags.Void |
        ts.TypeFlags.Any |
        ts.TypeFlags.Unknown |
        ts.TypeFlags.Never),
    );

  /**
   * A named type's name with its type arguments, where an argument is
   * spelled out only if it is a primitive, a literal or itself a name: a
   * dependency's internals (a schema library's generics, say) would
   * otherwise make the snapshot change with versions the harness did not.
   */
  const nameOf = (type, depth = 0) => {
    const symbol = type.aliasSymbol ?? type.getSymbol();
    const args = type.aliasSymbol ? (type.aliasTypeArguments ?? []) : type.target ? checker.getTypeArguments(type) : [];
    const argument = (arg) => {
      if (isSimple(arg)) return describe(arg, MAX_TYPE_DEPTH, false);
      if (arg.isUnion() && arg.types.every(isSimple))
        return compact(unionOf(arg.types.map((t) => describe(t, 0, false))));
      if (isNamed(arg) && depth < 1) return nameOf(arg, depth + 1);
      return "…";
    };
    const name = symbol?.getName() ?? typeText(type);
    return args.length === 0 ? name : `${name}<${args.map(argument).join(", ")}>`;
  };

  /** `{ [key: string]: V }` for an object type that has only index signatures. */
  const indexText = (type, depth) =>
    `{ ${checker
      .getIndexInfosOfType(type)
      .map((info) => {
        const value = describe(info.type, depth, false);
        return `[key: ${typeText(info.keyType)}]: ${typeof value === "string" ? value : "object"}`;
      })
      .join("; ")} }`;

  /** Descriptor of union members, with the true|false pair folded back into `boolean`. */
  const describeUnion = (members, depth, expand) => {
    const hasTrue = members.some((m) => m.flags & ts.TypeFlags.BooleanLiteral && m.intrinsicName === "true");
    const hasFalse = members.some((m) => m.flags & ts.TypeFlags.BooleanLiteral && m.intrinsicName === "false");
    const folded = hasTrue && hasFalse;
    const rest = folded ? members.filter((m) => !(m.flags & ts.TypeFlags.BooleanLiteral)) : members;
    const described = rest.map((member) => describe(member, depth, expand));
    return compact(unionOf(folded ? [...described, "boolean"] : described));
  };

  const withoutUndefined = (type) => {
    if (!type.isUnion()) return type.flags & ts.TypeFlags.Undefined ? undefined : type;
    const kept = type.types.filter((member) => !(member.flags & ts.TypeFlags.Undefined));
    if (kept.length === type.types.length) return type;
    return kept.length === 0 ? undefined : { union: kept };
  };

  const isReadonly = (symbol) => {
    if (typeof ts.getCheckFlags === "function" && ts.CheckFlags !== undefined) {
      if (ts.getCheckFlags(symbol) & ts.CheckFlags.Readonly) return true;
    }
    return (symbol.declarations ?? []).some(
      (declaration) => ts.getCombinedModifierFlags(declaration) & ts.ModifierFlags.Readonly,
    );
  };

  const propertyType = (symbol) =>
    typeof checker.getTypeOfSymbol === "function"
      ? checker.getTypeOfSymbol(symbol)
      : checker.getTypeOfSymbolAtLocation(symbol, symbol.valueDeclaration ?? symbol.declarations[0]);

  /** Field descriptors of an object-like type. */
  const fieldsOf = (type, depth) => {
    const fields = {};
    for (const property of checker.getPropertiesOfType(type)) {
      // Symbol-keyed members (`__@iterator@239`) carry checker-internal ids.
      if (property.getName().startsWith("__@")) continue;
      const optional = Boolean(property.flags & ts.SymbolFlags.Optional);
      let desc;
      if (property.flags & ts.SymbolFlags.Method) desc = "function";
      else {
        const raw = propertyType(property);
        const stripped = optional ? withoutUndefined(raw) : raw;
        desc =
          stripped === undefined
            ? "undefined"
            : stripped.union !== undefined
              ? describeUnion(stripped.union, depth, false)
              : describe(stripped, depth, false);
      }
      fields[property.getName()] = { type: compact(desc) };
      if (optional) fields[property.getName()].optional = true;
      if (isReadonly(property)) fields[property.getName()].readonly = true;
    }
    return { fields };
  };

  /**
   * Descriptor of a type. `expand` opens a named object type (and the named
   * members of a union) into its fields; below the root only anonymous
   * object literals open, up to MAX_TYPE_DEPTH, and named types stay names.
   */
  const active = new Set();
  const describe = (type, depth = 0, expand = true) => {
    // A recursive type (`type Json = string | Json[]`) re-enters through a
    // union or an array without going deeper; it ends at its own name.
    if (active.has(type)) return isNamed(type) ? nameOf(type) : "recursive";
    active.add(type);
    try {
      return describeOnce(type, depth, expand);
    } finally {
      active.delete(type);
    }
  };

  const describeOnce = (type, depth, expand) => {
    const flags = type.flags;
    if (flags & ts.TypeFlags.StringLiteral) return JSON.stringify(type.value);
    if (flags & ts.TypeFlags.NumberLiteral) return String(type.value);
    if (flags & ts.TypeFlags.BooleanLiteral) return type.intrinsicName;
    if (flags & (ts.TypeFlags.BigIntLiteral | ts.TypeFlags.TemplateLiteral)) return typeText(type);
    if (flags & ts.TypeFlags.Any) return "any";
    if (flags & ts.TypeFlags.Unknown) return "unknown";
    if (flags & ts.TypeFlags.String) return "string";
    if (flags & ts.TypeFlags.Number) return "number";
    if (flags & ts.TypeFlags.Boolean) return "boolean";
    if (flags & ts.TypeFlags.BigInt) return "bigint";
    if (flags & ts.TypeFlags.ESSymbolLike) return "symbol";
    if (flags & ts.TypeFlags.Void) return "void";
    if (flags & ts.TypeFlags.Undefined) return "undefined";
    if (flags & ts.TypeFlags.Null) return "null";
    if (flags & ts.TypeFlags.Never) return "never";
    if (type.isUnion()) return describeUnion(type.types, depth, expand);
    if (checker.isArrayType(type)) {
      const element = checker.getTypeArguments(type)[0];
      return compact({ array: element === undefined ? "unknown" : describe(element, depth, false) });
    }
    if (checker.isTupleType(type)) return typeText(type);
    // A branded primitive (`string & Brand<"SessionID">`) is that primitive.
    if (type.isIntersection() && type.types.some(isSimple)) {
      return compact(unionOf(type.types.filter(isSimple).map((member) => describe(member, depth, false))));
    }
    if (flags & ts.TypeFlags.Object || type.isIntersection()) {
      const named = isNamed(type);
      if (named && !expand) return nameOf(type);
      const properties = checker.getPropertiesOfType(type);
      if (properties.length === 0 && type.getCallSignatures().length > 0) return "function";
      if (!named && depth >= MAX_TYPE_DEPTH) return "object";
      if (properties.length === 0 && checker.getIndexInfosOfType(type).length > 0) return indexText(type, depth);
      return fieldsOf(type, depth + 1);
    }
    return typeText(type);
  };

  /**
   * String values of a literal union or a tuple of literals (`readonly ['A',
   * 'B']`). A template literal member (`rpc.${string}`) is kept as its text.
   */
  const literalsOf = (type) => {
    const members = checker.isTupleType(type) ? checker.getTypeArguments(type) : type.isUnion() ? type.types : [type];
    const values = [];
    for (const member of members) {
      if (member.flags & ts.TypeFlags.StringLiteral) values.push(member.value);
      else if (member.flags & ts.TypeFlags.TemplateLiteral) values.push(typeText(member));
      else return undefined;
    }
    return values.sort();
  };

  /** The first call signature as { params: [type...], returns: type }. */
  const signatureOf = (type) => {
    const callable = withoutUndefined(type);
    const candidates =
      callable === undefined ? [] : (callable.union ?? (callable.isUnion() ? callable.types : [callable]));
    const signature = candidates.find((candidate) => candidate.getCallSignatures().length > 0)?.getCallSignatures()[0];
    if (signature === undefined) return undefined;
    return {
      params: signature.getParameters().map((parameter) => propertyType(parameter)),
      returns: checker.getReturnTypeOfSignature(signature),
    };
  };

  /**
   * What a handler may return, without its Promise wrapper or the
   * void/undefined that means "nothing": undefined when only those remain.
   */
  const resultOf = (type) => {
    const members = type.isUnion() ? type.types : [type];
    const kept = [];
    for (const member of members) {
      const symbolName = member.getSymbol()?.getName();
      if (symbolName === "Promise" && checker.getTypeArguments(member).length > 0) {
        const inner = checker.getTypeArguments(member)[0];
        kept.push(...(inner.isUnion() ? inner.types : [inner]));
      } else kept.push(member);
    }
    const meaningful = kept.filter((member) => !(member.flags & (ts.TypeFlags.Void | ts.TypeFlags.Undefined)));
    if (meaningful.length === 0) return undefined;
    return compact(unionOf(meaningful.map((member) => describe(member))));
  };

  return { program, checker, exportsOf, localType, describe, literalsOf, signatureOf, resultOf, typeText };
}

// ---------------------------------------------------------------------------
// Surface diff
// ---------------------------------------------------------------------------

const isPlainObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const isNameList = (value) => Array.isArray(value) && value.every((item) => typeof item === "string");
const SINGLE_LITERAL = /^"[^"|]*"$/;

/** Fields whose type is one string literal in every member, with distinct values. */
function discriminants(members) {
  if (!Array.isArray(members) || members.length < 2 || !members.every((m) => isPlainObject(m?.fields))) return [];
  return Object.keys(members[0].fields).filter((name) => {
    const values = members.map((member) => member.fields[name]?.type);
    return (
      values.every((value) => typeof value === "string" && SINGLE_LITERAL.test(value)) &&
      new Set(values).size === values.length
    );
  });
}

/**
 * A union's members keyed by a discriminant both sides share (`role=assistant`),
 * so a field added to one member diffs as that field, not as the whole union.
 */
function keyedUnions(before, after) {
  const shared = discriminants(before)
    .filter((name) => discriminants(after).includes(name))
    .sort();
  if (shared.length === 0) return undefined;
  const key = (members) =>
    Object.fromEntries(members.map((member) => [`${shared[0]}=${JSON.parse(member.fields[shared[0]].type)}`, member]));
  return [key(before), key(after)];
}

/**
 * Structural difference between two surfaces. Objects compare key by key,
 * name lists by membership, and anything else as a whole value. A subtree
 * that appears or disappears is one entry, not one per leaf.
 */
export function diffSurface(before, after, path = []) {
  if (isPlainObject(before) && isPlainObject(after)) {
    const out = [];
    for (const key of [...new Set([...Object.keys(before), ...Object.keys(after)])].sort()) {
      if (!Object.hasOwn(before, key)) out.push({ kind: "added", path: [...path, key], after: after[key] });
      else if (!Object.hasOwn(after, key)) out.push({ kind: "removed", path: [...path, key], before: before[key] });
      else out.push(...diffSurface(before[key], after[key], [...path, key]));
    }
    return out;
  }
  const keyed = keyedUnions(before, after);
  if (keyed !== undefined) return diffSurface(keyed[0], keyed[1], path);
  if (isNameList(before) && isNameList(after)) {
    const was = new Set(before);
    const now = new Set(after);
    return [
      ...[...now].filter((name) => !was.has(name)).map((name) => ({ kind: "added", path, item: name })),
      ...[...was].filter((name) => !now.has(name)).map((name) => ({ kind: "removed", path, item: name })),
    ].sort((a, b) => (a.item < b.item ? -1 : a.item > b.item ? 1 : 0));
  }
  return sortKey(before) === sortKey(after) ? [] : [{ kind: "changed", path, before, after }];
}

/** `events.PreToolUse.input` / `hooks["tool.execute.before"]` */
export function formatPath(path) {
  return path
    .map((key, index) =>
      /^[A-Za-z_$][\w$]*$/.test(key) ? (index === 0 ? key : `.${key}`) : `[${JSON.stringify(key)}]`,
    )
    .join("");
}

/** Inline code that survives a backtick inside it (template literal types). */
export function code(text) {
  return text.includes("`") ? `\`\` ${text} \`\`` : `\`${text}\``;
}

const MAX_VALUE_TEXT = 300;
const MAX_ENTRIES = 150;

function valueText(value) {
  const text = typeof value === "string" ? value : JSON.stringify(canonicalize(value));
  return text.length > MAX_VALUE_TEXT ? `${text.slice(0, MAX_VALUE_TEXT)}…` : text;
}

/** Markdown report of a diff, grouped as added / removed / changed. */
export function formatDiff(entries, { lane, version, baseline }) {
  const lines = [`Hook surface of \`${lane}\`: committed snapshot \`${baseline}\` → \`${version}\`.`, ""];
  if (entries.length === 0) {
    lines.push("No change.");
    return `${lines.join("\n")}\n`;
  }
  const describeEntry = (entry) => {
    const where = code(formatPath(entry.path));
    if (entry.item !== undefined) return `- ${where} ${entry.kind === "added" ? "gains" : "loses"} ${code(entry.item)}`;
    if (entry.kind === "added") return `- ${where}: ${code(valueText(entry.after))}`;
    if (entry.kind === "removed") return `- ${where} (was ${code(valueText(entry.before))})`;
    return `- ${where}: ${code(valueText(entry.before))} → ${code(valueText(entry.after))}`;
  };
  let shown = 0;
  for (const [kind, title] of [
    ["added", "Added"],
    ["removed", "Removed"],
    ["changed", "Changed"],
  ]) {
    const group = entries.filter((entry) => entry.kind === kind);
    if (group.length === 0) continue;
    lines.push(`**${title}** (${group.length})`, "");
    for (const entry of group) {
      if (shown >= MAX_ENTRIES) break;
      lines.push(describeEntry(entry));
      shown += 1;
    }
    lines.push("");
  }
  if (shown < entries.length)
    lines.push(`…and ${entries.length - shown} more; the run artifact has the full diff.`, "");
  return `${lines.join("\n").trimEnd()}\n`;
}
