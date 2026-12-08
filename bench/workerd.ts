/**
 * Real Cloudflare Workers (`workerd` V8) benchmark comparing native schema libraries
 * against `turboschema` AOT compilation (zero schema library, zero `eval` / `new Function`):
 *
 *  Main 3-variant WebSocket union (`ClientMessage`):
 *   - Zod v4 (runtime) vs Zod `z.compile` vs `zod-aot` vs Zod + `turboschema`
 *   - Valibot v1.6 (runtime) vs Valibot + `turboschema`
 *   - ArkType (runtime, jitless in workerd) vs ArkType + `turboschema`
 *   - Effect Schema v3 (runtime) vs Effect + `turboschema`
 *   - Typia (`turboschema/typia` — zero `ts-patch`, straight from TypeScript types)
 *
 *  Strict nested object (`Patch`, since Yup v1 has no discriminated union):
 *   - Yup v1.7 (runtime) vs Yup + `turboschema`
 *
 * Measures four dimensions inside real `workerd`:
 *  1. Production bundle size (minified + gzipped)
 *  2. Actual isolate memory (V8 CDP `Runtime.getHeapUsage` cold & post-load + OS physical footprint Δ/isolate)
 *  3. Isolate startup time (per-isolate cold-boot Δ vs empty worker across N=16 isolates)
 *  4. Runtime throughput (`ns/op` via host-timed large batches, immune to Workers clock clamping)
 */

import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import * as esbuild from "esbuild";
import zodAotEsbuild from "zod-aot/esbuild";
import { turboschemaEsbuild } from "@turboschema/esbuild";

const REPO_ROOT = resolve(import.meta.dir, "..");
const RUNTIME_ENTRY = resolve(REPO_ROOT, "packages/turboschema-runtime/src/index.ts");
const ZOD_PKG_ENTRY = resolve(REPO_ROOT, "packages/turboschema-zod/src/index.ts");
const VALIBOT_PKG_ENTRY = resolve(REPO_ROOT, "packages/turboschema-valibot/src/index.ts");
const ARKTYPE_PKG_ENTRY = resolve(REPO_ROOT, "packages/turboschema-arktype/src/index.ts");
const EFFECT_PKG_ENTRY = resolve(REPO_ROOT, "packages/turboschema-effect/src/index.ts");
const YUP_PKG_ENTRY = resolve(REPO_ROOT, "packages/turboschema-yup/src/index.ts");
const TYPIA_PKG_ENTRY = resolve(REPO_ROOT, "packages/turboschema-typia/src/index.ts");

const WORKERD_BIN_RAW = process.env.WORKERD_BIN ?? "workerd";
const ISOLATE_REPLICAS = 16;
const STARTUP_RUNS = 3;

/**
 * If WORKERD_BIN points to npm's JS wrapper (`node_modules/.bin/workerd`), resolve
 * the underlying native Mach-O/ELF binary via `../lib/main.js` so spawning measures
 * real workerd startup & physical memory directly without Node.js wrapper overhead.
 */
async function resolveNativeWorkerdBin(candidate: string): Promise<string> {
  try {
    const real = await realpath(candidate);
    const head = (await readFile(real, "utf8")).slice(0, 64);
    if (!head.startsWith("#!/usr/bin/env node")) return real;
    const mainJs = resolve(dirname(real), "../lib/main.js");
    const mod: unknown = await import(pathToFileURL(mainJs).href);
    if (typeof mod === "object" && mod !== null && "default" in mod && typeof mod.default === "string") {
      return mod.default;
    }
    return real;
  } catch {
    return candidate;
  }
}

const EMPTY_WORKER_SRC = `export default {
  fetch() {
    return new Response("ok");
  },
};
`;

const ZOD_SCHEMA_BODY = `
import { z } from "zod";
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
    ops: z.array(z.strictObject({
      op: z.enum(["set", "del"]),
      key: z.string().min(1).max(64),
      val: z.string().max(1024).optional(),
    })).max(50),
  }),
]);
`;

const VALIBOT_SCHEMA_BODY = `
import * as v from "valibot";
const int32Min0 = v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(2147483647));
const uint32 = v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(4294967295));
const ClientMessage = v.variant("type", [
  v.strictObject({
    type: v.literal("join"),
    roomId: v.pipe(v.string(), v.uuid()),
    user: v.pipe(v.string(), v.minLength(1), v.maxLength(32)),
    spectator: v.optional(v.boolean()),
  }),
  v.strictObject({
    type: v.literal("cursor"),
    x: int32Min0,
    y: int32Min0,
    seq: uint32,
  }),
  v.strictObject({
    type: v.literal("patch"),
    rev: int32Min0,
    ops: v.pipe(
      v.array(
        v.strictObject({
          op: v.picklist(["set", "del"]),
          key: v.pipe(v.string(), v.minLength(1), v.maxLength(64)),
          val: v.optional(v.pipe(v.string(), v.maxLength(1024))),
        }),
      ),
      v.maxLength(50),
    ),
  }),
]);
`;

const ARKTYPE_SCHEMA_BODY = `
import { type } from "arktype";
const int32Min0 = type("0 <= number.integer <= 2147483647");
const uint32 = type("0 <= number.integer <= 4294967295");
const JoinMsg = type({
  "+": "reject",
  type: "'join'",
  roomId: "string.uuid",
  user: "1 <= string <= 32",
  "spectator?": "boolean",
});
const CursorMsg = type({
  "+": "reject",
  type: "'cursor'",
  x: int32Min0,
  y: int32Min0,
  seq: uint32,
});
const PatchOp = type({
  "+": "reject",
  op: "'set' | 'del'",
  key: "1 <= string <= 64",
  "val?": "string <= 1024",
});
const PatchMsg = type({
  "+": "reject",
  type: "'patch'",
  rev: int32Min0,
  ops: PatchOp.array().atMostLength(50),
});
const ClientMessage = JoinMsg.or(CursorMsg).or(PatchMsg);
`;

const EFFECT_SCHEMA_BODY = `
import * as S from "effect/Schema";
const int32Min0 = S.Int.pipe(S.between(0, 2147483647));
const uint32 = S.Int.pipe(S.between(0, 4294967295));
const ClientMessage = S.Union(
  S.Struct({
    type: S.Literal("join"),
    roomId: S.UUID,
    user: S.String.pipe(S.minLength(1), S.maxLength(32)),
    spectator: S.optional(S.Boolean),
  }),
  S.Struct({
    type: S.Literal("cursor"),
    x: int32Min0,
    y: int32Min0,
    seq: uint32,
  }),
  S.Struct({
    type: S.Literal("patch"),
    rev: int32Min0,
    ops: S.Array(
      S.Struct({
        op: S.Literal("set", "del"),
        key: S.String.pipe(S.minLength(1), S.maxLength(64)),
        val: S.optional(S.String.pipe(S.maxLength(1024))),
      }),
    ).pipe(S.maxItems(50)),
  }),
);
`;

const TYPIA_SCHEMA_BODY = `
import typia, { type tags } from "@turboschema/typia";
type Int32Min0 = number & tags.Type<"int32"> & tags.Minimum<0>;
type UInt32 = number & tags.Type<"uint32">;
type JoinMsg = {
  type: "join";
  roomId: string & tags.Format<"uuid">;
  user: string & tags.MinLength<1> & tags.MaxLength<32>;
  spectator?: boolean;
};
type CursorMsg = {
  type: "cursor";
  x: Int32Min0;
  y: Int32Min0;
  seq: UInt32;
};
type PatchOp = {
  op: "set" | "del";
  key: string & tags.MinLength<1> & tags.MaxLength<64>;
  val?: string & tags.MaxLength<1024>;
};
type PatchMsg = {
  type: "patch";
  rev: Int32Min0;
  ops: Array<PatchOp> & tags.MaxItems<50>;
};
type ClientMessage = JoinMsg | CursorMsg | PatchMsg;
const handleParse = typia.createAssertEquals<ClientMessage>();
const handleSafe = typia.createValidateEquals<ClientMessage>();
const handleStringify = typia.json.createStringify<ClientMessage>();
`;

const YUP_PATCH_SCHEMA_BODY = `
import * as yup from "yup";
const PatchOp = yup.object({
  op: yup.string().oneOf(["set", "del"]).required(),
  key: yup.string().min(1).max(64).required(),
  val: yup.string().max(1024).optional(),
}).strict(true).noUnknown(true);
const PatchMessage = yup.object({
  type: yup.string().oneOf(["patch"]).required(),
  rev: yup.number().integer().min(0).max(2147483647).required(),
  ops: yup.array(PatchOp).max(50).required(),
}).strict(true).noUnknown(true);
`;

const WORKER_HARNESS = `
const VALID_CURSOR = { type: "cursor", x: 420, y: 180, seq: 9912 };
const VALID_PATCH = {
  type: "patch",
  rev: 12,
  ops: [
    { op: "set", key: "title", val: "Hello Durable Objects" },
    { op: "set", key: "author", val: "leostera" },
    { op: "del", key: "draft" },
  ],
};
const INVALID_CURSOR = { type: "cursor", x: 420, y: -5, seq: 9912 };
const INVALID_PATCH = { type: "patch", rev: -1, ops: [] };

export default {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/health") return new Response("ok");
    const op = url.searchParams.get("op") ?? "noop";
    const n = Number(url.searchParams.get("n") ?? "0");
    let acc = 0;

    if (op === "parse_cursor") {
      for (let i = 0; i < n; i++) {
        const r = handleParse(VALID_CURSOR);
        acc += (r as { seq: number }).seq;
      }
    } else if (op === "safe_cursor") {
      for (let i = 0; i < n; i++) {
        const r = handleSafe(VALID_CURSOR);
        acc += r ? 1 : 0;
      }
    } else if (op === "safe_patch") {
      for (let i = 0; i < n; i++) {
        const r = handleSafe(VALID_PATCH);
        acc += r ? 1 : 0;
      }
    } else if (op === "safe_invalid") {
      for (let i = 0; i < n; i++) {
        const r = handleSafe(INVALID_CURSOR);
        acc += r ? 1 : 0;
      }
    } else if (op === "safe_invalid_patch") {
      for (let i = 0; i < n; i++) {
        const r = handleSafe(INVALID_PATCH);
        acc += r ? 1 : 0;
      }
    } else if (op === "stringify_cursor") {
      for (let i = 0; i < n; i++) {
        acc += handleStringify(VALID_CURSOR).length;
      }
    } else if (op === "stringify_patch") {
      for (let i = 0; i < n; i++) {
        acc += handleStringify(VALID_PATCH).length;
      }
    }

    return new Response(String(acc));
  },
};
`;

interface WorkerSpec {
  readonly id: string;
  readonly label: string;
  readonly port: number;
  readonly minBytes: number;
  readonly gzipBytes: number;
  readonly hasZod: boolean;
  readonly hasEval: boolean;
}

interface HeapUsage {
  readonly usedSize: number;
  readonly totalSize: number;
  readonly embedderHeapUsedSize: number;
}

interface StartupMemorySample {
  readonly bootMs: number;
  readonly footprintKb: number | null;
}

interface IsolateProfile {
  readonly coldHeap: HeapUsage;
  readonly warmHeap: HeapUsage;
  readonly boot16Ms: number;
  readonly footprint16Kb: number | null;
}

function closeAndResolvePort(
  srv: ReturnType<typeof createServer>,
  resolvePort: (p: number) => void,
): void {
  const addr = srv.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  srv.close(() => resolvePort(port));
}

async function findFreePort(): Promise<number> {
  return new Promise((res, rej) => {
    const srv = createServer();
    srv.listen(0, "127.0.0.1", () => closeAndResolvePort(srv, res));
    srv.on("error", rej);
  });
}

async function waitForHealth(url: string, deadlineMs: number): Promise<void> {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(1000) });
    if (r.ok) return;
  } catch {
    // Retry until workerd binds its socket
  }
  if (Date.now() >= deadlineMs) {
    throw new Error(`workerd did not become healthy at ${url}`);
  }
  await new Promise((r) => setTimeout(r, 8));
  return waitForHealth(url, deadlineMs);
}

function fmtBytes(b: number): string {
  return b >= 1024 ? `${(b / 1024).toFixed(2)} KB` : `${b} B`;
}

function fmtKb(bytes: number): string {
  const kb = bytes / 1024;
  return `${kb >= 0 ? "" : "-"}${Math.abs(kb).toFixed(1)} KB`;
}

function fmtSignedKb(bytes: number): string {
  const kb = bytes / 1024;
  return `${kb >= 0 ? "+" : "-"}${Math.abs(kb).toFixed(1)} KB`;
}

function median(values: ReadonlyArray<number>): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

function readProcessFootprintKb(pid: number): number | null {
  const ps = Bun.spawnSync(["ps", "-o", "rss=", "-p", String(pid)]);
  if (ps.exitCode !== 0) return null;
  const kb = Number(ps.stdout.toString().trim());
  return Number.isFinite(kb) ? kb : null;
}

function isHeapUsageResponse(raw: unknown): raw is {
  id: number;
  result: { usedSize: number; totalSize: number; embedderHeapUsedSize?: number };
} {
  if (typeof raw !== "object" || raw === null) return false;
  if (!("id" in raw) || !("result" in raw)) return false;
  const result = raw.result;
  if (typeof result !== "object" || result === null) return false;
  return (
    "usedSize" in result &&
    typeof result.usedSize === "number" &&
    "totalSize" in result &&
    typeof result.totalSize === "number"
  );
}

function queryCdpHeap(wsUrl: string): Promise<HeapUsage> {
  return new Promise((res, rej) => {
    const ws = new WebSocket(wsUrl);
    const timer = setTimeout(() => {
      ws.close();
      rej(new Error(`CDP timeout querying ${wsUrl}`));
    }, 3000);

    ws.addEventListener("open", () => {
      ws.send(JSON.stringify({ id: 1, method: "Runtime.getHeapUsage" }));
    });
    ws.addEventListener("message", (ev) => {
      const parsed: unknown = JSON.parse(String(ev.data));
      if (isHeapUsageResponse(parsed) && parsed.id === 1) {
        clearTimeout(timer);
        ws.close();
        res({
          usedSize: parsed.result.usedSize,
          totalSize: parsed.result.totalSize,
          embedderHeapUsedSize: parsed.result.embedderHeapUsedSize ?? 0,
        });
      }
    });
    ws.addEventListener("error", () => {
      clearTimeout(timer);
      rej(new Error(`CDP WebSocket error for ${wsUrl}`));
    });
  });
}

async function getIsolateHeapUsage(inspectorPort: number, serviceName: string): Promise<HeapUsage> {
  return queryCdpHeap(`ws://127.0.0.1:${inspectorPort}/${serviceName}`);
}

async function fetchTimed(url: string): Promise<number> {
  const t0 = Bun.nanoseconds();
  const r = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  if (!r.ok) throw new Error(`benchmark request failed: ${r.status} ${await r.text()}`);
  await r.text();
  return Bun.nanoseconds() - t0;
}

async function runSequentialSamples(url: string, count: number): Promise<number[]> {
  const out: number[] = [];
  if (count <= 0) return out;
  out.push(await fetchTimed(url));
  const rest = await runSequentialSamples(url, count - 1);
  return out.concat(rest);
}

async function measureOp(port: number, op: string, n: number): Promise<number> {
  const url = `http://127.0.0.1:${port}/?op=${op}&n=${n}`;
  const noopUrl = `http://127.0.0.1:${port}/?op=noop&n=0`;

  // Warmup V8 TurboFan inside workerd
  await runSequentialSamples(url, 2);

  const noopSamples = await runSequentialSamples(noopUrl, 5);
  const noopNs = median(noopSamples);

  const rawSamples = await runSequentialSamples(url, 5);
  const samples = rawSamples.map((ns) => Math.max(1, ns - noopNs) / n);
  return median(samples);
}

async function buildWorkerBundle(
  dir: string,
  item: { id: string; label: string; src: string; extra?: Partial<esbuild.BuildOptions> },
): Promise<WorkerSpec> {
  const entryPath = join(dir, `${item.id}.ts`);
  await writeFile(entryPath, item.src, "utf8");
  const res = await esbuild.build({
    entryPoints: [entryPath],
    bundle: true,
    minify: true,
    format: "esm",
    platform: "neutral",
    mainFields: ["module", "main"],
    write: false,
    nodePaths: [join(REPO_ROOT, "node_modules")],
    ...item.extra,
  });
  const out = res.outputFiles?.[0];
  if (!out) throw new Error(`no esbuild output for ${item.id}`);

  await writeFile(join(dir, `${item.id}.mjs`), out.contents);
  const port = await findFreePort();
  return {
    id: item.id,
    label: item.label,
    port,
    minBytes: out.contents.byteLength,
    gzipBytes: gzipSync(out.contents).byteLength,
    hasZod: out.text.includes("$ZodObject") || out.text.includes("ZodError"),
    hasEval: /\bnew\s+Function\b|\beval\s*\(/.test(out.text),
  };
}

async function findFreePorts(count: number): Promise<number[]> {
  if (count <= 0) return [];
  const port = await findFreePort();
  const rest = await findFreePorts(count - 1);
  return [port, ...rest];
}

async function measureReplicatedBootOnce(
  workerdBin: string,
  dir: string,
  workerId: string,
  replicas: number,
): Promise<StartupMemorySample> {
  const ports = await findFreePorts(replicas);
  const names = ports.map((_, i) => `r${i}`);
  const capnp = `using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
${names.map((n) => `    (name = "${n}", worker = .worker${n}),`).join("\n")}
  ],
  sockets = [
${names.map((n, i) => `    (name = "h${i}", address = "127.0.0.1:${ports[i]}", http = (), service = "${n}"),`).join("\n")}
  ],
);

${names
  .map(
    (n) => `const worker${n} :Workerd.Worker = (
  modules = [(name = "worker.mjs", esModule = embed "${workerId}.mjs")],
  compatibilityDate = "2026-10-27",
);`,
  )
  .join("\n\n")}
`;
  const capnpPath = join(dir, `boot-${workerId}-${ports[0]}.capnp`);
  await writeFile(capnpPath, capnp, "utf8");

  const t0 = Bun.nanoseconds();
  const proc = Bun.spawn([workerdBin, "serve", capnpPath], {
    cwd: dir,
    stdout: "ignore",
    stderr: "pipe",
  });
  try {
    const deadline = Date.now() + 15_000;
    await Promise.all(
      ports.map((port) => waitForHealth(`http://127.0.0.1:${port}/health`, deadline)),
    );
    const bootMs = (Bun.nanoseconds() - t0) / 1e6;
    const footprintKb = readProcessFootprintKb(proc.pid);
    return { bootMs, footprintKb };
  } finally {
    proc.kill("SIGKILL");
    proc.unref();
  }
}

async function collectBootSamples(
  workerdBin: string,
  dir: string,
  workerId: string,
  replicas: number,
  remaining: number,
): Promise<StartupMemorySample[]> {
  if (remaining <= 0) return [];
  const sample = await measureReplicatedBootOnce(workerdBin, dir, workerId, replicas);
  const rest = await collectBootSamples(workerdBin, dir, workerId, replicas, remaining - 1);
  return [sample, ...rest];
}

async function profileIsolates(
  workerdBin: string,
  dir: string,
  allSpecs: ReadonlyArray<WorkerSpec>,
  inspectorPort: number,
  idx = 0,
): Promise<Map<string, IsolateProfile>> {
  const spec = allSpecs[idx];
  if (!spec) return new Map();

  // Cold heap right after startup + /health (before running parse workload)
  const coldHeap = await getIsolateHeapUsage(inspectorPort, spec.id);

  // Run 50k valid parses (for non-empty workers) to measure steady-state post-load V8 heap
  if (spec.id !== "empty") {
    await fetchTimed(`http://127.0.0.1:${spec.port}/?op=safe_patch&n=50000`);
  }
  const warmHeap = await getIsolateHeapUsage(inspectorPort, spec.id);

  // Measure fresh workerd startup time & OS physical footprint across N=16 isolates
  const samples = await collectBootSamples(workerdBin, dir, spec.id, ISOLATE_REPLICAS, STARTUP_RUNS);
  const boot16Ms = median(samples.map((s) => s.bootMs));
  const footprints = samples
    .map((s) => s.footprintKb)
    .filter((v): v is number => v !== null);
  const footprint16Kb = footprints.length > 0 ? median(footprints) : null;

  const rest = await profileIsolates(workerdBin, dir, allSpecs, inspectorPort, idx + 1);
  rest.set(spec.id, { coldHeap, warmHeap, boot16Ms, footprint16Kb });
  return rest;
}

async function measureRow(
  specs: ReadonlyArray<WorkerSpec>,
  op: string,
  n: number,
  idx = 0,
): Promise<number[]> {
  const spec = specs[idx];
  if (!spec) return [];
  const t = await measureOp(spec.port, op, n);
  const rest = await measureRow(specs, op, n, idx + 1);
  return [t, ...rest];
}

async function main() {
  const workerdBin = await resolveNativeWorkerdBin(WORKERD_BIN_RAW);
  const dir = await mkdtemp(join(tmpdir(), "zod-opt-workerd-"));
  let proc: Bun.Subprocess | null = null;

  try {
    const emptySpec = await buildWorkerBundle(dir, {
      id: "empty",
      label: "empty baseline",
      src: EMPTY_WORKER_SRC,
    });

    const sources: ReadonlyArray<{
      id: string;
      label: string;
      src: string;
      extra?: Partial<esbuild.BuildOptions>;
    }> = [
      {
        id: "zod",
        label: "zod v4",
        src: `${ZOD_SCHEMA_BODY}
const handleParse = (x: unknown) => ClientMessage.parse(x);
const handleSafe = (x: unknown) => ClientMessage.safeParse(x);
const handleStringify = (x: unknown) => JSON.stringify(x);
${WORKER_HARNESS}`,
      },
      {
        id: "zodCompile",
        label: "zod z.compile",
        src: `${ZOD_SCHEMA_BODY}
const compiled = z.compile(ClientMessage, { strict: true });
const handleParse = (x: unknown) => compiled.parse(x);
const handleSafe = (x: unknown) => compiled.safeParse(x);
const handleStringify = (x: unknown) => JSON.stringify(x);
${WORKER_HARNESS}`,
      },
      {
        id: "zodAot",
        label: "zod-aot (min)",
        src: `${ZOD_SCHEMA_BODY}
import { compile } from "zod-aot";
export const compiled = compile(ClientMessage);
const handleParse = (x: unknown) => compiled.parse(x);
const handleSafe = (x: unknown) => compiled.safeParse(x);
const handleStringify = (x: unknown) => JSON.stringify(x);
${WORKER_HARNESS}`,
        extra: { plugins: [zodAotEsbuild({ zodCompat: false })] },
      },
      {
        id: "valibot",
        label: "valibot v1.6",
        src: `${VALIBOT_SCHEMA_BODY}
const handleParse = (x: unknown) => v.parse(ClientMessage, x);
const handleSafe = (x: unknown) => v.safeParse(ClientMessage, x);
const handleStringify = (x: unknown) => JSON.stringify(x);
${WORKER_HARNESS}`,
      },
      {
        id: "arktype",
        label: "arktype v3",
        src: `${ARKTYPE_SCHEMA_BODY}
const handleParse = (x: unknown) => ClientMessage.assert(x);
const handleSafe = (x: unknown) => ClientMessage(x);
const handleStringify = (x: unknown) => JSON.stringify(x);
${WORKER_HARNESS}`,
      },
      {
        id: "effect",
        label: "effect v3",
        src: `${EFFECT_SCHEMA_BODY}
const decodeSync = S.decodeUnknownSync(ClientMessage);
const decodeEither = S.decodeUnknownEither(ClientMessage);
const handleParse = (x: unknown) => decodeSync(x);
const handleSafe = (x: unknown) => decodeEither(x);
const handleStringify = (x: unknown) => JSON.stringify(x);
${WORKER_HARNESS}`,
      },
      {
        id: "tsZod",
        label: "ts (zod)",
        src: `${ZOD_SCHEMA_BODY}
import { compile, compileStringify } from "@turboschema/zod";
const parseMsg = compile(ClientMessage);
const stringifyMsg = compileStringify(ClientMessage);
const handleParse = (x: unknown) => parseMsg.parse(x);
const handleSafe = (x: unknown) => parseMsg.safeParse(x);
const handleStringify = (x: Parameters<typeof stringifyMsg>[0]) => stringifyMsg(x);
${WORKER_HARNESS}`,
        extra: {
          alias: {
            "@turboschema/zod": ZOD_PKG_ENTRY,
            "@turboschema/runtime": RUNTIME_ENTRY,
          },
          plugins: [turboschemaEsbuild({ runtimeSpecifier: RUNTIME_ENTRY })],
        },
      },
      {
        id: "tsValibot",
        label: "ts (valibot)",
        src: `${VALIBOT_SCHEMA_BODY}
import { compile, compileStringify } from "@turboschema/valibot";
const parseMsg = compile(ClientMessage);
const stringifyMsg = compileStringify(ClientMessage);
const handleParse = (x: unknown) => parseMsg.parse(x);
const handleSafe = (x: unknown) => parseMsg.safeParse(x);
const handleStringify = (x: Parameters<typeof stringifyMsg>[0]) => stringifyMsg(x);
${WORKER_HARNESS}`,
        extra: {
          alias: {
            "@turboschema/valibot": VALIBOT_PKG_ENTRY,
            "@turboschema/runtime": RUNTIME_ENTRY,
          },
          plugins: [turboschemaEsbuild({ runtimeSpecifier: RUNTIME_ENTRY })],
        },
      },
      {
        id: "tsArktype",
        label: "ts (arktype)",
        src: `${ARKTYPE_SCHEMA_BODY}
import { compile, compileStringify } from "@turboschema/arktype";
const parseMsg = compile(ClientMessage);
const stringifyMsg = compileStringify(ClientMessage);
const handleParse = (x: unknown) => parseMsg.parse(x);
const handleSafe = (x: unknown) => parseMsg.safeParse(x);
const handleStringify = (x: Parameters<typeof stringifyMsg>[0]) => stringifyMsg(x);
${WORKER_HARNESS}`,
        extra: {
          alias: {
            "@turboschema/arktype": ARKTYPE_PKG_ENTRY,
            "@turboschema/runtime": RUNTIME_ENTRY,
          },
          plugins: [turboschemaEsbuild({ runtimeSpecifier: RUNTIME_ENTRY })],
        },
      },
      {
        id: "tsEffect",
        label: "ts (effect)",
        src: `${EFFECT_SCHEMA_BODY}
import { compile, compileStringify } from "@turboschema/effect";
const parseMsg = compile(ClientMessage);
const stringifyMsg = compileStringify(ClientMessage);
const handleParse = (x: unknown) => parseMsg.parse(x);
const handleSafe = (x: unknown) => parseMsg.safeParse(x);
const handleStringify = (x: Parameters<typeof stringifyMsg>[0]) => stringifyMsg(x);
${WORKER_HARNESS}`,
        extra: {
          alias: {
            "@turboschema/effect": EFFECT_PKG_ENTRY,
            "@turboschema/runtime": RUNTIME_ENTRY,
          },
          plugins: [turboschemaEsbuild({ runtimeSpecifier: RUNTIME_ENTRY })],
        },
      },
      {
        id: "tsTypia",
        label: "ts (typia)",
        src: `${TYPIA_SCHEMA_BODY}
${WORKER_HARNESS}`,
        extra: {
          alias: {
            "@turboschema/typia": TYPIA_PKG_ENTRY,
            "@turboschema/runtime": RUNTIME_ENTRY,
          },
          plugins: [
            turboschemaEsbuild({
              runtimeSpecifier: RUNTIME_ENTRY,
              alias: { "@turboschema/typia": TYPIA_PKG_ENTRY },
            }),
          ],
        },
      },
      {
        id: "yup",
        label: "yup v1.7 (patch)",
        src: `${YUP_PATCH_SCHEMA_BODY}
const handleParse = (x: unknown) => PatchMessage.validateSync(x);
const handleSafe = (x: unknown) => PatchMessage.isValidSync(x);
const handleStringify = (x: unknown) => JSON.stringify(x);
${WORKER_HARNESS}`,
      },
      {
        id: "tsYup",
        label: "ts (yup patch)",
        src: `${YUP_PATCH_SCHEMA_BODY}
import { compile, compileStringify } from "@turboschema/yup";
const parseMsg = compile(PatchMessage);
const stringifyMsg = compileStringify(PatchMessage);
const handleParse = (x: unknown) => parseMsg.parse(x);
const handleSafe = (x: unknown) => parseMsg.is(x);
const handleStringify = (x: Parameters<typeof stringifyMsg>[0]) => stringifyMsg(x);
${WORKER_HARNESS}`,
        extra: {
          alias: {
            "@turboschema/yup": YUP_PKG_ENTRY,
            "@turboschema/runtime": RUNTIME_ENTRY,
          },
          plugins: [turboschemaEsbuild({ runtimeSpecifier: RUNTIME_ENTRY })],
        },
      },
    ];

    const specs = await Promise.all(sources.map((item) => buildWorkerBundle(dir, item)));
    const allSpecs = [emptySpec, ...specs];
    const inspectorPort = await findFreePort();

    const capnp = `using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
${allSpecs.map((s) => `    (name = "${s.id}", worker = .worker${s.id}),`).join("\n")}
  ],
  sockets = [
${allSpecs.map((s) => `    (name = "sock${s.id}", address = "127.0.0.1:${s.port}", http = (), service = "${s.id}"),`).join("\n")}
  ],
);

${allSpecs
  .map(
    (s) => `const worker${s.id} :Workerd.Worker = (
  modules = [(name = "worker.mjs", esModule = embed "${s.id}.mjs")],
  compatibilityDate = "2026-10-27",
);`,
  )
  .join("\n\n")}
`;
    const capnpPath = join(dir, "bench.capnp");
    await writeFile(capnpPath, capnp, "utf8");

    proc = Bun.spawn(
      [workerdBin, "serve", `--inspector-addr=127.0.0.1:${inspectorPort}`, capnpPath],
      {
        cwd: dir,
        stdout: "pipe",
        stderr: "pipe",
      },
    );

    try {
      const deadline = Date.now() + 8000;
      await Promise.all(
        allSpecs.map((s) => waitForHealth(`http://127.0.0.1:${s.port}/health`, deadline)),
      );
    } catch (err) {
      const stderrText =
        proc.stderr && typeof proc.stderr !== "number"
          ? await new Response(proc.stderr).text().catch(() => "")
          : "";
      throw new Error(
        `${err instanceof Error ? err.message : String(err)}\nworkerd stderr:\n${stderrText}`,
      );
    }

    const base = specs[0];
    if (!base) throw new Error("missing baseline spec");

    console.log("=== 1. Cloudflare Worker (workerd V8) Production Bundle Size ===");
    for (const s of specs) {
      const rMin = (base.minBytes / s.minBytes).toFixed(1);
      const rGz = (base.gzipBytes / s.gzipBytes).toFixed(1);
      console.log(
        `${s.label.padEnd(16)} | ${fmtBytes(s.minBytes).padStart(9)} min (${rMin.padStart(5)}x) | ${fmtBytes(s.gzipBytes).padStart(8)} gz (${rGz.padStart(5)}x) | zod:${s.hasZod ? "YES" : "NO "} | eval:${s.hasEval ? "YES" : "NO "}`,
      );
    }

    await fetch(`http://127.0.0.1:${inspectorPort}/json/list`, {
      signal: AbortSignal.timeout(2000),
    });
    const profiles = await profileIsolates(workerdBin, dir, allSpecs, inspectorPort);
    const emptyProfile = profiles.get("empty");
    if (!emptyProfile) throw new Error("missing empty baseline profile");

    console.log(
      `\n=== 2. Isolate Memory & Startup Time (workerd V8 — CDP heap + ${ISOLATE_REPLICAS}x isolate boot, median of ${STARTUP_RUNS}) ===`,
    );
    console.log(
      `${"Target".padEnd(16)} | ${"Cold V8 heap".padStart(12)} | ${"Δ vs empty".padStart(11)} | ${"Post-50k heap".padStart(13)} | ${"RSS Δ/iso".padStart(10)} | ${"16x boot".padStart(9)} | ${"Startup Δ/iso".padStart(13)}`,
    );
    console.log("-".repeat(99));

    for (const s of allSpecs) {
      const p = profiles.get(s.id);
      if (!p) continue;
      const heapDelta = p.coldHeap.usedSize - emptyProfile.coldHeap.usedSize;
      const osDeltaKb =
        p.footprint16Kb !== null && emptyProfile.footprint16Kb !== null
          ? (p.footprint16Kb - emptyProfile.footprint16Kb) / ISOLATE_REPLICAS
          : null;
      const startupDeltaMs = (p.boot16Ms - emptyProfile.boot16Ms) / ISOLATE_REPLICAS;
      const osText =
        osDeltaKb === null
          ? "n/a"
          : s.id === "empty"
            ? `${((p.footprint16Kb ?? 0) / 1024).toFixed(1)} MB`
            : `${osDeltaKb >= 0 ? "+" : "-"}${Math.abs(osDeltaKb).toFixed(0)} KB`;
      const startText =
        s.id === "empty"
          ? "baseline"
          : `${startupDeltaMs >= 0 ? "+" : "-"}${Math.abs(startupDeltaMs).toFixed(2)} ms`;
      console.log(
        `${s.label.padEnd(16)} | ${fmtKb(p.coldHeap.usedSize).padStart(12)} | ${(s.id === "empty" ? "baseline" : fmtSignedKb(heapDelta)).padStart(11)} | ${fmtKb(p.warmHeap.usedSize).padStart(13)} | ${osText.padStart(10)} | ${(p.boot16Ms.toFixed(1) + " ms").padStart(9)} | ${startText.padStart(13)}`,
      );
    }

    const unionSpecs = specs.filter((s) => s.id !== "yup" && s.id !== "tsYup");
    const yupSpecs = specs.filter((s) => s.id === "yup" || s.id === "tsYup");

    const ops: ReadonlyArray<readonly [string, string, number]> = [
      ["parse cursor (valid)", "parse_cursor", 200_000],
      ["safeParse cursor (valid)", "safe_cursor", 200_000],
      ["safeParse patch[3] (valid)", "safe_patch", 100_000],
      ["safeParse cursor (invalid)", "safe_invalid", 200_000],
      ["stringify cursor", "stringify_cursor", 200_000],
      ["stringify patch[3]", "stringify_patch", 100_000],
    ];

    console.log(
      "\n=== 3. Cloudflare Worker (workerd V8) Runtime Throughput — 3-Variant Union (ns/op — lower is faster) ===",
    );
    const header = "Workload".padEnd(28) + unionSpecs.map((s) => s.label.padStart(18)).join("");
    console.log(header);
    console.log("-".repeat(header.length));

    async function runAllRows(
      targetSpecs: ReadonlyArray<WorkerSpec>,
      rowOps: ReadonlyArray<readonly [string, string, number]>,
      idx = 0,
    ): Promise<void> {
      const row = rowOps[idx];
      if (!row) return;
      const [label, op, n] = row;
      const times = await measureRow(targetSpecs, op, n);
      const baseNs = times[0] ?? 1;
      const cells = times.map((ns, i) => {
        const txt =
          i === 0 ? `${ns.toFixed(1)} ns` : `${ns.toFixed(1)} ns (${(baseNs / ns).toFixed(1)}x)`;
        return txt.padStart(18);
      });
      console.log(label.padEnd(28) + cells.join(""));
      await runAllRows(targetSpecs, rowOps, idx + 1);
    }
    await runAllRows(unionSpecs, ops);

    const yupOps: ReadonlyArray<readonly [string, string, number]> = [
      ["isValid patch[3] (valid)", "safe_patch", 100_000],
      ["isValid patch (invalid)", "safe_invalid_patch", 100_000],
      ["stringify patch[3]", "stringify_patch", 100_000],
    ];
    console.log(
      "\n=== 4. Cloudflare Worker (workerd V8) Runtime Throughput — Yup v1 Patch Object (ns/op) ===",
    );
    const yupHeader = "Workload".padEnd(28) + yupSpecs.map((s) => s.label.padStart(18)).join("");
    console.log(yupHeader);
    console.log("-".repeat(yupHeader.length));
    await runAllRows(yupSpecs, yupOps);
  } finally {
    if (proc) {
      proc.kill("SIGKILL");
      proc.unref();
    }
    await rm(dir, { recursive: true, force: true });
  }
}

await main();
