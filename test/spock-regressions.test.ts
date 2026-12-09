/**
 * Regression tests for bugs uncovered via Spock formal model checking across:
 *   1. Zero-copy strict/loose/catchall objects & exhaustive records with
 *      non-enumerable own properties, extra enumerable keys, custom prototypes,
 *      and `__proto__` (specs/strict_object_soundness.spock).
 *   2. Auto-mode AST rewriting, partial-span exclusion, lexical shadowing,
 *      and dead-code pruning (specs/transform_pruning.spock).
 *   3. Zod v4 vs Valibot v1 intersection key reconciliation and `nonStrict`
 *      wrapper propagation (specs/intersection_reconcile.spock).
 */

import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import * as esbuild from "esbuild";
import * as v from "valibot";
import { z } from "zod";
import { compileIRToCode } from "@turboschema/codegen";
import { turboschemaEsbuild } from "@turboschema/esbuild";
import type { CompiledParser } from "@turboschema/runtime";
import { transformSource } from "@turboschema/transform";
import { valibotFrontend } from "@turboschema/valibot/extractor";
import { buildCompiledParser } from "./helpers.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");
const RUNTIME_URL = pathToFileURL(resolve(REPO_ROOT, "packages/turboschema-runtime/dist/index.js")).href;
const RUNTIME_ENTRY = resolve(REPO_ROOT, "packages/turboschema-runtime/dist/index.js");
const NODE_MODULES = resolve(REPO_ROOT, "node_modules");

let vSeq = 0;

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

async function buildValibotCompiledParser<T>(
  schema: v.GenericSchema<unknown, T>,
): Promise<CompiledParser<T>> {
  const ir = valibotFrontend.extract(schema);
  const { code } = compileIRToCode(ir, { target: "parser", runtimeSpecifier: RUNTIME_URL });
  const hash = createHash("sha256").update(code).digest("hex").slice(0, 12);
  const file = join(tmpdir(), `ts-spock-v-${process.pid}-${++vSeq}-${hash}.mjs`);
  await writeFile(file, code, "utf8");
  try {
    const mod: unknown = await import(pathToFileURL(file).href);
    if (typeof mod !== "object" || mod === null || !("default" in mod)) {
      throw new Error("missing default export");
    }
    if (!isCompiledParser<T>(mod.default)) {
      throw new Error("default export is not a CompiledParser");
    }
    return mod.default;
  } finally {
    await rm(file, { force: true }).catch(() => {});
  }
}

function sortedKeys(obj: object): string[] {
  return Object.keys(obj).sort((a, b) => a.localeCompare(b));
}

function setGlobal(key: string, val: unknown): void {
  Reflect.set(globalThis, key, val);
}

function delGlobal(key: string): void {
  Reflect.deleteProperty(globalThis, key);
}

function expectModuleThrows(filePath: string, globalKey: string, badJson: string): void {
  const proc = Bun.spawnSync(
    [
      "bun",
      "-e",
      `globalThis[${JSON.stringify(globalKey)}] = ${badJson}; await import(${JSON.stringify(pathToFileURL(filePath).href)});`,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  expect(proc.exitCode).not.toBe(0);
  expect(proc.stderr.toString()).toContain("TurboSchemaError");
}

describe("Spock regression tests — zero-copy strict/loose/catchall & exhaustive records", () => {
  test(">6 keys strictObject rejects non-enumerable own required key + extra enumerable key and accepts non-enumerable own required key alone", async () => {
    const zSchema = z.strictObject({
      a: z.number(),
      b: z.number(),
      c: z.number(),
      d: z.number(),
      e: z.number(),
      f: z.number(),
      g: z.number(),
    });
    const vSchema = v.strictObject({
      a: v.number(),
      b: v.number(),
      c: v.number(),
      d: v.number(),
      e: v.number(),
      f: v.number(),
      g: v.number(),
    });

    const { parser: pz } = await buildCompiledParser(zSchema);
    const pv = await buildValibotCompiledParser(vSchema);

    // Case 1: non-enumerable `a` + extra enumerable key -> MUST REJECT (previously false accept!)
    const withExtra: Record<string, unknown> = { b: 2, c: 3, d: 4, e: 5, f: 6, g: 7, EXTRA: "evil" };
    Object.defineProperty(withExtra, "a", { value: 1, enumerable: false });
    expect(zSchema.safeParse(withExtra).success).toBe(false);
    expect(pz.safeParse(withExtra).ok).toBe(false);
    expect(v.safeParse(vSchema, withExtra).success).toBe(false);
    expect(pv.safeParse(withExtra).ok).toBe(false);

    // Case 2: non-enumerable `a` + own enumerable `__proto__` -> MUST REJECT
    const withProto: unknown = JSON.parse(
      '{"b":2,"c":3,"d":4,"e":5,"f":6,"g":7,"__proto__":{"admin":true}}',
    );
    if (typeof withProto !== "object" || withProto === null) {
      throw new Error("expected object");
    }
    Object.defineProperty(withProto, "a", { value: 1, enumerable: false });
    expect(zSchema.safeParse(withProto).success).toBe(false);
    expect(pz.safeParse(withProto).ok).toBe(false);
    expect(v.safeParse(vSchema, withProto).success).toBe(false);
    expect(pv.safeParse(withProto).ok).toBe(false);

    // Case 3: non-enumerable `a`, NO extra keys -> MUST ACCEPT & materialize enumerable `a`
    const validNonEnum: Record<string, unknown> = { b: 2, c: 3, d: 4, e: 5, f: 6, g: 7 };
    Object.defineProperty(validNonEnum, "a", { value: 1, enumerable: false });
    const zRes = zSchema.safeParse(validNonEnum);
    const tzRes = pz.safeParse(validNonEnum);
    expect(zRes.success).toBe(true);
    expect(tzRes.ok).toBe(true);
    if (tzRes.ok && zRes.success) {
      expect(tzRes.value).not.toBe(validNonEnum);
      expect(sortedKeys(tzRes.value)).toEqual(sortedKeys(zRes.data));
      expect(tzRes.value.a).toBe(1);
    }

    const vRes = v.safeParse(vSchema, validNonEnum);
    const tvRes = pv.safeParse(validNonEnum);
    expect(vRes.success).toBe(true);
    expect(tvRes.ok).toBe(true);
    if (tvRes.ok && vRes.success) {
      expect(sortedKeys(tvRes.value)).toEqual(sortedKeys(vRes.output));
    }

    // Case 4: clean plain object still takes zero-copy fast path
    const clean = { a: 1, b: 2, c: 3, d: 4, e: 5, f: 6, g: 7 };
    expect(pz.parse(clean)).toBe(clean);
    expect(pv.parse(clean)).toBe(clean);
  });

  test("<=6 keys strictObject, looseObject, and catchall materialize non-enumerable own schema keys", async () => {
    const zStrict = z.strictObject({ a: z.number(), b: z.number() });
    const zLoose = z.looseObject({ a: z.number(), b: z.number() });
    const zCatchall = z.object({ a: z.number(), b: z.number() }).catchall(z.string());

    const [{ parser: pStrict }, { parser: pLoose }, { parser: pCatch }] = await Promise.all([
      buildCompiledParser(zStrict),
      buildCompiledParser(zLoose),
      buildCompiledParser(zCatchall),
    ]);

    const input: Record<string, unknown> = { b: 2 };
    Object.defineProperty(input, "a", { value: 1, enumerable: false });

    for (const [schema, parser] of [
      [zStrict, pStrict],
      [zLoose, pLoose],
      [zCatchall, pCatch],
    ] as const) {
      const zr = schema.safeParse(input);
      const tr = parser.safeParse(input);
      expect(zr.success).toBe(true);
      expect(tr.ok).toBe(true);
      if (zr.success && tr.ok) {
        expect(JSON.stringify(tr.value)).toBe(JSON.stringify(zr.data));
        expect(sortedKeys(tr.value)).toEqual(["a", "b"]);
      }
    }

    // Clean plain input still returns zero-copy
    const clean = { a: 1, b: 2 };
    expect(pStrict.parse(clean)).toBe(clean);
    expect(pLoose.parse(clean)).toBe(clean);
    expect(Object.is(pCatch.parse(clean), clean)).toBe(true);
  });

  test("Valibot looseObject & objectWithRest skip inherited and proto keys matching Valibot v1", async () => {
    const vLoose = v.looseObject({ a: v.number() });
    const vRest = v.objectWithRest({ a: v.number() }, v.number());
    const pLoose = await buildValibotCompiledParser(vLoose);
    const pRest = await buildValibotCompiledParser(vRest);

    const proto = { inherited: "not-a-number" };
    const obj: unknown = Object.assign(Object.create(proto), { a: 1 });

    const rLoose = v.safeParse(vLoose, obj);
    const tLoose = pLoose.safeParse(obj);
    expect(rLoose.success).toBe(true);
    expect(tLoose.ok).toBe(true);
    if (rLoose.success && tLoose.ok) {
      expect(tLoose.value).toEqual(rLoose.output);
    }

    const rRest = v.safeParse(vRest, obj);
    const tRest = pRest.safeParse(obj);
    expect(rRest.success).toBe(true);
    expect(tRest.ok).toBe(true);
    if (rRest.success && tRest.ok) {
      expect(tRest.value).toEqual(rRest.output);
    }
  });

  test("exhaustive record rejects non-enumerable own required key + extra enumerable key", async () => {
    const schema = z.record(z.enum(["a", "b"]), z.number());
    const { parser } = await buildCompiledParser(schema);

    const bad: Record<string, unknown> = { b: 2, EXTRA: "evil" };
    Object.defineProperty(bad, "a", { value: 1, enumerable: false });
    expect(schema.safeParse(bad).success).toBe(false);
    expect(parser.safeParse(bad).ok).toBe(false);

    const clean = { a: 1, b: 2 };
    expect(parser.parse(clean)).toBe(clean);
  });
});

describe("Spock regression tests — transform pruning, overlapping edits & shadowing", () => {
  test("never deletes or corrupts top-level unused validation statements (Zod & Valibot)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ts-spock-2a-"));
    try {
      const zodEntry = join(dir, "zod-assert.ts");
      await writeFile(
        zodEntry,
        [
          'import { z } from "zod";',
          "const Config = z.object({ port: z.number().int() });",
          'const _bootCheck = Config.parse(Reflect.get(globalThis, "__BOOT_CFG"));',
          "export function ok() { return 42; }",
        ].join("\n"),
        "utf8",
      );

      const resZ = await esbuild.build({
        entryPoints: [zodEntry],
        bundle: true,
        write: false,
        format: "esm",
        platform: "node",
        nodePaths: [NODE_MODULES],
        plugins: [turboschemaEsbuild({ runtimeSpecifier: RUNTIME_ENTRY })],
      });
      const bundleZ = resZ.outputFiles[0]?.text ?? "";
      expect(bundleZ).not.toContain("$ZodString");
      expect(bundleZ).toContain("function ok");

      // Execute bundle with invalid __BOOT_CFG -> top-level Config.parse MUST still throw!
      const outZ = join(dir, "zod-out.mjs");
      await writeFile(outZ, bundleZ, "utf8");
      expectModuleThrows(outZ, "__BOOT_CFG", '{"port":"bad"}');

      // Execute with valid __BOOT_CFG -> succeeds and exports ok()
      setGlobal("__BOOT_CFG", { port: 8080 });
      const modZ: unknown = await import(pathToFileURL(outZ).href);
      const okFnZ = typeof modZ === "object" && modZ !== null ? Reflect.get(modZ, "ok") : undefined;
      expect(typeof okFnZ).toBe("function");
      if (typeof okFnZ === "function") expect(okFnZ()).toBe(42);
      delGlobal("__BOOT_CFG");

      // Same for Valibot top-level unused `const _check = v.parse(Config, ...)`
      const valEntry = join(dir, "val-assert.ts");
      await writeFile(
        valEntry,
        [
          'import * as v from "valibot";',
          "const Config = v.object({ port: v.number() });",
          'const _bootCheck = v.parse(Config, Reflect.get(globalThis, "__BOOT_VCFG"));',
          "export function ok() { return 99; }",
        ].join("\n"),
        "utf8",
      );

      const resV = await esbuild.build({
        entryPoints: [valEntry],
        bundle: true,
        write: false,
        format: "esm",
        platform: "node",
        nodePaths: [NODE_MODULES],
        plugins: [turboschemaEsbuild({ runtimeSpecifier: RUNTIME_ENTRY })],
      });
      const bundleV = resV.outputFiles[0]?.text ?? "";
      expect(bundleV).toContain("function ok");

      const outV = join(dir, "val-out.mjs");
      await writeFile(outV, bundleV, "utf8");
      expectModuleThrows(outV, "__BOOT_VCFG", '{"port":"bad"}');

      setGlobal("__BOOT_VCFG", { port: 3000 });
      const modV: unknown = await import(pathToFileURL(outV).href);
      const okFnV = typeof modV === "object" && modV !== null ? Reflect.get(modV, "ok") : undefined;
      expect(typeof okFnV).toBe("function");
      if (typeof okFnV === "function") expect(okFnV()).toBe(99);
      delGlobal("__BOOT_VCFG");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("Valibot auto-mode respects lexical shadowing of schema arguments", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ts-spock-2e-"));
    try {
      const entry = join(dir, "shadow.ts");
      await writeFile(
        entry,
        [
          'import * as v from "valibot";',
          "const S = v.string();",
          "export function parseDynamic(S: v.GenericSchema, x: unknown) {",
          "  return v.parse(S, x);",
          "}",
          "export function parseStatic(x: unknown) {",
          "  return v.parse(S, x);",
          "}",
        ].join("\n"),
        "utf8",
      );

      const res = await esbuild.build({
        entryPoints: [entry],
        bundle: true,
        write: false,
        format: "esm",
        platform: "node",
        nodePaths: [NODE_MODULES],
        plugins: [turboschemaEsbuild({ runtimeSpecifier: RUNTIME_ENTRY })],
      });
      const out = join(dir, "shadow-out.mjs");
      await writeFile(out, res.outputFiles[0]?.text ?? "", "utf8");
      const mod: unknown = await import(pathToFileURL(out).href);
      const parseDynamic =
        typeof mod === "object" && mod !== null ? Reflect.get(mod, "parseDynamic") : undefined;
      const parseStatic =
        typeof mod === "object" && mod !== null ? Reflect.get(mod, "parseStatic") : undefined;
      if (typeof parseDynamic !== "function" || typeof parseStatic !== "function") {
        throw new Error("missing exports");
      }

      // Parameter S = v.number() MUST parse numbers (not top-level v.string()!)
      expect(parseDynamic(v.number(), 123)).toBe(123);
      expect(() => parseDynamic(v.number(), "nope")).toThrow();
      expect(parseStatic("hello")).toBe("hello");
      expect(() => parseStatic(123)).toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("nested calls and partial fallback never produce overlapping edits or prune live imports", async () => {
    const src = [
      'import { z } from "zod";',
      "const Inner = z.string();",
      "const Outer = z.string().min(2);",
      "const Bad = z.string().superRefine((s, ctx) => { if (!s.startsWith('ok')) ctx.addIssue({ code: 'custom', message: 'bad' }); });",
      "export const nested = (x: unknown) => Outer.parse(Inner.parse(x));",
      "export const fallback = (x: unknown) => Bad.parse(x);",
    ].join("\n");

    const transformed = await transformSource(src, "/tmp/spock-nested-fallback.ts", { auto: true });
    expect(transformed).not.toBeNull();
    const code = transformed?.code ?? "";
    expect(code).toContain('import { z } from "zod"');
    expect(code).toContain("Bad.parse(x)");
    expect(code).not.toContain("const Inner");
    expect(code).not.toContain("const Outer");
  });
});

describe("Spock regression tests — intersection key reconciliation & nonStrict wrappers", () => {
  test("Zod v4 intersection reconciles strictObject keys through nullable, optional, default, prefault, nonoptional, and pipe", async () => {
    const cases = [
      {
        name: "strict.nullable() & strict",
        schema: z.intersection(
          z.strictObject({ a: z.number() }).nullable(),
          z.strictObject({ b: z.string() }),
        ),
        inputs: [{ a: 1, b: "x" }, { a: 1, b: "x", extra: 9 }, null],
      },
      {
        name: "strict.optional() & strict.optional()",
        schema: z.intersection(
          z.strictObject({ a: z.number(), opt: z.string().optional() }).optional(),
          z.strictObject({ b: z.string() }).optional(),
        ),
        inputs: [{ a: 1, b: "x" }, { a: 1, b: "x", extra: 9 }, undefined],
      },
      {
        name: "strict.default() & strict.default()",
        schema: z.intersection(
          z.strictObject({ a: z.number() }).default({ a: 0 }),
          z.strictObject({ b: z.string() }).default({ b: "d" }),
        ),
        inputs: [{ a: 1, b: "x" }, { a: 1, b: "x", extra: 9 }, undefined],
      },
      {
        name: "strict.prefault() & strict",
        schema: z.intersection(
          z.strictObject({ a: z.number() }).prefault({ a: 0 }),
          z.strictObject({ b: z.string() }),
        ),
        inputs: [{ a: 1, b: "x" }, { a: 1, b: "x", extra: 9 }],
      },
      {
        name: "strict.optional().nonoptional() & strict",
        schema: z.intersection(
          z.strictObject({ a: z.number() }).optional().nonoptional(),
          z.strictObject({ b: z.string() }),
        ),
        inputs: [{ a: 1, b: "x" }, { a: 1, b: "x", extra: 9 }],
      },
      {
        name: "strict.pipe(strict) & strict",
        schema: z.intersection(
          z.strictObject({ a: z.number() }).pipe(z.strictObject({ a: z.number() })),
          z.strictObject({ b: z.string() }),
        ),
        inputs: [{ a: 1, b: "x" }, { a: 1, b: "x", extra: 9 }],
      },
      {
        name: "nested (strict & strict).default() & strict",
        schema: z.intersection(
          z
            .intersection(z.strictObject({ a: z.number() }), z.strictObject({ c: z.boolean() }))
            .default({ a: 0, c: false }),
          z.strictObject({ b: z.string() }),
        ),
        inputs: [
          { a: 1, b: "x", c: true },
          { a: 1, b: "x", c: true, extra: 9 },
        ],
      },
      {
        name: "strict.catch() & strict keeps catch recovery semantics",
        schema: z.intersection(
          z.strictObject({ a: z.number() }).catch({ a: 0 }),
          z.strictObject({ b: z.string() }),
        ),
        inputs: [
          { a: 1, b: "x" },
          { a: 1, b: "x", extra: 9 },
        ],
      },
    ];

    for (const c of cases) {
      const { parser } = await buildCompiledParser(c.schema);
      for (const inp of c.inputs) {
        const zr = c.schema.safeParse(inp);
        const tr = parser.safeParse(inp);
        expect(tr.ok).toBe(zr.success);
        if (zr.success && tr.ok) {
          expect(tr.value).toEqual(zr.data);
        }
      }
    }
  });

  test("Valibot v.intersect([strictObject, strictObject]) validates branches strictly without Zod reconciliation", async () => {
    const schema = v.intersect([
      v.strictObject({ a: v.number() }),
      v.strictObject({ b: v.string() }),
    ]);
    const parser = await buildValibotCompiledParser(schema);

    for (const inp of [{ a: 1, b: "x" }, { a: 1, b: "x", extra: 9 }, { a: 1 }]) {
      expect(parser.safeParse(inp).ok).toBe(v.safeParse(schema, inp).success);
    }

    // Overlapping identical keys in Valibot strict objects still succeed
    const sameKeys = v.intersect([
      v.strictObject({ a: v.number() }),
      v.strictObject({ a: v.pipe(v.number(), v.minValue(10)) }),
    ]);
    const pSame = await buildValibotCompiledParser(sameKeys);
    expect(pSame.safeParse({ a: 15 }).ok).toBe(true);
    expect(pSame.safeParse({ a: 5 }).ok).toBe(false);
    expect(pSame.safeParse({ a: 15, extra: 1 }).ok).toBe(false);
  });
});
