# zod-opt

Ahead-of-time (AOT) optimizing compiler for **Zod v4** targeting **Cloudflare Durable Objects** and **Workers** (`workerd`).

**Philosophy:** Don't replace Zod—keep writing normal Zod v4 schemas in development and tests for great ergonomics and full `ZodError` diagnostics. At production build time, `zod-opt` compiles your schemas down to flat, zero-`eval`, zero-`zod` JavaScript and lets your bundler tree-shake Zod completely out of your Worker bundle.

## Why?

Cloudflare Workers / Durable Objects disallow runtime code generation (`eval` / `new Function`), which disables Zod v4's runtime JIT path and leaves you shipping the full Zod runtime plus paying cold-start schema construction costs in every isolate.

`zod-opt` moves compilation to build time and prunes the `zod` runtime from your production bundle:

| Metric (DO WebSocket 3-variant union + stringify) | Zod v4 (`jitless`) | `zod-aot@0.21.9` (`compat:false`) | `zod-opt` (AOT) |
| --- | ---: | ---: | ---: |
| Minified bundle | 443.82 KB | 453.98 KB *(keeps `zod`)* | **4.71 KB** (**94.1× smaller**) |
| Gzipped bundle | 92.10 KB | 94.47 KB | **1.53 KB** (**60.1× smaller**) |
| `parse` `cursor` (valid) | 257.7 ns | 21.1 ns | **12.4 ns** (**20.7× faster**) |
| `safeParse` `cursor` (valid) | 267.9 ns | 20.1 ns | **14.2 ns** (**18.8× faster**) |
| `safeParse` nested `patch[3]` (valid) | 1026.3 ns | 68.4 ns | **70.7 ns** (**14.5× faster**) |
| `safeParse` `cursor` (invalid, fail-fast) | 549.1 ns | 469.8 ns | **36.4 ns** (**15.1× faster**) |
| `stringify` `cursor` | 112.3 ns (`JSON.stringify`) | 106.4 ns (`JSON.stringify`) | **33.3 ns** (**3.4× faster**) |

*(Measured locally with `bun run bench` on Bun 1.4.5, median of 5 rounds × 400k iterations, against `zod@4.6.7` in `jitless` mode and `zod-aot@0.21.9`.)*

## Workspace packages

| Package | Path | Purpose |
| --- | --- | --- |
| `zod-opt` | `packages/core` | Dev/test Zod v4 wrapper + zero-dep `zod-opt/runtime` |
| `@zod-opt/compiler` | `packages/compiler` | Pure `_zod.def` IR extractor + zero-eval JS parse/stringify emitters |
| `@zod-opt/transform` | `packages/transform` | Bundler-agnostic AST macro rewriter + dependency-sliced evaluator |
| `@zod-opt/vite` | `packages/vite` | Vite 6/7/8 + `@cloudflare/vite-plugin` (build-only by default) |
| `@zod-opt/esbuild` | `packages/esbuild` | esbuild plugin |
| `@zod-opt/bun` | `packages/bun` | Native `Bun.build` plugin |
| `@zod-opt/rollup` | `packages/rollup` | Rollup & Rolldown plugin |
| `@zod-opt/cli` | `packages/cli` | `zod-opt build` CLI for plain `wrangler.jsonc` `[build]` |

## Usage

### 1. Wrap schemas with `compile`, `compileJson`, or `compileStringify`

```ts
import { DurableObject } from "cloudflare:workers";
import { z } from "zod";
import { compile, compileJson, compileStringify } from "zod-opt";

const ClientMessage = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("join"),
    roomId: z.uuid(),
    user: z.string().min(1).max(32),
  }),
  z.strictObject({
    type: z.literal("cursor"),
    x: z.int32().min(0),
    y: z.int32().min(0),
  }),
]);

const parseMessage = compileJson(ClientMessage);
const stringifyMessage = compileStringify(ClientMessage);

export class RoomDO extends DurableObject {
  webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer) {
    if (typeof raw !== "string") return;

    const res = parseMessage.safeParse(raw);
    if (!res.ok) {
      // Dev/test: includes res.zodError (full ZodError)
      // Prod: fail-fast { ok: false, path, message }
      ws.send(JSON.stringify({ error: res.message, path: res.path }));
      return;
    }

    if (res.value.type === "cursor") {
      this.broadcast(stringifyMessage(res.value));
    }
  }
}
```

- **Dev & tests:** `compile()`, `compileJson()`, and `compileStringify()` delegate directly to Zod v4 and `JSON.stringify` with zero build overhead.
- **Prod build:** The plugin evaluates the minimal AST dependency slice for each schema at build time (ignoring `cloudflare:workers` and DO classes in the same file), compiles the resolved `_zod.def` graph to flat JS, and prunes unused schema/`zod` imports.

### 2. Enable the build plugin

#### Vite (`@cloudflare/vite-plugin`)

```ts
// vite.config.ts
import { defineConfig } from "vite";
import { cloudflare } from "@cloudflare/vite-plugin";
import { zodOpt } from "@zod-opt/vite";

export default defineConfig({
  plugins: [
    zodOpt(), // apply: "build" by default — dev stays on runtime Zod v4
    cloudflare(),
  ],
});
```

#### esbuild

```ts
import * as esbuild from "esbuild";
import { zodOptEsbuild } from "@zod-opt/esbuild";

await esbuild.build({
  entryPoints: ["src/worker.ts"],
  bundle: true,
  format: "esm",
  external: ["cloudflare:workers"],
  plugins: [zodOptEsbuild()],
});
```

## Supported Zod v4 subset & strictness guarantees

`zod-opt` never silently drops a check. If a schema uses an uncompilable runtime closure, compilation **fails the build** with a `ZodOptCompileError` pointing to the exact schema path.

**Supported:**
- **Primitives & checks:** `string` (`min`, `max`, `length`, `regex`, `startsWith`, `endsWith`, `includes`, `trim`, `toLowerCase`, `toUpperCase`, `uuid`, `email`, `url`, `jwt`, `iso.datetime`, `iso.date`, `iso.time`, `iso.duration`, `ipv4`, `ipv6`, `base64`, `ulid`, `cuid2`, `nanoid`, `e164`, etc.), `number` (`int`, `int32`, `uint32`, `float32`, `float64`, `min`, `max`, `gt`, `lt`, `multipleOf`), `bigint` (`int64`, `uint64`, bounds, `multipleOf`), `boolean`, `date` (bounds), `null`, `undefined`, `void`, `nan`, `any`, `unknown`, `never`, and `z.coerce.*`.
- **Literals & enums:** `z.literal(...)` (single & multi-value), `z.enum(...)` (string arrays & TS numeric enums).
- **Objects & containers:** `z.object()` (strip), `z.strictObject()` (zero-copy when pure), `z.looseObject()`, `.catchall()`, `z.array()`, `z.tuple()` (with optional rest), `z.record()` / `z.partialRecord()`, `z.set()`, `z.map()`.
- **Combinators:** `optional`, `nullable`, `nonoptional`, `readonly`, static `default` / `prefault` / `catch` (fresh mutable copies per parse), `union`, `discriminatedUnion` (explicit or auto-detected O(1) `switch`), `intersection`, schema-to-schema `pipe`, and recursive `z.lazy()`.

**Intentionally rejected at build time (`ZodOptCompileError`):**
- Arbitrary `.refine()` / `.superRefine()` / `z.custom()` closures (run domain invariants after `parse()`).
- Arbitrary `.transform()` / custom `.overwrite()` closures.
- Non-deterministic `.default(() => ...)` or context-dependent `.catch((ctx) => ...)` callbacks.
- Stateful regex flags (`g`, `y`).

## Development

```sh
bun install
bun run check        # strict TypeScript typecheck
bun run lint         # semguard (105 rules incl. custom .semguard/rules/*.dl)
bun run specs:check  # spock formal specs (specs/*.spock)
bun test             # unit + fast-check differential oracle vs Zod v4 + Vite 8 & esbuild E2E tests
bun run bench        # bundle size + throughput benchmark vs Zod v4 (jitless) & zod-aot
```
