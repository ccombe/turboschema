/**
 * Comprehensive tests for @turboschema/arktype (ArkType frontend for turboschema):
 *  - Unit tests covering ArkType primitives, UTF-16 string bounds, formats, URL/Luhn predicates,
 *    built-in string morphs (trim/lower/upper), exact modulo, finite numbers, Dates, literals,
 *    enums, discriminated unions (O(1) switch), objects (ignore/reject/delete, exact optionals,
 *    exact missing-only defaults, own-keys-only, index/Record), arrays, tuples, Set/Map,
 *    recursive scope() graphs, and strict fail-fast compile errors.
 *  - fast-check differential oracle verifying parity against live ArkType.
 *  - End-to-end esbuild + Vite bundling tests for BOTH explicit @turboschema/arktype macros
 *    AND zero-code-change auto-optimization (Schema(x) + `instanceof type.errors`,
 *    Schema.assert(x), Schema.allows(x), cross-file imports, mixed fallback coexistence),
 *    proving `arktype` is stripped 100% with zero `eval`/`new Function`.
 */

import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { ArkErrors, scope, type } from "arktype";
import * as esbuild from "esbuild";
import * as fc from "fast-check";
import { build as viteBuild } from "vite";
import {
  compile,
  compileJson,
  compileStringify,
  TurboSchemaError,
  type AnyArkTypeSchema,
} from "@turboschema/arktype";
import { compileArkTypeToCode } from "@turboschema/arktype/extractor";
import { turboschemaEsbuild } from "@turboschema/esbuild";
import { TurboSchemaCompileError } from "@turboschema/ir";
import type { CompiledJsonParser, CompiledParser } from "@turboschema/runtime";
import { transformSource } from "@turboschema/transform";
import { turboschema } from "@turboschema/vite";

const REPO_ROOT = resolve(import.meta.dir, "..");
const RUNTIME_ENTRY = resolve(REPO_ROOT, "packages/turboschema-runtime/dist/index.js");
const RUNTIME_URL = pathToFileURL(RUNTIME_ENTRY).href;
const ARKTYPE_OPT_ENTRY = resolve(REPO_ROOT, "packages/turboschema-arktype/dist/index.js");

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

async function loadModule(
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

async function buildCompiledArkParser<S extends AnyArkTypeSchema>(
  schema: S,
): Promise<{ parser: CompiledParser<S["infer"]>; code: string }> {
  const { code } = compileArkTypeToCode(schema, {
    target: "parser",
    runtimeSpecifier: RUNTIME_URL,
  });
  const hash = createHash("sha256").update(code).digest("hex").slice(0, 12);
  const file = join(tmpdir(), `arktype-opt-test-${process.pid}-${++seq}-${hash}.mjs`);
  await writeFile(file, code, "utf8");
  try {
    const mod: unknown = await import(pathToFileURL(file).href);
    if (typeof mod !== "object" || mod === null || !("default" in mod)) {
      throw new Error("emitted module missing default export");
    }
    if (!isCompiledParser<S["infer"]>(mod.default)) {
      throw new Error("invalid default export");
    }
    return { parser: mod.default, code };
  } finally {
    await rm(file, { force: true }).catch(() => {});
  }
}

async function buildCompiledArkJsonParser<S extends AnyArkTypeSchema>(
  schema: S,
): Promise<{ parser: CompiledJsonParser<S["infer"]>; code: string }> {
  const { code } = compileArkTypeToCode(schema, {
    target: "json",
    runtimeSpecifier: RUNTIME_URL,
  });
  const hash = createHash("sha256").update(code).digest("hex").slice(0, 12);
  const file = join(tmpdir(), `arktype-opt-json-${process.pid}-${++seq}-${hash}.mjs`);
  await writeFile(file, code, "utf8");
  try {
    const mod: unknown = await import(pathToFileURL(file).href);
    if (typeof mod !== "object" || mod === null || !("default" in mod)) {
      throw new Error("emitted module missing default export");
    }
    if (!isCompiledJsonParser<S["infer"]>(mod.default)) {
      throw new Error("invalid default export");
    }
    return { parser: mod.default, code };
  } finally {
    await rm(file, { force: true }).catch(() => {});
  }
}

describe("@turboschema/arktype compiler — ArkType parity & semantics", () => {
  test("strings: UTF-16 length, regex, formats, raw URL, creditCard Luhn, built-in trim/lower/upper morphs", async () => {
    const Len2 = type("string == 2");
    const { parser: pLen2 } = await buildCompiledArkParser(Len2);
    expect(pLen2.is("😀")).toBe(Len2.allows("😀"));
    expect(pLen2.is("ab")).toBe(true);
    expect(pLen2.is("abc")).toBe(false);

    const RegexCase = type(/^[a-z]+$/i);
    const { parser: pRe } = await buildCompiledArkParser(RegexCase);
    expect(pRe.is("Hello")).toBe(true);
    expect(pRe.is("123")).toBe(false);

    const Formats = type({
      "+": "reject",
      email: "string.email",
      uuid: "string.uuid.v4",
      ip: "string.ip",
      url: "string.url",
      b64: "string.base64",
      cc: "string.creditCard",
      hex: "string.hex",
    });
    const { parser: pFmt } = await buildCompiledArkParser(Formats);
    const valid = {
      email: "leo@example.com",
      uuid: "550e8400-e29b-41d4-a716-446655440000",
      ip: "2001:db8::1",
      url: " https://cloudflare.com/workers ",
      b64: "SGVsbG8=",
      cc: "4532015112830366",
      hex: "deadBEEF",
    };
    // Zero-copy & raw URL preserved without trimming (exact ArkType semantics)
    expect(pFmt.parse(valid)).toBe(valid);
    expect(pFmt.safeParse({ ...valid, email: "nope" })).toMatchObject({ ok: false, path: "$.email" });
    expect(pFmt.safeParse({ ...valid, cc: "4532015112830367" })).toMatchObject({ ok: false, path: "$.cc" });
    expect(pFmt.safeParse({ ...valid, url: "not-a-url" })).toMatchObject({ ok: false, path: "$.url" });

    // Built-in string morphs + chained post-morph bounds + brand/describe
    const NormCode = type("string.trim").pipe(type("string.lower")).to("2 <= string <= 8").brand("Code").describe("normalized");
    const { parser: pNorm } = await buildCompiledArkParser(NormCode);
    expect(String(pNorm.parse("  AbC  "))).toBe("abc");
    expect(pNorm.is("  a  ")).toBe(false);
    expect(pNorm.is("  123456789  ")).toBe(false);

    const Upper = type("string.upper");
    const { parser: pUpper } = await buildCompiledArkParser(Upper);
    expect(pUpper.parse("abc")).toBe("ABC");
  });

  test("numbers, exact divisor, finite checks, NaN, bigint, Date bounds", async () => {
    const PlainNum = type("number");
    const { parser: pNum } = await buildCompiledArkParser(PlainNum);
    expect(pNum.is(0)).toBe(true);
    expect(pNum.is(Number.NaN)).toBe(false);
    expect(pNum.is(Infinity)).toBe(false);
    expect(pNum.is(-Infinity)).toBe(false);

    const Bounded = type("0 < number <= 100").divisibleBy(5);
    const { parser: pBound } = await buildCompiledArkParser(Bounded);
    expect(pBound.parse(5)).toBe(5);
    expect(pBound.parse(100)).toBe(100);
    expect(pBound.is(0)).toBe(false);
    expect(pBound.is(105)).toBe(false);
    expect(pBound.is(5 + 1e-15)).toBe(false); // exact modulo parity (unlike Zod floatSafeRemainder)

    const Int = type("number.integer");
    const { parser: pInt } = await buildCompiledArkParser(Int);
    expect(pInt.is(42)).toBe(true);
    expect(pInt.is(1.5)).toBe(false);
    expect(pInt.is(Infinity)).toBe(false);

    const NanT = type("number.NaN");
    const { parser: pNan } = await buildCompiledArkParser(NanT);
    expect(pNan.is(Number.NaN)).toBe(true);
    expect(pNan.is(0)).toBe(false);

    const Big = type("bigint");
    const { parser: pBig } = await buildCompiledArkParser(Big);
    expect(pBig.parse(42n)).toBe(42n);
    expect(pBig.is(42)).toBe(false);

    const DateRange = type('d"2020-01-01" <= Date < d"2025-01-01"');
    const { parser: pDate } = await buildCompiledArkParser(DateRange);
    expect(pDate.is(new Date("2020-01-01T00:00:00.000Z"))).toBe(true);
    expect(pDate.is(new Date("2025-01-01T00:00:00.000Z"))).toBe(false);
    expect(pDate.is(new Date(Number.NaN))).toBe(false);
  });

  test("objects: ignore/reject/delete, exact optionals, exact missing-only defaults, own-keys, records", async () => {
    const Strict = type({
      "+": "reject",
      a: "string",
      "b?": "number",
      "c?": "string | undefined",
    });
    const { parser: pStrict } = await buildCompiledArkParser(Strict);

    const ok1 = { a: "hi" };
    expect(pStrict.parse(ok1)).toBe(ok1); // zero-copy
    expect(pStrict.is({ a: "hi", b: undefined })).toBe(false); // ArkType optional is exact!
    expect(pStrict.is({ a: "hi", c: undefined })).toBe(true); // explicit `| undefined` allows it
    expect(pStrict.is({ a: "hi", extra: 1 })).toBe(false);
    // Own-keys-only parity: inherited prototype key is not treated as an undeclared own key
    const withInh = Object.assign(Object.create({ extra: 1 }), { a: "hi" });
    expect(pStrict.is(withInh)).toBe(Strict.allows(withInh));

    // Exact defaults: applied ONLY when key is absent, never mutating input; explicit undefined fails!
    const WithDef = type({
      "+": "delete",
      a: "string",
      role: '"user" | "admin" = "user"',
    });
    const { parser: pDef } = await buildCompiledArkParser(WithDef);
    const rawIn = { a: "leo", extra: true };
    const parsed = pDef.parse(rawIn);
    expect(parsed).toEqual({ a: "leo", role: "user" });
    expect(parsed).not.toBe(rawIn);
    expect("role" in rawIn).toBe(false); // caller input untouched
    expect(pDef.is({ a: "leo", role: undefined })).toBe(false); // explicit undefined rejected!

    // Default ignore (loose) keeps extra keys zero-copy
    const Loose = type({ a: "string" });
    const { parser: pLoose } = await buildCompiledArkParser(Loose);
    const looseIn = { a: "ok", extra: 123 };
    expect(pLoose.parse(looseIn)).toBe(looseIn);

    // Records & catchall index signatures
    const Rec = type.Record("string", "number.integer");
    const { parser: pRec } = await buildCompiledArkParser(Rec);
    expect(pRec.parse({ x: 1, y: 2 })).toEqual({ x: 1, y: 2 });
    expect(pRec.is({ x: 1, constructor: "bad" })).toBe(false);
    expect(pRec.is([1, 2])).toBe(true); // ArkType domain: "object" accepts arrays

    const ObjCatchall = type({ a: "string", "[string]": "string | number" });
    const { parser: pCatch } = await buildCompiledArkParser(ObjCatchall);
    expect(pCatch.parse({ a: "ok", n: 42 })).toEqual({ a: "ok", n: 42 });
    expect(pCatch.is({ a: "ok", bad: true })).toBe(false);
  });

  test("discriminated unions compile to O(1) switch; tuples, arrays, Set, Map, recursive scope()", async () => {
    const Msg = type({ "+": "reject", kind: '"ping"', seq: "number.integer >= 0" }).or({
      "+": "reject",
      kind: '"msg"',
      text: "1 <= string <= 64",
    });
    const { parser: pMsg, code } = await buildCompiledArkParser(Msg);
    expect(code).toContain("switch (v.kind)");

    const ping = { kind: "ping" as const, seq: 7 };
    expect(pMsg.parse(ping)).toBe(ping);
    expect(pMsg.safeParse({ kind: "unknown" })).toMatchObject({ ok: false, path: "$.kind" });

    // Tuples: fixed, exact optional, variadic rest, optional + rest + maxLength
    const Tup = type(["string", "number?", "...", "boolean[]"]).atMostLength(4);
    const { parser: pTup } = await buildCompiledArkParser(Tup);
    expect(pTup.parse(["a"])).toEqual(["a"]);
    expect(pTup.parse(["a", 1, true, false])).toEqual(["a", 1, true, false]);
    expect(pTup.is(["a", undefined])).toBe(false);
    expect(pTup.is(["a", true])).toBe(false);
    expect(pTup.is(["a", 1, true, false, true])).toBe(false);

    // Set & Map
    const Col = type({ s: "Set", m: "Map" });
    const { parser: pCol } = await buildCompiledArkParser(Col);
    expect(pCol.is({ s: new Set([1]), m: new Map([["a", 1]]) })).toBe(true);
    expect(pCol.is({ s: [], m: {} })).toBe(false);

    // Mutually recursive scope() AST
    const $ = scope({
      expr: "lit | add",
      lit: { "+": "reject", kind: '"lit"', val: "number" },
      add: { "+": "reject", kind: '"add"', left: "expr", right: "expr" },
    });
    const { expr } = $.export();
    const { parser: pExpr, code: exprCode } = await buildCompiledArkParser(expr);
    expect(exprCode).toContain("switch (v.kind)");
    const ast: typeof expr.infer = {
      kind: "add",
      left: { kind: "lit", val: 1 },
      right: { kind: "add", left: { kind: "lit", val: 2 }, right: { kind: "lit", val: 3 } },
    };
    expect(pExpr.parse(ast)).toEqual(ast);
    expect(
      pExpr.safeParse({
        kind: "add",
        left: { kind: "lit", val: 1 },
        right: { kind: "lit", val: "bad" },
      }),
    ).toMatchObject({ ok: false, path: "$.right.val" });
  });

  test("compileJson + dev-mode runtime wrapper", async () => {
    const S = type({ "+": "reject", op: '"inc"', by: "number.integer" });
    const { parser } = await buildCompiledArkJsonParser(S);
    expect(parser.parse('{"op":"inc","by":3}')).toEqual({ op: "inc", by: 3 });
    expect(() => parser.parse('{"op":"inc","by":"bad"}')).toThrow(TurboSchemaError);
    expect(parser.safeParse("{bad")).toMatchObject({ ok: false, path: "$" });

    // Dev-mode runtime wrapper delegates to live ArkType
    const devP = compile(S);
    const devJ = compileJson(S);
    const devS = compileStringify(S);
    expect(devP.parse({ op: "inc", by: 2 })).toEqual({ op: "inc", by: 2 });
    expect(devP.safeParse({ op: "inc", by: "x" })).toMatchObject({ ok: false, path: "$.by" });
    expect(devP.is({ op: "inc", by: 2 })).toBe(true);
    expect(devJ.parse('{"op":"inc","by":2}')).toEqual({ op: "inc", by: 2 });
    expect(devS({ op: "inc", by: 2 })).toBe('{"op":"inc","by":2}');
  });

  test("strictly rejects .narrow(), custom morphs/.pipe(), dynamic defaults, unsupported morphs/protos/indices", () => {
    expect(() =>
      compileArkTypeToCode(type("string").narrow((s) => s.startsWith("a")), { target: "parser" }),
    ).toThrow(TurboSchemaCompileError);
    expect(() =>
      compileArkTypeToCode(type("string").pipe((s) => s.length), { target: "parser" }),
    ).toThrow(TurboSchemaCompileError);
    expect(() =>
      compileArkTypeToCode(type({ a: type("string").default(() => "x") }), { target: "parser" }),
    ).toThrow(TurboSchemaCompileError);
    expect(() =>
      compileArkTypeToCode(type("string.json.parse"), { target: "parser" }),
    ).toThrow(TurboSchemaCompileError);
    expect(() =>
      compileArkTypeToCode(type("string.numeric.parse"), { target: "parser" }),
    ).toThrow(TurboSchemaCompileError);
    expect(() =>
      compileArkTypeToCode(type(["...", "string[]", "number"]), { target: "parser" }),
    ).toThrow(TurboSchemaCompileError);
    expect(() =>
      compileArkTypeToCode(type({ "[/^x_/]": "number" }), { target: "parser" }),
    ).toThrow(TurboSchemaCompileError);
    expect(() =>
      compileArkTypeToCode(type("symbol"), { target: "parser" }),
    ).toThrow(TurboSchemaCompileError);
    expect(() =>
      compileArkTypeToCode(type("RegExp"), { target: "parser" }),
    ).toThrow(TurboSchemaCompileError);

    // Identity branding .pipe((s) => s) IS allowed
    expect(() =>
      compileArkTypeToCode(type("string").pipe((s) => s), { target: "parser" }),
    ).not.toThrow();
  });

  test("fast-check differential oracle vs live ArkType", async () => {
    const MsgSchema = type({
      "+": "reject",
      type: '"cursor"',
      x: "0 <= number.integer <= 1000",
      y: "number % 5",
    })
      .or({
        "+": "delete",
        type: '"patch"',
        rev: "number.integer >= 0",
        label: "string.trim = 'none'",
        "note?": "1 <= string <= 12",
        tags: "string[] <= 4",
      })
      .or({
        "+": "reject",
        type: '"pair"',
        tuple: ["string >= 1", "number?", "...", "boolean[]"],
      });

    const { parser } = await buildCompiledArkParser(MsgSchema);

    const arb = fc.oneof(
      fc.record({
        type: fc.constant("cursor"),
        x: fc.oneof(fc.integer({ min: -10, max: 1010 }), fc.double(), fc.constant(Number.NaN)),
        y: fc.oneof(fc.integer({ min: -25, max: 25 }), fc.double({ min: -10, max: 10 })),
      }),
      fc.record({
        type: fc.constant("patch"),
        rev: fc.integer({ min: -2, max: 50 }),
        label: fc.oneof(fc.string({ maxLength: 10 }), fc.constant(undefined)),
        note: fc.oneof(fc.string({ maxLength: 16 }), fc.constant(undefined)),
        tags: fc.array(fc.string({ maxLength: 6 }), { maxLength: 6 }),
        extra: fc.boolean(),
      }),
      fc.record({
        type: fc.constant("patch"),
        rev: fc.integer({ min: 0, max: 20 }),
        tags: fc.array(fc.string({ maxLength: 6 }), { maxLength: 4 }),
      }),
      fc.record({
        type: fc.constant("pair"),
        tuple: fc.oneof(
          fc.tuple(fc.string({ maxLength: 4 })),
          fc.tuple(fc.string({ maxLength: 4 }), fc.oneof(fc.integer(), fc.constant(undefined))),
          fc.tuple(fc.string({ maxLength: 4 }), fc.integer(), fc.boolean(), fc.boolean()),
        ),
      }),
      fc.jsonValue(),
    );

    fc.assert(
      fc.property(arb, (input) => {
        const expected = MsgSchema(input);
        const expectedOk = !(expected instanceof type.errors);
        const actual = parser.safeParse(input);
        expect(actual.ok).toBe(expectedOk);
        if (expectedOk && actual.ok) {
          expect(actual.value).toEqual(expected);
        }
      }),
      { numRuns: 350 },
    );
  });

  test("end-to-end esbuild + Vite bundling: explicit @turboschema/arktype macros strip arktype 100%", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ts-ark-macro-"));
    try {
      const entry = join(dir, "worker.ts");
      await writeFile(
        entry,
        `
import { DurableObject } from "cloudflare:workers";
import { type } from "arktype";
import { compile, compileJson, compileStringify } from "@turboschema/arktype";

const UnusedHelper = type({ unused: "string" });

const EventSchema = type({ "+": "reject", type: '"ping"', seq: "number.integer >= 0" }).or({
  "+": "reject",
  type: '"msg"',
  text: "1 <= string <= 64",
});

export const parseEvent = compile(EventSchema);
export const parseEventJson = compileJson(EventSchema);
export const stringifyEvent = compileStringify(EventSchema);

export class ChatDO extends DurableObject {
  handle(raw: unknown) {
    return parseEvent.safeParse(raw);
  }
}
`,
        "utf8",
      );

      // 1. esbuild
      const esbRes = await esbuild.build({
        entryPoints: [entry],
        bundle: true,
        format: "esm",
        platform: "neutral",
        mainFields: ["module", "main"],
        external: ["cloudflare:workers"],
        write: false,
        alias: {
          "@turboschema/arktype": ARKTYPE_OPT_ENTRY,
          "@turboschema/arktype/runtime": RUNTIME_ENTRY,
          "@turboschema/runtime": RUNTIME_ENTRY,
        },
        plugins: [turboschemaEsbuild({ runtimeSpecifier: RUNTIME_ENTRY })],
      });
      const esbCode = esbRes.outputFiles[0]?.text ?? "";
      expect(esbCode).not.toContain("node_modules/arktype");
      expect(esbCode).not.toContain("ArkErrors");
      expect(esbCode).not.toMatch(/\bnew\s+Function\b|\beval\s*\(/);

      const runnable = esbCode.replace(
        /import\s*\{\s*DurableObject\s*\}\s*from\s*["']cloudflare:workers["'];?/,
        "class DurableObject {}",
      );
      const rawMod = await loadModule(runnable, dir, "bundle.mjs");
      if (
        !isCompiledParser<unknown>(rawMod.parseEvent) ||
        !isCompiledJsonParser<unknown>(rawMod.parseEventJson) ||
        typeof rawMod.stringifyEvent !== "function"
      ) {
        throw new Error("missing compiled arktype exports");
      }
      const ping = { type: "ping", seq: 42 };
      expect(rawMod.parseEvent.parse(ping)).toBe(ping);
      expect(rawMod.parseEvent.is({ type: "ping", seq: -1 })).toBe(false);
      expect(rawMod.parseEventJson.parse('{"type":"msg","text":"hi"}')).toEqual({
        type: "msg",
        text: "hi",
      });
      expect(rawMod.stringifyEvent(ping)).toBe('{"type":"ping","seq":42}');

      // 2. Vite
      const viteOut = await viteBuild({
        root: dir,
        logLevel: "silent",
        resolve: {
          alias: {
            "@turboschema/arktype": ARKTYPE_OPT_ENTRY,
            "@turboschema/arktype/runtime": RUNTIME_ENTRY,
            "@turboschema/runtime": RUNTIME_ENTRY,
          },
        },
        plugins: [turboschema({ runtimeSpecifier: RUNTIME_ENTRY })],
        build: {
          outDir: join(dir, "dist-vite"),
          minify: false,
          lib: { entry, formats: ["es"], fileName: "worker" },
          rollupOptions: { external: ["cloudflare:workers"] },
        },
      });
      const first = Array.isArray(viteOut) ? viteOut[0] : viteOut;
      if (!first || !("output" in first)) throw new Error("missing vite output");
      const chunk = first.output.find((o) => o.type === "chunk");
      if (!chunk || chunk.type !== "chunk") throw new Error("missing vite chunk");
      expect(chunk.code).not.toContain("node_modules/arktype");
      expect(chunk.code).not.toContain("ArkErrors");
      expect(chunk.code).not.toMatch(/\bnew\s+Function\b|\beval\s*\(/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("zero-code-change auto mode: Schema(x) + `instanceof type.errors`, Schema.assert(x), Schema.allows(x), strips arktype 100%", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ts-ark-auto-"));
    try {
      const entry = join(dir, "worker.ts");
      await writeFile(
        entry,
        `
import { ArkErrors, scope, type } from "arktype";

const User = type({
  "+": "reject",
  name: "1 <= string <= 32",
  age: "number.integer >= 0",
  "nick?": "string",
});

const Trimmed = type("string.trim").to("string >= 2");
const { node } = scope({ node: { "+": "reject", val: "number", kids: "node[]" } }).export();

export function checkUser(raw: unknown) {
  const out = User(raw);
  if (out instanceof type.errors) {
    return { ok: false as const, summary: out.summary, issues: [...out] };
  }
  return { ok: true as const, user: out };
}

export function isInvalidInline(raw: unknown) {
  return User(raw) instanceof ArkErrors;
}

export function assertUser(raw: unknown) {
  return User.assert(raw);
}

export function isUser(raw: unknown) {
  return User.allows(raw);
}

export function allowsTrimmed(raw: unknown) {
  return Trimmed.allows(raw);
}

export function parseTree(raw: unknown) {
  return node.assert(raw);
}

export function inlineCall(raw: unknown) {
  return type({ "+": "reject", ok: "boolean" }).assert(raw);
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
      expect(code).not.toContain("node_modules/arktype");
      expect(code).not.toContain("TraversalError");
      expect(code).not.toMatch(/\bnew\s+Function\b|\beval\s*\(/);

      const mod = await loadModule(code, dir, "auto.mjs");
      const checkUser = mod.checkUser;
      const isInvalidInline = mod.isInvalidInline;
      const assertUser = mod.assertUser;
      const isUser = mod.isUser;
      const allowsTrimmed = mod.allowsTrimmed;
      const parseTree = mod.parseTree;
      const inlineCall = mod.inlineCall;
      if (
        typeof checkUser !== "function" ||
        typeof isInvalidInline !== "function" ||
        typeof assertUser !== "function" ||
        typeof isUser !== "function" ||
        typeof allowsTrimmed !== "function" ||
        typeof parseTree !== "function" ||
        typeof inlineCall !== "function"
      ) {
        throw new Error("missing exports");
      }

      const alice = { name: "Alice", age: 30 };
      expect(checkUser(alice)).toEqual({ ok: true, user: alice });
      expect(checkUser({ name: "", age: 30 })).toMatchObject({
        ok: false,
        issues: [{ path: ["name"] }],
      });
      expect(isInvalidInline(alice)).toBe(false);
      expect(isInvalidInline({ name: "", age: 30 })).toBe(true);
      expect(assertUser(alice)).toBe(alice);
      expect(() => assertUser({ name: "Alice", age: -1 })).toThrow(/expected number >= 0/);
      expect(isUser(alice)).toBe(true);
      expect(isUser({ name: "Alice", age: 30, nick: undefined })).toBe(false);
      // ArkType .allows() checks schema.in without running post-morph bounds
      expect(allowsTrimmed("  a  ")).toBe(true);
      expect(allowsTrimmed(123)).toBe(false);
      expect(parseTree({ val: 1, kids: [{ val: 2, kids: [] }] })).toEqual({
        val: 1,
        kids: [{ val: 2, kids: [] }],
      });
      expect(inlineCall({ ok: true })).toEqual({ ok: true });

      // 2. Vite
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
      expect(chunk.code).not.toContain("node_modules/arktype");
      expect(chunk.code).not.toContain("TraversalError");
      expect(chunk.code).not.toMatch(/\bnew\s+Function\b|\beval\s*\(/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("zero-code-change auto mode: cross-file ArkType import strips schemas.ts & arktype to 0 bytes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ts-ark-xfile-"));
    try {
      await writeFile(
        join(dir, "schemas.ts"),
        `
import { type } from "arktype";
export const Task = type({
  "+": "reject",
  id: "string >= 1",
  status: '"open" | "done"',
});
`,
        "utf8",
      );
      const entry = join(dir, "handler.ts");
      await writeFile(
        entry,
        `
import { Task } from "./schemas";

export function validateTask(raw: unknown) {
  return Task.assert(raw);
}
export function isTask(raw: unknown) {
  return Task.allows(raw);
}
`,
        "utf8",
      );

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
      expect(code).not.toContain("node_modules/arktype");
      expect(code).not.toMatch(/\bnew\s+Function\b|\beval\s*\(/);

      const mod = await loadModule(code, dir, "handler.mjs");
      const validateTask = mod.validateTask;
      const isTask = mod.isTask;
      if (typeof validateTask !== "function" || typeof isTask !== "function") {
        throw new Error("missing exports");
      }
      expect(validateTask({ id: "t1", status: "open" })).toEqual({ id: "t1", status: "open" });
      expect(() => validateTask({ id: "t1", status: "bad" })).toThrow();
      expect(isTask({ id: "t1", status: "done" })).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("auto mode mixed file: compiled schema + .narrow() fallback both pass `instanceof type.errors`; onUnsupported: 'error' fails; shadowing safe", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ts-ark-mixed-"));
    try {
      const entry = join(dir, "mixed.ts");
      const source = `
import { type } from "arktype";

const Fast = type({ "+": "reject", n: "number.integer" });
const Custom = type("string").narrow((s) => s.startsWith("ok_"));

export function runFast(x: unknown) {
  const out = Fast(x);
  if (out instanceof type.errors) return { err: out.summary };
  return { ok: out };
}

export function runCustom(x: unknown) {
  const out = Custom(x);
  if (out instanceof type.errors) return { err: out.summary };
  return { ok: out };
}

export function runShadowed(Fast: (s: string) => string, s: string) {
  return Fast(s);
}
`;
      await writeFile(entry, source, "utf8");

      // 1. Default fallback mode: compiles Fast, keeps Custom on live ArkType, preserves shadowing
      const transformed = await transformSource(source, entry, {
        runtimeSpecifier: RUNTIME_ENTRY,
      });
      expect(transformed).not.toBeNull();
      expect(transformed?.virtualModules.filter((m) => !m.id.includes("/sub-")).length).toBe(1);
      expect(transformed?.code).toContain("__turboschema_0.apply(x)");
      expect(transformed?.code).toContain("Custom(x)");
      expect(transformed?.code).toContain("Fast(s)");

      // Execute bundled mixed module to prove BOTH compiled & fallback errors match `instanceof type.errors`!
      const esb = await esbuild.build({
        entryPoints: [entry],
        bundle: true,
        format: "esm",
        platform: "node",
        nodePaths: [join(REPO_ROOT, "node_modules")],
        write: false,
        alias: { "@turboschema/runtime": RUNTIME_ENTRY },
        plugins: [turboschemaEsbuild({ runtimeSpecifier: RUNTIME_ENTRY })],
      });
      const mod = await loadModule(esb.outputFiles[0]?.text ?? "", dir, "mixed.mjs");
      if (
        typeof mod.runFast !== "function" ||
        typeof mod.runCustom !== "function" ||
        typeof mod.runShadowed !== "function"
      ) {
        throw new Error("missing exports");
      }
      expect(mod.runFast({ n: 5 })).toEqual({ ok: { n: 5 } });
      expect(mod.runFast({ n: "nope" })).toMatchObject({ err: expect.stringContaining("$.n") });
      expect(mod.runCustom("ok_1")).toEqual({ ok: "ok_1" });
      expect(mod.runCustom("bad")).toMatchObject({ err: expect.any(String) });
      expect(mod.runShadowed((s: string) => s.toUpperCase(), "hi")).toBe("HI");

      // 2. Strict mode fails build on unsupported .narrow()
      await expect(
        transformSource(source, entry, {
          runtimeSpecifier: RUNTIME_ENTRY,
          onUnsupported: "error",
        }),
      ).rejects.toThrow(TurboSchemaCompileError);

      // Verify ArkErrors import check works too
      expect(type("string")(123) instanceof ArkErrors).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
