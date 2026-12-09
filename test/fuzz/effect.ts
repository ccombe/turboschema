/**
 * Aggressive randomized differential fuzzer for @turboschema/effect (Effect Schema v3):
 *  - Random Effect Schema v3 generator (depth <= 3) covering primitives, string/number/bigint/date
 *    refinements, built-in transforms, Struct + optional + all optionalWith variants + excess
 *    property modes, Record, Array, NonEmptyArray, Tuple (optional & rest), Union (discriminated
 *    & general), Set, Map, brand, and suspend recursion.
 *  - Strict differential oracle comparing WITHOUT turboschema (live effect/Schema:
 *    decodeUnknownEither, decodeUnknownSync, Schema.is) vs WITH turboschema (compiled parser,
 *    type-side parser, JSON parser, stringifier vs JSON.stringify, input immutability,
 *    default freshness, and emitted code safety).
 *  - Real esbuild-bundled zero-code-change auto-mode differential oracle comparing bundles
 *    WITHOUT turboschemaEsbuild vs WITH turboschemaEsbuild (verifying identical results,
 *    0 effect bytes, and 0 eval / new Function).
 */

import { createHash } from "node:crypto";
import { rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import * as Either from "effect/Either";
import * as Schema from "effect/Schema";
import fc from "fast-check";
import { compileIRToCode } from "@turboschema/codegen";
import { compileEffectToCode, extractEffectIR, type EffectExtractOptions } from "@turboschema/effect/extractor";
import type { CompiledJsonParser, CompiledParser } from "@turboschema/runtime";
import {
  WEIRD_KEYS,
  WEIRD_STRINGS,
  assertSnapshotUnchanged,
  captureFreezeSnapshot,
  cloneInput,
  compareOutputs,
  createAdversarialInputs,
  mutateDeep,
  previewInput,
  tryJsonStringify,
  type FuzzFailure,
} from "./lib.ts";

export { runEffectBundledAutoFuzz, type EffectBundleAutoFailure } from "./effect-auto.ts";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const RUNTIME_ENTRY = resolve(REPO_ROOT, "packages/turboschema-runtime/dist/index.js");
const RUNTIME_URL = pathToFileURL(RUNTIME_ENTRY).href;
const EMPTY_ARRAY: unknown[] = [];

let effectSeq = 0;

export type AnyEffectSchema = Schema.Schema.AnyNoContext;
export type ExcessMode = "ignore" | "error" | "preserve";

function asNoContext(s: Schema.Schema.All): AnyEffectSchema {
  return Schema.make<unknown, unknown, never>(s.ast);
}

export interface EffectSchemaCase {
  readonly description: string;
  readonly schema: AnyEffectSchema;
  readonly sampleArb: fc.Arbitrary<unknown>;
  readonly onExcessProperty?: ExcessMode;
  readonly defaultTriggerInput?: unknown;
}

enum SampleStringEnum {
  Alpha = "alpha",
  Beta = "beta",
}

enum SampleNumericEnum {
  Zero = 0,
  One = 1,
}

function makeSparseArray(items: ReadonlyArray<unknown>): unknown[] {
  const arr = new Array<unknown>(items.length + 2);
  for (let i = 0; i < items.length; i++) {
    if (i % 2 === 0) arr[i] = items[i];
  }
  return arr;
}

async function loadEffectModuleExport(code: string): Promise<unknown> {
  const hash = createHash("sha256").update(code).digest("hex").slice(0, 12);
  const file = join(tmpdir(), `effect-fuzz-${process.pid}-${++effectSeq}-${hash}.mjs`);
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

function isCompiledParserLike<T>(val: unknown): val is CompiledParser<T> {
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

function isCompiledJsonParserLike<T>(val: unknown): val is CompiledJsonParser<T> {
  return (
    typeof val === "object" &&
    val !== null &&
    "parse" in val &&
    typeof val.parse === "function" &&
    "safeParse" in val &&
    typeof val.safeParse === "function"
  );
}

async function buildCompiledEffectParser(
  schema: AnyEffectSchema,
  opts?: EffectExtractOptions,
): Promise<{ parser: CompiledParser<unknown>; code: string }> {
  const ir = extractEffectIR(schema, opts);
  const { code } = compileIRToCode(ir, {
    target: "parser",
    runtimeSpecifier: RUNTIME_URL,
    resultStyle: "effect",
  });
  const exported = await loadEffectModuleExport(code);
  if (!isCompiledParserLike<unknown>(exported)) {
    throw new Error("emitted module default export is not a CompiledParser");
  }
  return { parser: exported, code };
}

async function buildCompiledEffectJsonParser(
  schema: AnyEffectSchema,
  opts?: EffectExtractOptions,
): Promise<{ parser: CompiledJsonParser<unknown>; code: string }> {
  const { code } = compileEffectToCode(schema, {
    target: "json",
    runtimeSpecifier: RUNTIME_URL,
    side: opts?.side,
    onExcessProperty: opts?.onExcessProperty,
  });
  const exported = await loadEffectModuleExport(code);
  if (!isCompiledJsonParserLike<unknown>(exported)) {
    throw new Error("emitted module default export is not a CompiledJsonParser");
  }
  return { parser: exported, code };
}

async function buildCompiledEffectStringifier(
  schema: AnyEffectSchema,
  opts?: EffectExtractOptions,
): Promise<{ stringify: (val: unknown) => string; code: string }> {
  const { code } = compileEffectToCode(schema, {
    target: "stringify",
    runtimeSpecifier: RUNTIME_URL,
    side: opts?.side,
    onExcessProperty: opts?.onExcessProperty,
  });
  const exported = await loadEffectModuleExport(code);
  if (typeof exported !== "function") {
    throw new Error("emitted module default export is not a stringifier function");
  }
  return { stringify: (val: unknown) => String(exported(val)), code };
}

// Random Effect Schema v3 Generators

function makeEffectStringSchemaArb(): fc.Arbitrary<EffectSchemaCase> {
  const refinedString = fc
    .record({
      min: fc.option(fc.integer({ min: 0, max: 5 }), { nil: undefined }),
      max: fc.option(fc.integer({ min: 2, max: 12 }), { nil: undefined }),
      exact: fc.option(fc.integer({ min: 0, max: 6 }), { nil: undefined }),
      nonEmpty: fc.boolean(),
      prefix: fc.option(fc.constantFrom("", "a", "ab", '"', "\\", "\n", "🚀"), { nil: undefined }),
      suffix: fc.option(fc.constantFrom("", "z", "yz", '"', "\\", "\n"), { nil: undefined }),
      inc: fc.option(fc.constantFrom("x", "a", '"', ""), { nil: undefined }),
      pred: fc.constantFrom<
        "none" | "trimmed" | "lowercased" | "uppercased" | "capitalized" | "uncapitalized"
      >("none", "trimmed", "lowercased", "uppercased", "capitalized", "uncapitalized"),
      regex: fc.option(
        fc.constantFrom(/^[a-z]+$/i, /a\/b/, /[/\\]/, /(?:)/, /^[\s\S]*$/m, /foo.bar/s, /\p{L}+/u),
        { nil: undefined },
      ),
      brand: fc.boolean(),
    })
    .map((cfg): EffectSchemaCase => {
      let schema: Schema.Schema<string> = Schema.String;
      const parts: string[] = ["Schema.String"];

      if (cfg.nonEmpty) {
        schema = schema.pipe(Schema.nonEmptyString());
        parts.push("nonEmptyString()");
      }
      if (cfg.min !== undefined) {
        schema = schema.pipe(Schema.minLength(cfg.min));
        parts.push(`minLength(${cfg.min})`);
      }
      if (cfg.max !== undefined) {
        schema = schema.pipe(Schema.maxLength(cfg.max));
        parts.push(`maxLength(${cfg.max})`);
      }
      if (cfg.exact !== undefined && cfg.min === undefined && cfg.max === undefined && !cfg.nonEmpty) {
        schema = schema.pipe(Schema.length(cfg.exact));
        parts.push(`length(${cfg.exact})`);
      }
      if (cfg.prefix !== undefined) {
        schema = schema.pipe(Schema.startsWith(cfg.prefix));
        parts.push(`startsWith(${JSON.stringify(cfg.prefix)})`);
      }
      if (cfg.suffix !== undefined) {
        schema = schema.pipe(Schema.endsWith(cfg.suffix));
        parts.push(`endsWith(${JSON.stringify(cfg.suffix)})`);
      }
      if (cfg.inc !== undefined) {
        schema = schema.pipe(Schema.includes(cfg.inc));
        parts.push(`includes(${JSON.stringify(cfg.inc)})`);
      }
      if (cfg.pred === "trimmed") {
        schema = schema.pipe(Schema.trimmed());
        parts.push("trimmed()");
      } else if (cfg.pred === "lowercased") {
        schema = schema.pipe(Schema.lowercased());
        parts.push("lowercased()");
      } else if (cfg.pred === "uppercased") {
        schema = schema.pipe(Schema.uppercased());
        parts.push("uppercased()");
      } else if (cfg.pred === "capitalized") {
        schema = schema.pipe(Schema.capitalized());
        parts.push("capitalized()");
      } else if (cfg.pred === "uncapitalized") {
        schema = schema.pipe(Schema.uncapitalized());
        parts.push("uncapitalized()");
      }
      if (cfg.regex !== undefined) {
        schema = schema.pipe(Schema.pattern(cfg.regex));
        parts.push(`pattern(${cfg.regex.toString()})`);
      }
      const outSchema: AnyEffectSchema = cfg.brand ? schema.pipe(Schema.brand("StrTag")) : schema;
      if (cfg.brand) parts.push('brand("StrTag")');

      const validHint = (cfg.prefix ?? "") + "xab" + (cfg.suffix ?? "");
      return {
        description: parts.join(".pipe(") + ")".repeat(parts.length - 1),
        schema: outSchema,
        sampleArb: fc.oneof(
          fc.constant(validHint),
          fc.constant(validHint.toUpperCase()),
          fc.constant(validHint.toLowerCase()),
          fc.constant(`  ${validHint}  `),
          fc.constant("Hello"),
          fc.constant("hello"),
          fc.constant("HELLO"),
          fc.constant("hELLO"),
          fc.constant(""),
          fc.string({ maxLength: 14 }),
          fc.constantFrom(...WEIRD_STRINGS),
          fc.integer(),
          fc.boolean(),
          fc.constant(null),
          fc.constant(undefined),
        ),
      };
    });

  const specialStrings = fc.constantFrom<EffectSchemaCase>(
    {
      description: "Schema.UUID",
      schema: Schema.UUID,
      sampleArb: fc.oneof(
        fc.uuid(),
        fc.constantFrom(
          "550e8400-e29b-41d4-a716-446655440000",
          "550E8400-E29B-41D4-A716-446655440000",
          "not-a-uuid",
          "",
        ),
        fc.string({ maxLength: 40 }),
      ),
    },
    {
      description: "Schema.ULID",
      schema: Schema.ULID,
      sampleArb: fc.constantFrom("01ARZ3NDEKTSV4RRFFQ69G5FAV", "01arz3ndektsv4rrffq69g5fav", "not-ulid", ""),
    },
    {
      description: "Schema.NonEmptyString",
      schema: Schema.NonEmptyString,
      sampleArb: fc.constantFrom("", " ", "a", "🚀", "\ud800", null, undefined),
    },
    {
      description: "Schema.String.pipe(Schema.length({ min: 2, max: 4 })) utf16 emoji",
      schema: Schema.String.pipe(Schema.length({ min: 2, max: 4 })),
      sampleArb: fc.constantFrom("a", "ab", "🚀", "🚀🚀", "a🚀b", "🚀🚀🚀", "\ud800\ud800"),
    },
  );

  return fc.oneof({ weight: 3, arbitrary: refinedString }, { weight: 1, arbitrary: specialStrings });
}

function makeEffectNumberSchemaArb(): fc.Arbitrary<EffectSchemaCase> {
  return fc
    .record({
      base: fc.constantFrom<"number" | "int" | "finite" | "jsonNumber" | "nonNaN">(
        "number",
        "int",
        "finite",
        "jsonNumber",
        "nonNaN",
      ),
      sign: fc.constantFrom<"none" | "positive" | "negative" | "nonNegative" | "nonPositive">(
        "none",
        "none",
        "positive",
        "negative",
        "nonNegative",
        "nonPositive",
      ),
      between: fc.option(fc.constantFrom([-10, 10] as const, [0, 100] as const, [-1.5, 1.5] as const), {
        nil: undefined,
      }),
      min: fc.option(fc.tuple(fc.constantFrom(-100, -1, 0, 1, 10), fc.boolean()), { nil: undefined }),
      max: fc.option(fc.tuple(fc.constantFrom(-1, 0, 10, 100, 1000), fc.boolean()), { nil: undefined }),
      step: fc.option(fc.constantFrom(1, 2, 0.25, 0.1, 5), { nil: undefined }),
      brand: fc.boolean(),
    })
    .map((cfg): EffectSchemaCase => {
      let schema: Schema.Schema<number> =
        cfg.base === "int"
          ? Schema.Int
          : cfg.base === "finite"
            ? Schema.Finite
            : cfg.base === "jsonNumber"
              ? Schema.JsonNumber
              : cfg.base === "nonNaN"
                ? Schema.NonNaN
                : Schema.Number;
      const parts: string[] = [`Schema.${cfg.base}`];

      if (cfg.sign === "positive") {
        schema = schema.pipe(Schema.positive());
        parts.push("positive()");
      } else if (cfg.sign === "negative") {
        schema = schema.pipe(Schema.negative());
        parts.push("negative()");
      } else if (cfg.sign === "nonNegative") {
        schema = schema.pipe(Schema.nonNegative());
        parts.push("nonNegative()");
      } else if (cfg.sign === "nonPositive") {
        schema = schema.pipe(Schema.nonPositive());
        parts.push("nonPositive()");
      }

      if (cfg.between !== undefined) {
        schema = schema.pipe(Schema.between(cfg.between[0], cfg.between[1]));
        parts.push(`between(${cfg.between[0]},${cfg.between[1]})`);
      } else {
        if (cfg.min !== undefined) {
          const [val, inc] = cfg.min;
          schema = schema.pipe(inc ? Schema.greaterThanOrEqualTo(val) : Schema.greaterThan(val));
          parts.push(inc ? `gte(${val})` : `gt(${val})`);
        }
        if (cfg.max !== undefined) {
          const [val, inc] = cfg.max;
          schema = schema.pipe(inc ? Schema.lessThanOrEqualTo(val) : Schema.lessThan(val));
          parts.push(inc ? `lte(${val})` : `lt(${val})`);
        }
      }

      if (cfg.step !== undefined) {
        schema = schema.pipe(Schema.multipleOf(cfg.step));
        parts.push(`multipleOf(${cfg.step})`);
      }

      const outSchema: AnyEffectSchema = cfg.brand ? schema.pipe(Schema.brand("NumTag")) : schema;
      if (cfg.brand) parts.push('brand("NumTag")');

      return {
        description: parts.join("."),
        schema: outSchema,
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
            1.5,
            -1.5,
            5,
            10,
            Number.NaN,
            Number.POSITIVE_INFINITY,
            Number.NEGATIVE_INFINITY,
            Number.MAX_SAFE_INTEGER,
            Number.MAX_SAFE_INTEGER + 1,
            Number.MIN_SAFE_INTEGER,
            Number.MIN_SAFE_INTEGER - 1,
            "42",
            null,
            undefined,
          ),
        ),
      };
    });
}

function makeEffectBigIntSchemaArb(): fc.Arbitrary<EffectSchemaCase> {
  return fc
    .record({
      sign: fc.constantFrom<"none" | "positive" | "negative" | "nonNegative" | "nonPositive">(
        "none",
        "positive",
        "negative",
        "nonNegative",
        "nonPositive",
      ),
      between: fc.option(fc.constantFrom([-10n, 10n] as const, [0n, 100n] as const), { nil: undefined }),
      min: fc.option(fc.tuple(fc.constantFrom(-10n, 0n, 5n), fc.boolean()), { nil: undefined }),
      max: fc.option(fc.tuple(fc.constantFrom(0n, 10n, 100n), fc.boolean()), { nil: undefined }),
    })
    .map((cfg): EffectSchemaCase => {
      let schema: Schema.Schema<bigint> = Schema.BigIntFromSelf;
      const parts: string[] = ["Schema.BigIntFromSelf"];

      if (cfg.sign === "positive") {
        schema = schema.pipe(Schema.positiveBigInt());
        parts.push("positiveBigInt()");
      } else if (cfg.sign === "negative") {
        schema = schema.pipe(Schema.negativeBigInt());
        parts.push("negativeBigInt()");
      } else if (cfg.sign === "nonNegative") {
        schema = schema.pipe(Schema.nonNegativeBigInt());
        parts.push("nonNegativeBigInt()");
      } else if (cfg.sign === "nonPositive") {
        schema = schema.pipe(Schema.nonPositiveBigInt());
        parts.push("nonPositiveBigInt()");
      }

      if (cfg.between !== undefined) {
        schema = schema.pipe(Schema.betweenBigInt(cfg.between[0], cfg.between[1]));
        parts.push(`betweenBigInt(${cfg.between[0]}n,${cfg.between[1]}n)`);
      } else {
        if (cfg.min !== undefined) {
          const [val, inc] = cfg.min;
          schema = schema.pipe(inc ? Schema.greaterThanOrEqualToBigInt(val) : Schema.greaterThanBigInt(val));
          parts.push(inc ? `gteBigInt(${val}n)` : `gtBigInt(${val}n)`);
        }
        if (cfg.max !== undefined) {
          const [val, inc] = cfg.max;
          schema = schema.pipe(inc ? Schema.lessThanOrEqualToBigInt(val) : Schema.lessThanBigInt(val));
          parts.push(inc ? `lteBigInt(${val}n)` : `ltBigInt(${val}n)`);
        }
      }

      return {
        description: parts.join("."),
        schema,
        sampleArb: fc.constantFrom(-11n, -10n, -1n, 0n, 1n, 5n, 10n, 100n, 101n, 0, "42", null, undefined),
      };
    });
}

function makeEffectDateSchemaArb(): fc.Arbitrary<EffectSchemaCase> {
  return fc
    .record({
      validOnly: fc.boolean(),
      between: fc.boolean(),
      hasMin: fc.boolean(),
      hasMax: fc.boolean(),
      exclusive: fc.boolean(),
    })
    .map((cfg): EffectSchemaCase => {
      let schema: Schema.Schema<Date> = cfg.validOnly ? Schema.ValidDateFromSelf : Schema.DateFromSelf;
      const parts: string[] = [cfg.validOnly ? "Schema.ValidDateFromSelf" : "Schema.DateFromSelf"];
      const dMin = new Date("2020-01-01T00:00:00Z");
      const dMax = new Date("2030-01-01T00:00:00Z");

      if (cfg.between) {
        schema = schema.pipe(Schema.betweenDate(dMin, dMax));
        parts.push("betweenDate(2020,2030)");
      } else {
        if (cfg.hasMin) {
          schema = schema.pipe(
            cfg.exclusive ? Schema.greaterThanDate(dMin) : Schema.greaterThanOrEqualToDate(dMin),
          );
          parts.push(cfg.exclusive ? "gtDate(2020)" : "gteDate(2020)");
        }
        if (cfg.hasMax) {
          schema = schema.pipe(
            cfg.exclusive ? Schema.lessThanDate(dMax) : Schema.lessThanOrEqualToDate(dMax),
          );
          parts.push(cfg.exclusive ? "ltDate(2030)" : "lteDate(2030)");
        }
      }

      return {
        description: parts.join("."),
        schema,
        sampleArb: fc.constantFrom(
          new Date("2019-12-31T23:59:59Z"),
          new Date("2020-01-01T00:00:00Z"),
          new Date("2025-06-15T12:00:00Z"),
          new Date("2030-01-01T00:00:00Z"),
          new Date("2031-01-01T00:00:00Z"),
          new Date(Number.NaN),
          "2025-06-15T12:00:00Z",
          0,
          null,
          undefined,
        ),
      };
    });
}

function makeEffectTransformSchemaArb(): fc.Arbitrary<EffectSchemaCase> {
  return fc.constantFrom<EffectSchemaCase>(
    {
      description: "Schema.Trim",
      schema: Schema.Trim,
      sampleArb: fc.constantFrom("", " ", "  hello  ", "\t\nhi\r\n", "ok", 123, null, undefined),
    },
    {
      description: "Schema.Trim.pipe(Schema.minLength(1), Schema.maxLength(8))",
      schema: Schema.Trim.pipe(Schema.minLength(1), Schema.maxLength(8)),
      sampleArb: fc.constantFrom("", "   ", "  a  ", "  12345678  ", "  123456789  ", "ok", null),
    },
    {
      description: "Schema.Lowercase",
      schema: Schema.Lowercase,
      sampleArb: fc.constantFrom("", "HELLO", "Hello World", "already", "  HI  ", 1, null),
    },
    {
      description: "Schema.Lowercase.pipe(Schema.startsWith('hi'))",
      schema: Schema.Lowercase.pipe(Schema.startsWith("hi")),
      sampleArb: fc.constantFrom("HI there", "hi", "bye", "", null),
    },
    {
      description: "Schema.Uppercase",
      schema: Schema.Uppercase,
      sampleArb: fc.constantFrom("", "hello", "Hello", "ALREADY", 1, null),
    },
    {
      description: "Schema.Capitalize",
      schema: Schema.Capitalize,
      sampleArb: fc.constantFrom("", "a", "hello", "Hello", "hELLO", "1abc", "🚀hi", null),
    },
    {
      description: "Schema.Uncapitalize",
      schema: Schema.Uncapitalize,
      sampleArb: fc.constantFrom("", "A", "Hello", "HELLO", "hello", "1abc", "🚀hi", null),
    },
    {
      description: "Schema.NumberFromString",
      schema: Schema.NumberFromString,
      sampleArb: fc.constantFrom(
        "0",
        "-0",
        "42",
        "-3.14",
        " 42 ",
        "1e5",
        "",
        "   ",
        "NaN",
        "Infinity",
        "-Infinity",
        "0x10",
        "12px",
        "true",
        42,
        null,
        undefined,
      ),
    },
    {
      description: "Schema.NumberFromString.pipe(Schema.finite(), Schema.between(-10, 10))",
      schema: Schema.NumberFromString.pipe(Schema.finite(), Schema.between(-10, 10)),
      sampleArb: fc.constantFrom("-10", "0", "3.5", "10", "11", "-11", "NaN", "Infinity", " 5 ", "", "abc", 5),
    },
    {
      description: "Schema.NumberFromString.pipe(Schema.int(), Schema.positive())",
      schema: Schema.NumberFromString.pipe(Schema.int(), Schema.positive()),
      sampleArb: fc.constantFrom("1", "42", "0", "-1", "1.5", "NaN", "Infinity", "", "abc", 1),
    },
    {
      description: "Schema.Date",
      schema: Schema.Date,
      sampleArb: fc.constantFrom(
        "2026-01-01T00:00:00.000Z",
        "2026-01-01",
        "not-a-date",
        "",
        "   ",
        "0",
        new Date("2026-01-01T00:00:00Z"),
        0,
        null,
        undefined,
      ),
    },
    {
      description: "Schema.DateFromString",
      schema: Schema.DateFromString,
      sampleArb: fc.constantFrom(
        "2026-01-01T00:00:00.000Z",
        "2026-01-01",
        "not-a-date",
        "",
        "   ",
        new Date("2026-01-01T00:00:00Z"),
        0,
        null,
      ),
    },
    {
      description: "Schema.DateFromNumber",
      schema: Schema.DateFromNumber,
      sampleArb: fc.constantFrom(
        0,
        1700000000000,
        -1000,
        Number.NaN,
        Number.POSITIVE_INFINITY,
        1e20,
        "2026-01-01",
        new Date(0),
        null,
      ),
    },
    {
      description: "Schema.parseJson()",
      schema: Schema.parseJson(),
      sampleArb: fc.constantFrom(
        '{"a":1}',
        "[1,2,3]",
        '"hi"',
        "42",
        "true",
        "null",
        "{bad",
        "",
        "{}",
        123,
        null,
      ),
    },
    {
      description: "Schema.parseJson(Schema.Struct({ a: Schema.Trim, n: Schema.Int }))",
      schema: Schema.parseJson(Schema.Struct({ a: Schema.Trim, n: Schema.Int })),
      sampleArb: fc.constantFrom(
        '{"a":"  hi  ","n":3}',
        '{"a":"ok","n":3,"extra":1}',
        '{"a":"ok","n":3.5}',
        '{"a":1,"n":2}',
        "{bad",
        "",
        null,
      ),
    },
  );
}

function makeEffectLiteralOrEnumSchemaArb(): fc.Arbitrary<EffectSchemaCase> {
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
    0n,
    7n,
  ] as const;

  const singleLit = fc.constantFrom(...litPool).map((val): EffectSchemaCase => ({
    description: `Schema.Literal(${typeof val === "bigint" ? `${val}n` : JSON.stringify(val)})`,
    schema: Schema.Literal(val),
    sampleArb: fc.constantFrom(val, "other", 0, -0, 1, true, false, null, undefined, 0n, Number.NaN),
  }));

  const multiLit = fc
    .uniqueArray(fc.constantFrom("a", "b", "c", "d", "", 'x"y', "line\nbreak", "🚀", 0, 1, true), {
      minLength: 2,
      maxLength: 6,
    })
    .map((vals): EffectSchemaCase => ({
      description: `Schema.Literal(${vals.map((x) => JSON.stringify(x)).join(", ")})`,
      schema: Schema.Literal(...vals),
      sampleArb: fc.constantFrom(...vals, "nope", -1, false, null, undefined),
    }));

  const strEnum = fc.constant<EffectSchemaCase>({
    description: "Schema.Enums(SampleStringEnum)",
    schema: Schema.Enums(SampleStringEnum),
    sampleArb: fc.constantFrom("alpha", "beta", "Alpha", "gamma", 0, null, undefined),
  });

  const numEnum = fc.constant<EffectSchemaCase>({
    description: "Schema.Enums(SampleNumericEnum)",
    schema: Schema.Enums(SampleNumericEnum),
    sampleArb: fc.constantFrom(0, 1, 2, "0", "1", "Zero", "One", null, undefined),
  });

  return fc.oneof(singleLit, multiLit, strEnum, numEnum);
}

function makeEffectSimplePrimitiveSchemaArb(): fc.Arbitrary<EffectSchemaCase> {
  return fc.constantFrom<EffectSchemaCase>(
    {
      description: "Schema.Boolean",
      schema: Schema.Boolean,
      sampleArb: fc.constantFrom(true, false, 0, 1, "true", null, undefined),
    },
    {
      description: "Schema.Null",
      schema: Schema.Null,
      sampleArb: fc.constantFrom(null, undefined, 0, false, ""),
    },
    {
      description: "Schema.Undefined",
      schema: Schema.Undefined,
      sampleArb: fc.constantFrom(undefined, null, 0, ""),
    },
    {
      description: "Schema.Void",
      schema: Schema.Void,
      sampleArb: fc.constantFrom(undefined, null, 0, "", "hi", { a: 1 }, [1]),
    },
    {
      description: "Schema.Unknown",
      schema: Schema.Unknown,
      sampleArb: fc.constantFrom("a", 1, null, undefined, { x: 1 }, [1], Number.NaN),
    },
    {
      description: "Schema.Any",
      schema: Schema.Any,
      sampleArb: fc.constantFrom("a", 1, null, undefined, { x: 1 }, [1], Number.NaN),
    },
    {
      description: "Schema.Never",
      schema: asNoContext(Schema.Never),
      sampleArb: fc.constantFrom(null, undefined, 0, "", {}),
    },
  );
}

export function makeEffectLeafSchemaArb(): fc.Arbitrary<EffectSchemaCase> {
  return fc.oneof(
    { weight: 3, arbitrary: makeEffectStringSchemaArb() },
    { weight: 3, arbitrary: makeEffectNumberSchemaArb() },
    { weight: 2, arbitrary: makeEffectBigIntSchemaArb() },
    { weight: 2, arbitrary: makeEffectDateSchemaArb() },
    { weight: 3, arbitrary: makeEffectTransformSchemaArb() },
    { weight: 3, arbitrary: makeEffectLiteralOrEnumSchemaArb() },
    { weight: 2, arbitrary: makeEffectSimplePrimitiveSchemaArb() },
  );
}

type PropWrapperKind =
  | "required"
  | "optional"
  | "optExact"
  | "optNullable"
  | "optExactNullable"
  | "optDefaultPrim"
  | "optDefaultObj"
  | "optExactDefault"
  | "optNullableDefault"
  | "optExactNullableDefault"
  | "optDefaultTransform";

function makeEffectObjectSampleArb(
  entries: ReadonlyArray<readonly [string, fc.Arbitrary<unknown>]>,
  extraArb?: fc.Arbitrary<unknown>,
): fc.Arbitrary<unknown> {
  return fc
    .record({
      presentMask: fc.array(fc.boolean(), { minLength: entries.length, maxLength: entries.length }),
      vals: entries.length === 0 ? fc.constant(EMPTY_ARRAY) : fc.tuple(...entries.map(([, a]) => a)),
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

export function makeRandomEffectSchemaArb(maxDepth = 2): fc.Arbitrary<EffectSchemaCase> {
  if (maxDepth <= 0) {
    return makeEffectLeafSchemaArb();
  }

  const childArb = makeRandomEffectSchemaArb(maxDepth - 1);

  // 1. Struct (required, optional, ALL optionalWith variants, excess modes, empty, >6 keys, catchall)
  const structArb: fc.Arbitrary<EffectSchemaCase> = fc
    .record({
      excessMode: fc.constantFrom<ExcessMode>("ignore", "error", "preserve"),
      keyCountTier: fc.constantFrom<"empty" | "small" | "boundary6" | "large7" | "large10">(
        "empty",
        "small",
        "small",
        "small",
        "boundary6",
        "large7",
        "large10",
      ),
      smallKeys: fc.uniqueArray(fc.constantFrom(...WEIRD_KEYS), { minLength: 1, maxLength: 4 }),
      largeKeys: fc.uniqueArray(fc.constantFrom(...WEIRD_KEYS), { minLength: 6, maxLength: 10 }),
      withCatchall: fc.boolean(),
      catchallVal: makeEffectLeafSchemaArb(),
    })
    .chain(({ excessMode, keyCountTier, smallKeys, largeKeys, withCatchall, catchallVal }) => {
      const keys =
        keyCountTier === "empty"
          ? []
          : keyCountTier === "small"
            ? smallKeys
            : keyCountTier === "boundary6"
              ? largeKeys.slice(0, 6)
              : keyCountTier === "large7"
                ? largeKeys.slice(0, 7)
                : largeKeys.slice(0, 10);

      const propChildArb = keys.length > 4 ? makeEffectLeafSchemaArb() : childArb;
      const wrapperKindArb = fc.constantFrom<PropWrapperKind>(
        "required",
        "required",
        "required",
        "optional",
        "optExact",
        "optNullable",
        "optExactNullable",
        "optDefaultPrim",
        "optDefaultObj",
        "optExactDefault",
        "optNullableDefault",
        "optExactNullableDefault",
        "optDefaultTransform",
      );

      if (keys.length === 0) {
        return fc.constant<EffectSchemaCase>({
          description: `Schema.Struct({}) [excess=${excessMode}]`,
          schema: Schema.Struct({}),
          onExcessProperty: excessMode,
          sampleArb: fc.constantFrom({}, { a: 1 }, [], 0, "hi", true, null, undefined, new Date()),
        });
      }

      return fc
        .tuple(...keys.map(() => fc.tuple(propChildArb, wrapperKindArb)))
        .map((propSpecs): EffectSchemaCase => {
          const fields: Record<string, Schema.Struct.Field> = {};
          const sampleEntries: Array<readonly [string, fc.Arbitrary<unknown>]> = [];
          const fieldDescs: string[] = [];
          let hasObjDefault = false;
          const defaultTriggerObj: Record<string, unknown> = {};
          let canTriggerAllDefaults = true;
          const hasDeclaredProto = keys.includes("__proto__");

          for (let i = 0; i < keys.length; i++) {
            const k = keys[i];
            const spec = propSpecs[i];
            if (k === undefined || !spec) continue;
            const [pc, wrap] = spec;

            const isProtoProp =
              k === "__proto__" ||
              k === "constructor" ||
              k === "toString" ||
              k === "valueOf" ||
              k === "hasOwnProperty";
            // Effect v3's own Union getSearchTree uses a plain `{}` map and crashes on
            // required Literal fields named after Object.prototype keys.
            const isProtoLiteral = isProtoProp && pc.schema.ast._tag === "Literal";
            const effectiveWrap: PropWrapperKind =
              isProtoLiteral
                ? "optional"
                : (isProtoProp || hasDeclaredProto) &&
                    wrap !== "required" &&
                    wrap !== "optional" &&
                    wrap !== "optExact"
                  ? "optional"
                  : wrap;

            let field: Schema.Struct.Field;
            let fieldDesc: string;
            let valArb: fc.Arbitrary<unknown>;

            switch (effectiveWrap) {
              case "optional":
                field = Schema.optional(pc.schema);
                fieldDesc = `optional(${pc.description})`;
                valArb = fc.oneof(pc.sampleArb, fc.constant(undefined));
                break;
              case "optExact":
                field = Schema.optionalWith(pc.schema, { exact: true });
                fieldDesc = `optionalWith(${pc.description}, {exact:true})`;
                valArb = fc.oneof(pc.sampleArb, fc.constant(undefined));
                break;
              case "optNullable":
                field = Schema.optionalWith(pc.schema, { nullable: true });
                fieldDesc = `optionalWith(${pc.description}, {nullable:true})`;
                valArb = fc.oneof(pc.sampleArb, fc.constant(null), fc.constant(undefined));
                break;
              case "optExactNullable":
                field = Schema.optionalWith(pc.schema, { exact: true, nullable: true });
                fieldDesc = `optionalWith(${pc.description}, {exact:true,nullable:true})`;
                valArb = fc.oneof(pc.sampleArb, fc.constant(null), fc.constant(undefined));
                break;
              case "optDefaultPrim":
                field = Schema.optionalWith(Schema.Int, { default: () => 7 });
                fieldDesc = `optionalWith(Int, {default:7})`;
                valArb = fc.constantFrom(0, 1, 7, 1.5, undefined, null, "x");
                break;
              case "optDefaultObj":
                field = Schema.optionalWith(
                  Schema.Struct({ tag: Schema.String, items: Schema.Array(Schema.Int) }),
                  { default: () => ({ tag: "def", items: [1, 2] }) },
                );
                fieldDesc = `optionalWith(Struct, {default:{tag:"def",items:[1,2]}})`;
                valArb = fc.constantFrom(
                  undefined,
                  null,
                  { tag: "ok", items: [3] },
                  { tag: 1, items: [] },
                );
                hasObjDefault = true;
                break;
              case "optExactDefault":
                field = Schema.optionalWith(Schema.String, { exact: true, default: () => "def" });
                fieldDesc = `optionalWith(String, {exact:true,default:"def"})`;
                valArb = fc.constantFrom("hi", "", undefined, null, 123);
                break;
              case "optNullableDefault":
                field = Schema.optionalWith(Schema.Boolean, { nullable: true, default: () => true });
                fieldDesc = `optionalWith(Boolean, {nullable:true,default:true})`;
                valArb = fc.constantFrom(true, false, null, undefined, "true");
                break;
              case "optExactNullableDefault":
                field = Schema.optionalWith(Schema.Int, {
                  exact: true,
                  nullable: true,
                  default: () => 42,
                });
                fieldDesc = `optionalWith(Int, {exact:true,nullable:true,default:42})`;
                valArb = fc.constantFrom(0, 1, null, undefined, 1.5, "42");
                break;
              case "optDefaultTransform":
                field = Schema.optionalWith(Schema.Trim.pipe(Schema.minLength(1)), {
                  default: () => "fallback",
                });
                fieldDesc = `optionalWith(Trim.minLength(1), {default:"fallback"})`;
                valArb = fc.constantFrom("  hi  ", "   ", "", undefined, null, 123);
                break;
              default:
                field = pc.schema;
                fieldDesc = pc.description;
                valArb = pc.sampleArb;
                canTriggerAllDefaults = false;
                break;
            }

            Object.defineProperty(fields, k, {
              value: field,
              enumerable: true,
              configurable: true,
              writable: true,
            });
            sampleEntries.push([k, valArb]);
            fieldDescs.push(`${JSON.stringify(k)}: ${fieldDesc}`);
          }

          const useCatchall = withCatchall && keys.length <= 4;
          const schema: AnyEffectSchema = useCatchall
            ? asNoContext(Schema.Struct(fields, Schema.Record({ key: Schema.String, value: catchallVal.schema })))
            : asNoContext(Schema.Struct(fields));

          return {
            description: `Schema.Struct({ ${fieldDescs.join(", ")} }${useCatchall ? `, Record(String, ${catchallVal.description})` : ""}) [excess=${excessMode}]`,
            schema,
            onExcessProperty: excessMode,
            defaultTriggerInput: hasObjDefault && canTriggerAllDefaults ? defaultTriggerObj : undefined,
            sampleArb: fc.oneof(
              makeEffectObjectSampleArb(
                sampleEntries,
                useCatchall ? catchallVal.sampleArb : undefined,
              ),
              fc.constant({}),
              fc.constant([]),
              fc.constant(new Date()),
              fc.constant(null),
            ),
          };
        });
    });

  // 2. Record (plain string, minLength, pattern, literal union keys + excess modes)
  const recordArb: fc.Arbitrary<EffectSchemaCase> = fc
    .record({
      keyKind: fc.constantFrom<"string" | "stringMin" | "pattern" | "literal">("string", "stringMin", "pattern", "literal"),
      excessMode: fc.constantFrom<ExcessMode>("ignore", "error", "preserve"),
      val: childArb,
    })
    .map(({ keyKind, excessMode, val }): EffectSchemaCase => {
      let schema: AnyEffectSchema;
      let keyDesc: string;
      let keyArb: fc.Arbitrary<string>;
      switch (keyKind) {
        case "stringMin":
          schema = Schema.Record({ key: Schema.String.pipe(Schema.minLength(2)), value: val.schema });
          keyDesc = "String.minLength(2)";
          keyArb = fc.constantFrom("a", "ab", "xyz", "", "__proto__", "constructor");
          break;
        case "pattern":
          schema = Schema.Record({ key: Schema.String.pipe(Schema.pattern(/^[a-z]+$/)), value: val.schema });
          keyDesc = "String.pattern(/^[a-z]+$/)";
          keyArb = fc.constantFrom("abc", "a", "A1", "", "123", "__proto__", "constructor");
          break;
        case "literal":
          schema = Schema.Record({ key: Schema.Literal("a", "b", "c"), value: val.schema });
          keyDesc = 'Literal("a","b","c")';
          keyArb = fc.constantFrom("a", "b", "c", "d", "extra", "__proto__");
          break;
        default:
          schema = Schema.Record({ key: Schema.String, value: val.schema });
          keyDesc = "String";
          keyArb = fc.constantFrom("a", "b", "", "__proto__", "constructor", "prototype", "toString");
          break;
      }

      return {
        description: `Schema.Record({ key: ${keyDesc}, value: ${val.description} }) [excess=${excessMode}]`,
        schema,
        onExcessProperty: excessMode,
        sampleArb: fc.oneof(
          fc.dictionary(keyArb, val.sampleArb, { maxKeys: 4 }),
          fc.constant({}),
          fc.constant([]),
          fc.constant(new Date()),
        ),
      };
    });

  // 3. Array & NonEmptyArray
  const arrayArb: fc.Arbitrary<EffectSchemaCase> = fc
    .record({
      nonEmpty: fc.boolean(),
      el: childArb,
      min: fc.option(fc.integer({ min: 1, max: 3 }), { nil: undefined }),
      max: fc.option(fc.integer({ min: 1, max: 4 }), { nil: undefined }),
      exact: fc.option(fc.integer({ min: 0, max: 3 }), { nil: undefined }),
    })
    .map(({ nonEmpty, el, min, max, exact }): EffectSchemaCase => {
      if (nonEmpty) {
        let schema: AnyEffectSchema = Schema.NonEmptyArray(el.schema);
        let desc = `Schema.NonEmptyArray(${el.description})`;
        if (max !== undefined) {
          schema = Schema.NonEmptyArray(el.schema).pipe(Schema.maxItems(max));
          desc += `.maxItems(${max})`;
        }
        return {
          description: desc,
          schema,
          sampleArb: fc.oneof(
            fc.array(el.sampleArb, { maxLength: 5 }),
            fc.array(el.sampleArb, { minLength: 1, maxLength: 3 }).map(makeSparseArray),
            fc.constant([]),
            fc.constant({}),
          ),
        };
      }

      let schema: Schema.Schema<ReadonlyArray<unknown>, ReadonlyArray<unknown>> = Schema.Array(el.schema);
      const parts: string[] = [`Schema.Array(${el.description})`];
      if (min !== undefined) {
        schema = schema.pipe(Schema.minItems(min));
        parts.push(`minItems(${min})`);
      }
      if (max !== undefined) {
        schema = schema.pipe(Schema.maxItems(max));
        parts.push(`maxItems(${max})`);
      }
      if (exact !== undefined && min === undefined && max === undefined) {
        schema = schema.pipe(Schema.itemsCount(exact));
        parts.push(`itemsCount(${exact})`);
      }
      return {
        description: parts.join("."),
        schema,
        sampleArb: fc.oneof(
          fc.array(el.sampleArb, { maxLength: 5 }),
          fc.array(el.sampleArb, { minLength: 1, maxLength: 3 }).map(makeSparseArray),
          fc.constant({}),
        ),
      };
    });

  // 4. Tuple (fixed, optionalElement, rest)
  const tupleArb: fc.Arbitrary<EffectSchemaCase> = fc
    .record({
      kind: fc.constantFrom<"fixed" | "optional" | "rest">("fixed", "optional", "rest"),
      reqItems: fc.array(childArb, { minLength: 0, maxLength: 2 }),
      optItem: childArb,
      optItem2: fc.option(childArb, { nil: undefined }),
      restItem: childArb,
    })
    .map(({ kind, reqItems, optItem, optItem2, restItem }): EffectSchemaCase => {
      if (kind === "optional") {
        const elems = [
          ...reqItems.map((c) => c.schema),
          Schema.optionalElement(optItem.schema),
          ...(optItem2 ? [Schema.optionalElement(optItem2.schema)] : []),
        ];
        const schema: AnyEffectSchema = asNoContext(Schema.Tuple(...elems));
        const descs = [
          ...reqItems.map((c) => c.description),
          `opt(${optItem.description})`,
          ...(optItem2 ? [`opt(${optItem2.description})`] : []),
        ];
        const reqArb =
          reqItems.length === 0
            ? fc.constant(EMPTY_ARRAY)
            : fc.tuple(...reqItems.map((c) => c.sampleArb));
        return {
          description: `Schema.Tuple(${descs.join(", ")})`,
          schema,
          sampleArb: fc.oneof(
            reqArb,
            fc.tuple(reqArb, optItem.sampleArb).map(([r, o]) => [...r, o]),
            fc.tuple(reqArb, optItem.sampleArb, fc.constant(undefined)).map(([r, o, u]) => [...r, o, u]),
            optItem2
              ? fc.tuple(reqArb, optItem.sampleArb, optItem2.sampleArb).map(([r, o1, o2]) => [...r, o1, o2])
              : reqArb,
            fc.array(fc.anything(), { maxLength: 5 }),
            fc.constant({}),
          ),
        };
      }

      if (kind === "rest") {
        const reqSchemas = reqItems.map((c) => c.schema);
        const schema: AnyEffectSchema = asNoContext(Schema.Tuple(reqSchemas, restItem.schema));
        const reqArb =
          reqItems.length === 0
            ? fc.constant(EMPTY_ARRAY)
            : fc.tuple(...reqItems.map((c) => c.sampleArb));
        return {
          description: `Schema.Tuple([${reqItems.map((c) => c.description).join(", ")}], ${restItem.description})`,
          schema,
          sampleArb: fc.oneof(
            fc.tuple(reqArb, fc.array(restItem.sampleArb, { maxLength: 3 })).map(([a, b]) => [...a, ...b]),
            fc.array(fc.anything(), { maxLength: 4 }),
            fc.constant({}),
          ),
        };
      }

      const schema: AnyEffectSchema = asNoContext(Schema.Tuple(...reqItems.map((c) => c.schema)));
      const fixedArb =
        reqItems.length === 0
          ? fc.constant(EMPTY_ARRAY)
          : fc.tuple(...reqItems.map((c) => c.sampleArb));
      return {
        description: `Schema.Tuple(${reqItems.map((c) => c.description).join(", ")})`,
        schema,
        sampleArb: fc.oneof(fixedArb, fc.array(fc.anything(), { maxLength: 4 }), fc.constant({})),
      };
    });

  // 5. Union (discriminated & general, NullOr, NullishOr, UndefinedOr)
  const unionArb: fc.Arbitrary<EffectSchemaCase> = fc
    .record({
      kind: fc.constantFrom<"discriminated" | "general" | "nullOr" | "nullishOr" | "undefinedOr">(
        "discriminated",
        "discriminated",
        "general",
        "nullOr",
        "nullishOr",
        "undefinedOr",
      ),
      discKey: fc.constantFrom("_tag", "type", "a.b"),
      excessMode: fc.constantFrom<ExcessMode>("ignore", "error", "preserve"),
      aVal: childArb,
      bVal: childArb,
    })
    .map(({ kind, discKey, excessMode, aVal, bVal }): EffectSchemaCase => {
      if (kind === "discriminated") {
        const bA = Schema.Struct({ [discKey]: Schema.Literal("alpha"), payload: aVal.schema });
        const bB = Schema.Struct({ [discKey]: Schema.Literal("beta"), payload: bVal.schema });
        const bC = Schema.Struct({
          [discKey]: Schema.Literal("gamma"),
          note: Schema.optionalWith(Schema.Trim, { default: () => "ok" }),
        });
        const schema: AnyEffectSchema = Schema.Union(bA, bB, bC);
        return {
          description: `Schema.Union(disc=${JSON.stringify(discKey)} [alpha:${aVal.description}, beta:${bVal.description}, gamma]) [excess=${excessMode}]`,
          schema,
          onExcessProperty: excessMode,
          sampleArb: fc.oneof(
            aVal.sampleArb.map((p) => ({ [discKey]: "alpha", payload: p })),
            aVal.sampleArb.map((p) => ({ [discKey]: "alpha", payload: p, extra: 1 })),
            bVal.sampleArb.map((p) => ({ [discKey]: "beta", payload: p })),
            fc.constantFrom(
              { [discKey]: "gamma" },
              { [discKey]: "gamma", note: "  hi  " },
              { [discKey]: "delta", payload: 1 },
              { payload: 1 },
              null,
              undefined,
            ),
          ),
        };
      }
      if (kind === "nullOr") {
        return {
          description: `Schema.NullOr(${aVal.description})`,
          schema: Schema.NullOr(aVal.schema),
          sampleArb: fc.oneof(aVal.sampleArb, fc.constant(null), fc.constant(undefined)),
        };
      }
      if (kind === "nullishOr") {
        return {
          description: `Schema.NullishOr(${aVal.description})`,
          schema: Schema.NullishOr(aVal.schema),
          sampleArb: fc.oneof(aVal.sampleArb, fc.constant(null), fc.constant(undefined)),
        };
      }
      if (kind === "undefinedOr") {
        return {
          description: `Schema.UndefinedOr(${aVal.description})`,
          schema: Schema.UndefinedOr(aVal.schema),
          sampleArb: fc.oneof(aVal.sampleArb, fc.constant(null), fc.constant(undefined)),
        };
      }
      return {
        description: `Schema.Union(${aVal.description}, ${bVal.description})`,
        schema: Schema.Union(aVal.schema, bVal.schema),
        sampleArb: fc.oneof(aVal.sampleArb, bVal.sampleArb, fc.constant(null), fc.constant(undefined)),
      };
    });

  // 6. Set & Map (ReadonlySetFromSelf / SetFromSelf / ReadonlyMapFromSelf / MapFromSelf)
  const setArb: fc.Arbitrary<EffectSchemaCase> = fc
    .record({
      readonlySet: fc.boolean(),
      val: childArb,
    })
    .map(({ readonlySet, val }): EffectSchemaCase => {
      const schema: AnyEffectSchema = readonlySet
        ? Schema.ReadonlySetFromSelf(val.schema)
        : Schema.SetFromSelf(val.schema);
      return {
        description: `Schema.${readonlySet ? "ReadonlySetFromSelf" : "SetFromSelf"}(${val.description})`,
        schema,
        sampleArb: fc.oneof(
          fc.array(val.sampleArb, { maxLength: 4 }).map((arr) => new Set(arr)),
          fc.constant([]),
          fc.constant(new Set()),
        ),
      };
    });

  const mapArb: fc.Arbitrary<EffectSchemaCase> = fc
    .record({
      readonlyMap: fc.boolean(),
      k: makeEffectLeafSchemaArb(),
      vChild: childArb,
    })
    .map(({ readonlyMap, k, vChild }): EffectSchemaCase => {
      const schema: AnyEffectSchema = readonlyMap
        ? Schema.ReadonlyMapFromSelf({ key: k.schema, value: vChild.schema })
        : Schema.MapFromSelf({ key: k.schema, value: vChild.schema });
      return {
        description: `Schema.${readonlyMap ? "ReadonlyMapFromSelf" : "MapFromSelf"}(${k.description}, ${vChild.description})`,
        schema,
        sampleArb: fc.oneof(
          fc.array(fc.tuple(k.sampleArb, vChild.sampleArb), { maxLength: 4 }).map((e) => new Map(e)),
          fc.constant({}),
          fc.constant(new Map()),
        ),
      };
    });

  // 7. Brand wrapper
  const brandArb: fc.Arbitrary<EffectSchemaCase> = childArb.map((inner): EffectSchemaCase => ({
    description: `(${inner.description}).pipe(Schema.brand("Branded"))`,
    schema: inner.schema.pipe(Schema.brand("Branded")),
    onExcessProperty: inner.onExcessProperty,
    sampleArb: inner.sampleArb,
  }));

  // 8. Suspend recursive schema (Tree & LinkedList)
  const suspendArb: fc.Arbitrary<EffectSchemaCase> = fc
    .record({
      excessMode: fc.constantFrom<ExcessMode>("ignore", "error", "preserve"),
      withDefault: fc.boolean(),
      useTrim: fc.boolean(),
    })
    .map(({ excessMode, withDefault, useTrim }): EffectSchemaCase => {
      interface TreeEncoded {
        readonly name: string;
        readonly kids?: ReadonlyArray<TreeEncoded>;
      }
      interface TreeType {
        readonly name: string;
        readonly kids: ReadonlyArray<TreeType>;
      }
      const nameSchema = useTrim ? Schema.Trim : Schema.String;
      let treeSchema: AnyEffectSchema;
      if (withDefault) {
        const TreeDef: Schema.Schema<TreeType, TreeEncoded> = Schema.Struct({
          name: nameSchema,
          kids: Schema.optionalWith(Schema.Array(Schema.suspend(() => TreeDef)), {
            default: () => [],
          }),
        });
        treeSchema = TreeDef;
      } else {
        const TreeReq: Schema.Schema<TreeType, TreeType> = Schema.Struct({
          name: nameSchema,
          kids: Schema.Array(Schema.suspend(() => TreeReq)),
        });
        treeSchema = TreeReq;
      }
      return {
        description: `Schema.suspend(Tree excess=${excessMode} default=${withDefault} trim=${useTrim})`,
        schema: treeSchema,
        onExcessProperty: excessMode,
        sampleArb: fc.constantFrom(
          { name: "root", kids: [] },
          { name: "  root  " },
          { name: "root", kids: [{ name: "c1", kids: [] }], extra: 1 },
          { name: "root", kids: [{ name: "  c1  ", kids: [{ name: "c2", kids: [] }] }] },
          { name: "root", kids: [{ name: 123, kids: [] }] },
          null,
          undefined,
        ),
      };
    });

  return fc.oneof(
    { weight: 2, arbitrary: makeEffectLeafSchemaArb() },
    { weight: 4, arbitrary: structArb },
    { weight: 2, arbitrary: recordArb },
    { weight: 2, arbitrary: arrayArb },
    { weight: 2, arbitrary: tupleArb },
    { weight: 3, arbitrary: unionArb },
    { weight: 1, arbitrary: setArb },
    { weight: 1, arbitrary: mapArb },
    { weight: 1, arbitrary: brandArb },
    { weight: 1, arbitrary: suspendArb },
  );
}

// Differential Oracle for a Single EffectSchemaCase

export async function verifyEffectSchemaCase(
  sc: EffectSchemaCase,
  inputs: ReadonlyArray<unknown>,
): Promise<FuzzFailure | null> {
  const extractOpts: EffectExtractOptions = {
    side: "decode",
    onExcessProperty: sc.onExcessProperty,
  };
  const typeOpts: EffectExtractOptions = {
    side: "type",
    onExcessProperty: sc.onExcessProperty,
  };
  const liveParseOpts = sc.onExcessProperty
    ? { onExcessProperty: sc.onExcessProperty }
    : undefined;

  let parser: CompiledParser<unknown>;
  let parserCode: string;
  let typeParser: CompiledParser<unknown>;
  let typeParserCode: string;
  let jsonParser: CompiledJsonParser<unknown>;
  let jsonCode: string;
  let stringify: (val: unknown) => string;
  let stringifyCode: string;

  try {
    const p = await buildCompiledEffectParser(sc.schema, extractOpts);
    parser = p.parser;
    parserCode = p.code;
    const tp = await buildCompiledEffectParser(sc.schema, typeOpts);
    typeParser = tp.parser;
    typeParserCode = tp.code;
    const jp = await buildCompiledEffectJsonParser(sc.schema, extractOpts);
    jsonParser = jp.parser;
    jsonCode = jp.code;
    const st = await buildCompiledEffectStringifier(sc.schema, extractOpts);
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
    ["typeParser", typeParserCode],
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

  // Default freshness check: parse trigger twice, mutate first output, ensure second output is clean
  if (sc.defaultTriggerInput !== undefined) {
    const r1 = parser.safeParse(cloneInput(sc.defaultTriggerInput));
    if (r1.ok && typeof r1.value === "object" && r1.value !== null && !Object.isFrozen(r1.value)) {
      const snap1 = cloneInput(r1.value);
      mutateDeep(r1.value);
      const r2 = parser.safeParse(cloneInput(sc.defaultTriggerInput));
      if (!r2.ok) {
        return {
          schemaDesc: sc.description,
          phase: "default_aliasing",
          detail: "second parse failed after mutating first default output",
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

  const liveSchema = asNoContext(sc.schema);
  const liveDecodeEither = Schema.decodeUnknownEither(liveSchema, liveParseOpts);
  const liveDecodeSync = Schema.decodeUnknownSync(liveSchema, liveParseOpts);
  const liveIs = Schema.is(liveSchema, liveParseOpts);

  for (const rawInput of inputs) {
    const inputForEffect = cloneInput(rawInput);
    const inputForSync = cloneInput(rawInput);
    const inputForOpt = cloneInput(rawInput);
    const inputForParse = cloneInput(rawInput);
    const inputForIs = cloneInput(rawInput);
    const inputForTypeIs = cloneInput(rawInput);
    const inputForLiveIs = cloneInput(rawInput);
    const snap = captureFreezeSnapshot(inputForOpt);

    const expected = liveDecodeEither(inputForEffect);
    const expectedOk = Either.isRight(expected);
    const actual = parser.safeParse(inputForOpt);

    // 1. Non-mutation & non-freezing of caller input
    const mutErr = assertSnapshotUnchanged(snap, sc.description);
    if (mutErr) {
      return {
        schemaDesc: sc.description,
        phase: "input_mutation",
        detail: mutErr,
        inputPreview: previewInput(rawInput),
      };
    }

    // 2. Accept/reject parity (decodeUnknownEither)
    if (actual.ok !== expectedOk) {
      return {
        schemaDesc: sc.description,
        phase: "accept_reject",
        detail: `actual.ok=${String(actual.ok)} vs effect.isRight=${String(expectedOk)}${!actual.ok ? ` (opt err: ${actual.path}: ${actual.message})` : ""}`,
        inputPreview: previewInput(rawInput),
      };
    }

    // 3. decodeUnknownSync throw/return parity vs parser.parse
    let liveSyncThrew = false;
    let liveSyncVal: unknown;
    try {
      liveSyncVal = liveDecodeSync(inputForSync);
    } catch {
      liveSyncThrew = true;
    }
    let optParseThrew = false;
    let optParseVal: unknown;
    try {
      optParseVal = parser.parse(inputForParse);
    } catch {
      optParseThrew = true;
    }
    if (optParseThrew !== liveSyncThrew) {
      return {
        schemaDesc: sc.description,
        phase: "accept_reject",
        detail: `parser.parse threw=${String(optParseThrew)} vs decodeUnknownSync threw=${String(liveSyncThrew)}`,
        inputPreview: previewInput(rawInput),
      };
    }
    if (!optParseThrew && !liveSyncThrew) {
      const syncDiff = compareOutputs(optParseVal, liveSyncVal, "$", true);
      if (syncDiff) {
        return {
          schemaDesc: sc.description,
          phase: "output_mismatch",
          detail: `parse vs decodeUnknownSync: ${syncDiff}`,
          inputPreview: previewInput(rawInput),
        };
      }
    }

    // 4. Decode-side .is() parity AND Type-side Schema.is() parity
    const decodeIsRes = parser.is(inputForIs);
    if (decodeIsRes !== expectedOk) {
      return {
        schemaDesc: sc.description,
        phase: "is_guard",
        detail: `parser.is()=${String(decodeIsRes)} vs effect.isRight=${String(expectedOk)}`,
        inputPreview: previewInput(rawInput),
      };
    }

    const liveTypeIsRes = liveIs(inputForLiveIs);
    const compiledTypeIsRes = typeParser.is(inputForTypeIs);
    if (compiledTypeIsRes !== liveTypeIsRes) {
      return {
        schemaDesc: sc.description,
        phase: "is_guard",
        detail: `typeParser.is()=${String(compiledTypeIsRes)} vs Schema.is()=${String(liveTypeIsRes)}`,
        inputPreview: previewInput(rawInput),
      };
    }

    if (expectedOk && actual.ok) {
      // 5. Deep output value + keys + frozen parity
      const diff = compareOutputs(actual.value, expected.right, "$", true);
      if (diff) {
        return {
          schemaDesc: sc.description,
          phase: "output_mismatch",
          detail: diff,
          inputPreview: previewInput(rawInput),
        };
      }

      // 6. Stringifier parity on valid decoded values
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

    // 7. compileJson parity when input is JSON-serializable
    const rawJson = tryJsonStringify(rawInput);
    if (rawJson.ok && rawJson.json !== undefined) {
      const jsonExpected = liveDecodeEither(JSON.parse(rawJson.json));
      const jsonExpectedOk = Either.isRight(jsonExpected);
      const jsonActual = jsonParser.safeParse(rawJson.json);
      if (jsonActual.ok !== jsonExpectedOk) {
        return {
          schemaDesc: sc.description,
          phase: "json_parser",
          detail: `jsonParser.ok=${String(jsonActual.ok)} vs effect.isRight=${String(jsonExpectedOk)}`,
          inputPreview: rawJson.json.slice(0, 200),
        };
      }
      if (jsonActual.ok && jsonExpectedOk) {
        const jsonDiff = compareOutputs(jsonActual.value, jsonExpected.right, "$", true);
        if (jsonDiff) {
          return {
            schemaDesc: sc.description,
            phase: "json_parser",
            detail: `jsonParser output mismatch: ${jsonDiff}`,
            inputPreview: rawJson.json.slice(0, 200),
          };
        }
      }
    }
  }

  return null;
}

export async function runEffectFuzzCampaign(options: {
  readonly schemaCount: number;
  readonly inputsPerSchema: number;
  readonly seed?: number;
  readonly maxDepth?: number;
  readonly stopOnFirst?: boolean;
}): Promise<FuzzFailure[]> {
  const seed = options.seed ?? 42;
  const maxDepth = options.maxDepth ?? 2;
  const schemaArb = makeRandomEffectSchemaArb(maxDepth);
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
    const failure = await verifyEffectSchemaCase(sc, combined);
    if (failure) {
      failures.push(failure);
      if (options.stopOnFirst) break;
    }
  }
  return failures;
}

