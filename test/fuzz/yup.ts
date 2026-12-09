/**
 * Aggressive randomized differential fuzzer for @turboschema/yup (Yup v1.7 frontend):
 *  - Arbitrary random Yup v1 schema generator (depth <= 3) covering string, number,
 *    boolean, date, mixed, oneOf/notOneOf, objects (loose/stripUnknown/noUnknown/exact/
 *    strict propagation/defaults/nested), arrays, tuples, and lazy recursion.
 *  - Strict differential oracle comparing WITHOUT turboschema (live `yup` validateSync,
 *    isValidSync, cast) vs WITH turboschema (compiled parser, cast, JSON parser,
 *    stringifier, input immutability, default freshness).
 *  - Real esbuild-bundled zero-code-change auto-mode differential oracle comparing
 *    bundle WITHOUT turboschemaEsbuild vs WITH turboschemaEsbuild (verifying identical
 *    results, 0 yup bytes, 0 eval/new Function, plus fail-fast & fallback parity for
 *    unsupported transforms like round/truncate/ensure/compact).
 */

import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import * as esbuild from "esbuild";
import fc from "fast-check";
import * as yup from "yup";
import { compileIRToCode } from "@turboschema/codegen";
import { turboschemaEsbuild } from "@turboschema/esbuild";
import { TurboSchemaCompileError } from "@turboschema/ir";
import type { CompiledJsonParser, CompiledParser } from "@turboschema/runtime";
import { compileYupToCode, extractYupCastIR, extractYupIR } from "@turboschema/yup/extractor";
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

const REPO_ROOT = resolve(import.meta.dir, "../..");
const RUNTIME_ENTRY = resolve(REPO_ROOT, "packages/turboschema-runtime/dist/index.js");
const RUNTIME_URL = pathToFileURL(RUNTIME_ENTRY).href;
const NODE_MODULES_DIR = resolve(REPO_ROOT, "node_modules");

let yupSeq = 0;

export type AnyYupSchema = yup.ISchema<unknown> & {
  validateSync(value: unknown, options?: yup.ValidateOptions): unknown;
  isValidSync(value: unknown, options?: yup.ValidateOptions): boolean;
  cast(value: unknown, options?: yup.CastOptions): unknown;
};

export interface YupSchemaCase {
  readonly description: string;
  readonly schema: AnyYupSchema;
  readonly sampleArb: fc.Arbitrary<unknown>;
  readonly hasDefault?: boolean;
}

async function loadYupModuleExport(code: string): Promise<unknown> {
  const hash = createHash("sha256").update(code).digest("hex").slice(0, 12);
  const file = join(tmpdir(), `yup-fuzz-${process.pid}-${++yupSeq}-${hash}.mjs`);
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

async function buildCompiledYupParser(
  schema: AnyYupSchema,
): Promise<{ parser: CompiledParser<unknown>; code: string }> {
  const { code } = compileYupToCode(schema, { target: "parser", runtimeSpecifier: RUNTIME_URL });
  const exported = await loadYupModuleExport(code);
  if (!isCompiledParserLike<unknown>(exported)) {
    throw new Error("emitted module default export is not a CompiledParser");
  }
  return { parser: exported, code };
}

async function buildCompiledYupCastParser(
  schema: AnyYupSchema,
): Promise<{ parser: CompiledParser<unknown>; code: string }> {
  const ir = extractYupCastIR(schema);
  const { code } = compileIRToCode(ir, { target: "parser", runtimeSpecifier: RUNTIME_URL });
  const exported = await loadYupModuleExport(code);
  if (!isCompiledParserLike<unknown>(exported)) {
    throw new Error("emitted cast module default export is not a CompiledParser");
  }
  return { parser: exported, code };
}

async function buildCompiledYupJsonParser(
  schema: AnyYupSchema,
): Promise<{ parser: CompiledJsonParser<unknown>; code: string }> {
  const { code } = compileYupToCode(schema, { target: "json", runtimeSpecifier: RUNTIME_URL });
  const exported = await loadYupModuleExport(code);
  if (!isCompiledJsonParserLike<unknown>(exported)) {
    throw new Error("emitted module default export is not a CompiledJsonParser");
  }
  return { parser: exported, code };
}

async function buildCompiledYupStringifier(
  schema: AnyYupSchema,
): Promise<{ stringify: (val: unknown) => string; code: string }> {
  const { code } = compileYupToCode(schema, { target: "stringify", runtimeSpecifier: RUNTIME_URL });
  const exported = await loadYupModuleExport(code);
  if (typeof exported !== "function") {
    throw new Error("emitted module default export is not a stringifier function");
  }
  return { stringify: (val: unknown) => String(Reflect.apply(exported, undefined, [val])), code };
}

function makeSparseArray(items: ReadonlyArray<unknown>): unknown[] {
  const arr = new Array<unknown>(items.length + 2);
  for (let i = 0; i < items.length; i++) {
    if (i % 2 === 0) arr[i] = items[i];
  }
  return arr;
}

type OptionalityMode =
  | "optional"
  | "required"
  | "defined"
  | "nullable"
  | "nullable_required"
  | "required_nullable"
  | "defined_nullable"
  | "nullable_nonNullable";

const optionalityArb = fc.constantFrom<OptionalityMode>(
  "optional",
  "required",
  "defined",
  "nullable",
  "nullable_required",
  "required_nullable",
  "defined_nullable",
  "nullable_nonNullable",
);

function applyOptionality(
  base: yup.AnySchema,
  opt: OptionalityMode,
  parts: string[],
): yup.AnySchema {
  let s: yup.AnySchema = base;
  switch (opt) {
    case "optional":
      break;
    case "required":
      s = s.required();
      parts.push(".required()");
      break;
    case "defined":
      s = s.defined();
      parts.push(".defined()");
      break;
    case "nullable":
      s = s.nullable();
      parts.push(".nullable()");
      break;
    case "nullable_required":
      s = s.nullable().required();
      parts.push(".nullable().required()");
      break;
    case "required_nullable":
      s = s.required().nullable();
      parts.push(".required().nullable()");
      break;
    case "defined_nullable":
      s = s.defined().nullable();
      parts.push(".defined().nullable()");
      break;
    case "nullable_nonNullable":
      s = s.nullable().nonNullable();
      parts.push(".nullable().nonNullable()");
      break;
  }
  return s;
}

function makeYupStringSchemaArb(): fc.Arbitrary<YupSchemaCase> {
  const plainString = fc
    .record({
      opt: optionalityArb,
      strict: fc.boolean(),
      strictFirst: fc.boolean(),
      min: fc.option(fc.integer({ min: 0, max: 5 }), { nil: undefined }),
      max: fc.option(fc.integer({ min: 2, max: 12 }), { nil: undefined }),
      exact: fc.option(fc.integer({ min: 0, max: 6 }), { nil: undefined }),
      trim: fc.boolean(),
      caseOp: fc.constantFrom<"none" | "lower" | "upper">("none", "lower", "upper"),
      transformsFirst: fc.boolean(),
      regex: fc.option(
        fc.tuple(
          fc.constantFrom(/^[a-z]+$/i, /a\/b/, /[/\\]/, /(?:)/, /^foo/, /foo.bar/s, /\p{L}+/u),
          fc.boolean(),
        ),
        { nil: undefined },
      ),
      defaultKind: fc.constantFrom<"none" | "valid" | "empty" | "untrimmed" | "null">(
        "none",
        "none",
        "none",
        "valid",
        "empty",
        "untrimmed",
        "null",
      ),
      listMode: fc.constantFrom<"none" | "oneOf" | "notOneOf">("none", "none", "none", "oneOf", "notOneOf"),
    })
    .map((cfg): YupSchemaCase => {
      let s: yup.StringSchema<string | null | undefined> = yup.string();
      const parts: string[] = ["yup.string()"];

      if (cfg.strict && cfg.strictFirst) {
        s = s.strict();
        parts.push(".strict()");
      }

      const addTransforms = () => {
        if (cfg.trim) {
          s = s.trim();
          parts.push(".trim()");
        }
        if (cfg.caseOp === "lower") {
          s = s.lowercase();
          parts.push(".lowercase()");
        } else if (cfg.caseOp === "upper") {
          s = s.uppercase();
          parts.push(".uppercase()");
        }
      };

      if (cfg.transformsFirst) addTransforms();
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
      if (cfg.regex !== undefined) {
        const [re, excl] = cfg.regex;
        s = excl ? s.matches(re, { excludeEmptyString: true }) : s.matches(re);
        parts.push(excl ? `.matches(${re.toString()}, { excludeEmptyString: true })` : `.matches(${re.toString()})`);
      }
      if (!cfg.transformsFirst) addTransforms();

      if (cfg.listMode === "oneOf") {
        s = s.oneOf(["alpha", "beta", "", "  alpha  ", "ALPHA"]);
        parts.push('.oneOf(["alpha", "beta", "", "  alpha  ", "ALPHA"])');
      } else if (cfg.listMode === "notOneOf") {
        s = s.notOneOf(["banned", "", null]);
        parts.push('.notOneOf(["banned", "", null])');
      }

      let out: yup.AnySchema = applyOptionality(s, cfg.opt, parts);

      let hasDefault = false;
      if (cfg.defaultKind === "valid") {
        out = out.default("alpha");
        parts.push('.default("alpha")');
        hasDefault = true;
      } else if (cfg.defaultKind === "empty") {
        out = out.default("");
        parts.push('.default("")');
        hasDefault = true;
      } else if (cfg.defaultKind === "untrimmed") {
        out = out.default("  ALPHA  ");
        parts.push('.default("  ALPHA  ")');
        hasDefault = true;
      } else if (cfg.defaultKind === "null") {
        out = out.default(null);
        parts.push(".default(null)");
        hasDefault = true;
      }

      if (cfg.strict && !cfg.strictFirst) {
        out = out.strict();
        parts.push(".strict()");
      }

      return {
        description: parts.join(""),
        schema: out,
        hasDefault,
        sampleArb: fc.oneof(
          fc.constantFrom(
            "alpha",
            "  alpha  ",
            "ALPHA",
            "beta",
            "banned",
            "foobar",
            "😀",
            "😀a",
            "",
            "   ",
            123,
            0,
            true,
            false,
            null,
            undefined,
            {},
            [],
          ),
          fc.string({ maxLength: 14 }),
          fc.constantFrom(...WEIRD_STRINGS),
        ),
      };
    });

  const formattedString = fc
    .record({
      fmt: fc.constantFrom<
        | "email"
        | "url"
        | "uuid"
        | "datetime_utc"
        | "datetime_offset"
        | "datetime_prec3"
        | "datetime_both"
      >(
        "email",
        "url",
        "uuid",
        "datetime_utc",
        "datetime_offset",
        "datetime_prec3",
        "datetime_both",
      ),
      opt: optionalityArb,
      strict: fc.boolean(),
      trim: fc.boolean(),
    })
    .map((cfg): YupSchemaCase => {
      let s: yup.StringSchema<string | null | undefined> = yup.string();
      const parts: string[] = ["yup.string()"];
      if (cfg.trim) {
        s = s.trim();
        parts.push(".trim()");
      }
      switch (cfg.fmt) {
        case "email":
          s = s.email();
          parts.push(".email()");
          break;
        case "url":
          s = s.url();
          parts.push(".url()");
          break;
        case "uuid":
          s = s.uuid();
          parts.push(".uuid()");
          break;
        case "datetime_utc":
          s = s.datetime();
          parts.push(".datetime()");
          break;
        case "datetime_offset":
          s = s.datetime({ allowOffset: true });
          parts.push(".datetime({ allowOffset: true })");
          break;
        case "datetime_prec3":
          s = s.datetime({ precision: 3 });
          parts.push(".datetime({ precision: 3 })");
          break;
        case "datetime_both":
          s = s.datetime({ allowOffset: true, precision: 3 });
          parts.push(".datetime({ allowOffset: true, precision: 3 })");
          break;
      }
      let out: yup.AnySchema = applyOptionality(s, cfg.opt, parts);
      if (cfg.strict) {
        out = out.strict();
        parts.push(".strict()");
      }
      return {
        description: parts.join(""),
        schema: out,
        sampleArb: fc.oneof(
          fc.constantFrom(
            "",
            "   ",
            "user@example.com",
            "  user@example.com  ",
            "bad@",
            "https://example.com/a?b=1#c",
            "http://localhost:8080/path",
            "not-a-url",
            "550e8400-e29b-41d4-a716-446655440000",
            "550E8400-E29B-41D4-A716-446655440000",
            "not-a-uuid",
            "2024-01-15T10:20:30Z",
            "2024-01-15T10:20:30.123Z",
            "2024-01-15T10:20:30.12Z",
            "2024-01-15T10:20:30+02:00",
            "2024-01-15T10:20:30.123+02:00",
            "2024-01-15T10:20:30.1234-05:00",
            "2024-01-15",
            null,
            undefined,
            123,
          ),
          fc.string({ maxLength: 30 }),
        ),
      };
    });

  return fc.oneof({ weight: 3, arbitrary: plainString }, { weight: 1, arbitrary: formattedString });
}

function makeYupNumberSchemaArb(): fc.Arbitrary<YupSchemaCase> {
  return fc
    .record({
      opt: optionalityArb,
      strict: fc.boolean(),
      integer: fc.boolean(),
      signMode: fc.constantFrom<"none" | "positive" | "negative">("none", "none", "positive", "negative"),
      min: fc.option(fc.tuple(fc.constantFrom(-100, -1, 0, 1, 10), fc.boolean()), { nil: undefined }),
      max: fc.option(fc.tuple(fc.constantFrom(-1, 0, 10, 100), fc.boolean()), { nil: undefined }),
      defaultKind: fc.constantFrom<"none" | "zero" | "pos" | "neg" | "float" | "null">(
        "none",
        "none",
        "none",
        "zero",
        "pos",
        "neg",
        "float",
        "null",
      ),
      listMode: fc.constantFrom<"none" | "oneOf" | "notOneOf">("none", "none", "none", "oneOf", "notOneOf"),
    })
    .map((cfg): YupSchemaCase => {
      let s: yup.NumberSchema<number | null | undefined> = yup.number();
      const parts: string[] = ["yup.number()"];

      if (cfg.integer) {
        s = s.integer();
        parts.push(".integer()");
      }
      if (cfg.signMode === "positive") {
        s = s.positive();
        parts.push(".positive()");
      } else if (cfg.signMode === "negative") {
        s = s.negative();
        parts.push(".negative()");
      }
      if (cfg.min !== undefined) {
        const [v, inc] = cfg.min;
        s = inc ? s.min(v) : s.moreThan(v);
        parts.push(inc ? `.min(${v})` : `.moreThan(${v})`);
      }
      if (cfg.max !== undefined) {
        const [v, inc] = cfg.max;
        s = inc ? s.max(v) : s.lessThan(v);
        parts.push(inc ? `.max(${v})` : `.lessThan(${v})`);
      }
      if (cfg.listMode === "oneOf") {
        s = s.oneOf([-1, 0, 1, 42]);
        parts.push(".oneOf([-1, 0, 1, 42])");
      } else if (cfg.listMode === "notOneOf") {
        s = s.notOneOf([0, 13, null]);
        parts.push(".notOneOf([0, 13, null])");
      }

      let out: yup.AnySchema = applyOptionality(s, cfg.opt, parts);

      let hasDefault = false;
      if (cfg.defaultKind === "zero") {
        out = out.default(0);
        parts.push(".default(0)");
        hasDefault = true;
      } else if (cfg.defaultKind === "pos") {
        out = out.default(5);
        parts.push(".default(5)");
        hasDefault = true;
      } else if (cfg.defaultKind === "neg") {
        out = out.default(-5);
        parts.push(".default(-5)");
        hasDefault = true;
      } else if (cfg.defaultKind === "float") {
        out = out.default(1.5);
        parts.push(".default(1.5)");
        hasDefault = true;
      } else if (cfg.defaultKind === "null") {
        out = out.default(null);
        parts.push(".default(null)");
        hasDefault = true;
      }

      if (cfg.strict) {
        out = out.strict();
        parts.push(".strict()");
      }

      return {
        description: parts.join(""),
        schema: out,
        hasDefault,
        sampleArb: fc.oneof(
          fc.integer({ min: -120, max: 120 }),
          fc.double({ min: -120, max: 120 }),
          fc.constantFrom(
            -0,
            0,
            1,
            -1,
            1.5,
            13,
            42,
            Number.NaN,
            Number.POSITIVE_INFINITY,
            Number.NEGATIVE_INFINITY,
            "0",
            "-0",
            " 42 ",
            " 1 2 ",
            "1.5",
            "1e2",
            "12px",
            "",
            "   ",
            "Infinity",
            "-Infinity",
            "NaN",
            true,
            false,
            null,
            undefined,
            [],
            [5],
            {},
          ),
        ),
      };
    });
}

function makeYupBooleanSchemaArb(): fc.Arbitrary<YupSchemaCase> {
  return fc
    .record({
      opt: optionalityArb,
      strict: fc.boolean(),
      exact: fc.constantFrom<"none" | "isTrue" | "isFalse">("none", "none", "isTrue", "isFalse"),
      defaultKind: fc.constantFrom<"none" | "true" | "false" | "null">("none", "none", "true", "false", "null"),
      listMode: fc.constantFrom<"none" | "oneOf" | "notOneOf">("none", "none", "oneOf", "notOneOf"),
    })
    .map((cfg): YupSchemaCase => {
      let out: yup.AnySchema = yup.boolean();
      const parts: string[] = ["yup.boolean()"];

      if (cfg.exact === "isTrue") {
        out = yup.boolean().isTrue();
        parts.push(".isTrue()");
      } else if (cfg.exact === "isFalse") {
        out = yup.boolean().isFalse();
        parts.push(".isFalse()");
      }

      if (cfg.listMode === "oneOf") {
        out = out.oneOf([true]);
        parts.push(".oneOf([true])");
      } else if (cfg.listMode === "notOneOf") {
        out = out.notOneOf([false, null]);
        parts.push(".notOneOf([false, null])");
      }

      out = applyOptionality(out, cfg.opt, parts);

      let hasDefault = false;
      if (cfg.defaultKind === "true") {
        out = out.default(true);
        parts.push(".default(true)");
        hasDefault = true;
      } else if (cfg.defaultKind === "false") {
        out = out.default(false);
        parts.push(".default(false)");
        hasDefault = true;
      } else if (cfg.defaultKind === "null") {
        out = out.default(null);
        parts.push(".default(null)");
        hasDefault = true;
      }

      if (cfg.strict) {
        out = out.strict();
        parts.push(".strict()");
      }

      return {
        description: parts.join(""),
        schema: out,
        hasDefault,
        sampleArb: fc.constantFrom(
          true,
          false,
          "true",
          "TRUE",
          "false",
          "FALSE",
          "1",
          "0",
          1,
          0,
          2,
          -1,
          "",
          " true ",
          "yes",
          null,
          undefined,
          {},
          [],
        ),
      };
    });
}

function makeYupDateSchemaArb(): fc.Arbitrary<YupSchemaCase> {
  return fc
    .record({
      opt: optionalityArb,
      strict: fc.boolean(),
      hasMin: fc.boolean(),
      minAsStr: fc.boolean(),
      hasMax: fc.boolean(),
      maxAsStr: fc.boolean(),
      defaultKind: fc.constantFrom<"none" | "valid" | "early" | "null">("none", "none", "valid", "early", "null"),
    })
    .map((cfg): YupSchemaCase => {
      let s: yup.DateSchema<Date | null | undefined> = yup.date();
      const parts: string[] = ["yup.date()"];

      if (cfg.hasMin) {
        s = cfg.minAsStr ? s.min("2020-01-01T00:00:00Z") : s.min(new Date("2020-01-01T00:00:00Z"));
        parts.push(cfg.minAsStr ? '.min("2020-01-01T00:00:00Z")' : ".min(new Date(2020))");
      }
      if (cfg.hasMax) {
        s = cfg.maxAsStr ? s.max("2030-01-01T00:00:00Z") : s.max(new Date("2030-01-01T00:00:00Z"));
        parts.push(cfg.maxAsStr ? '.max("2030-01-01T00:00:00Z")' : ".max(new Date(2030))");
      }

      let out: yup.AnySchema = applyOptionality(s, cfg.opt, parts);

      let hasDefault = false;
      if (cfg.defaultKind === "valid") {
        out = out.default(new Date("2025-06-15T12:00:00Z"));
        parts.push(".default(new Date(2025))");
        hasDefault = true;
      } else if (cfg.defaultKind === "early") {
        out = out.default(new Date("2018-01-01T00:00:00Z"));
        parts.push(".default(new Date(2018))");
        hasDefault = true;
      } else if (cfg.defaultKind === "null") {
        out = out.default(null);
        parts.push(".default(null)");
        hasDefault = true;
      }

      if (cfg.strict) {
        out = out.strict();
        parts.push(".strict()");
      }

      return {
        description: parts.join(""),
        schema: out,
        hasDefault,
        sampleArb: fc.constantFrom(
          new Date("2019-12-31T23:59:59Z"),
          new Date("2020-01-01T00:00:00Z"),
          new Date("2025-06-15T12:00:00Z"),
          new Date("2030-01-01T00:00:00Z"),
          new Date("2031-01-01T00:00:00Z"),
          new Date(Number.NaN),
          "2025-06-15T12:00:00Z",
          "2025-06-15T12:00:00.123+02:00",
          "2025-06-15T12:00:00.123456Z",
          "2025-06-15",
          "2025-06-15 12:30:00",
          "2019-01-01T00:00:00Z",
          "not-a-date",
          "",
          0,
          1700000000000,
          null,
          undefined,
          {},
        ),
      };
    });
}

function makeYupMixedSchemaArb(): fc.Arbitrary<YupSchemaCase> {
  return fc
    .record({
      opt: optionalityArb,
      strict: fc.boolean(),
      listMode: fc.constantFrom<"none" | "oneOf" | "notOneOf" | "oneOfWithNull">(
        "none",
        "oneOf",
        "notOneOf",
        "oneOfWithNull",
      ),
      defaultKind: fc.constantFrom<"none" | "str" | "num" | "null">("none", "none", "str", "num", "null"),
    })
    .map((cfg): YupSchemaCase => {
      let s: yup.MixedSchema<unknown> = yup.mixed();
      const parts: string[] = ["yup.mixed()"];

      if (cfg.listMode === "oneOf") {
        s = s.oneOf(["a", 1, true]);
        parts.push('.oneOf(["a", 1, true])');
      } else if (cfg.listMode === "oneOfWithNull") {
        s = s.oneOf(["a", null, undefined]);
        parts.push('.oneOf(["a", null, undefined])');
      } else if (cfg.listMode === "notOneOf") {
        s = s.notOneOf(["banned", 0, null, undefined]);
        parts.push('.notOneOf(["banned", 0, null, undefined])');
      }

      let out: yup.AnySchema = applyOptionality(s, cfg.opt, parts);

      let hasDefault = false;
      if (cfg.defaultKind === "str") {
        out = out.default("a");
        parts.push('.default("a")');
        hasDefault = true;
      } else if (cfg.defaultKind === "num") {
        out = out.default(1);
        parts.push(".default(1)");
        hasDefault = true;
      } else if (cfg.defaultKind === "null") {
        out = out.default(null);
        parts.push(".default(null)");
        hasDefault = true;
      }

      if (cfg.strict) {
        out = out.strict();
        parts.push(".strict()");
      }

      return {
        description: parts.join(""),
        schema: out,
        hasDefault,
        sampleArb: fc.constantFrom("a", "banned", 0, 1, -0, true, false, null, undefined, { k: 1 }, [1]),
      };
    });
}

export function makeYupLeafSchemaArb(): fc.Arbitrary<YupSchemaCase> {
  return fc.oneof(
    { weight: 3, arbitrary: makeYupStringSchemaArb() },
    { weight: 3, arbitrary: makeYupNumberSchemaArb() },
    { weight: 2, arbitrary: makeYupBooleanSchemaArb() },
    { weight: 2, arbitrary: makeYupDateSchemaArb() },
    { weight: 2, arbitrary: makeYupMixedSchemaArb() },
  );
}

function makeYupObjectSampleArb(
  entries: ReadonlyArray<readonly [string, YupSchemaCase]>,
): fc.Arbitrary<unknown> {
  return fc
    .record({
      presentMask: fc.array(fc.boolean(), { minLength: entries.length, maxLength: entries.length }),
      vals: fc.tuple(...entries.map(([, c]) => c.sampleArb)),
      addExtra: fc.boolean(),
      extraVal: fc.constantFrom("extra-str", 123, true, undefined, null),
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

export function makeRandomYupSchemaArb(maxDepth = 2): fc.Arbitrary<YupSchemaCase> {
  if (maxDepth <= 0) {
    return makeYupLeafSchemaArb();
  }

  const childArb = makeRandomYupSchemaArb(maxDepth - 1);

  // 1. Objects: loose / stripUnknown / noUnknown / noUnknown(false) / exact + strict propagation + defaults
  const objectArb: fc.Arbitrary<YupSchemaCase> = fc
    .record({
      mode: fc.constantFrom<"loose" | "stripUnknown" | "noUnknown" | "noUnknownFalse" | "exact">(
        "loose",
        "stripUnknown",
        "noUnknown",
        "noUnknownFalse",
        "exact",
      ),
      strict: fc.boolean(),
      strictBeforeMode: fc.boolean(),
      opt: optionalityArb,
      withExplicitDefault: fc.boolean(),
      keyCountTier: fc.constantFrom<"small" | "boundary6" | "large7" | "large10">(
        "small",
        "small",
        "boundary6",
        "large7",
        "large10",
      ),
      smallKeys: fc.uniqueArray(fc.constantFrom(...WEIRD_KEYS), { minLength: 0, maxLength: 4 }),
      largeKeys: fc.uniqueArray(fc.constantFrom(...WEIRD_KEYS), { minLength: 6, maxLength: 10 }),
    })
    .chain(({ mode, strict, strictBeforeMode, opt, withExplicitDefault, keyCountTier, smallKeys, largeKeys }) => {
      const keys =
        keyCountTier === "small"
          ? smallKeys
          : keyCountTier === "boundary6"
            ? largeKeys.slice(0, 6)
            : keyCountTier === "large7"
              ? largeKeys.slice(0, 7)
              : largeKeys.slice(0, 10);
      const propChildArb = keys.length > 4 ? makeYupLeafSchemaArb() : childArb;
      return fc.tuple(...keys.map(() => propChildArb)).map((propCases): YupSchemaCase => {
        const shape: Record<string, yup.AnySchema> = {};
        const entries: Array<readonly [string, YupSchemaCase]> = [];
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

        let s: yup.ObjectSchema<Record<string, unknown>> = yup.object(shape);
        const parts: string[] = [
          `yup.object({ ${entries.map(([k, c]) => `${JSON.stringify(k)}: ${c.description}`).join(", ")} })`,
        ];

        if (strict && strictBeforeMode) {
          s = s.strict();
          parts.push(".strict()");
        }
        if (mode === "stripUnknown") {
          s = s.stripUnknown();
          parts.push(".stripUnknown()");
        } else if (mode === "noUnknown") {
          s = s.noUnknown();
          parts.push(".noUnknown()");
        } else if (mode === "noUnknownFalse") {
          s = s.noUnknown(false);
          parts.push(".noUnknown(false)");
        } else if (mode === "exact") {
          s = s.exact();
          parts.push(".exact()");
        }

        let out: yup.AnySchema = applyOptionality(s, opt, parts);

        let hasDefault = !strict && entries.length > 0;
        if (withExplicitDefault) {
          out = out.default({});
          parts.push(".default({})");
          hasDefault = true;
        }

        if (strict && !strictBeforeMode) {
          out = out.strict();
          parts.push(".strict()");
        }

        return {
          description: parts.join(""),
          schema: out,
          hasDefault,
          sampleArb: fc.oneof(
            makeYupObjectSampleArb(entries),
            fc.constant({}),
            fc.constant([]),
            fc.constant(new Date()),
            fc.constant(null),
            fc.constant(undefined),
          ),
        };
      });
    });

  // 2. Arrays (typed & untyped, min/max/length, strict vs non-strict, defaults)
  const arrayArb: fc.Arbitrary<YupSchemaCase> = fc
    .record({
      untyped: fc.boolean(),
      el: childArb,
      min: fc.option(fc.integer({ min: 0, max: 2 }), { nil: undefined }),
      max: fc.option(fc.integer({ min: 1, max: 4 }), { nil: undefined }),
      exact: fc.option(fc.integer({ min: 0, max: 3 }), { nil: undefined }),
      opt: optionalityArb,
      strict: fc.boolean(),
      withDefault: fc.boolean(),
    })
    .map(({ untyped, el, min, max, exact, opt, strict, withDefault }): YupSchemaCase => {
      let s: yup.ArraySchema<unknown[] | undefined, yup.AnyObject> = untyped
        ? yup.array()
        : yup.array(el.schema);
      const parts: string[] = [untyped ? "yup.array()" : `yup.array(${el.description})`];

      if (min !== undefined) {
        s = s.min(min);
        parts.push(`.min(${min})`);
      }
      if (max !== undefined) {
        s = s.max(max);
        parts.push(`.max(${max})`);
      }
      if (exact !== undefined && min === undefined && max === undefined) {
        s = s.length(exact);
        parts.push(`.length(${exact})`);
      }

      let out: yup.AnySchema = applyOptionality(s, opt, parts);

      let hasDefault = false;
      if (withDefault) {
        out = out.default([]);
        parts.push(".default([])");
        hasDefault = true;
      }

      if (strict) {
        out = out.strict();
        parts.push(".strict()");
      }

      const itemArb = untyped ? fc.constantFrom("a", 1, true, null, undefined) : el.sampleArb;
      return {
        description: parts.join(""),
        schema: out,
        hasDefault,
        sampleArb: fc.oneof(
          fc.array(itemArb, { maxLength: 5 }),
          fc.array(itemArb, { minLength: 1, maxLength: 3 }).map(makeSparseArray),
          fc.constant([]),
          fc.constant({}),
          fc.constant(null),
          fc.constant(undefined),
        ),
      };
    });

  // 3. Tuples (exact length, optional/defaulted items, strict vs non-strict)
  const tupleArb: fc.Arbitrary<YupSchemaCase> = fc
    .record({
      items: fc.array(childArb, { minLength: 1, maxLength: 3 }),
      opt: optionalityArb,
      strict: fc.boolean(),
    })
    .map(({ items, opt, strict }): YupSchemaCase => {
      const first = items[0];
      if (!first) {
        throw new Error("tupleArb requires at least 1 item");
      }
      const tupleSchemas: [yup.ISchema<unknown>, ...yup.ISchema<unknown>[]] = [
        first.schema,
        ...items.slice(1).map((c) => c.schema),
      ];
      let s: yup.AnySchema = yup.tuple(tupleSchemas);
      const parts: string[] = [`yup.tuple([${items.map((c) => c.description).join(", ")}])`];

      s = applyOptionality(s, opt, parts);
      if (strict) {
        s = s.strict();
        parts.push(".strict()");
      }

      const exactArb = fc.tuple(...items.map((c) => c.sampleArb));
      const shortArb = items.length > 1 ? fc.tuple(...items.slice(0, -1).map((c) => c.sampleArb)) : fc.constant([]);
      const longArb = exactArb.map((arr) => [...arr, "extra"]);

      return {
        description: parts.join(""),
        schema: s,
        sampleArb: fc.oneof(
          exactArb,
          shortArb,
          longArb,
          fc.constant([]),
          fc.constant({}),
          fc.constant(null),
          fc.constant(undefined),
        ),
      };
    });

  // 4. Recursive yup.lazy() tree
  const lazyArb: fc.Arbitrary<YupSchemaCase> = fc
    .record({
      strict: fc.boolean(),
      exact: fc.boolean(),
      withDefaultChildren: fc.boolean(),
      nullableRoot: fc.boolean(),
      requiredRoot: fc.boolean(),
    })
    .map(({ strict, exact, withDefaultChildren, nullableRoot, requiredRoot }): YupSchemaCase => {
      const Tree: yup.Lazy<unknown> = yup.lazy(() => {
        const childrenSchema = withDefaultChildren
          ? yup.array(Tree).default([])
          : yup.array(Tree).required();
        const baseObj = yup.object({
          name: yup.string().trim().min(1).required(),
          children: childrenSchema,
        });
        let obj: yup.AnySchema = exact ? baseObj.exact() : baseObj.noUnknown();
        if (requiredRoot) obj = obj.required();
        if (nullableRoot) obj = obj.nullable();
        if (strict) obj = obj.strict();
        return obj;
      });

      return {
        description: `yup.lazy(Tree strict=${strict} exact=${exact} defChildren=${withDefaultChildren} null=${nullableRoot} req=${requiredRoot})`,
        schema: Tree,
        sampleArb: fc.constantFrom(
          { name: "root", children: [] },
          { name: "  root  ", children: [] },
          { name: "root" },
          { name: "root", children: [{ name: "c1", children: [] }], extra: 1 },
          { name: "root", children: [{ name: "c1", children: [{ name: "c2", children: [] }] }] },
          { name: "", children: [] },
          { name: "root", children: [{ name: 123, children: [] }] },
          null,
          undefined,
        ),
      };
    });

  return fc.oneof(
    { weight: 2, arbitrary: makeYupLeafSchemaArb() },
    { weight: 4, arbitrary: objectArb },
    { weight: 2, arbitrary: arrayArb },
    { weight: 2, arbitrary: tupleArb },
    { weight: 1, arbitrary: lazyArb },
  );
}

interface YupEvalOutcome {
  readonly status: "ok" | "validation_error" | "proto_crash" | "crash";
  readonly value?: unknown;
  readonly error?: unknown;
}

function isYupProtoLookupCrash(err: unknown): boolean {
  return err instanceof TypeError && err.message.includes("field.resolve is not a function");
}

function evalYupValidateSync(schema: AnyYupSchema, input: unknown): YupEvalOutcome {
  try {
    return { status: "ok", value: schema.validateSync(input) };
  } catch (err) {
    if (err instanceof yup.ValidationError) {
      return { status: "validation_error", error: err };
    }
    if (isYupProtoLookupCrash(err)) {
      return { status: "proto_crash", error: err };
    }
    return { status: "crash", error: err };
  }
}

interface YupCastOutcome {
  readonly status: "ok" | "cast_error" | "proto_crash" | "crash";
  readonly value?: unknown;
}

function evalYupCast(schema: AnyYupSchema, input: unknown): YupCastOutcome {
  try {
    return { status: "ok", value: schema.cast(input) };
  } catch (err) {
    if (isYupProtoLookupCrash(err)) {
      return { status: "proto_crash" };
    }
    if (err instanceof TypeError && err.message.includes("could not be cast")) {
      return { status: "cast_error" };
    }
    return { status: "crash" };
  }
}

export async function verifyYupSchemaCase(
  sc: YupSchemaCase,
  inputs: ReadonlyArray<unknown>,
): Promise<FuzzFailure | null> {
  let parser: CompiledParser<unknown>;
  let parserCode: string;
  let castParser: CompiledParser<unknown>;
  let castCode: string;
  let jsonParser: CompiledJsonParser<unknown>;
  let jsonCode: string;
  let stringify: (val: unknown) => string;
  let stringifyCode: string;

  try {
    const p = await buildCompiledYupParser(sc.schema);
    parser = p.parser;
    parserCode = p.code;
    const cp = await buildCompiledYupCastParser(sc.schema);
    castParser = cp.parser;
    castCode = cp.code;
    const jp = await buildCompiledYupJsonParser(sc.schema);
    jsonParser = jp.parser;
    jsonCode = jp.code;
    const st = await buildCompiledYupStringifier(sc.schema);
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
    ["cast", castCode],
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
    const inputForYup = cloneInput(rawInput);
    const inputForOpt = cloneInput(rawInput);
    const inputForIs = cloneInput(rawInput);
    const inputForYupCast = cloneInput(rawInput);
    const inputForOptCast = cloneInput(rawInput);
    const snap = captureFreezeSnapshot(inputForOpt);
    const castSnap = captureFreezeSnapshot(inputForOptCast);

    const expected = evalYupValidateSync(sc.schema, inputForYup);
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

    if (expected.status === "proto_crash") {
      // Live Yup v1.7 crashes with `field.resolve is not a function` on undeclared Object.prototype keys
      // because ObjectSchema.clone() does Object.assign({}, this.fields). Compiled parser handles safely.
    } else if (expected.status === "crash") {
      // Live Yup threw a non-ValidationError (e.g. TypeError in .trim() on plain objects or Symbol in Number).
      // Compiled parser MUST reject safely and never falsely accept.
      if (actual.ok) {
        return {
          schemaDesc: sc.description,
          phase: "accept_reject",
          detail: `compiled parser accepted input that crashed live Yup (${String(expected.error)})`,
          inputPreview: previewInput(rawInput),
        };
      }
    } else {
      const expectedOk = expected.status === "ok";

      // 2. Accept/reject parity
      if (actual.ok !== expectedOk) {
        return {
          schemaDesc: sc.description,
          phase: "accept_reject",
          detail: `actual.ok=${String(actual.ok)} vs yup.ok=${String(expectedOk)}${!actual.ok ? ` (opt err: ${actual.path}: ${actual.message})` : ` (yup err: ${String(expected.error)})`}`,
          inputPreview: previewInput(rawInput),
        };
      }

      // 3. Type guard .is() vs isValidSync() parity
      const yupIsValid = sc.schema.isValidSync(cloneInput(rawInput));
      const isRes = parser.is(inputForIs);
      if (isRes !== expectedOk || yupIsValid !== expectedOk) {
        return {
          schemaDesc: sc.description,
          phase: "is_guard",
          detail: `parser.is()=${String(isRes)}, yup.isValidSync()=${String(yupIsValid)}, expected=${String(expectedOk)}`,
          inputPreview: previewInput(rawInput),
        };
      }

      if (expectedOk && actual.ok) {
        // 4. Deep output value + own-key parity
        const diff = compareOutputs(actual.value, expected.value, "$", false);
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
    }

    // 6. Cast parity (live schema.cast vs compiled cast parser)
    const expectedCast = evalYupCast(sc.schema, inputForYupCast);
    const actualCast = castParser.safeParse(inputForOptCast);
    const castMutErr = assertSnapshotUnchanged(castSnap, `${sc.description} [cast]`);
    if (castMutErr) {
      return {
        schemaDesc: sc.description,
        phase: "input_mutation",
        detail: castMutErr,
        inputPreview: previewInput(rawInput),
      };
    }
    if (expectedCast.status === "proto_crash") {
      // Skip Yup v1.7's own ObjectSchema.clone() prototype-lookup crash
    } else if (expectedCast.status === "crash") {
      if (actualCast.ok) {
        return {
          schemaDesc: sc.description,
          phase: "cast",
          detail: "compiled cast accepted input that crashed live Yup.cast",
          inputPreview: previewInput(rawInput),
        };
      }
    } else {
      const castExpectedOk = expectedCast.status === "ok";
      if (actualCast.ok !== castExpectedOk) {
        return {
          schemaDesc: sc.description,
          phase: "cast",
          detail: `cast actual.ok=${String(actualCast.ok)} vs yup.cast ok=${String(castExpectedOk)}${!actualCast.ok ? ` (opt err: ${actualCast.path}: ${actualCast.message})` : ""}`,
          inputPreview: previewInput(rawInput),
        };
      }
      if (castExpectedOk && actualCast.ok) {
        const castDiff = compareOutputs(actualCast.value, expectedCast.value, "$", false);
        if (castDiff) {
          return {
            schemaDesc: sc.description,
            phase: "cast",
            detail: `cast output mismatch: ${castDiff}`,
            inputPreview: previewInput(rawInput),
          };
        }
      }
    }

    // 7. compileJson parity when input is JSON-serializable
    const rawJson = tryJsonStringify(rawInput);
    if (rawJson.ok && rawJson.json !== undefined) {
      const jsonExpected = evalYupValidateSync(sc.schema, JSON.parse(rawJson.json));
      const jsonActual = jsonParser.safeParse(rawJson.json);
      if (jsonExpected.status === "proto_crash") {
        // Skip Yup v1.7 prototype-lookup crash
      } else if (jsonExpected.status === "crash") {
        if (jsonActual.ok) {
          return {
            schemaDesc: sc.description,
            phase: "json_parser",
            detail: "jsonParser accepted JSON input that crashed live Yup",
            inputPreview: rawJson.json.slice(0, 200),
          };
        }
      } else {
        const jOk = jsonExpected.status === "ok";
        if (jsonActual.ok !== jOk) {
          return {
            schemaDesc: sc.description,
            phase: "json_parser",
            detail: `jsonParser.ok=${String(jsonActual.ok)} vs yup.ok=${String(jOk)}`,
            inputPreview: rawJson.json.slice(0, 200),
          };
        }
        if (jOk && jsonActual.ok) {
          const jDiff = compareOutputs(jsonActual.value, jsonExpected.value, "$", false);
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
  }

  return null;
}

export async function runYupFuzzCampaign(options: {
  readonly schemaCount: number;
  readonly inputsPerSchema: number;
  readonly seed?: number;
  readonly maxDepth?: number;
  readonly stopOnFirst?: boolean;
}): Promise<FuzzFailure[]> {
  const seed = options.seed ?? 42;
  const maxDepth = options.maxDepth ?? 2;
  const schemaArb = makeRandomYupSchemaArb(maxDepth);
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
    const failure = await verifyYupSchemaCase(sc, combined);
    if (failure) {
      failures.push(failure);
      if (options.stopOnFirst) break;
    }
  }
  return failures;
}

async function bundleEsbuildYup(
  dir: string,
  entryPath: string,
  withTurboschema: boolean,
): Promise<{ bundleCode: string; exports: Record<string, unknown> }> {
  const result = await esbuild.build({
    entryPoints: [entryPath],
    bundle: true,
    format: "esm",
    platform: "node",
    mainFields: ["module", "main"],
    nodePaths: [NODE_MODULES_DIR],
    write: false,
    alias: { "@turboschema/runtime": RUNTIME_ENTRY },
    plugins: withTurboschema ? [turboschemaEsbuild({ runtimeSpecifier: RUNTIME_ENTRY })] : [],
  });
  const bundleCode = result.outputFiles[0]?.text ?? "";
  const outFile = join(
    dir,
    `bundle-${withTurboschema ? "with" : "without"}-${Date.now()}-${++yupSeq}.mjs`,
  );
  await writeFile(outFile, bundleCode, "utf8");
  const mod: unknown = await import(pathToFileURL(outFile).href);
  if (typeof mod !== "object" || mod === null) {
    throw new Error("bundled module did not export an object");
  }
  const exports: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(mod)) exports[k] = v;
  return { bundleCode, exports };
}

interface AutoBundleProgramCase {
  readonly name: string;
  readonly files: Record<string, string>;
  readonly entry: string;
  readonly expectZeroYup: boolean;
  readonly invocations: ReadonlyArray<{ readonly fn: string; readonly input: unknown }>;
}

export async function runYupBundledAutoFuzzCampaign(options?: {
  readonly seed?: number;
  readonly caseCount?: number;
}): Promise<FuzzFailure[]> {
  const seed = options?.seed ?? 20260410;
  const caseCount = options?.caseCount ?? 12;
  const failures: FuzzFailure[] = [];

  // 1. Verify unsupported Yup transforms fail fast in extractYupIR
  const unsupportedChecks: ReadonlyArray<readonly [string, () => unknown]> = [
    ["number.round", () => yup.number().round("floor")],
    ["number.truncate", () => yup.number().truncate()],
    ["string.ensure", () => yup.string().ensure()],
    ["array.ensure", () => yup.array(yup.string()).ensure()],
    ["array.compact", () => yup.array(yup.string()).compact()],
  ];
  for (const [label, build] of unsupportedChecks) {
    let threw = false;
    try {
      extractYupIR(build());
    } catch (err) {
      threw = err instanceof TurboSchemaCompileError;
    }
    if (!threw) {
      failures.push({
        schemaDesc: label,
        phase: "compile",
        detail: `expected extractYupIR(${label}) to throw TurboSchemaCompileError`,
      });
    }
  }

  const dir = await mkdtemp(join(tmpdir(), "yup-auto-bundle-fuzz-"));
  try {
    const programs: AutoBundleProgramCase[] = [
      {
        name: "cross-file-strict-and-coercing",
        expectZeroYup: true,
        entry: "entry.ts",
        files: {
          "schemas.ts": `import * as yup from "yup";
export const UserSchema = yup.object({
  id: yup.string().uuid().required(),
  name: yup.string().trim().lowercase().min(1).max(20).required(),
  age: yup.number().integer().min(0).max(150).default(18),
  active: yup.boolean().default(true),
  tags: yup.array(yup.string().min(1).required()).max(3).default([]),
  pair: yup.tuple([yup.string().required(), yup.number().required()]).optional(),
  role: yup.string().oneOf(["admin", "user"]).notOneOf(["banned"]).default("user"),
}).noUnknown().required();

export const StrictEvent = yup.object({
  kind: yup.string().oneOf(["click", "view"]).required(),
  ts: yup.date().min(new Date("2020-01-01T00:00:00Z")).required(),
  note: yup.string().trim().uppercase().nullable(),
}).strict().exact().required();
`,
          "entry.ts": `import * as yup from "yup";
import { UserSchema, StrictEvent } from "./schemas";

const Tree: yup.AnySchema = yup.lazy(() =>
  yup.object({
    label: yup.string().trim().min(1).required(),
    kids: yup.array(Tree).default([]),
  }).noUnknown().required()
);

export const validateUser = (v: unknown) => UserSchema.validateSync(v);
export const isUser = (v: unknown) => UserSchema.isValidSync(v);
export const castUser = (v: unknown) => UserSchema.cast(v);
export const validateEvent = (v: unknown) => StrictEvent.validateSync(v);
export const isEvent = (v: unknown) => StrictEvent.isValidSync(v);
export const validateTree = (v: unknown) => Tree.validateSync(v);
export const inlineEmail = (v: unknown) => yup.string().email().required().isValidSync(v);
`,
        },
        invocations: [
          {
            fn: "validateUser",
            input: {
              id: "550e8400-e29b-41d4-a716-446655440000",
              name: "  ALICE  ",
              age: "29",
              active: "false",
              tags: ["a", 42],
              pair: ["k", "7"],
              extra: "stripped",
            },
          },
          { fn: "validateUser", input: { id: "bad", name: "a" } },
          { fn: "isUser", input: { id: "550e8400-e29b-41d4-a716-446655440000", name: "ok" } },
          { fn: "isUser", input: { id: "550e8400-e29b-41d4-a716-446655440000", name: "   " } },
          {
            fn: "castUser",
            input: { id: "not-a-uuid", name: "  ", age: "-99", extra: 1 },
          },
          { fn: "castUser", input: { id: "x", name: "a", age: "bad" } },
          {
            fn: "validateEvent",
            input: { kind: "click", ts: new Date("2025-01-01T00:00:00Z"), note: "OK" },
          },
          {
            fn: "validateEvent",
            input: { kind: "click", ts: new Date("2025-01-01T00:00:00Z"), note: " ok " },
          },
          {
            fn: "validateEvent",
            input: { kind: "click", ts: new Date("2025-01-01T00:00:00Z"), note: null, extra: 1 },
          },
          {
            fn: "isEvent",
            input: { kind: "view", ts: new Date("2024-06-01T00:00:00Z"), note: null },
          },
          {
            fn: "validateTree",
            input: { label: "  root  ", kids: [{ label: "leaf", extra: 9 }], drop: true },
          },
          { fn: "validateTree", input: { label: "root", kids: [{ label: "" }] } },
          { fn: "inlineEmail", input: "leo@example.com" },
          { fn: "inlineEmail", input: "" },
        ],
      },
      {
        name: "unsupported-transforms-fallback-parity",
        expectZeroYup: false,
        entry: "entry.ts",
        files: {
          "entry.ts": `import * as yup from "yup";

const Rounded = yup.number().round("floor").required();
const Truncated = yup.number().truncate().required();
const EnsuredArr = yup.array(yup.string().required()).ensure();
const CompactedArr = yup.array(yup.string()).compact();
const FastStr = yup.string().trim().min(2).required();

export const parseRounded = (v: unknown) => Rounded.validateSync(v);
export const parseTruncated = (v: unknown) => Truncated.validateSync(v);
export const parseEnsured = (v: unknown) => EnsuredArr.validateSync(v);
export const parseCompacted = (v: unknown) => CompactedArr.validateSync(v);
export const parseFast = (v: unknown) => FastStr.validateSync(v);
`,
        },
        invocations: [
          { fn: "parseRounded", input: 3.9 },
          { fn: "parseRounded", input: "4.7" },
          { fn: "parseTruncated", input: -3.9 },
          { fn: "parseEnsured", input: "single" },
          { fn: "parseEnsured", input: undefined },
          { fn: "parseCompacted", input: ["a", "", "b", undefined] },
          { fn: "parseFast", input: "  hello  " },
          { fn: "parseFast", input: " a " },
        ],
      },
    ];

    // 2. Randomly generated auto-mode programs bundled WITH vs WITHOUT turboschemaEsbuild
    const cfgArb = fc.record({
      importStyle: fc.constantFrom<"ns" | "named">("ns", "named"),
      strict: fc.boolean(),
      objMode: fc.constantFrom<"loose" | "noUnknown" | "stripUnknown" | "exact">(
        "loose",
        "noUnknown",
        "stripUnknown",
        "exact",
      ),
      strOp: fc.constantFrom<"trim" | "lower" | "upper" | "email" | "uuid">(
        "trim",
        "lower",
        "upper",
        "email",
        "uuid",
      ),
      numBound: fc.constantFrom<"positive" | "negative" | "integer" | "range">(
        "positive",
        "negative",
        "integer",
        "range",
      ),
      boolOp: fc.constantFrom<"plain" | "isTrue" | "isFalse">("plain", "isTrue", "isFalse"),
    });

    const randomCfgs = fc.sample(cfgArb, { numRuns: caseCount, seed });
    for (let i = 0; i < randomCfgs.length; i++) {
      const cfg = randomCfgs[i];
      if (!cfg) continue;
      const imp =
        cfg.importStyle === "ns"
          ? `import * as yup from "yup";`
          : `import { object, string, number, boolean, array } from "yup";`;
      const fn = (name: string) => (cfg.importStyle === "ns" ? `yup.${name}` : name);

      const strChain =
        cfg.strOp === "trim"
          ? `${fn("string")}().trim().min(1).required()`
          : cfg.strOp === "lower"
            ? `${fn("string")}().lowercase().min(1).required()`
            : cfg.strOp === "upper"
              ? `${fn("string")}().uppercase().min(1).required()`
              : cfg.strOp === "email"
                ? `${fn("string")}().email().required()`
                : `${fn("string")}().uuid().required()`;

      const numChain =
        cfg.numBound === "positive"
          ? `${fn("number")}().positive().required()`
          : cfg.numBound === "negative"
            ? `${fn("number")}().negative().required()`
            : cfg.numBound === "integer"
              ? `${fn("number")}().integer().min(0).max(50).default(10)`
              : `${fn("number")}().moreThan(-5).lessThan(20).required()`;

      const boolChain =
        cfg.boolOp === "isTrue"
          ? `${fn("boolean")}().isTrue().required()`
          : cfg.boolOp === "isFalse"
            ? `${fn("boolean")}().isFalse().required()`
            : `${fn("boolean")}().default(false)`;

      const modeChain =
        cfg.objMode === "loose"
          ? ""
          : cfg.objMode === "noUnknown"
            ? ".noUnknown()"
            : cfg.objMode === "stripUnknown"
              ? ".stripUnknown()"
              : ".exact()";

      const strictChain = cfg.strict ? ".strict()" : "";

      const src = `${imp}

const Payload = ${fn("object")}({
  s: ${strChain},
  n: ${numChain},
  b: ${boolChain},
  arr: ${fn("array")}(${fn("string")}().min(1).required()).max(3),
})${modeChain}${strictChain}.required();

export const validate = (v: unknown) => Payload.validateSync(v);
export const isValid = (v: unknown) => Payload.isValidSync(v);
export const cast = (v: unknown) => Payload.cast(v);
`;

      const testInputs: unknown[] = [
        { s: "hello", n: 5, b: true, arr: ["a"] },
        { s: "  HELLO  ", n: "5", b: "true", arr: ["a", 1], extra: "x" },
        { s: "user@example.com", n: -2, b: false, arr: [] },
        { s: "550e8400-e29b-41d4-a716-446655440000", n: 10, b: false, arr: ["x", "y"] },
        { s: "", n: 0, b: "false", arr: ["a", "b", "c", "d"] },
        { s: "ok", n: 1.5, b: "1" },
        {},
        null,
        undefined,
      ];

      programs.push({
        name: `rand-auto-${i}`,
        expectZeroYup: true,
        entry: "entry.ts",
        files: { "entry.ts": src },
        invocations: testInputs.flatMap((input) => [
          { fn: "validate", input },
          { fn: "isValid", input },
          { fn: "cast", input },
        ]),
      });
    }

    for (const prog of programs) {
      const caseDir = join(dir, prog.name);
      await mkdir(caseDir, { recursive: true });
      for (const [rel, content] of Object.entries(prog.files)) {
        await writeFile(join(caseDir, rel), content, "utf8");
      }
      const entryPath = join(caseDir, prog.entry);

      const withoutOpt = await bundleEsbuildYup(caseDir, entryPath, false);
      const withOpt = await bundleEsbuildYup(caseDir, entryPath, true);

      if (withOpt.bundleCode.includes("new Function") || /\beval\s*\(/.test(withOpt.bundleCode)) {
        failures.push({
          schemaDesc: prog.name,
          phase: "code_safety",
          detail: "esbuild auto-mode bundle emitted forbidden eval/new Function",
        });
        continue;
      }

      if (
        prog.expectZeroYup &&
        (withOpt.bundleCode.includes("ValidationError") || withOpt.bundleCode.includes("node_modules/yup"))
      ) {
        failures.push({
          schemaDesc: prog.name,
          phase: "auto_bundle",
          detail: "expected 0 yup bytes in auto-mode esbuild bundle, but found yup runtime",
        });
        continue;
      }

      for (const inv of prog.invocations) {
        const fnWithout = withoutOpt.exports[inv.fn];
        const fnWith = withOpt.exports[inv.fn];
        if (typeof fnWithout !== "function" || typeof fnWith !== "function") {
          failures.push({
            schemaDesc: prog.name,
            phase: "auto_bundle",
            detail: `missing exported function '${inv.fn}'`,
          });
          break;
        }

        let withoutThrew = false;
        let withoutVal: unknown;
        try {
          withoutVal = fnWithout(cloneInput(inv.input));
        } catch {
          withoutThrew = true;
        }

        let withThrew = false;
        let withVal: unknown;
        try {
          withVal = fnWith(cloneInput(inv.input));
        } catch {
          withThrew = true;
        }

        if (withoutThrew !== withThrew) {
          failures.push({
            schemaDesc: prog.name,
            phase: "auto_bundle",
            detail: `${inv.fn}: throw mismatch (without=${String(withoutThrew)}, with=${String(withThrew)})`,
            inputPreview: previewInput(inv.input),
          });
          break;
        }
        if (!withoutThrew) {
          const diff = compareOutputs(withVal, withoutVal, inv.fn, false);
          if (diff) {
            failures.push({
              schemaDesc: prog.name,
              phase: "auto_bundle",
              detail: `${inv.fn}: ${diff}`,
              inputPreview: previewInput(inv.input),
            });
            break;
          }
        }
      }
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }

  return failures;
}
