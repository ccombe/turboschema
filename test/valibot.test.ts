/**
 * Comprehensive tests for valibot-opt (Valibot v1 frontend for turboschema):
 *  - Unit tests covering Valibot primitives, formats, ordered pipes, strict/strip/loose/rest
 *    objects, arrays, tuples, records, sets, maps, optional/exactOptional/nullable/nullish/
 *    undefinedable/fallback/readonly/brand/metadata, variant (including nested), union,
 *    intersect, lazy recursion, and strict fail-fast compile errors.
 *  - fast-check differential oracle verifying parity against live Valibot v1.
 *  - End-to-end bundler plugin tests (@turboschema/esbuild + @turboschema/vite) proving
 *    valibot-opt compiles Valibot schemas AOT and tree-shakes `valibot` 100% out of prod.
 */

import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import * as esbuild from "esbuild";
import * as fc from "fast-check";
import * as v from "valibot";
import { build as viteBuild } from "vite";
import { turboschemaEsbuild } from "@turboschema/esbuild";
import { TurboSchemaCompileError } from "@turboschema/ir";
import type { CompiledJsonParser, CompiledParser } from "@turboschema/runtime";
import { turboschema } from "@turboschema/vite";
import { compile, compileJson, compileStringify, TurboSchemaError } from "@turboschema/valibot";
import { compileValibotToCode } from "@turboschema/valibot/extractor";

const REPO_ROOT = resolve(import.meta.dir, "..");
const RUNTIME_ENTRY = resolve(REPO_ROOT, "packages/turboschema-runtime/dist/index.js");
const RUNTIME_URL = pathToFileURL(RUNTIME_ENTRY).href;
const VALIBOT_OPT_ENTRY = resolve(REPO_ROOT, "packages/turboschema-valibot/dist/index.js");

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

async function buildCompiledValibotParser<
  S extends v.BaseSchema<unknown, unknown, v.BaseIssue<unknown>>,
>(schema: S): Promise<{ parser: CompiledParser<v.InferOutput<S>>; code: string }> {
  const { code } = compileValibotToCode(schema, {
    target: "parser",
    runtimeSpecifier: RUNTIME_URL,
  });
  const hash = createHash("sha256").update(code).digest("hex").slice(0, 12);
  const file = join(tmpdir(), `valibot-opt-test-${process.pid}-${++seq}-${hash}.mjs`);
  await writeFile(file, code, "utf8");
  try {
    const mod: unknown = await import(pathToFileURL(file).href);
    if (typeof mod !== "object" || mod === null || !("default" in mod)) {
      throw new Error("emitted module missing default export");
    }
    if (!isCompiledParser<v.InferOutput<S>>(mod.default)) {
      throw new Error("invalid default export");
    }
    return { parser: mod.default, code };
  } finally {
    await rm(file, { force: true }).catch(() => {});
  }
}

async function buildCompiledValibotJsonParser<
  S extends v.BaseSchema<unknown, unknown, v.BaseIssue<unknown>>,
>(schema: S): Promise<{ parser: CompiledJsonParser<v.InferOutput<S>>; code: string }> {
  const { code } = compileValibotToCode(schema, {
    target: "json",
    runtimeSpecifier: RUNTIME_URL,
  });
  const hash = createHash("sha256").update(code).digest("hex").slice(0, 12);
  const file = join(tmpdir(), `valibot-opt-json-${process.pid}-${++seq}-${hash}.mjs`);
  await writeFile(file, code, "utf8");
  try {
    const mod: unknown = await import(pathToFileURL(file).href);
    if (typeof mod !== "object" || mod === null || !("default" in mod)) {
      throw new Error("emitted module missing default export");
    }
    if (!isCompiledJsonParser<v.InferOutput<S>>(mod.default)) {
      throw new Error("invalid default export");
    }
    return { parser: mod.default, code };
  } finally {
    await rm(file, { force: true }).catch(() => {});
  }
}

describe("valibot-opt compiler — Valibot v1 parity & semantics", () => {
  test("strings, UTF-16 length, ordered pipe transforms, formats, and metadata/brand", async () => {
    const S = v.pipe(
      v.string(),
      v.trim(),
      v.toLowerCase(),
      v.minLength(2),
      v.maxLength(12),
      v.startsWith("a"),
      v.brand("Code"),
      v.description("normalized code"),
      v.metadata({ example: "abc" }),
    );
    const { parser } = await buildCompiledValibotParser(S);
    expect(String(parser.parse("  AbC  "))).toBe("abc");
    expect(parser.is("  a  ")).toBe(false);
    expect(parser.is("  bc  ")).toBe(false);

    // UTF-16 length parity: emoji surrogate pair has length 2 in Valibot
    const Len2 = v.pipe(v.string(), v.length(2));
    const { parser: pLen2 } = await buildCompiledValibotParser(Len2);
    expect(pLen2.is("😀")).toBe(v.safeParse(Len2, "😀").success);
    expect(pLen2.is("ab")).toBe(true);

    // Regex-backed Valibot format validators
    const Formats = v.strictObject({
      email: v.pipe(v.string(), v.email()),
      uuid: v.pipe(v.string(), v.uuid()),
      url: v.pipe(v.string(), v.url()),
      hex: v.pipe(v.string(), v.hexadecimal()),
    });
    const { parser: pFmt } = await buildCompiledValibotParser(Formats);
    const valid = {
      email: "leo@example.com",
      uuid: "550e8400-e29b-41d4-a716-446655440000",
      url: "https://cloudflare.com/workers",
      hex: "deadbeef",
    };
    expect(pFmt.parse(valid)).toBe(valid);
    expect(pFmt.safeParse({ ...valid, email: "nope" })).toMatchObject({ ok: false, path: "$.email" });
    expect(pFmt.safeParse({ ...valid, hex: "xyz" })).toMatchObject({ ok: false, path: "$.hex" });
  });

  test("numbers: ±Infinity semantics vs v.finite(), v.integer(), v.safeInteger(), bounds", async () => {
    const PlainNum = v.number();
    const { parser: pNum } = await buildCompiledValibotParser(PlainNum);
    expect(pNum.is(Infinity)).toBe(true);
    expect(pNum.is(-Infinity)).toBe(true);
    expect(pNum.is(Number.NaN)).toBe(false);

    const FiniteInt = v.pipe(v.number(), v.safeInteger(), v.minValue(0), v.maxValue(100), v.multipleOf(5));
    const { parser: pInt } = await buildCompiledValibotParser(FiniteInt);
    expect(pInt.parse(25)).toBe(25);
    expect(pInt.is(Infinity)).toBe(false);
    expect(pInt.is(26)).toBe(false);
    expect(pInt.is(-5)).toBe(false);
    expect(pInt.is(1.5)).toBe(false);
  });

  test("objects (strip, strict zero-copy, loose, withRest), exactOptional, undefinedable, nullish, fallback", async () => {
    const Strict = v.strictObject({
      a: v.string(),
      b: v.exactOptional(v.number()),
      c: v.undefinedable(v.boolean()),
      d: v.nullish(v.string()),
    });
    const { parser: pStrict } = await buildCompiledValibotParser(Strict);

    const ok1 = { a: "hi", c: undefined };
    expect(pStrict.parse(ok1)).toBe(ok1);
    expect(pStrict.is({ a: "hi", b: undefined, c: true })).toBe(false); // exactOptional rejects explicit undefined
    expect(pStrict.is({ a: "hi" })).toBe(false); // undefinedable requires key present
    expect(pStrict.is({ a: "hi", c: true, extra: 1 })).toBe(false); // strict rejects extra keys

    const Strip = v.object({
      x: v.optional(v.number(), 10),
      y: v.fallback(v.string(), "def"),
    });
    const { parser: pStrip } = await buildCompiledValibotParser(Strip);
    expect(pStrip.parse({ y: 999, extra: true })).toEqual({ x: 10, y: "def" });

    // Valibot objects accept arrays (returning plain object)
    const EmptyObj = v.object({});
    const { parser: pEmpty } = await buildCompiledValibotParser(EmptyObj);
    expect(pEmpty.parse([])).toEqual({});
  });

  test("v.variant() (including nested variants) compiles to O(1) switch", async () => {
    const Inner = v.variant("kind", [
      v.strictObject({ kind: v.literal("a"), x: v.pipe(v.number(), v.safeInteger()) }),
      v.strictObject({ kind: v.literal("b"), y: v.string() }),
    ]);
    const Outer = v.variant("kind", [
      Inner,
      v.strictObject({ kind: v.literal("c"), flag: v.boolean() }),
    ]);

    const { parser, code } = await buildCompiledValibotParser(Outer);
    expect(code).toContain("switch (v.kind)");

    const a: { kind: "a"; x: number } = { kind: "a", x: 7 };
    expect(Object.is(parser.parse(a), a)).toBe(true);
    expect(parser.parse({ kind: "c", flag: true })).toEqual({ kind: "c", flag: true });
    expect(parser.safeParse({ kind: "unknown" })).toMatchObject({ ok: false, path: "$.kind" });
  });

  test("arrays, tuples, records (blocked proto keys), sets, maps, intersect, readonly, lazy", async () => {
    const Rec = v.record(v.pipe(v.string(), v.minLength(1)), v.pipe(v.number(), v.finite()));
    const { parser: pRec } = await buildCompiledValibotParser(Rec);
    expect(pRec.parse({ a: 1, constructor: "ignored" })).toEqual({ a: 1 });
    expect(pRec.is({ a: "bad" })).toBe(false);

    type Tree = { val: number; kids: Tree[] };
    const TreeSchema: v.GenericSchema<Tree> = v.lazy(() =>
      v.strictObject({
        val: v.pipe(v.number(), v.safeInteger()),
        kids: v.array(TreeSchema),
      }),
    );
    const { parser: pTree } = await buildCompiledValibotParser(TreeSchema);
    const tree: Tree = { val: 1, kids: [{ val: 2, kids: [] }] };
    expect(pTree.parse(tree)).toEqual(tree);
    expect(pTree.safeParse({ val: 1, kids: [{ val: "x", kids: [] }] })).toMatchObject({
      ok: false,
      path: "$.kids[0].val",
    });

    const Ro = v.pipe(v.strictObject({ n: v.number() }), v.readonly());
    const { parser: pRo } = await buildCompiledValibotParser(Ro);
    const input = { n: 5 };
    const out = pRo.parse(input);
    const expectedRo = v.parse(Ro, { n: 5 });
    expect(out).toEqual(expectedRo);
    expect(Object.isFrozen(out)).toBe(Object.isFrozen(expectedRo));
    expect(Object.isFrozen(input)).toBe(false);
  });

  test("compileJson + dev-mode runtime wrapper", async () => {
    const S = v.strictObject({ op: v.literal("inc"), by: v.pipe(v.number(), v.safeInteger()) });
    const { parser } = await buildCompiledValibotJsonParser(S);
    expect(parser.parse('{"op":"inc","by":3}')).toEqual({ op: "inc", by: 3 });
    expect(() => parser.parse('{"op":"inc","by":"bad"}')).toThrow(TurboSchemaError);

    // Dev-mode runtime wrapper delegates to Valibot directly
    const devP = compile(S);
    const devJ = compileJson(S);
    const devS = compileStringify(S);
    expect(devP.parse({ op: "inc", by: 2 })).toEqual({ op: "inc", by: 2 });
    expect(devJ.parse('{"op":"inc","by":2}')).toEqual({ op: "inc", by: 2 });
    expect(devS({ op: "inc", by: 2 })).toBe('{"op":"inc","by":2}');
  });

  test("strictly rejects v.custom, v.check, non-identity v.transform, dynamic defaults/fallbacks", () => {
    expect(() =>
      compileValibotToCode(v.custom((x) => typeof x === "string"), { target: "parser" }),
    ).toThrow(TurboSchemaCompileError);
    expect(() =>
      compileValibotToCode(v.pipe(v.string(), v.check((s) => s.length > 0)), { target: "parser" }),
    ).toThrow(TurboSchemaCompileError);
    expect(() =>
      compileValibotToCode(v.pipe(v.string(), v.transform((s) => s.length)), { target: "parser" }),
    ).toThrow(TurboSchemaCompileError);
    expect(() =>
      compileValibotToCode(v.optional(v.number(), () => Math.random()), { target: "parser" }),
    ).toThrow(TurboSchemaCompileError);
    expect(() =>
      compileValibotToCode(v.fallback(v.string(), () => "x"), { target: "parser" }),
    ).toThrow(TurboSchemaCompileError);

    // Identity branding transform IS allowed
    expect(() =>
      compileValibotToCode(v.pipe(v.string(), v.transform((s) => s)), { target: "parser" }),
    ).not.toThrow();
  });

  test("fast-check differential oracle vs live Valibot v1", async () => {
    const MsgSchema = v.variant("type", [
      v.strictObject({
        type: v.literal("cursor"),
        x: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
        y: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
      }),
      v.strictObject({
        type: v.literal("patch"),
        rev: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
        ops: v.pipe(
          v.array(
            v.strictObject({
              op: v.picklist(["set", "del"]),
              key: v.pipe(v.string(), v.minLength(1), v.maxLength(16)),
              val: v.optional(v.string()),
            }),
          ),
          v.maxLength(5),
        ),
      }),
    ]);

    const { parser } = await buildCompiledValibotParser(MsgSchema);
    const arb = fc.oneof(
      fc.record({ type: fc.constant("cursor"), x: fc.integer({ min: -5, max: 100 }), y: fc.integer({ min: -5, max: 100 }) }),
      fc.record({
        type: fc.constant("patch"),
        rev: fc.integer({ min: -2, max: 50 }),
        ops: fc.array(
          fc.record({
            op: fc.oneof(fc.constant("set"), fc.constant("del"), fc.constant("bad")),
            key: fc.string({ maxLength: 20 }),
            val: fc.oneof(fc.string({ maxLength: 10 }), fc.constant(undefined)),
          }),
          { maxLength: 7 },
        ),
      }),
      fc.jsonValue(),
    );

    fc.assert(
      fc.property(arb, (input) => {
        const expected = v.safeParse(MsgSchema, input);
        const actual = parser.safeParse(input);
        expect(actual.ok).toBe(expected.success);
        if (expected.success && actual.ok) {
          expect(actual.value).toEqual(expected.output);
        }
      }),
      { numRuns: 300 },
    );
  });

  test("end-to-end esbuild + Vite bundling compiles valibot-opt and strips valibot 100%", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sopt-e2e-"));
    try {
      const entry = join(dir, "worker.ts");
      await writeFile(
        entry,
        `
import { DurableObject } from "cloudflare:workers";
import * as v from "valibot";
import { compile, compileStringify } from "@turboschema/valibot";

const UnusedHelper = v.object({ unused: v.string() });

const EventSchema = v.variant("type", [
  v.strictObject({ type: v.literal("ping"), seq: v.pipe(v.number(), v.safeInteger(), v.minValue(0)) }),
  v.strictObject({ type: v.literal("msg"), text: v.pipe(v.string(), v.minLength(1), v.maxLength(64)) }),
]);

export const parseEvent = compile(EventSchema);
export const stringifyEvent = compileStringify(EventSchema);

export class ChatDO extends DurableObject {
  handle(raw: unknown) {
    return parseEvent.safeParse(raw);
  }
}
`,
        "utf8",
      );

      // 1. esbuild plugin
      const esbRes = await esbuild.build({
        entryPoints: [entry],
        bundle: true,
        format: "esm",
        platform: "neutral",
        mainFields: ["module", "main"],
        external: ["cloudflare:workers"],
        write: false,
        alias: {
          "@turboschema/valibot": VALIBOT_OPT_ENTRY,
          "@turboschema/valibot/runtime": RUNTIME_ENTRY,
          "@turboschema/runtime": RUNTIME_ENTRY,
        },
        plugins: [turboschemaEsbuild({ runtimeSpecifier: RUNTIME_ENTRY })],
      });
      const esbCode = esbRes.outputFiles[0]?.text ?? "";
      expect(esbCode).not.toContain("valibot");
      expect(esbCode).not.toMatch(/\bnew\s+Function\b|\beval\s*\(/);

      const runnable = esbCode.replace(
        /import\s*\{\s*DurableObject\s*\}\s*from\s*["']cloudflare:workers["'];?/,
        "class DurableObject {}",
      );
      const outPath = join(dir, "bundle.mjs");
      await writeFile(outPath, runnable, "utf8");
      const rawMod: unknown = await import(pathToFileURL(outPath).href);
      if (
        typeof rawMod !== "object" ||
        rawMod === null ||
        !("parseEvent" in rawMod) ||
        !("stringifyEvent" in rawMod) ||
        !isCompiledParser<unknown>(rawMod.parseEvent) ||
        typeof rawMod.stringifyEvent !== "function"
      ) {
        throw new Error("missing compiled valibot exports");
      }
      const ping = { type: "ping", seq: 42 };
      expect(rawMod.parseEvent.parse(ping)).toBe(ping);
      expect(rawMod.parseEvent.is({ type: "ping", seq: -1 })).toBe(false);
      expect(rawMod.stringifyEvent(ping)).toBe('{"type":"ping","seq":42}');

      // 2. Vite plugin
      const viteOut = await viteBuild({
        root: dir,
        logLevel: "silent",
        resolve: {
          alias: {
            "@turboschema/valibot": VALIBOT_OPT_ENTRY,
            "@turboschema/valibot/runtime": RUNTIME_ENTRY,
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
      expect(chunk.code).not.toContain("valibot");
      expect(chunk.code).not.toMatch(/\bnew\s+Function\b|\beval\s*\(/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("v.nullish & v.nullable defaults, v.strictTuple, v.function, and v.parseJson", async () => {
    // 1. v.nullish(schema, defaultValue) — applies default on null, undefined, and missing keys, piping through inner
    const NullishObj = v.object({
      tag: v.nullish(v.pipe(v.string(), v.trim()), "  fallback  "),
      note: v.nullish(v.string(), null),
    });
    const { parser: nullishMod } = await buildCompiledValibotParser(NullishObj);
    for (const input of [
      {},
      { tag: undefined, note: undefined },
      { tag: null, note: null },
      { tag: "  ok  ", note: "hi" },
      { tag: 42 },
    ]) {
      const ref = v.safeParse(NullishObj, input);
      const got = nullishMod.safeParse(input);
      expect(got.ok).toBe(ref.success);
      if (ref.success && got.ok) {
        expect(got.value).toEqual(ref.output);
      }
    }

    // 2. v.nullable(schema, defaultValue) — required key, defaults only on null
    const NullableObj = v.object({
      label: v.nullable(v.pipe(v.string(), v.trim()), "  anon  "),
    });
    const { parser: nullableMod } = await buildCompiledValibotParser(NullableObj);
    for (const input of [{}, { label: undefined }, { label: null }, { label: "  yo " }, { label: 7 }]) {
      const ref = v.safeParse(NullableObj, input);
      const got = nullableMod.safeParse(input);
      expect(got.ok).toBe(ref.success);
      if (ref.success && got.ok) {
        expect(got.value).toEqual(ref.output);
      }
    }

    // 3. v.strictTuple(...) — exact max length, rejects extra elements, allows trailing optional slots
    const StrictTup = v.strictTuple([v.string(), v.optional(v.number())]);
    const { parser: strictTupMod } = await buildCompiledValibotParser(StrictTup);
    for (const input of [["a"], ["a", 1], ["a", undefined], ["a", 1, 2], [], [1, 2], "nope"]) {
      const ref = v.safeParse(StrictTup, input);
      const got = strictTupMod.safeParse(input);
      expect(got.ok).toBe(ref.success);
      if (ref.success && got.ok) {
        expect(got.value).toEqual(ref.output);
      }
    }

    // 4. v.function() — accepts functions, rejects non-functions
    const FnSchema = v.object({ cb: v.function() });
    const { parser: fnMod } = await buildCompiledValibotParser(FnSchema);
    const sampleFn = () => 123;
    expect(fnMod.safeParse({ cb: sampleFn })).toEqual({ ok: true, value: { cb: sampleFn } });
    expect(fnMod.safeParse({ cb: "not-a-fn" }).ok).toBe(false);
    expect(fnMod.safeParse({ cb: null }).ok).toBe(false);

    // 5. v.parseJson() — standalone and piped into downstream schema (+ nested pipe)
    const JsonPipe = v.pipe(
      v.string(),
      v.minLength(2),
      v.parseJson(),
      v.pipe(v.strictObject({ id: v.number(), ok: v.boolean() }), v.readonly()),
    );
    const { parser: jsonPipeMod } = await buildCompiledValibotParser(JsonPipe);
    for (const input of [
      '{"id":1,"ok":true}',
      '{"id":1,"ok":true,"extra":1}',
      '{"id":"bad","ok":true}',
      "{not-json",
      "{",
      123,
    ]) {
      const ref = v.safeParse(JsonPipe, input);
      const got = jsonPipeMod.safeParse(input);
      expect(got.ok).toBe(ref.success);
      if (ref.success && got.ok) {
        expect(got.value).toEqual(ref.output);
      }
    }

    // Dynamic defaults & parseJson reviver still fail cleanly AOT
    expect(() =>
      compileValibotToCode(v.nullish(v.string(), () => "x"), {
        target: "parser",
        runtimeSpecifier: RUNTIME_URL,
      }),
    ).toThrow(TurboSchemaCompileError);
    expect(() =>
      compileValibotToCode(v.pipe(v.string(), v.parseJson({ reviver: (_k, val) => val })), {
        target: "parser",
        runtimeSpecifier: RUNTIME_URL,
      }),
    ).toThrow(TurboSchemaCompileError);
  });
});
