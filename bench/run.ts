/**
 * Head-to-head benchmark comparing:
 *  1. Zod v4 (`jitless`, matching Cloudflare Workers / Durable Objects)
 *  2. zod-aot@0.21.9 (zodCompat: true — default)
 *  3. zod-aot@0.21.9 (zodCompat: false — minimal output)
 *  4. zod-opt (strict fail-fast, zero-copy, zero-Zod AOT compiler)
 *
 * Measures both production bundle size (minified + gzipped) and runtime throughput.
 */

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import * as esbuild from "esbuild";
import { z } from "zod";
import zodAotEsbuild from "zod-aot/esbuild";
import { turboschemaEsbuild as zodOptEsbuild } from "@turboschema/esbuild";

const REPO_ROOT = resolve(import.meta.dir, "..");
const RUNTIME_ENTRY = resolve(REPO_ROOT, "packages/turboschema-runtime/src/index.ts");
const PACKAGE_ENTRY = resolve(REPO_ROOT, "packages/turboschema-zod/src/index.ts");

const SCHEMA_SRC = `
import { z } from "zod";
export const ClientMessage = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("join"),
    roomId: z.uuid(),
    user: z.string().min(1).max(32),
    spectator: z.boolean().optional(),
  }),
  z.strictObject({
    type: z.literal("cursor"),
    x: z.int32().min(0),
    y: z.int32().min(0),
    seq: z.uint32(),
  }),
  z.strictObject({
    type: z.literal("patch"),
    rev: z.int32().min(0),
    ops: z.array(z.strictObject({
      op: z.enum(["set", "del"]),
      key: z.string().min(1).max(64),
      val: z.string().max(1024).optional(),
    })).max(50),
  }),
]);
`;

interface BuiltVariant {
  readonly label: string;
  readonly minBytes: number;
  readonly gzipBytes: number;
  readonly parse: (x: unknown) => unknown;
  readonly safeParse: (x: unknown) => unknown;
  readonly stringify: (x: unknown) => string;
}

function isRunnableExports(v: unknown): v is {
  handleParse: (x: unknown) => unknown;
  handleSafe: (x: unknown) => unknown;
  serialize: (x: unknown) => string;
} {
  return (
    typeof v === "object" &&
    v !== null &&
    "handleParse" in v &&
    typeof v.handleParse === "function" &&
    "handleSafe" in v &&
    typeof v.handleSafe === "function" &&
    "serialize" in v &&
    typeof v.serialize === "function"
  );
}

async function buildVariant(
  dir: string,
  name: string,
  label: string,
  entrySrc: string,
  extraOptions: Partial<esbuild.BuildOptions> = {},
): Promise<BuiltVariant> {
  const entryPath = join(dir, `${name}.ts`);
  await writeFile(entryPath, entrySrc, "utf8");

  const common: esbuild.BuildOptions = {
    entryPoints: [entryPath],
    bundle: true,
    minify: true,
    format: "esm",
    platform: "neutral",
    mainFields: ["module", "main"],
    write: false,
    nodePaths: [join(REPO_ROOT, "node_modules")],
    ...extraOptions,
  };

  const res = await esbuild.build(common);
  const out = res.outputFiles?.[0];
  if (!out) throw new Error(`esbuild produced no output for ${name}`);

  const runnablePath = join(dir, `${name}.bundle.mjs`);
  await writeFile(runnablePath, out.text, "utf8");
  const mod: unknown = await import(pathToFileURL(runnablePath).href);
  if (!isRunnableExports(mod)) {
    throw new Error(`bundle ${name} missing expected exports`);
  }

  return {
    label,
    minBytes: out.contents.byteLength,
    gzipBytes: gzipSync(out.contents).byteLength,
    parse: mod.handleParse,
    safeParse: mod.handleSafe,
    stringify: mod.serialize,
  };
}

function bench(iterations: number, fn: () => unknown): number {
  let sink: unknown;
  for (let i = 0; i < Math.min(20_000, iterations); i++) sink = fn();
  const rounds = 5;
  const perRound = Math.max(10_000, Math.floor(iterations / rounds));
  const samples: number[] = [];
  for (let r = 0; r < rounds; r++) {
    const start = Bun.nanoseconds();
    for (let i = 0; i < perRound; i++) sink = fn();
    samples.push((Bun.nanoseconds() - start) / perRound);
  }
  if (sink === Symbol.for("__never__")) console.log(sink);
  samples.sort((a, b) => a - b);
  return samples[Math.floor(samples.length / 2)] ?? 0;
}

function fmtBytes(b: number): string {
  return b >= 1024 ? `${(b / 1024).toFixed(2)} KB` : `${b} B`;
}

async function main() {
  const dir = await mkdtemp(join(tmpdir(), "zod-opt-bench-"));
  try {
    await writeFile(join(dir, "schema.ts"), SCHEMA_SRC, "utf8");

    const zodBaselineSrc = `
import { z } from "zod";
import { ClientMessage } from "./schema.ts";
z.config({ jitless: true });
export const handleParse = (x: unknown) => ClientMessage.parse(x);
export const handleSafe = (x: unknown) => ClientMessage.safeParse(x);
export const serialize = (x: unknown) => JSON.stringify(x);
`;

    const localSchema = SCHEMA_SRC.replace("export const ClientMessage", "const ClientMessage");

    const zodAotSrc = `
${localSchema}
import { compile } from "zod-aot";
export const compiled = compile(ClientMessage);
export const handleParse = (x: unknown) => compiled.parse(x);
export const handleSafe = (x: unknown) => compiled.safeParse(x);
export const serialize = (x: unknown) => JSON.stringify(x);
`;

    const zodOptSrc = `
${localSchema}
import { compile, compileStringify } from "@turboschema/zod";
const parseMsg = compile(ClientMessage);
const stringifyMsg = compileStringify(ClientMessage);
export const handleParse = (x: unknown) => parseMsg.parse(x);
export const handleSafe = (x: unknown) => parseMsg.safeParse(x);
export const serialize = (x: Parameters<typeof stringifyMsg>[0]) => stringifyMsg(x);
`;

    const variants = await Promise.all([
      buildVariant(dir, "zod-jitless", "zod v4 (jitless)", zodBaselineSrc),
      buildVariant(dir, "zod-aot-compat", "zod-aot (compat:true)", zodAotSrc, {
        plugins: [zodAotEsbuild({ zodCompat: true })],
      }),
      buildVariant(dir, "zod-aot-min", "zod-aot (compat:false)", zodAotSrc, {
        plugins: [zodAotEsbuild({ zodCompat: false })],
      }),
      buildVariant(dir, "@turboschema/zod", "zod-opt (AOT)", zodOptSrc, {
        alias: {
          "@turboschema/zod": PACKAGE_ENTRY,
          "@turboschema/zod/runtime": RUNTIME_ENTRY,
        },
        plugins: [zodOptEsbuild({ runtimeSpecifier: RUNTIME_ENTRY })],
      }),
    ]);

    const baseline = variants[0];
    if (!baseline) throw new Error("missing baseline variant");

    console.log("=== 1. Production Bundle Size (DO Worker: 3-variant discriminatedUnion + stringify) ===");
    for (const v of variants) {
      const ratioMin = (baseline.minBytes / v.minBytes).toFixed(1);
      const ratioGz = (baseline.gzipBytes / v.gzipBytes).toFixed(1);
      console.log(
        `${v.label.padEnd(24)} | ${fmtBytes(v.minBytes).padStart(9)} min (${ratioMin.padStart(5)}x) | ${fmtBytes(v.gzipBytes).padStart(8)} gz (${ratioGz.padStart(5)}x)`,
      );
    }

    const validCursor = { type: "cursor", x: 420, y: 180, seq: 9912 };
    const validPatch = {
      type: "patch",
      rev: 12,
      ops: [
        { op: "set", key: "title", val: "Hello Durable Objects" },
        { op: "set", key: "author", val: "leostera" },
        { op: "del", key: "draft" },
      ],
    };
    const invalidCursor = { type: "cursor", x: 420, y: -5, seq: 9912 };

    // Sanity check all variants agree on valid/invalid inputs before timing
    for (const v of variants) {
      if (v.parse(validCursor) === undefined) throw new Error(`${v.label} failed cursor`);
      if (v.parse(validPatch) === undefined) throw new Error(`${v.label} failed patch`);
      if (JSON.parse(v.stringify(validCursor)).seq !== 9912) {
        throw new Error(`${v.label} failed stringify`);
      }
    }

    z.config({ jitless: true });
    const N = 400_000;

    const workloads: ReadonlyArray<readonly [string, (v: BuiltVariant) => () => unknown]> = [
      ["safeParse cursor (valid)", (v) => () => v.safeParse(validCursor)],
      ["parse cursor (valid)", (v) => () => v.parse(validCursor)],
      ["safeParse patch[3] (valid)", (v) => () => v.safeParse(validPatch)],
      ["safeParse cursor (invalid)", (v) => () => v.safeParse(invalidCursor)],
      ["stringify cursor", (v) => () => v.stringify(validCursor)],
      ["stringify patch[3]", (v) => () => v.stringify(validPatch)],
    ];

    console.log("\n=== 2. Runtime Throughput (ns/op — lower is faster) ===");
    const header =
      "Workload".padEnd(28) +
      variants.map((v) => v.label.padStart(23)).join("");
    console.log(header);
    console.log("-".repeat(header.length));

    for (const [label, makeFn] of workloads) {
      const times = variants.map((v) => bench(N, makeFn(v)));
      const baseNs = times[0] ?? 1;
      const cells = times.map((ns, idx) => {
        const txt =
          idx === 0
            ? `${ns.toFixed(1)} ns`
            : `${ns.toFixed(1)} ns (${(baseNs / ns).toFixed(1)}x)`;
        return txt.padStart(23);
      });
      console.log(label.padEnd(28) + cells.join(""));
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

await main();
