/**
 * Permanent fuzz & regression test suite for zod-opt:
 *  - Fast randomized differential fuzzing against live Zod v4 (parser, json, stringify)
 *  - AST transform fuzzer for @zod-opt/transform
 *  - Targeted regression tests for every bug discovered during fuzzing
 */

import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { type } from "arktype";
import * as Schema from "effect/Schema";
import * as esbuild from "esbuild";
import fc from "fast-check";
import ts from "typescript";
import * as v from "valibot";
import * as yup from "yup";
import { z } from "zod";
import { compileEffectToCode } from "@turboschema/effect/extractor";
import { TurboSchemaCompileError } from "@turboschema/ir";
import { transformSource } from "@turboschema/transform";
import { compileValibotToCode } from "@turboschema/valibot/extractor";
import {
  runArkTypeAutoBundleFuzzCampaign,
  runArkTypeFuzzCampaign,
  verifyArkTypeSchemaCase,
} from "./arktype.ts";
import { runAutoModeFuzzCampaign } from "./auto.ts";
import {
  runEffectBundledAutoFuzz,
  runEffectFuzzCampaign,
  verifyEffectSchemaCase,
  type AnyEffectSchema,
  type ExcessMode,
} from "./effect.ts";
import { runFuzzCampaign, verifySchemaCase } from "./lib.ts";
import { runTypiaFuzzCampaign, verifyBundledTypiaCases, verifyTypiaTypeCase } from "./typia.ts";
import { runValibotFuzzCampaign, verifyValibotSchemaCase } from "./valibot.ts";
import {
  runYupBundledAutoFuzzCampaign,
  runYupFuzzCampaign,
  verifyYupSchemaCase,
  type AnyYupSchema,
} from "./yup.ts";
import { buildCompiledParser, buildCompiledStringifier } from "../helpers.ts";

z.config({ jitless: true });

const RUNTIME_ENTRY = resolve(import.meta.dir, "../../packages/turboschema-runtime/dist/index.js");
const NODE_MODULES_DIR = resolve(import.meta.dir, "../../node_modules");

function assertNoTsSyntaxErrors(code: string, fileName: string): void {
  const sf = ts.createSourceFile(fileName, code, ts.ScriptTarget.ESNext, true, ts.ScriptKind.TS);
  const rawDiags: unknown = Reflect.get(sf, "parseDiagnostics");
  const diagnostics = Array.isArray(rawDiags) ? rawDiags : [];
  if (diagnostics.length > 0) {
    const msgs = diagnostics.map((d: unknown) => {
      const msg: unknown = typeof d === "object" && d !== null ? Reflect.get(d, "messageText") : String(d);
      return typeof msg === "string" ? msg : ts.flattenDiagnosticMessageText(undefined, "\n");
    });
    throw new Error(`Syntax errors in ${fileName}: ${msgs.join("; ")}\n---\n${code}`);
  }
}

interface ParserLike {
  parse(v: unknown): unknown;
  safeParse(v: unknown): { ok: boolean; value?: unknown };
  is(v: unknown): boolean;
}

interface JsonParserLike {
  parse(s: string): unknown;
  safeParse(s: string): { ok: boolean; value?: unknown };
}

function isParserLike(v: unknown): v is ParserLike {
  return (
    typeof v === "object" &&
    v !== null &&
    typeof Reflect.get(v, "parse") === "function" &&
    typeof Reflect.get(v, "safeParse") === "function" &&
    typeof Reflect.get(v, "is") === "function"
  );
}

function isJsonParserLike(v: unknown): v is JsonParserLike {
  return (
    typeof v === "object" &&
    v !== null &&
    typeof Reflect.get(v, "parse") === "function" &&
    typeof Reflect.get(v, "safeParse") === "function"
  );
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}

async function bundleAndLoadTransformed(
  dir: string,
  fileName: string,
  transformedCode: string,
  virtualModules: ReadonlyArray<{ readonly id: string; readonly code: string }>,
): Promise<{ bundleCode: string; exports: Record<string, unknown> }> {
  const vMap = new Map(virtualModules.map((m) => [m.id, m.code]));
  const entry = join(dir, fileName);
  await writeFile(entry, transformedCode, "utf8");

  const result = await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    format: "esm",
    platform: "node",
    external: ["cloudflare:workers"],
    nodePaths: [NODE_MODULES_DIR],
    write: false,
    alias: {
      "@turboschema/zod/runtime": RUNTIME_ENTRY,
    },
    plugins: [
      {
        name: "zod-opt-test-virtual",
        setup(build) {
          build.onResolve({ filter: /^virtual:(?:turboschema|zod-opt)\// }, (args) => ({
            path: args.path,
            namespace: "zod-opt-v",
          }));
          build.onLoad({ filter: /.*/, namespace: "zod-opt-v" }, (args) => {
            const contents = vMap.get(args.path);
            if (!contents) return null;
            return { contents, loader: "js", resolveDir: dir };
          });
        },
      },
    ],
  });

  const bundleCode = result.outputFiles[0]?.text ?? "";
  expect(bundleCode).not.toMatch(/\bnew\s+Function\b/);
  expect(bundleCode).not.toMatch(/\beval\s*\(/);

  const outPath = join(dir, `out-${Date.now()}-${Math.random().toString(36).slice(2)}.mjs`);
  await writeFile(outPath, bundleCode, "utf8");
  const rawMod: unknown = await import(pathToFileURL(outPath).href);
  if (!isRecord(rawMod)) {
    throw new Error("bundled module did not load as an object");
  }
  return { bundleCode, exports: rawMod };
}

describe("zod-opt randomized differential fuzzer", () => {
  test("random Zod v4 schemas (depth 2) match live Zod v4 across parser, json, and stringify", async () => {
    const failures = await runFuzzCampaign({
      schemaCount: 60,
      inputsPerSchema: 40,
      seed: 20260401,
      maxDepth: 2,
    });
    expect(failures).toEqual([]);
  }, 60_000);

  test("deep nested random Zod v4 schemas (depth 3) match live Zod v4", async () => {
    const failures = await runFuzzCampaign({
      schemaCount: 30,
      inputsPerSchema: 30,
      seed: 20260402,
      maxDepth: 3,
    });
    expect(failures).toEqual([]);
  }, 60_000);

  test("random Valibot v1 schemas (depth 2) match live Valibot v1 across parser, json, and stringify", async () => {
    const failures = await runValibotFuzzCampaign({
      schemaCount: 60,
      inputsPerSchema: 40,
      seed: 20260403,
      maxDepth: 2,
    });
    expect(failures).toEqual([]);
  }, 60_000);

  test("deep nested random Valibot v1 schemas (depth 3) match live Valibot v1", async () => {
    const failures = await runValibotFuzzCampaign({
      schemaCount: 30,
      inputsPerSchema: 30,
      seed: 20260404,
      maxDepth: 3,
    });
    expect(failures).toEqual([]);
  }, 60_000);

  test("random Effect v3 schemas (depth 2) match live effect/Schema across parser, type-side is, json, and stringify", async () => {
    const failures = await runEffectFuzzCampaign({
      schemaCount: 60,
      inputsPerSchema: 40,
      seed: 20260407,
      maxDepth: 2,
    });
    expect(failures).toEqual([]);
  }, 60_000);

  test("deep nested random Effect v3 schemas (depth 3) match live effect/Schema", async () => {
    const failures = await runEffectFuzzCampaign({
      schemaCount: 30,
      inputsPerSchema: 30,
      seed: 20260408,
      maxDepth: 3,
    });
    expect(failures).toEqual([]);
  }, 60_000);

  test("Effect v3 real esbuild-bundled zero-code-change auto-mode matches live effect/Schema with 0 effect bytes", async () => {
    const failures = await runEffectBundledAutoFuzz(20260409);
    expect(failures).toEqual([]);
  }, 90_000);

  test("random ArkType v3 schemas (depth 2) match live ArkType v3 across parser, apply, allows, json, and stringify", async () => {
    const failures = await runArkTypeFuzzCampaign({
      schemaCount: 60,
      inputsPerSchema: 40,
      seed: 20260410,
      maxDepth: 2,
    });
    expect(failures).toEqual([]);
  }, 60_000);

  test("deep nested random ArkType v3 schemas (depth 3) match live ArkType v3", async () => {
    const failures = await runArkTypeFuzzCampaign({
      schemaCount: 30,
      inputsPerSchema: 30,
      seed: 20260411,
      maxDepth: 3,
    });
    expect(failures).toEqual([]);
  }, 60_000);

  test("esbuild-bundled zero-code-change ArkType v3 auto-mode matches live ArkType v3 with 0 arktype bytes and 0 eval/Function", async () => {
    const failures = await runArkTypeAutoBundleFuzzCampaign();
    expect(failures).toEqual([]);
  }, 60_000);

  test("random Yup v1 schemas (depth 2) match live Yup v1 across parser, cast, json, and stringify", async () => {
    const failures = await runYupFuzzCampaign({
      schemaCount: 60,
      inputsPerSchema: 40,
      seed: 20260406,
      maxDepth: 2,
    });
    expect(failures).toEqual([]);
  }, 60_000);

  test("deep nested random Yup v1 schemas (depth 3) match live Yup v1", async () => {
    const failures = await runYupFuzzCampaign({
      schemaCount: 30,
      inputsPerSchema: 30,
      seed: 20260407,
      maxDepth: 3,
    });
    expect(failures).toEqual([]);
  }, 60_000);

  test("Yup v1 zero-code-change esbuild auto-mode bundle matches live Yup with 0 yup bytes and 0 eval/Function", async () => {
    const failures = await runYupBundledAutoFuzzCampaign({
      seed: 20260408,
      caseCount: 10,
    });
    expect(failures).toEqual([]);
  }, 60_000);

  test("random @turboschema/typia TypeScript types (depth 2) match official typia predicates across is/assert/validate/equals/json/stringify + esbuild bundle", async () => {
    const failures = await runTypiaFuzzCampaign({
      schemaCount: 25,
      inputsPerSchema: 40,
      seed: 20260410,
      maxDepth: 2,
      bundleSampleCount: 6,
    });
    expect(failures).toEqual([]);
  }, 60_000);

  test("deep nested random @turboschema/typia TypeScript types (depth 3) match official typia predicates + bundled E2E differential", async () => {
    const failures = await runTypiaFuzzCampaign({
      schemaCount: 15,
      inputsPerSchema: 35,
      seed: 20260411,
      maxDepth: 3,
      bundleSampleCount: 4,
    });
    expect(failures).toEqual([]);

    // Direct single-case + bundled E2E differential check on rich tagged & recursive types
    const bundledFail = await verifyBundledTypiaCases([
      {
        tc: {
          description: "tagged interface + discriminated union",
          declarations: `
            interface User {
              id: string & tags.Format<"uuid">;
              age: number & tags.Type<"int32"> & tags.Minimum<0>;
              score: number & tags.MultipleOf<0.1>;
              born: string & tags.Format<"date">;
              ts: string & tags.Format<"date-time">;
              tags: (string & tags.MinLength<1>)[] & tags.MaxItems<4>;
            }
          `,
          typeExpr: `User`,
          oracle: (v, strict) => {
            if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
            const id = Reflect.get(v, "id");
            const age = Reflect.get(v, "age");
            const score = Reflect.get(v, "score");
            const born = Reflect.get(v, "born");
            const tsVal = Reflect.get(v, "ts");
            const tagsVal = Reflect.get(v, "tags");
            if (id !== "550e8400-e29b-41d4-a716-446655440000") return false;
            if (typeof age !== "number" || !Number.isInteger(age) || age < 0 || age > 2147483647) return false;
            if (score !== 0.3 && score !== 1.0) return false;
            if (born !== "2024-02-29") return false;
            if (tsVal !== "2016-12-31T23:59:60Z") return false;
            if (!Array.isArray(tagsVal) || tagsVal.length > 4 || !tagsVal.every((t) => typeof t === "string" && t.length >= 1)) return false;
            if (strict && Object.keys(v).some((k) => !["id", "age", "score", "born", "ts", "tags"].includes(k))) return false;
            return true;
          },
          sampleArb: fc.constant(null),
        },
        inputs: [
          {
            id: "550e8400-e29b-41d4-a716-446655440000",
            age: 30,
            score: 0.3,
            born: "2024-02-29",
            ts: "2016-12-31T23:59:60Z",
            tags: ["ok"],
          },
          {
            id: "550e8400-e29b-41d4-a716-446655440000",
            age: 30,
            score: 0.3,
            born: "2024-02-29",
            ts: "2016-12-31T23:59:60Z",
            tags: ["ok"],
            extra: 1,
          },
          {
            id: "550e8400-e29b-41d4-a716-446655440000",
            age: 30,
            score: 6.4e-323,
            born: "2024-02-29",
            ts: "2016-12-31T23:59:60Z",
            tags: ["ok"],
          },
          {
            id: "550e8400-e29b-41d4-a716-446655440000",
            age: 30,
            score: 0.3,
            born: "2024-02-29",
            ts: "2024-03-15T12:00:60Z",
            tags: ["ok"],
          },
        ],
      },
    ]);
    expect(bundledFail).toBeNull();

    const singleFail = await verifyTypiaTypeCase(
      {
        description: "float boundary",
        declarations: "",
        typeExpr: `number & tags.Type<"float">`,
        oracle: (v) => typeof v === "number" && Number.isFinite(v) && v >= -34028235e31 && v <= 34028235e31,
        sampleArb: fc.constant(0),
      },
      [3.4028235e38, -3.4028235e38, 3.5e38, Number.NaN, Number.POSITIVE_INFINITY, 0],
    );
    expect(singleFail).toBeNull();
  }, 60_000);
});

describe("zod-opt regression tests for fuzz-discovered bugs", () => {
  test("readonly() never mutates or freezes the caller's input object/array/set/map", async () => {
    const ObjS = z.strictObject({ a: z.number(), tags: z.array(z.string()) }).readonly();
    const ArrS = z.array(z.number()).readonly();
    const SetS = z.set(z.string()).readonly();
    const MapS = z.map(z.string(), z.number()).readonly();
    const DiscS = z
      .discriminatedUnion("type", [
        z.strictObject({ type: z.literal("a"), v: z.number() }),
        z.strictObject({ type: z.literal("b"), v: z.string() }),
      ])
      .readonly();

    const [pObj, pArr, pSet, pMap, pDisc] = await Promise.all([
      buildCompiledParser(ObjS),
      buildCompiledParser(ArrS),
      buildCompiledParser(SetS),
      buildCompiledParser(MapS),
      buildCompiledParser(DiscS),
    ]);

    const objIn = { a: 1, tags: ["x"] };
    const objOut = pObj.parser.parse(objIn);
    expect(Object.isFrozen(objIn)).toBe(false);
    expect(Object.isFrozen(objOut)).toBe(true);
    expect(objOut).toEqual(objIn);

    const arrIn = [1, 2, 3];
    const arrOut = pArr.parser.parse(arrIn);
    expect(Object.isFrozen(arrIn)).toBe(false);
    expect(Object.isFrozen(arrOut)).toBe(true);

    const setIn = new Set(["a"]);
    const setOut = pSet.parser.parse(setIn);
    expect(Object.isFrozen(setIn)).toBe(false);
    expect(Object.isFrozen(setOut)).toBe(true);

    const mapIn = new Map([["k", 1]]);
    const mapOut = pMap.parser.parse(mapIn);
    expect(Object.isFrozen(mapIn)).toBe(false);
    expect(Object.isFrozen(mapOut)).toBe(true);

    const discIn = { type: "a" as const, v: 42 };
    const discOut = pDisc.parser.parse(discIn);
    expect(Object.isFrozen(discIn)).toBe(false);
    expect(Object.isFrozen(discOut)).toBe(true);

    const { parser: pAnyRo } = await buildCompiledParser(z.any().readonly());
    const reIn = /abc/i;
    const reOut = pAnyRo.parse(reIn);
    expect(Object.isFrozen(reIn)).toBe(false);
    expect(Object.isFrozen(reOut)).toBe(true);
    expect(reOut).toBeInstanceOf(RegExp);
  });

  test("__proto__ stripping & rejection matches Zod v4 across object, strictObject, looseObject, catchall, record, and intersection", async () => {
    const protoOwn = Object.defineProperty({}, "__proto__", {
      value: { polluted: true },
      enumerable: true,
      configurable: true,
      writable: true,
    });
    const protoNum = Object.defineProperty({}, "__proto__", {
      value: 42,
      enumerable: true,
      configurable: true,
      writable: true,
    });
    const declaredProtoShape: Record<string, z.ZodType> = {};
    Object.defineProperty(declaredProtoShape, "__proto__", {
      value: z.number(),
      enumerable: true,
      configurable: true,
      writable: true,
    });

    const cases: Array<[string, z.ZodType, unknown[]]> = [
      ["strictObject({})", z.strictObject({}), [protoOwn, {}]],
      ["looseObject({})", z.looseObject({}), [protoOwn, {}]],
      ["catchall", z.object({}).catchall(z.number()), [protoOwn, { a: 1 }]],
      ["declared __proto__ strip", z.object(declaredProtoShape), [protoNum, {}]],
      ["declared __proto__ strict", z.strictObject(declaredProtoShape), [protoNum, {}]],
      ["record(string, number)", z.record(z.string(), z.number()), [protoOwn, { a: 1 }]],
      ["partialRecord(literal, number)", z.partialRecord(z.literal(["k1"]), z.number()), [protoOwn, { k1: 1 }]],
      ["record(trim, number) normalizing to __proto__", z.record(z.string().trim(), z.number()), [{ " __proto__ ": 1, a: 2 }]],
      [
        "strictObject wrapping partialRecord with __proto__",
        z.strictObject({ payload: z.partialRecord(z.string().min(1), z.never()) }),
        [{ payload: protoOwn }, { payload: {} }],
      ],
    ];

    for (const [desc, schema, inputs] of cases) {
      const failure = await verifySchemaCase({ description: desc, schema, sampleArb: fc.constant(null) }, inputs);
      expect(failure).toBeNull();
    }
  });

  test("object property optionality ladder (optin/optout) matches Zod v4 for undefined, void, any, unknown, coerce, optional, default, catch, nonoptional", async () => {
    const schemas: Array<[string, z.ZodType]> = [
      ["undefined", z.object({ k: z.undefined() })],
      ["void", z.object({ k: z.void() })],
      ["any", z.object({ k: z.any() })],
      ["unknown", z.object({ k: z.unknown() })],
      ["literal(undefined)", z.object({ k: z.literal(undefined) })],
      ["coerce.string", z.object({ k: z.coerce.string() })],
      ["optional(default)", z.object({ k: z.string().default("x").optional() })],
      ["default(optional)", z.object({ k: z.string().optional().default("x") })],
      ["nonoptional(default)", z.object({ k: z.string().default("x").nonoptional() })],
      ["nonoptional(optional)", z.object({ k: z.string().optional().nonoptional() })],
      ["catch(string)", z.object({ k: z.string().catch("fb") })],
      ["catch(optional)", z.object({ k: z.string().optional().catch("fb") })],
      ["strict undefined", z.strictObject({ k: z.undefined() })],
      ["strict optional(default)", z.strictObject({ k: z.string().default("x").optional() })],
    ];

    const inputs = [{}, { k: undefined }, { k: "hi" }, { k: 123 }];
    for (const [desc, schema] of schemas) {
      const failure = await verifySchemaCase({ description: desc, schema, sampleArb: fc.constant(null) }, inputs);
      expect(failure).toBeNull();
    }
  });

  test("string codePointLength handles surrogate pairs/emoji in min/max/length", async () => {
    const S = z.object({
      a: z.string().min(2),
      b: z.string().max(2),
      c: z.string().length(2),
    });
    const inputs = [
      { a: "🚀", b: "🚀", c: "🚀" },
      { a: "🚀🚀", b: "🚀🚀", c: "🚀🚀" },
      { a: "a🚀", b: "🚀🚀🚀", c: "ab" },
      { a: "ab", b: "a🚀", c: "a🚀" },
    ];
    const failure = await verifySchemaCase({ description: "emoji lengths", schema: S, sampleArb: fc.constant(null) }, inputs);
    expect(failure).toBeNull();
  });

  test("string formats: httpUrl, ipv6, cidrv6, base64, base64url, jwt, creditCard, iban match Zod v4", async () => {
    const cases: Array<[string, z.ZodType, unknown[]]> = [
      ["httpUrl", z.httpUrl(), ["https://example.com", "http://example.com/a", "http:example.com", "https:/bad", "ftp://example.com"]],
      ["ipv6", z.ipv6(), ["::1", "2001:db8::1", "::1\n", "::@1\\", "127.0.0.1"]],
      ["cidrv6", z.cidrv6(), ["2001:db8::/32", "::1/128", "::1/129", "::1/01", "::1\n/64"]],
      ["base64", z.base64(), ["", "dGVzdA==", "YWJj", "abc", "dGVz\ndA=="]],
      ["base64url", z.base64url(), ["", "dGVzdA", "a", "ab-_12", "bad+/"]],
      ["jwt", z.jwt(), ["eyJhbGciOiJIUzI1NiJ9.e30.sig", "e30.e30.sig", "eyJ0eXAiOiJOT1QiLCJhbGciOiJIUzI1NiJ9.e30.sig", "a.b"]],
      ["creditCard", z.creditCard(), ["4111111111111111", "4111-1111-1111-1111", "4111111111111112", "123"]],
      ["iban", z.iban(), ["DE89370400440532013000", "GB82WEST12345698765432", "DE89370400440532013001", "DE00370400440532013000"]],
    ];

    for (const [desc, schema, inputs] of cases) {
      const failure = await verifySchemaCase({ description: desc, schema, sampleArb: fc.constant(null) }, inputs);
      expect(failure).toBeNull();
    }
  });

  test("inherited prototype properties, sparse arrays, trailing optional tuples, and exhaustive records match Zod v4", async () => {
    const inherited: Record<string, unknown> = Object.create({ a: "inherited", extra: 1 });
    const sparse = new Array<unknown>(3);
    sparse[0] = "a";
    sparse[2] = "c";

    const cases: Array<[string, z.ZodType, unknown[]]> = [
      ["strictObject({}) on inherited", z.strictObject({}), [inherited, {}]],
      ["looseObject({}) on inherited", z.looseObject({}), [inherited, {}]],
      ["catchall on inherited", z.object({}).catchall(z.string()), [inherited, {}]],
      ["partialRecord on inherited", z.partialRecord(z.string(), z.number()), [inherited, {}]],
      ["array(optional) on sparse array", z.array(z.string().optional()), [sparse, ["a", undefined, "c"]]],
      ["tuple trailing optional/default", z.tuple([z.string(), z.number().default(5), z.boolean().optional()]), [["a"], ["a", 2], ["a", 2, true], []]],
      ["tuple([undefined], rest) on []", z.tuple([z.undefined()], z.number()), [[], [undefined], [undefined, 1], ["bad"]]],
      ["exhaustive record with undefined value", z.record(z.enum(["a", "b"]), z.string().optional()), [{}, { a: "x" }, { a: "x", b: "y" }, { a: "x", c: "z" }]],
      ["set trim with min/max/size", z.set(z.string().trim()).min(2).max(2), [new Set(["a", " a "]), new Set(["a", "b"]), new Set(["a", "b", " a "])]],
      ["map trim with min/max/size", z.map(z.string().trim(), z.number()).min(2).max(2), [new Map([["a", 1], [" a ", 2]]), new Map([["a", 1], ["b", 2]])]],
      ["intersection strict + strict", z.intersection(z.strictObject({ a: z.string() }), z.strictObject({ b: z.number() })), [{ a: "hi", b: 1 }, { a: "hi", b: 1, c: 2 }]],
      ["intersection strict + record", z.intersection(z.strictObject({ a: z.string() }), z.record(z.enum(["b", "c"]), z.number())), [{ a: "hi", b: 1, c: 2 }, { a: "hi", b: 1, c: 2, d: 3 }]],
      ["intersection strict + open record", z.intersection(z.strictObject({ a: z.string() }), z.record(z.string().startsWith("k_"), z.number())), [{ a: "hi", k_1: 1 }, { a: "hi", k_1: 1, bad: 2 }]],
    ];

    for (const [desc, schema, inputs] of cases) {
      const failure = await verifySchemaCase({ description: desc, schema, sampleArb: fc.constant(null) }, inputs);
      expect(failure).toBeNull();
    }
  });

  test("stringifier handles undefined/any/function/toString/Invalid Date/extra-key catch/default safely", async () => {
    const S1 = z.object({
      toString: z.string().optional(),
      u: z.undefined(),
      a: z.any(),
      d: z.date().default(new Date(Number.NaN)),
    });
    const f1 = await verifySchemaCase(
      { description: "stringify tricky object", schema: S1, sampleArb: fc.constant(null) },
      [{ u: undefined, a: () => 1 }, { u: undefined, a: "ok", toString: "own" }],
    );
    expect(f1).toBeNull();

    const S2 = z.array(z.union([z.string(), z.undefined()]));
    const { stringify: s2 } = await buildCompiledStringifier(S2);
    expect(JSON.parse(s2(["a", undefined, "b"]))).toEqual(["a", null, "b"]);

    const emptyObj: z.ZodType = z.object({});
    const S3 = emptyObj.catch(() => ({ fallback: [1, 2] }));
    const { stringify: s3 } = await buildCompiledStringifier(S3);
    expect(JSON.parse(s3({ fallback: [1, 2] }))).toEqual({ fallback: [1, 2] });
  });

  test("strictObject (0, 1, 3, 6, 7, 10 keys) & looseObject handle non-enumerable own props, extra keys, min(1) emoji, and folded stringify", async () => {
    const makeStrict = (n: number) => {
      const shape: Record<string, z.ZodType> = {};
      for (let i = 0; i < n; i++) shape[`k${i}`] = z.string().min(1);
      return z.strictObject(shape);
    };

    for (const count of [0, 1, 3, 6, 7, 10]) {
      const schema = makeStrict(count);
      const valid: Record<string, unknown> = {};
      const withNonEnum: Record<string, unknown> = {};
      const withNonEnumAndExtra: Record<string, unknown> = {};
      for (let i = 0; i < count; i++) {
        valid[`k${i}`] = i === 0 ? "🚀" : `v${i}`;
        if (i === 0) {
          Object.defineProperty(withNonEnum, `k${i}`, { value: "🚀", enumerable: false, configurable: true, writable: true });
          Object.defineProperty(withNonEnumAndExtra, `k${i}`, { value: "🚀", enumerable: false, configurable: true, writable: true });
        } else {
          withNonEnum[`k${i}`] = `v${i}`;
          withNonEnumAndExtra[`k${i}`] = `v${i}`;
        }
      }
      withNonEnumAndExtra["extra"] = "bypass-attempt";
      const withExtra = { ...valid, extra: "boom" };
      const withEmptyEmoji = count > 0 ? { ...valid, k0: "" } : { extra: 1 };

      const failure = await verifySchemaCase(
        { description: `strictObject(${count} keys)`, schema, sampleArb: fc.constant(null) },
        [valid, withNonEnum, withNonEnumAndExtra, withExtra, withEmptyEmoji, {}],
      );
      expect(failure).toBeNull();
    }

    // Loose object with non-enumerable own declared key materializes enumerable key matching Zod v4
    const Loose = z.looseObject({ a: z.string(), b: z.number() });
    const looseNonEnum: Record<string, unknown> = { b: 2, extra: true };
    Object.defineProperty(looseNonEnum, "a", { value: "hi", enumerable: false, configurable: true, writable: true });
    expect(
      await verifySchemaCase(
        { description: "looseObject non-enum", schema: Loose, sampleArb: fc.constant(null) },
        [looseNonEnum, { a: "hi", b: 2 }],
      ),
    ).toBeNull();

    // Folded leading-required + optional-trailing + proto-key stringify parity
    const Folded = z.object({
      req1: z.string().min(1),
      req2: z.number(),
      opt1: z.string().optional(),
      toString: z.string().optional(),
      req3: z.boolean(),
      opt2: z.number().optional(),
    });
    expect(
      await verifySchemaCase(
        { description: "folded leading-required stringify", schema: Folded, sampleArb: fc.constant(null) },
        [
          { req1: "🚀", req2: 42, req3: true },
          { req1: "a", req2: -0, opt1: "x", req3: false, opt2: 1 },
          { req1: "a", req2: 1, toString: "own", req3: true },
        ],
      ),
    ).toBeNull();
  });

  test("Valibot v1 regressions: nested pipe, url raw, exact multipleOf, readonly, shallow optionality, fallback, record, tuple, set, intersect", async () => {
    const protoOwn = Object.defineProperty({}, "__proto__", {
      value: "bad",
      enumerable: true,
      configurable: true,
      writable: true,
    });
    const declaredProtoEntries: Record<string, v.BaseSchema<unknown, unknown, v.BaseIssue<unknown>>> = {};
    Object.defineProperty(declaredProtoEntries, "__proto__", {
      value: v.number(),
      enumerable: true,
      configurable: true,
      writable: true,
    });
    const inherited: Record<string, unknown> = Object.create({ a: "inh", extra: 1 });
    const strict7 = v.strictObject({
      k0: v.string(),
      k1: v.string(),
      k2: v.string(),
      k3: v.string(),
      k4: v.string(),
      k5: v.string(),
      k6: v.string(),
    });
    const nonEnum7: Record<string, unknown> = { k1: "1", k2: "2", k3: "3", k4: "4", k5: "5", k6: "6", extra: "bad" };
    Object.defineProperty(nonEnum7, "k0", { value: "0", enumerable: false, configurable: true, writable: true });

    const cases: Array<[string, v.BaseSchema<unknown, unknown, v.BaseIssue<unknown>>, unknown[]]> = [
      [
        "nested v.pipe(v.pipe(date, gt, lt), readonly)",
        v.pipe(
          v.pipe(v.date(), v.gtValue(new Date("2020-01-01T00:00:00Z")), v.ltValue(new Date("2030-01-01T00:00:00Z"))),
          v.readonly(),
        ),
        [new Date("2019-01-01T00:00:00Z"), new Date("2025-01-01T00:00:00Z"), new Date("2031-01-01T00:00:00Z")],
      ],
      [
        "v.url() preserves raw whitespace/tabs",
        v.pipe(v.string(), v.url()),
        ["https://example.com", "  https://example.com  ", "https://example.com/\ta", "not-a-url"],
      ],
      [
        "v.multipleOf() exact modulo & Infinity",
        v.pipe(v.number(), v.multipleOf(0.1)),
        [0, -0, 0.1, 0.2, 0.3, Infinity, -Infinity],
      ],
      [
        "v.optional & v.undefinedable default run pipe & undefinedable requires key",
        v.object({
          a: v.optional(v.pipe(v.string(), v.trim()), "  hi  "),
          b: v.undefinedable(v.pipe(v.string(), v.trim()), "  def  "),
        }),
        [{}, { b: undefined }, { a: undefined, b: "  ok  " }],
      ],
      [
        "shallow Valibot optionality wrappers",
        v.object({
          a: v.optional(v.optional(v.string(), "hi")),
          b: v.nullable(v.optional(v.string(), "hi")),
          c: v.undefinedable(v.optional(v.string(), "hi")),
          d: v.fallback(v.optional(v.string()), "fb"),
        }),
        [{}, { b: null, c: undefined }, { b: undefined, c: undefined }, { a: undefined, b: "x", c: "y", d: undefined }],
      ],
      [
        "v.fallback(optional(string), undefined) in object vs standalone",
        v.object({ a: v.fallback(v.optional(v.string()), undefined) }),
        [{}, { a: 123 }, { a: "ok" }, { a: undefined }],
      ],
      [
        "v.looseObject & v.objectWithRest own-only keys & blocked proto/constructor/prototype",
        v.objectWithRest({}, v.number()),
        [inherited, protoOwn, { constructor: "bad", prototype: "bad", toString: 3, a: 1 }],
      ],
      [
        "v.record trim -> __proto__ & constructor validation order",
        v.record(v.pipe(v.string(), v.trim()), v.number()),
        [{ " __proto__ ": "bad" }, { " __proto__ ": 1, " constructor ": 2, a: 3 }, { constructor: "ignored", a: 1 }],
      ],
      [
        "v.tuple strips extra & keeps missing slots",
        v.tuple([v.string(), v.optional(v.number())]),
        [["a"], ["a", 1, "extra"], ["a", undefined]],
      ],
      [
        "v.set maxSize after trim dedup",
        v.pipe(v.set(v.pipe(v.string(), v.trim())), v.maxSize(1)),
        [new Set(["a", " a "]), new Set(["a", "b"])],
      ],
      [
        "v.intersect strict+strict & nan+nan",
        v.intersect([v.strictObject({ a: v.string() }), v.strictObject({ b: v.number() })]),
        [{ a: "x", b: 1 }, { a: "x" }],
      ],
      [
        "v.intersect nan+nan",
        v.intersect([v.nan(), v.nan()]),
        [Number.NaN, 0, "NaN"],
      ],
      [
        "v.object declared __proto__ validates input",
        v.object(declaredProtoEntries),
        [{}, Object.create(null), Object.defineProperty({}, "__proto__", { value: 42, enumerable: true })],
      ],
      [
        "v.strictObject 7 keys non-enum + extra",
        strict7,
        [nonEnum7, { k0: "0", k1: "1", k2: "2", k3: "3", k4: "4", k5: "5", k6: "6" }],
      ],
    ];

    for (const [desc, schema, inputs] of cases) {
      const failure = await verifyValibotSchemaCase(
        { description: desc, schema, sampleArb: fc.constant(null) },
        inputs,
      );
      expect(failure).toBeNull();
    }

    // Pipe validation actions after v.fallback() must fail fast instead of silently reordering
    expect(() =>
      compileValibotToCode(v.pipe(v.fallback(v.string(), "fb"), v.minLength(5)), { target: "parser" }),
    ).toThrow(TurboSchemaCompileError);
  });

  test("Effect v3 regressions: branded transforms, suspend+optionalWith type-side, Record __proto__/non-enum/preserve, Struct+Record catchall, inherited/non-enum Struct, multipleOf decimal remainder, Type-side exact required keys, Tuple required Undefined", async () => {
    const protoBad = Object.defineProperty({}, "__proto__", {
      value: { polluted: true },
      enumerable: true,
      configurable: true,
      writable: true,
    });
    const protoNum = Object.defineProperty({}, "__proto__", {
      value: 42,
      enumerable: true,
      configurable: true,
      writable: true,
    });
    const protoStr = Object.defineProperty({}, "__proto__", {
      value: "ok",
      enumerable: true,
      configurable: true,
      writable: true,
    });
    const inherited: Record<string, unknown> = Object.create({ a: "inh", b: 42, extra: true });
    const nonEnumOwn: Record<string, unknown> = { b: 1 };
    Object.defineProperty(nonEnumOwn, "a", {
      value: "hi",
      enumerable: false,
      configurable: true,
      writable: true,
    });
    const declaredProtoFields: Record<string, Schema.Struct.Field> = {};
    Object.defineProperty(declaredProtoFields, "__proto__", {
      value: Schema.String,
      enumerable: true,
      configurable: true,
      writable: true,
    });

    interface TreeIn {
      readonly name: string;
      readonly kids?: ReadonlyArray<TreeIn>;
    }
    interface TreeOut {
      readonly name: string;
      readonly kids: ReadonlyArray<TreeOut>;
    }
    const RecursiveTree: Schema.Schema<TreeOut, TreeIn> = Schema.Struct({
      name: Schema.Trim,
      kids: Schema.optionalWith(Schema.Array(Schema.suspend(() => RecursiveTree)), {
        default: () => [],
      }),
    });

    const cases: Array<[string, AnyEffectSchema, unknown[], ExcessMode?]> = [
      [
        "branded built-in transforms",
        Schema.Struct({
          t: Schema.Trim.pipe(Schema.brand("T")),
          l: Schema.Lowercase.pipe(Schema.brand("L")),
          u: Schema.Uppercase.pipe(Schema.brand("U")),
          c: Schema.Capitalize.pipe(Schema.brand("C")),
          uc: Schema.Uncapitalize.pipe(Schema.brand("UC")),
          n: Schema.NumberFromString.pipe(Schema.brand("N")),
          ds: Schema.DateFromString.pipe(Schema.brand("DS")),
          dn: Schema.DateFromNumber.pipe(Schema.brand("DN")),
        }),
        [
          {
            t: "  hi  ",
            l: "ABC",
            u: "abc",
            c: "hello",
            uc: "Hello",
            n: "42.5",
            ds: "2026-01-01T00:00:00Z",
            dn: 0,
          },
          { t: 1 },
        ],
      ],
      [
        "recursive suspend with optionalWith default on decode and type side",
        RecursiveTree,
        [
          { name: "  root  " },
          { name: "root", kids: [{ name: "  child  " }], extra: 1 },
          { name: "root", kids: [{ name: "child", kids: [] }] },
          { name: "root", kids: [{ name: 123, kids: [] }] },
        ],
        "preserve",
      ],
      [
        "Record validates own __proto__ and non-enum keys (ignore/error/preserve)",
        Schema.Record({ key: Schema.String.pipe(Schema.pattern(/^[a-z]+$/)), value: Schema.Int }),
        [protoBad, protoNum, /abc/, nonEnumOwn, { ab: 1, A1: "bad" }],
        "error",
      ],
      [
        "Record preserve keeps non-matching keys (including non-enum) and stringifies raw types",
        Schema.Record({ key: Schema.String.pipe(Schema.minLength(2)), value: Schema.NonEmptyString }),
        [{ ab: "ok", b: 1 }, nonEnumOwn, /abc/, protoBad],
        "preserve",
      ],
      [
        "Struct + Record catchall validates declared and defaulted keys",
        Schema.make<unknown, unknown, never>(
          Schema.Struct(
            { id: Schema.optionalWith(Schema.Int, { default: () => 42 }) },
            Schema.Record({ key: Schema.String, value: Schema.Boolean }),
          ).ast,
        ),
        [{}, { id: 1 }, { a: true }],
        "preserve",
      ],
      [
        "Struct inherited & non-enum own keys in error and preserve modes",
        Schema.Struct({ d: Schema.optionalWith(Schema.Boolean, { default: () => true }) }),
        [inherited, nonEnumOwn, {}, { d: false, extra: 1 }],
        "error",
      ],
      [
        "Struct loose zero-copy materializes non-enum own keys",
        Schema.Struct({ constructor: Schema.optional(Schema.DateFromSelf) }),
        [nonEnumOwn, inherited, { b: 1 }],
        "preserve",
      ],
      [
        "Struct declared __proto__ validates input without copying own __proto__",
        Schema.make<unknown, unknown, never>(Schema.Struct(declaredProtoFields).ast),
        [{}, protoBad, protoStr],
      ],
      [
        "Schema.multipleOf decimal-fixed remainder parity standalone & inlined",
        Schema.Struct({
          a: Schema.JsonNumber.pipe(Schema.multipleOf(0.25)),
          b: Schema.Number.pipe(Schema.multipleOf(0.1)),
        }),
        [
          { a: 1e-10, b: 0.3 },
          { a: -9.019032293973903e-17, b: 0.1 },
          { a: 1e25, b: 0.2 },
          { a: 0.25, b: 1e-10 },
          { a: 0.3, b: 0.25 },
        ],
      ],
      [
        "Type-side Schema.is rejects missing required keys even for Any/Unknown/Undefined/Void and inherited props",
        Schema.Struct({
          a: Schema.Any,
          b: Schema.String,
          c: Schema.Undefined,
        }),
        [{}, inherited, { a: 1, b: "ok" }, { a: 1, b: "ok", c: undefined }],
      ],
      [
        "Tuple required UndefinedOr rejects empty array while optionalElement allows omission",
        Schema.Tuple([Schema.UndefinedOr(Schema.String)], Schema.Boolean),
        [[], [undefined], [undefined, true], ["a", false]],
      ],
    ];

    for (const [desc, schema, inputs, onExcessProperty] of cases) {
      const failure = await verifyEffectSchemaCase(
        { description: desc, schema, sampleArb: fc.constant(null), onExcessProperty },
        inputs,
      );
      expect(failure).toBeNull();
    }

    // TypeLiteralTransformation with declared __proto__ fails fast (avoids Effect's own __proto__ quirk)
    const protoTrFields: Record<string, Schema.Struct.Field> = {
      ok: Schema.optionalWith(Schema.String, { default: () => "x" }),
    };
    Object.defineProperty(protoTrFields, "__proto__", {
      value: Schema.String,
      enumerable: true,
      configurable: true,
      writable: true,
    });
    expect(() =>
      compileEffectToCode(Schema.Struct(protoTrFields), { target: "parser" }),
    ).toThrow(TurboSchemaCompileError);
  });

  test("ArkType v3 regressions: identity-preserving objects, __proto__, morph defaults, tuple bounds, sparse holes, stringify edge cases", async () => {
    const protoOwnNum = Object.defineProperty({}, "__proto__", {
      value: 42,
      enumerable: true,
      configurable: true,
      writable: true,
    });
    const protoOwnStr = Object.defineProperty({}, "__proto__", {
      value: "bad",
      enumerable: true,
      configurable: true,
      writable: true,
    });
    const nonEnumA: Record<string, unknown> = {};
    Object.defineProperty(nonEnumA, "a", {
      value: "hi",
      enumerable: false,
      configurable: true,
      writable: true,
    });
    const nonEnumAExtra: Record<string, unknown> = { extra: 1 };
    Object.defineProperty(nonEnumAExtra, "a", {
      value: "hi",
      enumerable: false,
      configurable: true,
      writable: true,
    });
    const inheritedA: Record<string, unknown> = Object.create({ a: "inh" });
    const inheritedAExtra: Record<string, unknown> = Object.assign(Object.create({ a: "inh" }), {
      extra: 1,
    });
    const sparse2 = new Array<unknown>(2);
    sparse2[0] = "a";
    const sparse3 = new Array<unknown>(3);
    sparse3[0] = "  a  ";
    sparse3[2] = "  c  ";

    const declaredProtoStrict = type.raw(
      Object.defineProperty({ "+": "reject" }, "__proto__", {
        value: type("number"),
        enumerable: true,
        configurable: true,
        writable: true,
      }),
    );
    const declaredProtoDelete = type.raw(
      Object.defineProperty({ "+": "delete" }, "__proto__", {
        value: type("number"),
        enumerable: true,
        configurable: true,
        writable: true,
      }),
    );

    const cases: Array<[string, type.Any, unknown[]]> = [
      [
        "identity preservation on object / reject / delete / Record across Array, Date, Function, Map, Set, RegExp",
        type("object"),
        [[], [1, 2], new Date(0), () => 1, new Map([["a", 1]]), new Set([1]), /abc/i, Object.create(null)],
      ],
      [
        "strict empty object preserves Array/Date/Function & rejects own __proto__",
        type({ "+": "reject" }),
        [[], new Date(0), () => 1, {}, { extra: 1 }, protoOwnNum],
      ],
      [
        "delete mode preserves Array/Date/Function, deletes extra/array indices, handles inherited & non-enum own props",
        type({ "+": "delete", a: "string" }),
        [
          { a: "hi", extra: 1 },
          { a: "hi" },
          inheritedA,
          inheritedAExtra,
          nonEnumA,
          nonEnumAExtra,
          Object.assign([1, 2], { a: "hi" }),
          protoOwnNum,
        ],
      ],
      [
        "Record validates own __proto__ and preserves Array/Date/Function",
        type.Record("string", "number"),
        [[], new Date(0), () => 1, { a: 1 }, protoOwnNum, protoOwnStr],
      ],
      [
        "declared __proto__ in strict and delete modes",
        declaredProtoStrict,
        [{}, Object.create(null), protoOwnNum, protoOwnStr],
      ],
      [
        "declared __proto__ in delete mode preserves own __proto__ and strips extras",
        declaredProtoDelete,
        [
          Object.defineProperty({ extra: 1 }, "__proto__", {
            value: 42,
            enumerable: true,
            configurable: true,
            writable: true,
          }),
          {},
          Object.create(null),
        ],
      ],
      [
        "exact defaults run morphs and post-morph checks, and clone Map/Set/RegExp/Date/Function cleanly",
        type({
          a: type("string.trim").to("string >= 2").default("  hi  "),
          b: type("string.lower").default("ABC"),
        }),
        [
          {},
          Object.create(null),
          { a: "  ok  ", b: "XYZ" },
          { a: undefined },
          new Map([["k", 1]]),
          new Set([1]),
          /abc/i,
          new Date(0),
          () => 1,
        ],
      ],
      [
        "exact default failing post-morph bound rejects missing key",
        type({ a: type("string.trim").to("string >= 5").default("  hi  ") }),
        [{}, { a: "  hello  " }, { a: "  hi  " }],
      ],
      [
        "tuple length checks with optional items and no rest",
        type(["string", "number?", "boolean?"]).atLeastLength(2).atMostLength(2),
        [["a"], ["a", 1], ["a", 1, true], ["a", undefined]],
      ],
      [
        "sparse array holes preserved on arrays & tuples; required undefined prefix rejects []",
        type(["string", "undefined?"]),
        [["a"], ["a", undefined], sparse2, []],
      ],
      [
        "rest tuple with required undefined prefix rejects empty array",
        type(["undefined", "...", "number[]"]),
        [[], [undefined], [undefined, 1, 2]],
      ],
      [
        "sparse array holes preserved even when sibling elements morph",
        type("string.trim | undefined").array(),
        [sparse3, ["  a  ", undefined, "  b  "]],
      ],
      [
        "stringify handles non-enumerable own props and function-accepting object props/elements",
        type({ "+": "reject", tag: '"x"', payload: "object" }),
        [
          { tag: "x", payload: () => 1 },
          { tag: "x", payload: [] },
          { tag: "x", payload: new Date(0) },
          Object.defineProperty({ payload: {} }, "tag", {
            value: "x",
            enumerable: false,
            configurable: true,
            writable: true,
          }),
        ],
      ],
      [
        "stringify handles array of function-accepting object values",
        type("object[]"),
        [[new Date(0), () => 1, []]],
      ],
      [
        "index signature [string] validates declared own enumerable keys as well as undeclared keys",
        type({ "[string]": "string", "a?": "string | number" }),
        [{}, { a: "ok" }, { a: 1 }, { a: "ok", b: "yes" }, { a: "ok", b: 2 }, nonEnumA],
      ],
      [
        "index signature morph applies to declared own enumerable keys too",
        type({ "[string]": "string.trim", a: "string" }),
        [{ a: "  hi  ", b: "  x  " }, { a: "ok" }],
      ],
      [
        "nested delete-mode child on non-enumerable outer prop clones plain object matching ArkType",
        type({
          child: type({ "+": "delete", kind: '"a"', val: "number" }),
        }),
        [
          Object.defineProperty({ extra: 1 }, "child", {
            value: { kind: "a", val: 42 },
            enumerable: false,
            configurable: true,
            writable: true,
          }),
          Object.defineProperty({ extra: 1 }, "child", {
            value: Object.assign(Object.create(null), { kind: "a", val: 42 }),
            enumerable: false,
            configurable: true,
            writable: true,
          }),
        ],
      ],
      [
        "delete-mode plain object with morphing Object.prototype key (valueOf) matches ArkType",
        type({
          "+": "delete",
          valueOf: type.Record("string", "string.trim"),
        }),
        [{}, { extra: 1 }, Object.create({ valueOf: () => 1 }), Object.create(null)],
      ],
    ];

    for (const [desc, schema, inputs] of cases) {
      const failure = await verifyArkTypeSchemaCase(
        { description: desc, schema, sampleArb: fc.constant(null) },
        inputs,
      );
      expect(failure).toBeNull();
    }
  });

  test("Yup v1 regressions: mixed default/oneOf, object functions, sparse arrays/tuples, own-key loose, proto keys, nested tuple strictness, non-enum stringify", async () => {
    const sparse = new Array<unknown>(4);
    sparse[0] = "a";
    sparse[2] = "c";

    const sparseObj = new Array<unknown>(4);
    sparseObj[0] = null;
    sparseObj[2] = null;

    const sparsePair = new Array<unknown>(2);
    sparsePair[0] = "a";

    const nonEnumObj: Record<string, unknown> = { valueOf: "user@example.com", extra: null };
    Object.defineProperty(nonEnumObj, "c", {
      value: "a",
      enumerable: false,
      configurable: true,
      writable: true,
    });

    const nonEnumDef: Record<string, unknown> = {};
    Object.defineProperty(nonEnumDef, "default", {
      value: {},
      enumerable: false,
      configurable: true,
      writable: true,
    });

    const inheritedObj: Record<string, unknown> = Object.create({
      a: "inherited",
      b: 42,
      extra: true,
    });

    const fn = () => 1;
    const fnWithExtra = Object.assign(() => 1, { extra: 42 });

    const StrictTree: yup.Lazy<unknown> = yup.lazy(() =>
      yup
        .object({
          name: yup.string().trim().min(1).required(),
          children: yup.array(StrictTree).required(),
        })
        .noUnknown()
        .strict()
        .required(),
    );

    const NonStrictTree: yup.Lazy<unknown> = yup.lazy(() =>
      yup
        .object({
          name: yup.string().trim().min(1).required(),
          children: yup.array(NonStrictTree).required(),
        })
        .noUnknown()
        .required(),
    );

    const cases: Array<[string, AnyYupSchema, unknown[]]> = [
      [
        "mixed().nonNullable().default(null) rejects undefined in validate & cast",
        yup.mixed().notOneOf(["banned", 0, null, undefined]).nullable().nonNullable().default(null),
        [undefined, null, "ok", "banned", 0, 1],
      ],
      [
        "mixed().oneOf(['a', null, undefined]).nonNullable() rejects null & required rejects undefined",
        yup.mixed().nullable().oneOf(["a", null, undefined]).nonNullable().required(),
        ["a", "b", null, undefined],
      ],
      [
        "object strict/non-strict on Function inputs (with valid/invalid defaults & strict lazy fields)",
        yup
          .object({
            a: yup.string().required(),
            badDef: yup.number().integer().negative().oneOf([-1]).required().default(1.5),
          })
          .stripUnknown()
          .required()
          .default({}),
        [fn, fnWithExtra, {}, { a: "hi", badDef: -1 }],
      ],
      [
        "object non-strict with only strict/lazy-strict fields leaves Function unchanged",
        yup
          .object({
            pair: yup.tuple([yup.number().required()]).required(),
            tree: StrictTree,
            arr: yup.array(yup.number().required()).strict(),
          })
          .exact()
          .nullable()
          .default({}),
        [fn, fnWithExtra, null, undefined],
      ],
      [
        "non-strict lazy Tree with name: trim().min(1) leaves Function unchanged (''.trim() === '')",
        NonStrictTree,
        [fn, { name: "  root  ", children: [] }, { name: "", children: [] }],
      ],
      [
        "nested non-strict object field with default turns Function into plain object",
        yup
          .object({
            hasOwnProperty: yup
              .object({
                req: yup.number().required(),
                def: yup.number().default(-5),
              })
              .default({}),
            constructor: yup.tuple([yup.number().required()]).nullable(),
          })
          .noUnknown()
          .required(),
        [fn, { hasOwnProperty: { req: 1 }, constructor: [1] }],
      ],
      [
        "object loose copies own enumerable extra keys only & preserves isChanged=false non-enum",
        yup
          .object({
            c: yup.mixed().nonNullable(),
            valueOf: yup.string().required(),
          })
          .noUnknown(false)
          .nullable(),
        [nonEnumObj, inheritedObj, { valueOf: "ok", extra: 1 }],
      ],
      [
        "strict object with non-enumerable declared key preserves JSON.stringify parity",
        yup
          .object({
            default: yup.object({}).defined().default({}),
          })
          .noUnknown()
          .strict(),
        [nonEnumDef, { default: {} }],
      ],
      [
        "object default on undefined shadows Object.prototype.constructor & validates Object.prototype.toString",
        yup
          .object({
            constructor: yup.string().defined(),
            toString: yup.boolean().strict(),
          })
          .defined(),
        [undefined, {}, Object.create(null), { constructor: "ok", toString: true }, { constructor: "ok", toString: undefined }],
      ],
      [
        "array preserves sparse holes across untyped, optional, defaulted object, and required elements",
        yup.array(yup.object({ req: yup.boolean().defined() }).exact().nullable().default({})).nullable(),
        [sparseObj, [null, undefined], [{ req: true }], []],
      ],
      [
        "untyped array & required array sparse hole parity",
        yup.array().min(1).defined().nullable(),
        [sparse, ["a"], []],
      ],
      [
        "tuple preserves sparse holes when unchanged & ignores nested object strictness at root",
        yup.tuple([
          yup
            .object({
              q: yup.mixed().required().default("a"),
              line: yup.boolean().isFalse().defined().default(false).strict(),
            })
            .strict()
            .stripUnknown(),
        ]),
        [[{}], [{ q: "x", line: false }]],
      ],
      [
        "tuple sparse hole unchanged vs defaulted",
        yup.tuple([yup.string(), yup.string()]),
        [sparsePair, ["a", "b"]],
      ],
      [
        "date._cast returns Invalid Date (!== input), turning nested Function field into plain object",
        yup.object({
          toString: yup
            .object({
              hasOwnProperty: yup.date().defined().nullable(),
              req: yup.date().required().strict(),
            })
            .exact()
            .default({}),
        }),
        [fn, { toString: { hasOwnProperty: null, req: new Date("2025-01-01T00:00:00Z") } }],
      ],
    ];

    for (const [desc, schema, inputs] of cases) {
      const failure = await verifyYupSchemaCase(
        { description: desc, schema, sampleArb: fc.constant(null) },
        inputs,
      );
      expect(failure, `[${desc}]`).toBeNull();
    }
  });
});

describe("@zod-opt/transform AST fuzzer", () => {
  test("handles aliased, namespace, multiple, re-exported, inline, helper, destructured, cloudflare:workers, shadowed, shebang, and colliding-var TS files", async () => {
    const dir = await mkdtemp(join(tmpdir(), "zod-opt-transform-fuzz-"));
    try {
      const helperFile = join(dir, "shared.ts");
      await writeFile(
        helperFile,
        `import { z } from "zod";
export const SharedSchemas = {
  User: z.strictObject({ id: z.int32(), name: z.string().min(1) }),
  Tag: z.enum(["a", "b"]),
};
export function makeEnvelope(kind: string) {
  return z.strictObject({ kind: z.literal(kind), ok: z.boolean() });
}
`,
        "utf8",
      );

      // 1. No-op cases: type-only imports & comments/strings containing compile(
      const noOpSources = [
        `import type { CompiledParser } from "@turboschema/zod";
// compile(z.string())
const note = "import { compile } from 'zod-opt'; compile(x)";
export type P = CompiledParser<string>;
`,
        `import { compile } from "@turboschema/zod";
export function shadowed(compile: (s: string) => string) {
  return compile("not-a-schema");
}
`,
      ];
      for (const [idx, src] of noOpSources.entries()) {
        const res = await transformSource(src, join(dir, `noop-${idx}.ts`));
        expect(res).toBeNull();
      }

      // 2. Comprehensive adversarial TS file exercising every AST edge case at once!
      const complexTs = `#!/usr/bin/env bun
import { DurableObject } from "cloudflare:workers";
import { z } from "zod";
import { compile as c, compileJson as cj, compileStringify as cs } from "@turboschema/zod";
import * as zo from "@turboschema/zod";
import { SharedSchemas, makeEnvelope } from "./shared.ts";

// Comment mentioning compile(fake) and "@turboschema/zod"
const __turboschema_0 = "existing collision";
const { User, Tag } = SharedSchemas;
const InlineHelper = () => z.object({ a: z.string().trim() });
function fnHelper(prefix: string) {
  const shadow = (z: number) => z + 1;
  void shadow(1);
  return z.string().startsWith(prefix);
}
const MultiA = z.number().int(), MultiParser = c(MultiA);
const ReExported = z.strictObject({ tag: Tag });
export { ReExported };

export const parseUser = c(User);
export const parseUserDup = zo.compile(User);
export const parseEnvJson = cj(makeEnvelope("ping"));
export const stringifyUser = cs(User);
export const parseInline = zo.compile(InlineHelper());
export const parseFn = c(fnHelper("ok_"));
export const parseMulti = MultiParser;
export const parseReExported = c(ReExported);
export const collisionCheck = __turboschema_0;

export function localShadow(c: (x: string) => string, zo: { compile: (x: number) => number }) {
  return c("still-works") + String(zo.compile(7));
}

export class TestDO extends DurableObject {
  check(raw: unknown) {
    return parseUser.safeParse(raw);
  }
}
`;

      const res = await transformSource(complexTs, join(dir, "complex.ts"));
      expect(res).not.toBeNull();
      if (!res) return;

      // Shebang preserved on line 1
      expect(res.code.startsWith("#!/usr/bin/env bun\n")).toBe(true);
      // Duplicate virtual modules deduplicated
      const uniqueIds = new Set(res.virtualModules.map((m) => m.id));
      expect(uniqueIds.size).toBe(res.virtualModules.length);
      // Zero syntax errors in transformed TS and every virtual module
      assertNoTsSyntaxErrors(res.code.replace(/^#!.*\n/, ""), "complex.ts");
      for (const vm of res.virtualModules) {
        assertNoTsSyntaxErrors(vm.code, vm.id);
        expect(vm.code).not.toContain("new Function");
      }

      // Bundle without DurableObject class execution (test runtime exports via esbuild!)
      const executableTs = res.code
        .replace(/^#!.*\n/, "")
        .replace(/import \{ DurableObject \} from "cloudflare:workers";/, "class DurableObject {}");
      const { exports: mod } = await bundleAndLoadTransformed(
        dir,
        "complex-run.ts",
        executableTs,
        res.virtualModules,
      );

      const parseUser = mod.parseUser;
      const parseEnvJson = mod.parseEnvJson;
      const stringifyUser = mod.stringifyUser;
      const parseInline = mod.parseInline;
      const parseFn = mod.parseFn;
      const parseMulti = mod.parseMulti;
      const localShadow = mod.localShadow;

      if (!isParserLike(parseUser)) throw new Error("parseUser is not a parser");
      if (!isJsonParserLike(parseEnvJson)) throw new Error("parseEnvJson is not a json parser");
      if (typeof stringifyUser !== "function") throw new Error("stringifyUser is not a function");
      if (!isParserLike(parseInline)) throw new Error("parseInline is not a parser");
      if (!isParserLike(parseFn)) throw new Error("parseFn is not a parser");
      if (!isParserLike(parseMulti)) throw new Error("parseMulti is not a parser");
      if (typeof localShadow !== "function") throw new Error("localShadow is not a function");

      expect(parseUser.safeParse({ id: 1, name: "leo" })).toEqual({ ok: true, value: { id: 1, name: "leo" } });
      expect(parseUser.safeParse({ id: 1, name: "" }).ok).toBe(false);
      expect(parseEnvJson.safeParse('{"kind":"ping","ok":true}')).toEqual({
        ok: true,
        value: { kind: "ping", ok: true },
      });
      expect(stringifyUser({ id: 1, name: "leo" })).toBe('{"id":1,"name":"leo"}');
      expect(parseInline.parse({ a: "  hi  ", extra: 1 })).toEqual({ a: "hi" });
      expect(parseFn.is("ok_123")).toBe(true);
      expect(parseFn.is("no_123")).toBe(false);
      expect(parseMulti.is(42)).toBe(true);
      expect(parseMulti.is(3.14)).toBe(false);
      expect(mod.collisionCheck).toBe("existing collision");
      expect(localShadow((s: string) => s, { compile: (n: number) => n * 2 })).toBe("still-works14");

      // 3. Property-based AST transform fuzzing across random combinations of import styles,
      // schema patterns, comments, cloudflare:workers imports, and shadowed identifiers!
      const cases = fc.sample(
        fc.record({
          importStyle: fc.constantFrom<"named" | "alias" | "namespace">("named", "alias", "namespace"),
          target: fc.constantFrom<"compile" | "compileJson" | "compileStringify">(
            "compile",
            "compileJson",
            "compileStringify",
          ),
          useHelper: fc.boolean(),
          includeCloudflare: fc.boolean(),
          includeShadow: fc.boolean(),
          includeTypeOnly: fc.boolean(),
          includeShebang: fc.boolean(),
          includeFakeComment: fc.boolean(),
          schemaExpr: fc.constantFrom(
            `z.strictObject({ a: z.string().min(1), b: z.int32() })`,
            `z.object({ x: z.number().default(1), y: z.boolean().optional() })`,
            `z.discriminatedUnion("t", [z.strictObject({ t: z.literal("a"), v: z.string() }), z.strictObject({ t: z.literal("b"), v: z.number() })])`,
            `z.array(z.string().trim()).max(5)`,
          ),
        }),
        { numRuns: 15, seed: 4242 },
      );

      for (const [idx, cfg] of cases.entries()) {
        const lines: string[] = [];
        if (cfg.includeShebang) lines.push("#!/usr/bin/env bun");
        if (cfg.includeCloudflare) lines.push(`import { DurableObject } from "cloudflare:workers";`);
        lines.push(`import { z } from "zod";`);
        if (cfg.includeTypeOnly) lines.push(`import type { CompiledParser } from "@turboschema/zod";`);

        let callExpr: string;
        if (cfg.importStyle === "named") {
          lines.push(`import { ${cfg.target} } from "@turboschema/zod";`);
          callExpr = cfg.target;
        } else if (cfg.importStyle === "alias") {
          lines.push(`import { ${cfg.target} as myMacro } from "@turboschema/zod";`);
          callExpr = "myMacro";
        } else {
          lines.push(`import * as zo from "@turboschema/zod";`);
          callExpr = `zo.${cfg.target}`;
        }

        if (cfg.includeFakeComment) {
          lines.push(`// compile(notReal) "@turboschema/zod"`);
          lines.push(`const fake = "compile(z.never())";`);
        }

        if (cfg.useHelper) {
          lines.push(`function buildS() { return ${cfg.schemaExpr}; }`);
          lines.push(`export const target = ${callExpr}(buildS());`);
        } else {
          lines.push(`const LocalS = ${cfg.schemaExpr};`);
          lines.push(`export const target = ${callExpr}(LocalS);`);
        }

        if (cfg.includeShadow) {
          lines.push(`export function f(${cfg.importStyle === "namespace" ? "zo" : callExpr}: (x: string) => string) { return ${cfg.importStyle === "namespace" ? "zo" : callExpr}; }`);
        }
        if (cfg.includeCloudflare) {
          lines.push(`export class WorkerDO extends DurableObject { ping() { return target; } }`);
        }

        const src = lines.join("\n") + "\n";
        const transformed = await transformSource(src, join(dir, `fuzz-${idx}.ts`));
        expect(transformed).not.toBeNull();
        if (!transformed) continue;

        assertNoTsSyntaxErrors(transformed.code.replace(/^#!.*\n/, ""), `fuzz-${idx}.ts`);
        expect(transformed.virtualModules.filter((m) => !m.id.includes("/sub-")).length).toBe(1);
        for (const vm of transformed.virtualModules) {
          assertNoTsSyntaxErrors(vm.code, vm.id);
          expect(vm.code).not.toContain("new Function");
        }
        // Unexported local schema & zod import MUST be pruned!
        expect(transformed.code).not.toContain(`from "zod"`);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);

  test("zero-code-change auto-mode AST fuzzer: multi-file, nested cross-lib, extend chains, shadowing, optional chaining, decoys, and pruning", async () => {
    const failures = await runAutoModeFuzzCampaign(20260405, 16);
    expect(failures).toEqual([]);
  }, 90_000);
});
