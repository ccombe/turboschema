/**
 * Aggressive randomized differential fuzzer for @turboschema/valibot (Valibot v1 frontend):
 *  - Arbitrary random Valibot v1 schema generator (depth <= 3) covering every supported
 *    primitive, format, ordered pipe transform/check, object mode, optionality wrapper,
 *    variant (including nested), union, intersect, array, tuple, tupleWithRest, record,
 *    set, map, readonly, brand, metadata, and lazy recursion.
 *  - Strict differential oracle vs live `valibot` across parser, json, and stringify.
 */

import { createHash } from "node:crypto";
import { rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import * as v from "valibot";
import fc from "fast-check";
import type { CompiledJsonParser, CompiledParser } from "@turboschema/runtime";
import { compileValibotToCode } from "@turboschema/valibot/extractor";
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

const RUNTIME_URL = pathToFileURL(resolve(import.meta.dir, "../../packages/turboschema-runtime/dist/index.js")).href;
let valibotSeq = 0;

async function loadValibotModuleExport(code: string): Promise<unknown> {
  const hash = createHash("sha256").update(code).digest("hex").slice(0, 12);
  const file = join(tmpdir(), `valibot-fuzz-${process.pid}-${++valibotSeq}-${hash}.mjs`);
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

async function buildCompiledValibotParser<S extends AnyValibotSchema>(
  schema: S,
): Promise<{ parser: CompiledParser<v.InferOutput<S>>; code: string }> {
  const { code } = compileValibotToCode(schema, { target: "parser", runtimeSpecifier: RUNTIME_URL });
  const exported = await loadValibotModuleExport(code);
  if (!isCompiledParserLike<v.InferOutput<S>>(exported)) {
    throw new Error("emitted module default export is not a CompiledParser");
  }
  return { parser: exported, code };
}

async function buildCompiledValibotJsonParser<S extends AnyValibotSchema>(
  schema: S,
): Promise<{ parser: CompiledJsonParser<v.InferOutput<S>>; code: string }> {
  const { code } = compileValibotToCode(schema, { target: "json", runtimeSpecifier: RUNTIME_URL });
  const exported = await loadValibotModuleExport(code);
  if (!isCompiledJsonParserLike<v.InferOutput<S>>(exported)) {
    throw new Error("emitted module default export is not a CompiledJsonParser");
  }
  return { parser: exported, code };
}

async function buildCompiledValibotStringifier<S extends AnyValibotSchema>(
  schema: S,
): Promise<{ stringify: (val: v.InferOutput<S>) => string; code: string }> {
  const { code } = compileValibotToCode(schema, { target: "stringify", runtimeSpecifier: RUNTIME_URL });
  const exported = await loadValibotModuleExport(code);
  if (typeof exported !== "function") {
    throw new Error("emitted module default export is not a stringifier function");
  }
  return { stringify: (val: v.InferOutput<S>) => String(exported(val)), code };
}

export type AnyValibotSchema = v.BaseSchema<unknown, unknown, v.BaseIssue<unknown>>;

export interface ValibotSchemaCase {
  readonly description: string;
  readonly schema: AnyValibotSchema;
  readonly sampleArb: fc.Arbitrary<unknown>;
  readonly hasDefault?: boolean;
}

enum SampleStringEnum {
  Alpha = "alpha",
  Beta = "beta",
}

enum SampleNumericEnum {
  A = 0,
  B = 1,
}

function makeSparseArray(items: ReadonlyArray<unknown>): unknown[] {
  const arr = new Array<unknown>(items.length + 2);
  for (let i = 0; i < items.length; i++) {
    if (i % 2 === 0) arr[i] = items[i];
  }
  return arr;
}

function makeValibotStringSchemaArb(): fc.Arbitrary<ValibotSchemaCase> {
  const plainString = fc
    .record({
      min: fc.option(fc.integer({ min: 0, max: 5 }), { nil: undefined }),
      max: fc.option(fc.integer({ min: 2, max: 12 }), { nil: undefined }),
      exact: fc.option(fc.integer({ min: 0, max: 6 }), { nil: undefined }),
      nonEmpty: fc.boolean(),
      prefix: fc.option(fc.constantFrom("", "a", "ab", '"', "\\", "\n", "🚀"), { nil: undefined }),
      suffix: fc.option(fc.constantFrom("", "z", "yz", '"', "\\", "\n"), { nil: undefined }),
      inc: fc.option(fc.constantFrom("x", "a", '"', ""), { nil: undefined }),
      trimOp: fc.constantFrom<"none" | "trim" | "trimStart" | "trimEnd">("none", "trim", "trimStart", "trimEnd"),
      caseOp: fc.constantFrom<"none" | "lower" | "upper">("none", "lower", "upper"),
      transformsFirst: fc.boolean(),
      brand: fc.boolean(),
      readonly: fc.boolean(),
      regex: fc.option(
        fc.constantFrom(/^[a-z]+$/i, /a\/b/, /[/\\]/, /(?:)/, /^[\s\S]*$/m, /foo.bar/s, /\p{L}+/u),
        { nil: undefined },
      ),
    })
    .map((cfg): ValibotSchemaCase => {
      const actions: Array<v.PipeItem<string, string, v.BaseIssue<unknown>>> = [];
      const parts: string[] = ["v.string()"];

      const addTransforms = () => {
        if (cfg.trimOp === "trim") {
          actions.push(v.trim());
          parts.push("v.trim()");
        } else if (cfg.trimOp === "trimStart") {
          actions.push(v.trimStart());
          parts.push("v.trimStart()");
        } else if (cfg.trimOp === "trimEnd") {
          actions.push(v.trimEnd());
          parts.push("v.trimEnd()");
        }
        if (cfg.caseOp === "lower") {
          actions.push(v.toLowerCase());
          parts.push("v.toLowerCase()");
        } else if (cfg.caseOp === "upper") {
          actions.push(v.toUpperCase());
          parts.push("v.toUpperCase()");
        }
      };

      if (cfg.transformsFirst) addTransforms();
      if (cfg.nonEmpty) {
        actions.push(v.nonEmpty());
        parts.push("v.nonEmpty()");
      }
      if (cfg.min !== undefined) {
        actions.push(v.minLength(cfg.min));
        parts.push(`v.minLength(${cfg.min})`);
      }
      if (cfg.max !== undefined) {
        actions.push(v.maxLength(cfg.max));
        parts.push(`v.maxLength(${cfg.max})`);
      }
      if (cfg.exact !== undefined && cfg.min === undefined && cfg.max === undefined && !cfg.nonEmpty) {
        actions.push(v.length(cfg.exact));
        parts.push(`v.length(${cfg.exact})`);
      }
      if (cfg.prefix !== undefined) {
        actions.push(v.startsWith(cfg.prefix));
        parts.push(`v.startsWith(${JSON.stringify(cfg.prefix)})`);
      }
      if (cfg.suffix !== undefined) {
        actions.push(v.endsWith(cfg.suffix));
        parts.push(`v.endsWith(${JSON.stringify(cfg.suffix)})`);
      }
      if (cfg.inc !== undefined) {
        actions.push(v.includes(cfg.inc));
        parts.push(`v.includes(${JSON.stringify(cfg.inc)})`);
      }
      if (cfg.regex !== undefined) {
        actions.push(v.regex(cfg.regex));
        parts.push(`v.regex(${cfg.regex.toString()})`);
      }
      if (!cfg.transformsFirst) addTransforms();
      if (cfg.brand) {
        actions.push(v.brand("Tag"));
        parts.push('v.brand("Tag")');
      }
      if (cfg.readonly) {
        actions.push(v.readonly());
        parts.push("v.readonly()");
      }

      const schema: AnyValibotSchema =
        actions.length === 0 ? v.string() : v.pipe(v.string(), ...actions);
      const validHint = (cfg.prefix ?? "") + "xab" + (cfg.suffix ?? "");
      return {
        description: actions.length === 0 ? "v.string()" : `v.pipe(${parts.join(", ")})`,
        schema,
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

  const formattedString = fc.constantFrom<ValibotSchemaCase>(
    {
      description: "v.pipe(v.string(), v.email())",
      schema: v.pipe(v.string(), v.email()),
      sampleArb: fc.oneof(
        fc.constantFrom("user@example.com", "a.b+c@sub.domain.org", "bad@", "@bad", ""),
        fc.string({ maxLength: 20 }),
      ),
    },
    {
      description: "v.pipe(v.string(), v.uuid())",
      schema: v.pipe(v.string(), v.uuid()),
      sampleArb: fc.oneof(fc.uuid(), fc.constantFrom("not-a-uuid", ""), fc.string({ maxLength: 40 })),
    },
    {
      description: "v.pipe(v.string(), v.url())",
      schema: v.pipe(v.string(), v.url()),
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
      description: "v.pipe(v.string(), v.ipv4())",
      schema: v.pipe(v.string(), v.ipv4()),
      sampleArb: fc.constantFrom("127.0.0.1", "255.255.255.0", "256.0.0.1", "::1", "abc"),
    },
    {
      description: "v.pipe(v.string(), v.ipv6())",
      schema: v.pipe(v.string(), v.ipv6()),
      sampleArb: fc.constantFrom("::1", "2001:db8::1", "127.0.0.1", "::1\n", "bad"),
    },
    {
      description: "v.pipe(v.string(), v.isoDate())",
      schema: v.pipe(v.string(), v.isoDate()),
      sampleArb: fc.constantFrom("2026-01-01", "2026-02-30", "2026-13-01", "bad"),
    },
    {
      description: "v.pipe(v.string(), v.isoTimestamp())",
      schema: v.pipe(v.string(), v.isoTimestamp()),
      sampleArb: fc.constantFrom("2026-01-01T00:00:00Z", "2026-01-01T00:00:00.123Z", "2026-01-01", "bad"),
    },
    {
      description: "v.pipe(v.string(), v.base64())",
      schema: v.pipe(v.string(), v.base64()),
      sampleArb: fc.constantFrom("dGVzdA==", "YWJj", "abc", "dGVz\ndA==", "not base64!", ""),
    },
    {
      description: "v.pipe(v.string(), v.hexadecimal())",
      schema: v.pipe(v.string(), v.hexadecimal()),
      sampleArb: fc.constantFrom("deadbeef", "0xdeadbeef", "0123456789abcdef", "xyz", ""),
    },
    {
      description: "v.pipe(v.string(), v.digits())",
      schema: v.pipe(v.string(), v.digits()),
      sampleArb: fc.constantFrom("012345", "42", "-1", "12.3", "", "abc"),
    },
    {
      description: "v.pipe(v.string(), v.slug())",
      schema: v.pipe(v.string(), v.slug()),
      sampleArb: fc.constantFrom("hello-world", "a_b", "Hello", "-bad-", ""),
    },
    {
      description: "v.pipe(v.string(), v.ulid())",
      schema: v.pipe(v.string(), v.ulid()),
      sampleArb: fc.constantFrom("01ARZ3NDEKTSV4RRFFQ69G5FAV", "not-ulid", ""),
    },
    {
      description: 'v.pipe(v.string(), v.value("exact"))',
      schema: v.pipe(v.string(), v.value("exact")),
      sampleArb: fc.constantFrom("exact", "exact ", "exac", "EXACT", ""),
    },
    {
      description: "v.pipe(v.string(), v.minLength(2), v.maxLength(4)) utf16 emoji",
      schema: v.pipe(v.string(), v.minLength(2), v.maxLength(4)),
      sampleArb: fc.constantFrom("a", "ab", "🚀", "🚀🚀", "a🚀b", "🚀🚀🚀", "\ud800\ud800"),
    },
    {
      description: "v.pipe(v.string(), v.length(2)) utf16 emoji",
      schema: v.pipe(v.string(), v.length(2)),
      sampleArb: fc.constantFrom("a", "ab", "abc", "🚀", "🚀🚀", "a🚀"),
    },
    {
      description: "v.pipe(v.string(), v.nonEmpty()) emoji",
      schema: v.pipe(v.string(), v.nonEmpty()),
      sampleArb: fc.constantFrom("", "a", "🚀", "\ud800", " "),
    },
  );

  return fc.oneof({ weight: 3, arbitrary: plainString }, { weight: 1, arbitrary: formattedString });
}

function makeValibotNumberSchemaArb(): fc.Arbitrary<ValibotSchemaCase> {
  return fc
    .record({
      fmt: fc.constantFrom<"none" | "finite" | "integer" | "safeInteger">("none", "finite", "integer", "safeInteger"),
      min: fc.option(fc.tuple(fc.constantFrom(-100, -1, 0, 1, 10), fc.boolean()), { nil: undefined }),
      max: fc.option(fc.tuple(fc.constantFrom(-1, 0, 10, 100, 1000), fc.boolean()), { nil: undefined }),
      step: fc.option(fc.constantFrom(1, 2, 0.25, 0.1, 5), { nil: undefined }),
      exactVal: fc.option(fc.constantFrom(0, 5, -1), { nil: undefined }),
    })
    .map((cfg): ValibotSchemaCase => {
      const actions: Array<v.PipeItem<number, number, v.BaseIssue<unknown>>> = [];
      const parts: string[] = ["v.number()"];

      if (cfg.fmt === "finite") {
        actions.push(v.finite());
        parts.push("v.finite()");
      } else if (cfg.fmt === "integer") {
        actions.push(v.integer());
        parts.push("v.integer()");
      } else if (cfg.fmt === "safeInteger") {
        actions.push(v.safeInteger());
        parts.push("v.safeInteger()");
      }
      if (cfg.exactVal !== undefined && cfg.min === undefined && cfg.max === undefined) {
        actions.push(v.value(cfg.exactVal));
        parts.push(`v.value(${cfg.exactVal})`);
      } else {
        if (cfg.min !== undefined) {
          const [val, inc] = cfg.min;
          actions.push(inc ? v.minValue(val) : v.gtValue(val));
          parts.push(inc ? `v.minValue(${val})` : `v.gtValue(${val})`);
        }
        if (cfg.max !== undefined) {
          const [val, inc] = cfg.max;
          actions.push(inc ? v.maxValue(val) : v.ltValue(val));
          parts.push(inc ? `v.maxValue(${val})` : `v.ltValue(${val})`);
        }
      }
      if (cfg.step !== undefined) {
        actions.push(v.multipleOf(cfg.step));
        parts.push(`v.multipleOf(${cfg.step})`);
      }

      const schema: AnyValibotSchema =
        actions.length === 0 ? v.number() : v.pipe(v.number(), ...actions);
      return {
        description: actions.length === 0 ? "v.number()" : `v.pipe(${parts.join(", ")})`,
        schema,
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
            5,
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

function makeValibotBigIntSchemaArb(): fc.Arbitrary<ValibotSchemaCase> {
  return fc
    .record({
      min: fc.option(fc.tuple(fc.constantFrom(-10n, 0n, 5n), fc.boolean()), { nil: undefined }),
      max: fc.option(fc.tuple(fc.constantFrom(0n, 10n, 100n), fc.boolean()), { nil: undefined }),
      step: fc.option(fc.constantFrom(2n, 5n), { nil: undefined }),
    })
    .map((cfg): ValibotSchemaCase => {
      const actions: Array<v.PipeItem<bigint, bigint, v.BaseIssue<unknown>>> = [];
      const parts: string[] = ["v.bigint()"];
      if (cfg.min !== undefined) {
        const [val, inc] = cfg.min;
        actions.push(inc ? v.minValue(val) : v.gtValue(val));
        parts.push(inc ? `v.minValue(${val}n)` : `v.gtValue(${val}n)`);
      }
      if (cfg.max !== undefined) {
        const [val, inc] = cfg.max;
        actions.push(inc ? v.maxValue(val) : v.ltValue(val));
        parts.push(inc ? `v.maxValue(${val}n)` : `v.ltValue(${val}n)`);
      }
      if (cfg.step !== undefined) {
        actions.push(v.multipleOf(cfg.step));
        parts.push(`v.multipleOf(${cfg.step}n)`);
      }
      const schema: AnyValibotSchema =
        actions.length === 0 ? v.bigint() : v.pipe(v.bigint(), ...actions);
      return {
        description: actions.length === 0 ? "v.bigint()" : `v.pipe(${parts.join(", ")})`,
        schema,
        sampleArb: fc.constantFrom(-10n, -1n, 0n, 2n, 5n, 10n, 100n, 0, "42", null, undefined),
      };
    });
}

function makeValibotDateSchemaArb(): fc.Arbitrary<ValibotSchemaCase> {
  return fc
    .record({
      hasMin: fc.boolean(),
      hasMax: fc.boolean(),
      exclusive: fc.boolean(),
    })
    .map((cfg): ValibotSchemaCase => {
      const actions: Array<v.PipeItem<Date, Date, v.BaseIssue<unknown>>> = [];
      const parts: string[] = ["v.date()"];
      if (cfg.hasMin) {
        const d = new Date("2020-01-01T00:00:00Z");
        actions.push(cfg.exclusive ? v.gtValue(d) : v.minValue(d));
        parts.push(cfg.exclusive ? "v.gtValue(2020)" : "v.minValue(2020)");
      }
      if (cfg.hasMax) {
        const d = new Date("2030-01-01T00:00:00Z");
        actions.push(cfg.exclusive ? v.ltValue(d) : v.maxValue(d));
        parts.push(cfg.exclusive ? "v.ltValue(2030)" : "v.maxValue(2030)");
      }
      const schema: AnyValibotSchema =
        actions.length === 0 ? v.date() : v.pipe(v.date(), ...actions);
      return {
        description: actions.length === 0 ? "v.date()" : `v.pipe(${parts.join(", ")})`,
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

function makeValibotLiteralOrEnumSchemaArb(): fc.Arbitrary<ValibotSchemaCase> {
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

  const singleLit = fc.constantFrom(...litPool).map((val): ValibotSchemaCase => ({
    description: `v.literal(${typeof val === "bigint" ? `${val}n` : JSON.stringify(val)})`,
    schema: v.literal(val),
    sampleArb: fc.constantFrom(val, "other", 0, -0, 1, true, false, null, undefined, 0n, Number.NaN),
  }));

  const picklistArb = fc
    .uniqueArray(fc.constantFrom("a", "b", "c", "d", "e", "f", "g", "h", "", 'x"y', "line\nbreak", "🚀"), {
      minLength: 1,
      maxLength: 8,
    })
    .map((vals): ValibotSchemaCase => ({
      description: `v.picklist(${JSON.stringify(vals)})`,
      schema: v.picklist(vals),
      sampleArb: fc.constantFrom(...vals, "nope", 0, null, undefined),
    }));

  const enumArb = fc.constant<ValibotSchemaCase>({
    description: "v.enum(SampleNumericEnum)",
    schema: v.enum(SampleNumericEnum),
    sampleArb: fc.constantFrom(0, 1, 2, "0", "1", "A", "B", null, undefined),
  });

  return fc.oneof(singleLit, picklistArb, enumArb);
}

function makeValibotSimplePrimitiveSchemaArb(): fc.Arbitrary<ValibotSchemaCase> {
  return fc.constantFrom<ValibotSchemaCase>(
    { description: "v.boolean()", schema: v.boolean(), sampleArb: fc.constantFrom(true, false, 0, 1, "true", null, undefined) },
    { description: "v.null()", schema: v.null(), sampleArb: fc.constantFrom(null, undefined, 0, false, "") },
    { description: "v.undefined()", schema: v.undefined(), sampleArb: fc.constantFrom(undefined, null, 0, "") },
    { description: "v.void()", schema: v.void(), sampleArb: fc.constantFrom(undefined, null, 0, "") },
    { description: "v.nan()", schema: v.nan(), sampleArb: fc.constantFrom(Number.NaN, 0, "NaN", null, undefined) },
    { description: "v.any()", schema: v.any(), sampleArb: fc.constantFrom("a", 1, null, undefined, { x: 1 }, [1]) },
    { description: "v.unknown()", schema: v.unknown(), sampleArb: fc.constantFrom("a", 1, null, undefined, { x: 1 }, [1]) },
    { description: "v.never()", schema: v.never(), sampleArb: fc.constantFrom(null, undefined, 0, "", {}) },
  );
}

export function makeValibotLeafSchemaArb(): fc.Arbitrary<ValibotSchemaCase> {
  return fc.oneof(
    { weight: 3, arbitrary: makeValibotStringSchemaArb() },
    { weight: 3, arbitrary: makeValibotNumberSchemaArb() },
    { weight: 2, arbitrary: makeValibotBigIntSchemaArb() },
    { weight: 2, arbitrary: makeValibotDateSchemaArb() },
    { weight: 3, arbitrary: makeValibotLiteralOrEnumSchemaArb() },
    { weight: 2, arbitrary: makeValibotSimplePrimitiveSchemaArb() },
  );
}

function makeValibotObjectSampleArb(
  entries: ReadonlyArray<readonly [string, ValibotSchemaCase]>,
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

export function makeRandomValibotSchemaArb(maxDepth = 2, insideSet = false): fc.Arbitrary<ValibotSchemaCase> {
  if (maxDepth <= 0) {
    return makeValibotLeafSchemaArb();
  }

  const childArb = makeRandomValibotSchemaArb(maxDepth - 1, insideSet);
  const setChildArb = makeRandomValibotSchemaArb(maxDepth - 1, true);

  // 1. Objects (strip / strict / loose / withRest) across small & >6 key counts
  const objectArb: fc.Arbitrary<ValibotSchemaCase> = fc
    .record({
      mode: fc.constantFrom<"strip" | "strict" | "loose" | "rest">("strip", "strict", "loose", "rest"),
      keyCountTier: fc.constantFrom<"small" | "boundary6" | "large7" | "large10">(
        "small",
        "small",
        "boundary6",
        "large7",
        "large10",
      ),
      smallKeys: fc.uniqueArray(fc.constantFrom(...WEIRD_KEYS), { minLength: 0, maxLength: 4 }),
      largeKeys: fc.uniqueArray(fc.constantFrom(...WEIRD_KEYS), { minLength: 6, maxLength: 10 }),
      restChild: childArb,
      readonly: fc.boolean(),
    })
    .chain(({ mode, keyCountTier, smallKeys, largeKeys, restChild, readonly }) => {
      const keys =
        keyCountTier === "small"
          ? smallKeys
          : keyCountTier === "boundary6"
            ? largeKeys.slice(0, 6)
            : keyCountTier === "large7"
              ? largeKeys.slice(0, 7)
              : largeKeys.slice(0, 10);
      const propChildArb = keys.length > 4 ? makeValibotLeafSchemaArb() : childArb;
      return fc
        .tuple(...keys.map(() => propChildArb))
        .map((propCases): ValibotSchemaCase => {
          const shape: Record<string, AnyValibotSchema> = {};
          const entries: Array<readonly [string, ValibotSchemaCase]> = [];
          for (let i = 0; i < keys.length; i++) {
            const k = keys[i];
            const pc = propCases[i];
            if (k === undefined || !pc) continue;
            Object.defineProperty(shape, k, {
              value: pc.schema,
              enumerable: true,
              configurable: true,
              writable: true,
            });
            entries.push([k, pc]);
          }

          let schema: AnyValibotSchema;
          let modeName: string;
          if (mode === "strict") {
            schema = v.strictObject(shape);
            modeName = "v.strictObject";
          } else if (mode === "loose") {
            schema = v.looseObject(shape);
            modeName = "v.looseObject";
          } else if (mode === "rest") {
            schema = v.objectWithRest(shape, restChild.schema);
            modeName = `v.objectWithRest(..., ${restChild.description})`;
          } else {
            schema = v.object(shape);
            modeName = "v.object";
          }

          if (readonly) {
            schema = v.pipe(schema, v.readonly());
          }

          const shapeDesc = entries.map(([k, c]) => `${JSON.stringify(k)}: ${c.description}`).join(", ");
          return {
            description: `${readonly ? "v.pipe(" : ""}${modeName}({ ${shapeDesc} })${readonly ? ", v.readonly())" : ""}`,
            schema,
            sampleArb: fc.oneof(
              makeValibotObjectSampleArb(entries, mode === "rest" ? restChild.sampleArb : undefined),
              fc.constant({}),
              fc.constant([]),
              fc.constant(new Date()),
              fc.constant(null),
            ),
          };
        });
    });

  // 2. Arrays with length checks
  const arrayArb: fc.Arbitrary<ValibotSchemaCase> = fc
    .record({
      el: childArb,
      min: fc.option(fc.integer({ min: 0, max: 2 }), { nil: undefined }),
      max: fc.option(fc.integer({ min: 1, max: 4 }), { nil: undefined }),
      exact: fc.option(fc.integer({ min: 0, max: 3 }), { nil: undefined }),
      readonly: fc.boolean(),
    })
    .map(({ el, min, max, exact, readonly }): ValibotSchemaCase => {
      const actions: Array<v.PipeItem<unknown[], unknown[], v.BaseIssue<unknown>>> = [];
      const parts: string[] = [`v.array(${el.description})`];
      if (min !== undefined) {
        actions.push(v.minLength(min));
        parts.push(`v.minLength(${min})`);
      }
      if (max !== undefined) {
        actions.push(v.maxLength(max));
        parts.push(`v.maxLength(${max})`);
      }
      if (exact !== undefined && min === undefined && max === undefined) {
        actions.push(v.length(exact));
        parts.push(`v.length(${exact})`);
      }
      const baseSchema: AnyValibotSchema =
        actions.length === 0 ? v.array(el.schema) : v.pipe(v.array(el.schema), ...actions);
      const schema: AnyValibotSchema = readonly ? v.pipe(baseSchema, v.readonly()) : baseSchema;
      if (readonly) parts.push("v.readonly()");
      return {
        description: actions.length === 0 ? `v.array(${el.description})` : `v.pipe(${parts.join(", ")})`,
        schema,
        sampleArb: fc.oneof(
          fc.array(el.sampleArb, { maxLength: 5 }),
          fc.array(el.sampleArb, { minLength: 1, maxLength: 3 }).map(makeSparseArray),
          fc.constant({}),
        ),
      };
    });

  // 3. Tuples & TupleWithRest
  const tupleArb: fc.Arbitrary<ValibotSchemaCase> = fc
    .record({
      items: fc.array(childArb, { minLength: 0, maxLength: 3 }),
      rest: fc.option(childArb, { nil: undefined }),
    })
    .map(({ items, rest }): ValibotSchemaCase => {
      const itemSchemas = items.map((c) => c.schema);
      const schema: AnyValibotSchema = rest
        ? v.tupleWithRest(itemSchemas, rest.schema)
        : v.tuple(itemSchemas);
      const desc = rest
        ? `v.tupleWithRest([${items.map((c) => c.description).join(", ")}], ${rest.description})`
        : `v.tuple([${items.map((c) => c.description).join(", ")}])`;
      const emptyTuple: unknown[] = [];
      const fixedArb = items.length === 0 ? fc.constant(emptyTuple) : fc.tuple(...items.map((c) => c.sampleArb));
      const withRestArb = rest
        ? fc.tuple(fixedArb, fc.array(rest.sampleArb, { maxLength: 3 })).map(([a, b]) => [...a, ...b])
        : fixedArb;
      return {
        description: desc,
        schema,
        sampleArb: fc.oneof(withRestArb, fc.array(fc.anything(), { maxLength: 4 }), fc.constant({})),
      };
    });

  // 4. Records (blocked proto keys, key transforms, picklist/enum/string keys)
  const recordArb: fc.Arbitrary<ValibotSchemaCase> = fc
    .record({
      keyKind: fc.constantFrom<"string" | "stringMin" | "stringTrim" | "picklist" | "strEnum">(
        "string",
        "stringMin",
        "stringTrim",
        "picklist",
        "strEnum",
      ),
      val: childArb,
    })
    .map(({ keyKind, val }): ValibotSchemaCase => {
      let keySchema: v.BaseSchema<string, string | number, v.BaseIssue<unknown>>;
      let keyDesc: string;
      let keyArb: fc.Arbitrary<string>;
      switch (keyKind) {
        case "stringMin":
          keySchema = v.pipe(v.string(), v.minLength(1));
          keyDesc = "v.pipe(v.string(), v.minLength(1))";
          keyArb = fc.constantFrom("a", "b", "", "x.y", "__proto__", "constructor", "prototype");
          break;
        case "stringTrim":
          keySchema = v.pipe(v.string(), v.trim(), v.toLowerCase());
          keyDesc = "v.pipe(v.string(), v.trim(), v.toLowerCase())";
          keyArb = fc.constantFrom("a", " B ", "C", " constructor ", " __proto__ ", "");
          break;
        case "picklist":
          keySchema = v.picklist(["a", "b", "c"]);
          keyDesc = 'v.picklist(["a", "b", "c"])';
          keyArb = fc.constantFrom("a", "b", "c", "d", "constructor");
          break;
        case "strEnum":
          keySchema = v.enum(SampleStringEnum);
          keyDesc = "v.enum(SampleStringEnum)";
          keyArb = fc.constantFrom("alpha", "beta", "gamma", "constructor");
          break;
        default:
          keySchema = v.string();
          keyDesc = "v.string()";
          keyArb = fc.constantFrom("a", "b", "", "__proto__", "constructor", "prototype", "toString");
          break;
      }
      const schema: AnyValibotSchema = v.record(keySchema, val.schema);
      return {
        description: `v.record(${keyDesc}, ${val.description})`,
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
  const setArb: fc.Arbitrary<ValibotSchemaCase> = fc
    .record({
      val: setChildArb,
      min: fc.option(fc.integer({ min: 0, max: 2 }), { nil: undefined }),
      max: fc.option(fc.integer({ min: 1, max: 4 }), { nil: undefined }),
    })
    .map(({ val, min, max }): ValibotSchemaCase => {
      const actions: Array<v.PipeItem<Set<unknown>, Set<unknown>, v.BaseIssue<unknown>>> = [];
      const parts: string[] = [`v.set(${val.description})`];
      if (min !== undefined) {
        actions.push(v.minSize(min));
        parts.push(`v.minSize(${min})`);
      }
      if (max !== undefined) {
        actions.push(v.maxSize(max));
        parts.push(`v.maxSize(${max})`);
      }
      const schema: AnyValibotSchema =
        actions.length === 0 ? v.set(val.schema) : v.pipe(v.set(val.schema), ...actions);
      return {
        description: actions.length === 0 ? `v.set(${val.description})` : `v.pipe(${parts.join(", ")})`,
        schema,
        sampleArb: fc.oneof(
          fc.array(val.sampleArb, { maxLength: 4 }).map((arr) => new Set(arr)),
          fc.constant([]),
        ),
      };
    });

  const mapArb: fc.Arbitrary<ValibotSchemaCase> = fc
    .record({
      k: makeValibotLeafSchemaArb(),
      vChild: childArb,
      min: fc.option(fc.integer({ min: 0, max: 2 }), { nil: undefined }),
      max: fc.option(fc.integer({ min: 1, max: 4 }), { nil: undefined }),
    })
    .map(({ k, vChild, min, max }): ValibotSchemaCase => {
      const actions: Array<v.PipeItem<Map<unknown, unknown>, Map<unknown, unknown>, v.BaseIssue<unknown>>> = [];
      const parts: string[] = [`v.map(${k.description}, ${vChild.description})`];
      if (min !== undefined) {
        actions.push(v.minSize(min));
        parts.push(`v.minSize(${min})`);
      }
      if (max !== undefined) {
        actions.push(v.maxSize(max));
        parts.push(`v.maxSize(${max})`);
      }
      const schema: AnyValibotSchema =
        actions.length === 0 ? v.map(k.schema, vChild.schema) : v.pipe(v.map(k.schema, vChild.schema), ...actions);
      return {
        description: actions.length === 0 ? `v.map(${k.description}, ${vChild.description})` : `v.pipe(${parts.join(", ")})`,
        schema,
        sampleArb: fc.oneof(
          fc.array(fc.tuple(k.sampleArb, vChild.sampleArb), { maxLength: 4 }).map((e) => new Map(e)),
          fc.constant({}),
        ),
      };
    });

  // 6. Wrappers: optional, optional+default, exactOptional, undefinedable, undefinedable+default,
  //    nullable, nullish, nonOptional, fallback, readonly
  const wrapperArb: fc.Arbitrary<ValibotSchemaCase> = fc
    .record({
      inner: childArb,
      wrap: fc.constantFrom<
        | "optional"
        | "optionalDefaultStr"
        | "optionalDefaultObj"
        | "exactOptional"
        | "undefinedable"
        | "undefinedableDefault"
        | "nullable"
        | "nullish"
        | "nonOptional"
        | "fallbackPrim"
        | "fallbackObj"
        | "readonly"
      >(
        "optional",
        "optionalDefaultStr",
        "optionalDefaultObj",
        "exactOptional",
        "undefinedable",
        "undefinedableDefault",
        "nullable",
        "nullish",
        "nonOptional",
        "fallbackPrim",
        "fallbackObj",
        "readonly",
      ),
    })
    .map(({ inner, wrap }): ValibotSchemaCase => {
      switch (wrap) {
        case "optional":
          return {
            description: `v.optional(${inner.description})`,
            schema: v.optional(inner.schema),
            sampleArb: fc.oneof(inner.sampleArb, fc.constant(undefined)),
          };
        case "optionalDefaultStr":
          return {
            description: `v.optional(v.pipe(v.string(), v.trim()), "  hi  ")`,
            schema: v.optional(v.pipe(v.string(), v.trim()), "  hi  "),
            sampleArb: fc.oneof(fc.string({ maxLength: 10 }), fc.constant(undefined), fc.integer()),
            hasDefault: true,
          };
        case "optionalDefaultObj":
          return {
            description: `v.optional(v.object({ x: v.number(), arr: v.optional(v.array(v.string()), []) }), { x: 1, arr: ["a"] })`,
            schema: v.optional(
              v.object({ x: v.number(), arr: v.optional(v.array(v.string()), []) }),
              { x: 1, arr: ["a"] },
            ),
            sampleArb: fc.oneof(
              fc.constant(undefined),
              fc.constant({ x: 2 }),
              fc.constant({ x: 2, arr: ["b"] }),
              fc.constant({ x: "bad" }),
            ),
            hasDefault: true,
          };
        case "exactOptional":
          return {
            description: `v.exactOptional(${inner.description})`,
            schema: v.exactOptional(inner.schema),
            sampleArb: fc.oneof(inner.sampleArb, fc.constant(undefined)),
          };
        case "undefinedable":
          return {
            description: `v.undefinedable(${inner.description})`,
            schema: v.undefinedable(inner.schema),
            sampleArb: fc.oneof(inner.sampleArb, fc.constant(undefined)),
          };
        case "undefinedableDefault":
          return {
            description: `v.undefinedable(v.pipe(v.string(), v.trim()), "  def  ")`,
            schema: v.undefinedable(v.pipe(v.string(), v.trim()), "  def  "),
            sampleArb: fc.oneof(fc.string({ maxLength: 10 }), fc.constant(undefined), fc.integer()),
            hasDefault: true,
          };
        case "nullable":
          return {
            description: `v.nullable(${inner.description})`,
            schema: v.nullable(inner.schema),
            sampleArb: fc.oneof(inner.sampleArb, fc.constant(null)),
          };
        case "nullish":
          return {
            description: `v.nullish(${inner.description})`,
            schema: v.nullish(inner.schema),
            sampleArb: fc.oneof(inner.sampleArb, fc.constant(null), fc.constant(undefined)),
          };
        case "nonOptional":
          return {
            description: `v.nonOptional(v.optional(${inner.description}))`,
            schema: v.nonOptional(v.optional(inner.schema)),
            sampleArb: fc.oneof(inner.sampleArb, fc.constant(undefined)),
          };
        case "fallbackPrim":
          return {
            description: `v.fallback(${inner.description}, "fb")`,
            schema: v.fallback(inner.schema, "fb"),
            sampleArb: fc.oneof(inner.sampleArb, fc.constant(undefined), fc.constant("bad"), fc.constant(123)),
          };
        case "fallbackObj":
          if (insideSet) {
            return {
              description: `v.fallback(${inner.description}, 42)`,
              schema: v.fallback(inner.schema, 42),
              sampleArb: fc.oneof(inner.sampleArb, fc.constant(undefined), fc.constant("bad")),
            };
          }
          return {
            description: `v.fallback(${inner.description}, { fallback: [1, 2] })`,
            schema: v.fallback(inner.schema, { fallback: [1, 2] }),
            sampleArb: fc.oneof(inner.sampleArb, fc.constant(undefined), fc.constant("bad")),
          };
        case "readonly":
          return {
            description: `v.pipe(${inner.description}, v.readonly())`,
            schema: v.pipe(inner.schema, v.readonly()),
            sampleArb: inner.sampleArb,
          };
      }
    });

  // 7. Variant (including nested variants) & Union
  const unionArb: fc.Arbitrary<ValibotSchemaCase> = fc
    .record({
      kind: fc.constantFrom<"variant" | "nestedVariant" | "union">("variant", "nestedVariant", "union"),
      discKey: fc.constantFrom("type", "kind", "a.b"),
      strictBranches: fc.boolean(),
      aVal: childArb,
      bVal: childArb,
    })
    .map(({ kind, discKey, strictBranches, aVal, bVal }): ValibotSchemaCase => {
      if (kind === "variant" || kind === "nestedVariant") {
        const buildVariant = (): AnyValibotSchema => {
          if (discKey === "type") {
            const bA = strictBranches
              ? v.strictObject({ type: v.literal("alpha"), payload: aVal.schema })
              : v.object({ type: v.literal("alpha"), payload: aVal.schema });
            const bB = strictBranches
              ? v.strictObject({ type: v.literal("beta"), payload: bVal.schema })
              : v.object({ type: v.literal("beta"), payload: bVal.schema });
            if (kind === "variant") return v.variant("type", [bA, bB]);
            const bG = strictBranches
              ? v.strictObject({ type: v.literal("gamma"), payload: v.boolean() })
              : v.object({ type: v.literal("gamma"), payload: v.boolean() });
            return v.variant("type", [v.variant("type", [bA, bB]), bG]);
          }
          if (discKey === "kind") {
            const bA = strictBranches
              ? v.strictObject({ kind: v.literal("alpha"), payload: aVal.schema })
              : v.object({ kind: v.literal("alpha"), payload: aVal.schema });
            const bB = strictBranches
              ? v.strictObject({ kind: v.literal("beta"), payload: bVal.schema })
              : v.object({ kind: v.literal("beta"), payload: bVal.schema });
            if (kind === "variant") return v.variant("kind", [bA, bB]);
            const bG = strictBranches
              ? v.strictObject({ kind: v.literal("gamma"), payload: v.boolean() })
              : v.object({ kind: v.literal("gamma"), payload: v.boolean() });
            return v.variant("kind", [v.variant("kind", [bA, bB]), bG]);
          }
          const bA = strictBranches
            ? v.strictObject({ "a.b": v.literal("alpha"), payload: aVal.schema })
            : v.object({ "a.b": v.literal("alpha"), payload: aVal.schema });
          const bB = strictBranches
            ? v.strictObject({ "a.b": v.literal("beta"), payload: bVal.schema })
            : v.object({ "a.b": v.literal("beta"), payload: bVal.schema });
          if (kind === "variant") return v.variant("a.b", [bA, bB]);
          const bG = strictBranches
            ? v.strictObject({ "a.b": v.literal("gamma"), payload: v.boolean() })
            : v.object({ "a.b": v.literal("gamma"), payload: v.boolean() });
          return v.variant("a.b", [v.variant("a.b", [bA, bB]), bG]);
        };
        const schema = buildVariant();
        if (kind === "variant") {
          return {
            description: `v.variant(${JSON.stringify(discKey)}, [${strictBranches ? "strict" : "strip"}])`,
            schema,
            sampleArb: fc.oneof(
              aVal.sampleArb.map((p) => ({ [discKey]: "alpha", payload: p })),
              bVal.sampleArb.map((p) => ({ [discKey]: "beta", payload: p })),
              fc.constant({ [discKey]: "gamma", payload: 1 }),
              fc.constant({ payload: 1 }),
              fc.constant(null),
            ),
          };
        }
        return {
          description: `v.variant(${JSON.stringify(discKey)}, [nested, gamma])`,
          schema,
          sampleArb: fc.oneof(
            aVal.sampleArb.map((p) => ({ [discKey]: "alpha", payload: p })),
            bVal.sampleArb.map((p) => ({ [discKey]: "beta", payload: p })),
            fc.boolean().map((p) => ({ [discKey]: "gamma", payload: p })),
            fc.constant({ [discKey]: "delta", payload: 1 }),
            fc.constant(null),
          ),
        };
      }
      const schema = v.union([aVal.schema, bVal.schema]);
      return {
        description: `v.union([${aVal.description}, ${bVal.description}])`,
        schema,
        sampleArb: fc.oneof(aVal.sampleArb, bVal.sampleArb, fc.constant(null), fc.constant(undefined)),
      };
    });

  // 8. Intersect
  const intersectArb: fc.Arbitrary<ValibotSchemaCase> = fc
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
    .map(({ leftVal, rightVal, mode }): ValibotSchemaCase => {
      if (mode === "prim") {
        const schema = v.intersect([
          v.pipe(v.number(), v.minValue(0)),
          v.pipe(v.number(), v.safeInteger()),
        ]);
        return {
          description: "v.intersect([num>=0, safeInt])",
          schema,
          sampleArb: fc.constantFrom(-1, 0, 1, 1.5, 42, Infinity, "1", null),
        };
      }
      if (mode === "strictStrict") {
        const schema = v.intersect([
          v.strictObject({ a: leftVal.schema }),
          v.strictObject({ b: rightVal.schema }),
        ]);
        return {
          description: `v.intersect([strict{a:${leftVal.description}}, strict{b:${rightVal.description}}])`,
          schema,
          sampleArb: fc
            .tuple(leftVal.sampleArb, rightVal.sampleArb, fc.boolean())
            .map(([a, b, extra]) => (extra ? { a, b, extra: 1 } : { a, b })),
        };
      }
      if (mode === "strictStrip") {
        const schema = v.intersect([
          v.strictObject({ a: leftVal.schema }),
          v.object({ b: rightVal.schema }),
        ]);
        return {
          description: `v.intersect([strict{a:${leftVal.description}}, strip{b:${rightVal.description}}])`,
          schema,
          sampleArb: fc
            .tuple(leftVal.sampleArb, rightVal.sampleArb, fc.boolean())
            .map(([a, b, extra]) => (extra ? { a, b, extra: 1 } : { a, b })),
        };
      }
      if (mode === "overlap") {
        const schema = v.intersect([
          v.object({ shared: v.number(), a: leftVal.schema }),
          v.object({ shared: v.pipe(v.number(), v.safeInteger()), b: rightVal.schema }),
        ]);
        return {
          description: "v.intersect([obj{shared:num,a}, obj{shared:safeInt,b}])",
          schema,
          sampleArb: fc
            .tuple(fc.constantFrom(1, 1.5, -2, "x"), leftVal.sampleArb, rightVal.sampleArb)
            .map(([shared, a, b]) => ({ shared, a, b })),
        };
      }
      const schema = v.intersect([
        v.object({ a: leftVal.schema }),
        v.object({ b: rightVal.schema }),
      ]);
      return {
        description: `v.intersect([obj{a:${leftVal.description}}, obj{b:${rightVal.description}}])`,
        schema,
        sampleArb: fc
          .tuple(leftVal.sampleArb, rightVal.sampleArb, fc.boolean())
          .map(([a, b, extra]) => (extra ? { a, b, extra: 1 } : { a, b })),
      };
    });

  // 9. Recursive v.lazy() tree
  const lazyArb: fc.Arbitrary<ValibotSchemaCase> = fc
    .record({
      strict: fc.boolean(),
      withDefault: fc.boolean(),
      withReadonly: fc.boolean(),
    })
    .map(({ strict, withDefault, withReadonly }): ValibotSchemaCase => {
      interface TreeNodeIn {
        readonly name: string;
        readonly children?: ReadonlyArray<TreeNodeIn>;
      }
      interface TreeNodeOut {
        readonly name: string;
        readonly children: ReadonlyArray<TreeNodeOut>;
      }
      const Tree: v.GenericSchema<TreeNodeIn, TreeNodeOut> = v.lazy(() => {
        const childrenSchema = withDefault
          ? v.optional(v.array(Tree), [])
          : v.array(Tree);
        const obj = strict
          ? v.strictObject({ name: v.string(), children: childrenSchema })
          : v.object({ name: v.string(), children: childrenSchema });
        return withReadonly ? v.pipe(obj, v.readonly()) : obj;
      });
      return {
        description: `v.lazy(Tree strict=${strict} default=${withDefault} readonly=${withReadonly})`,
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
    { weight: 2, arbitrary: makeValibotLeafSchemaArb() },
    { weight: 4, arbitrary: objectArb },
    { weight: 2, arbitrary: arrayArb },
    { weight: 2, arbitrary: tupleArb },
    { weight: 2, arbitrary: recordArb },
    { weight: 1, arbitrary: setArb },
    { weight: 1, arbitrary: mapArb },
    { weight: 3, arbitrary: wrapperArb },
    { weight: 2, arbitrary: unionArb },
    { weight: 2, arbitrary: intersectArb },
    { weight: 1, arbitrary: lazyArb },
  );
}

export async function verifyValibotSchemaCase(
  sc: ValibotSchemaCase,
  inputs: ReadonlyArray<unknown>,
): Promise<FuzzFailure | null> {
  let parser: Awaited<ReturnType<typeof buildCompiledValibotParser>>["parser"];
  let parserCode: string;
  let jsonParser: Awaited<ReturnType<typeof buildCompiledValibotJsonParser>>["parser"];
  let jsonCode: string;
  let stringify: Awaited<ReturnType<typeof buildCompiledValibotStringifier>>["stringify"];
  let stringifyCode: string;

  try {
    const p = await buildCompiledValibotParser(sc.schema);
    parser = p.parser;
    parserCode = p.code;
    const jp = await buildCompiledValibotJsonParser(sc.schema);
    jsonParser = jp.parser;
    jsonCode = jp.code;
    const st = await buildCompiledValibotStringifier(sc.schema);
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

  const badJsonRes = jsonParser.safeParse("{bad json");
  if (badJsonRes.ok) {
    return {
      schemaDesc: sc.description,
      phase: "json_parser",
      detail: "jsonParser accepted invalid JSON",
    };
  }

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
    const inputForValibot = cloneInput(rawInput);
    const inputForOpt = cloneInput(rawInput);
    const inputForIs = cloneInput(rawInput);
    const snap = captureFreezeSnapshot(inputForOpt);

    const expected = v.safeParse(sc.schema, inputForValibot);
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

    // 2. Accept/reject parity
    if (actual.ok !== expected.success) {
      return {
        schemaDesc: sc.description,
        phase: "accept_reject",
        detail: `actual.ok=${String(actual.ok)} vs valibot.success=${String(expected.success)}${!actual.ok ? ` (opt err: ${actual.path}: ${actual.message})` : ""}`,
        inputPreview: previewInput(rawInput),
      };
    }

    // 3. Type guard .is() parity
    const isRes = parser.is(inputForIs);
    if (isRes !== expected.success) {
      return {
        schemaDesc: sc.description,
        phase: "is_guard",
        detail: `parser.is()=${String(isRes)} vs valibot.success=${String(expected.success)}`,
        inputPreview: previewInput(rawInput),
      };
    }

    if (expected.success && actual.ok) {
      // 4. Deep output value + keys + frozen parity
      const diff = compareOutputs(actual.value, expected.output, "$", true);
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
      const jsonExpected = v.safeParse(sc.schema, JSON.parse(rawJson.json));
      const jsonActual = jsonParser.safeParse(rawJson.json);
      if (jsonActual.ok !== jsonExpected.success) {
        return {
          schemaDesc: sc.description,
          phase: "json_parser",
          detail: `jsonParser.ok=${String(jsonActual.ok)} vs valibot.success=${String(jsonExpected.success)}`,
          inputPreview: rawJson.json.slice(0, 200),
        };
      }
    }
  }

  return null;
}

export async function runValibotFuzzCampaign(options: {
  readonly schemaCount: number;
  readonly inputsPerSchema: number;
  readonly seed?: number;
  readonly maxDepth?: number;
  readonly stopOnFirst?: boolean;
}): Promise<FuzzFailure[]> {
  const seed = options.seed ?? 42;
  const maxDepth = options.maxDepth ?? 2;
  const schemaArb = makeRandomValibotSchemaArb(maxDepth);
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
    const failure = await verifyValibotSchemaCase(sc, combined);
    if (failure) {
      failures.push(failure);
      if (options.stopOnFirst) break;
    }
  }
  return failures;
}
