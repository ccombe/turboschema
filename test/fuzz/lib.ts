/**
 * Core fuzzing library for zod-opt:
 *  - Random arbitrary Zod v4 schema generator with paired sample/near-miss input generators
 *  - Adversarial input pool covering JS runtime edge cases
 *  - Strict differential oracle vs live Zod v4 (z.config({ jitless: true }))
 *  - Deep equality, own-key presence, freeze parity, input immutability, default freshness,
 *    compileJson parity, compileStringify parity, and emitted-code safety invariants
 */

import { isDate, isMap, isRegExp, isSet } from "node:util/types";
import { z } from "zod";
import fc from "fast-check";
import { buildCompiledJsonParser, buildCompiledParser, buildCompiledStringifier } from "../helpers.ts";

z.config({ jitless: true });

export interface SchemaCase {
  readonly description: string;
  readonly schema: z.ZodType;
  readonly sampleArb: fc.Arbitrary<unknown>;
  readonly hasDefault?: boolean;
}

export const WEIRD_KEYS: ReadonlyArray<string> = [
  "a",
  "b",
  "c",
  "id",
  "type",
  "__proto__",
  "constructor",
  "toString",
  "valueOf",
  "hasOwnProperty",
  "a.b",
  "0",
  "1",
  "",
  'q"u\\o\nte',
  "line\u2028sep",
  "line\u2029sep",
  "emoji🚀",
  "with space",
  "$foo",
  "default",
  "return",
];

export const WEIRD_STRINGS: ReadonlyArray<string> = [
  "",
  " ",
  "  hello  ",
  "HELLO",
  "0",
  "1",
  "-1",
  "true",
  "false",
  "null",
  "undefined",
  "NaN",
  "Infinity",
  "\u0000",
  "\r\n\t",
  "\ud800",
  "\udfff",
  "\ud83d\ude80",
  'a"b\\c',
  "line\u2028sep",
  "line\u2029sep",
  "</script>",
  "550e8400-e29b-41d4-a716-446655440000",
  "user@example.com",
  "https://example.com/a?b=1#c",
  "  https://example.com/a\t\n ",
  "http://localhost:8080/path",
  "127.0.0.1",
  "::1",
  "2026-01-01T00:00:00Z",
  "2026-01-01",
  "12:34:56",
  "P1DT2H",
  "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc",
  "eyJhbGciOiJub25lIn0.e30.sig",
  "dGVzdA==",
  "+14155552671",
  "deadbeef",
];

function makeProtoPollutedObj(val: unknown): Record<string, unknown> {
  const o: Record<string, unknown> = {};
  Object.defineProperty(o, "__proto__", {
    value: val,
    enumerable: true,
    configurable: true,
    writable: true,
  });
  return o;
}

function makeSparseArray(items: ReadonlyArray<unknown>): unknown[] {
  const arr = new Array<unknown>(items.length + 2);
  for (let i = 0; i < items.length; i++) {
    if (i % 2 === 0) arr[i] = items[i];
  }
  return arr;
}

export function createAdversarialInputs(): unknown[] {
  const nullProtoEmpty: Record<string, unknown> = Object.create(null);
  const nullProtoBase: Record<string, unknown> = Object.create(null);
  const nullProtoProps = Object.assign(nullProtoBase, {
    a: "hi",
    b: 1,
    __proto__: "proto-val",
  });
  const inheritedObj: Record<string, unknown> = Object.create({
    a: "inherited",
    b: 42,
    type: "a",
    extra: true,
  });
  const inheritedBase: Record<string, unknown> = Object.create({
    inheritedKey: "from-proto",
    a: "inherited",
  });
  const inheritedWithOwn = Object.assign(inheritedBase, { ownKey: 1 });
  const nonEnumOwn: Record<string, unknown> = { b: 1 };
  Object.defineProperty(nonEnumOwn, "a", {
    value: "hi",
    enumerable: false,
    configurable: true,
    writable: true,
  });
  const nonEnumWithExtra: Record<string, unknown> = { b: 1, extra: "boom" };
  Object.defineProperty(nonEnumWithExtra, "a", {
    value: "hi",
    enumerable: false,
    configurable: true,
    writable: true,
  });
  const throwingObj = {
    valueOf() {
      throw new Error("valueOf boom");
    },
    toString() {
      throw new Error("toString boom");
    },
  };

  return [
    null,
    undefined,
    Number.NaN,
    -0,
    0,
    1,
    -1,
    0.1,
    0.25,
    0.3,
    1e-10,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    -2147483649,
    -2147483648,
    2147483647,
    2147483648,
    4294967295,
    4294967296,
    Number.MAX_SAFE_INTEGER,
    Number.MAX_SAFE_INTEGER + 1,
    Number.MIN_SAFE_INTEGER,
    Number.MIN_SAFE_INTEGER - 1,
    3.4028234663852886e38,
    3.5e38,
    0n,
    -1n,
    42n,
    9223372036854775807n,
    9223372036854775808n,
    -9223372036854775808n,
    -9223372036854775809n,
    18446744073709551615n,
    18446744073709551616n,
    true,
    false,
    ...WEIRD_STRINGS,
    [],
    [1, "a", null, undefined],
    makeSparseArray(["a", "b", "c"]),
    {},
    { a: undefined },
    { a: "x", extra: 1 },
    makeProtoPollutedObj({ polluted: true }),
    makeProtoPollutedObj("proto-str"),
    nullProtoEmpty,
    nullProtoProps,
    inheritedObj,
    inheritedWithOwn,
    nonEnumOwn,
    nonEnumWithExtra,
    { toString: "own-toString", constructor: "own-ctor", prototype: "own-proto" },
    new Date(0),
    new Date("2026-01-01T00:00:00Z"),
    new Date(Number.NaN),
    new Map(),
    new Map<unknown, unknown>([
      ["a", 1],
      [2, "b"],
    ]),
    new Set(),
    new Set<unknown>(["a", 1, true]),
    /abc/,
    () => 1,
    Symbol("sym"),
    throwingObj,
  ];
}

export const adversarialArb: fc.Arbitrary<unknown> = fc.oneof(
  fc.constantFrom(...createAdversarialInputs()),
  fc.anything({ withBigInt: true, withDate: true, withNullPrototype: true }),
);

// Deep structural equality & snapshot/immutability helpers

export function cloneInput(v: unknown, seen = new Map<object, unknown>()): unknown {
  if (typeof v !== "object" || v === null) return v;
  if (seen.has(v)) return seen.get(v);
  if (v instanceof Date) return new Date(v.getTime());
  if (v instanceof RegExp) return new RegExp(v.source, v.flags);
  if (v instanceof Set) {
    const out = new Set<unknown>();
    seen.set(v, out);
    for (const item of v) out.add(cloneInput(item, seen));
    return out;
  }
  if (v instanceof Map) {
    const out = new Map<unknown, unknown>();
    seen.set(v, out);
    for (const [k, val] of v) out.set(cloneInput(k, seen), cloneInput(val, seen));
    return out;
  }
  if (Array.isArray(v)) {
    const out = new Array<unknown>(v.length);
    seen.set(v, out);
    for (let i = 0; i < v.length; i++) {
      if (Object.hasOwn(v, i)) {
        out[i] = cloneInput(v[i], seen);
      }
    }
    return out;
  }
  const proto: unknown = Object.getPrototypeOf(v);
  if (typeof proto === "object" && proto !== null && proto !== Object.prototype) {
    // Preserve prototype chain (e.g. inherited properties) and own descriptors (including non-enumerable)
    const out: Record<string, unknown> = Object.create(proto);
    seen.set(v, out);
    for (const key of Object.getOwnPropertyNames(v)) {
      const desc = Object.getOwnPropertyDescriptor(v, key);
      if (desc) {
        if ("value" in desc) {
          Object.defineProperty(out, key, {
            ...desc,
            value: cloneInput(desc.value, seen),
          });
        } else {
          Object.defineProperty(out, key, desc);
        }
      }
    }
    return out;
  }
  const out: Record<string, unknown> = proto === null ? Object.create(null) : {};
  seen.set(v, out);
  for (const key of Object.getOwnPropertyNames(v)) {
    const desc = Object.getOwnPropertyDescriptor(v, key);
    if (!desc) continue;
    if ("value" in desc) {
      Object.defineProperty(out, key, {
        value: cloneInput(desc.value, seen),
        enumerable: desc.enumerable ?? true,
        configurable: desc.configurable ?? true,
        writable: desc.writable ?? true,
      });
    } else {
      Object.defineProperty(out, key, desc);
    }
  }
  return out;
}

export interface FreezeSnapshot {
  readonly frozen: boolean;
  readonly keys?: ReadonlyArray<string>;
}

export function captureFreezeSnapshot(v: unknown, map = new Map<object, FreezeSnapshot>()): Map<object, FreezeSnapshot> {
  if (typeof v !== "object" || v === null) return map;
  if (map.has(v)) return map;
  const isPlainOrArray =
    Array.isArray(v) || Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null;
  map.set(v, {
    frozen: Object.isFrozen(v),
    ...(isPlainOrArray ? { keys: Object.keys(v) } : {}),
  });
  if (v instanceof Set) {
    for (const item of v) captureFreezeSnapshot(item, map);
  } else if (v instanceof Map) {
    for (const [k, val] of v) {
      captureFreezeSnapshot(k, map);
      captureFreezeSnapshot(val, map);
    }
  } else if (Array.isArray(v)) {
    for (let i = 0; i < v.length; i++) {
      if (Object.hasOwn(v, i)) captureFreezeSnapshot(v[i], map);
    }
  } else if (isPlainOrArray) {
    for (const k of Object.keys(v)) {
      const desc = Object.getOwnPropertyDescriptor(v, k);
      if (desc && "value" in desc) {
        captureFreezeSnapshot(desc.value, map);
      }
    }
  }
  return map;
}

export function assertSnapshotUnchanged(snap: Map<object, FreezeSnapshot>, context: string): string | null {
  for (const [obj, info] of snap) {
    if (Object.isFrozen(obj) !== info.frozen) {
      return `input object freeze state mutated (${String(info.frozen)} -> ${String(Object.isFrozen(obj))}) in ${context}`;
    }
    if (info.keys !== undefined) {
      const nowKeys = Object.keys(obj);
      if (nowKeys.length !== info.keys.length || nowKeys.some((k, i) => k !== info.keys?.[i])) {
        return `input object keys mutated (${JSON.stringify(info.keys)} -> ${JSON.stringify(nowKeys)}) in ${context}`;
      }
    }
  }
  return null;
}

/**
 * Strict deep equality matching Zod v4 output semantics:
 * - Object.is for primitives (handles NaN; note -0 vs +0 checked too!)
 * - Date timestamp equality
 * - Array length & sparse-slot / element equality
 * - Set & Map equality
 * - Plain object own-enumerable keys & values (including __proto__!)
 * - Object.isFrozen parity!
 */
export function compareOutputs(
  actual: unknown,
  expected: unknown,
  path = "$",
  checkFrozen = true,
  seen = new Set<unknown>(),
): string | null {
  if (typeof actual !== typeof expected) {
    return `${path}: typeof mismatch (actual ${typeof actual}, expected ${typeof expected})`;
  }
  if (actual === null || expected === null) {
    if (actual !== expected) {
      return `${path}: null mismatch (actual ${String(actual)}, expected ${String(expected)})`;
    }
    return null;
  }
  if (typeof actual !== "object") {
    if (typeof actual === "number" && typeof expected === "number") {
      if (Number.isNaN(actual) && Number.isNaN(expected)) return null;
      if (Object.is(actual, expected)) return null;
      return `${path}: number mismatch (actual ${Object.is(actual, -0) ? "-0" : String(actual)}, expected ${Object.is(expected, -0) ? "-0" : String(expected)})`;
    }
    if (!Object.is(actual, expected)) {
      return `${path}: primitive mismatch (actual ${String(actual)}, expected ${String(expected)})`;
    }
    return null;
  }

  // Both are non-null objects
  if (seen.has(actual)) return null;
  seen.add(actual);

  if (checkFrozen && Object.isFrozen(actual) !== Object.isFrozen(expected)) {
    return `${path}: Object.isFrozen mismatch (actual ${String(Object.isFrozen(actual))}, expected ${String(Object.isFrozen(expected))})`;
  }

  if (isDate(expected) || isDate(actual)) {
    if (!isDate(actual) || !isDate(expected)) {
      return `${path}: Date mismatch`;
    }
    const at = actual.getTime();
    const et = expected.getTime();
    if (Number.isNaN(at) && Number.isNaN(et)) return null;
    if (at !== et) return `${path}: Date ms mismatch (${at} vs ${et})`;
    return null;
  }

  if (isSet(expected) || isSet(actual)) {
    if (!isSet(actual) || !isSet(expected)) {
      return `${path}: Set mismatch`;
    }
    if (actual.size !== expected.size) {
      return `${path}: Set size mismatch (${actual.size} vs ${expected.size})`;
    }
    const aArr = Array.from(actual);
    const eArr = Array.from(expected);
    for (let i = 0; i < eArr.length; i++) {
      const diff = compareOutputs(aArr[i], eArr[i], `${path}.set[${i}]`, checkFrozen, seen);
      if (diff) return diff;
    }
    return null;
  }

  if (isMap(expected) || isMap(actual)) {
    if (!isMap(actual) || !isMap(expected)) {
      return `${path}: Map mismatch`;
    }
    if (actual.size !== expected.size) {
      return `${path}: Map size mismatch (${actual.size} vs ${expected.size})`;
    }
    const aEntries = Array.from(actual.entries());
    const eEntries = Array.from(expected.entries());
    for (let i = 0; i < eEntries.length; i++) {
      const ae = aEntries[i];
      const ee = eEntries[i];
      if (!ae || !ee) return `${path}: Map entry missing at ${i}`;
      const kd = compareOutputs(ae[0], ee[0], `${path}.mapKey[${i}]`, checkFrozen, seen);
      if (kd) return kd;
      const vd = compareOutputs(ae[1], ee[1], `${path}.mapVal[${i}]`, checkFrozen, seen);
      if (vd) return vd;
    }
    return null;
  }

  if (Array.isArray(expected) || Array.isArray(actual)) {
    if (!Array.isArray(actual) || !Array.isArray(expected)) {
      return `${path}: Array mismatch`;
    }
    if (actual.length !== expected.length) {
      return `${path}: Array length mismatch (${actual.length} vs ${expected.length})`;
    }
    for (let i = 0; i < expected.length; i++) {
      if (Object.hasOwn(actual, i) !== Object.hasOwn(expected, i)) {
        return `${path}[${i}]: array hole presence mismatch (actual hasOwn=${String(Object.hasOwn(actual, i))}, expected hasOwn=${String(Object.hasOwn(expected, i))})`;
      }
      const diff = compareOutputs(actual[i], expected[i], `${path}[${i}]`, checkFrozen, seen);
      if (diff) return diff;
    }
    return null;
  }

  if (isRegExp(expected) || isRegExp(actual)) {
    if (!isRegExp(actual) || !isRegExp(expected)) {
      return `${path}: RegExp mismatch`;
    }
    if (actual.source !== expected.source || actual.flags !== expected.flags) {
      return `${path}: RegExp content mismatch`;
    }
    return null;
  }

  if (typeof actual !== "object" || actual === null || typeof expected !== "object" || expected === null) {
    return `${path}: unexpected non-object comparison`;
  }
  const aKeys = Object.keys(actual).sort((a, b) => a.localeCompare(b));
  const eKeys = Object.keys(expected).sort((a, b) => a.localeCompare(b));
  if (aKeys.length !== eKeys.length || aKeys.some((k, i) => k !== eKeys[i])) {
    return `${path}: own keys mismatch (actual ${JSON.stringify(aKeys)}, expected ${JSON.stringify(eKeys)})`;
  }
  for (const k of eKeys) {
    const aDesc = Object.getOwnPropertyDescriptor(actual, k);
    const eDesc = Object.getOwnPropertyDescriptor(expected, k);
    const av = aDesc && "value" in aDesc ? aDesc.value : undefined;
    const ev = eDesc && "value" in eDesc ? eDesc.value : undefined;
    const diff = compareOutputs(av, ev, `${path}.${JSON.stringify(k)}`, checkFrozen, seen);
    if (diff) return diff;
  }
  return null;
}

// Random Zod v4 Schema Generator

enum SampleNumericEnum {
  A = 0,
  B = 1,
}

function makeStringSchemaArb(): fc.Arbitrary<SchemaCase> {
  const plainString = fc
    .record({
      coerce: fc.boolean(),
      min: fc.option(fc.integer({ min: 0, max: 5 }), { nil: undefined }),
      max: fc.option(fc.integer({ min: 2, max: 12 }), { nil: undefined }),
      exact: fc.option(fc.integer({ min: 0, max: 6 }), { nil: undefined }),
      prefix: fc.option(fc.constantFrom("", "a", "ab", '"', "\\", "\n", "🚀"), { nil: undefined }),
      suffix: fc.option(fc.constantFrom("", "z", "yz", '"', "\\", "\n"), { nil: undefined }),
      inc: fc.option(
        fc.tuple(
          fc.constantFrom("x", "a", '"', ""),
          fc.option(fc.integer({ min: 0, max: 3 }), { nil: undefined }),
        ),
        { nil: undefined },
      ),
      trim: fc.boolean(),
      caseOp: fc.constantFrom<"none" | "lower" | "upper">("none", "lower", "upper"),
      orderOverwritesFirst: fc.boolean(),
      regex: fc.option(
        fc.constantFrom(
          /^[a-z]+$/i,
          /a\/b/,
          /[/\\]/,
          /(?:)/,
          /^[\s\S]*$/m,
          /foo.bar/s,
          /\p{L}+/u,
        ),
        { nil: undefined },
      ),
    })
    .map((cfg): SchemaCase => {
      let s: z.ZodCoercedString<string> | z.ZodString = cfg.coerce ? z.coerce.string() : z.string();
      const parts: string[] = [cfg.coerce ? "z.coerce.string()" : "z.string()"];

      const applyOverwrites = () => {
        if (cfg.trim) {
          s = s.trim();
          parts.push(".trim()");
        }
        if (cfg.caseOp === "lower") {
          s = s.toLowerCase();
          parts.push(".toLowerCase()");
        } else if (cfg.caseOp === "upper") {
          s = s.toUpperCase();
          parts.push(".toUpperCase()");
        }
      };

      if (cfg.orderOverwritesFirst) applyOverwrites();
      if (cfg.min !== undefined) {
        s = s.min(cfg.min);
        parts.push(`.min(${cfg.min})`);
      }
      if (cfg.max !== undefined) {
        s = s.max(cfg.max);
        parts.push(`.max(${cfg.max})`);
      }
      if (cfg.exact !== undefined && cfg.min === undefined && cfg.max === undefined) {
        s = s.length(cfg.exact);
        parts.push(`.length(${cfg.exact})`);
      }
      if (cfg.prefix !== undefined) {
        s = s.startsWith(cfg.prefix);
        parts.push(`.startsWith(${JSON.stringify(cfg.prefix)})`);
      }
      if (cfg.suffix !== undefined) {
        s = s.endsWith(cfg.suffix);
        parts.push(`.endsWith(${JSON.stringify(cfg.suffix)})`);
      }
      if (cfg.inc !== undefined) {
        const [needle, pos] = cfg.inc;
        s = pos !== undefined ? s.includes(needle, { position: pos }) : s.includes(needle);
        parts.push(`.includes(${JSON.stringify(needle)}, ${String(pos)})`);
      }
      if (cfg.regex !== undefined) {
        s = s.regex(cfg.regex);
        parts.push(`.regex(${cfg.regex.toString()})`);
      }
      if (!cfg.orderOverwritesFirst) applyOverwrites();

      const validHint = (cfg.prefix ?? "") + "xab" + (cfg.suffix ?? "");
      return {
        description: parts.join(""),
        schema: s,
        sampleArb: fc.oneof(
          fc.constant(validHint),
          fc.constant(`  ${validHint.toUpperCase()}  `),
          fc.string({ maxLength: 14 }),
          fc.constantFrom(...WEIRD_STRINGS),
          fc.integer(),
          fc.boolean(),
          fc.constant(null),
          fc.constant(undefined),
        ),
      };
    });

  const formattedString = fc.constantFrom<SchemaCase>(
    {
      description: "z.email()",
      schema: z.email(),
      sampleArb: fc.oneof(
        fc.constantFrom("user@example.com", "a.b+c@sub.domain.org", "bad@", "@bad", ""),
        fc.string({ maxLength: 20 }),
      ),
    },
    {
      description: "z.uuid()",
      schema: z.uuid(),
      sampleArb: fc.oneof(fc.uuid(), fc.constantFrom("not-a-uuid", ""), fc.string({ maxLength: 40 })),
    },
    {
      description: "z.url()",
      schema: z.url(),
      sampleArb: fc.oneof(
        fc.constantFrom(
          "https://example.com/a",
          "  https://example.com/a\t\n ",
          "http://localhost:3000",
          "ftp://files.example.com",
          "not a url",
          "",
        ),
        fc.string({ maxLength: 30 }),
      ),
    },
    {
      description: "z.url({ protocol: /^https$/, hostname: /^example\\.com$/, normalize: true })",
      schema: z.url({ protocol: /^https$/, hostname: /^example\.com$/, normalize: true }),
      sampleArb: fc.oneof(
        fc.constantFrom(
          "https://example.com",
          "  https://example.com/a/../b  ",
          "http://example.com/a",
          "https://evil.com/a",
          "not-url",
        ),
        fc.string({ maxLength: 25 }),
      ),
    },
    {
      description: "z.httpUrl()",
      schema: z.httpUrl(),
      sampleArb: fc.constantFrom("http://example.com", "https://example.com/x", "ftp://example.com", "bad"),
    },
    {
      description: "z.ipv4()",
      schema: z.ipv4(),
      sampleArb: fc.constantFrom("127.0.0.1", "255.255.255.0", "256.0.0.1", "::1", "abc"),
    },
    {
      description: "z.ipv6()",
      schema: z.ipv6(),
      sampleArb: fc.constantFrom("::1", "2001:db8::1", "127.0.0.1", "bad"),
    },
    {
      description: "z.iso.datetime()",
      schema: z.iso.datetime(),
      sampleArb: fc.constantFrom("2026-01-01T00:00:00Z", "2026-01-01", "not-date"),
    },
    {
      description: "z.iso.date()",
      schema: z.iso.date(),
      sampleArb: fc.constantFrom("2026-01-01", "2026-02-30", "2026-13-01", "bad"),
    },
    {
      description: "z.jwt()",
      schema: z.jwt(),
      sampleArb: fc.constantFrom(
        "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc",
        "eyJhbGciOiJSUzI1NiJ9.e30.sig",
        "W10.e30.sig",
        "bad.jwt",
        "a.b.c",
        "",
      ),
    },
    {
      description: 'z.jwt({ alg: "HS256" })',
      schema: z.jwt({ alg: "HS256" }),
      sampleArb: fc.constantFrom(
        "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc",
        "eyJhbGciOiJSUzI1NiJ9.e30.sig",
        "e30.e30.sig",
        "bad",
      ),
    },
    {
      description: "z.base64()",
      schema: z.base64(),
      sampleArb: fc.constantFrom("dGVzdA==", "YWJj", "abc", "dGVz\ndA==", "not base64!", ""),
    },
    {
      description: "z.base64url()",
      schema: z.base64url(),
      sampleArb: fc.constantFrom("dGVzdA", "YWJj", "a", "ab-_12", "bad+/", ""),
    },
    {
      description: "z.cidrv4()",
      schema: z.cidrv4(),
      sampleArb: fc.constantFrom("192.168.0.0/24", "10.0.0.1/32", "192.168.0.0/33", "bad"),
    },
    {
      description: "z.cidrv6()",
      schema: z.cidrv6(),
      sampleArb: fc.constantFrom("2001:db8::/32", "::1/128", "::1/129", "::1/01", "::1\\n/64", "bad"),
    },
    {
      description: "z.e164()",
      schema: z.e164(),
      sampleArb: fc.constantFrom("+14155552671", "+442071838750", "14155552671", "+0123", ""),
    },
    {
      description: "z.iso.time()",
      schema: z.iso.time(),
      sampleArb: fc.constantFrom("12:34:56", "23:59:59.123", "25:00:00", "bad"),
    },
    {
      description: "z.iso.duration()",
      schema: z.iso.duration(),
      sampleArb: fc.constantFrom("P1DT2H", "PT30M", "P", "bad"),
    },
    {
      description: "z.hex()",
      schema: z.hex(),
      sampleArb: fc.constantFrom("deadbeef", "0123456789abcdef", "xyz", ""),
    },
    {
      description: "z.httpUrl() with bad schemes",
      schema: z.httpUrl(),
      sampleArb: fc.constantFrom(
        "https://example.com",
        "http://example.com/a",
        "http:example.com",
        "https:/path",
        "ftp://example.com",
      ),
    },
    {
      description: "z.string().min(1) emoji/surrogate",
      schema: z.string().min(1),
      sampleArb: fc.constantFrom("", "a", "🚀", "\ud800", "\udfff", " "),
    },
    {
      description: "z.string().min(2).max(4) emoji",
      schema: z.string().min(2).max(4),
      sampleArb: fc.constantFrom("a", "ab", "🚀", "🚀🚀", "a🚀b", "🚀🚀🚀🚀", "🚀🚀🚀🚀🚀", "\ud800\ud800"),
    },
    {
      description: "z.string().length(2) emoji",
      schema: z.string().length(2),
      sampleArb: fc.constantFrom("a", "ab", "abc", "🚀", "🚀🚀", "a🚀", "🚀🚀🚀"),
    },
  );

  return fc.oneof({ weight: 3, arbitrary: plainString }, { weight: 1, arbitrary: formattedString });
}

function makeNumberSchemaArb(): fc.Arbitrary<SchemaCase> {
  return fc
    .record({
      kind: fc.constantFrom<"number" | "coerce" | "int" | "int32" | "uint32" | "float32" | "float64">(
        "number",
        "coerce",
        "int",
        "int32",
        "uint32",
        "float32",
        "float64",
      ),
      min: fc.option(fc.tuple(fc.constantFrom(-100, -1, 0, 1, 10), fc.boolean()), { nil: undefined }),
      max: fc.option(fc.tuple(fc.constantFrom(-1, 0, 10, 100, 1000), fc.boolean()), { nil: undefined }),
      step: fc.option(fc.constantFrom(1, 2, 0.25, 0.1, 5), { nil: undefined }),
    })
    .map((cfg): SchemaCase => {
      let s: z.ZodNumber;
      let desc: string;
      switch (cfg.kind) {
        case "coerce":
          s = z.coerce.number();
          desc = "z.coerce.number()";
          break;
        case "int":
          s = z.int();
          desc = "z.int()";
          break;
        case "int32":
          s = z.int32();
          desc = "z.int32()";
          break;
        case "uint32":
          s = z.uint32();
          desc = "z.uint32()";
          break;
        case "float32":
          s = z.float32();
          desc = "z.float32()";
          break;
        case "float64":
          s = z.float64();
          desc = "z.float64()";
          break;
        default:
          s = z.number();
          desc = "z.number()";
          break;
      }
      if (cfg.min !== undefined) {
        const [v, inc] = cfg.min;
        s = inc ? s.gte(v) : s.gt(v);
        desc += inc ? `.gte(${v})` : `.gt(${v})`;
      }
      if (cfg.max !== undefined) {
        const [v, inc] = cfg.max;
        s = inc ? s.lte(v) : s.lt(v);
        desc += inc ? `.lte(${v})` : `.lt(${v})`;
      }
      if (cfg.step !== undefined) {
        s = s.multipleOf(cfg.step);
        desc += `.multipleOf(${cfg.step})`;
      }
      return {
        description: desc,
        schema: s,
        sampleArb: fc.oneof(
          fc.integer({ min: -120, max: 120 }),
          fc.double({ min: -120, max: 120 }),
          fc.constantFrom(
            -0,
            0,
            0.1,
            0.2,
            0.25,
            0.3,
            0.5,
            Number.NaN,
            Number.POSITIVE_INFINITY,
            Number.NEGATIVE_INFINITY,
            -2147483649,
            -2147483648,
            2147483647,
            2147483648,
            4294967295,
            4294967296,
            Number.MAX_SAFE_INTEGER,
            Number.MAX_SAFE_INTEGER + 1,
            3.4028234663852886e38,
            3.5e38,
            "42",
            "0.25",
            "",
            true,
            false,
            null,
            undefined,
          ),
        ),
      };
    });
}

function makeBigIntSchemaArb(): fc.Arbitrary<SchemaCase> {
  return fc
    .record({
      kind: fc.constantFrom<"bigint" | "coerce" | "int64" | "uint64">("bigint", "coerce", "int64", "uint64"),
      min: fc.option(fc.tuple(fc.constantFrom(-10n, 0n, 5n), fc.boolean()), { nil: undefined }),
      max: fc.option(fc.tuple(fc.constantFrom(0n, 10n, 100n), fc.boolean()), { nil: undefined }),
      step: fc.option(fc.constantFrom(2n, 5n), { nil: undefined }),
    })
    .map((cfg): SchemaCase => {
      let s: z.ZodBigInt;
      let desc: string;
      switch (cfg.kind) {
        case "coerce":
          s = z.coerce.bigint();
          desc = "z.coerce.bigint()";
          break;
        case "int64":
          s = z.int64();
          desc = "z.int64()";
          break;
        case "uint64":
          s = z.uint64();
          desc = "z.uint64()";
          break;
        default:
          s = z.bigint();
          desc = "z.bigint()";
          break;
      }
      if (cfg.min !== undefined) {
        const [v, inc] = cfg.min;
        s = inc ? s.gte(v) : s.gt(v);
        desc += inc ? `.gte(${v}n)` : `.gt(${v}n)`;
      }
      if (cfg.max !== undefined) {
        const [v, inc] = cfg.max;
        s = inc ? s.lte(v) : s.lt(v);
        desc += inc ? `.lte(${v}n)` : `.lt(${v}n)`;
      }
      if (cfg.step !== undefined) {
        s = s.multipleOf(cfg.step);
        desc += `.multipleOf(${cfg.step}n)`;
      }
      return {
        description: desc,
        schema: s,
        sampleArb: fc.constantFrom(
          -10n,
          -1n,
          0n,
          2n,
          5n,
          10n,
          100n,
          9223372036854775807n,
          9223372036854775808n,
          -9223372036854775808n,
          -9223372036854775809n,
          18446744073709551615n,
          18446744073709551616n,
          0,
          10,
          1.5,
          "42",
          "bad",
          "",
          true,
          false,
          null,
          undefined,
        ),
      };
    });
}

function makeDateSchemaArb(): fc.Arbitrary<SchemaCase> {
  return fc
    .record({
      coerce: fc.boolean(),
      hasMin: fc.boolean(),
      hasMax: fc.boolean(),
    })
    .map((cfg): SchemaCase => {
      let s: z.ZodDate = cfg.coerce ? z.coerce.date() : z.date();
      let desc = cfg.coerce ? "z.coerce.date()" : "z.date()";
      if (cfg.hasMin) {
        s = s.min(new Date("2020-01-01T00:00:00Z"));
        desc += '.min(new Date("2020-01-01T00:00:00Z"))';
      }
      if (cfg.hasMax) {
        s = s.max(new Date("2030-01-01T00:00:00Z"));
        desc += '.max(new Date("2030-01-01T00:00:00Z"))';
      }
      return {
        description: desc,
        schema: s,
        sampleArb: fc.constantFrom(
          new Date("2019-12-31T23:59:59Z"),
          new Date("2020-01-01T00:00:00Z"),
          new Date("2025-06-15T12:00:00Z"),
          new Date("2030-01-01T00:00:00Z"),
          new Date("2031-01-01T00:00:00Z"),
          new Date(Number.NaN),
          "2025-06-15T12:00:00Z",
          0,
          "not-a-date",
          null,
          undefined,
        ),
      };
    });
}

function makeLiteralOrEnumSchemaArb(): fc.Arbitrary<SchemaCase> {
  const litPool = [
    "a",
    "b",
    "",
    'q"u\\o\nte',
    "line\u2028sep",
    0,
    1,
    -0,
    42,
    true,
    false,
    null,
    undefined,
    0n,
    7n,
  ] as const;

  const singleLit = fc.constantFrom(...litPool).map((val): SchemaCase => ({
    description: `z.literal(${typeof val === "bigint" ? `${val}n` : JSON.stringify(val)})`,
    schema: z.literal(val),
    sampleArb: fc.constantFrom(val, "other", 0, -0, 1, true, false, null, undefined, 0n, Number.NaN),
  }));

  const multiLit = fc
    .uniqueArray(fc.constantFrom(...litPool), { minLength: 2, maxLength: 9 })
    .map((vals): SchemaCase => ({
      description: `z.literal([${vals.map((v) => (typeof v === "bigint" ? `${v}n` : JSON.stringify(v))).join(", ")}])`,
      schema: z.literal([...vals]),
      sampleArb: fc.constantFrom(...vals, "other", 999, -0, null, undefined, Number.NaN),
    }));

  const strEnum = fc
    .uniqueArray(fc.constantFrom("a", "b", "c", "d", "e", "f", "g", "h", "", 'x"y', "line\nbreak", "🚀"), {
      minLength: 1,
      maxLength: 8,
    })
    .map((vals): SchemaCase => {
      const [first, ...rest] = vals;
      const tuple: [string, ...string[]] = [first ?? "a", ...rest];
      return {
        description: `z.enum(${JSON.stringify(vals)})`,
        schema: z.enum(tuple),
        sampleArb: fc.constantFrom(...vals, "nope", 0, null, undefined),
      };
    });

  const numericTsEnum = fc.constant<SchemaCase>({
    description: "z.enum(SampleNumericEnum)",
    schema: z.enum(SampleNumericEnum),
    sampleArb: fc.constantFrom(0, 1, 2, "0", "1", "A", "B", null, undefined),
  });

  return fc.oneof(singleLit, multiLit, strEnum, numericTsEnum);
}

function makeSimplePrimitiveSchemaArb(): fc.Arbitrary<SchemaCase> {
  return fc.constantFrom<SchemaCase>(
    { description: "z.boolean()", schema: z.boolean(), sampleArb: fc.constantFrom(true, false, 0, 1, "true", null, undefined) },
    { description: "z.coerce.boolean()", schema: z.coerce.boolean(), sampleArb: fc.constantFrom(true, false, 0, 1, "", "a", null, undefined, {}) },
    { description: "z.null()", schema: z.null(), sampleArb: fc.constantFrom(null, undefined, 0, false, "") },
    { description: "z.undefined()", schema: z.undefined(), sampleArb: fc.constantFrom(undefined, null, 0, "") },
    { description: "z.void()", schema: z.void(), sampleArb: fc.constantFrom(undefined, null, 0, "") },
    { description: "z.nan()", schema: z.nan(), sampleArb: fc.constantFrom(Number.NaN, 0, "NaN", null, undefined) },
    { description: "z.any()", schema: z.any(), sampleArb: fc.constantFrom("a", 1, null, undefined, { x: 1 }, [1]) },
    { description: "z.unknown()", schema: z.unknown(), sampleArb: fc.constantFrom("a", 1, null, undefined, { x: 1 }, [1]) },
    { description: "z.never()", schema: z.never(), sampleArb: fc.constantFrom(null, undefined, 0, "", {}) },
  );
}

export function makeLeafSchemaArb(): fc.Arbitrary<SchemaCase> {
  return fc.oneof(
    { weight: 3, arbitrary: makeStringSchemaArb() },
    { weight: 3, arbitrary: makeNumberSchemaArb() },
    { weight: 2, arbitrary: makeBigIntSchemaArb() },
    { weight: 2, arbitrary: makeDateSchemaArb() },
    { weight: 3, arbitrary: makeLiteralOrEnumSchemaArb() },
    { weight: 2, arbitrary: makeSimplePrimitiveSchemaArb() },
  );
}

function makeObjectSampleArb(
  entries: ReadonlyArray<readonly [string, SchemaCase]>,
  extraArb?: fc.Arbitrary<unknown>,
): fc.Arbitrary<unknown> {
  return fc
    .record({
      presentMask: fc.array(fc.boolean(), { minLength: entries.length, maxLength: entries.length }),
      vals: fc.tuple(...entries.map(([, c]) => c.sampleArb)),
      addExtra: fc.boolean(),
      extraVal: extraArb ?? fc.constantFrom("extra-str", 123, true, undefined),
      nullProto: fc.boolean(),
      makeFirstNonEnum: fc.boolean(),
    })
    .map(({ presentMask, vals, addExtra, extraVal, nullProto, makeFirstNonEnum }) => {
      const obj: Record<string, unknown> = nullProto ? Object.create(null) : {};
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];
        if (!entry) continue;
        const [k] = entry;
        if (presentMask[i] !== false) {
          Object.defineProperty(obj, k, {
            value: vals[i],
            enumerable: !(makeFirstNonEnum && i === 0),
            configurable: true,
            writable: true,
          });
        }
      }
      if (addExtra) {
        obj["__extra_key__"] = extraVal;
      }
      return obj;
    });
}

export function makeRandomSchemaArb(maxDepth = 2): fc.Arbitrary<SchemaCase> {
  if (maxDepth <= 0) {
    return makeLeafSchemaArb();
  }

  const childArb = makeRandomSchemaArb(maxDepth - 1);

  // 1. Objects (strip / strict / loose / catchall) with weird property names and varying arities (0..10 keys)
  const objectArb: fc.Arbitrary<SchemaCase> = fc
    .record({
      mode: fc.constantFrom<"strip" | "strict" | "loose" | "catchall">("strip", "strict", "loose", "catchall"),
      keyCountTier: fc.constantFrom<"small" | "boundary6" | "large7" | "large10">(
        "small",
        "small",
        "boundary6",
        "large7",
        "large10",
      ),
      smallKeys: fc.uniqueArray(fc.constantFrom(...WEIRD_KEYS), { minLength: 0, maxLength: 4 }),
      largeKeys: fc.uniqueArray(fc.constantFrom(...WEIRD_KEYS), { minLength: 6, maxLength: 10 }),
      catchallChild: childArb,
    })
    .chain(({ mode, keyCountTier, smallKeys, largeKeys, catchallChild }) => {
      const keys =
        keyCountTier === "small"
          ? smallKeys
          : keyCountTier === "boundary6"
            ? largeKeys.slice(0, 6)
            : keyCountTier === "large7"
              ? largeKeys.slice(0, 7)
              : largeKeys.slice(0, 10);
      const propChildArb = keys.length > 4 ? makeLeafSchemaArb() : childArb;
      return fc
        .tuple(...keys.map(() => propChildArb))
        .map((propCases): SchemaCase => {
          const shape: Record<string, z.ZodType> = {};
          const entries: Array<readonly [string, SchemaCase]> = [];
          for (let i = 0; i < keys.length; i++) {
            const k = keys[i];
            const pc = propCases[i];
            if (k === undefined || !pc) continue;
            // Use Object.defineProperty so "__proto__" is an own shape key!
            Object.defineProperty(shape, k, {
              value: pc.schema,
              enumerable: true,
              configurable: true,
              writable: true,
            });
            entries.push([k, pc]);
          }

          let schema: z.ZodType;
          let modeName: string;
          if (mode === "strict") {
            schema = z.strictObject(shape);
            modeName = "z.strictObject";
          } else if (mode === "loose") {
            schema = z.looseObject(shape);
            modeName = "z.looseObject";
          } else if (mode === "catchall") {
            schema = z.object(shape).catchall(catchallChild.schema);
            modeName = `z.object(...).catchall(${catchallChild.description})`;
          } else {
            schema = z.object(shape);
            modeName = "z.object";
          }

          const shapeDesc = entries.map(([k, c]) => `${JSON.stringify(k)}: ${c.description}`).join(", ");
          return {
            description: `${modeName}({ ${shapeDesc} })`,
            schema,
            sampleArb: fc.oneof(
              makeObjectSampleArb(entries, mode === "catchall" ? catchallChild.sampleArb : undefined),
              fc.constant({}),
              fc.constant([]),
              fc.constant(null),
            ),
          };
        });
    });

  // 2. Arrays with length checks
  const arrayArb: fc.Arbitrary<SchemaCase> = fc
    .record({
      el: childArb,
      min: fc.option(fc.integer({ min: 0, max: 2 }), { nil: undefined }),
      max: fc.option(fc.integer({ min: 1, max: 4 }), { nil: undefined }),
      exact: fc.option(fc.integer({ min: 0, max: 3 }), { nil: undefined }),
    })
    .map(({ el, min, max, exact }): SchemaCase => {
      let s = z.array(el.schema);
      let desc = `z.array(${el.description})`;
      if (min !== undefined) {
        s = s.min(min);
        desc += `.min(${min})`;
      }
      if (max !== undefined) {
        s = s.max(max);
        desc += `.max(${max})`;
      }
      if (exact !== undefined && min === undefined && max === undefined) {
        s = s.length(exact);
        desc += `.length(${exact})`;
      }
      return {
        description: desc,
        schema: s,
        sampleArb: fc.oneof(
          fc.array(el.sampleArb, { maxLength: 5 }),
          fc.array(el.sampleArb, { minLength: 1, maxLength: 3 }).map(makeSparseArray),
          fc.constant({}),
        ),
      };
    });

  // 3. Tuples (with or without rest)
  const tupleArb: fc.Arbitrary<SchemaCase> = fc
    .record({
      items: fc.array(childArb, { minLength: 0, maxLength: 3 }),
      rest: fc.option(childArb, { nil: undefined }),
    })
    .map(({ items, rest }): SchemaCase => {
      const [first, ...tail] = items.map((c) => c.schema);
      const schema: z.ZodType = first
        ? rest
          ? z.tuple([first, ...tail], rest.schema)
          : z.tuple([first, ...tail])
        : z.tuple([]);
      const effectiveRest = first ? rest : undefined;
      const desc = `z.tuple([${items.map((c) => c.description).join(", ")}]${effectiveRest ? `, ${effectiveRest.description}` : ""})`;
      const emptyTuple: unknown[] = [];
      const fixedArb = items.length === 0 ? fc.constant(emptyTuple) : fc.tuple(...items.map((c) => c.sampleArb));
      const withRestArb = effectiveRest
        ? fc.tuple(fixedArb, fc.array(effectiveRest.sampleArb, { maxLength: 3 })).map(([a, b]) => [...a, ...b])
        : fixedArb;
      return {
        description: desc,
        schema,
        sampleArb: fc.oneof(withRestArb, fc.array(fc.anything(), { maxLength: 4 }), fc.constant({})),
      };
    });

  // 4. Records & PartialRecords
  const recordArb: fc.Arbitrary<SchemaCase> = fc
    .record({
      partial: fc.boolean(),
      keyKind: fc.constantFrom<"string" | "stringMin" | "stringTrim" | "enum" | "numEnum" | "literal" | "numLiteral">(
        "string",
        "stringMin",
        "stringTrim",
        "enum",
        "numEnum",
        "literal",
        "numLiteral",
      ),
      val: childArb,
    })
    .map(({ partial, keyKind, val }): SchemaCase => {
      let keySchema: z.ZodType<string | number>;
      let keyDesc: string;
      let keyArb: fc.Arbitrary<string>;
      switch (keyKind) {
        case "stringMin":
          keySchema = z.string().min(1);
          keyDesc = "z.string().min(1)";
          keyArb = fc.constantFrom("a", "b", "", "x.y", "__proto__");
          break;
        case "stringTrim":
          keySchema = z.string().trim().toLowerCase();
          keyDesc = "z.string().trim().toLowerCase()";
          keyArb = fc.constantFrom("a", " B ", "C", "");
          break;
        case "enum":
          keySchema = z.enum(["a", "b", "c"]);
          keyDesc = 'z.enum(["a", "b", "c"])';
          keyArb = fc.constantFrom("a", "b", "c", "d");
          break;
        case "numEnum":
          keySchema = z.enum(SampleNumericEnum);
          keyDesc = "z.enum(SampleNumericEnum)";
          keyArb = fc.constantFrom("0", "1", "2", "A");
          break;
        case "literal":
          keySchema = z.literal(["k1", "k2"]);
          keyDesc = 'z.literal(["k1", "k2"])';
          keyArb = fc.constantFrom("k1", "k2", "k3");
          break;
        case "numLiteral":
          keySchema = z.literal([1, 2]);
          keyDesc = "z.literal([1, 2])";
          keyArb = fc.constantFrom("1", "2", "3", "a");
          break;
        default:
          keySchema = z.string();
          keyDesc = "z.string()";
          keyArb = fc.constantFrom("a", "b", "", "__proto__", "a.b");
          break;
      }
      const schema = partial ? z.partialRecord(keySchema, val.schema) : z.record(keySchema, val.schema);
      const desc = `${partial ? "z.partialRecord" : "z.record"}(${keyDesc}, ${val.description})`;
      return {
        description: desc,
        schema,
        sampleArb: fc.oneof(
          fc.dictionary(keyArb, val.sampleArb, { maxKeys: 4 }),
          fc.constant({}),
          fc.constant([]),
          fc.constant(new Date()),
        ),
      };
    });

  // 5. Set & Map
  const setArb: fc.Arbitrary<SchemaCase> = fc
    .record({
      val: childArb,
      min: fc.option(fc.integer({ min: 0, max: 2 }), { nil: undefined }),
      max: fc.option(fc.integer({ min: 1, max: 4 }), { nil: undefined }),
    })
    .map(({ val, min, max }): SchemaCase => {
      let s = z.set(val.schema);
      let desc = `z.set(${val.description})`;
      if (min !== undefined) {
        s = s.min(min);
        desc += `.min(${min})`;
      }
      if (max !== undefined) {
        s = s.max(max);
        desc += `.max(${max})`;
      }
      return {
        description: desc,
        schema: s,
        sampleArb: fc.oneof(
          fc.array(val.sampleArb, { maxLength: 4 }).map((arr) => new Set(arr)),
          fc.constant([]),
        ),
      };
    });

  const mapArb: fc.Arbitrary<SchemaCase> = fc
    .record({
      k: makeLeafSchemaArb(),
      v: childArb,
      min: fc.option(fc.integer({ min: 0, max: 2 }), { nil: undefined }),
      max: fc.option(fc.integer({ min: 1, max: 4 }), { nil: undefined }),
    })
    .map(({ k, v, min, max }): SchemaCase => {
      let s = z.map(k.schema, v.schema);
      let desc = `z.map(${k.description}, ${v.description})`;
      if (min !== undefined) {
        s = s.min(min);
        desc += `.min(${min})`;
      }
      if (max !== undefined) {
        s = s.max(max);
        desc += `.max(${max})`;
      }
      return {
        description: desc,
        schema: s,
        sampleArb: fc.oneof(
          fc.array(fc.tuple(k.sampleArb, v.sampleArb), { maxLength: 4 }).map((e) => new Map(e)),
          fc.constant({}),
        ),
      };
    });

  // 6. Wrappers: optional, nullable, nonoptional, readonly, default, prefault, catch
  const wrapperArb: fc.Arbitrary<SchemaCase> = fc
    .record({
      inner: childArb,
      wrap: fc.constantFrom<
        "optional" | "nullable" | "nonoptional" | "readonly" | "defaultPrim" | "defaultObj" | "prefault" | "catch"
      >("optional", "nullable", "nonoptional", "readonly", "defaultPrim", "defaultObj", "prefault", "catch"),
    })
    .map(({ inner, wrap }): SchemaCase => {
      switch (wrap) {
        case "optional":
          return {
            description: `(${inner.description}).optional()`,
            schema: inner.schema.optional(),
            sampleArb: fc.oneof(inner.sampleArb, fc.constant(undefined)),
          };
        case "nullable":
          return {
            description: `(${inner.description}).nullable()`,
            schema: inner.schema.nullable(),
            sampleArb: fc.oneof(inner.sampleArb, fc.constant(null)),
          };
        case "nonoptional":
          return {
            description: `(${inner.description}).optional().nonoptional()`,
            schema: inner.schema.optional().nonoptional(),
            sampleArb: fc.oneof(inner.sampleArb, fc.constant(undefined)),
          };
        case "readonly":
          return {
            description: `(${inner.description}).readonly()`,
            schema: inner.schema.readonly(),
            sampleArb: inner.sampleArb,
          };
        case "defaultPrim":
          return {
            description: `(${inner.description}).default("fallback")`,
            schema: inner.schema.default("fallback"),
            sampleArb: fc.oneof(inner.sampleArb, fc.constant(undefined)),
            hasDefault: true,
          };
        case "defaultObj":
          return {
            description: `z.object({ x: z.number() }).default({ x: 1 })`,
            schema: z.object({ x: z.number(), arr: z.array(z.string()).default([]) }).default({ x: 1, arr: ["a"] }),
            sampleArb: fc.oneof(
              fc.constant(undefined),
              fc.constant({ x: 2 }),
              fc.constant({ x: 2, arr: ["b"] }),
              fc.constant({ x: "bad" }),
            ),
            hasDefault: true,
          };
        case "prefault":
          return {
            description: `z.string().trim().toLowerCase().prefault("  HI  ")`,
            schema: z.string().trim().toLowerCase().prefault("  HI  "),
            sampleArb: fc.oneof(fc.constant(undefined), fc.string({ maxLength: 10 }), fc.integer()),
            hasDefault: true,
          };
        case "catch":
          return {
            description: `(${inner.description}).catch(() => ({ fallback: [1, 2] }))`,
            schema: inner.schema.catch(() => ({ fallback: [1, 2] })),
            sampleArb: fc.oneof(inner.sampleArb, fc.constant(undefined), fc.constant("bad")),
          };
      }
    });

  // 7. Discriminated Union & Plain Union
  const unionArb: fc.Arbitrary<SchemaCase> = fc
    .record({
      explicitDisc: fc.boolean(),
      discKey: fc.constantFrom("type", "kind", "__proto__", "a.b"),
      readonlyBranches: fc.boolean(),
      strictBranches: fc.boolean(),
      aVal: childArb,
      bVal: childArb,
    })
    .map(({ explicitDisc, discKey, readonlyBranches, strictBranches, aVal, bVal }): SchemaCase => {
      if (explicitDisc && discKey !== "__proto__") {
        const makeObj = (tag: string | number | boolean, payload: z.ZodType) => {
          const shape: Record<string, z.ZodType> = {};
          shape[discKey] = z.literal(tag);
          shape["payload"] = payload;
          const base = strictBranches ? z.strictObject(shape) : z.object(shape);
          return base;
        };
        const b1 = makeObj("alpha", aVal.schema);
        const b2 = makeObj("beta", bVal.schema);
        const schema = z.discriminatedUnion(discKey, [b1, b2]);
        const finalSchema = readonlyBranches ? schema.readonly() : schema;
        return {
          description: `z.discriminatedUnion(${JSON.stringify(discKey)}, [${strictBranches ? "strict" : "strip"}])`,
          schema: finalSchema,
          sampleArb: fc.oneof(
            aVal.sampleArb.map((p) => ({ [discKey]: "alpha", payload: p })),
            bVal.sampleArb.map((p) => ({ [discKey]: "beta", payload: p })),
            fc.constant({ [discKey]: "gamma", payload: 1 }),
            fc.constant({ payload: 1 }),
            fc.constant(null),
          ),
        };
      }
      // Plain union
      const opts = [aVal, bVal];
      const schema = z.union([aVal.schema, bVal.schema]);
      return {
        description: `z.union([${opts.map((o) => o.description).join(", ")}])`,
        schema,
        sampleArb: fc.oneof(aVal.sampleArb, bVal.sampleArb, fc.constant(null), fc.constant(undefined)),
      };
    });

  // 8. Intersection
  const intersectionArb: fc.Arbitrary<SchemaCase> = fc
    .record({
      leftVal: childArb,
      rightVal: childArb,
      mode: fc.constantFrom<"obj" | "prim" | "overlap" | "strictStrict" | "strictStrip">(
        "obj",
        "prim",
        "overlap",
        "strictStrict",
        "strictStrip",
      ),
    })
    .map(({ leftVal, rightVal, mode }): SchemaCase => {
      if (mode === "prim") {
        const schema = z.intersection(z.number().min(0), z.int32());
        return {
          description: "z.intersection(z.number().min(0), z.int32())",
          schema,
          sampleArb: fc.constantFrom(-1, 0, 1, 1.5, 42, "1", null),
        };
      }
      if (mode === "strictStrict") {
        const schema = z.intersection(
          z.strictObject({ a: leftVal.schema }),
          z.strictObject({ b: rightVal.schema }),
        );
        return {
          description: `z.intersection(strict{a:${leftVal.description}}, strict{b:${rightVal.description}})`,
          schema,
          sampleArb: fc
            .tuple(leftVal.sampleArb, rightVal.sampleArb, fc.boolean())
            .map(([a, b, extra]) => (extra ? { a, b, extra: 1 } : { a, b })),
        };
      }
      if (mode === "strictStrip") {
        const schema = z.intersection(
          z.strictObject({ a: leftVal.schema }),
          z.object({ b: rightVal.schema }),
        );
        return {
          description: `z.intersection(strict{a:${leftVal.description}}, strip{b:${rightVal.description}})`,
          schema,
          sampleArb: fc
            .tuple(leftVal.sampleArb, rightVal.sampleArb, fc.boolean())
            .map(([a, b, extra]) => (extra ? { a, b, extra: 1 } : { a, b })),
        };
      }
      if (mode === "overlap") {
        const schema = z.intersection(
          z.object({ shared: z.number(), a: leftVal.schema }),
          z.object({ shared: z.int32(), b: rightVal.schema }),
        );
        return {
          description: `z.intersection(obj{shared:num,a}, obj{shared:int32,b})`,
          schema,
          sampleArb: fc
            .tuple(fc.constantFrom(1, 1.5, -2, "x"), leftVal.sampleArb, rightVal.sampleArb)
            .map(([shared, a, b]) => ({ shared, a, b })),
        };
      }
      const schema = z.intersection(
        z.object({ a: leftVal.schema }),
        z.object({ b: rightVal.schema }),
      );
      return {
        description: `z.intersection(obj{a:${leftVal.description}}, obj{b:${rightVal.description}})`,
        schema,
        sampleArb: fc
          .tuple(leftVal.sampleArb, rightVal.sampleArb, fc.boolean())
          .map(([a, b, extra]) => (extra ? { a, b, extra: 1 } : { a, b })),
      };
    });

  // 9. Pipe
  const pipeArb: fc.Arbitrary<SchemaCase> = fc.constantFrom<SchemaCase>(
    {
      description: "z.string().trim().pipe(z.string().min(2).toLowerCase())",
      schema: z.string().trim().pipe(z.string().min(2).toLowerCase()),
      sampleArb: fc.constantFrom("  AB  ", " a ", "   ", "Hello", 123, null),
    },
    {
      description: "z.coerce.string().pipe(z.string().min(1))",
      schema: z.coerce.string().pipe(z.string().min(1)),
      sampleArb: fc.constantFrom(123, "", "hi", true, null, undefined),
    },
    {
      description: "z.string().pipe(z.coerce.number().int())",
      schema: z.string().pipe(z.coerce.number<string>().int()),
      sampleArb: fc.constantFrom("42", "3.14", "abc", "", 42, null),
    },
  );

  // 10. Recursive z.lazy() tree
  const lazyArb: fc.Arbitrary<SchemaCase> = fc
    .record({
      strict: fc.boolean(),
      withDefault: fc.boolean(),
      withReadonly: fc.boolean(),
    })
    .map(({ strict, withDefault, withReadonly }): SchemaCase => {
      interface TreeNode {
        readonly name: string;
        readonly children: ReadonlyArray<TreeNode>;
      }
      const Tree: z.ZodType<TreeNode> = z.lazy(() => {
        const childrenSchema = withDefault ? z.array(Tree).default([]) : z.array(Tree);
        const obj = strict
          ? z.strictObject({ name: z.string(), children: childrenSchema })
          : z.object({ name: z.string(), children: childrenSchema });
        return withReadonly ? obj.readonly() : obj;
      });
      return {
        description: `z.lazy(Tree strict=${strict} default=${withDefault} readonly=${withReadonly})`,
        schema: Tree,
        sampleArb: fc.constantFrom(
          { name: "root", children: [] },
          { name: "root" },
          { name: "root", children: [{ name: "c1", children: [] }], extra: 1 },
          { name: "root", children: [{ name: "c1", children: [{ name: "c2", children: [] }] }] },
          { name: "root", children: [{ name: 123, children: [] }] },
          null,
        ),
      };
    });

  return fc.oneof(
    { weight: 2, arbitrary: makeLeafSchemaArb() },
    { weight: 4, arbitrary: objectArb },
    { weight: 2, arbitrary: arrayArb },
    { weight: 2, arbitrary: tupleArb },
    { weight: 2, arbitrary: recordArb },
    { weight: 1, arbitrary: setArb },
    { weight: 1, arbitrary: mapArb },
    { weight: 3, arbitrary: wrapperArb },
    { weight: 2, arbitrary: unionArb },
    { weight: 2, arbitrary: intersectionArb },
    { weight: 1, arbitrary: pipeArb },
    { weight: 1, arbitrary: lazyArb },
  );
}

// Differential Oracle Runner for a single SchemaCase

export interface FuzzFailure {
  readonly schemaDesc: string;
  readonly phase:
    | "compile"
    | "code_safety"
    | "accept_reject"
    | "is_guard"
    | "output_mismatch"
    | "input_mutation"
    | "default_aliasing"
    | "json_parser"
    | "stringify"
    | "cast"
    | "auto_bundle";
  readonly detail: string;
  readonly inputPreview?: string;
}

export function previewInput(v: unknown): string {
  try {
    if (typeof v === "bigint") return `${v}n`;
    if (typeof v === "symbol") return v.toString();
    if (typeof v === "function") return "[Function]";
    if (v instanceof Date) return `Date(${v.getTime()})`;
    if (v instanceof Map) return `Map(${v.size})`;
    if (v instanceof Set) return `Set(${v.size})`;
    const s = JSON.stringify(v, (_k, val: unknown) => (typeof val === "bigint" ? `${val}n` : val));
    return s === undefined ? String(v) : s.slice(0, 200);
  } catch {
    return Object.prototype.toString.call(v);
  }
}

export function tryJsonStringify(v: unknown): { ok: true; json: string | undefined } | { ok: false } {
  try {
    return { ok: true, json: JSON.stringify(v) };
  } catch {
    return { ok: false };
  }
}

export function mutateDeep(v: unknown, seen = new Set<object>()): void {
  if (typeof v !== "object" || v === null || Object.isFrozen(v) || seen.has(v)) return;
  seen.add(v);
  if (Array.isArray(v)) {
    v.push("__MUTATED__");
    for (const item of v) mutateDeep(item, seen);
  } else if (v instanceof Date) {
    v.setTime(0);
  } else if (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null) {
    Reflect.set(v, "__mutated__", true);
    for (const k of Object.keys(v)) {
      if (k !== "__mutated__") mutateDeep(Reflect.get(v, k), seen);
    }
  }
}

export async function verifySchemaCase(
  sc: SchemaCase,
  inputs: ReadonlyArray<unknown>,
): Promise<FuzzFailure | null> {
  let parser: Awaited<ReturnType<typeof buildCompiledParser>>["parser"];
  let parserCode: string;
  let jsonParser: Awaited<ReturnType<typeof buildCompiledJsonParser>>["parser"];
  let jsonCode: string;
  let stringify: Awaited<ReturnType<typeof buildCompiledStringifier>>["stringify"];
  let stringifyCode: string;

  try {
    const p = await buildCompiledParser(sc.schema);
    parser = p.parser;
    parserCode = p.code;
    const jp = await buildCompiledJsonParser(sc.schema);
    jsonParser = jp.parser;
    jsonCode = jp.code;
    const st = await buildCompiledStringifier(sc.schema);
    stringify = st.stringify;
    stringifyCode = st.code;
  } catch (err) {
    return {
      schemaDesc: sc.description,
      phase: "compile",
      detail: err instanceof Error ? err.message : String(err),
    };
  }

  for (const [label, code] of [
    ["parser", parserCode],
    ["json", jsonCode],
    ["stringify", stringifyCode],
  ] as const) {
    if (code.includes("new Function") || /\beval\s*\(/.test(code)) {
      return {
        schemaDesc: sc.description,
        phase: "code_safety",
        detail: `${label} emitted forbidden dynamic eval/Function`,
      };
    }
  }

  // Test invalid JSON handling once per schema
  const badJsonRes = jsonParser.safeParse("{bad json");
  if (badJsonRes.ok) {
    return {
      schemaDesc: sc.description,
      phase: "json_parser",
      detail: "jsonParser accepted invalid JSON",
    };
  }

  // Default freshness check: parse undefined twice and mutate first result
  if (sc.hasDefault) {
    const r1 = parser.safeParse(undefined);
    if (r1.ok && typeof r1.value === "object" && r1.value !== null && !Object.isFrozen(r1.value)) {
      const snap1 = cloneInput(r1.value);
      mutateDeep(r1.value);
      const r2 = parser.safeParse(undefined);
      if (!r2.ok) {
        return {
          schemaDesc: sc.description,
          phase: "default_aliasing",
          detail: "second parse(undefined) failed after mutating first default",
        };
      }
      const diff = compareOutputs(r2.value, snap1, "$", false);
      if (diff) {
        return {
          schemaDesc: sc.description,
          phase: "default_aliasing",
          detail: `mutating default output aliased into subsequent parse: ${diff}`,
        };
      }
    }
  }

  for (const rawInput of inputs) {
    const inputForZod = cloneInput(rawInput);
    const inputForOpt = cloneInput(rawInput);
    const inputForIs = cloneInput(rawInput);
    const snap = captureFreezeSnapshot(inputForOpt);

    let expected: { success: true; data: unknown } | { success: false };
    try {
      expected = sc.schema.safeParse(inputForZod);
    } catch (err) {
      // Zod v4 throws "Unmergable intersection" even inside safeParse()
      if (err instanceof Error && err.message.includes("Unmergable intersection")) {
        expected = { success: false };
      } else {
        throw err;
      }
    }
    const actual = parser.safeParse(inputForOpt);

    // 1. Non-mutation of input object
    const mutErr = assertSnapshotUnchanged(snap, sc.description);
    if (mutErr) {
      return {
        schemaDesc: sc.description,
        phase: "input_mutation",
        detail: mutErr,
        inputPreview: previewInput(rawInput),
      };
    }

    // 2. Accept/reject parity
    if (actual.ok !== expected.success) {
      return {
        schemaDesc: sc.description,
        phase: "accept_reject",
        detail: `actual.ok=${String(actual.ok)} vs zod.success=${String(expected.success)}${!actual.ok ? ` (opt err: ${actual.path}: ${actual.message})` : ""}`,
        inputPreview: previewInput(rawInput),
      };
    }

    // 3. Type guard .is() parity
    const isRes = parser.is(inputForIs);
    if (isRes !== expected.success) {
      return {
        schemaDesc: sc.description,
        phase: "is_guard",
        detail: `parser.is()=${String(isRes)} vs zod.success=${String(expected.success)}`,
        inputPreview: previewInput(rawInput),
      };
    }

    if (expected.success && actual.ok) {
      // 4. Deep output value + keys + frozen parity
      const diff = compareOutputs(actual.value, expected.data, "$", true);
      if (diff) {
        return {
          schemaDesc: sc.description,
          phase: "output_mismatch",
          detail: diff,
          inputPreview: previewInput(rawInput),
        };
      }

      // 5. Stringifier parity on valid values
      const nativeStr = tryJsonStringify(actual.value);
      if (nativeStr.ok && nativeStr.json !== undefined) {
        let compiledStr: string;
        try {
          compiledStr = stringify(actual.value);
        } catch (err) {
          return {
            schemaDesc: sc.description,
            phase: "stringify",
            detail: `compiled stringify threw: ${err instanceof Error ? err.message : String(err)}`,
            inputPreview: previewInput(actual.value),
          };
        }
        let compiledParsed: unknown;
        let nativeParsed: unknown;
        try {
          compiledParsed = JSON.parse(compiledStr);
          nativeParsed = JSON.parse(nativeStr.json);
        } catch (err) {
          return {
            schemaDesc: sc.description,
            phase: "stringify",
            detail: `compiled stringify emitted invalid JSON (${compiledStr.slice(0, 120)}): ${err instanceof Error ? err.message : String(err)}`,
            inputPreview: previewInput(actual.value),
          };
        }
        const strDiff = compareOutputs(compiledParsed, nativeParsed, "$", false);
        if (strDiff) {
          return {
            schemaDesc: sc.description,
            phase: "stringify",
            detail: `JSON.parse(stringify(v)) !== JSON.parse(JSON.stringify(v)): ${strDiff} | compiled=${compiledStr.slice(0, 120)} native=${nativeStr.json.slice(0, 120)}`,
            inputPreview: previewInput(actual.value),
          };
        }
      }
    }

    // 6. compileJson parity when input is JSON-serializable
    const rawJson = tryJsonStringify(rawInput);
    if (rawJson.ok && rawJson.json !== undefined) {
      let jsonExpected: { success: true; data: unknown } | { success: false };
      try {
        jsonExpected = sc.schema.safeParse(JSON.parse(rawJson.json));
      } catch (err) {
        if (err instanceof Error && err.message.includes("Unmergable intersection")) {
          jsonExpected = { success: false };
        } else {
          throw err;
        }
      }
      const jsonActual = jsonParser.safeParse(rawJson.json);
      if (jsonActual.ok !== jsonExpected.success) {
        return {
          schemaDesc: sc.description,
          phase: "json_parser",
          detail: `jsonParser.ok=${String(jsonActual.ok)} vs zod.success=${String(jsonExpected.success)}`,
          inputPreview: rawJson.json.slice(0, 200),
        };
      }
    }
  }

  return null;
}

export async function runFuzzCampaign(options: {
  readonly schemaCount: number;
  readonly inputsPerSchema: number;
  readonly seed?: number;
  readonly maxDepth?: number;
  readonly stopOnFirst?: boolean;
}): Promise<FuzzFailure[]> {
  const seed = options.seed ?? 42;
  const maxDepth = options.maxDepth ?? 2;
  const schemaArb = makeRandomSchemaArb(maxDepth);
  const schemas = fc.sample(schemaArb, { numRuns: options.schemaCount, seed });
  const adversarial = createAdversarialInputs();
  const failures: FuzzFailure[] = [];

  for (let i = 0; i < schemas.length; i++) {
    const sc = schemas[i];
    if (!sc) continue;
    const sampled = fc.sample(sc.sampleArb, {
      numRuns: options.inputsPerSchema,
      seed: seed + i * 97 + 1,
    });
    const combined = [...adversarial, ...sampled];
    const failure = await verifySchemaCase(sc, combined);
    if (failure) {
      failures.push(failure);
      if (options.stopOnFirst) break;
    }
  }
  return failures;
}
