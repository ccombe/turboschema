/**
 * Aggressive randomized differential fuzzer for @turboschema/arktype (ArkType v3):
 *  - Arbitrary random ArkType v3 schema generator (depth <= 3) covering primitives,
 *    UTF-16 string bounds, formats (uuid, email, url, ip, base64, hex, creditCard, regex),
 *    built-in string morphs (trim/lower/upper + post-morph bounds), number bounds/divisors/integer/NaN,
 *    bigint, boolean, Date bounds, literals/enums, undefined/null/unknown/never,
 *    object modes (ignore, reject, delete), optional vs default keys, index signatures,
 *    unions & discriminated unions, intersections/merges, arrays, tuples (fixed/optional/rest),
 *    records, Set, Map, and recursive scope().
 *  - Strict differential oracle comparing WITHOUT turboschema (live `arktype`) vs WITH turboschema
 *    across parse/assert, safeParse/Schema(x), is/allows, compileJson, compileStringify,
 *    input immutability, AND a real esbuild-bundled zero-code-change auto-mode oracle comparing
 *    bundles WITHOUT turboschemaEsbuild vs WITH turboschemaEsbuild.
 */

import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { scope, type } from "arktype";
import * as esbuild from "esbuild";
import fc from "fast-check";
import {
  compileArkTypeToCode,
  extractArkTypeAllowsIR,
  extractArkTypeIR,
} from "@turboschema/arktype/extractor";
import { compileIRToCode } from "@turboschema/codegen";
import { turboschemaEsbuild } from "@turboschema/esbuild";
import {
  ArkTypeErrors,
  type CompiledJsonParser,
  type CompiledParser,
} from "@turboschema/runtime";
import {
  WEIRD_KEYS,
  WEIRD_STRINGS,
  assertSnapshotUnchanged,
  captureFreezeSnapshot,
  cloneInput,
  compareOutputs,
  createAdversarialInputs,
  previewInput,
  tryJsonStringify,
  type FuzzFailure,
} from "./lib.ts";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const RUNTIME_ENTRY = resolve(REPO_ROOT, "packages/turboschema-runtime/dist/index.js");
const RUNTIME_URL = pathToFileURL(RUNTIME_ENTRY).href;
const NODE_MODULES_DIR = resolve(REPO_ROOT, "node_modules");

let arkSeq = 0;

export type AnyArkSchema = type.Any;

export interface ArkTypeSchemaCase {
  readonly description: string;
  readonly schema: AnyArkSchema;
  readonly sampleArb: fc.Arbitrary<unknown>;
  readonly hasMorph?: boolean;
}

interface ArkTypeCompiledApplyParser {
  parse(v: unknown): unknown;
  apply(v: unknown): unknown;
  is(v: unknown): boolean;
}

function isCompiledParserLike(val: unknown): val is CompiledParser<unknown> {
  return (
    typeof val === "object" &&
    val !== null &&
    "parse" in val &&
    typeof val.parse === "function" &&
    "safeParse" in val &&
    typeof val.safeParse === "function" &&
    "is" in val &&
    typeof val.is === "function"
  );
}

function isCompiledApplyParserLike(val: unknown): val is ArkTypeCompiledApplyParser {
  return (
    typeof val === "object" &&
    val !== null &&
    "parse" in val &&
    typeof val.parse === "function" &&
    "apply" in val &&
    typeof val.apply === "function" &&
    "is" in val &&
    typeof val.is === "function"
  );
}

function isCompiledJsonParserLike(val: unknown): val is CompiledJsonParser<unknown> {
  return (
    typeof val === "object" &&
    val !== null &&
    "parse" in val &&
    typeof val.parse === "function" &&
    "safeParse" in val &&
    typeof val.safeParse === "function"
  );
}

function isArkSchemaLike(val: unknown): val is AnyArkSchema {
  return (
    typeof val === "function" &&
    typeof Reflect.get(val, "assert") === "function" &&
    typeof Reflect.get(val, "allows") === "function" &&
    typeof Reflect.get(val, "array") === "function"
  );
}

function toArkSchema(val: unknown): AnyArkSchema {
  if (!isArkSchemaLike(val)) {
    throw new Error("expected an ArkType schema instance");
  }
  return val;
}

function callArkMethod(target: unknown, method: string, ...args: unknown[]): AnyArkSchema {
  if (typeof target !== "function" && (typeof target !== "object" || target === null)) {
    throw new Error(`cannot call ${method} on non-object`);
  }
  const fn: unknown = Reflect.get(target, method);
  if (typeof fn !== "function") {
    throw new Error(`ArkType schema missing method ${method}`);
  }
  return toArkSchema(Reflect.apply(fn, target, args));
}

async function loadArkModuleExport(code: string): Promise<unknown> {
  const hash = createHash("sha256").update(code).digest("hex").slice(0, 12);
  const file = join(tmpdir(), `arktype-fuzz-${process.pid}-${++arkSeq}-${hash}.mjs`);
  await writeFile(file, code, "utf8");
  try {
    const mod: unknown = await import(pathToFileURL(file).href);
    if (typeof mod !== "object" || mod === null || !("default" in mod)) {
      throw new Error("emitted module missing default export");
    }
    return mod.default;
  } finally {
    await rm(file, { force: true }).catch(() => {});
  }
}

async function buildCompiledArkParser(
  schema: AnyArkSchema,
): Promise<{ parser: CompiledParser<unknown>; code: string }> {
  const { code } = compileArkTypeToCode(schema, {
    target: "parser",
    runtimeSpecifier: RUNTIME_URL,
  });
  const exported = await loadArkModuleExport(code);
  if (!isCompiledParserLike(exported)) {
    throw new Error("emitted module default export is not a CompiledParser");
  }
  return { parser: exported, code };
}

async function buildCompiledArkApplyParser(
  schema: AnyArkSchema,
): Promise<{ parser: ArkTypeCompiledApplyParser; code: string }> {
  const ir = extractArkTypeIR(schema);
  const { code } = compileIRToCode(ir, {
    target: "parser",
    runtimeSpecifier: RUNTIME_URL,
    resultStyle: "arktype",
  });
  const exported = await loadArkModuleExport(code);
  if (!isCompiledApplyParserLike(exported)) {
    throw new Error("emitted arktype-style module default export missing apply/parse/is");
  }
  return { parser: exported, code };
}

async function buildCompiledArkAllowsParser(
  schema: AnyArkSchema,
): Promise<{ parser: CompiledParser<unknown>; code: string }> {
  const ir = extractArkTypeAllowsIR(schema);
  const { code } = compileIRToCode(ir, {
    target: "parser",
    runtimeSpecifier: RUNTIME_URL,
  });
  const exported = await loadArkModuleExport(code);
  if (!isCompiledParserLike(exported)) {
    throw new Error("emitted allows module default export is not a CompiledParser");
  }
  return { parser: exported, code };
}

async function buildCompiledArkJsonParser(
  schema: AnyArkSchema,
): Promise<{ parser: CompiledJsonParser<unknown>; code: string }> {
  const { code } = compileArkTypeToCode(schema, {
    target: "json",
    runtimeSpecifier: RUNTIME_URL,
  });
  const exported = await loadArkModuleExport(code);
  if (!isCompiledJsonParserLike(exported)) {
    throw new Error("emitted module default export is not a CompiledJsonParser");
  }
  return { parser: exported, code };
}

async function buildCompiledArkStringifier(
  schema: AnyArkSchema,
): Promise<{ stringify: (val: unknown) => string; code: string }> {
  const { code } = compileArkTypeToCode(schema, {
    target: "stringify",
    runtimeSpecifier: RUNTIME_URL,
  });
  const exported = await loadArkModuleExport(code);
  if (typeof exported !== "function") {
    throw new Error("emitted module default export is not a stringifier function");
  }
  return { stringify: (val: unknown) => String(exported(val)), code };
}

function makeSparseArray(items: ReadonlyArray<unknown>): unknown[] {
  const arr = new Array<unknown>(items.length + 2);
  for (let i = 0; i < items.length; i++) {
    if (i % 2 === 0) arr[i] = items[i];
  }
  return arr;
}

function makeArkStringSchemaArb(): fc.Arbitrary<ArkTypeSchemaCase> {
  const plainString = fc
    .record({
      min: fc.option(fc.tuple(fc.integer({ min: 0, max: 4 }), fc.boolean()), { nil: undefined }),
      max: fc.option(fc.tuple(fc.integer({ min: 2, max: 10 }), fc.boolean()), { nil: undefined }),
      exact: fc.option(fc.integer({ min: 0, max: 6 }), { nil: undefined }),
      morph: fc.constantFrom<"none" | "trim" | "lower" | "upper" | "trimLower" | "trimBounded">(
        "none",
        "none",
        "trim",
        "lower",
        "upper",
        "trimLower",
        "trimBounded",
      ),
      brand: fc.boolean(),
      identityPipe: fc.boolean(),
      regex: fc.option(
        fc.constantFrom(/^[a-z]+$/i, /a\/b/, /[/\\]/, /(?:)/, /^[\s\S]*$/m, /foo.bar/s, /\p{L}+/u),
        { nil: undefined },
      ),
    })
    .map((cfg): ArkTypeSchemaCase => {
      if (cfg.morph !== "none") {
        let s: AnyArkSchema;
        let desc: string;
        if (cfg.morph === "trim") {
          s = type("string.trim");
          desc = 'type("string.trim")';
        } else if (cfg.morph === "lower") {
          s = type("string.lower");
          desc = 'type("string.lower")';
        } else if (cfg.morph === "upper") {
          s = type("string.upper");
          desc = 'type("string.upper")';
        } else if (cfg.morph === "trimLower") {
          s = type("string.trim").pipe(type("string.lower"));
          desc = 'type("string.trim").pipe(type("string.lower"))';
        } else {
          s = type("string.trim").to("1 <= string <= 8");
          desc = 'type("string.trim").to("1 <= string <= 8")';
        }
        if (cfg.brand) {
          s = callArkMethod(s, "brand", "Tag");
          desc += '.brand("Tag")';
        }
        if (cfg.identityPipe) {
          s = callArkMethod(s, "pipe", (x: string) => x);
          desc += ".pipe(id)";
        }
        return {
          description: desc,
          schema: s,
          hasMorph: true,
          sampleArb: fc.oneof(
            fc.constantFrom("  AbC  ", "  a  ", "   ", "", "123456789", "  hello world  ", "🚀"),
            fc.string({ maxLength: 12 }),
            fc.constantFrom(...WEIRD_STRINGS),
            fc.integer(),
            fc.constant(null),
            fc.constant(undefined),
          ),
        };
      }

      let s: AnyArkSchema = type("string");
      const parts: string[] = ['type("string")'];

      if (cfg.exact !== undefined && cfg.min === undefined && cfg.max === undefined) {
        s = callArkMethod(s, "exactlyLength", cfg.exact);
        parts.push(`.exactlyLength(${cfg.exact})`);
      } else {
        if (cfg.min !== undefined) {
          const [n, inclusive] = cfg.min;
          s = callArkMethod(s, inclusive ? "atLeastLength" : "moreThanLength", n);
          parts.push(inclusive ? `.atLeastLength(${n})` : `.moreThanLength(${n})`);
        }
        if (cfg.max !== undefined) {
          const [n, inclusive] = cfg.max;
          const minEff = cfg.min ? (cfg.min[1] ? cfg.min[0] : cfg.min[0] + 1) : 0;
          const safeMax = Math.max(n, minEff + (inclusive ? 0 : 1));
          s = callArkMethod(s, inclusive ? "atMostLength" : "lessThanLength", safeMax);
          parts.push(inclusive ? `.atMostLength(${safeMax})` : `.lessThanLength(${safeMax})`);
        }
      }
      if (cfg.regex !== undefined) {
        s = callArkMethod(s, "matching", cfg.regex);
        parts.push(`.matching(${cfg.regex.toString()})`);
      }
      if (cfg.brand) {
        s = callArkMethod(s, "brand", "StrTag");
        parts.push('.brand("StrTag")');
      }
      if (cfg.identityPipe) {
        s = callArkMethod(s, "pipe", (x: string) => x);
        parts.push(".pipe(id)");
      }

      return {
        description: parts.join(""),
        schema: s,
        sampleArb: fc.oneof(
          fc.constantFrom("", "a", "ab", "abc", "a/b", "foo\nbar", "🚀", "🚀🚀", "  hi  "),
          fc.string({ maxLength: 14 }),
          fc.constantFrom(...WEIRD_STRINGS),
          fc.integer(),
          fc.boolean(),
          fc.constant(null),
          fc.constant(undefined),
        ),
      };
    });

  const formattedString = fc.constantFrom<ArkTypeSchemaCase>(
    {
      description: 'type("string.uuid")',
      schema: type("string.uuid"),
      sampleArb: fc.oneof(
        fc.uuid(),
        fc.constantFrom("550e8400-e29b-41d4-a716-446655440000", "00000000-0000-0000-0000-000000000000", "not-a-uuid", ""),
        fc.string({ maxLength: 40 }),
      ),
    },
    {
      description: 'type("string.uuid.v4")',
      schema: type("string.uuid.v4"),
      sampleArb: fc.oneof(
        fc.uuid(),
        fc.constantFrom("550e8400-e29b-41d4-a716-446655440000", "550e8400-e29b-11d4-a716-446655440000", "not-a-uuid", ""),
      ),
    },
    {
      description: 'type("string.email")',
      schema: type("string.email"),
      sampleArb: fc.oneof(
        fc.constantFrom("user@example.com", "a.b+c@sub.domain.org", "bad@", "@bad", "a@b", ""),
        fc.string({ maxLength: 20 }),
      ),
    },
    {
      description: 'type("string.url")',
      schema: type("string.url"),
      sampleArb: fc.oneof(
        fc.constantFrom(
          "https://example.com/a",
          "  https://example.com/a\t\n ",
          "https://example.com/\ta",
          "http://localhost:3000",
          "ftp://files.example.com",
          "not a url",
          "",
        ),
        fc.string({ maxLength: 30 }),
      ),
    },
    {
      description: 'type("string.ip")',
      schema: type("string.ip"),
      sampleArb: fc.constantFrom("127.0.0.1", "255.255.255.0", "256.0.0.1", "::1", "2001:db8::1", "::1\n", "abc"),
    },
    {
      description: 'type("string.ip.v4")',
      schema: type("string.ip.v4"),
      sampleArb: fc.constantFrom("127.0.0.1", "255.255.255.0", "256.0.0.1", "01.2.3.4", "::1", "abc"),
    },
    {
      description: 'type("string.ip.v6")',
      schema: type("string.ip.v6"),
      sampleArb: fc.constantFrom("::1", "2001:db8::1", "127.0.0.1", "::1\n", "fe80::1%eth0", "bad"),
    },
    {
      description: 'type("string.base64")',
      schema: type("string.base64"),
      sampleArb: fc.constantFrom("dGVzdA==", "YWJj", "abc", "dGVz\ndA==", "not base64!", ""),
    },
    {
      description: 'type("string.base64.url")',
      schema: type("string.base64.url"),
      sampleArb: fc.constantFrom("dGVzdA", "YWJj", "a", "ab-_12", "bad+/", ""),
    },
    {
      description: 'type("string.hex")',
      schema: type("string.hex"),
      sampleArb: fc.constantFrom("deadbeef", "deadBEEF", "0xdeadbeef", "0123456789abcdef", "xyz", ""),
    },
    {
      description: 'type("string.creditCard")',
      schema: type("string.creditCard"),
      sampleArb: fc.constantFrom("4532015112830366", "4532015112830367", "4111111111111111", "4111-1111-1111-1111", "123", ""),
    },
    {
      description: 'type("string.digits")',
      schema: type("string.digits"),
      sampleArb: fc.constantFrom("012345", "42", "-1", "12.3", "", "abc"),
    },
    {
      description: 'type("string.semver")',
      schema: type("string.semver"),
      sampleArb: fc.constantFrom("1.2.3", "0.0.1", "1.2.3-alpha.1", "1.2", "v1.2.3", ""),
    },
    {
      description: 'type("string.date.iso")',
      schema: type("string.date.iso"),
      sampleArb: fc.constantFrom("2026-01-01T00:00:00Z", "2026-01-01", "2026-02-30", "bad", ""),
    },
    {
      description: 'type("2 <= string <= 4") utf16 emoji',
      schema: type("2 <= string <= 4"),
      sampleArb: fc.constantFrom("a", "ab", "🚀", "🚀🚀", "a🚀b", "🚀🚀🚀", "\ud800\ud800"),
    },
    {
      description: 'type("string == 2") utf16 emoji',
      schema: type("string == 2"),
      sampleArb: fc.constantFrom("a", "ab", "abc", "🚀", "🚀🚀", "a🚀"),
    },
  );

  return fc.oneof({ weight: 3, arbitrary: plainString }, { weight: 1, arbitrary: formattedString });
}

function makeArkNumberSchemaArb(): fc.Arbitrary<ArkTypeSchemaCase> {
  return fc
    .record({
      kind: fc.constantFrom<"number" | "integer" | "nan">("number", "number", "integer", "nan"),
      min: fc.option(fc.tuple(fc.constantFrom(-100, -1, 0, 1, 10), fc.boolean()), { nil: undefined }),
      max: fc.option(fc.tuple(fc.constantFrom(-1, 0, 10, 100, 1000), fc.boolean()), { nil: undefined }),
      divisor: fc.option(fc.constantFrom(2, 3, 5, 10), { nil: undefined }),
    })
    .map((cfg): ArkTypeSchemaCase => {
      if (cfg.kind === "nan") {
        return {
          description: 'type("number.NaN")',
          schema: type("number.NaN"),
          sampleArb: fc.constantFrom(Number.NaN, 0, -0, Infinity, -Infinity, "NaN", null, undefined),
        };
      }

      let s: AnyArkSchema = cfg.kind === "integer" ? type("number.integer") : type("number");
      const parts: string[] = [cfg.kind === "integer" ? 'type("number.integer")' : 'type("number")'];

      if (cfg.min !== undefined) {
        const [v, inc] = cfg.min;
        s = callArkMethod(s, inc ? "atLeast" : "moreThan", v);
        parts.push(inc ? `.atLeast(${v})` : `.moreThan(${v})`);
      }
      if (cfg.max !== undefined) {
        const [v, inc] = cfg.max;
        const minEff = cfg.min ? (cfg.min[1] ? cfg.min[0] : cfg.min[0] + 1) : -1000;
        const minSpan = cfg.divisor !== undefined ? cfg.divisor * 2 : inc ? 0 : 1;
        const safeMax = Math.max(v, minEff + minSpan);
        s = callArkMethod(s, inc ? "atMost" : "lessThan", safeMax);
        parts.push(inc ? `.atMost(${safeMax})` : `.lessThan(${safeMax})`);
      }
      if (cfg.divisor !== undefined) {
        s = callArkMethod(s, "divisibleBy", cfg.divisor);
        parts.push(`.divisibleBy(${cfg.divisor})`);
      }

      return {
        description: parts.join(""),
        schema: s,
        sampleArb: fc.oneof(
          fc.integer({ min: -120, max: 120 }),
          fc.double({ min: -120, max: 120 }),
          fc.constantFrom(
            -0,
            0,
            0.1,
            0.5,
            1,
            2,
            3,
            5,
            5 + 1e-15,
            10,
            Number.NaN,
            Number.POSITIVE_INFINITY,
            Number.NEGATIVE_INFINITY,
            Number.MAX_SAFE_INTEGER,
            Number.MAX_SAFE_INTEGER + 1,
            "42",
            null,
            undefined,
          ),
        ),
      };
    });
}

function makeArkDateSchemaArb(): fc.Arbitrary<ArkTypeSchemaCase> {
  return fc
    .record({
      hasMin: fc.boolean(),
      hasMax: fc.boolean(),
      minExclusive: fc.boolean(),
      maxExclusive: fc.boolean(),
    })
    .map((cfg): ArkTypeSchemaCase => {
      let s: AnyArkSchema = type("Date");
      const parts: string[] = ['type("Date")'];
      if (cfg.hasMin) {
        const d = new Date("2020-01-01T00:00:00.000Z");
        s = callArkMethod(s, cfg.minExclusive ? "laterThan" : "atOrAfter", d);
        parts.push(cfg.minExclusive ? ".laterThan(2020)" : ".atOrAfter(2020)");
      }
      if (cfg.hasMax) {
        const d = new Date("2030-01-01T00:00:00.000Z");
        s = callArkMethod(s, cfg.maxExclusive ? "earlierThan" : "atOrBefore", d);
        parts.push(cfg.maxExclusive ? ".earlierThan(2030)" : ".atOrBefore(2030)");
      }
      return {
        description: parts.join(""),
        schema: s,
        sampleArb: fc.constantFrom(
          new Date("2019-12-31T23:59:59.999Z"),
          new Date("2020-01-01T00:00:00.000Z"),
          new Date("2020-01-01T00:00:00.001Z"),
          new Date("2025-06-15T12:00:00.000Z"),
          new Date("2029-12-31T23:59:59.999Z"),
          new Date("2030-01-01T00:00:00.000Z"),
          new Date("2031-01-01T00:00:00.000Z"),
          new Date(Number.NaN),
          "2025-06-15T12:00:00.000Z",
          0,
          null,
          undefined,
        ),
      };
    });
}

function makeArkLiteralOrUnitSchemaArb(): fc.Arbitrary<ArkTypeSchemaCase> {
  const litPool = [
    "a",
    "b",
    "",
    'q"u\\o\nte',
    "line\u2028sep",
    "🚀",
    0,
    -0,
    1,
    42,
    true,
    false,
    0n,
    7n,
  ] as const;

  const singleUnit = fc.constantFrom(...litPool).map((val): ArkTypeSchemaCase => ({
    description: `type.unit(${typeof val === "bigint" ? `${val}n` : Object.is(val, -0) ? "-0" : JSON.stringify(val)})`,
    schema: type.unit(val),
    sampleArb: fc.constantFrom(val, "other", 0, -0, 1, true, false, null, undefined, 0n, 7n, Number.NaN),
  }));

  const stringEnumArb = fc
    .uniqueArray(fc.constantFrom("a", "b", "c", "d", "e", "f", "", 'x"y', "line\nbreak", "🚀"), {
      minLength: 2,
      maxLength: 7,
    })
    .map((vals): ArkTypeSchemaCase => ({
      description: `type.enumerated(${vals.map((x) => JSON.stringify(x)).join(", ")})`,
      schema: type.enumerated(...vals),
      sampleArb: fc.constantFrom(...vals, "nope", 0, null, undefined),
    }));

  const mixedUnitsArb = fc.constant<ArkTypeSchemaCase>({
    description: 'type.enumerated("a", 1, true, null, 0n)',
    schema: type.enumerated("a", 1, true, null, 0n),
    sampleArb: fc.constantFrom("a", "b", 1, 0, -0, true, false, null, undefined, 0n, 1n),
  });

  return fc.oneof(singleUnit, stringEnumArb, mixedUnitsArb);
}

function makeArkSimplePrimitiveSchemaArb(): fc.Arbitrary<ArkTypeSchemaCase> {
  return fc.constantFrom<ArkTypeSchemaCase>(
    { description: 'type("boolean")', schema: type("boolean"), sampleArb: fc.constantFrom(true, false, 0, 1, "true", null, undefined) },
    { description: 'type("bigint")', schema: type("bigint"), sampleArb: fc.constantFrom(-10n, -1n, 0n, 42n, 9223372036854775808n, 0, "42", null, undefined) },
    { description: 'type("null")', schema: type("null"), sampleArb: fc.constantFrom(null, undefined, 0, false, "") },
    { description: 'type("undefined")', schema: type("undefined"), sampleArb: fc.constantFrom(undefined, null, 0, "") },
    { description: 'type("unknown")', schema: type("unknown"), sampleArb: fc.constantFrom("a", 1, null, undefined, { x: 1 }, [1], Number.NaN) },
    { description: 'type("never")', schema: type("never"), sampleArb: fc.constantFrom(null, undefined, 0, "", {}) },
    { description: 'type("object")', schema: type("object"), sampleArb: fc.constantFrom({}, { a: 1 }, [], [1], () => 1, new Date(), null, undefined, "str", 42) },
    { description: 'type("Set")', schema: type("Set"), sampleArb: fc.constantFrom(new Set(), new Set([1, "a"]), [], {}, null, undefined) },
    { description: 'type("Map")', schema: type("Map"), sampleArb: fc.constantFrom(new Map(), new Map([["a", 1]]), {}, [], null, undefined) },
  );
}

export function makeArkLeafSchemaArb(): fc.Arbitrary<ArkTypeSchemaCase> {
  return fc.oneof(
    { weight: 3, arbitrary: makeArkStringSchemaArb() },
    { weight: 3, arbitrary: makeArkNumberSchemaArb() },
    { weight: 2, arbitrary: makeArkDateSchemaArb() },
    { weight: 3, arbitrary: makeArkLiteralOrUnitSchemaArb() },
    { weight: 2, arbitrary: makeArkSimplePrimitiveSchemaArb() },
  );
}

function makeArkObjectSampleArb(
  entries: ReadonlyArray<readonly [string, fc.Arbitrary<unknown>]>,
  extraArb?: fc.Arbitrary<unknown>,
): fc.Arbitrary<unknown> {
  return fc
    .record({
      presentMask: fc.array(fc.boolean(), { minLength: entries.length, maxLength: entries.length }),
      undefMask: fc.array(fc.boolean(), { minLength: entries.length, maxLength: entries.length }),
      vals: fc.tuple(...entries.map(([, arb]) => arb)),
      addExtra: fc.boolean(),
      extraVal: extraArb ?? fc.constantFrom("extra-str", 123, true, undefined),
      nullProto: fc.boolean(),
      makeFirstNonEnum: fc.boolean(),
      asArray: fc.boolean(),
    })
    .map(({ presentMask, undefMask, vals, addExtra, extraVal, nullProto, makeFirstNonEnum, asArray }) => {
      if (asArray && entries.length <= 2) {
        const arr: unknown[] = ["a", 1];
        for (let i = 0; i < entries.length; i++) {
          const entry = entries[i];
          if (!entry) continue;
          const [k] = entry;
          if (presentMask[i] !== false) {
            Object.defineProperty(arr, k, {
              value: undefMask[i] ? undefined : vals[i],
              enumerable: true,
              configurable: true,
              writable: true,
            });
          }
        }
        return arr;
      }
      const obj: Record<string, unknown> = nullProto ? Object.create(null) : {};
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];
        if (!entry) continue;
        const [k] = entry;
        if (presentMask[i] !== false) {
          Object.defineProperty(obj, k, {
            value: undefMask[i] ? undefined : vals[i],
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

function makeDefaultablePropSchemaArb(): fc.Arbitrary<{
  readonly def: unknown;
  readonly desc: string;
  readonly sampleArb: fc.Arbitrary<unknown>;
  readonly hasMorph?: boolean;
}> {
  return fc.constantFrom(
    { def: type("string").default("def"), desc: 'type("string").default("def")', sampleArb: fc.constantFrom("hi", "", undefined, 123) },
    { def: type("number.integer >= 0").default(7), desc: 'type("number.integer >= 0").default(7)', sampleArb: fc.constantFrom(0, 5, -1, 1.5, undefined, "7") },
    { def: type("boolean").default(false), desc: 'type("boolean").default(false)', sampleArb: fc.constantFrom(true, false, undefined, 0) },
    { def: type("string.trim").default("  hi  "), desc: 'type("string.trim").default("  hi  ")', sampleArb: fc.constantFrom("  ok  ", "a", "", undefined, 42), hasMorph: true },
    { def: type("string.lower").default("ABC"), desc: 'type("string.lower").default("ABC")', sampleArb: fc.constantFrom("XYZ", "abc", undefined, 1), hasMorph: true },
    { def: type('"a" | "b"').default("a"), desc: 'type(\'"a" | "b"\').default("a")', sampleArb: fc.constantFrom("a", "b", "c", undefined) },
  );
}

export function makeRandomArkTypeSchemaArb(maxDepth = 2): fc.Arbitrary<ArkTypeSchemaCase> {
  if (maxDepth <= 0) {
    return makeArkLeafSchemaArb();
  }

  const childArb = makeRandomArkTypeSchemaArb(maxDepth - 1);

  const objectArb: fc.Arbitrary<ArkTypeSchemaCase> = fc
    .record({
      mode: fc.constantFrom<"ignore" | "reject" | "delete" | "catchall">("ignore", "reject", "delete", "catchall"),
      keyCountTier: fc.constantFrom<"small" | "boundary6" | "large7" | "large10">("small", "small", "boundary6", "large7", "large10"),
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
      const propChildArb = keys.length > 4 ? makeArkLeafSchemaArb() : childArb;
      return fc
        .tuple(
          fc.tuple(...keys.map(() => propChildArb)),
          fc.array(fc.constantFrom<"req" | "opt" | "def" | "optUndef">("req", "req", "opt", "def", "optUndef"), {
            minLength: keys.length,
            maxLength: keys.length,
          }),
          fc.tuple(...keys.map(() => makeDefaultablePropSchemaArb())),
        )
        .map(([propCases, propModes, defCases]): ArkTypeSchemaCase => {
          const defObj: Record<string, unknown> = {};
          const entries: Array<readonly [string, fc.Arbitrary<unknown>]> = [];
          const fallbackEntries: Array<readonly [string, unknown]> = [];
          const descParts: string[] = [];
          let hasMorph = false;

          if (mode === "reject") {
            defObj["+"] = "reject";
            descParts.push('"+": "reject"');
          } else if (mode === "delete") {
            defObj["+"] = "delete";
            descParts.push('"+": "delete"');
          }
          if (mode === "catchall") {
            defObj["[string]"] = catchallChild.schema;
            descParts.push(`"[string]": ${catchallChild.description}`);
            if (catchallChild.hasMorph) hasMorph = true;
          }

          for (let i = 0; i < keys.length; i++) {
            const k = keys[i];
            const pc = propCases[i];
            const pm = propModes[i] ?? "req";
            const dc = defCases[i];
            if (k === undefined || !pc || !dc) continue;

            if (pm === "opt" && k !== "__proto__") {
              Object.defineProperty(defObj, `${k}?`, { value: pc.schema, enumerable: true, configurable: true, writable: true });
              entries.push([k, pc.sampleArb]);
              fallbackEntries.push([k, pc.schema]);
              descParts.push(`${JSON.stringify(`${k}?`)}: ${pc.description}`);
              if (pc.hasMorph) hasMorph = true;
            } else if (pm === "optUndef" && k !== "__proto__" && !pc.hasMorph) {
              const withUndef = pc.schema.or(type("undefined"));
              Object.defineProperty(defObj, `${k}?`, { value: withUndef, enumerable: true, configurable: true, writable: true });
              entries.push([k, fc.oneof(pc.sampleArb, fc.constant(undefined))]);
              fallbackEntries.push([k, withUndef]);
              descParts.push(`${JSON.stringify(`${k}?`)}: ${pc.description} | undefined`);
            } else if (pm === "def") {
              Object.defineProperty(defObj, k, { value: dc.def, enumerable: true, configurable: true, writable: true });
              entries.push([k, dc.sampleArb]);
              fallbackEntries.push([k, dc.def]);
              descParts.push(`${JSON.stringify(k)}: ${dc.desc}`);
              hasMorph = true;
            } else {
              Object.defineProperty(defObj, k, { value: pc.schema, enumerable: true, configurable: true, writable: true });
              entries.push([k, pc.sampleArb]);
              fallbackEntries.push([k, pc.schema]);
              descParts.push(`${JSON.stringify(k)}: ${pc.description}`);
              if (pc.hasMorph) hasMorph = true;
            }
          }

          let built: AnyArkSchema;
          try {
            built = toArkSchema(type.raw(defObj));
          } catch {
            const safeObj: Record<string, unknown> = {};
            if (mode === "reject") safeObj["+"] = "reject";
            else if (mode === "delete") safeObj["+"] = "delete";
            for (const [k, s] of fallbackEntries) {
              Object.defineProperty(safeObj, k, { value: s, enumerable: true, configurable: true, writable: true });
            }
            built = toArkSchema(type.raw(safeObj));
          }

          return {
            description: `type({ ${descParts.join(", ")} })`,
            schema: built,
            hasMorph,
            sampleArb: fc.oneof(
              makeArkObjectSampleArb(entries, mode === "catchall" ? catchallChild.sampleArb : undefined),
              fc.constant({}),
              fc.constant([]),
              fc.constant(new Date()),
              fc.constant(() => 1),
              fc.constant(null),
            ),
          };
        });
    });

  const arrayArb: fc.Arbitrary<ArkTypeSchemaCase> = fc
    .record({
      el: childArb,
      min: fc.option(fc.tuple(fc.integer({ min: 0, max: 2 }), fc.boolean()), { nil: undefined }),
      max: fc.option(fc.tuple(fc.integer({ min: 1, max: 4 }), fc.boolean()), { nil: undefined }),
      exact: fc.option(fc.integer({ min: 0, max: 3 }), { nil: undefined }),
    })
    .map(({ el, min, max, exact }): ArkTypeSchemaCase => {
      let s: AnyArkSchema = el.schema.array();
      const parts: string[] = [`${el.description}.array()`];
      if (exact !== undefined && min === undefined && max === undefined) {
        s = callArkMethod(s, "exactlyLength", exact);
        parts.push(`.exactlyLength(${exact})`);
      } else {
        if (min !== undefined) {
          const [n, inc] = min;
          s = callArkMethod(s, inc ? "atLeastLength" : "moreThanLength", n);
          parts.push(inc ? `.atLeastLength(${n})` : `.moreThanLength(${n})`);
        }
        if (max !== undefined) {
          const [n, inc] = max;
          const minEff = min ? (min[1] ? min[0] : min[0] + 1) : 0;
          const safeMax = Math.max(n, minEff + (inc ? 0 : 1));
          s = callArkMethod(s, inc ? "atMostLength" : "lessThanLength", safeMax);
          parts.push(inc ? `.atMostLength(${safeMax})` : `.lessThanLength(${safeMax})`);
        }
      }
      return {
        description: parts.join(""),
        schema: s,
        hasMorph: el.hasMorph,
        sampleArb: fc.oneof(
          fc.array(el.sampleArb, { maxLength: 5 }),
          fc.array(el.sampleArb, { minLength: 1, maxLength: 3 }).map(makeSparseArray),
          fc.constant({}),
        ),
      };
    });

  const tupleArb: fc.Arbitrary<ArkTypeSchemaCase> = fc
    .record({
      fixed: fc.array(childArb, { minLength: 0, maxLength: 2 }),
      opt: fc.array(childArb, { minLength: 0, maxLength: 2 }),
      rest: fc.option(childArb, { nil: undefined }),
      maxLen: fc.option(fc.integer({ min: 2, max: 5 }), { nil: undefined }),
    })
    .map(({ fixed, opt, rest, maxLen }): ArkTypeSchemaCase => {
      const def: unknown[] = [];
      const descParts: string[] = [];
      let hasMorph = false;

      for (const f of fixed) {
        def.push(f.schema);
        descParts.push(f.description);
        if (f.hasMorph) hasMorph = true;
      }
      for (const o of opt) {
        def.push([o.schema, "?"]);
        descParts.push(`[${o.description}, "?"]`);
        if (o.hasMorph) hasMorph = true;
      }
      if (rest) {
        def.push("...", rest.schema.array());
        descParts.push(`"...", ${rest.description}.array()`);
        if (rest.hasMorph) hasMorph = true;
      }

      let built: AnyArkSchema = toArkSchema(type.raw(def));
      let desc = `type([${descParts.join(", ")}])`;

      if (maxLen !== undefined && (rest || opt.length > 0) && maxLen >= fixed.length) {
        try {
          built = callArkMethod(built, "atMostLength", maxLen);
          desc += `.atMostLength(${maxLen})`;
        } catch {
          // Ignore unsatisfiable tuple length constraints
        }
      }

      const emptyArr: unknown[] = [];
      const fixedArb = fixed.length === 0 ? fc.constant(emptyArr) : fc.tuple(...fixed.map((c) => c.sampleArb));
      const optArb =
        opt.length === 0
          ? fc.constant(emptyArr)
          : fc
              .tuple(fc.integer({ min: 0, max: opt.length }), fc.tuple(...opt.map((c) => c.sampleArb)))
              .map(([k, vals]) => vals.slice(0, k));
      const restArb = rest ? fc.array(rest.sampleArb, { maxLength: 3 }) : fc.constant(emptyArr);
      const tupleSample = fc
        .tuple(fixedArb, optArb, restArb)
        .map(([f, o, r]) => (o.length === opt.length ? [...f, ...o, ...r] : [...f, ...o]));

      return {
        description: desc,
        schema: built,
        hasMorph,
        sampleArb: fc.oneof(
          tupleSample,
          fc.array(fc.oneof(fc.string({ maxLength: 6 }), fc.integer(), fc.boolean(), fc.constant(undefined)), { maxLength: 5 }),
          fc.array(fc.string({ maxLength: 4 }), { minLength: 1, maxLength: 3 }).map(makeSparseArray),
          fc.constant({}),
        ),
      };
    });

  const recordArb: fc.Arbitrary<ArkTypeSchemaCase> = childArb.map((val): ArkTypeSchemaCase => {
    const schema = toArkSchema(type.raw({ "[string]": val.schema }));
    const keyArb = fc.constantFrom("a", "b", "", "__proto__", "constructor", "prototype", "toString", "0", "a.b");
    return {
      description: `type.Record("string", ${val.description})`,
      schema,
      hasMorph: val.hasMorph,
      sampleArb: fc.oneof(
        fc.dictionary(keyArb, val.sampleArb, { maxKeys: 4 }),
        fc.constant({}),
        fc.constant([]),
        fc.constant([1, 2]),
        fc.constant(new Date()),
      ),
    };
  });

  const unionArb: fc.Arbitrary<ArkTypeSchemaCase> = fc
    .record({
      kind: fc.constantFrom<"disc" | "disc3" | "general">("disc", "disc3", "general"),
      discKey: fc.constantFrom("type", "kind", "a.b"),
      objMode: fc.constantFrom<"ignore" | "reject" | "delete">("ignore", "reject", "delete"),
      aVal: childArb,
      bVal: childArb,
    })
    .map(({ kind, discKey, objMode, aVal, bVal }): ArkTypeSchemaCase => {
      if (kind === "disc" || kind === "disc3") {
        const makeBranch = (tag: string, payload: ArkTypeSchemaCase) => {
          const def: Record<string, unknown> = {};
          if (objMode === "reject") def["+"] = "reject";
          else if (objMode === "delete") def["+"] = "delete";
          def[discKey] = type.unit(tag);
          def["payload"] = payload.schema;
          return toArkSchema(type.raw(def));
        };

        let schema: AnyArkSchema = makeBranch("alpha", aVal).or(makeBranch("beta", bVal));
        if (kind === "disc3") {
          schema = schema.or(
            makeBranch("gamma", { description: 'type("boolean")', schema: type("boolean"), sampleArb: fc.boolean() }),
          );
        }

        return {
          description: `discUnion(${JSON.stringify(discKey)}, mode=${objMode}, ${kind})`,
          schema,
          hasMorph: Boolean(aVal.hasMorph || bVal.hasMorph),
          sampleArb: fc.oneof(
            aVal.sampleArb.map((p) => ({ [discKey]: "alpha", payload: p })),
            aVal.sampleArb.map((p) => ({ [discKey]: "alpha", payload: p, extra: 1 })),
            bVal.sampleArb.map((p) => ({ [discKey]: "beta", payload: p })),
            fc.boolean().map((p) => ({ [discKey]: "gamma", payload: p })),
            fc.constant({ [discKey]: "unknown", payload: 1 }),
            fc.constant({ payload: 1 }),
            fc.constant(null),
          ),
        };
      }

      try {
        const schema = aVal.schema.or(bVal.schema);
        return {
          description: `(${aVal.description}).or(${bVal.description})`,
          schema,
          hasMorph: Boolean(aVal.hasMorph || bVal.hasMorph),
          sampleArb: fc.oneof(aVal.sampleArb, bVal.sampleArb, fc.constant(null), fc.constant(undefined)),
        };
      } catch {
        const schema = toArkSchema(type.raw({ "+": "reject", tag: '"a"', v: aVal.schema })).or(
          toArkSchema(type.raw({ "+": "reject", tag: '"b"', v: bVal.schema })),
        );
        return {
          description: `taggedOr(${aVal.description}, ${bVal.description})`,
          schema,
          hasMorph: Boolean(aVal.hasMorph || bVal.hasMorph),
          sampleArb: fc.oneof(
            aVal.sampleArb.map((v) => ({ tag: "a", v })),
            bVal.sampleArb.map((v) => ({ tag: "b", v })),
            fc.constant(null),
          ),
        };
      }
    });

  const intersectArb: fc.Arbitrary<ArkTypeSchemaCase> = fc
    .record({
      leftVal: childArb,
      rightVal: childArb,
      mode: fc.constantFrom<
        "primNum" | "primStr" | "objIgnore" | "objReject" | "objDelete" | "objOverlap" | "objCatchall"
      >("primNum", "primStr", "objIgnore", "objReject", "objDelete", "objOverlap", "objCatchall"),
    })
    .map(({ leftVal, rightVal, mode }): ArkTypeSchemaCase => {
      if (mode === "primNum") {
        return {
          description: 'type("number >= 0").and("number.integer").and("number <= 100")',
          schema: type("number >= 0").and("number.integer").and("number <= 100"),
          sampleArb: fc.constantFrom(-1, 0, 1, 1.5, 42, 100, 101, Infinity, Number.NaN, "1", null),
        };
      }
      if (mode === "primStr") {
        return {
          description: 'type("string >= 2").and("string <= 8").and(/^[a-z]+$/i)',
          schema: type("string >= 2").and("string <= 8").and(/^[a-z]+$/i),
          sampleArb: fc.constantFrom("", "a", "ab", "AbCd", "1234", "abcdefghi", "🚀", null),
        };
      }
      if (mode === "objOverlap") {
        const schema = toArkSchema(type.raw({ shared: "number >= 0", a: leftVal.schema })).and(
          toArkSchema(type.raw({ shared: "number.integer", b: rightVal.schema })),
        );
        return {
          description: `intersectOverlap(${leftVal.description}, ${rightVal.description})`,
          schema,
          hasMorph: Boolean(leftVal.hasMorph || rightVal.hasMorph),
          sampleArb: fc
            .tuple(fc.constantFrom(-1, 0, 1, 1.5, 42, "x"), leftVal.sampleArb, rightVal.sampleArb)
            .map(([shared, a, b]) => ({ shared, a, b })),
        };
      }
      if (mode === "objCatchall") {
        return {
          description: 'type({ a: "string" }).and(type.Record("string", "string | number"))',
          schema: type({ a: "string" }).and(type.Record("string", "string | number")),
          sampleArb: fc.constantFrom({ a: "hi" }, { a: "hi", n: 42 }, { a: "hi", bad: true }, { a: 123 }, {}),
        };
      }

      const leftDef: Record<string, unknown> = { a: leftVal.schema };
      const rightDef: Record<string, unknown> = { b: rightVal.schema };
      if (mode === "objReject") {
        leftDef["+"] = "reject";
        rightDef["+"] = "reject";
      } else if (mode === "objDelete") {
        leftDef["+"] = "delete";
        rightDef["+"] = "delete";
      }
      const leftT = toArkSchema(type.raw(leftDef));
      const rightT = toArkSchema(type.raw(rightDef));
      let schema: AnyArkSchema;
      try {
        schema = mode === "objIgnore" ? leftT.and(rightT) : callArkMethod(leftT, "merge", rightT);
      } catch {
        schema = type({ a: "string" }).and({ b: "number" });
      }
      return {
        description: `intersect(${mode}, a:${leftVal.description}, b:${rightVal.description})`,
        schema,
        hasMorph: Boolean(leftVal.hasMorph || rightVal.hasMorph),
        sampleArb: fc
          .tuple(leftVal.sampleArb, rightVal.sampleArb, fc.boolean())
          .map(([a, b, extra]) => (extra ? { a, b, extra: 1 } : { a, b })),
      };
    });

  const scopeArb: fc.Arbitrary<ArkTypeSchemaCase> = fc
    .record({
      kind: fc.constantFrom<"tree" | "ast" | "list">("tree", "ast", "list"),
      objMode: fc.constantFrom<"ignore" | "reject" | "delete">("ignore", "reject", "delete"),
      withMorph: fc.boolean(),
    })
    .map(({ kind, objMode, withMorph }): ArkTypeSchemaCase => {
      const plus = objMode === "ignore" ? {} : { "+": objMode };
      if (kind === "ast") {
        const $ = scope({
          expr: "lit | add",
          lit: { ...plus, kind: '"lit"', val: "number" },
          add: { ...plus, kind: '"add"', left: "expr", right: "expr" },
        });
        const { expr } = $.export();
        return {
          description: `scope(AST mode=${objMode})`,
          schema: expr,
          sampleArb: fc.constantFrom(
            { kind: "lit", val: 1 },
            { kind: "lit", val: 1, extra: true },
            { kind: "add", left: { kind: "lit", val: 1 }, right: { kind: "lit", val: 2 } },
            { kind: "add", left: { kind: "lit", val: 1 }, right: { kind: "add", left: { kind: "lit", val: 2 }, right: { kind: "lit", val: 3 } } },
            { kind: "add", left: { kind: "lit", val: "bad" }, right: { kind: "lit", val: 2 } },
            { kind: "bad" },
            null,
          ),
        };
      }
      if (kind === "list") {
        const $ = scope({
          node: { ...plus, val: withMorph ? "string.trim" : "string", "next?": "node" },
        });
        const { node } = $.export();
        return {
          description: `scope(List mode=${objMode} morph=${withMorph})`,
          schema: node,
          hasMorph: withMorph,
          sampleArb: fc.constantFrom(
            { val: "  a  " },
            { val: " a ", next: { val: " b ", extra: 1 } },
            { val: "a", next: undefined },
            { val: "a", next: { val: 123 } },
            null,
          ),
        };
      }
      const $ = scope({
        tree: { ...plus, name: withMorph ? "string.trim" : "string", kids: "tree[]" },
      });
      const { tree } = $.export();
      return {
        description: `scope(Tree mode=${objMode} morph=${withMorph})`,
        schema: tree,
        hasMorph: withMorph,
        sampleArb: fc.constantFrom(
          { name: "  root  ", kids: [] },
          { name: "root", kids: [{ name: " c1 ", kids: [] }], extra: 1 },
          { name: "root", kids: [{ name: "c1", kids: [{ name: "c2", kids: [] }] }] },
          { name: "root", kids: [{ name: 123, kids: [] }] },
          { name: "root" },
          null,
        ),
      };
    });

  return fc.oneof(
    { weight: 2, arbitrary: makeArkLeafSchemaArb() },
    { weight: 4, arbitrary: objectArb },
    { weight: 2, arbitrary: arrayArb },
    { weight: 2, arbitrary: tupleArb },
    { weight: 2, arbitrary: recordArb },
    { weight: 2, arbitrary: unionArb },
    { weight: 2, arbitrary: intersectArb },
    { weight: 1, arbitrary: scopeArb },
  );
}

export async function verifyArkTypeSchemaCase(
  sc: ArkTypeSchemaCase,
  inputs: ReadonlyArray<unknown>,
): Promise<FuzzFailure | null> {
  let parser: CompiledParser<unknown>;
  let parserCode: string;
  let applyParser: ArkTypeCompiledApplyParser;
  let applyCode: string;
  let allowsParser: CompiledParser<unknown>;
  let allowsCode: string;
  let jsonParser: CompiledJsonParser<unknown>;
  let jsonCode: string;
  let stringify: (val: unknown) => string;
  let stringifyCode: string;

  try {
    const p = await buildCompiledArkParser(sc.schema);
    parser = p.parser;
    parserCode = p.code;
    const ap = await buildCompiledArkApplyParser(sc.schema);
    applyParser = ap.parser;
    applyCode = ap.code;
    const al = await buildCompiledArkAllowsParser(sc.schema);
    allowsParser = al.parser;
    allowsCode = al.code;
    const jp = await buildCompiledArkJsonParser(sc.schema);
    jsonParser = jp.parser;
    jsonCode = jp.code;
    const st = await buildCompiledArkStringifier(sc.schema);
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
    ["apply", applyCode],
    ["allows", allowsCode],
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

  const badJsonRes = jsonParser.safeParse("{bad json");
  if (badJsonRes.ok) {
    return {
      schemaDesc: sc.description,
      phase: "json_parser",
      detail: "jsonParser accepted invalid JSON",
    };
  }

  for (const rawInput of inputs) {
    const inputForArk = cloneInput(rawInput);
    const inputForArkAssert = cloneInput(rawInput);
    const inputForArkAllows = cloneInput(rawInput);
    const inputForOptSafe = cloneInput(rawInput);
    const inputForOptParse = cloneInput(rawInput);
    const inputForOptApply = cloneInput(rawInput);
    const inputForOptIs = cloneInput(rawInput);
    const inputForOptAllows = cloneInput(rawInput);

    const snap = captureFreezeSnapshot(inputForOptSafe);
    const expected: unknown = sc.schema(inputForArk);
    const expectedOk = !(expected instanceof type.errors);
    const actual = parser.safeParse(inputForOptSafe);

    const mutErr = assertSnapshotUnchanged(snap, sc.description);
    if (mutErr) {
      return { schemaDesc: sc.description, phase: "input_mutation", detail: mutErr, inputPreview: previewInput(rawInput) };
    }

    if (actual.ok !== expectedOk) {
      const arkSummary =
        expected instanceof type.errors ? expected.summary : String(expected);
      return {
        schemaDesc: sc.description,
        phase: "accept_reject",
        detail: `actual.ok=${String(actual.ok)} vs arktype.ok=${String(expectedOk)}${!actual.ok ? ` (opt err: ${actual.path}: ${actual.message})` : ` (ark err: ${arkSummary})`}`,
        inputPreview: previewInput(rawInput),
      };
    }

    let arkAssertThrew = false;
    let arkAssertVal: unknown;
    try {
      arkAssertVal = sc.schema.assert(inputForArkAssert);
    } catch {
      arkAssertThrew = true;
    }
    let optParseThrew = false;
    let optParseVal: unknown;
    try {
      optParseVal = parser.parse(inputForOptParse);
    } catch {
      optParseThrew = true;
    }
    if (optParseThrew !== arkAssertThrew) {
      return {
        schemaDesc: sc.description,
        phase: "accept_reject",
        detail: `parser.parse() threw=${String(optParseThrew)} vs arktype.assert() threw=${String(arkAssertThrew)}`,
        inputPreview: previewInput(rawInput),
      };
    }
    if (!optParseThrew) {
      const parseDiff = compareOutputs(optParseVal, arkAssertVal, "$", false);
      if (parseDiff) {
        return { schemaDesc: sc.description, phase: "output_mismatch", detail: `parse() vs assert(): ${parseDiff}`, inputPreview: previewInput(rawInput) };
      }
    }

    const applyRes = applyParser.apply(inputForOptApply);
    const applyOk = !(applyRes instanceof ArkTypeErrors);
    if (applyOk !== expectedOk) {
      return {
        schemaDesc: sc.description,
        phase: "accept_reject",
        detail: `apply() ok=${String(applyOk)} vs arktype ok=${String(expectedOk)}`,
        inputPreview: previewInput(rawInput),
      };
    }
    if (applyOk && expectedOk) {
      const applyDiff = compareOutputs(applyRes, expected, "$", false);
      if (applyDiff) {
        return { schemaDesc: sc.description, phase: "output_mismatch", detail: `apply() vs Schema(x): ${applyDiff}`, inputPreview: previewInput(rawInput) };
      }
    }

    const isRes = parser.is(inputForOptIs);
    if (isRes !== expectedOk) {
      return {
        schemaDesc: sc.description,
        phase: "is_guard",
        detail: `parser.is()=${String(isRes)} vs arktype.ok=${String(expectedOk)}`,
        inputPreview: previewInput(rawInput),
      };
    }

    const expectedAllows = sc.schema.allows(inputForArkAllows);
    const actualAllows = allowsParser.is(inputForOptAllows);
    if (actualAllows !== expectedAllows) {
      return {
        schemaDesc: sc.description,
        phase: "is_guard",
        detail: `compiled allows()=${String(actualAllows)} vs arktype.allows()=${String(expectedAllows)}`,
        inputPreview: previewInput(rawInput),
      };
    }

    if (expectedOk && actual.ok) {
      const diff = compareOutputs(actual.value, expected, "$", false);
      if (diff) {
        return { schemaDesc: sc.description, phase: "output_mismatch", detail: diff, inputPreview: previewInput(rawInput) };
      }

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

    const rawJson = tryJsonStringify(rawInput);
    if (rawJson.ok && rawJson.json !== undefined) {
      const jsonExpected: unknown = sc.schema(JSON.parse(rawJson.json));
      const jsonExpectedOk = !(jsonExpected instanceof type.errors);
      const jsonActual = jsonParser.safeParse(rawJson.json);
      if (jsonActual.ok !== jsonExpectedOk) {
        return {
          schemaDesc: sc.description,
          phase: "json_parser",
          detail: `jsonParser.ok=${String(jsonActual.ok)} vs arktype.ok=${String(jsonExpectedOk)}`,
          inputPreview: rawJson.json.slice(0, 200),
        };
      }
      if (jsonActual.ok && jsonExpectedOk) {
        const jDiff = compareOutputs(jsonActual.value, jsonExpected, "$", false);
        if (jDiff) {
          return {
            schemaDesc: sc.description,
            phase: "json_parser",
            detail: `jsonParser output mismatch: ${jDiff}`,
            inputPreview: rawJson.json.slice(0, 200),
          };
        }
      }
    }
  }

  return null;
}

export async function runArkTypeFuzzCampaign(options: {
  readonly schemaCount: number;
  readonly inputsPerSchema: number;
  readonly seed?: number;
  readonly maxDepth?: number;
  readonly stopOnFirst?: boolean;
}): Promise<FuzzFailure[]> {
  const seed = options.seed ?? 42;
  const maxDepth = options.maxDepth ?? 2;
  const schemaArb = makeRandomArkTypeSchemaArb(maxDepth);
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
    const failure = await verifyArkTypeSchemaCase(sc, combined);
    if (failure) {
      failures.push(failure);
      if (options.stopOnFirst) break;
    }
  }
  return failures;
}

export interface ArkTypeAutoBundleFailure {
  readonly caseName: string;
  readonly detail: string;
}

async function bundleWithEsbuild(
  dir: string,
  entryPath: string,
  withPlugin: boolean,
): Promise<{ bundleCode: string; exports: Record<string, unknown> }> {
  const res = await esbuild.build({
    entryPoints: [entryPath],
    bundle: true,
    format: "esm",
    platform: withPlugin ? "neutral" : "node",
    mainFields: ["module", "main"],
    nodePaths: [NODE_MODULES_DIR],
    write: false,
    alias: { "@turboschema/runtime": RUNTIME_ENTRY },
    plugins: withPlugin ? [turboschemaEsbuild({ runtimeSpecifier: RUNTIME_ENTRY })] : [],
  });

  const bundleCode = res.outputFiles[0]?.text ?? "";
  const outFile = join(dir, `bundle-${withPlugin ? "with" : "without"}-${Date.now()}-${++arkSeq}.mjs`);
  await writeFile(outFile, bundleCode, "utf8");
  const mod: unknown = await import(pathToFileURL(outFile).href);
  if (typeof mod !== "object" || mod === null) {
    throw new Error("bundled module did not export an object");
  }
  const exports: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(mod)) exports[k] = v;
  return { bundleCode, exports };
}

/**
 * Real esbuild-bundled zero-code-change auto-mode differential oracle:
 * bundles each TypeScript program WITHOUT turboschemaEsbuild (live arktype) vs WITH
 * turboschemaEsbuild, verifying identical runtime outputs, 0 arktype bytes, and 0 eval/Function.
 */
export async function runArkTypeAutoBundleFuzzCampaign(): Promise<ArkTypeAutoBundleFailure[]> {
  const dir = await mkdtemp(join(tmpdir(), "turboschema-ark-autobundle-"));
  const failures: ArkTypeAutoBundleFailure[] = [];

  try {
    const scenarios: ReadonlyArray<{
      readonly name: string;
      readonly files: Record<string, string>;
      readonly entry: string;
      readonly expectZeroArkType: boolean;
      readonly invocations: ReadonlyArray<{ readonly fn: string; readonly args: ReadonlyArray<unknown> }>;
    }> = [
      {
        name: "ark-auto-full-features-single-file",
        entry: "entry.ts",
        expectZeroArkType: true,
        files: {
          "entry.ts": `import { ArkErrors, scope, type } from "arktype";

const StrictUser = type({
  "+": "reject",
  id: "number.integer >= 0",
  name: "1 <= string <= 24",
  "nick?": "string",
  role: '"user" | "admin" = "user"',
});
const StripPatch = type({ "+": "delete", label: "string.trim", tags: "string[] <= 3" });
const TrimmedMin = type("string.trim").to("string >= 2");
const Disc = type({ "+": "reject", kind: '"ping"', seq: "number.integer >= 0" }).or({
  "+": "reject",
  kind: '"msg"',
  text: "string.trim",
});
const Tup = type(["string", "number?", "...", "boolean[]"]).atMostLength(4);
const { expr } = scope({
  expr: "lit | add",
  lit: { "+": "reject", kind: '"lit"', val: "number" },
  add: { "+": "reject", kind: '"add"', left: "expr", right: "expr" },
}).export();

export function applyUser(raw: unknown) {
  const out = StrictUser(raw);
  return out instanceof type.errors ? { ok: false } : { ok: true, value: out };
}
export function isErrArk(raw: unknown) { return StrictUser(raw) instanceof ArkErrors; }
export function assertUser(raw: unknown) { return StrictUser.assert(raw); }
export function allowsUser(raw: unknown) { return StrictUser.allows(raw); }
export function applyPatch(raw: unknown) {
  const out = StripPatch(raw);
  return out instanceof type.errors ? { ok: false } : { ok: true, value: out };
}
export function applyTrimmed(raw: unknown) {
  const out = TrimmedMin(raw);
  return out instanceof type.errors ? { ok: false } : { ok: true, value: out };
}
export function allowsTrimmed(raw: unknown) { return TrimmedMin.allows(raw); }
export function applyDisc(raw: unknown) {
  const out = Disc(raw);
  return out instanceof type.errors ? { ok: false } : { ok: true, value: out };
}
export function assertTup(raw: unknown) { return Tup.assert(raw); }
export function assertExpr(raw: unknown) { return expr.assert(raw); }
export function inlineAssert(raw: unknown) { return type({ "+": "reject", ok: "boolean" }).assert(raw); }
`,
        },
        invocations: [
          { fn: "applyUser", args: [{ id: 1, name: "Leo" }] },
          { fn: "applyUser", args: [{ id: 1, name: "Leo", role: "admin", nick: "l" }] },
          { fn: "applyUser", args: [{ id: 1, name: "Leo", nick: undefined }] },
          { fn: "applyUser", args: [{ id: 1, name: "Leo", role: undefined }] },
          { fn: "applyUser", args: [{ id: -1, name: "Leo" }] },
          { fn: "applyUser", args: [{ id: 1, name: "Leo", extra: true }] },
          { fn: "isErrArk", args: [{ id: 1, name: "Leo" }] },
          { fn: "isErrArk", args: [{ id: "bad", name: "Leo" }] },
          { fn: "assertUser", args: [{ id: 0, name: "A" }] },
          { fn: "assertUser", args: [{ id: 0, name: "" }] },
          { fn: "allowsUser", args: [{ id: 1, name: "Leo" }] },
          { fn: "allowsUser", args: [{ id: 1, name: "Leo", role: undefined }] },
          { fn: "allowsUser", args: [{ id: 1, name: "Leo", extra: 1 }] },
          { fn: "applyPatch", args: [{ label: "  hi  ", tags: ["a", "b"], extra: 99 }] },
          { fn: "applyPatch", args: [{ label: "hi", tags: ["a", "b", "c", "d"] }] },
          { fn: "applyTrimmed", args: ["  ab  "] },
          { fn: "applyTrimmed", args: ["  a  "] },
          { fn: "allowsTrimmed", args: ["  a  "] },
          { fn: "allowsTrimmed", args: [123] },
          { fn: "applyDisc", args: [{ kind: "ping", seq: 3 }] },
          { fn: "applyDisc", args: [{ kind: "msg", text: "  yo  " }] },
          { fn: "applyDisc", args: [{ kind: "other" }] },
          { fn: "assertTup", args: [["a"]] },
          { fn: "assertTup", args: [["a", 1, true, false]] },
          { fn: "assertTup", args: [["a", undefined]] },
          { fn: "assertTup", args: [["a", 1, true, false, true]] },
          { fn: "assertExpr", args: [{ kind: "add", left: { kind: "lit", val: 1 }, right: { kind: "lit", val: 2 } }] },
          { fn: "assertExpr", args: [{ kind: "add", left: { kind: "lit", val: 1 }, right: { kind: "lit", val: "x" } }] },
          { fn: "inlineAssert", args: [{ ok: true }] },
          { fn: "inlineAssert", args: [{ ok: "nope" }] },
        ],
      },
      {
        name: "ark-auto-cross-file-and-shadowing",
        entry: "handler.ts",
        expectZeroArkType: true,
        files: {
          "schemas.ts": `import { type } from "arktype";
export const RecordItem = type({
  "+": "reject",
  id: "string.uuid",
  meta: type.Record("string", "number.integer"),
  created: 'd"2020-01-01" <= Date < d"2030-01-01"',
});
`,
          "handler.ts": `import { type } from "arktype";
import { RecordItem } from "./schemas";

export function parseItem(raw: unknown) {
  const out = RecordItem(raw);
  return out instanceof type.errors ? { ok: false } : { ok: true, value: out };
}
export function allowsItem(raw: unknown) { return RecordItem.allows(raw); }
export function shadowed(RecordItem: (s: string) => string, s: string) { return RecordItem(s); }
`,
        },
        invocations: [
          { fn: "parseItem", args: [{ id: "550e8400-e29b-41d4-a716-446655440000", meta: { a: 1, b: 2 }, created: new Date("2025-01-01T00:00:00.000Z") }] },
          { fn: "parseItem", args: [{ id: "not-a-uuid", meta: { a: 1 }, created: new Date("2025-01-01T00:00:00.000Z") }] },
          { fn: "parseItem", args: [{ id: "550e8400-e29b-41d4-a716-446655440000", meta: { a: 1.5 }, created: new Date("2025-01-01T00:00:00.000Z") }] },
          { fn: "allowsItem", args: [{ id: "550e8400-e29b-41d4-a716-446655440000", meta: { a: 1 }, created: new Date("2030-01-01T00:00:00.000Z") }] },
          { fn: "shadowed", args: [(s: string) => s.toUpperCase(), "ok"] },
        ],
      },
      {
        name: "ark-auto-namespace-alias-morph-default-nested",
        entry: "entry.ts",
        expectZeroArkType: true,
        files: {
          "entry.ts": `import * as ark from "arktype";

const Inner = ark.type({
  "+": "delete",
  code: ark.type("string.trim").default("  hi  "),
  n: "number.integer >= 0",
});
const Outer = ark.type({
  "+": "reject",
  code: "string >= 2",
  n: "number.integer <= 10",
});

export function runNested(raw: unknown) {
  const out = Outer(Inner.assert(raw));
  return out instanceof ark.type.errors ? { ok: false } : { ok: true, value: out };
}
export function isErrNs(raw: unknown) { return Inner(raw) instanceof ark.ArkErrors; }
export function allowsInner(raw: unknown) { return Inner.allows(raw); }
`,
        },
        invocations: [
          { fn: "runNested", args: [{ n: 3, extra: "drop" }] },
          { fn: "runNested", args: [{ code: "  ok  ", n: 5 }] },
          { fn: "runNested", args: [{ code: "  a  ", n: 5 }] },
          { fn: "runNested", args: [{ code: "ok", n: 99 }] },
          { fn: "runNested", args: [{ code: "ok", n: -1 }] },
          { fn: "isErrNs", args: [{ n: 1 }] },
          { fn: "isErrNs", args: [{ n: "bad" }] },
          { fn: "allowsInner", args: [{ n: 1, extra: true }] },
          { fn: "allowsInner", args: [{ n: 1, code: undefined }] },
        ],
      },
    ];

    for (const sc of scenarios) {
      const caseDir = join(dir, sc.name);
      await mkdir(caseDir, { recursive: true });
      for (const [rel, content] of Object.entries(sc.files)) {
        await writeFile(join(caseDir, rel), content, "utf8");
      }
      const entryPath = join(caseDir, sc.entry);

      const withoutBundle = await bundleWithEsbuild(caseDir, entryPath, false);
      const withBundle = await bundleWithEsbuild(caseDir, entryPath, true);

      if (withBundle.bundleCode.includes("new Function") || /\beval\s*\(/.test(withBundle.bundleCode)) {
        failures.push({ caseName: sc.name, detail: "WITH turboschemaEsbuild bundle contained forbidden eval / new Function" });
        continue;
      }
      if (sc.expectZeroArkType) {
        if (
          withBundle.bundleCode.includes("node_modules/arktype") ||
          withBundle.bundleCode.includes("TraversalError") ||
          /\bclass\s+ArkErrors\b/.test(withBundle.bundleCode)
        ) {
          failures.push({ caseName: sc.name, detail: "WITH turboschemaEsbuild bundle still contained live arktype runtime bytes" });
          continue;
        }
      }

      for (const inv of sc.invocations) {
        const fnWithout = withoutBundle.exports[inv.fn];
        const fnWith = withBundle.exports[inv.fn];
        if (typeof fnWithout !== "function" || typeof fnWith !== "function") {
          failures.push({ caseName: sc.name, detail: `export '${inv.fn}' missing from bundle` });
          continue;
        }

        const argsWithout = inv.args.map((a) => (typeof a === "function" ? a : cloneInput(a)));
        const argsWith = inv.args.map((a) => (typeof a === "function" ? a : cloneInput(a)));

        let withoutThrew = false;
        let withoutVal: unknown;
        try {
          withoutVal = fnWithout(...argsWithout);
        } catch {
          withoutThrew = true;
        }

        let withThrew = false;
        let withVal: unknown;
        try {
          withVal = fnWith(...argsWith);
        } catch {
          withThrew = true;
        }

        if (withoutThrew !== withThrew) {
          failures.push({
            caseName: sc.name,
            detail: `${inv.fn}(${previewInput(inv.args)}): throw mismatch (without=${String(withoutThrew)}, with=${String(withThrew)})`,
          });
          continue;
        }
        if (!withoutThrew) {
          const diff = compareOutputs(withVal, withoutVal, inv.fn, false);
          if (diff) {
            failures.push({ caseName: sc.name, detail: `${inv.fn}(${previewInput(inv.args)}): ${diff}` });
          }
        }
      }
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }

  return failures;
}
