# turboschema

Ahead-of-time (AOT) optimizing compiler for TypeScript schema libraries (**Zod v4** via `zod-opt`, **Valibot v1** via `valibot-opt`) targeting **Cloudflare Workers & Durable Objects (`workerd`)**.

- **Dev & tests:** Keep your normal Zod v4 or Valibot schemas with full runtime diagnostics and zero build-time compilation overhead.
- **Production builds:** Compiles `compile()`, `compileJson()`, and `compileStringify()` ahead-of-time into standalone, **zero-`eval`**, **zero-`new Function()`**, **zero-library** JavaScript (~400 B tree-shakeable runtime), stripping `zod` / `valibot` completely from your Worker bundle.

---

## Real Cloudflare `workerd` (V8) Benchmarks

Measured in real native **`workerd` (V8, `compatibilityDate = "2026-10-27"`)** via `bun run bench:workerd`:
- **V8 isolate heap:** exact `Runtime.getHeapUsage().usedSize` via `workerd --inspector-addr` (CDP), at load and after 50k parses.
- **OS RSS & isolate startup:** median across 16-isolate native `workerd` cold boots vs an empty baseline Worker.
- **Throughput:** host-timed large batches (immune to Workers clock clamping).

### 3-Variant Durable Object WebSocket Union (`join` | `cursor` | `patch[3]`)

| Target (`workerd` V8) | Bundle (min / gz) | Cold V8 heap (**Δ vs empty**) | Post-50k heap | **OS RSS Δ/iso** | **Startup Δ/iso** | `safeParse` valid / invalid | `stringify` (`cursor`) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `empty baseline` | 0.06 KB | 782.1 KB | 782.1 KB | *(baseline)* | *(baseline)* | — | — |
| `zod v4` | 444.58 / 92.35 KB | 2,567.7 KB (**+1,785.6 KB**) | 3,492.6 KB | **+6,810 KB** | **+29.46 ms** | 832.3 / 2,163.6 ns | 132.9 ns |
| `zod z.compile` *(JIT)* | 444.60 / 92.37 KB | 2,871.3 KB (**+2,089.2 KB**) | 4,196.4 KB | **+7,006 KB** | **+28.06 ms** | 33.9 / 1,941.7 ns | 114.1 ns |
| `zod-aot` *(compat:false)* | 454.76 / 94.72 KB | 2,583.9 KB (**+1,801.7 KB**) | 2,631.4 KB | **+6,904 KB** | **+21.65 ms** | **28.2** / 9,960.2 ns | 120.4 ns |
| `valibot v1.6` | 8.53 / 2.84 KB | 870.6 KB (**+88.5 KB**) | 1,699.7 KB | **+110 KB** | ~0 ms | 724.3 / 1,492.8 ns | 229.4 ns |
| **`turboschema` (AOT)** | **5.48 / 1.80 KB** | **795.6 KB (+13.5 KB)** | **1,042.8 KB** | **+8 KB** | **+0.38 ms** | **28.8 / 114.9 ns** | **26.1 ns** |

---

## Packages

### Core (`@turboschema/*` — zero dependency on Zod or Valibot)
| Package | Path | Purpose |
| --- | --- | --- |
| `@turboschema/ir` | `packages/ir` | Library-agnostic typed IR, fixed-point `mutates[]` purity & optionality ladder |
| `@turboschema/runtime` | `packages/runtime` | Zero-dependency, tree-shakeable ~400 B production runtime |
| `@turboschema/codegen` | `packages/codegen` | Optimizing parser, JSON parser, and specialized JSON stringifier emitters |
| `@turboschema/transform` | `packages/transform` | TypeScript AST macro transform, dependency slicer, dead schema/library pruner, pluggable `SchemaFrontend` |
| `@turboschema/vite` | `packages/vite` | Vite 6/7/8 plugin (`apply: "build"` by default) |
| `@turboschema/esbuild` | `packages/esbuild` | esbuild plugin |
| `@turboschema/bun` | `packages/bun` | Native `Bun.build` plugin |
| `@turboschema/rollup` | `packages/rollup` | Rollup / Rolldown plugin |
| `@turboschema/cli` | `packages/cli` | `turboschema build` CLI for plain Wrangler `[build]` pipelines |

### Parser Frontends
| Package | Path | Purpose |
| --- | --- | --- |
| **`zod-opt`** | `packages/zod-opt` | Zod v4 dev/test wrapper (`compile`, `compileJson`, `compileStringify`) + AOT extractor (`zod-opt/extractor`) |
| **`valibot-opt`** | `packages/valibot-opt` | Valibot v1 dev/test wrapper (`compile`, `compileJson`, `compileStringify`) + AOT extractor (`valibot-opt/extractor`) |

---

## Usage

### With Zod v4 (`zod-opt`)

```ts
import { DurableObject } from "cloudflare:workers";
import * as z from "zod";
import { compile, compileStringify } from "zod-opt";

const ClientMessage = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("join"), user: z.string().min(1).max(32) }),
  z.strictObject({ type: z.literal("cursor"), x: z.int32().min(0), y: z.int32().min(0) }),
]);

export const parseMsg = compile(ClientMessage);
export const stringifyMsg = compileStringify(ClientMessage);

export class RoomDO extends DurableObject {
  webSocketMessage(_ws: WebSocket, raw: string) {
    const res = parseMsg.safeParse(JSON.parse(raw));
    if (!res.ok) return;
    // res.value is strictly typed; zero-copy on strict schemas
  }
}
```

### With Valibot v1 (`valibot-opt`)

```ts
import * as v from "valibot";
import { compile, compileStringify } from "valibot-opt";

const ClientMessage = v.variant("type", [
  v.strictObject({ type: v.literal("join"), user: v.pipe(v.string(), v.minLength(1), v.maxLength(32)) }),
  v.strictObject({ type: v.literal("cursor"), x: v.pipe(v.number(), v.safeInteger(), v.minValue(0)), y: v.pipe(v.number(), v.safeInteger(), v.minValue(0)) }),
]);

export const parseMsg = compile(ClientMessage);
export const stringifyMsg = compileStringify(ClientMessage);
```

### Vite Config (Works for Both `zod-opt` and `valibot-opt`)

```ts
import { defineConfig } from "vite";
import { cloudflare } from "@cloudflare/vite-plugin";
import { turboschema } from "@turboschema/vite";

export default defineConfig({
  plugins: [turboschema(), cloudflare()],
});
```

---

## Honest Tradeoffs

1. **Fail-fast single error in production:** Production parsers return `{ ok: false, path: "$.ops[1].key", message: "string length < 1" }` (or throw `TurboSchemaError`) on the first violation rather than collecting full multi-issue `ZodError` / Valibot issue trees. (Dev/tests keep the full native library errors.)
2. **No arbitrary JS closures:** `.refine()`, `.superRefine()`, non-identity `.transform()`, `z.custom()`, `v.custom()`, `v.check()`, dynamic defaults/fallbacks, and stateful `/g`/`/y` regexes **hard-fail at build time** (`TurboSchemaCompileError`) — checks are never silently dropped. Pure identity branding transforms like `.transform((v): Brand => v as Brand)` and `.brand()` *are* compiled.
3. **Static build-time schemas:** Schemas passed to `compile(...)` must be evaluable at build time via one of the bundler plugins.
4. **No runtime schema reflection:** Compiled prod parsers are `{ parse, safeParse, is }` — run OpenAPI / JSON Schema generation at build/script time against the raw schema.

---

## Verification & Development

```bash
bun install
bun run check          # TypeScript strict typecheck across all 11 packages
bun run lint           # semguard architectural & safety rules (0 violations)
spock test specs/      # Formal model-checking of sentinel unwinding & mutates[] fixpoint
bun test               # Unit, differential oracle, AST transform fuzzer, Zod & Valibot E2E suites
bun run fuzz           # Deep randomized Zod v4 differential fuzzer
bun run bench:workerd  # Real native workerd bundle, V8 heap, OS RSS, startup & throughput benchmark
```
