# zod-opt

Ahead-of-time (AOT) optimizing compiler for **Zod v4** targeting **Cloudflare Durable Objects** and **Workers** (`workerd`).

**Philosophy:** Don't replace Zod—keep writing normal Zod v4 schemas in development and tests for great ergonomics and full `ZodError` diagnostics. At production build time, `zod-opt` compiles your schemas down to flat, zero-`eval`, zero-`zod` JavaScript and lets your bundler tree-shake Zod completely out of your Worker bundle.

## Why?

Cloudflare Workers / Durable Objects disallow runtime code generation (`eval` / `new Function`), which disables Zod v4's runtime JIT path and leaves you shipping the full Zod runtime plus paying cold-start schema construction costs in every isolate.

`zod-opt` moves compilation to build time and prunes the `zod` runtime from your production bundle:

| Metric (DO WebSocket 3-variant union + stringify) | Zod v4 (`jitless`) | `zod-aot@0.21.9` (`compat:false`) | `zod-opt` (AOT) |
| --- | ---: | ---: | ---: |
| Minified bundle | 443.82 KB | 453.98 KB *(keeps `zod`)* | **5.88 KB** (**75.4× smaller**) |
| Gzipped bundle | 92.10 KB | 94.47 KB | **1.64 KB** (**56.2× smaller**) |
| `safeParse` nested `patch[3]` (valid) | 4769.4 ns | 100.0 ns | **61.9 ns** |
| `safeParse` `cursor` (invalid, fail-fast) | 4069.0 ns | 2725.7 ns | **77.2 ns** (**35× faster than `zod-aot`**) |
| `stringify` `cursor` | 161.7 ns (`JSON.stringify`) | 99.5 ns (`JSON.stringify`) | **27.9 ns** (**3.6× faster**) |

*(Measured locally with `bun run bench` on Bun 1.4.5 against `zod@4.6.7` in `jitless` mode and `zod-aot@0.21.9`. Note: `zod-aot` currently inlines flat primitive leaf checks for single-level objects faster on valid inputs while shipping full `zod` + `ZodError` issue collection; `zod-opt` optimizes for minimal DO bundle size, zero-copy strict parsing, fail-fast rejection, and compiled serialization.)*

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
import { zodOpt } from "zod-opt/vite";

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
import { zodOptEsbuild } from "zod-opt/esbuild";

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
