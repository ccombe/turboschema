/**
 * Comprehensive tests for @turboschema/yup (Yup v1 frontend for turboschema):
 *  - Unit tests covering Yup v1 primitives, coercion vs strict mode, optional-by-default,
 *    required/defined/nullable/default, string formats & trim/lowercase/uppercase (strict & non-strict),
 *    numbers/booleans/dates, oneOf/notOneOf, mixed, objects (loose, stripUnknown, noUnknown, exact),
 *    arrays, tuples, strictness propagation, lazy recursion, compileJson/compileStringify, and
 *    strict fail-fast TurboSchemaCompileError on unsupported constructs.
 *  - fast-check differential oracle verifying exact parity against live Yup v1
 *    (validateSync, isValidSync, and cast).
 *  - End-to-end esbuild + Vite bundling tests for BOTH explicit @turboschema/yup macros
 *    and zero-code-change auto mode, proving `yup` is stripped 100% with zero eval/new Function.
 */

import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import * as esbuild from "esbuild";
import * as fc from "fast-check";
import { build as viteBuild } from "vite";
import * as yup from "yup";
import { compileIRToCode } from "@turboschema/codegen";
import { turboschemaEsbuild } from "@turboschema/esbuild";
import { TurboSchemaCompileError } from "@turboschema/ir";
import type { CompiledJsonParser, CompiledParser } from "@turboschema/runtime";
import { transformSource } from "@turboschema/transform";
import { turboschema } from "@turboschema/vite";
import { compile, compileJson, compileStringify, TurboSchemaError } from "@turboschema/yup";
import { compileYupToCode, extractYupCastIR, extractYupIR } from "@turboschema/yup/extractor";

const REPO_ROOT = resolve(import.meta.dir, "..");
const RUNTIME_ENTRY = resolve(REPO_ROOT, "packages/turboschema-runtime/dist/index.js");
const RUNTIME_URL = pathToFileURL(RUNTIME_ENTRY).href;
const YUP_OPT_ENTRY = resolve(REPO_ROOT, "packages/turboschema-yup/dist/index.js");

let seq = 0;

function isCompiledParser<T>(val: unknown): val is CompiledParser<T> {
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

function isCompiledJsonParser<T>(val: unknown): val is CompiledJsonParser<T> {
  return (
    typeof val === "object" &&
    val !== null &&
    "parse" in val &&
    typeof val.parse === "function" &&
    "safeParse" in val &&
    typeof val.safeParse === "function"
  );
}

async function importCodeModule(code: string, prefix: string): Promise<unknown> {
  const hash = createHash("sha256").update(code).digest("hex").slice(0, 12);
  const file = join(tmpdir(), `${prefix}-${process.pid}-${++seq}-${hash}.mjs`);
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

async function buildCompiledYupParser<T>(
  schema: yup.ISchema<T>,
): Promise<{ parser: CompiledParser<T>; code: string }> {
  const { code } = compileYupToCode(schema, {
    target: "parser",
    runtimeSpecifier: RUNTIME_URL,
  });
  const def = await importCodeModule(code, "yup-opt-test");
  if (!isCompiledParser<T>(def)) throw new Error("invalid parser export");
  return { parser: def, code };
}

async function buildCompiledYupCastParser<T>(
  schema: yup.ISchema<T>,
): Promise<{ parser: CompiledParser<T>; code: string }> {
  const ir = extractYupCastIR(schema);
  const { code } = compileIRToCode(ir, {
    target: "parser",
    runtimeSpecifier: RUNTIME_URL,
  });
  const def = await importCodeModule(code, "yup-opt-cast");
  if (!isCompiledParser<T>(def)) throw new Error("invalid cast parser export");
  return { parser: def, code };
}

async function buildCompiledYupJsonParser<T>(
  schema: yup.ISchema<T>,
): Promise<{ parser: CompiledJsonParser<T>; code: string }> {
  const { code } = compileYupToCode(schema, {
    target: "json",
    runtimeSpecifier: RUNTIME_URL,
  });
  const def = await importCodeModule(code, "yup-opt-json");
  if (!isCompiledJsonParser<T>(def)) throw new Error("invalid json parser export");
  return { parser: def, code };
}

async function buildCompiledYupStringifier<T>(
  schema: yup.ISchema<T>,
): Promise<{ stringify: (v: T) => string; code: string }> {
  const { code } = compileYupToCode(schema, {
    target: "stringify",
    runtimeSpecifier: RUNTIME_URL,
  });
  const def = await importCodeModule(code, "yup-opt-str");
  if (typeof def !== "function") throw new Error("invalid stringify export");
  return {
    stringify: (v: T): string => String(Reflect.apply(def, undefined, [v])),
    code,
  };
}

async function loadBundleModule(
  code: string,
  dir: string,
  name: string,
): Promise<Record<string, unknown>> {
  const file = join(dir, name);
  await writeFile(file, code, "utf8");
  const mod: unknown = await import(pathToFileURL(file).href);
  if (typeof mod !== "object" || mod === null) throw new Error("expected module object");
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(mod)) out[k] = v;
  return out;
}

describe("@turboschema/yup compiler — Yup v1 semantics & parity", () => {
  test("strings: optional/required/defined/nullable, UTF-16 length, formats, matches, datetime, trim/case", async () => {
    // Optional by default, non-nullable by default, required rejects ""
    const Opt = yup.string();
    const { parser: pOpt } = await buildCompiledYupParser(Opt);
    expect(pOpt.parse(undefined)).toBeUndefined();
    expect(pOpt.parse("")).toBe("");
    expect(pOpt.parse(123)).toBe("123");
    expect(pOpt.parse(true)).toBe("true");
    expect(pOpt.is(null)).toBe(false);
    expect(pOpt.is({})).toBe(false);
    expect(pOpt.is([])).toBe(false);

    const Req = yup.string().required();
    const { parser: pReq } = await buildCompiledYupParser(Req);
    expect(pReq.is("")).toBe(false);
    expect(pReq.is(undefined)).toBe(false);
    expect(pReq.is(null)).toBe(false);
    expect(pReq.parse("a")).toBe("a");

    const Def = yup.string().defined();
    const { parser: pDef } = await buildCompiledYupParser(Def);
    expect(pDef.parse("")).toBe("");
    expect(pDef.is(undefined)).toBe(false);
    expect(pDef.is(null)).toBe(false);

    // .nullable().required() vs .required().nullable()
    const NullThenReq = yup.string().nullable().required();
    const ReqThenNull = yup.string().required().nullable();
    const { parser: pNR } = await buildCompiledYupParser(NullThenReq);
    const { parser: pRN } = await buildCompiledYupParser(ReqThenNull);
    expect(pNR.is(null)).toBe(false);
    expect(pRN.parse(null)).toBeNull();
    expect(pRN.is(undefined)).toBe(false);
    expect(pRN.is("")).toBe(false);

    // UTF-16 length: emoji surrogate pair has .length === 2 in Yup
    const Len2 = yup.string().length(2).required();
    const { parser: pLen2 } = await buildCompiledYupParser(Len2);
    expect(pLen2.is("😀")).toBe(Len2.isValidSync("😀"));
    expect(pLen2.is("ab")).toBe(true);
    expect(pLen2.is("abc")).toBe(false);

    // Formats: email/url allow "" unless required; uuid rejects ""
    const Email = yup.string().email();
    const Url = yup.string().url();
    const Uuid = yup.string().uuid();
    const { parser: pEmail } = await buildCompiledYupParser(Email);
    const { parser: pUrl } = await buildCompiledYupParser(Url);
    const { parser: pUuid } = await buildCompiledYupParser(Uuid);
    expect(pEmail.parse("")).toBe("");
    expect(pEmail.parse("leo@example.com")).toBe("leo@example.com");
    expect(pEmail.is("not-an-email")).toBe(false);
    expect(pUrl.parse("")).toBe("");
    expect(pUrl.parse("https://cloudflare.com/workers")).toBe("https://cloudflare.com/workers");
    expect(pUrl.is("not a url")).toBe(false);
    expect(pUuid.is("")).toBe(false);
    expect(pUuid.parse("550e8400-e29b-41d4-a716-446655440000")).toBe(
      "550e8400-e29b-41d4-a716-446655440000",
    );

    // matches with excludeEmptyString: true vs false
    const M1 = yup.string().matches(/^foo/);
    const M2 = yup.string().matches(/^foo/, { excludeEmptyString: true });
    const { parser: pM1 } = await buildCompiledYupParser(M1);
    const { parser: pM2 } = await buildCompiledYupParser(M2);
    expect(pM1.is("")).toBe(false);
    expect(pM2.parse("")).toBe("");
    expect(pM2.is("bar")).toBe(false);
    expect(pM2.parse("foobar")).toBe("foobar");

    // datetime options (UTC default, allowOffset, precision)
    const DtUtc = yup.string().datetime();
    const DtOff = yup.string().datetime({ allowOffset: true, precision: 3 });
    const { parser: pDtUtc } = await buildCompiledYupParser(DtUtc);
    const { parser: pDtOff } = await buildCompiledYupParser(DtOff);
    expect(pDtUtc.is("2024-01-15T10:20:30Z")).toBe(true);
    expect(pDtUtc.is("2024-01-15T10:20:30+02:00")).toBe(false);
    expect(pDtUtc.is("")).toBe(true);
    expect(pDtOff.is("2024-01-15T10:20:30.123+02:00")).toBe(true);
    expect(pDtOff.is("2024-01-15T10:20:30.12+02:00")).toBe(false);

    // Non-strict trim/lowercase/uppercase transforms vs strict validation
    const Norm = yup.string().trim().lowercase().min(2).max(8).required();
    const { parser: pNorm } = await buildCompiledYupParser(Norm);
    expect(pNorm.parse("  HeLLo  ")).toBe("hello");
    expect(pNorm.is("  a  ")).toBe(false);

    const StrictTrim = yup.string().strict().trim().uppercase().required();
    const { parser: pStrictTrim } = await buildCompiledYupParser(StrictTrim);
    expect(pStrictTrim.parse("HELLO")).toBe("HELLO");
    expect(pStrictTrim.is(" HELLO ")).toBe(false);
    expect(pStrictTrim.is("hello")).toBe(false);
    expect(pStrictTrim.is(123)).toBe(false);
  });

  test("numbers, booleans, dates: coercion vs strict, bounds, integer, isTrue/isFalse", async () => {
    const Num = yup.number().integer().min(0).max(100).required();
    const { parser: pNum } = await buildCompiledYupParser(Num);
    expect(pNum.parse(0)).toBe(0);
    expect(pNum.parse(" 42 ")).toBe(42);
    expect(pNum.is("")).toBe(false);
    expect(pNum.is("12px")).toBe(false);
    expect(pNum.is(true)).toBe(false);
    expect(pNum.is(1.5)).toBe(false);
    expect(pNum.is(Infinity)).toBe(false);
    expect(pNum.is(-1)).toBe(false);

    const PlainNum = yup.number().strict();
    const { parser: pPlainNum } = await buildCompiledYupParser(PlainNum);
    expect(pPlainNum.parse(Infinity)).toBe(Infinity);
    expect(pPlainNum.parse(-Infinity)).toBe(-Infinity);
    expect(pPlainNum.is("42")).toBe(false);
    expect(pPlainNum.is(Number.NaN)).toBe(false);

    const PosNeg = yup.object({
      pos: yup.number().positive().required(),
      neg: yup.number().negative().required(),
    }).strict().exact().required();
    const { parser: pPN } = await buildCompiledYupParser(PosNeg);
    expect(pPN.is({ pos: 1, neg: -1 })).toBe(true);
    expect(pPN.is({ pos: 0, neg: -1 })).toBe(false);
    expect(pPN.is({ pos: 1, neg: 0 })).toBe(false);

    const Bool = yup.boolean().required();
    const { parser: pBool } = await buildCompiledYupParser(Bool);
    expect(pBool.parse(false)).toBe(false);
    expect(pBool.parse("true")).toBe(true);
    expect(pBool.parse("1")).toBe(true);
    expect(pBool.parse(1)).toBe(true);
    expect(pBool.parse("FALSE")).toBe(false);
    expect(pBool.parse(0)).toBe(false);
    expect(pBool.is("yes")).toBe(false);

    const StrictTrue = yup.boolean().strict().isTrue().required();
    const { parser: pST } = await buildCompiledYupParser(StrictTrue);
    expect(pST.parse(true)).toBe(true);
    expect(pST.is(false)).toBe(false);
    expect(pST.is("true")).toBe(false);

    const DateS = yup.date().min("2020-01-01T00:00:00Z").max(new Date("2030-01-01T00:00:00Z")).required();
    const { parser: pDate } = await buildCompiledYupParser(DateS);
    const parsedDate = pDate.parse("2025-06-15T12:00:00Z");
    expect(parsedDate).toBeInstanceOf(Date);
    expect(parsedDate.toISOString()).toBe("2025-06-15T12:00:00.000Z");
    expect(pDate.is("2019-12-31T23:59:59Z")).toBe(false);
    expect(pDate.is("not-a-date")).toBe(false);

    const StrictDate = yup.date().strict().required();
    const { parser: pSD } = await buildCompiledYupParser(StrictDate);
    const d = new Date("2025-01-01T00:00:00Z");
    expect(pSD.parse(d)).toBe(d);
    expect(pSD.is("2025-01-01T00:00:00Z")).toBe(false);
    expect(pSD.is(new Date(Number.NaN))).toBe(false);
  });

  test("oneOf, notOneOf, mixed", async () => {
    const OneOf = yup.string().nullable().oneOf(["admin", "member"]);
    const { parser: pOne } = await buildCompiledYupParser(OneOf);
    expect(pOne.parse("admin")).toBe("admin");
    expect(pOne.parse(null)).toBeNull(); // oneOf skips absent
    expect(pOne.parse(undefined)).toBeUndefined();
    expect(pOne.is("guest")).toBe(false);

    const NotOne = yup.string().nullable().notOneOf(["root", null]);
    const { parser: pNot } = await buildCompiledYupParser(NotOne);
    expect(pNot.parse("leo")).toBe("leo");
    expect(pNot.parse(undefined)).toBeUndefined();
    expect(pNot.is("root")).toBe(false);
    expect(pNot.is(null)).toBe(false); // notOneOf does NOT skip absent

    const MixedReq = yup.mixed().required();
    const { parser: pMix } = await buildCompiledYupParser(MixedReq);
    expect(pMix.parse("")).toBe("");
    expect(pMix.parse(0)).toBe(0);
    expect(pMix.parse(false)).toBe(false);
    expect(pMix.is(null)).toBe(false);
    expect(pMix.is(undefined)).toBe(false);

    const MixedOneOf = yup.mixed().oneOf(["a", 1, true]).required();
    const { parser: pMixOne } = await buildCompiledYupParser(MixedOneOf);
    expect(pMixOne.parse("a")).toBe("a");
    expect(pMixOne.parse(1)).toBe(1);
    expect(pMixOne.parse(true)).toBe(true);
    expect(pMixOne.is("b")).toBe(false);
    expect(pMixOne.is(null)).toBe(false);
    expect(pMixOne.is(undefined)).toBe(false);
  });

  test("objects (loose, stripUnknown, noUnknown, exact zero-copy), defaults, strictness propagation", async () => {
    const Loose = yup.object({ a: yup.string(), b: yup.number().default(10) });
    const { parser: pLoose } = await buildCompiledYupParser(Loose);
    const looseOut: unknown = pLoose.parse({ a: "hi", extra: 99 });
    expect(looseOut).toEqual({ a: "hi", b: 10, extra: 99 });
    // Non-strict omits undefined declared keys
    const noUndef = pLoose.parse({ a: undefined, b: 5 });
    expect(Object.keys(noUndef)).toEqual(["b"]);
    // Non-empty non-strict object defaults undefined -> {} -> applies field defaults
    expect(pLoose.parse(undefined)).toEqual({ b: 10 });
    // Rejects Date / Map / Array
    expect(pLoose.is(new Date())).toBe(false);
    expect(pLoose.is(new Map())).toBe(false);
    expect(pLoose.is([])).toBe(false);

    // noUnknown() without strict strips; noUnknown().strict() rejects!
    const NoUnk = yup.object({ a: yup.string().required() }).noUnknown();
    const { parser: pNoUnk } = await buildCompiledYupParser(NoUnk);
    expect(pNoUnk.parse({ a: "ok", extra: 1 })).toEqual({ a: "ok" });

    const NoUnkStrict = yup.object({ a: yup.string().required() }).noUnknown().strict().required();
    const { parser: pNoUnkStrict } = await buildCompiledYupParser(NoUnkStrict);
    const validObj = { a: "ok" };
    expect(pNoUnkStrict.parse(validObj)).toBe(validObj); // zero-copy!
    expect(pNoUnkStrict.is({ a: "ok", extra: 1 })).toBe(false);

    // exact() rejects unknown keys even in non-strict mode
    const ExactNonStrict = yup.object({ a: yup.number().required() }).exact().required();
    const { parser: pExact } = await buildCompiledYupParser(ExactNonStrict);
    expect(pExact.parse({ a: "42" })).toEqual({ a: 42 });
    expect(pExact.is({ a: "42", extra: 1 })).toBe(false);

    // Strictness propagation: strict field in non-strict object rejects coercion;
    // strict element in non-strict array still casts; strict outer skips defaults!
    const StrictField = yup.object({ a: yup.number().strict().required() }).required();
    const { parser: pSF } = await buildCompiledYupParser(StrictField);
    expect(pSF.is({ a: "1" })).toBe(false);
    expect(pSF.parse({ a: 1 })).toEqual({ a: 1 });

    const StrictInArr = yup.array(yup.number().strict().required()).required();
    const { parser: pSIA } = await buildCompiledYupParser(StrictInArr);
    expect(pSIA.parse(["1", "2"])).toEqual([1, 2]);

    const StrictOuter = yup.object({ a: yup.number().default(5) }).strict();
    const { parser: pSO } = await buildCompiledYupParser(StrictOuter);
    const strictEmpty: unknown = pSO.parse({});
    expect(strictEmpty).toEqual({});
    expect(pSO.parse(undefined)).toBeUndefined();

    // Invalid constant defaults fail on undefined just like live Yup
    const BadDef1 = yup.string().min(5).default("hi");
    const BadDef2 = yup.string().trim().default("  hi  ");
    const { parser: pBD1 } = await buildCompiledYupParser(BadDef1);
    const { parser: pBD2 } = await buildCompiledYupParser(BadDef2);
    expect(pBD1.is(undefined)).toBe(false);
    expect(pBD2.is(undefined)).toBe(false);
    expect(pBD1.parse("hello")).toBe("hello");

    // Mutable defaults produce fresh copies on every parse
    const FreshDef = yup.object({
      tags: yup.array(yup.string().required()).default(["a"]),
    });
    const { parser: pFresh } = await buildCompiledYupParser(FreshDef);
    const r1 = pFresh.parse({});
    const r2 = pFresh.parse({});
    expect(r1.tags).toEqual(["a"]);
    expect(r1.tags).not.toBe(r2.tags);
  });

  test("arrays, tuples (exact length), lazy recursion, compileJson, compileStringify, dev wrapper", async () => {
    const Arr = yup.array(yup.number().integer().required()).min(1).max(3).required();
    const { parser: pArr } = await buildCompiledYupParser(Arr);
    expect(pArr.parse(["1", 2])).toEqual([1, 2]);
    expect(pArr.is([])).toBe(false);
    expect(pArr.is([1, 2, 3, 4])).toBe(false);

    const Tup = yup.tuple([yup.string().required(), yup.number()]).required();
    const { parser: pTup } = await buildCompiledYupParser(Tup);
    expect(pTup.parse(["hi", "42"])).toEqual(["hi", 42]);
    expect(pTup.parse(["hi", undefined])).toEqual(["hi", undefined]);
    expect(pTup.is(["hi"])).toBe(false); // Yup tuple always requires exact length!
    expect(pTup.is(["hi", 1, 2])).toBe(false);

    // Recursive yup.lazy(() => ...)
    interface TreeNode {
      val: number;
      children: TreeNode[];
    }
    const TreeSchema: yup.ObjectSchema<TreeNode> = yup
      .object({
        val: yup.number().integer().required(),
        children: yup.array(yup.lazy(() => TreeSchema)).required(),
      })
      .strict()
      .exact()
      .required();
    const { parser: pTree } = await buildCompiledYupParser(TreeSchema);
    const tree: TreeNode = { val: 1, children: [{ val: 2, children: [] }] };
    expect(pTree.parse(tree)).toEqual(tree);
    expect(pTree.safeParse({ val: 1, children: [{ val: "bad", children: [] }] })).toMatchObject({
      ok: false,
      path: "$.children[0].val",
    });

    // Root-level yup.lazy(() => ...) recursion
    const RootLazyTree: yup.Lazy<TreeNode> = yup.lazy(() =>
      yup
        .object({
          val: yup.number().integer().required(),
          children: yup.array(RootLazyTree).required(),
        })
        .strict()
        .exact()
        .required(),
    );
    const { parser: pRootLazy } = await buildCompiledYupParser(RootLazyTree);
    expect(pRootLazy.parse(tree)).toEqual(tree);
    expect(pRootLazy.is({ val: 1, children: [{ val: 2, children: [{ val: "nope", children: [] }] }] })).toBe(false);

    // compileJson + compileStringify
    const Payload = yup
      .object({
        op: yup.string().oneOf(["inc"]).required(),
        by: yup.number().integer().required(),
      })
      .strict()
      .exact()
      .required();
    const { parser: pJson } = await buildCompiledYupJsonParser(Payload);
    expect(pJson.parse('{"op":"inc","by":3}')).toEqual({ op: "inc", by: 3 });
    expect(() => pJson.parse("{bad")).toThrow(TurboSchemaError);
    expect(pJson.safeParse('{"op":"dec","by":3}')).toMatchObject({ ok: false, path: "$.op" });

    const { stringify } = await buildCompiledYupStringifier(Payload);
    expect(stringify({ op: "inc", by: 3 })).toBe('{"op":"inc","by":3}');

    // Dev-mode runtime wrapper delegates directly to Yup
    const devParser = compile(Payload);
    expect(devParser.parse({ op: "inc", by: 5 })).toEqual({ op: "inc", by: 5 });
    expect(devParser.safeParse({ op: "bad", by: 5 })).toMatchObject({ ok: false, path: "$.op" });
    expect(devParser.is({ op: "inc", by: 5 })).toBe(true);
    expect(devParser.is({ op: "bad", by: 5 })).toBe(false);

    const devJson = compileJson(Payload);
    expect(devJson.parse('{"op":"inc","by":2}')).toEqual({ op: "inc", by: 2 });
    expect(devJson.safeParse("{invalid")).toMatchObject({ ok: false, path: "$" });

    const devStr = compileStringify(Payload);
    expect(devStr({ op: "inc", by: 2 })).toBe('{"op":"inc","by":2}');
  });

  test("strictly rejects custom .test(), .when(), .transform(), yup.ref(), dynamic default, value-dependent lazy, custom mixed, unsupported transforms", () => {
    expect(() =>
      extractYupIR(yup.string().test("even", "must be even", (v) => (v?.length ?? 0) % 2 === 0)),
    ).toThrow(TurboSchemaCompileError);

    // Even a custom test masquerading as a built-in name MUST fail!
    expect(() =>
      extractYupIR(yup.string().test("min", "fake min", () => true)),
    ).toThrow(TurboSchemaCompileError);

    expect(() =>
      extractYupIR(
        yup.object({
          isBig: yup.boolean(),
          count: yup.number().when("isBig", {
            is: true,
            then: (s) => s.min(10),
            otherwise: (s) => s.max(5),
          }),
        }),
      ),
    ).toThrow(TurboSchemaCompileError);

    expect(() =>
      extractYupIR(yup.string().transform((v) => (typeof v === "string" ? v.replace(/a/g, "b") : v))),
    ).toThrow(TurboSchemaCompileError);

    expect(() =>
      extractYupIR(yup.object({ a: yup.number(), b: yup.number().min(yup.ref("a")) })),
    ).toThrow(TurboSchemaCompileError);

    expect(() =>
      extractYupIR(yup.object({ pass: yup.string(), confirm: yup.string().oneOf([yup.ref("pass")]) })),
    ).toThrow(TurboSchemaCompileError);

    expect(() =>
      extractYupIR(yup.string().default(() => "dynamic")),
    ).toThrow(TurboSchemaCompileError);

    expect(() =>
      extractYupIR(yup.lazy((val) => (typeof val === "string" ? yup.string() : yup.number()))),
    ).toThrow(TurboSchemaCompileError);

    expect(() =>
      extractYupIR(yup.mixed((v): v is string => typeof v === "string")),
    ).toThrow(TurboSchemaCompileError);

    expect(() => extractYupIR(yup.number().round("floor"))).toThrow(TurboSchemaCompileError);
    expect(() => extractYupIR(yup.number().truncate())).toThrow(TurboSchemaCompileError);
    expect(() => extractYupIR(yup.string().ensure())).toThrow(TurboSchemaCompileError);
    expect(() => extractYupIR(yup.object({ a: yup.string().strip() }))).toThrow(TurboSchemaCompileError);
    expect(() => extractYupIR(yup.object({ a: yup.string() }).camelCase())).toThrow(TurboSchemaCompileError);
    expect(() => extractYupIR(yup.array(yup.string()).compact())).toThrow(TurboSchemaCompileError);
    expect(() => extractYupIR(yup.string().matches(/abc/g))).toThrow(TurboSchemaCompileError);
  });

  test("fast-check differential oracle vs live Yup v1 (validateSync, isValidSync, and cast)", async () => {
    const schemas: ReadonlyArray<{
      readonly name: string;
      readonly schema: yup.ISchema<unknown> & {
        validateSync(v: unknown): unknown;
        isValidSync(v: unknown): boolean;
        cast(v: unknown): unknown;
      };
      readonly arb: fc.Arbitrary<unknown>;
      readonly testCast?: boolean;
    }> = [
      {
        name: "strict exact object with formats & bounds",
        schema: yup
          .object({
            id: yup.string().uuid().required(),
            email: yup.string().email().required(),
            age: yup.number().integer().min(0).max(150).required(),
            role: yup.string().oneOf(["admin", "member"]).required(),
            active: yup.boolean().required(),
            bio: yup.string().max(40).nullable(),
          })
          .strict()
          .exact()
          .required(),
        arb: fc.oneof(
          fc.record({
            id: fc.constantFrom("550e8400-e29b-41d4-a716-446655440000", "bad", ""),
            email: fc.constantFrom("a@b.co", "nope", ""),
            age: fc.oneof(fc.integer({ min: -5, max: 160 }), fc.double({ noNaN: true }), fc.constant("10")),
            role: fc.constantFrom("admin", "member", "guest"),
            active: fc.oneof(fc.boolean(), fc.constant("true")),
            bio: fc.option(fc.string({ maxLength: 50 }), { nil: null }),
          }),
          fc.record({
            id: fc.constant("550e8400-e29b-41d4-a716-446655440000"),
            email: fc.constant("a@b.co"),
            age: fc.constant(20),
            role: fc.constant("admin"),
            active: fc.constant(true),
            extra: fc.integer(),
          }),
          fc.anything({ maxDepth: 1 }),
        ),
      },
      {
        name: "non-strict coercing object with defaults, trim, stripUnknown",
        schema: yup
          .object({
            name: yup.string().trim().lowercase().min(1).max(20).required(),
            count: yup.number().integer().min(0).default(1),
            flag: yup.boolean().default(false),
            tags: yup.array(yup.string().min(1).required()).max(3).default([]),
          })
          .noUnknown(),
        arb: fc.oneof(
          fc.record(
            {
              name: fc.constantFrom("  Alice  ", "   ", "BOB", 123, "", undefined, null),
              count: fc.constantFrom(0, 5, " 7 ", "bad", -1, 1.5, undefined, null),
              flag: fc.constantFrom(true, false, "true", "0", 1, "nope", undefined),
              tags: fc.constantFrom(["a", "b"], [], [1, 2], ["", "x"], ["a", "b", "c", "d"], undefined),
              extra: fc.constantFrom(1, "ignored", undefined),
            },
            { requiredKeys: [] },
          ),
          fc.constantFrom(undefined, null, 42, "str", []),
        ),
        testCast: true,
      },
      {
        name: "loose object with notOneOf, mixed, tuple, and date",
        schema: yup.object({
          code: yup.string().notOneOf(["banned", "admin"]),
          pair: yup.tuple([yup.string().required(), yup.number().required()]),
          at: yup.date().min(new Date("2020-01-01T00:00:00Z")),
          anyVal: yup.mixed().nullable(),
        }),
        arb: fc.oneof(
          fc.record(
            {
              code: fc.constantFrom("ok", "banned", "admin", undefined, null, 42),
              pair: fc.constantFrom(["x", 1], ["x", "2"], ["x"], ["x", 1, 2], undefined, null),
              at: fc.constantFrom(
                "2024-05-01T00:00:00Z",
                "2019-01-01T00:00:00Z",
                new Date("2025-01-01T00:00:00Z"),
                "bad-date",
                undefined,
                null,
              ),
              anyVal: fc.constantFrom(null, undefined, 0, "", false, { k: 1 }),
              passthrough: fc.constantFrom("keep", undefined, 123),
            },
            { requiredKeys: [] },
          ),
          fc.constantFrom(undefined, null, [], new Date()),
        ),
      },
    ];

    for (const { name, schema, arb, testCast } of schemas) {
      const { parser } = await buildCompiledYupParser(schema);
      const castBuilt = testCast ? await buildCompiledYupCastParser(schema) : null;

      fc.assert(
        fc.property(arb, (input) => {
          // Skip inputs where live Yup's own `.trim()` throws an unhandled TypeError on plain objects
          let yupOk: boolean;
          let yupOut: unknown;
          try {
            yupOut = schema.validateSync(input);
            yupOk = true;
          } catch (err) {
            if (!(err instanceof yup.ValidationError)) return;
            yupOk = false;
          }

          const optRes = parser.safeParse(input);
          expect(optRes.ok, `[${name}] ok mismatch for ${JSON.stringify(input)}`).toBe(yupOk);
          expect(parser.is(input), `[${name}] is() mismatch`).toBe(yupOk);
          expect(schema.isValidSync(input)).toBe(yupOk);

          if (yupOk && optRes.ok) {
            expect(optRes.value).toEqual(yupOut);
            if (
              yupOut !== null &&
              typeof yupOut === "object" &&
              !Array.isArray(yupOut) &&
              !(yupOut instanceof Date) &&
              optRes.value !== null &&
              typeof optRes.value === "object"
            ) {
              expect(Object.keys(optRes.value).sort((a, b) => a.localeCompare(b))).toEqual(
                Object.keys(yupOut).sort((a, b) => a.localeCompare(b)),
              );
            }
          }

          if (castBuilt) {
            let castOk: boolean;
            let castOut: unknown;
            try {
              castOut = schema.cast(input);
              castOk = true;
            } catch {
              castOk = false;
            }
            const optCast = castBuilt.parser.safeParse(input);
            expect(optCast.ok, `[${name}] cast ok mismatch for ${JSON.stringify(input)}`).toBe(castOk);
            if (castOk && optCast.ok) {
              expect(optCast.value).toEqual(castOut);
            }
          }
        }),
        { numRuns: 150 },
      );
    }
  });

  test("end-to-end esbuild + Vite bundling compiles @turboschema/yup macros and strips yup 100%", async () => {
    const dir = await mkdtemp(join(tmpdir(), "yup-opt-e2e-"));
    try {
      const entry = join(dir, "worker.ts");
      await writeFile(
        entry,
        `
import * as yup from "yup";
import { compile, compileJson, compileStringify } from "@turboschema/yup";

const UserSchema = yup.object({
  id: yup.string().uuid().required(),
  name: yup.string().trim().min(1).max(32).required(),
  age: yup.number().integer().min(0).required(),
  role: yup.string().oneOf(["admin", "member"]).default("member"),
}).noUnknown().required();

const StrictPing = yup.object({
  kind: yup.string().oneOf(["ping"]).required(),
  seq: yup.number().integer().min(0).required(),
}).strict().exact().required();

export const parseUser = compile(UserSchema);
export const parsePingJson = compileJson(StrictPing);
export const stringifyPing = compileStringify(StrictPing);
`,
        "utf8",
      );

      // 1. esbuild bundle
      const esb = await esbuild.build({
        entryPoints: [entry],
        bundle: true,
        format: "esm",
        platform: "neutral",
        mainFields: ["module", "main"],
        write: false,
        alias: {
          "@turboschema/yup": YUP_OPT_ENTRY,
          "@turboschema/runtime": RUNTIME_ENTRY,
        },
        plugins: [turboschemaEsbuild({ runtimeSpecifier: RUNTIME_ENTRY })],
      });
      const esbCode = esb.outputFiles[0]?.text ?? "";
      expect(esbCode).not.toContain("ValidationError");
      expect(esbCode).not.toContain("node_modules/yup");
      expect(esbCode).not.toMatch(/\bnew\s+Function\b|\beval\s*\(/);

      const mod = await loadBundleModule(esbCode, dir, "bundle.mjs");
      const parseUser = mod.parseUser;
      const parsePingJson = mod.parsePingJson;
      const stringifyPing = mod.stringifyPing;
      if (
        !isCompiledParser<Record<string, unknown>>(parseUser) ||
        !isCompiledJsonParser<Record<string, unknown>>(parsePingJson) ||
        typeof stringifyPing !== "function"
      ) {
        throw new Error("missing compiled exports");
      }

      expect(
        parseUser.parse({
          id: "550e8400-e29b-41d4-a716-446655440000",
          name: "  Leo  ",
          age: "33",
          extra: "stripped",
        }),
      ).toEqual({
        id: "550e8400-e29b-41d4-a716-446655440000",
        name: "Leo",
        age: 33,
        role: "member",
      });
      expect(parseUser.is({ id: "bad", name: "Leo", age: 33 })).toBe(false);
      expect(parsePingJson.parse('{"kind":"ping","seq":7}')).toEqual({ kind: "ping", seq: 7 });
      expect(stringifyPing({ kind: "ping", seq: 7 })).toBe('{"kind":"ping","seq":7}');

      // 2. Vite production bundle
      const viteOut = await viteBuild({
        root: dir,
        logLevel: "silent",
        resolve: {
          alias: {
            "@turboschema/yup": YUP_OPT_ENTRY,
            "@turboschema/runtime": RUNTIME_ENTRY,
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
      if (!chunk || chunk.type !== "chunk") throw new Error("missing vite chunk");
      expect(chunk.code).not.toContain("ValidationError");
      expect(chunk.code).not.toContain("node_modules/yup");
      expect(chunk.code).not.toMatch(/\bnew\s+Function\b|\beval\s*\(/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("zero-code-change auto mode: validateSync, isValidSync, cast (single-file, named, cross-file) strips yup 100%", async () => {
    const dir = await mkdtemp(join(tmpdir(), "yup-auto-e2e-"));
    try {
      await writeFile(
        join(dir, "schemas.ts"),
        `
import { object, string, number } from "yup";

export const UserSchema = object({
  name: string().trim().min(1).required(),
  age: number().integer().min(0).required(),
}).noUnknown().required();
`,
        "utf8",
      );

      const entry = join(dir, "handler.ts");
      await writeFile(
        entry,
        `
import * as yup from "yup";
import { UserSchema } from "./schemas";

const StrictTag = yup.object({
  tag: yup.string().lowercase().required(),
}).strict().exact().required();

export function validateUser(raw: unknown) {
  return UserSchema.validateSync(raw);
}

export function checkUser(raw: unknown) {
  return UserSchema.isValidSync(raw);
}

export function castUser(raw: unknown) {
  return UserSchema.cast(raw);
}

export function checkStrictTag(raw: unknown) {
  return StrictTag.validateSync(raw);
}

export function inlineCheck(raw: unknown) {
  return yup.string().email().required().isValidSync(raw);
}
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
        alias: { "@turboschema/runtime": RUNTIME_ENTRY },
        plugins: [turboschemaEsbuild({ runtimeSpecifier: RUNTIME_ENTRY })],
      });
      const code = esb.outputFiles[0]?.text ?? "";
      expect(code).not.toContain("ValidationError");
      expect(code).not.toContain("node_modules/yup");
      expect(code).not.toMatch(/\bnew\s+Function\b|\beval\s*\(/);

      const mod = await loadBundleModule(code, dir, "auto-yup.mjs");
      const { validateUser, checkUser, castUser, checkStrictTag, inlineCheck } = mod;
      if (
        typeof validateUser !== "function" ||
        typeof checkUser !== "function" ||
        typeof castUser !== "function" ||
        typeof checkStrictTag !== "function" ||
        typeof inlineCheck !== "function"
      ) {
        throw new Error("missing auto-mode exports");
      }

      expect(validateUser({ name: "  Leo  ", age: "33", extra: true })).toEqual({
        name: "Leo",
        age: 33,
      });
      expect(() => validateUser({ name: "", age: 33 })).toThrow(/\$\.name: string length < 1/);
      expect(checkUser({ name: "Leo", age: 33 })).toBe(true);
      expect(checkUser({ name: "Leo", age: -5 })).toBe(false);

      // cast() casts without running min(0) or empty-string required tests!
      expect(castUser({ name: "  ", age: "-5", extra: 1 })).toEqual({ name: "", age: -5 });
      expect(() => castUser({ name: "Leo", age: "bad" })).toThrow(/\$\.age: expected number/);

      const okTag = { tag: "release" };
      expect(checkStrictTag(okTag)).toBe(okTag); // zero-copy!
      expect(() => checkStrictTag({ tag: "RELEASE" })).toThrow(/\$\.tag: string not toLowerCase/);

      expect(inlineCheck("a@b.co")).toBe(true);
      expect(inlineCheck("")).toBe(false);

      // 2. Vite
      const viteOut = await viteBuild({
        root: dir,
        logLevel: "silent",
        resolve: { alias: { "@turboschema/runtime": RUNTIME_ENTRY } },
        plugins: [turboschema({ runtimeSpecifier: RUNTIME_ENTRY })],
        build: {
          outDir: join(dir, "dist"),
          minify: false,
          lib: { entry, formats: ["es"], fileName: "handler" },
        },
      });
      const first = Array.isArray(viteOut) ? viteOut[0] : viteOut;
      if (!first || !("output" in first)) throw new Error("missing vite output");
      const chunk = first.output.find((o) => o.type === "chunk");
      if (!chunk || chunk.type !== "chunk") throw new Error("missing vite chunk");
      expect(chunk.code).not.toContain("ValidationError");
      expect(chunk.code).not.toContain("node_modules/yup");
      expect(chunk.code).not.toMatch(/\bnew\s+Function\b|\beval\s*\(/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("auto mode skips async validate()/isValid() & options calls, falls back on custom .test(), and respects shadowing", async () => {
    const dir = await mkdtemp(join(tmpdir(), "yup-auto-fallback-"));
    try {
      const file = join(dir, "mixed.ts");
      const source = `
import * as yup from "yup";

const Fast = yup.object({ x: yup.number().integer().required() }).strict().exact().required();
const Custom = yup.string().test("custom", "fail", (v) => v === "ok");

export const fastCheck = (v: unknown) => Fast.validateSync(v);
export const withOpts = (v: unknown) => Fast.validateSync(v, { abortEarly: false });
export const asyncVal = (v: unknown) => Fast.validate(v);
export const asyncIs = (v: unknown) => Fast.isValid(v);
export const customVal = (v: unknown) => Custom.validateSync(v);
export const shadowed = (Fast: { validateSync(v: unknown): unknown }, v: unknown) => Fast.validateSync(v);
`;

      // Default onUnsupported: "fallback" compiles Fast.validateSync(v) and leaves the rest untouched!
      const res = await transformSource(source, file, { runtimeSpecifier: RUNTIME_ENTRY });
      expect(res).not.toBeNull();
      expect(res?.code).toContain("__turboschema_0.parse(v)");
      expect(res?.code).toContain("Fast.validateSync(v, { abortEarly: false })");
      expect(res?.code).toContain("Fast.validate(v)");
      expect(res?.code).toContain("Fast.isValid(v)");
      expect(res?.code).toContain("Custom.validateSync(v)");
      expect(res?.code).toContain("=> Fast.validateSync(v)");

      // onUnsupported: "error" rejects Custom.validateSync(v) with TurboSchemaCompileError
      await expect(
        transformSource(source, file, {
          runtimeSpecifier: RUNTIME_ENTRY,
          onUnsupported: "error",
        }),
      ).rejects.toThrow(TurboSchemaCompileError);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
