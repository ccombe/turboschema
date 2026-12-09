/**
 * Tests for @turboschema/effect (Effect Schema v3 frontend):
 *  - Unit tests covering Effect v3 AST semantics (primitives, literals, enums,
 *    Struct, optional, optionalWith exact/default/nullable, Record, Array,
 *    NonEmptyArray, Tuple, Union & discriminated unions, NullOr, NullishOr,
 *    suspend recursion, brand, built-in refinements, built-in transformations)
 *  - Strict fail-fast (TurboSchemaCompileError) on arbitrary filters/transforms/dynamic defaults
 *  - fast-check differential oracle against live effect/Schema (decodeUnknownEither & Schema.is)
 *  - End-to-end esbuild + Vite 8 bundling tests for BOTH explicit @turboschema/effect macros
 *    AND zero-code-change auto-optimization (proving `effect` is stripped 100% with zero eval)
 */

import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import * as Either from "effect/Either";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as esbuild from "esbuild";
import fc from "fast-check";
import { build as viteBuild } from "vite";
import {
  EffectOptError,
  TurboSchemaError,
  compile,
  compileJson,
  compileStringify,
  type CompiledJsonParser,
  type CompiledParser,
} from "@turboschema/effect";
import {
  compileEffectToCode,
  extractEffectIR,
  type EffectExtractOptions,
} from "@turboschema/effect/extractor";
import { compileIRToCode } from "@turboschema/codegen";
import { turboschemaEsbuild } from "@turboschema/esbuild";
import { TurboSchemaCompileError } from "@turboschema/ir";
import { transformSource } from "@turboschema/transform";
import { turboschema } from "@turboschema/vite";

const REPO_ROOT = resolve(import.meta.dir, "..");
const RUNTIME_ENTRY = resolve(REPO_ROOT, "packages/turboschema-runtime/dist/index.js");

let seq = 0;

function isCompiledParser<T>(val: unknown): val is CompiledParser<T> & { asserts?: (v: unknown) => void } {
  return (
    typeof val === "object" &&
    val !== null &&
    typeof Reflect.get(val, "parse") === "function" &&
    typeof Reflect.get(val, "safeParse") === "function" &&
    typeof Reflect.get(val, "is") === "function"
  );
}

function isCompiledJsonParser<T>(val: unknown): val is CompiledJsonParser<T> {
  return (
    typeof val === "object" &&
    val !== null &&
    typeof Reflect.get(val, "parse") === "function" &&
    typeof Reflect.get(val, "safeParse") === "function"
  );
}

async function buildCompiledEffectParser<A, I>(
  schema: Schema.Schema<A, I, never>,
  opts?: EffectExtractOptions,
): Promise<{
  parser: CompiledParser<A> & { asserts?: (v: unknown) => void };
  code: string;
}> {
  const ir = extractEffectIR(schema, opts);
  const { code } = compileIRToCode(ir, {
    target: "parser",
    runtimeSpecifier: RUNTIME_ENTRY,
    resultStyle: "effect",
  });
  const file = join(tmpdir(), `effect-opt-test-${process.pid}-${++seq}.mjs`);
  await writeFile(file, code, "utf8");
  try {
    const mod: unknown = await import(pathToFileURL(file).href);
    if (typeof mod !== "object" || mod === null || !("default" in mod)) {
      throw new Error("emitted module missing default export");
    }
    if (!isCompiledParser<A>(mod.default)) {
      throw new Error("invalid default export");
    }
    return { parser: mod.default, code };
  } finally {
    await rm(file, { force: true }).catch(() => {});
  }
}

async function buildCompiledEffectJsonParser<A, I>(
  schema: Schema.Schema<A, I, never>,
): Promise<{ parser: CompiledJsonParser<A>; code: string }> {
  const { code } = compileEffectToCode(schema, {
    target: "json",
    runtimeSpecifier: RUNTIME_ENTRY,
  });
  const file = join(tmpdir(), `effect-opt-json-${process.pid}-${++seq}.mjs`);
  await writeFile(file, code, "utf8");
  try {
    const mod: unknown = await import(pathToFileURL(file).href);
    if (typeof mod !== "object" || mod === null || !("default" in mod)) {
      throw new Error("emitted module missing default export");
    }
    if (!isCompiledJsonParser<A>(mod.default)) {
      throw new Error("invalid default export");
    }
    return { parser: mod.default, code };
  } finally {
    await rm(file, { force: true }).catch(() => {});
  }
}

function isStringifier<T>(val: unknown): val is (v: T) => string {
  return typeof val === "function";
}

async function buildCompiledEffectStringifier<A, I>(
  schema: Schema.Schema<A, I, never>,
): Promise<{ stringify: (v: A) => string; code: string }> {
  const { code } = compileEffectToCode(schema, {
    target: "stringify",
    runtimeSpecifier: RUNTIME_ENTRY,
  });
  const file = join(tmpdir(), `effect-opt-str-${process.pid}-${++seq}.mjs`);
  await writeFile(file, code, "utf8");
  try {
    const mod: unknown = await import(pathToFileURL(file).href);
    if (typeof mod !== "object" || mod === null || !("default" in mod)) {
      throw new Error("emitted module missing default export");
    }
    const fn = mod.default;
    if (!isStringifier<A>(fn)) throw new Error("invalid stringifier export");
    return { stringify: fn, code };
  } finally {
    await rm(file, { force: true }).catch(() => {});
  }
}

async function loadModule(code: string, dir: string, name: string): Promise<Record<string, unknown>> {
  const file = join(dir, name);
  await writeFile(file, code, "utf8");
  const mod: unknown = await import(pathToFileURL(file).href);
  if (typeof mod !== "object" || mod === null) throw new Error("expected module object");
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(mod)) out[k] = v;
  return out;
}

describe("@turboschema/effect compiler — Effect v3 AST parity & semantics", () => {
  test("primitives, literals, enums, Void, Undefined, Null, Unknown, Any, Never", async () => {
    enum Role {
      Admin = "admin",
      Member = "member",
    }
    enum Code {
      Ok = 200,
      NotFound = 404,
    }

    const S = Schema.Struct({
      str: Schema.String,
      num: Schema.Number,
      bool: Schema.Boolean,
      big: Schema.BigIntFromSelf,
      undef: Schema.Undefined,
      vd: Schema.Void,
      nil: Schema.Null,
      unk: Schema.Unknown,
      lit: Schema.Literal("a", "b", 1, true),
      role: Schema.Enums(Role),
      code: Schema.Enums(Code),
    });

    const { parser } = await buildCompiledEffectParser(S);

    const sample = {
      str: "hello",
      num: Number.NaN,
      bool: true,
      big: 42n,
      undef: undefined,
      vd: 123, // Effect Schema.Void accepts any value
      nil: null,
      unk: { any: "thing" },
      lit: "b" as const,
      role: Role.Admin,
      code: Code.Ok,
    };
    const out = parser.parse(sample);
    expect(Number.isNaN(out.num)).toBe(true);
    expect<unknown>(out.vd).toBe(123);
    expect(out.role).toBe(Role.Admin);
    expect(out.code).toBe(Code.Ok);
    expect(parser.is({ ...sample, num: Infinity })).toBe(true);
    expect(parser.is({ ...sample, num: -Infinity })).toBe(true);
    expect(parser.is({ ...sample, role: "guest" })).toBe(false);
    expect(parser.is({ ...sample, code: 500 })).toBe(false);
    expect(parser.is({ ...sample, lit: "c" })).toBe(false);

    // Never always fails
    const { parser: pNever } = await buildCompiledEffectParser(Schema.Never);
    expect(pNever.is(undefined)).toBe(false);
    expect(pNever.is(null)).toBe(false);
  });

  test("string refinements, UTF-16 length, predicates, formats, brand & annotations", async () => {
    const S = Schema.String.pipe(
      Schema.minLength(2),
      Schema.maxLength(16),
      Schema.startsWith("id_"),
      Schema.endsWith("_ok"),
      Schema.includes("mid"),
      Schema.trimmed(),
      Schema.lowercased(),
      Schema.brand("CustomId"),
      Schema.annotations({ title: "CustomId", description: "branded id" }),
    );
    const { parser } = await buildCompiledEffectParser(S);
    expect(String(parser.parse("id_mid_ok"))).toBe("id_mid_ok");
    expect(parser.is(" id_mid_ok")).toBe(false);
    expect(parser.is("ID_mid_ok")).toBe(false);
    expect(parser.is("id_no_ok")).toBe(false);

    // UTF-16 length parity: emoji surrogate pair has length 2
    const Len2 = Schema.String.pipe(Schema.length(2));
    const { parser: pLen2 } = await buildCompiledEffectParser(Len2);
    expect(pLen2.is("😀")).toBe(Schema.is(Len2)("😀"));
    expect(pLen2.is("ab")).toBe(true);
    expect(pLen2.is("a")).toBe(false);

    const RangeLen = Schema.String.pipe(Schema.length({ min: 2, max: 4 }));
    const { parser: pRange } = await buildCompiledEffectParser(RangeLen);
    expect(pRange.is("a")).toBe(false);
    expect(pRange.is("ab")).toBe(true);
    expect(pRange.is("abcd")).toBe(true);
    expect(pRange.is("abcde")).toBe(false);

    // Unicode predicates + UUID + ULID + pattern + capitalized/uncapitalized
    const Formats = Schema.Struct({
      uuid: Schema.UUID,
      ulid: Schema.ULID,
      slug: Schema.String.pipe(Schema.pattern(/^[a-z0-9-]+$/)),
      cap: Schema.String.pipe(Schema.capitalized()),
      uncap: Schema.String.pipe(Schema.uncapitalized()),
      upper: Schema.String.pipe(Schema.uppercased()),
      nonEmpty: Schema.NonEmptyTrimmedString,
    });
    const { parser: pFmt } = await buildCompiledEffectParser(Formats);
    const valid = {
      uuid: "550e8400-e29b-41d4-a716-446655440000",
      ulid: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
      slug: "hello-world-1",
      cap: "Hello",
      uncap: "hello",
      upper: "HELLO",
      nonEmpty: "ok",
    };
    expect(pFmt.parse(valid)).toEqual(valid);
    expect(pFmt.is({ ...valid, uuid: "not-a-uuid" })).toBe(false);
    expect(pFmt.is({ ...valid, upper: "é" })).toBe(false);
    expect(pFmt.is({ ...valid, cap: "a" })).toBe(false);
    expect(pFmt.is({ ...valid, cap: "" })).toBe(true);
    expect(pFmt.is({ ...valid, nonEmpty: " ok " })).toBe(false);
    expect(pFmt.is({ ...valid, nonEmpty: "" })).toBe(false);
  });

  test("number & bigint refinements (NaN / ±Infinity / Int / Finite / NonNaN / bounds / multipleOf)", async () => {
    const { parser: pNum } = await buildCompiledEffectParser(Schema.Number);
    expect(pNum.is(Number.NaN)).toBe(true);
    expect(pNum.is(Infinity)).toBe(true);
    expect(pNum.is(-Infinity)).toBe(true);

    const { parser: pNonNaN } = await buildCompiledEffectParser(Schema.NonNaN);
    expect(pNonNaN.is(Number.NaN)).toBe(false);
    expect(pNonNaN.is(Infinity)).toBe(true);

    const { parser: pFinite } = await buildCompiledEffectParser(Schema.Finite);
    expect(pFinite.is(Number.NaN)).toBe(false);
    expect(pFinite.is(Infinity)).toBe(false);
    expect(pFinite.is(3.14)).toBe(true);

    // Bound on raw Schema.Number MUST still reject NaN (matching Effect's `a > 0`)
    const { parser: pPos } = await buildCompiledEffectParser(Schema.Positive);
    expect(pPos.is(Number.NaN)).toBe(false);
    expect(pPos.is(Infinity)).toBe(true);
    expect(pPos.is(0)).toBe(false);
    expect(pPos.is(1)).toBe(true);

    const { parser: pInt } = await buildCompiledEffectParser(
      Schema.Int.pipe(Schema.between(0, 100), Schema.multipleOf(5)),
    );
    expect(pInt.parse(25)).toBe(25);
    expect(pInt.is(Number.MAX_SAFE_INTEGER + 1)).toBe(false);
    expect(pInt.is(1.5)).toBe(false);
    expect(pInt.is(26)).toBe(false);
    expect(pInt.is(-5)).toBe(false);

    const { parser: pBig } = await buildCompiledEffectParser(
      Schema.BigIntFromSelf.pipe(Schema.betweenBigInt(1n, 10n)),
    );
    expect(pBig.parse(5n)).toBe(5n);
    expect(pBig.is(0n)).toBe(false);
    expect(pBig.is(11n)).toBe(false);
  });

  test("built-in transformations (Trim, Lowercase, Uppercase, Capitalize, NumberFromString, Date, DateFromString, parseJson)", async () => {
    const { parser: pTrim } = await buildCompiledEffectParser(
      Schema.Trim.pipe(Schema.minLength(2)),
    );
    expect(pTrim.parse("  hi  ")).toBe("hi");
    expect(pTrim.is("  a  ")).toBe(false);

    // Type side (for Schema.is) rejects untrimmed strings!
    const { parser: pTrimType } = await buildCompiledEffectParser(
      Schema.Trim.pipe(Schema.minLength(2)),
      { side: "type" },
    );
    expect(pTrimType.is("  hi  ")).toBe(false);
    expect(pTrimType.is("hi")).toBe(true);
    expect(pTrimType.is("a")).toBe(false);

    const { parser: pLower } = await buildCompiledEffectParser(Schema.Lowercase);
    expect(pLower.parse("HeLLo")).toBe("hello");
    const { parser: pUpper } = await buildCompiledEffectParser(Schema.Uppercase);
    expect(pUpper.parse("HeLLo")).toBe("HELLO");
    const { parser: pCap } = await buildCompiledEffectParser(Schema.Capitalize);
    expect(pCap.parse("hello")).toBe("Hello");
    const { parser: pUncap } = await buildCompiledEffectParser(Schema.Uncapitalize);
    expect(pUncap.parse("Hello")).toBe("hello");

    const { parser: pNfs } = await buildCompiledEffectParser(Schema.NumberFromString);
    expect(pNfs.parse("42")).toBe(42);
    expect(pNfs.parse(" 42.5 ")).toBe(42.5);
    expect(Number.isNaN(pNfs.parse("NaN"))).toBe(true);
    expect(pNfs.parse("Infinity")).toBe(Infinity);
    expect(pNfs.parse("-Infinity")).toBe(-Infinity);
    expect(pNfs.is("")).toBe(false);
    expect(pNfs.is("   ")).toBe(false);
    expect(pNfs.is("abc")).toBe(false);
    expect(pNfs.is(42)).toBe(false);

    const { parser: pFfs } = await buildCompiledEffectParser(
      Schema.NumberFromString.pipe(Schema.int(), Schema.positive()),
    );
    expect(pFfs.parse("7")).toBe(7);
    expect(pFfs.is("7.5")).toBe(false);
    expect(pFfs.is("0")).toBe(false);
    expect(pFfs.is("Infinity")).toBe(false);

    // DateFromString (lenient) vs Date (valid only) vs DateFromSelf
    const { parser: pDfs } = await buildCompiledEffectParser(Schema.DateFromString);
    const badD = pDfs.parse("not-a-date");
    expect(badD instanceof Date && Number.isNaN(badD.getTime())).toBe(true);

    const { parser: pDate } = await buildCompiledEffectParser(Schema.Date);
    expect(pDate.parse("2025-01-01T00:00:00.000Z").toISOString()).toBe("2025-01-01T00:00:00.000Z");
    expect(pDate.is("not-a-date")).toBe(false);
    expect(pDate.is(new Date())).toBe(false);

    const { parser: pDateType } = await buildCompiledEffectParser(Schema.Date, { side: "type" });
    expect(pDateType.is(new Date("2025-01-01T00:00:00.000Z"))).toBe(true);
    expect(pDateType.is(new Date("bad"))).toBe(false);
    expect(pDateType.is("2025-01-01T00:00:00.000Z")).toBe(false);

    // parseJson() & parseJson(Struct)
    const JsonPayload = Schema.parseJson(
      Schema.Struct({
        op: Schema.Literal("add"),
        n: Schema.Int,
      }),
    );
    const { parser: pJson } = await buildCompiledEffectParser(JsonPayload);
    expect(pJson.parse('{"op":"add","n":5}')).toEqual({ op: "add", n: 5 });
    expect(pJson.is('{"op":"add","n":5.5}')).toBe(false);
    expect(pJson.is("{not-json")).toBe(false);
    expect(pJson.is({ op: "add", n: 5 })).toBe(false);
  });

  test("Struct, optional, all 6 optionalWith combinations, excess property modes, and empty Struct({})", async () => {
    const S = Schema.Struct({
      req: Schema.String,
      opt: Schema.optional(Schema.Number),
      exactOpt: Schema.optionalWith(Schema.Number, { exact: true }),
      def: Schema.optionalWith(Schema.Number, { default: () => 10 }),
      exactDef: Schema.optionalWith(Schema.Number, { exact: true, default: () => 20 }),
      nullOpt: Schema.optionalWith(Schema.Number, { nullable: true }),
      exactNullOpt: Schema.optionalWith(Schema.Number, { exact: true, nullable: true }),
      nullDef: Schema.optionalWith(Schema.Number, { nullable: true, default: () => 30 }),
      exactNullDef: Schema.optionalWith(Schema.Number, {
        exact: true,
        nullable: true,
        default: () => 40,
      }),
      arrDef: Schema.optionalWith(Schema.Array(Schema.String), { default: () => [] }),
    });

    const { parser } = await buildCompiledEffectParser(S);

    // Minimal input: defaults filled, optionals omitted, fresh default arrays!
    const r1 = parser.parse({ req: "ok", extraKey: "stripped" });
    const r2 = parser.parse({ req: "ok" });
    expect(r1).toEqual({
      req: "ok",
      def: 10,
      exactDef: 20,
      nullDef: 30,
      exactNullDef: 40,
      arrDef: [],
    });
    expect(r1.arrDef).not.toBe(r2.arrDef);

    // Explicit undefined behavior
    expect(parser.parse({ req: "ok", opt: undefined, def: undefined, nullOpt: undefined, nullDef: undefined })).toEqual({
      req: "ok",
      opt: undefined,
      def: 10,
      exactDef: 20,
      nullOpt: undefined,
      nullDef: 30,
      exactNullDef: 40,
      arrDef: [],
    });
    expect(parser.is({ req: "ok", exactOpt: undefined })).toBe(false);
    expect(parser.is({ req: "ok", exactDef: undefined })).toBe(false);
    expect(parser.is({ req: "ok", exactNullOpt: undefined })).toBe(false);
    expect(parser.is({ req: "ok", exactNullDef: undefined })).toBe(false);

    // Explicit null behavior
    expect(
      parser.parse({
        req: "ok",
        nullOpt: null,
        exactNullOpt: null,
        nullDef: null,
        exactNullDef: null,
      }),
    ).toEqual({
      req: "ok",
      def: 10,
      exactDef: 20,
      nullDef: 30,
      exactNullDef: 40,
      arrDef: [],
    });
    expect(parser.is({ req: "ok", def: null })).toBe(false);

    // Strict excess properties -> zero-copy on clean plain objects!
    const Simple = Schema.Struct({ a: Schema.String, b: Schema.Int });
    const { parser: pStrict } = await buildCompiledEffectParser(Simple, {
      onExcessProperty: "error",
    });
    const clean = { a: "x", b: 1 };
    expect(pStrict.parse(clean)).toBe(clean);
    expect(pStrict.is({ a: "x", b: 1, extra: true })).toBe(false);

    // Preserve excess properties
    const { parser: pPreserve } = await buildCompiledEffectParser(Simple, {
      onExcessProperty: "preserve",
    });
    expect<unknown>(pPreserve.parse({ a: "x", b: 1, extra: true })).toEqual({ a: "x", b: 1, extra: true });

    // Empty Struct({}) matches Predicate.isNotNullable
    const { parser: pEmpty } = await buildCompiledEffectParser(Schema.Struct({}));
    expect(pEmpty.is({})).toBe(true);
    expect(pEmpty.is([])).toBe(true);
    expect(pEmpty.is(123)).toBe(true);
    expect(pEmpty.is(null)).toBe(false);
    expect(pEmpty.is(undefined)).toBe(false);
  });

  test("Record, Array, NonEmptyArray, Tuple, Union (discriminated O(1) switch), suspend, Set, Map", async () => {
    // Discriminated union compiles to O(1) switch
    const Msg = Schema.Union(
      Schema.Struct({ _tag: Schema.Literal("ping"), seq: Schema.Int }),
      Schema.Struct({
        _tag: Schema.Literal("text"),
        body: Schema.NonEmptyString,
        retries: Schema.optionalWith(Schema.Int, { default: () => 0 }),
      }),
    );
    const { parser: pMsg, code: msgCode } = await buildCompiledEffectParser(Msg);
    expect(msgCode).toContain("switch (v._tag)");
    expect(pMsg.parse({ _tag: "ping", seq: 3 })).toEqual({ _tag: "ping", seq: 3 });
    expect(pMsg.parse({ _tag: "text", body: "hi" })).toEqual({
      _tag: "text",
      body: "hi",
      retries: 0,
    });
    expect(pMsg.safeParse({ _tag: "nope" })).toMatchObject({ ok: false, path: "$._tag" });

    // Filtered Record ignores non-matching keys by default, rejects with onExcessProperty: "error"
    const Rec = Schema.Record({
      key: Schema.String.pipe(Schema.minLength(2)),
      value: Schema.Finite,
    });
    const { parser: pRec } = await buildCompiledEffectParser(Rec);
    expect(pRec.parse({ a: "ignored", ab: 1, cd: 2 })).toEqual({ ab: 1, cd: 2 });
    expect(pRec.is({ ab: "bad" })).toBe(false);

    const { parser: pRecStrict } = await buildCompiledEffectParser(Rec, {
      onExcessProperty: "error",
    });
    expect(pRecStrict.is({ a: 1, ab: 2 })).toBe(false);
    expect(pRecStrict.parse({ ab: 2 })).toEqual({ ab: 2 });

    // NonEmptyArray + itemsCount + Tuple + optionalElement + rest
    const { parser: pNea } = await buildCompiledEffectParser(Schema.NonEmptyArray(Schema.Int));
    expect(pNea.is([])).toBe(false);
    expect(pNea.parse([1, 2])).toEqual([1, 2]);

    const { parser: pTuple } = await buildCompiledEffectParser(
      Schema.Tuple(Schema.String, Schema.optionalElement(Schema.Int)),
    );
    expect(pTuple.parse(["a"])).toEqual(["a"]);
    expect(pTuple.parse(["a", 1])).toEqual(["a", 1]);
    expect(pTuple.is(["a", undefined])).toBe(false);
    expect(pTuple.is(["a", 1, 2])).toBe(false);

    // Recursive Schema.suspend
    interface Tree {
      readonly val: number;
      readonly kids: ReadonlyArray<Tree>;
    }
    const TreeSchema: Schema.Schema<Tree> = Schema.Struct({
      val: Schema.Int,
      kids: Schema.Array(Schema.suspend(() => TreeSchema)),
    });
    const { parser: pTree } = await buildCompiledEffectParser(TreeSchema);
    const tree: Tree = { val: 1, kids: [{ val: 2, kids: [] }] };
    expect(pTree.parse(tree)).toEqual(tree);
    expect(pTree.safeParse({ val: 1, kids: [{ val: "x", kids: [] }] })).toMatchObject({
      ok: false,
      path: "$.kids[0].val",
    });

    // SetFromSelf & MapFromSelf
    const { parser: pSet } = await buildCompiledEffectParser(Schema.ReadonlySetFromSelf(Schema.Int));
    expect(pSet.parse(new Set([1, 2]))).toEqual(new Set([1, 2]));
    expect(pSet.is(new Set(["a"]))).toBe(false);

    const { parser: pMap } = await buildCompiledEffectParser(
      Schema.ReadonlyMapFromSelf({ key: Schema.String, value: Schema.Int }),
    );
    expect(pMap.parse(new Map([["a", 1]]))).toEqual(new Map([["a", 1]]));
    expect(pMap.is(new Map([["a", 1.5]]))).toBe(false);
  });

  test("compileJson + compileStringify + dev-mode runtime wrapper", async () => {
    const S = Schema.Struct({
      op: Schema.Literal("inc"),
      by: Schema.Int,
      tag: Schema.optional(Schema.String),
    });
    const { parser } = await buildCompiledEffectJsonParser(S);
    expect(parser.parse('{"op":"inc","by":3}')).toEqual({ op: "inc", by: 3 });
    expect(() => parser.parse('{"op":"inc","by":"bad"}')).toThrow(TurboSchemaError);
    expect(() => parser.parse("{bad")).toThrow(EffectOptError);

    const { stringify } = await buildCompiledEffectStringifier(S);
    expect(stringify({ op: "inc", by: 3 })).toBe('{"op":"inc","by":3}');
    expect(stringify({ op: "inc", by: 3, tag: "fast" })).toBe('{"op":"inc","by":3,"tag":"fast"}');

    // Dev-mode wrapper delegates cleanly to live Effect Schema
    const devP = compile(S);
    const devJ = compileJson(S);
    const devS = compileStringify(S);
    expect(devP.parse({ op: "inc", by: 2 })).toEqual({ op: "inc", by: 2 });
    expect(devP.safeParse({ op: "inc", by: "no" })).toMatchObject({ ok: false, path: "$.by" });
    expect(devP.is({ op: "inc", by: 2 })).toBe(true);
    expect(devP.is({ op: "inc", by: "no" })).toBe(false);
    expect(devJ.parse('{"op":"inc","by":2}')).toEqual({ op: "inc", by: 2 });
    expect(devJ.safeParse("{bad")).toMatchObject({ ok: false, path: "$" });
    expect(devS({ op: "inc", by: 2 })).toBe('{"op":"inc","by":2}');
  });

  test("strictly rejects arbitrary Schema.filter, Schema.transform, dynamic defaults, fromKey, Option, Declaration, stateful regex", () => {
    expect(() =>
      compileEffectToCode(
        Schema.String.pipe(Schema.filter((s) => s.length % 2 === 0)),
        { target: "parser" },
      ),
    ).toThrow(TurboSchemaCompileError);

    expect(() =>
      compileEffectToCode(
        Schema.transform(Schema.String, Schema.Number, {
          strict: true,
          decode: (s) => s.length,
          encode: (n) => String(n),
        }),
        { target: "parser" },
      ),
    ).toThrow(TurboSchemaCompileError);

    expect(() =>
      compileEffectToCode(
        Schema.Struct({
          r: Schema.optionalWith(Schema.Number, { default: () => Math.random() }),
        }),
        { target: "parser" },
      ),
    ).toThrow(TurboSchemaCompileError);

    expect(() =>
      compileEffectToCode(
        Schema.Struct({
          x: Schema.optionalToRequired(Schema.Number, Schema.Number, {
            decode: (o) => Option.match(o, { onNone: () => 0, onSome: (n) => n + 1 }),
            encode: Option.some,
          }),
        }),
        { target: "parser" },
      ),
    ).toThrow(TurboSchemaCompileError);

    expect(() =>
      compileEffectToCode(
        Schema.Struct({
          a: Schema.propertySignature(Schema.String).pipe(Schema.fromKey("b")),
        }),
        { target: "parser" },
      ),
    ).toThrow(TurboSchemaCompileError);

    expect(() =>
      compileEffectToCode(
        Schema.Struct({
          a: Schema.optionalWith(Schema.Number, { as: "Option" }),
        }),
        { target: "parser" },
      ),
    ).toThrow(TurboSchemaCompileError);

    expect(() =>
      compileEffectToCode(Schema.instanceOf(Uint8Array), { target: "parser" }),
    ).toThrow(TurboSchemaCompileError);

    expect(() =>
      compileEffectToCode(Schema.String.pipe(Schema.pattern(/abc/g)), { target: "parser" }),
    ).toThrow(TurboSchemaCompileError);
  });

  test("fast-check differential oracle vs live effect/Schema (decodeUnknownEither & Schema.is)", async () => {
    const MsgSchema = Schema.Union(
      Schema.Struct({
        _tag: Schema.Literal("cursor"),
        x: Schema.Int.pipe(Schema.greaterThanOrEqualTo(0)),
        y: Schema.Int.pipe(Schema.greaterThanOrEqualTo(0)),
        label: Schema.optionalWith(Schema.Trim, { exact: true }),
      }),
      Schema.Struct({
        _tag: Schema.Literal("patch"),
        rev: Schema.Int.pipe(Schema.greaterThanOrEqualTo(0)),
        weight: Schema.optionalWith(Schema.NumberFromString.pipe(Schema.finite()), {
          default: () => 1,
        }),
        note: Schema.optionalWith(Schema.String, { nullable: true }),
        ops: Schema.NonEmptyArray(
          Schema.Struct({
            op: Schema.Literal("set", "del"),
            key: Schema.String.pipe(Schema.minLength(1), Schema.maxLength(12)),
            val: Schema.NullishOr(Schema.String),
          }),
        ).pipe(Schema.maxItems(4)),
      }),
      Schema.Struct({
        _tag: Schema.Literal("meta"),
        tags: Schema.Record({
          key: Schema.String.pipe(Schema.minLength(2)),
          value: Schema.Finite,
        }),
        pair: Schema.Tuple(Schema.String, Schema.optionalElement(Schema.Boolean)),
      }),
    );

    const { parser: decodeCompiled } = await buildCompiledEffectParser(MsgSchema);
    const { parser: typeCompiled } = await buildCompiledEffectParser(MsgSchema, { side: "type" });
    const { stringify } = await buildCompiledEffectStringifier(MsgSchema);

    const liveDecode = Schema.decodeUnknownEither(MsgSchema);
    const liveIs = Schema.is(MsgSchema);

    const validCursorArb = fc.record(
      {
        _tag: fc.constant("cursor"),
        x: fc.integer({ min: 0, max: 1000 }),
        y: fc.integer({ min: 0, max: 1000 }),
        label: fc.oneof(fc.string({ maxLength: 10 }), fc.constant("  spaced  ")),
      },
      { requiredKeys: ["_tag", "x", "y"] },
    );

    const validPatchArb = fc.record(
      {
        _tag: fc.constant("patch"),
        rev: fc.integer({ min: 0, max: 500 }),
        weight: fc.oneof(
          fc.constant("42"),
          fc.constant(" 3.5 "),
          fc.constant("NaN"),
          fc.constant("bad"),
          fc.constant(undefined),
        ),
        note: fc.oneof(fc.string({ maxLength: 8 }), fc.constant(null), fc.constant(undefined)),
        ops: fc.array(
          fc.record({
            op: fc.constantFrom("set", "del"),
            key: fc.string({ minLength: 1, maxLength: 12 }),
            val: fc.oneof(fc.string({ maxLength: 8 }), fc.constant(null), fc.constant(undefined)),
          }),
          { minLength: 1, maxLength: 4 },
        ),
      },
      { requiredKeys: ["_tag", "rev", "ops"] },
    );

    const validMetaArb = fc.record({
      _tag: fc.constant("meta"),
      tags: fc.dictionary(
        fc.string({ minLength: 1, maxLength: 6 }),
        fc.oneof(fc.double({ noNaN: true, noDefaultInfinity: true }), fc.constant(Number.NaN)),
        { maxKeys: 4 },
      ),
      pair: fc.oneof(
        fc.tuple(fc.string({ maxLength: 6 })),
        fc.tuple(fc.string({ maxLength: 6 }), fc.boolean()),
        fc.tuple(fc.string({ maxLength: 6 }), fc.constant(undefined)),
      ),
    });

    const noisyArb = fc.oneof(
      validCursorArb,
      validPatchArb,
      validMetaArb,
      fc.record({
        _tag: fc.constantFrom("cursor", "patch", "meta", "unknown"),
        x: fc.oneof(fc.integer({ min: -5, max: 5 }), fc.constant(Number.NaN), fc.constant(Infinity), fc.string()),
        y: fc.anything(),
        rev: fc.anything(),
        ops: fc.anything(),
      }),
      fc.anything(),
    );

    fc.assert(
      fc.property(noisyArb, (input) => {
        const ref = liveDecode(input);
        const got = decodeCompiled.safeParse(input);
        const refOk = Either.isRight(ref);
        expect(got.ok).toBe(refOk);
        expect(decodeCompiled.is(input)).toBe(refOk);
        if (refOk && got.ok) {
          expect(got.value).toEqual(ref.right);
          expect(stringify(got.value)).toBe(JSON.stringify(ref.right));
        }

        // Also check Type-side parity (Schema.is)
        expect(typeCompiled.is(input)).toBe(liveIs(input));
      }),
      { numRuns: 400 },
    );
  });
});

describe("@turboschema/effect end-to-end bundling (esbuild + Vite 8)", () => {
  test("explicit @turboschema/effect compile/compileJson/compileStringify strips effect 100%", async () => {
    const dir = await mkdtemp(join(tmpdir(), "effect-opt-e2e-"));
    try {
      const entry = join(dir, "worker.ts");
      await writeFile(
        entry,
        `
import * as Schema from "effect/Schema";
import { compile, compileJson, compileStringify } from "@turboschema/effect";

const Msg = Schema.Union(
  Schema.Struct({ _tag: Schema.Literal("ping"), seq: Schema.Int.pipe(Schema.greaterThanOrEqualTo(0)) }),
  Schema.Struct({ _tag: Schema.Literal("say"), text: Schema.Trim.pipe(Schema.minLength(1)) }),
);

export const parseMsg = compile(Msg);
export const parseMsgJson = compileJson(Msg);
export const stringifyMsg = compileStringify(Msg);
`,
        "utf8",
      );

      // 1. esbuild
      const esb = await esbuild.build({
        entryPoints: [entry],
        bundle: true,
        format: "esm",
        platform: "neutral",
        mainFields: ["module", "main"],
        write: false,
        alias: {
          "@turboschema/runtime": RUNTIME_ENTRY,
          "@turboschema/effect": resolve(REPO_ROOT, "packages/turboschema-effect/dist/index.js"),
        },
        plugins: [turboschemaEsbuild({ runtimeSpecifier: RUNTIME_ENTRY })],
      });
      const code = esb.outputFiles[0]?.text ?? "";
      expect(code).not.toContain("node_modules/effect");
      expect(code).not.toContain("ParseError");
      expect(code).not.toContain("TreeFormatter");
      expect(code).not.toMatch(/\bnew\s+Function\b|\beval\s*\(/);

      const mod = await loadModule(code, dir, "bundle.mjs");
      const parseMsg = mod.parseMsg;
      const parseMsgJson = mod.parseMsgJson;
      const stringifyMsg = mod.stringifyMsg;
      if (!isCompiledParser(parseMsg) || !isCompiledJsonParser(parseMsgJson) || typeof stringifyMsg !== "function") {
        throw new Error("missing compiled exports");
      }

      expect(parseMsg.parse({ _tag: "ping", seq: 7 })).toEqual({ _tag: "ping", seq: 7 });
      expect(parseMsg.parse({ _tag: "say", text: "  hello  " })).toEqual({
        _tag: "say",
        text: "hello",
      });
      expect(parseMsg.safeParse({ _tag: "say", text: "   " })).toMatchObject({
        ok: false,
        path: "$.text",
      });
      expect(parseMsgJson.parse('{"_tag":"ping","seq":2}')).toEqual({ _tag: "ping", seq: 2 });
      expect(stringifyMsg({ _tag: "ping", seq: 2 })).toBe('{"_tag":"ping","seq":2}');

      // 2. Vite 8
      const viteOut = await viteBuild({
        root: dir,
        logLevel: "silent",
        resolve: {
          alias: {
            "@turboschema/runtime": RUNTIME_ENTRY,
            "@turboschema/effect": resolve(REPO_ROOT, "packages/turboschema-effect/dist/index.js"),
          },
        },
        plugins: [turboschema({ runtimeSpecifier: RUNTIME_ENTRY })],
        build: {
          outDir: join(dir, "dist"),
          minify: false,
          lib: { entry, formats: ["es"], fileName: "worker" },
        },
      });
      const first = Array.isArray(viteOut) ? viteOut[0] : viteOut;
      if (!first || !("output" in first)) throw new Error("missing vite output");
      const chunk = first.output.find((o) => o.type === "chunk");
      if (!chunk || chunk.type !== "chunk") throw new Error("missing chunk");
      expect(chunk.code).not.toContain("ParseError");
      expect(chunk.code).not.toContain("TreeFormatter");
      expect(chunk.code).not.toMatch(/\bnew\s+Function\b|\beval\s*\(/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("zero-code-change auto mode: Schema.decodeUnknownSync / Schema.is / Schema.asserts strips effect 100% in esbuild + Vite 8", async () => {
    const dir = await mkdtemp(join(tmpdir(), "effect-auto-e2e-"));
    try {
      await writeFile(
        join(dir, "schemas.ts"),
        `
import * as Schema from "effect/Schema";

export const UserSchema = Schema.Struct({
  id: Schema.UUID,
  name: Schema.Trim.pipe(Schema.minLength(1)),
  role: Schema.Literal("admin", "member"),
  score: Schema.optionalWith(Schema.Int, { default: () => 0 }),
});
`,
        "utf8",
      );

      const entry = join(dir, "worker.ts");
      await writeFile(
        entry,
        `
import { Schema } from "effect";
import { decodeUnknownSync, is } from "effect/Schema";
import { UserSchema } from "./schemas";

const Msg = Schema.Union(
  Schema.Struct({ _tag: Schema.Literal("ping"), seq: Schema.Int.pipe(Schema.greaterThanOrEqualTo(0)) }),
  Schema.Struct({ _tag: Schema.Literal("trim"), text: Schema.Trim }),
);

export const decodeUser = Schema.decodeUnknownSync(UserSchema);
export const decodeUserStrict = decodeUnknownSync(UserSchema, { onExcessProperty: "error" });
export const isMsg = is(Msg);
export const assertMsg: (u: unknown) => asserts u is Schema.Schema.Type<typeof Msg> = Schema.asserts(Msg);
export const decodeMsgImmediate = (x: unknown) => Schema.decodeUnknownSync(Msg)(x);
`,
        "utf8",
      );

      // Baseline unoptimized bundle size (with live `effect`)
      const baseline = await esbuild.build({
        entryPoints: [entry],
        bundle: true,
        minify: true,
        format: "esm",
        platform: "neutral",
        mainFields: ["module", "main"],
        nodePaths: [join(REPO_ROOT, "node_modules")],
        write: false,
      });
      const baselineBytes = Buffer.byteLength(baseline.outputFiles[0]?.text ?? "", "utf8");

      // Optimized esbuild bundle (zero code changes!)
      const esb = await esbuild.build({
        entryPoints: [entry],
        bundle: true,
        minify: false,
        format: "esm",
        platform: "neutral",
        mainFields: ["module", "main"],
        write: false,
        alias: { "@turboschema/runtime": RUNTIME_ENTRY },
        plugins: [turboschemaEsbuild({ runtimeSpecifier: RUNTIME_ENTRY })],
      });
      const code = esb.outputFiles[0]?.text ?? "";
      expect(code).not.toContain("node_modules/effect");
      expect(code).not.toContain("ParseError");
      expect(code).not.toContain("TreeFormatter");
      expect(code).not.toMatch(/\bnew\s+Function\b|\beval\s*\(/);

      // Minified bundle size check: must be orders of magnitude smaller than live `effect`!
      const esbMin = await esbuild.build({
        entryPoints: [entry],
        bundle: true,
        minify: true,
        format: "esm",
        platform: "neutral",
        mainFields: ["module", "main"],
        write: false,
        alias: { "@turboschema/runtime": RUNTIME_ENTRY },
        plugins: [turboschemaEsbuild({ runtimeSpecifier: RUNTIME_ENTRY })],
      });
      const optimizedBytes = Buffer.byteLength(esbMin.outputFiles[0]?.text ?? "", "utf8");
      expect(baselineBytes).toBeGreaterThan(100_000);
      expect(optimizedBytes).toBeLessThan(10_000);
      expect(optimizedBytes).toBeLessThan(baselineBytes * 0.05);

      const mod = await loadModule(code, dir, "auto.mjs");
      const decodeUser = mod.decodeUser;
      const decodeUserStrict = mod.decodeUserStrict;
      const isMsg = mod.isMsg;
      const assertMsg = mod.assertMsg;
      const decodeMsgImmediate = mod.decodeMsgImmediate;
      if (
        typeof decodeUser !== "function" ||
        typeof decodeUserStrict !== "function" ||
        typeof isMsg !== "function" ||
        typeof assertMsg !== "function" ||
        typeof decodeMsgImmediate !== "function"
      ) {
        throw new Error("missing auto-compiled exports");
      }

      const uuid = "550e8400-e29b-41d4-a716-446655440000";
      expect(decodeUser({ id: uuid, name: "  Leo  ", role: "admin", extra: 1 })).toEqual({
        id: uuid,
        name: "Leo",
        role: "admin",
        score: 0,
      });
      expect(() => decodeUserStrict({ id: uuid, name: "Leo", role: "admin", extra: 1 })).toThrow(
        /unrecognized keys/,
      );
      expect(decodeMsgImmediate({ _tag: "trim", text: "  hi  " })).toEqual({
        _tag: "trim",
        text: "hi",
      });
      // Schema.is checks Type side: untrimmed string fails!
      expect(isMsg({ _tag: "trim", text: "  hi  " })).toBe(false);
      expect(isMsg({ _tag: "trim", text: "hi" })).toBe(true);
      expect(isMsg({ _tag: "ping", seq: 4 })).toBe(true);

      // Schema.asserts returns undefined on valid Type-side value and throws on invalid
      expect(assertMsg({ _tag: "ping", seq: 4 })).toBeUndefined();
      expect(() => assertMsg({ _tag: "trim", text: "  hi  " })).toThrow();

      // Vite 8 end-to-end auto bundle
      const viteOut = await viteBuild({
        root: dir,
        logLevel: "silent",
        resolve: { alias: { "@turboschema/runtime": RUNTIME_ENTRY } },
        plugins: [turboschema({ runtimeSpecifier: RUNTIME_ENTRY })],
        build: {
          outDir: join(dir, "dist"),
          minify: false,
          lib: { entry, formats: ["es"], fileName: "worker" },
        },
      });
      const first = Array.isArray(viteOut) ? viteOut[0] : viteOut;
      if (!first || !("output" in first)) throw new Error("missing vite output");
      const chunk = first.output.find((o) => o.type === "chunk");
      if (!chunk || chunk.type !== "chunk") throw new Error("missing chunk");
      expect(chunk.code).not.toContain("ParseError");
      expect(chunk.code).not.toContain("TreeFormatter");
      expect(chunk.code).not.toMatch(/\bnew\s+Function\b|\beval\s*\(/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("auto mode fallback vs onUnsupported: 'error', shadowing safety, and runtime overrideOptions preservation", async () => {
    const dir = await mkdtemp(join(tmpdir(), "effect-auto-fb-"));
    try {
      const entry = join(dir, "mixed.ts");
      const source = `
import * as Schema from "effect/Schema";

const Fast = Schema.Struct({ n: Schema.Int });
const Custom = Schema.String.pipe(Schema.filter((s) => s.startsWith("ok_")));

export const runFast = Schema.decodeUnknownSync(Fast);
export const runCustom = Schema.decodeUnknownSync(Custom);
export const runWithOverride = (x: unknown) => Schema.decodeUnknownSync(Fast)(x, { errors: "all" });
export const runShadowed = (Schema: { decodeUnknownSync(s: string): string }) => Schema.decodeUnknownSync("x");
`;
      await writeFile(entry, source, "utf8");

      // Default fallback: compiles Fast, preserves Custom, runtime overrideOptions, and shadowed param
      const res = await transformSource(source, entry, { runtimeSpecifier: RUNTIME_ENTRY });
      expect(res).not.toBeNull();
      expect(res?.virtualModules.filter((m) => !m.id.includes("/sub-")).length).toBe(1);
      expect(res?.code).toContain("export const runFast = __turboschema_0.parse;");
      expect(res?.code).toContain("export const runCustom = Schema.decodeUnknownSync(Custom);");
      expect(res?.code).toContain('Schema.decodeUnknownSync(Fast)(x, { errors: "all" })');
      expect(res?.code).toContain('Schema.decodeUnknownSync("x")');

      // Strict mode: fails loudly on unsupported Schema.filter
      await expect(
        transformSource(source, entry, {
          runtimeSpecifier: RUNTIME_ENTRY,
          onUnsupported: "error",
        }),
      ).rejects.toThrow(TurboSchemaCompileError);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
