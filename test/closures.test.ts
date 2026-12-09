import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import * as esbuild from "esbuild";
import * as v from "valibot";
import { z } from "zod";
import { TurboSchemaCompileError } from "@turboschema/ir";
import { analyzeClosure, transformSource } from "@turboschema/transform";
import { turboschemaEsbuild } from "@turboschema/esbuild";
import { compileValibotToCode } from "@turboschema/valibot/extractor";
import { compileZodToCode } from "@turboschema/zod/extractor";

const RUNTIME_ENTRY = resolve(import.meta.dir, "../packages/turboschema-runtime/dist/index.js");
const VALIBOT_RUNTIME = pathToFileURL(
  resolve(import.meta.dir, "../packages/turboschema-valibot/dist/runtime.js"),
).href;
const ZOD_RUNTIME = pathToFileURL(
  resolve(import.meta.dir, "../packages/turboschema-zod/dist/runtime.js"),
).href;

let moduleSeq = 0;

interface ParsedModule {
  parse(v: unknown): unknown;
  safeParse(v: unknown): {
    ok: boolean;
    value?: unknown;
    path?: string;
    message?: string;
  };
}

function isParsedModule(v: unknown): v is ParsedModule {
  return (
    typeof v === "object" &&
    v !== null &&
    "parse" in v &&
    typeof v.parse === "function" &&
    "safeParse" in v &&
    typeof v.safeParse === "function"
  );
}

async function loadModule(code: string): Promise<object> {
  const hash = createHash("sha256").update(code).digest("hex").slice(0, 12);
  const file = join(tmpdir(), `ts-closures-${process.pid}-${++moduleSeq}-${hash}.mjs`);
  await writeFile(file, code, "utf8");
  try {
    const mod: unknown = await import(pathToFileURL(file).href);
    if (typeof mod !== "object" || mod === null) throw new Error("module did not load as object");
    return mod;
  } finally {
    await rm(file, { force: true }).catch(() => {});
  }
}

async function compileValibotParser(schema: unknown) {
  const { code } = compileValibotToCode(schema, {
    target: "parser",
    runtimeSpecifier: VALIBOT_RUNTIME,
    analyzeClosure,
  });
  const mod = await loadModule(code);
  const parser = Reflect.get(mod, "default");
  if (!isParsedModule(parser)) throw new Error("compiled valibot module missing parser");
  return { code, parse: parser.parse, safeParse: parser.safeParse };
}

async function compileZodParser(schema: unknown) {
  const { code } = compileZodToCode(schema, {
    target: "parser",
    runtimeSpecifier: ZOD_RUNTIME,
    analyzeClosure,
  });
  const mod = await loadModule(code);
  const parser = Reflect.get(mod, "default");
  if (!isParsedModule(parser)) throw new Error("compiled zod module missing parser");
  return { code, parse: parser.parse, safeParse: parser.safeParse };
}

describe("analyzeClosure — static JS closure verification (Tier 1)", () => {
  test("accepts allowlisted native builtins and enforces maxArgs", () => {
    expect(analyzeClosure(Array.isArray, { maxArgs: 1 })).toEqual({
      kind: "inline",
      source: "Array.isArray",
    });
    expect(analyzeClosure(Number.isFinite, { maxArgs: 1 })).toEqual({
      kind: "inline",
      source: "Number.isFinite",
    });
    expect(analyzeClosure(Date.now, { maxArgs: 0 })).toEqual({
      kind: "inline",
      source: "Date.now",
    });
    expect(analyzeClosure(Boolean, { maxArgs: 1 })).toEqual({
      kind: "inline",
      source: "Boolean",
    });
    expect(analyzeClosure(Number, { maxArgs: 1 })).toEqual({
      kind: "inline",
      source: "Number",
    });
    expect(analyzeClosure(Array.isArray, { maxArgs: 0 })).toBeNull();
    expect(analyzeClosure(Number, { maxArgs: 0 })).toBeNull();
  });

  test("accepts pure closed JS functions using local scopes and safe ES/Web globals", () => {
    const f1 = (s: string) => s.length > 0 && new URL(s).protocol === "https:";
    const f2 = ({ a, b = 1 }: { a: number; b?: number }) => {
      const sum = a + b;
      const items = [sum];
      for (const x of items) {
        if (!Number.isFinite(x)) return false;
      }
      return Math.abs(sum) <= 100;
    };
    const f3 = function check(x: unknown): boolean {
      try {
        return typeof x === "string" && JSON.parse(x) !== null;
      } catch {
        return false;
      }
    };
    const f4 = () => ({ id: crypto.randomUUID(), ts: Date.now() });

    expect(analyzeClosure(f1, { maxArgs: 1 })).not.toBeNull();
    expect(analyzeClosure(f2, { maxArgs: 1 })).not.toBeNull();
    expect(analyzeClosure(f3, { maxArgs: 1 })).not.toBeNull();
    expect(analyzeClosure(f4, { maxArgs: 0 })).not.toBeNull();
  });

  test("rejects external captures, forbidden globals, this/super/async/generator/bound/arity violations", async () => {
    let externalPrefix = "wf_";
    externalPrefix += "";
    const capturing = (s: string) => s.startsWith(externalPrefix);
    const dynMod = await loadModule(
      'export const usesEval = (s) => Boolean(eval(s)); export const usesFn = (s) => typeof Function(s) === "function";',
    );
    const usesEval = Reflect.get(dynMod, "usesEval");
    const usesFunctionCtor = Reflect.get(dynMod, "usesFn");
    const usesGlobalThis = (s: string) => Boolean(globalThis && s);
    const usesThis = function (this: { ok: boolean }, x: unknown) {
      return this.ok && Boolean(x);
    };
    const asyncFn = async (s: string) => s.length > 0;
    const genFn = function* () {
      yield 1;
    };
    const boundFn = ((a: number, b: number) => a + b).bind(null, 1);
    const twoArgs = (a: unknown, b: unknown) => Boolean(a) && Boolean(b);
    const restArgs = (...args: unknown[]) => args.length > 0;
    const usesArguments = function () {
      return arguments.length === 0;
    };
    const oneArgDefault = (x = 1) => x;

    expect(analyzeClosure(capturing, { maxArgs: 1 })).toBeNull();
    expect(analyzeClosure(usesEval, { maxArgs: 1 })).toBeNull();
    expect(analyzeClosure(usesFunctionCtor, { maxArgs: 1 })).toBeNull();
    expect(analyzeClosure(usesGlobalThis, { maxArgs: 1 })).toBeNull();
    expect(analyzeClosure(usesThis, { maxArgs: 1 })).toBeNull();
    expect(analyzeClosure(asyncFn, { maxArgs: 1 })).toBeNull();
    expect(analyzeClosure(genFn, { maxArgs: 0 })).toBeNull();
    expect(analyzeClosure(boundFn, { maxArgs: 1 })).toBeNull();
    expect(analyzeClosure(twoArgs, { maxArgs: 1 })).toBeNull();
    expect(analyzeClosure(restArgs, { maxArgs: 1 })).toBeNull();
    expect(analyzeClosure(usesArguments, { maxArgs: 0 })).toBeNull();
    expect(analyzeClosure(oneArgDefault, { maxArgs: 0 })).toBeNull();
  });
});

describe("Valibot Tier 1 AOT closure compilation", () => {
  test("compiles v.custom, v.check, v.forward(v.check), v.transform with exact Valibot parity", async () => {
    const CustomSchema = v.custom<string>(
      (x) => typeof x === "string" && x.startsWith("wf_"),
      "must start with wf_",
    );
    const cCustom = await compileValibotParser(CustomSchema);
    for (const input of ["wf_123", "bad", 42, null, undefined]) {
      expect(cCustom.safeParse(input).ok).toBe(v.safeParse(CustomSchema, input).success);
    }

    const RangeSchema = v.pipe(
      v.strictObject({ start: v.number(), end: v.number() }),
      v.forward(v.check((o) => o.end >= o.start, "end must be >= start"), ["end"]),
    );
    const cRange = await compileValibotParser(RangeSchema);
    for (const input of [
      { start: 1, end: 5 },
      { start: 5, end: 5 },
      { start: 10, end: 2 },
      { start: 1, end: 5, extra: true },
      null,
    ]) {
      const expected = v.safeParse(RangeSchema, input);
      const actual = cRange.safeParse(input);
      expect(actual.ok).toBe(expected.success);
      if (expected.success) expect(actual.value).toEqual(expected.output);
    }

    // Pipe with transform -> downstream schema -> check
    const CsvSchema = v.pipe(
      v.string(),
      v.trim(),
      v.transform((s) => s.split(",").map((p) => p.trim())),
      v.array(v.string()),
      v.check((arr) => arr.length >= 2 && arr.every((x) => x.length > 0), "need at least 2 items"),
    );
    const cCsv = await compileValibotParser(CsvSchema);
    for (const input of [" a , b ", "a,b,c", "onlyone", "a,", "", 123]) {
      const expected = v.safeParse(CsvSchema, input);
      const actual = cCsv.safeParse(input);
      expect(actual.ok).toBe(expected.success);
      if (expected.success) expect(actual.value).toEqual(expected.output);
    }

    // Native builtin in v.custom
    const ArrSchema = v.custom<unknown[]>(Array.isArray);
    const cArr = await compileValibotParser(ArrSchema);
    expect(cArr.code).toContain("Array.isArray");
    expect(cArr.safeParse([1, 2]).ok).toBe(true);
    expect(cArr.safeParse("nope").ok).toBe(false);
  });

  test("compiles 0-arg dynamic defaults and fallbacks returning fresh instances per parse", async () => {
    const Schema = v.object({
      tags: v.optional(v.array(v.string()), () => []),
      meta: v.nullish(v.object({ ok: v.boolean() }), () => ({ ok: true })),
      fb: v.fallback(v.array(v.number()), () => [1]),
      optUndef: v.optional(v.string(), () => undefined),
      nullNull: v.nullable(v.string(), () => null),
      nullishNull: v.nullish(v.string(), () => null),
    });
    const compiled = await compileValibotParser(Schema);

    const a = compiled.parse({ nullNull: null, fb: "bad" });
    const b = compiled.parse({ nullNull: null, fb: "bad" });
    expect(a).toEqual(v.parse(Schema, { nullNull: null, fb: "bad" }));
    if (typeof a !== "object" || a === null || typeof b !== "object" || b === null) {
      throw new Error("expected object results");
    }
    // Must allocate fresh arrays/objects each call
    expect(Reflect.get(a, "tags")).not.toBe(Reflect.get(b, "tags"));
    expect(Reflect.get(a, "fb")).not.toBe(Reflect.get(b, "fb"));
    expect(Reflect.get(a, "meta")).not.toBe(Reflect.get(b, "meta"));
  });

  test("preserves undefined-accepting custom_check inside object properties & exception propagation", async () => {
    const ObjWithUndefCustom = v.object({
      a: v.custom((x) => x === undefined || typeof x === "number"),
    });
    const compiled = await compileValibotParser(ObjWithUndefCustom);
    expect(compiled.safeParse({ a: undefined }).ok).toBe(true);
    expect(compiled.safeParse({ a: 42 }).ok).toBe(true);
    expect(compiled.safeParse({ a: "bad" }).ok).toBe(false);

    const Throwing = v.pipe(
      v.string(),
      v.check(() => {
        throw new RangeError("boom");
      }),
    );
    const cThrow = await compileValibotParser(Throwing);
    expect(() => cThrow.parse("hi")).toThrow(RangeError);
  });

  test("conservatively rejects function message callbacks, rawCheck, rawTransform, 1-arg fallback, and captures", () => {
    let external = "x";
    external += "";
    expect(() =>
      compileValibotToCode(
        v.pipe(
          v.string(),
          v.check(
            (s) => s.length > 0,
            () => "dynamic msg",
          ),
        ),
        { target: "parser", analyzeClosure },
      ),
    ).toThrow(TurboSchemaCompileError);

    expect(() =>
      compileValibotToCode(
        v.custom(
          (x) => typeof x === "string",
          () => "dynamic msg",
        ),
        { target: "parser", analyzeClosure },
      ),
    ).toThrow(TurboSchemaCompileError);

    expect(() =>
      compileValibotToCode(
        v.pipe(
          v.string(),
          v.check((s) => s === external),
        ),
        { target: "parser", analyzeClosure },
      ),
    ).toThrow(TurboSchemaCompileError);

    expect(() =>
      compileValibotToCode(
        v.fallback(v.string(), (info) => String(info?.issues?.length ?? 0)),
        { target: "parser", analyzeClosure },
      ),
    ).toThrow(TurboSchemaCompileError);

    expect(() =>
      compileValibotToCode(
        v.pipe(
          v.string(),
          v.rawCheck(() => {}),
        ),
        { target: "parser", analyzeClosure },
      ),
    ).toThrow(TurboSchemaCompileError);
  });
});

describe("Zod v4 Tier 1 AOT closure compilation", () => {
  test("compiles .refine(), z.custom(), .transform(), and 0-arg .catch() with exact Zod parity", async () => {
    const RangeSchema = z
      .strictObject({ start: z.number(), end: z.number() })
      .refine((o) => o.end >= o.start, { message: "end >= start", path: ["end"] });
    const cRange = await compileZodParser(RangeSchema);
    expect(cRange.parse({ start: 1, end: 5 })).toEqual({ start: 1, end: 5 });
    const bad = cRange.safeParse({ start: 10, end: 2 });
    expect(bad.ok).toBe(false);
    expect(bad.path).toBe("$.end");

    const TxSchema = z
      .string()
      .trim()
      .transform((s) => ({ raw: s, len: s.length }));
    const cTx = await compileZodParser(TxSchema);
    expect(cTx.parse("  hi  ")).toEqual(TxSchema.parse("  hi  "));
    expect(cTx.safeParse(123).ok).toBe(false);

    const CustomSchema = z.custom<Uint8Array>((x) => x instanceof Uint8Array);
    const cCustom = await compileZodParser(CustomSchema);
    const buf = new Uint8Array([1, 2, 3]);
    expect(cCustom.parse(buf)).toBe(buf);
    expect(cCustom.safeParse("nope").ok).toBe(false);

    const CatchSchema = z.array(z.number()).catch(() => []);
    const cCatch = await compileZodParser(CatchSchema);
    const a = cCatch.parse("bad");
    const b = cCatch.parse("bad");
    expect(a).toEqual([]);
    expect(a).not.toBe(b);
  });

  test("conservatively rejects superRefine, 2-arg transform(val, ctx), 1-arg catch(ctx), and captures", () => {
    let ext = "ok";
    ext += "";
    expect(() =>
      compileZodToCode(
        z.string().superRefine((val, ctx) => {
          if (val !== "a") ctx.addIssue({ code: "custom", message: "bad" });
        }),
        { target: "parser", analyzeClosure },
      ),
    ).toThrow(TurboSchemaCompileError);

    expect(() =>
      compileZodToCode(
        z.string().transform((s, ctx) => {
          void ctx;
          return s;
        }),
        { target: "parser", analyzeClosure },
      ),
    ).toThrow(TurboSchemaCompileError);

    expect(() =>
      compileZodToCode(
        z.string().catch((ctx) => String(ctx.error.issues.length)),
        { target: "parser", analyzeClosure },
      ),
    ).toThrow(TurboSchemaCompileError);

    expect(() =>
      compileZodToCode(
        z.string().refine((s) => s === ext),
        { target: "parser", analyzeClosure },
      ),
    ).toThrow(TurboSchemaCompileError);
  });
});

describe("End-to-end auto-mode bundling with Tier 1 closures", () => {
  test("bundles Valibot & Zod closure schemas with zero library bytes and zero eval/Function", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ts-closures-e2e-"));
    try {
      const entry = join(dir, "app.ts");
      await writeFile(
        entry,
        `
import * as v from "valibot";
import { z } from "zod";

const ValibotSchema = v.pipe(
  v.strictObject({
    id: v.custom<string>((x) => typeof x === "string" && x.startsWith("wf_")),
    start: v.number(),
    end: v.number(),
    tags: v.optional(v.array(v.string()), () => []),
  }),
  v.forward(v.check((o) => o.end >= o.start, "bad range"), ["end"]),
  v.transform((o) => ({ ...o, span: o.end - o.start })),
);

const ZodSchema = z
  .strictObject({
    email: z.string().refine((s) => s.includes("@")),
    nums: z.array(z.number()).catch(() => []),
  })
  .transform((o) => ({ email: o.email.toLowerCase(), count: o.nums.length }));

export const parseValibot = (x: unknown) => v.parse(ValibotSchema, x);
export const parseZod = (x: unknown) => ZodSchema.parse(x);
`,
        "utf8",
      );

      const result = await esbuild.build({
        entryPoints: [entry],
        bundle: true,
        write: false,
        format: "esm",
        minify: true,
        plugins: [
          turboschemaEsbuild({
            runtimeSpecifier: RUNTIME_ENTRY,
            onUnsupported: "error",
          }),
        ],
      });

      const bundleCode = result.outputFiles[0]?.text ?? "";
      expect(bundleCode).not.toContain("valibot");
      expect(bundleCode).not.toContain("ZodError");
      expect(bundleCode).not.toMatch(/\beval\s*\(/);
      expect(bundleCode).not.toContain("new Function");

      const mod = await loadModule(bundleCode);
      const parseValibot = Reflect.get(mod, "parseValibot");
      const parseZod = Reflect.get(mod, "parseZod");
      if (typeof parseValibot !== "function" || typeof parseZod !== "function") {
        throw new Error("missing exported parsers");
      }

      expect(parseValibot({ id: "wf_1", start: 2, end: 10 })).toEqual({
        id: "wf_1",
        start: 2,
        end: 10,
        tags: [],
        span: 8,
      });
      expect(() => parseValibot({ id: "wf_1", start: 10, end: 2 })).toThrow();
      expect(() => parseValibot({ id: "bad", start: 1, end: 2 })).toThrow();

      expect(parseZod({ email: "A@B.COM", nums: "invalid" })).toEqual({
        email: "a@b.com",
        count: 0,
      });
      expect(() => parseZod({ email: "invalid", nums: [] })).toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("mixed file compiles pure closures and falls back cleanly on capturing closures", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ts-closures-mixed-"));
    try {
      const entry = join(dir, "mixed.ts");
      const source = `
import * as v from "valibot";

const PREFIX = "wf_";
const Pure = v.pipe(v.string(), v.check((s) => s.length > 2));
const Capturing = v.pipe(v.string(), v.check((s) => s.startsWith(PREFIX)));

export const runPure = (x: unknown) => v.parse(Pure, x);
export const runCap = (x: unknown) => v.parse(Capturing, x);
`;
      await writeFile(entry, source, "utf8");
      const res = await transformSource(source, entry, { runtimeSpecifier: RUNTIME_ENTRY });
      expect(res).not.toBeNull();
      expect(res?.code).toContain("__turboschema_0.parse(x)");
      expect(res?.code).toContain("v.parse(Capturing, x)");
      expect(res?.code).toContain('import * as v from "valibot"');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
