# turboschema

**A drop-in, bundle-time optimizing parser for Zod, Valibot, and more.**

- **1 line in your bundler config** — zero changes to your schema or application code.
- **Zero library in production** — strips `zod` and `valibot` from your bundle with zero `eval` or `new Function`.
- **Rich errors in dev/test, fail-fast errors in prod** — keep native Zod / Valibot diagnostics locally; ship minimal `{ path, message }` errors in production.

| Schema library | Bundle (gz) | Cold isolate heap | Cold start | Parse throughput |
| --- | ---: | ---: | ---: | ---: |
| **Zod v4** + turboschema | **40× smaller**<br>(92.4 → 2.3 KB) | **104× less**<br>(1,787 → 17 KB) | **<1 ms**<br>(down from ~29 ms) | **32× faster**<br>(474 → 15 ns) |
| **Valibot 1.6** + turboschema | **1.2× smaller**<br>(2.8 → 2.3 KB) | **5× less**<br>(89 → 17 KB) | **<1 ms** | **27× faster**<br>(402 → 15 ns) |

## 1-line setup

```bash
bun add -D turboschema
```

```ts
// vite.config.ts — also works via turboschema/esbuild, turboschema/bun, turboschema/rollup
import { defineConfig } from "vite";
import { turboschema } from "turboschema/vite";

export default defineConfig({
  plugins: [turboschema()],
});
```

## What you write

Keep writing normal Zod or Valibot — no wrapper imports required:

```ts
import * as z from "zod";

const Message = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("join"), user: z.string().min(1).max(32) }),
  z.strictObject({ type: z.literal("cursor"), x: z.int32().min(0), y: z.int32().min(0) }),
]);

export const handle = (raw: unknown) => Message.safeParse(raw);
```

```ts
import * as v from "valibot";

const Message = v.variant("type", [
  v.strictObject({ type: v.literal("join"), user: v.pipe(v.string(), v.minLength(1), v.maxLength(32)) }),
  v.strictObject({ type: v.literal("cursor"), x: v.pipe(v.number(), v.safeInteger(), v.minValue(0)), y: v.pipe(v.number(), v.safeInteger(), v.minValue(0)) }),
]);

export const handle = (raw: unknown) => v.safeParse(Message, raw);
```

## What ships in production

```js
// zod / valibot is gone (~400 B tree-shakeable runtime)
function parse(v) {
  if (typeof v !== "object" || v === null) return _fail("expected object");
  switch (v.type) {
    case "join":   /* inlined checks, zero-copy return */
    case "cursor": /* inlined checks, zero-copy return */
    default:       return _prop(".type");
  }
}
```

## Benchmarks (`workerd` V8)

Measured in native Cloudflare `workerd` on a 3-variant WebSocket union (`bun run bench:workerd`):

| Target | Bundle (gz) | Cold heap Δ | `safeParse` (ok / err) | `stringify` (`cursor`) |
| --- | ---: | ---: | ---: | ---: |
| **Zod v4 + turboschema** | **2.3 KB** | **+17 KB** | **15 / 12 ns** | **34 ns** |
| Valibot 1.6 | 2.8 KB | +89 KB | 402 / 519 ns | 71 ns |
| Zod v4 | 92.4 KB | +1,787 KB | 474 / 1,379 ns | 70 ns |
| Zod `z.compile` | 92.4 KB | +2,089 KB | 16 / 1,084 ns | 69 ns |
| `zod-aot` | 94.7 KB | +1,802 KB | 17 / 5,582 ns | 72 ns |

<sub>Heap deltas via V8 CDP <code>Runtime.getHeapUsage</code> vs empty Worker; startup via 16-isolate median cold boot.</sub>

## Optional helpers: JSON parsing & fast stringify

If you also want AOT `JSON.parse + validate` or specialized `JSON.stringify` (~5–9× faster):

```ts
import * as z from "zod";
import { compileJson, compileStringify } from "turboschema/zod"; // or "turboschema/valibot"

const Event = z.strictObject({ id: z.uuid(), count: z.int32().min(0) });

export const parseEventJson = compileJson(Event);
export const stringifyEvent = compileStringify(Event);
```

## Tradeoffs

- **Fail-fast errors in production** — returns the first failing path and reason (`{ path, message }`) instead of collecting every issue. Dev and tests keep full native errors.
- **Closures fall back safely** — schemas with `.refine()`, non-identity `.transform()`, `z.custom()`, `v.check()`, or dynamic defaults fall back to the native library in auto mode (or fail the build with `onUnsupported: "error"`). Identity branding transforms `(v) => v` and `.brand()` compile cleanly.
- **Static schemas only** — schemas must be statically evaluable at build time.
- **No runtime reflection** — run OpenAPI / JSON Schema generation against the original schema at build time.

## Packages

| Package | Role |
| --- | --- |
| `turboschema` | All-in-one install (`turboschema/{vite,esbuild,bun,rollup,runtime,zod,valibot}` + CLI) |
| `@turboschema/vite` | Vite plugin (`apply: "build"` by default) |
| `@turboschema/esbuild` | esbuild plugin |
| `@turboschema/bun` | `Bun.build` plugin |
| `@turboschema/rollup` | Rollup / Rolldown plugin |
| `@turboschema/cli` | `turboschema build` CLI for plain Wrangler builds |
| `zod-opt` | Zod v4 frontend & optional `compileJson` / `compileStringify` helpers |
| `valibot-opt` | Valibot v1 frontend & optional `compileJson` / `compileStringify` helpers |
| `@turboschema/{ir,codegen,runtime,transform}` | Shared compiler internals (zero dep on Zod or Valibot) |

## Development

```bash
bun install
bun run check          # TypeScript typecheck
bun run lint           # semguard architectural rules
spock test specs/      # formal model checks
bun test               # unit, oracle, AST fuzzer, auto-mode & bundler E2E tests
bun run bench:workerd  # native workerd benchmark
```
