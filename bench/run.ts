/**
 * Benchmark comparing Zod v4 (jitless, as in Cloudflare Durable Objects / workerd)
 * vs zod-do AOT compiled parsers & stringifiers:
 *  1. Minified + gzipped production bundle size
 *  2. Runtime throughput (ns/op & M ops/sec) on valid + invalid DO WebSocket payloads
 *  3. Specialized stringify vs JSON.stringify
 */

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import * as esbuild from "esbuild";
import { z } from "zod";
import { zodDoEsbuild } from "../src/plugins/esbuild.ts";
import { buildCompiledParser, buildCompiledStringifier } from "../test/helpers.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");
const RUNTIME_ENTRY = resolve(REPO_ROOT, "src/runtime.ts");
const PACKAGE_ENTRY = resolve(REPO_ROOT, "src/index.ts");

const ClientMessage = z.discriminatedUnion("type", [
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
    ops: z
      .array(
        z.strictObject({
          op: z.enum(["set", "del"]),
          key: z.string().min(1).max(64),
          val: z.string().max(1024).optional(),
        }),
      )
      .max(50),
  }),
]);

async function measureBundleSizes() {
  const dir = await mkdtemp(join(tmpdir(), "zod-do-bench-"));
  try {
    const schemaSrc = `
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
    const baselineWorker = `
import { ClientMessage } from "./schema.ts";
export function handle(raw: unknown) {
  return ClientMessage.safeParse(raw);
}
export function serialize(msg: unknown) {
  return JSON.stringify(msg);
}
`;
    const compiledWorker = `
import { compile, compileStringify } from "zod-do";
import { ClientMessage } from "./schema.ts";
const parseMsg = compile(ClientMessage);
const stringifyMsg = compileStringify(ClientMessage);
export function handle(raw: unknown) {
  return parseMsg.safeParse(raw);
}
export function serialize(msg: Parameters<typeof stringifyMsg>[0]) {
  return stringifyMsg(msg);
}
`;
    await writeFile(join(dir, "schema.ts"), schemaSrc);
    await writeFile(join(dir, "baseline.ts"), baselineWorker);
    await writeFile(join(dir, "compiled.ts"), compiledWorker);

    const common: esbuild.BuildOptions = {
      bundle: true,
      minify: true,
      format: "esm",
      platform: "neutral",
      mainFields: ["module", "main"],
      write: false,
      nodePaths: [join(REPO_ROOT, "node_modules")],
    };

    const [baseRes, compRes] = await Promise.all([
      esbuild.build({ ...common, entryPoints: [join(dir, "baseline.ts")] }),
      esbuild.build({
        ...common,
        entryPoints: [join(dir, "compiled.ts")],
        alias: {
          "zod-do": PACKAGE_ENTRY,
          "zod-do/runtime": RUNTIME_ENTRY,
        },
        plugins: [zodDoEsbuild({ runtimeSpecifier: RUNTIME_ENTRY })],
      }),
    ]);

    const baseBytes = baseRes.outputFiles![0]!.contents;
    const compBytes = compRes.outputFiles![0]!.contents;
    return {
      zodMinBytes: baseBytes.byteLength,
      zodGzipBytes: gzipSync(baseBytes).byteLength,
      zodDoMinBytes: compBytes.byteLength,
      zodDoGzipBytes: gzipSync(compBytes).byteLength,
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function bench(name: string, iterations: number, fn: () => unknown): { name: string; nsPerOp: number; opsPerSec: number } {
  // Warmup
  let sink: unknown;
  for (let i = 0; i < Math.min(20_000, iterations); i++) sink = fn();
  const start = Bun.nanoseconds();
  for (let i = 0; i < iterations; i++) sink = fn();
  const elapsedNs = Bun.nanoseconds() - start;
  if (sink === Symbol.for("__never__")) console.log(sink);
  const nsPerOp = elapsedNs / iterations;
  const opsPerSec = 1e9 / nsPerOp;
  return { name, nsPerOp, opsPerSec };
}

function fmtBytes(b: number): string {
  return b >= 1024 ? `${(b / 1024).toFixed(2)} KB` : `${b} B`;
}

async function main() {
  console.log("=== 1. Production Bundle Size (DO Worker: discriminated union + stringify) ===");
  const sizes = await measureBundleSizes();
  console.log(
    `Zod v4 baseline : ${fmtBytes(sizes.zodMinBytes).padStart(9)} minified | ${fmtBytes(sizes.zodGzipBytes).padStart(9)} gzip`,
  );
  console.log(
    `zod-do compiled : ${fmtBytes(sizes.zodDoMinBytes).padStart(9)} minified | ${fmtBytes(sizes.zodDoGzipBytes).padStart(9)} gzip  (${(sizes.zodMinBytes / sizes.zodDoMinBytes).toFixed(1)}x smaller minified, ${(sizes.zodGzipBytes / sizes.zodDoGzipBytes).toFixed(1)}x smaller gzip)`,
  );

  const { parser } = await buildCompiledParser(ClientMessage);
  const { stringify } = await buildCompiledStringifier(ClientMessage);

  const validCursor = { type: "cursor" as const, x: 420, y: 180, seq: 9912 };
  const validPatch = {
    type: "patch" as const,
    rev: 12,
    ops: [
      { op: "set" as const, key: "title", val: "Hello Durable Objects" },
      { op: "set" as const, key: "author", val: "leostera" },
      { op: "del" as const, key: "draft" },
    ],
  };
  const invalidCursor = { type: "cursor", x: 420, y: -5, seq: 9912 };

  // Enable jitless mode to simulate Cloudflare Workers / workerd (no new Function)
  z.config({ jitless: true });

  console.log("\n=== 2. Runtime Throughput (Zod v4 jitless [workerd] vs zod-do AOT) ===");
  const N = 500_000;
  const rows = [
    ["valid cursor (safeParse)", () => ClientMessage.safeParse(validCursor), () => parser.safeParse(validCursor)],
    ["valid cursor (parse)", () => ClientMessage.parse(validCursor), () => parser.parse(validCursor)],
    ["valid patch[3] (safeParse)", () => ClientMessage.safeParse(validPatch), () => parser.safeParse(validPatch)],
    ["invalid cursor (safeParse)", () => ClientMessage.safeParse(invalidCursor), () => parser.safeParse(invalidCursor)],
    ["stringify cursor", () => JSON.stringify(validCursor), () => stringify(validCursor)],
    ["stringify patch[3]", () => JSON.stringify(validPatch), () => stringify(validPatch)],
  ] as const;

  for (const [label, zodFn, compiledFn] of rows) {
    const a = bench("zod", N, zodFn);
    const b = bench("zod-do", N, compiledFn);
    const speedup = a.nsPerOp / b.nsPerOp;
    console.log(
      `${label.padEnd(28)} | baseline: ${a.nsPerOp.toFixed(1).padStart(7)} ns/op | zod-do: ${b.nsPerOp.toFixed(1).padStart(6)} ns/op | ${speedup.toFixed(1)}x faster`,
    );
  }
}

await main();
