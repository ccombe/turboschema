/**
 * Realistic 12-schema Cloudflare Worker + Durable Object (`workerd` V8) benchmark.
 *
 * Compares native schema libraries against zero-code-change `turboschema` AOT
 * compilation (exact same Worker TypeScript source file, before vs after adding
 * `turboschemaEsbuild()`):
 *   - Zod v4, Valibot v1.6, ArkType v3 (jitless in workerd), Effect Schema v3,
 *     Yup v1.7, and Typia (zero `ts-patch`, compiled from TypeScript types)
 *
 * Measures four dimensions inside real native `workerd` V8:
 *   1. Production bundle size (minified + gzipped, all 12 schemas wired to fetch)
 *   2. Isolate memory & cold startup (V8 CDP heap cold & post-16k mixed requests,
 *      16-isolate OS RSS Δ/iso, 16-isolate boot latency — median of 3 runs)
 *   3. End-to-end JSON ingest throughput (`JSON.parse` + validate across 16 mixed
 *      valid & 16 mixed invalid payloads spanning all 12 schemas)
 *   4. Pure validation throughput on polymorphic objects across all 12 schemas
 *
 * Persists full provenance & raw numbers to `bench/results/workerd.json`.
 */

import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { cpus, platform as osPlatform, arch as osArch, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";
import * as esbuild from "esbuild";
import { turboschemaEsbuild } from "@turboschema/esbuild";
import {
  ARKTYPE_APP_SRC,
  EFFECT_APP_SRC,
  SCHEMA_COUNT,
  TYPIA_APP_SRC,
  VALIBOT_APP_SRC,
  YUP_APP_SRC,
  ZOD_APP_SRC,
} from "./workerd-schemas.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");
const RUNTIME_ENTRY = resolve(REPO_ROOT, "packages/turboschema-runtime/src/index.ts");
const RESULTS_PATH = resolve(REPO_ROOT, "bench/results/workerd.json");

const WORKERD_BIN_RAW = process.env.WORKERD_BIN ?? "workerd";
const ISOLATE_REPLICAS = 16;
const STARTUP_RUNS = 3;
const LOOP_HOST = "127.0.0.1";

function httpUrl(port: number, path: string): string {
  return `http://${LOOP_HOST}:${port}${path}`;
}

function wsUrl(port: number, path: string): string {
  return `ws://${LOOP_HOST}:${port}${path}`;
}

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

interface WorkerSpec {
  readonly id: string;
  readonly label: string;
  readonly library: string;
  readonly compiled: boolean;
  readonly optimize: "balanced" | "size" | "speed" | null;
  readonly port: number;
  readonly minBytes: number;
  readonly gzipBytes: number;
  readonly strippedLib: boolean;
  readonly hasEval: boolean;
}

interface HeapUsage {
  readonly usedSize: number;
  readonly totalSize: number;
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
    srv.listen(0, LOOP_HOST, () => closeAndResolvePort(srv, res));
    srv.on("error", rej);
  });
}

async function findFreePorts(count: number): Promise<number[]> {
  if (count <= 0) return [];
  const port = await findFreePort();
  const rest = await findFreePorts(count - 1);
  return [port, ...rest];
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

async function fetchTimed(url: string): Promise<number> {
  const t0 = Bun.nanoseconds();
  const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
  await res.text();
  if (!res.ok) throw new Error(`workerd returned ${res.status} for ${url}`);
  return (Bun.nanoseconds() - t0) / 1e6;
}

function median(values: ReadonlyArray<number>): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

async function runSampleLoop(url: string, remaining: number): Promise<number[]> {
  if (remaining <= 0) return [];
  const sample = await fetchTimed(url);
  const rest = await runSampleLoop(url, remaining - 1);
  return [sample, ...rest];
}

async function measureOp(port: number, op: string, targetN: number): Promise<number> {
  const noopUrl = httpUrl(port, "/?op=noop&n=0");
  const workUrl = httpUrl(port, `/?op=${op}&n=${targetN}`);

  // Warm up V8 TurboFan JIT & HTTP keep-alive
  await fetchTimed(httpUrl(port, `/?op=${op}&n=${Math.max(1600, Math.floor(targetN / 5))}`));
  await fetchTimed(httpUrl(port, `/?op=${op}&n=${Math.max(1600, Math.floor(targetN / 5))}`));

  const baseSamples = await runSampleLoop(noopUrl, 5);
  const workSamples = await runSampleLoop(workUrl, 5);

  const baseMs = median(baseSamples);
  const workMs = median(workSamples);
  const netMs = Math.max(0.001, workMs - baseMs);
  return (netMs * 1e6) / targetN;
}

function readProcessFootprintKb(pid: number): number | null {
  try {
    const res = Bun.spawnSync(["ps", "-o", "rss=", "-p", String(pid)], {
      stdout: "pipe",
      stderr: "ignore",
    });
    const text = new TextDecoder().decode(res.stdout).trim();
    const kb = Number.parseInt(text, 10);
    return Number.isFinite(kb) && kb > 0 ? kb : null;
  } catch {
    return null;
  }
}

async function getIsolateHeapUsage(inspectorPort: number, serviceName: string): Promise<HeapUsage> {
  return new Promise((res, rej) => {
    const ws = new WebSocket(wsUrl(inspectorPort, `/${serviceName}`));
    const timer = setTimeout(() => {
      ws.close();
      rej(new Error(`CDP timeout for ${serviceName}`));
    }, 5_000);

    ws.onopen = () => {
      ws.send(JSON.stringify({ id: 1, method: "Runtime.getHeapUsage" }));
    };
    ws.onmessage = (ev) => {
      const raw: unknown = JSON.parse(String(ev.data));
      if (typeof raw !== "object" || raw === null) return;
      const id = Reflect.get(raw, "id");
      if (id === 1) {
        const result = Reflect.get(raw, "result");
        if (typeof result !== "object" || result === null) return;
        const usedSize = Reflect.get(result, "usedSize");
        const totalSize = Reflect.get(result, "totalSize");
        clearTimeout(timer);
        ws.close();
        res({
          usedSize: typeof usedSize === "number" ? usedSize : 0,
          totalSize: typeof totalSize === "number" ? totalSize : 0,
        });
      }
    };
    ws.onerror = (err) => {
      clearTimeout(timer);
      rej(err);
    };
  });
}

function checkLibStripped(library: string, text: string): boolean {
  switch (library) {
    case "zod":
      return !text.includes("$ZodObject") && !text.includes("ZodError");
    case "valibot":
      return !text.includes("strict_object") && !text.includes("ValiError");
    case "arktype":
      return !text.includes("arktype") && !text.includes("TraversalError");
    case "effect":
      return !text.includes("ParseError") && !text.includes("TypeLiteral");
    case "yup":
      return !text.includes("ValidationError") && !text.includes("yup");
    case "typia":
      return !text.includes("typia");
    default:
      return true;
  }
}

async function buildWorkerBundle(
  dir: string,
  item: {
    id: string;
    label: string;
    library: string;
    compiled: boolean;
    optimize: "balanced" | "size" | "speed" | null;
    src: string;
    extra?: Partial<esbuild.BuildOptions>;
  },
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
    library: item.library,
    compiled: item.compiled,
    optimize: item.optimize,
    port,
    minBytes: out.contents.byteLength,
    gzipBytes: gzipSync(out.contents).byteLength,
    strippedLib: checkLibStripped(item.library, out.text),
    hasEval: /\bnew\s+Function\b|\beval\s*\(/.test(out.text),
  };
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
${names.map((n, i) => `    (name = "h${i}", address = "${LOOP_HOST}:${ports[i]}", http = (), service = "${n}"),`).join("\n")}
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
    await Promise.all(ports.map((port) => waitForHealth(httpUrl(port, "/health"), deadline)));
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

  // Cold heap right after startup + /health (before running request load)
  const coldHeap = await getIsolateHeapUsage(inspectorPort, spec.id);

  // Verify parity on all 16 valid & 16 invalid payloads, then run 16k mixed JSON requests
  if (spec.id !== "empty") {
    const vRes = await fetch(httpUrl(spec.port, "/verify"), { signal: AbortSignal.timeout(10_000) });
    const vRaw: unknown = await vRes.json();
    const ok = typeof vRaw === "object" && vRaw !== null && Reflect.get(vRaw, "ok") === true;
    const failures =
      typeof vRaw === "object" && vRaw !== null && Array.isArray(Reflect.get(vRaw, "failures"))
        ? String(Reflect.get(vRaw, "failures"))
        : "unknown error";
    if (!vRes.ok || !ok) {
      throw new Error(`Parity verification failed for ${spec.label}: ${failures}`);
    }
    await fetchTimed(httpUrl(spec.port, "/?op=json_valid&n=16000"));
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

function readGitSha(): string {
  const res = Bun.spawnSync(["git", "rev-parse", "--short", "HEAD"], { cwd: REPO_ROOT, stdout: "pipe" });
  return new TextDecoder().decode(res.stdout).trim() || "unknown";
}

function readWorkerdVersion(bin: string): string {
  const res = Bun.spawnSync([bin, "--version"], { stdout: "pipe", stderr: "pipe" });
  return (new TextDecoder().decode(res.stdout).trim() || new TextDecoder().decode(res.stderr).trim() || "unknown");
}

function findPresetSpec(
  specs: ReadonlyArray<WorkerSpec>,
  lib: string,
  opt: "balanced" | "size" | "speed",
): WorkerSpec | undefined {
  return specs.find((s) => s.library === lib && s.optimize === opt);
}

function round(n: number, digits = 2): number {
  const factor = 10 ** digits;
  return Math.round(n * factor) / factor;
}

async function main() {
  const workerdBin = await resolveNativeWorkerdBin(WORKERD_BIN_RAW);
  const dir = await mkdtemp(join(tmpdir(), "turboschema-workerd-"));
  let proc: Bun.Subprocess | null = null;

  try {
    const emptySpec = await buildWorkerBundle(dir, {
      id: "empty",
      label: "empty baseline",
      library: "empty",
      compiled: false,
      optimize: null,
      src: EMPTY_WORKER_SRC,
    });

    const autoPlugin = (optimize: "balanced" | "size" | "speed"): Partial<esbuild.BuildOptions> => ({
      alias: { "@turboschema/runtime": RUNTIME_ENTRY },
      plugins: [
        turboschemaEsbuild({ runtimeSpecifier: RUNTIME_ENTRY, onUnsupported: "error", optimize }),
      ],
    });

    const PRESETS = ["balanced", "size", "speed"] as const;
    const LIB_DEFS = [
      { id: "zod", cap: "Zod", label: "zod v4", src: ZOD_APP_SRC, hasNative: true },
      { id: "valibot", cap: "Valibot", label: "valibot v1.6", src: VALIBOT_APP_SRC, hasNative: true },
      { id: "arktype", cap: "Arktype", label: "arktype v3", src: ARKTYPE_APP_SRC, hasNative: true },
      { id: "effect", cap: "Effect", label: "effect v3", src: EFFECT_APP_SRC, hasNative: true },
      { id: "yup", cap: "Yup", label: "yup v1.7", src: YUP_APP_SRC, hasNative: true },
      { id: "typia", cap: "Typia", label: "typia", src: TYPIA_APP_SRC, hasNative: false },
    ] as const;

    const targets: Array<{
      id: string;
      label: string;
      library: string;
      compiled: boolean;
      optimize: "balanced" | "size" | "speed" | null;
      src: string;
      extra?: Partial<esbuild.BuildOptions>;
    }> = [];
    for (const lib of LIB_DEFS) {
      if (lib.hasNative) {
        targets.push({
          id: lib.id,
          label: lib.label,
          library: lib.id,
          compiled: false,
          optimize: null,
          src: lib.src,
        });
      }
      for (const opt of PRESETS) {
        const optCap = (opt[0] ?? "").toUpperCase() + opt.slice(1);
        targets.push({
          id: `ts${lib.cap}${optCap}`,
          label: `${lib.id} + ts (${opt})`,
          library: lib.id,
          compiled: true,
          optimize: opt,
          src: lib.src,
          extra: autoPlugin(opt),
        });
      }
    }

    const specs = await Promise.all(targets.map((t) => buildWorkerBundle(dir, t)));

    for (const s of specs) {
      if (s.compiled && (!s.strippedLib || s.hasEval)) {
        throw new Error(
          `Expected ${s.label} to strip ${s.library} (stripped=${s.strippedLib}) and have no eval (hasEval=${s.hasEval})`,
        );
      }
    }

    console.log(
      `=== 1. Cloudflare Worker (workerd V8) — 12-Schema App Production Bundle Size ===`,
    );
    for (const s of specs) {
      const minKb = (s.minBytes / 1024).toFixed(2).padStart(7);
      const gzKb = (s.gzipBytes / 1024).toFixed(2).padStart(6);
      const lib = s.strippedLib ? "stripped" : "bundled ";
      const ev = s.hasEval ? "YES" : "NO ";
      console.log(
        `${s.label.padEnd(22)} | ${minKb} KB min | ${gzKb} KB gz | lib:${lib} | eval:${ev}`,
      );
    }

    const allSpecs = [emptySpec, ...specs];
    const inspectorPort = await findFreePort();
    const capnp = `using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
${allSpecs.map((s) => `    (name = "${s.id}", worker = .worker${s.id}),`).join("\n")}
  ],
  sockets = [
${allSpecs.map((s) => `    (name = "http${s.id}", address = "${LOOP_HOST}:${s.port}", http = (), service = "${s.id}"),`).join("\n")}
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
    const capnpPath = join(dir, "workerd.capnp");
    await writeFile(capnpPath, capnp, "utf8");

    proc = Bun.spawn(
      [workerdBin, "serve", capnpPath, `--inspector-addr=${LOOP_HOST}:${inspectorPort}`],
      { cwd: dir, stdout: "ignore", stderr: "pipe" },
    );

    const deadline = Date.now() + 20_000;
    try {
      await Promise.all(allSpecs.map((s) => waitForHealth(httpUrl(s.port, "/health"), deadline)));
    } catch (err) {
      proc.kill("SIGKILL");
      const stderrText =
        proc.stderr instanceof ReadableStream ? await new Response(proc.stderr).text() : "";
      throw new Error(`${String(err)}\nworkerd stderr:\n${stderrText}`);
    }

    // Warm up workerd binary page cache once before timing empty baseline
    await measureReplicatedBootOnce(workerdBin, dir, "empty", 1);

    const profiles = await profileIsolates(workerdBin, dir, allSpecs, inspectorPort);
    const emptyProfile = profiles.get("empty");
    if (!emptyProfile) throw new Error("missing empty baseline isolate profile");

    console.log(
      `\n=== 2. Isolate Memory & Startup Time (12-Schema App, CDP heap + ${ISOLATE_REPLICAS}x isolate boot, median of ${STARTUP_RUNS}) ===`,
    );
    console.log(
      "Target".padEnd(22) +
        " | Cold V8 heap |  Δ vs empty | Post-16k heap |  RSS Δ/iso |  16x boot | Startup Δ/iso",
    );
    console.log("-".repeat(108));

    const emptyColdKb = emptyProfile.coldHeap.usedSize / 1024;
    const emptyWarmKb = emptyProfile.warmHeap.usedSize / 1024;
    const emptyFootKb = emptyProfile.footprint16Kb;

    for (const s of allSpecs) {
      const p = profiles.get(s.id);
      if (!p) continue;
      const coldKb = p.coldHeap.usedSize / 1024;
      const warmKb = p.warmHeap.usedSize / 1024;
      const deltaColdKb = coldKb - emptyColdKb;
      const deltaRssKb =
        emptyFootKb !== null && p.footprint16Kb !== null
          ? (p.footprint16Kb - emptyFootKb) / ISOLATE_REPLICAS
          : null;
      const deltaBootMs = (p.boot16Ms - emptyProfile.boot16Ms) / ISOLATE_REPLICAS;

      const deltaCol = s.id === "empty" ? "baseline".padStart(11) : `+${deltaColdKb.toFixed(1)} KB`.padStart(11);
      const rssCol =
        s.id === "empty" && emptyFootKb !== null
          ? `${(emptyFootKb / 1024).toFixed(1)} MB`.padStart(10)
          : deltaRssKb !== null
            ? `${deltaRssKb >= 0 ? "+" : ""}${Math.round(deltaRssKb)} KB`.padStart(10)
            : "n/a".padStart(10);
      const bootDeltaCol =
        s.id === "empty"
          ? "baseline".padStart(13)
          : `${deltaBootMs >= 0 ? "+" : ""}${deltaBootMs.toFixed(2)} ms`.padStart(13);

      console.log(
        `${s.label.padEnd(22)} | ${coldKb.toFixed(1).padStart(9)} KB | ${deltaCol} | ${warmKb.toFixed(1).padStart(10)} KB | ${rssCol} | ${p.boot16Ms.toFixed(1).padStart(6)} ms | ${bootDeltaCol}`,
      );
    }

    // Batch sizes calibrated so each request runs comfortably for ~40–250ms inside workerd
    const ops: ReadonlyArray<{ op: string; label: string; n: (s: WorkerSpec) => number }> = [
      {
        op: "json_valid",
        label: "JSON.parse + validate (16 mixed valid)",
        n: (s) => (s.id === "yup" ? 4_000 : 16_000),
      },
      {
        op: "validate_valid",
        label: "validate fresh obj (16 mixed valid)",
        n: (s) => (s.id === "yup" ? 4_000 : s.compiled ? 80_000 : 24_000),
      },
      {
        op: "json_invalid",
        label: "JSON.parse + reject (16 mixed invalid)",
        n: (s) => (s.id === "yup" ? 4_000 : 16_000),
      },
      {
        op: "validate_invalid",
        label: "validate reject (16 mixed invalid)",
        n: (s) => (s.id === "yup" ? 4_000 : s.compiled ? 80_000 : 24_000),
      },
    ];

    const throughput = new Map<string, Map<string, number>>();
    for (const s of specs) throughput.set(s.id, new Map<string, number>());

    const measureRowSequential = async (
      row: (typeof ops)[number],
      idx = 0,
    ): Promise<void> => {
      const s = specs[idx];
      if (!s) return;
      const ns = await measureOp(s.port, row.op, row.n(s));
      throughput.get(s.id)?.set(row.op, ns);
      return measureRowSequential(row, idx + 1);
    };

    const measureAllOps = async (idx = 0): Promise<void> => {
      const row = ops[idx];
      if (!row) return;
      console.log(`\n${row.label}:`);
      await measureRowSequential(row);
      for (const lib of ["zod", "valibot", "arktype", "effect", "yup"]) {
        const nat = specs.find((s) => s.library === lib && !s.compiled);
        if (!nat) continue;
        const nNs = throughput.get(nat.id)?.get(row.op) ?? 0;
        const parts = PRESETS.map((opt) => {
          const ts = findPresetSpec(specs, lib, opt);
          const tNs = ts ? (throughput.get(ts.id)?.get(row.op) ?? 0) : 0;
          const mult = tNs > 0 ? nNs / tNs : 0;
          return `${opt}:${tNs.toFixed(0)}ns(${mult.toFixed(1)}x)`;
        }).join("  ");
        console.log(`  ${nat.label.padEnd(14)} ${nNs.toFixed(1).padStart(9)} ns  ->  ${parts}`);
      }
      const typiaParts = PRESETS.map((opt) => {
        const ts = findPresetSpec(specs, "typia", opt);
        const tNs = ts ? (throughput.get(ts.id)?.get(row.op) ?? 0) : 0;
        return `${opt}:${tNs.toFixed(0)}ns`;
      }).join("  ");
      console.log(`  ${"typia (AOT)".padEnd(14)} ${"".padStart(12)}      ${typiaParts}`);
      return measureAllOps(idx + 1);
    };

    console.log(
      `\n=== 3. Cloudflare Worker (workerd V8) Throughput — 12-Schema Polymorphic Workload (ns/op — lower is faster) ===`,
    );
    await measureAllOps();

    // Save provenance JSON artifact
    const resultsPayload = {
      generatedAt: new Date().toISOString(),
      gitSha: readGitSha(),
      workerdVersion: readWorkerdVersion(workerdBin),
      host: {
        platform: osPlatform(),
        arch: osArch(),
        cpu: cpus()[0]?.model ?? "unknown",
        cores: cpus().length,
      },
      workload: {
        schemaCount: SCHEMA_COUNT,
        validPayloads: 16,
        invalidPayloads: 16,
        isolateReplicas: ISOLATE_REPLICAS,
        startupRuns: STARTUP_RUNS,
        mode: "zero-code-change auto mode (identical source before & after turboschemaEsbuild)",
      },
      emptyBaseline: {
        coldHeapKb: round(emptyColdKb, 1),
        warmHeapKb: round(emptyWarmKb, 1),
        footprint16Kb: emptyFootKb,
        boot16Ms: round(emptyProfile.boot16Ms, 1),
      },
      targets: specs.map((s) => {
        const p = profiles.get(s.id);
        if (!p) throw new Error(`missing isolate profile for ${s.id}`);
        const t = throughput.get(s.id);
        const coldKb = p.coldHeap.usedSize / 1024;
        const warmKb = p.warmHeap.usedSize / 1024;
        const rssDeltaKb =
          emptyFootKb !== null && p.footprint16Kb !== null
            ? (p.footprint16Kb - emptyFootKb) / ISOLATE_REPLICAS
            : null;
        return {
          id: s.id,
          label: s.label,
          library: s.library,
          compiled: s.compiled,
          optimize: s.optimize,
          bundleMinKb: round(s.minBytes / 1024, 2),
          bundleGzipKb: round(s.gzipBytes / 1024, 2),
          strippedLib: s.strippedLib,
          hasEval: s.hasEval,
          coldHeapDeltaKb: round(coldKb - emptyColdKb, 1),
          warmHeapDeltaKb: round(warmKb - emptyWarmKb, 1),
          rssDeltaPerIsolateKb: rssDeltaKb !== null ? Math.round(rssDeltaKb) : null,
          boot16Ms: round(p.boot16Ms, 1),
          bootDeltaPerIsolateMs: round((p.boot16Ms - emptyProfile.boot16Ms) / ISOLATE_REPLICAS, 2),
          nsPerOp: {
            jsonValid: round(t?.get("json_valid") ?? 0, 1),
            validateValid: round(t?.get("validate_valid") ?? 0, 1),
            jsonInvalid: round(t?.get("json_invalid") ?? 0, 1),
            validateInvalid: round(t?.get("validate_invalid") ?? 0, 1),
          },
        };
      }),
    };

    await mkdir(dirname(RESULTS_PATH), { recursive: true });
    await writeFile(RESULTS_PATH, JSON.stringify(resultsPayload, null, 2) + "\n", "utf8");
    console.log(`\nSaved provenance & raw numbers to bench/results/workerd.json`);
  } finally {
    if (proc) {
      proc.kill("SIGKILL");
      proc.unref();
    }
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

await main();
