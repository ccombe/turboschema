/**
 * Real Cloudflare Workers (`workerd` V8) benchmark comparing:
 *  - Zod v4 (runtime in workerd where `new Function` is genuinely blocked)
 *  - zod-aot@0.21.9 (compat: false)
 *  - Valibot v1.6 (tree-shakeable modular runtime validator)
 *  - zod-opt (inlined AOT)
 *
 * Boots all four minified Worker bundles inside real `workerd` via a generated
 * .capnp config and measures both bundle size (min + gzip) and V8 runtime ns/op
 * using host-timed large batches (immune to Workers' Spectre clock clamping).
 */

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gzipSync } from "node:zlib";
import * as esbuild from "esbuild";
import zodAotEsbuild from "zod-aot/esbuild";
import { zodOptEsbuild } from "@zod-opt/esbuild";

const REPO_ROOT = resolve(import.meta.dir, "..");
const RUNTIME_ENTRY = resolve(REPO_ROOT, "packages/core/src/runtime.ts");
const PACKAGE_ENTRY = resolve(REPO_ROOT, "packages/core/src/index.ts");

const WORKERD_BIN = process.env.WORKERD_BIN ?? "workerd";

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
const handleParse = (x: unknown) => v.parse(ClientMessage, x);
const handleSafe = (x: unknown) => v.safeParse(ClientMessage, x);
const handleStringify = (x: unknown) => JSON.stringify(x);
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
  await new Promise((r) => setTimeout(r, 25));
  return waitForHealth(url, deadlineMs);
}

interface WorkerSpec {
  readonly id: string;
  readonly label: string;
  readonly port: number;
  readonly minBytes: number;
  readonly gzipBytes: number;
  readonly hasZod: boolean;
  readonly hasEval: boolean;
}

function fmtBytes(b: number): string {
  return b >= 1024 ? `${(b / 1024).toFixed(2)} KB` : `${b} B`;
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
  noopSamples.sort((a, b) => a - b);
  const noopNs = noopSamples[2] ?? 0;

  const rawSamples = await runSequentialSamples(url, 5);
  const samples = rawSamples.map((ns) => Math.max(1, ns - noopNs) / n);
  samples.sort((a, b) => a - b);
  return samples[2] ?? 0;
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
  const dir = await mkdtemp(join(tmpdir(), "zod-opt-workerd-"));
  let proc: Bun.Subprocess | null = null;

  try {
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
${WORKER_HARNESS}`,
      },
      {
        id: "zodOpt",
        label: "zod-opt (AOT)",
        src: `${ZOD_SCHEMA_BODY}
import { compile, compileStringify } from "zod-opt";
const parseMsg = compile(ClientMessage);
const stringifyMsg = compileStringify(ClientMessage);
const handleParse = (x: unknown) => parseMsg.parse(x);
const handleSafe = (x: unknown) => parseMsg.safeParse(x);
const handleStringify = (x: Parameters<typeof stringifyMsg>[0]) => stringifyMsg(x);
${WORKER_HARNESS}`,
        extra: {
          alias: {
            "zod-opt": PACKAGE_ENTRY,
            "zod-opt/runtime": RUNTIME_ENTRY,
          },
          plugins: [zodOptEsbuild({ runtimeSpecifier: RUNTIME_ENTRY })],
        },
      },
    ];

    const specs = await Promise.all(sources.map((item) => buildWorkerBundle(dir, item)));

    const capnp = `using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
${specs.map((s) => `    (name = "${s.id}", worker = .worker${s.id}),`).join("\n")}
  ],
  sockets = [
${specs.map((s) => `    (name = "sock${s.id}", address = "127.0.0.1:${s.port}", http = (), service = "${s.id}"),`).join("\n")}
  ],
);

${specs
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

    proc = Bun.spawn([WORKERD_BIN, "serve", capnpPath], {
      cwd: dir,
      stdout: "pipe",
      stderr: "pipe",
    });

    try {
      const deadline = Date.now() + 8000;
      await Promise.all(specs.map((s) => waitForHealth(`http://127.0.0.1:${s.port}/health`, deadline)));
    } catch (err) {
      const stderrText =
        proc.stderr && typeof proc.stderr !== "number"
          ? await new Response(proc.stderr).text().catch(() => "")
          : "";
      throw new Error(`${err instanceof Error ? err.message : String(err)}\nworkerd stderr:\n${stderrText}`);
    }

    const base = specs[0];
    if (!base) throw new Error("missing baseline spec");

    console.log("=== 1. Cloudflare Worker (workerd V8) Production Bundle Size ===");
    for (const s of specs) {
      const rMin = (base.minBytes / s.minBytes).toFixed(1);
      const rGz = (base.gzipBytes / s.gzipBytes).toFixed(1);
      console.log(
        `${s.label.padEnd(18)} | ${fmtBytes(s.minBytes).padStart(9)} min (${rMin.padStart(5)}x) | ${fmtBytes(s.gzipBytes).padStart(8)} gz (${rGz.padStart(5)}x) | zod:${s.hasZod ? "YES" : "NO "} | eval:${s.hasEval ? "YES" : "NO "}`,
      );
    }

    const ops: ReadonlyArray<readonly [string, string, number]> = [
      ["parse cursor (valid)", "parse_cursor", 200_000],
      ["safeParse cursor (valid)", "safe_cursor", 200_000],
      ["safeParse patch[3] (valid)", "safe_patch", 100_000],
      ["safeParse cursor (invalid)", "safe_invalid", 200_000],
      ["stringify cursor", "stringify_cursor", 200_000],
      ["stringify patch[3]", "stringify_patch", 100_000],
    ];

    console.log("\n=== 2. Cloudflare Worker (workerd V8) Runtime Throughput (ns/op — lower is faster) ===");
    const header = "Workload".padEnd(28) + specs.map((s) => s.label.padStart(20)).join("");
    console.log(header);
    console.log("-".repeat(header.length));

    async function runAllRows(idx = 0): Promise<void> {
      const row = ops[idx];
      if (!row) return;
      const [label, op, n] = row;
      const times = await measureRow(specs, op, n);
      const baseNs = times[0] ?? 1;
      const cells = times.map((ns, i) => {
        const txt = i === 0 ? `${ns.toFixed(1)} ns` : `${ns.toFixed(1)} ns (${(baseNs / ns).toFixed(1)}x)`;
        return txt.padStart(20);
      });
      console.log(label.padEnd(28) + cells.join(""));
      await runAllRows(idx + 1);
    }
    await runAllRows();
  } finally {
    if (proc) {
      proc.kill("SIGKILL");
      await proc.exited.catch(() => {});
    }
    await rm(dir, { recursive: true, force: true });
  }
}

await main();
process.exit(0);
