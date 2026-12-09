/**
 * Aggressive randomized differential AST fuzzer for zero-code-change auto mode
 * in @turboschema/transform.
 *
 * For every generated TypeScript program (single-file and multi-file), bundles and
 * executes BOTH the untransformed original (live Zod + live Valibot) and the
 * turboschema-transformed output, asserting exact runtime behavioral parity,
 * syntax validity, zero eval/new Function, and 100% dead-code pruning when all
 * schemas in a module compile AOT.
 */

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import * as esbuild from "esbuild";
import fc from "fast-check";
import ts from "typescript";
import { transformSource, type TurboSchemaTransformOptions } from "@turboschema/transform";
import { compareOutputs } from "./lib.ts";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const RUNTIME_ENTRY = resolve(REPO_ROOT, "packages/turboschema-runtime/dist/index.js");
const ZOD_OPT_ENTRY = resolve(REPO_ROOT, "packages/turboschema-zod/dist/index.js");
const VALIBOT_OPT_ENTRY = resolve(REPO_ROOT, "packages/turboschema-valibot/dist/index.js");
const NODE_MODULES_DIR = resolve(REPO_ROOT, "node_modules");

function assertValidTs(code: string, fileName: string): void {
  const sf = ts.createSourceFile(fileName, code, ts.ScriptTarget.ESNext, true, ts.ScriptKind.TS);
  const rawDiags: unknown = Reflect.get(sf, "parseDiagnostics");
  const diags = Array.isArray(rawDiags) ? rawDiags : [];
  if (diags.length > 0) {
    throw new Error(`TS syntax error in ${fileName}:\n${code}`);
  }
}

async function bundleAndLoad(
  dir: string,
  entryPath: string,
  virtualModules: ReadonlyArray<{ readonly id: string; readonly code: string }>,
): Promise<{ bundleCode: string; exports: Record<string, unknown> }> {
  const vMap = new Map(virtualModules.map((m) => [m.id, m.code]));
  const result = await esbuild.build({
    entryPoints: [entryPath],
    bundle: true,
    format: "esm",
    platform: "node",
    nodePaths: [NODE_MODULES_DIR],
    write: false,
    alias: {
      "@turboschema/runtime": RUNTIME_ENTRY,
      "@turboschema/zod": ZOD_OPT_ENTRY,
      "@turboschema/zod/runtime": RUNTIME_ENTRY,
      "@turboschema/valibot": VALIBOT_OPT_ENTRY,
      "@turboschema/valibot/runtime": RUNTIME_ENTRY,
      "turboschema/zod": ZOD_OPT_ENTRY,
      "turboschema/valibot": VALIBOT_OPT_ENTRY,
      "turboschema/runtime": RUNTIME_ENTRY,
    },
    plugins: [
      {
        name: "turboschema-auto-fuzz-virtual",
        setup(build) {
          build.onResolve({ filter: /^virtual:turboschema\// }, (args) => ({
            path: args.path,
            namespace: "ts-v",
          }));
          build.onLoad({ filter: /.*/, namespace: "ts-v" }, (args) => {
            const contents = vMap.get(args.path);
            if (!contents) return null;
            return { contents, loader: "js", resolveDir: dir };
          });
        },
      },
    ],
  });

  const bundleCode = result.outputFiles[0]?.text ?? "";
  const outFile = join(dir, `run-${Date.now()}-${Math.random().toString(36).slice(2)}.mjs`);
  await writeFile(outFile, bundleCode, "utf8");
  const mod: unknown = await import(pathToFileURL(outFile).href);
  if (typeof mod !== "object" || mod === null) {
    throw new Error("bundled module did not export an object");
  }
  const exports: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(mod)) exports[k] = v;
  return { bundleCode, exports };
}

function normalizeResultForParity(res: unknown): unknown {
  if (typeof res !== "object" || res === null) return res;
  // Native Zod safeParse error has ZodError; compiled auto-mode has TurboSchemaError.
  // Native Valibot safeParse returns { typed, success, output, issues }; compiled auto-mode
  // returns { success: true, output } | { success: false, issues }.
  if ("success" in res) {
    if (res.success === false) {
      if ("error" in res) return { success: false, kind: "zod_err" };
      if ("issues" in res) return { success: false, kind: "valibot_err" };
    } else if (res.success === true && "output" in res && "typed" in res) {
      return { success: true, output: res.output };
    }
  }
  return res;
}

export interface AutoFuzzFailure {
  readonly caseName: string;
  readonly detail: string;
}

async function verifyAutoProgram(
  dir: string,
  caseName: string,
  files: Record<string, string>,
  entryFile: string,
  invocations: ReadonlyArray<{ readonly fn: string; readonly args: ReadonlyArray<unknown> }>,
  expectPruned: { readonly zod?: boolean; readonly valibot?: boolean },
  options?: TurboSchemaTransformOptions,
): Promise<AutoFuzzFailure | null> {
  const caseDir = join(dir, caseName);
  const { mkdir } = await import("node:fs/promises");
  await mkdir(caseDir, { recursive: true });

  for (const [rel, content] of Object.entries(files)) {
    const full = join(caseDir, rel);
    await writeFile(full, content, "utf8");
  }

  const entryPath = join(caseDir, entryFile);
  const entrySource = files[entryFile];
  if (entrySource === undefined) {
    return { caseName, detail: `missing entry file ${entryFile}` };
  }

  // 1. Run original untransformed program
  const orig = await bundleAndLoad(caseDir, entryPath, []);

  // 2. Transform entry file with transformSource
  const transformed = await transformSource(entrySource, entryPath, {
    runtimeSpecifier: RUNTIME_ENTRY,
    ...options,
  });

  if (!transformed) {
    return { caseName, detail: "transformSource returned null (expected transformation)" };
  }

  assertValidTs(transformed.code.replace(/^#!.*\n/, ""), `${caseName}/${entryFile}`);
  for (const vm of transformed.virtualModules) {
    assertValidTs(vm.code, vm.id);
    if (vm.code.includes("new Function") || /\beval\s*\(/.test(vm.code)) {
      return { caseName, detail: `virtual module ${vm.id} contained forbidden eval/Function` };
    }
  }

  // 3. Write transformed entry and bundle
  const transformedEntryPath = join(caseDir, `__transformed_${entryFile}`);
  await writeFile(transformedEntryPath, transformed.code, "utf8");
  const opt = await bundleAndLoad(caseDir, transformedEntryPath, transformed.virtualModules);

  if (opt.bundleCode.includes("new Function") || /\beval\s*\(/.test(opt.bundleCode)) {
    return { caseName, detail: "production bundle contained forbidden eval/Function" };
  }

  // 4. Verify dead-code pruning invariants
  if (expectPruned.zod && (opt.bundleCode.includes("ZodError") || opt.bundleCode.includes("node_modules/zod"))) {
    return {
      caseName,
      detail: `expected zod to be pruned from bundle, but found Zod runtime in output.\nTransformed code:\n${transformed.code}`,
    };
  }
  if (
    expectPruned.valibot &&
    (opt.bundleCode.includes("ValiError") || opt.bundleCode.includes("node_modules/valibot"))
  ) {
    return {
      caseName,
      detail: `expected valibot to be pruned from bundle, but found Valibot runtime in output.\nTransformed code:\n${transformed.code}`,
    };
  }

  // 5. Verify exact runtime behavioral parity for every invocation
  for (const inv of invocations) {
    const origFn = orig.exports[inv.fn];
    const optFn = opt.exports[inv.fn];
    if (typeof origFn !== "function" || typeof optFn !== "function") {
      return { caseName, detail: `export '${inv.fn}' missing or not a function` };
    }

    let origThrew = false;
    let origVal: unknown;
    try {
      origVal = origFn(...inv.args);
    } catch {
      origThrew = true;
    }

    let optThrew = false;
    let optVal: unknown;
    try {
      optVal = optFn(...inv.args);
    } catch {
      optThrew = true;
    }

    if (origThrew !== optThrew) {
      return {
        caseName,
        detail: `${inv.fn}(${JSON.stringify(inv.args)}): throw mismatch (origThrew=${String(origThrew)}, optThrew=${String(optThrew)})`,
      };
    }
    if (!origThrew) {
      const diff = compareOutputs(
        normalizeResultForParity(optVal),
        normalizeResultForParity(origVal),
        `${inv.fn}`,
        false,
      );
      if (diff) {
        return {
          caseName,
          detail: `${inv.fn}(${JSON.stringify(inv.args)}): ${diff}`,
        };
      }
    }
  }

  return null;
}

export async function runAutoModeFuzzCampaign(seed = 20260405, numRandomRuns = 20): Promise<AutoFuzzFailure[]> {
  const dir = await mkdtemp(join(tmpdir(), "turboschema-auto-fuzz-"));
  const failures: AutoFuzzFailure[] = [];

  try {
    // 1. Targeted adversarial auto-mode scenarios
    const adversarialCases: Array<{
      name: string;
      files: Record<string, string>;
      entry: string;
      invocations: Array<{ fn: string; args: unknown[] }>;
      expectPruned: { zod?: boolean; valibot?: boolean };
    }> = [
      {
        name: "adv-nested-cross-lib-and-extend-chains",
        files: {
          "shared-zod.ts": `import * as z from "zod";
export const Base = z.strictObject({ id: z.int32().min(1), name: z.string().trim().min(1) });
export const Extended = Base.extend({ active: z.boolean() }).omit({ name: true });
`,
          "shared-vb.ts": `import * as v from "valibot";
export const VbInner = v.strictObject({ id: v.pipe(v.number(), v.safeInteger(), v.minValue(1)), active: v.boolean() });
export const VbOuter = v.strictObject({ id: v.pipe(v.number(), v.safeInteger()), active: v.boolean() });
`,
          "entry.ts": `import * as z from "zod";
import * as v from "valibot";
import type { ZodType } from "zod";
import type { BaseSchema } from "valibot";
import { Base, Extended } from "./shared-zod";
import { VbInner, VbOuter } from "./shared-vb";
import { compileStringify } from "@turboschema/zod";

const Picked = Base.pick({ id: true });
const Alias = Extended;
export type T1 = ZodType<unknown>;
export type T2 = BaseSchema<unknown, unknown, never>;

export const nestedZod = (x: unknown) => Picked.parse(Alias.parse(x));
export const nestedVb = (x: unknown) => v.parse(VbOuter, v.parse(VbInner, x));
export const crossZodInVb = (x: unknown) => v.safeParse(VbOuter, Extended.parse(x));
export const crossVbInZod = (x: unknown) => Extended.safeParse(v.parse(VbInner, x));
export const strPicked = compileStringify(Picked);
`,
        },
        entry: "entry.ts",
        invocations: [
          { fn: "nestedZod", args: [{ id: 1, active: true }] },
          { fn: "nestedZod", args: [{ id: 0, active: true }] },
          { fn: "nestedVb", args: [{ id: 5, active: false }] },
          { fn: "nestedVb", args: [{ id: -1, active: false }] },
          { fn: "crossZodInVb", args: [{ id: 3, active: true }] },
          { fn: "crossZodInVb", args: [{ id: "bad", active: true }] },
          { fn: "crossVbInZod", args: [{ id: 4, active: false }] },
          { fn: "crossVbInZod", args: [{ id: 4, active: "no" }] },
          { fn: "strPicked", args: [{ id: 9 }] },
        ],
        expectPruned: { zod: true, valibot: true },
      },
      {
        name: "adv-shadowing-decoys-optional-chain-destructure",
        files: {
          "entry.ts": `import * as z from "zod";
import * as v from "valibot";

const S = z.strictObject({ n: z.int32() });
const V = v.strictObject({ s: v.string() });
const Custom = {
  parse(x: string) { return "custom:" + x; },
  safeParse(x: string) { return { custom: x }; },
};

export const fastZod = (x: unknown) => S.safeParse(x);
export const fastVb = (x: unknown) => v.safeParse(V, x);
export const decoyJson = (s: string) => JSON.parse(s);
export const decoyDate = (s: string) => Date.parse(s);
export const decoyCustom = (s: string) => Custom.parse(s);
export const decoyCustomSafe = (s: string) => Custom.safeParse(s);
export const shadowedParam = (S: { parse(x: string): string }, x: string) => S.parse(x);
export const shadowedLocal = (x: string) => {
  const S = { parse(y: string) { return "local:" + y; } };
  return S.parse(x);
};
export const shadowedSwitch = (mode: number, x: string) => {
  switch (mode) {
    case 1: {
      const S = { parse(y: string) { return "case1:" + y; } };
      return S.parse(x);
    }
    case 2:
      const V = { parse(y: string) { return "case2:" + y; } };
      return V.parse(x);
    default:
      return "none";
  }
};
export const shadowedValibot = (v: { parse(a: string, b: string): string }) => v.parse("a", "b");
export const optChain = (maybe: { parse(x: number): number } | null) => maybe?.parse(1);
export const optChainSchema = (flag: boolean, x: unknown) => (flag ? S : null)?.parse(x);
`,
        },
        entry: "entry.ts",
        invocations: [
          { fn: "fastZod", args: [{ n: 7 }] },
          { fn: "fastZod", args: [{ n: "bad" }] },
          { fn: "fastVb", args: [{ s: "hi" }] },
          { fn: "fastVb", args: [{ s: 123 }] },
          { fn: "decoyJson", args: ['{"a":1}'] },
          { fn: "decoyDate", args: ["2026-01-01T00:00:00Z"] },
          { fn: "decoyCustom", args: ["ok"] },
          { fn: "decoyCustomSafe", args: ["ok"] },
          { fn: "shadowedParam", args: [{ parse: (s: string) => `p:${s}` }, "hi"] },
          { fn: "shadowedLocal", args: ["hi"] },
          { fn: "shadowedSwitch", args: [1, "hi"] },
          { fn: "shadowedSwitch", args: [2, "hi"] },
          { fn: "shadowedValibot", args: [{ parse: (a: string, b: string) => `${a}+${b}` }] },
          { fn: "optChain", args: [null] },
          { fn: "optChain", args: [{ parse: (n: number) => n + 1 }] },
          { fn: "optChainSchema", args: [false, { n: 1 }] },
          { fn: "optChainSchema", args: [true, { n: 1 }] },
        ],
        // optChainSchema still references S directly, so zod is NOT pruned here; valibot IS pruned!
        expectPruned: { zod: false, valibot: true },
      },
      {
        name: "adv-destructure-and-mixed-fallback",
        files: {
          "entry.ts": `import * as z from "zod";
import * as v from "valibot";

const FastZ = z.strictObject({ k: z.string().min(1) });
const SlowZ = z.string().refine((s) => s.startsWith("z_"));
const KeptZ = z.object({ a: z.number() });
const { parse: destructuredParse } = KeptZ;

const FastV = v.strictObject({ k: v.pipe(v.string(), v.minLength(1)) });
const SlowV = v.pipe(v.string(), v.check((s) => s.startsWith("v_")));

export const runFastZ = (x: unknown) => FastZ.parse(x);
export const runSlowZ = (x: unknown) => SlowZ.safeParse(x);
export const runDestructured = (x: unknown) => destructuredParse(x);
export const runFastV = (x: unknown) => v.is(FastV, x);
export const runSlowV = (x: unknown) => v.safeParse(SlowV, x);
export const nestedFallbackOuterZ = (x: unknown) => SlowZ.safeParse(z.string().trim().parse(x));
export const nestedFallbackInnerV = (x: unknown) => v.safeParse(v.pipe(v.string(), v.toUpperCase()), v.parse(SlowV, x));
`,
        },
        entry: "entry.ts",
        invocations: [
          { fn: "runFastZ", args: [{ k: "ok" }] },
          { fn: "runFastZ", args: [{ k: "" }] },
          { fn: "runSlowZ", args: ["z_123"] },
          { fn: "runSlowZ", args: ["nope"] },
          { fn: "runDestructured", args: [{ a: 42 }] },
          { fn: "runFastV", args: [{ k: "ok" }] },
          { fn: "runFastV", args: [{ k: "" }] },
          { fn: "runSlowV", args: ["v_123"] },
          { fn: "runSlowV", args: ["nope"] },
          { fn: "nestedFallbackOuterZ", args: ["  z_ok  "] },
          { fn: "nestedFallbackOuterZ", args: ["  bad  "] },
          { fn: "nestedFallbackInnerV", args: ["v_abc"] },
          { fn: "nestedFallbackInnerV", args: ["bad"] },
        ],
        expectPruned: { zod: false, valibot: false },
      },
      {
        name: "adv-optional-chain-direct-schema",
        files: {
          "entry.ts": `import * as z from "zod";
const S = z.strictObject({ a: z.number() });
export const normal = (x: unknown) => S.parse(x);
export const optionalCall = (x: unknown) => S?.parse(x);
`,
        },
        entry: "entry.ts",
        invocations: [
          { fn: "normal", args: [{ a: 1 }] },
          { fn: "optionalCall", args: [{ a: 2 }] },
          { fn: "optionalCall", args: [{ a: "bad" }] },
        ],
        expectPruned: { zod: false },
      },
      {
        name: "adv-valibot-named-imports-aliased",
        files: {
          "vb-defs.ts": `import { strictObject, string, pipe, minLength, number, safeInteger } from "valibot";
export const Item = strictObject({ id: pipe(number(), safeInteger()), title: pipe(string(), minLength(1)) });
`,
          "entry.ts": `import { parse as vp, safeParse as vsp, is as vis } from "valibot";
import { Item } from "./vb-defs";

export const doParse = (x: unknown) => vp(Item, x);
export const doSafe = (x: unknown) => vsp(Item, x);
export const doIs = (x: unknown) => vis(Item, x);
`,
        },
        entry: "entry.ts",
        invocations: [
          { fn: "doParse", args: [{ id: 1, title: "ok" }] },
          { fn: "doParse", args: [{ id: 1.5, title: "ok" }] },
          { fn: "doSafe", args: [{ id: 2, title: "hi" }] },
          { fn: "doSafe", args: [{ id: 2, title: "" }] },
          { fn: "doIs", args: [{ id: 3, title: "x" }] },
          { fn: "doIs", args: [null] },
        ],
        expectPruned: { valibot: true },
      },
    ];

    for (const c of adversarialCases) {
      const fail = await verifyAutoProgram(dir, c.name, c.files, c.entry, c.invocations, c.expectPruned);
      if (fail) failures.push(fail);
    }

    // 2. Randomized TypeScript program generator
    const configs = fc.sample(
      fc.record({
        zodImport: fc.constantFrom<"star" | "named" | "alias" | "crossFile">("star", "named", "alias", "crossFile"),
        vbImport: fc.constantFrom<"star" | "named" | "alias" | "none">("star", "named", "alias", "none"),
        useExtendChain: fc.boolean(),
        useNestedCalls: fc.boolean(),
        useExplicitMacro: fc.boolean(),
        includeFallback: fc.boolean(),
        includeShadow: fc.boolean(),
        includeDecoys: fc.boolean(),
        includeTypeImport: fc.boolean(),
      }),
      { numRuns: numRandomRuns, seed },
    );

    for (const [idx, cfg] of configs.entries()) {
      const files: Record<string, string> = {};
      const lines: string[] = [];
      const invocations: Array<{ fn: string; args: unknown[] }> = [];

      const zIdent = cfg.zodImport === "alias" ? "zz" : "z";
      if (cfg.zodImport === "crossFile") {
        files["zod-defs.ts"] = `import * as z from "zod";
export const BaseZ = z.strictObject({ id: z.int32().min(0), tag: z.enum(["a", "b"]) });
`;
        lines.push(`import { BaseZ } from "./zod-defs";`);
        if (cfg.useExtendChain || cfg.includeFallback || cfg.useExplicitMacro) {
          lines.push(`import * as z from "zod";`);
        }
      } else if (cfg.zodImport === "star") {
        lines.push(`import * as z from "zod";`);
      } else if (cfg.zodImport === "named") {
        lines.push(`import { z } from "zod";`);
      } else {
        lines.push(`import { z as zz } from "zod";`);
      }

      if (cfg.includeTypeImport) {
        lines.push(`import type { ZodType } from "zod";`);
        lines.push(`export type _UnusedT = ZodType<string>;`);
      }

      if (cfg.useExplicitMacro) {
        lines.push(`import { compile as cZod } from "@turboschema/zod";`);
      }

      if (cfg.vbImport === "star") {
        lines.push(`import * as v from "valibot";`);
      } else if (cfg.vbImport === "named") {
        lines.push(`import { parse, safeParse, is, strictObject, string, pipe, minLength, check } from "valibot";`);
      } else if (cfg.vbImport === "alias") {
        lines.push(`import { parse as vp, safeParse as vsp, is as vis, strictObject as vso, string as vstr, pipe as vpipe, minLength as vmin, check as vcheck } from "valibot";`);
      }

      if (cfg.zodImport !== "crossFile") {
        lines.push(`const BaseZ = ${zIdent}.strictObject({ id: ${zIdent}.int32().min(0), tag: ${zIdent}.enum(["a", "b"]) });`);
      }

      const activeZodName = cfg.useExtendChain ? "DerivedZ" : "BaseZ";
      if (cfg.useExtendChain) {
        lines.push(`const DerivedZ = BaseZ.extend({ extra: ${zIdent}.string().trim().min(1) });`);
      }

      lines.push(`export const runZodParse = (x: unknown) => ${activeZodName}.parse(x);`);
      lines.push(`export const runZodSafe = (x: unknown) => ${activeZodName}.safeParse(x);`);

      const validZod = cfg.useExtendChain ? { id: 1, tag: "a", extra: "  hi  " } : { id: 1, tag: "a" };
      const badZod = cfg.useExtendChain ? { id: -1, tag: "a", extra: "hi" } : { id: -1, tag: "c" };
      invocations.push(
        { fn: "runZodParse", args: [validZod] },
        { fn: "runZodParse", args: [badZod] },
        { fn: "runZodSafe", args: [validZod] },
        { fn: "runZodSafe", args: [badZod] },
      );

      if (cfg.useNestedCalls) {
        lines.push(`export const runZodNested = (x: unknown) => ${activeZodName}.parse(${activeZodName}.parse(x));`);
        invocations.push(
          { fn: "runZodNested", args: [validZod] },
          { fn: "runZodNested", args: [badZod] },
        );
      }

      if (cfg.useExplicitMacro) {
        lines.push(`const MacroP = cZod(${activeZodName});`);
        lines.push(`export const runMacro = (x: unknown) => MacroP.is(x);`);
        invocations.push(
          { fn: "runMacro", args: [validZod] },
          { fn: "runMacro", args: [badZod] },
        );
      }

      if (cfg.includeFallback) {
        lines.push(`const RefinedZ = ${zIdent}.string().refine((s) => s.length === 3);`);
        lines.push(`export const runFallbackZ = (x: unknown) => RefinedZ.safeParse(x);`);
        invocations.push(
          { fn: "runFallbackZ", args: ["abc"] },
          { fn: "runFallbackZ", args: ["ab"] },
        );
      }

      if (cfg.vbImport !== "none") {
        if (cfg.vbImport === "star") {
          lines.push(`const VbS = v.strictObject({ msg: v.pipe(v.string(), v.minLength(1)) });`);
          lines.push(`export const runVbParse = (x: unknown) => v.parse(VbS, x);`);
          lines.push(`export const runVbSafe = (x: unknown) => v.safeParse(VbS, x);`);
          lines.push(`export const runVbIs = (x: unknown) => v.is(VbS, x);`);
          if (cfg.useNestedCalls) {
            lines.push(`export const runVbNested = (x: unknown) => v.parse(VbS, v.parse(VbS, x));`);
            invocations.push({ fn: "runVbNested", args: [{ msg: "ok" }] }, { fn: "runVbNested", args: [{ msg: "" }] });
          }
          if (cfg.includeFallback) {
            lines.push(`const VbSlow = v.pipe(v.string(), v.check((s) => s === "ok"));`);
            lines.push(`export const runFallbackV = (x: unknown) => v.safeParse(VbSlow, x);`);
            invocations.push({ fn: "runFallbackV", args: ["ok"] }, { fn: "runFallbackV", args: ["no"] });
          }
        } else if (cfg.vbImport === "named") {
          lines.push(`const VbS = strictObject({ msg: pipe(string(), minLength(1)) });`);
          lines.push(`export const runVbParse = (x: unknown) => parse(VbS, x);`);
          lines.push(`export const runVbSafe = (x: unknown) => safeParse(VbS, x);`);
          lines.push(`export const runVbIs = (x: unknown) => is(VbS, x);`);
          if (cfg.useNestedCalls) {
            lines.push(`export const runVbNested = (x: unknown) => parse(VbS, parse(VbS, x));`);
            invocations.push({ fn: "runVbNested", args: [{ msg: "ok" }] }, { fn: "runVbNested", args: [{ msg: "" }] });
          }
          if (cfg.includeFallback) {
            lines.push(`const VbSlow = pipe(string(), check((s) => s === "ok"));`);
            lines.push(`export const runFallbackV = (x: unknown) => safeParse(VbSlow, x);`);
            invocations.push({ fn: "runFallbackV", args: ["ok"] }, { fn: "runFallbackV", args: ["no"] });
          }
        } else {
          lines.push(`const VbS = vso({ msg: vpipe(vstr(), vmin(1)) });`);
          lines.push(`export const runVbParse = (x: unknown) => vp(VbS, x);`);
          lines.push(`export const runVbSafe = (x: unknown) => vsp(VbS, x);`);
          lines.push(`export const runVbIs = (x: unknown) => vis(VbS, x);`);
          if (cfg.useNestedCalls) {
            lines.push(`export const runVbNested = (x: unknown) => vp(VbS, vp(VbS, x));`);
            invocations.push({ fn: "runVbNested", args: [{ msg: "ok" }] }, { fn: "runVbNested", args: [{ msg: "" }] });
          }
          if (cfg.includeFallback) {
            lines.push(`const VbSlow = vpipe(vstr(), vcheck((s) => s === "ok"));`);
            lines.push(`export const runFallbackV = (x: unknown) => vsp(VbSlow, x);`);
            invocations.push({ fn: "runFallbackV", args: ["ok"] }, { fn: "runFallbackV", args: ["no"] });
          }
        }
        invocations.push(
          { fn: "runVbParse", args: [{ msg: "hi" }] },
          { fn: "runVbParse", args: [{ msg: "" }] },
          { fn: "runVbSafe", args: [{ msg: "hi" }] },
          { fn: "runVbSafe", args: [{ msg: 1 }] },
          { fn: "runVbIs", args: [{ msg: "hi" }] },
          { fn: "runVbIs", args: [null] },
        );
      }

      if (cfg.includeShadow) {
        lines.push(`export const runShadow = (${activeZodName}: { parse(s: string): string }) => ${activeZodName}.parse("sh");`);
        invocations.push({ fn: "runShadow", args: [{ parse: (s: string) => `shadow:${s}` }] });
      }
      if (cfg.includeDecoys) {
        lines.push(`export const runDecoy = (s: string) => JSON.parse(s);`);
        invocations.push({ fn: "runDecoy", args: ['{"k":1}'] });
      }

      files["entry.ts"] = lines.join("\n") + "\n";
      const fail = await verifyAutoProgram(
        dir,
        `rand-${idx}`,
        files,
        "entry.ts",
        invocations,
        {
          zod: !cfg.includeFallback,
          valibot: cfg.vbImport !== "none" && !cfg.includeFallback,
        },
      );
      if (fail) failures.push(fail);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }

  return failures;
}
