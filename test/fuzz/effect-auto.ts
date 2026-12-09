/**
 * Real esbuild-bundled zero-code-change auto-mode differential oracle for @turboschema/effect.
 *
 * Compares identical Effect Schema TypeScript programs bundled twice via real esbuild:
 *  - Bundle A: WITHOUT turboschemaEsbuild (live `effect/Schema` bundled in)
 *  - Bundle B: WITH turboschemaEsbuild (zero-code-change AOT compilation)
 *
 * Verifies:
 *  - Exact runtime behavioral parity across Schema.decodeUnknownSync, Schema.is, Schema.asserts
 *    (both curried and immediate invocations, single-file and multi-file, all import styles,
 *    and all excess property modes: ignore, error, preserve)
 *  - 0 effect runtime bytes in Bundle B
 *  - 0 eval / new Function in Bundle B
 */

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import * as esbuild from "esbuild";
import fc from "fast-check";
import { turboschemaEsbuild } from "@turboschema/esbuild";
import { cloneInput, compareOutputs, createAdversarialInputs, previewInput } from "./lib.ts";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const RUNTIME_ENTRY = resolve(REPO_ROOT, "packages/turboschema-runtime/dist/index.js");
const NODE_MODULES_DIR = resolve(REPO_ROOT, "node_modules");

type ExcessMode = "ignore" | "error" | "preserve";

export interface EffectBundleAutoFailure {
  readonly caseName: string;
  readonly detail: string;
  readonly inputPreview?: string;
}

async function importBundleCode(
  code: string,
  dir: string,
  name: string,
): Promise<Record<string, unknown>> {
  const file = join(dir, name);
  await writeFile(file, code, "utf8");
  const mod: unknown = await import(pathToFileURL(file).href);
  if (typeof mod !== "object" || mod === null) {
    throw new Error(`bundled module ${name} did not export an object`);
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(mod)) out[k] = v;
  return out;
}

interface BundledCaseSpec {
  readonly name: string;
  readonly files: Record<string, string>;
  readonly entry: string;
  readonly exports: ReadonlyArray<string>;
  readonly inputs: ReadonlyArray<unknown>;
}

function buildBundledAutoCases(seed: number): BundledCaseSpec[] {
  const rng = fc.sample(
    fc.record({
      importStyle: fc.constantFrom<"ns" | "root" | "named">("ns", "root", "named"),
      excessMode: fc.constantFrom<ExcessMode>("ignore", "error", "preserve"),
      useMultiFile: fc.boolean(),
      schemaVariant: fc.constantFrom<
        "struct_opt" | "disc_union" | "transforms" | "record_tuple" | "suspend_tree"
      >("struct_opt", "disc_union", "transforms", "record_tuple", "suspend_tree"),
    }),
    { numRuns: 10, seed },
  );

  const adversarial = createAdversarialInputs().slice(0, 35);

  return rng.map((cfg, idx): BundledCaseSpec => {
    let schemaBody: string;
    let extraInputs: unknown[];

    switch (cfg.schemaVariant) {
      case "struct_opt":
        schemaBody = `
export const TargetSchema = Schema.Struct({
  id: Schema.UUID,
  name: Schema.Trim.pipe(Schema.minLength(1), Schema.maxLength(16)),
  score: Schema.optionalWith(Schema.Int.pipe(Schema.between(0, 100)), { default: () => 10 }),
  note: Schema.optionalWith(Schema.String, { nullable: true }),
  exactTag: Schema.optionalWith(Schema.Literal("a", "b"), { exact: true }),
});`;
        extraInputs = [
          { id: "550e8400-e29b-41d4-a716-446655440000", name: "  Leo  " },
          { id: "550e8400-e29b-41d4-a716-446655440000", name: "Leo", score: 50, note: null, extra: 1 },
          { id: "550e8400-e29b-41d4-a716-446655440000", name: "Leo", exactTag: undefined },
          { id: "550e8400-e29b-41d4-a716-446655440000", name: "Leo", exactTag: "a", score: 0 },
          { id: "bad-uuid", name: "Leo" },
          { id: "550e8400-e29b-41d4-a716-446655440000", name: "   " },
        ];
        break;
      case "disc_union":
        schemaBody = `
export const TargetSchema = Schema.Union(
  Schema.Struct({
    _tag: Schema.Literal("ping"),
    seq: Schema.Int.pipe(Schema.nonNegative()),
  }),
  Schema.Struct({
    _tag: Schema.Literal("msg"),
    text: Schema.Trim.pipe(Schema.nonEmptyString()),
    urgent: Schema.optionalWith(Schema.Boolean, { default: () => false }),
  }),
  Schema.Struct({
    _tag: Schema.Literal("num"),
    val: Schema.NumberFromString.pipe(Schema.finite()),
  }),
);`;
        extraInputs = [
          { _tag: "ping", seq: 0 },
          { _tag: "ping", seq: 5, extra: true },
          { _tag: "ping", seq: -1 },
          { _tag: "msg", text: "  hello  " },
          { _tag: "msg", text: "hello", urgent: true },
          { _tag: "msg", text: "   " },
          { _tag: "num", val: "42.5" },
          { _tag: "num", val: 42.5 },
          { _tag: "num", val: "NaN" },
          { _tag: "other" },
        ];
        break;
      case "transforms":
        schemaBody = `
export const TargetSchema = Schema.Struct({
  n: Schema.NumberFromString.pipe(Schema.finite()),
  low: Schema.Lowercase.pipe(Schema.minLength(1)),
  cap: Schema.Capitalize,
  when: Schema.Date,
  parsed: Schema.parseJson(Schema.Struct({ ok: Schema.Boolean })),
});`;
        extraInputs = [
          {
            n: "3.14",
            low: "HELLO",
            cap: "world",
            when: "2026-01-01T00:00:00.000Z",
            parsed: '{"ok":true}',
          },
          {
            n: 3.14,
            low: "hello",
            cap: "World",
            when: new Date("2026-01-01T00:00:00.000Z"),
            parsed: { ok: true },
          },
          {
            n: "NaN",
            low: "hi",
            cap: "a",
            when: "2026-01-01T00:00:00.000Z",
            parsed: '{"ok":true}',
          },
          {
            n: "1",
            low: "hi",
            cap: "a",
            when: "not-a-date",
            parsed: '{"ok":true}',
          },
          {
            n: "1",
            low: "hi",
            cap: "a",
            when: "2026-01-01T00:00:00.000Z",
            parsed: "{bad",
          },
        ];
        break;
      case "record_tuple":
        schemaBody = `
export const TargetSchema = Schema.Struct({
  scores: Schema.Record({ key: Schema.String.pipe(Schema.minLength(2)), value: Schema.Int }),
  pair: Schema.Tuple(Schema.String, Schema.optionalElement(Schema.Boolean)),
  items: Schema.NonEmptyArray(Schema.Number.pipe(Schema.nonNaN())),
});`;
        extraInputs = [
          { scores: { ab: 1, cd: 2 }, pair: ["x"], items: [1, 2.5] },
          { scores: { ab: 1, x: "ignored-or-err" }, pair: ["x", true], items: [Infinity] },
          { scores: {}, pair: ["x", undefined], items: [0] },
          { scores: {}, pair: ["x", true, "extra"], items: [1] },
          { scores: {}, pair: ["x"], items: [] },
          { scores: {}, pair: ["x"], items: [Number.NaN] },
        ];
        break;
      case "suspend_tree":
        schemaBody = `
interface NodeIn { readonly label: string; readonly children?: ReadonlyArray<NodeIn>; }
interface NodeOut { readonly label: string; readonly children: ReadonlyArray<NodeOut>; }
export const TargetSchema: Schema.Schema<NodeOut, NodeIn> = Schema.Struct({
  label: Schema.Trim.pipe(Schema.minLength(1)),
  children: Schema.optionalWith(Schema.Array(Schema.suspend(() => TargetSchema)), { default: () => [] }),
});`;
        extraInputs = [
          { label: "  root  " },
          { label: "root", children: [{ label: "  child  " }], extra: 1 },
          { label: "root", children: [{ label: "child", children: [] }] },
          { label: "   ", children: [] },
          { label: "root", children: [{ label: 123 }] },
        ];
        break;
    }

    const optsLiteral =
      cfg.excessMode === "ignore"
        ? ""
        : `, { onExcessProperty: ${JSON.stringify(cfg.excessMode)} }`;

    const files: Record<string, string> = {};
    const entryLines: string[] = [];

    if (cfg.useMultiFile) {
      files["schema.ts"] = `import * as Schema from "effect/Schema";\n${schemaBody}\n`;
      if (cfg.importStyle === "ns") {
        entryLines.push(`import * as Schema from "effect/Schema";`);
        entryLines.push(`import { TargetSchema } from "./schema";`);
        entryLines.push(`export const decode = Schema.decodeUnknownSync(TargetSchema${optsLiteral});`);
        entryLines.push(`export const decodeImm = (x: unknown) => Schema.decodeUnknownSync(TargetSchema${optsLiteral})(x);`);
        entryLines.push(`export const guard = Schema.is(TargetSchema${optsLiteral});`);
        entryLines.push(`export const assertFn = Schema.asserts(TargetSchema${optsLiteral});`);
      } else if (cfg.importStyle === "root") {
        entryLines.push(`import { Schema } from "effect";`);
        entryLines.push(`import { TargetSchema } from "./schema";`);
        entryLines.push(`export const decode = Schema.decodeUnknownSync(TargetSchema${optsLiteral});`);
        entryLines.push(`export const decodeImm = (x: unknown) => Schema.decodeUnknownSync(TargetSchema${optsLiteral})(x);`);
        entryLines.push(`export const guard = Schema.is(TargetSchema${optsLiteral});`);
        entryLines.push(`export const assertFn = Schema.asserts(TargetSchema${optsLiteral});`);
      } else {
        entryLines.push(`import { decodeUnknownSync, is, asserts } from "effect/Schema";`);
        entryLines.push(`import { TargetSchema } from "./schema";`);
        entryLines.push(`export const decode = decodeUnknownSync(TargetSchema${optsLiteral});`);
        entryLines.push(`export const decodeImm = (x: unknown) => decodeUnknownSync(TargetSchema${optsLiteral})(x);`);
        entryLines.push(`export const guard = is(TargetSchema${optsLiteral});`);
        entryLines.push(`export const assertFn = asserts(TargetSchema${optsLiteral});`);
      }
    } else {
      const localSchemaBody = schemaBody.replace(/export const TargetSchema\b/, "const TargetSchema");
      if (cfg.importStyle === "root") {
        entryLines.push(`import { Schema } from "effect";`);
      } else {
        entryLines.push(`import * as Schema from "effect/Schema";`);
      }
      entryLines.push(localSchemaBody);
      entryLines.push(`export const decode = Schema.decodeUnknownSync(TargetSchema${optsLiteral});`);
      entryLines.push(`export const decodeImm = (x: unknown) => Schema.decodeUnknownSync(TargetSchema${optsLiteral})(x);`);
      entryLines.push(`export const guard = Schema.is(TargetSchema${optsLiteral});`);
      entryLines.push(`export const assertFn = Schema.asserts(TargetSchema${optsLiteral});`);
    }

    files["entry.ts"] = entryLines.join("\n") + "\n";

    return {
      name: `auto_${idx}_${cfg.schemaVariant}_${cfg.importStyle}_${cfg.excessMode}_${cfg.useMultiFile ? "multi" : "single"}`,
      files,
      entry: "entry.ts",
      exports: ["decode", "decodeImm", "guard", "assertFn"],
      inputs: [...extraInputs, ...adversarial],
    };
  });
}

export async function runEffectBundledAutoFuzz(seed = 20260406): Promise<EffectBundleAutoFailure[]> {
  const dir = await mkdtemp(join(tmpdir(), "effect-bundled-auto-fuzz-"));
  const failures: EffectBundleAutoFailure[] = [];

  try {
    const cases = buildBundledAutoCases(seed);
    for (const c of cases) {
      const caseDir = join(dir, c.name);
      await mkdir(caseDir, { recursive: true });
      for (const [rel, content] of Object.entries(c.files)) {
        await writeFile(join(caseDir, rel), content, "utf8");
      }
      const entryPath = join(caseDir, c.entry);

      // Bundle A: WITHOUT turboschemaEsbuild (live effect)
      const baseline = await esbuild.build({
        entryPoints: [entryPath],
        bundle: true,
        format: "esm",
        platform: "neutral",
        mainFields: ["module", "main"],
        nodePaths: [NODE_MODULES_DIR],
        write: false,
      });
      const baseCode = baseline.outputFiles[0]?.text ?? "";

      // Bundle B: WITH turboschemaEsbuild (zero-code-change auto mode)
      const optimized = await esbuild.build({
        entryPoints: [entryPath],
        bundle: true,
        format: "esm",
        platform: "neutral",
        mainFields: ["module", "main"],
        nodePaths: [NODE_MODULES_DIR],
        write: false,
        alias: { "@turboschema/runtime": RUNTIME_ENTRY },
        plugins: [turboschemaEsbuild({ runtimeSpecifier: RUNTIME_ENTRY })],
      });
      const optCode = optimized.outputFiles[0]?.text ?? "";

      if (
        optCode.includes("node_modules/effect") ||
        optCode.includes("ParseError") ||
        optCode.includes("TreeFormatter")
      ) {
        failures.push({
          caseName: c.name,
          detail: "optimized bundle still contains effect runtime code",
        });
        continue;
      }

      if (optCode.includes("new Function") || /\beval\s*\(/.test(optCode)) {
        failures.push({
          caseName: c.name,
          detail: "optimized bundle contains forbidden eval or new Function",
        });
        continue;
      }

      const baseMod = await importBundleCode(baseCode, caseDir, "baseline.mjs");
      const optMod = await importBundleCode(optCode, caseDir, "optimized.mjs");

      let caseFailed = false;
      for (const fnName of c.exports) {
        const baseFn = baseMod[fnName];
        const optFn = optMod[fnName];
        if (typeof baseFn !== "function" || typeof optFn !== "function") {
          failures.push({
            caseName: c.name,
            detail: `missing exported function '${fnName}'`,
          });
          caseFailed = true;
          break;
        }

        for (const rawInput of c.inputs) {
          const inBase = cloneInput(rawInput);
          const inOpt = cloneInput(rawInput);

          let baseThrew = false;
          let baseRes: unknown;
          try {
            baseRes = baseFn(inBase);
          } catch {
            baseThrew = true;
          }

          let optThrew = false;
          let optRes: unknown;
          try {
            optRes = optFn(inOpt);
          } catch {
            optThrew = true;
          }

          if (baseThrew !== optThrew) {
            failures.push({
              caseName: c.name,
              detail: `${fnName}: baseline threw=${String(baseThrew)} vs optimized threw=${String(optThrew)}`,
              inputPreview: previewInput(rawInput),
            });
            caseFailed = true;
            break;
          }
          if (!baseThrew && !optThrew) {
            const diff = compareOutputs(optRes, baseRes, "$", true);
            if (diff) {
              failures.push({
                caseName: c.name,
                detail: `${fnName}: output mismatch: ${diff}`,
                inputPreview: previewInput(rawInput),
              });
              caseFailed = true;
              break;
            }
          }
        }
        if (caseFailed) break;
      }
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }

  return failures;
}
