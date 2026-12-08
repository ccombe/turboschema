# zod-do

Ahead-of-time (AOT) optimizing compiler for **Zod v4** targeting **Cloudflare Durable Objects** and **Workers** (`workerd`).

**Philosophy:** Don't replace Zod—keep writing normal Zod v4 schemas in development and tests for great ergonomics and full `ZodError` diagnostics. At production build time, `zod-do` compiles your schemas down to flat, zero-`eval`, zero-`zod` JavaScript and lets your bundler tree-shake Zod completely out of your Worker bundle.

## Why?

Cloudflare Workers / Durable Objects disallow runtime code generation (`eval` / `new Function`), which disables Zod v4's runtime JIT path and leaves you shipping the full Zod runtime plus paying cold-start schema construction costs in every isolate.

`zod-do` moves compilation to build time:

| Metric (DO WebSocket union + stringify) | Zod v4 (`jitless` / `workerd`) | `zod-do` (AOT) | Delta |
| --- | ---: | ---: | ---: |
| Minified bundle | 443.79 KB | **5.98 KB** | **74.2× smaller** |
| Gzipped bundle | 92.07 KB | **1.64 KB** | **56.1× smaller** |
| `safeParse` valid `cursor` | 225.2 ns/op | **28.1 ns/op** | **8.0× faster** |
| `parse` valid `cursor` | 216.7 ns/op | **24.6 ns/op** | **8.8× faster** |
| `safeParse` valid `patch[3]` | 758.2 ns/op | **65.4 ns/op** | **11.6× faster** |
| `safeParse` invalid `cursor` | 302.0 ns/op | **31.1 ns/op** | **9.7× faster** |
| `stringify` `cursor` | 70.8 ns/op (`JSON.stringify`) | **19.9 ns/op** | **3.6× faster** |

*(Measured locally with `bun run bench` on Bun 1.4.5 against `zod@4.6.7` with `z.config({ jitless: true })`.)*

## Usage

### 1. Wrap schemas with `compile`, `compileJson`, or `compileStringify`

```ts
import { DurableObject } from "cloudflare:workers";
import { z } from "zod";
import { compile, compileJson, compileStringify } from "zod-do";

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
import { zodDo } from "zod-do/vite";

export default defineConfig({
  plugins: [
    zodDo(), // apply: "build" by default — dev stays on runtime Zod v4
    cloudflare(),
  ],
});
```

#### esbuild

```ts
import * as esbuild from "esbuild";
import { zodDoEsbuild } from "zod-do/esbuild";

await esbuild.build({
  entryPoints: ["src/worker.ts"],
  bundle: true,
  format: "esm",
  external: ["cloudflare:workers"],
  plugins: [zodDoEsbuild()],
});
```

## Supported Zod v4 subset & strictness guarantees

`zod-do` never silently drops a check. If a schema uses an uncompilable runtime closure, compilation **fails the build** with a `ZodDoCompileError` pointing to the exact schema path.

**Supported:**
- **Primitives & checks:** `string` (`min`, `max`, `length`, `regex`, `startsWith`, `endsWith`, `includes`, `trim`, `toLowerCase`, `toUpperCase`, `uuid`, `email`, `url`, `jwt`, `iso.datetime`, `iso.date`, `iso.time`, `iso.duration`, `ipv4`, `ipv6`, `base64`, `ulid`, `cuid2`, `nanoid`, `e164`, etc.), `number` (`int`, `int32`, `uint32`, `float32`, `float64`, `min`, `max`, `gt`, `lt`, `multipleOf`), `bigint` (`int64`, `uint64`, bounds, `multipleOf`), `boolean`, `date` (bounds), `null`, `undefined`, `void`, `nan`, `any`, `unknown`, `never`, and `z.coerce.*`.
- **Literals & enums:** `z.literal(...)` (single & multi-value), `z.enum(...)` (string arrays & TS numeric enums).
- **Objects & containers:** `z.object()` (strip), `z.strictObject()` (zero-copy when pure), `z.looseObject()`, `.catchall()`, `z.array()`, `z.tuple()` (with optional rest), `z.record()` / `z.partialRecord()`, `z.set()`, `z.map()`.
- **Combinators:** `optional`, `nullable`, `nonoptional`, `readonly`, static `default` / `prefault` / `catch` (fresh mutable copies per parse), `union`, `discriminatedUnion` (explicit or auto-detected O(1) `switch`), `intersection`, schema-to-schema `pipe`, and recursive `z.lazy()`.

**Intentionally rejected at build time (`ZodDoCompileError`):**
- Arbitrary `.refine()` / `.superRefine()` / `z.custom()` closures (run domain invariants after `parse()`).
- Arbitrary `.transform()` / custom `.overwrite()` closures.
- Non-deterministic `.default(() => ...)` or context-dependent `.catch((ctx) => ...)` callbacks.
- Stateful regex flags (`g`, `y`).

## Development

```sh
bun install
bun run check   # strict TypeScript typecheck
bun test        # unit + fast-check differential oracle vs Zod v4 + Vite 8 & esbuild E2E tests
bun run bench   # bundle size + throughput benchmarks
```
