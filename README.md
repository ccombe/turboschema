# turboschema

**A drop-in, bundle-time optimizing parser for Zod, Valibot, and more.**

- **1 line in your bundler config** — zero changes to your schema or application code.
- **Zero library in production** — strips `zod` and `valibot` from your bundle with zero `eval` or `new Function`.
- **Rich errors in dev/test, fail-fast errors in prod** — keep native Zod / Valibot diagnostics locally; ship minimal `{ path, message }` errors in production.

| Schema library | Bundle (gz) | Cold heap Δ | Post-50k heap Δ | Parse (`cursor`) |
| --- | ---: | ---: | ---: | ---: |
| **Zod v4** + turboschema | **43× smaller**<br>(92.4 → 2.1 KB) | **110× less**<br>(1,786 → 16 KB) | **74× less**<br>(1,961 → 27 KB) | **24× faster**<br>(469 → 20 ns) |
| **Valibot 1.6** + turboschema | **1.3× smaller**<br>(2.8 → 2.1 KB) | **5.5× less**<br>(89 → 16 KB) | **27× less**<br>(717 → 27 KB) | **20× faster**<br>(403 → 20 ns) |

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

| Metric | Zod v4 | Zod `z.compile` | `zod-aot` (`compat:false`) | Valibot 1.6 | **Zod v4 + turboschema** |
| --- | ---: | ---: | ---: | ---: | ---: |
| Minified bundle | 444.58 KB | 444.60 KB | 454.76 KB | 8.53 KB | **6.60 KB (67.4× smaller)** |
| Gzipped bundle | 92.35 KB | 92.37 KB | 94.72 KB | 2.84 KB | **2.13 KB (43.3× smaller)** |
| Cold V8 heap Δ | +1,786 KB | +2,089 KB | +1,802 KB | +89 KB | **+16 KB (110× less)** |
| Post-50k heap Δ | +1,961 KB | +3,365 KB | +1,844 KB | +717 KB | **+27 KB (74× less)** |
| OS RSS Δ / isolate | +6,708 KB | +6,936 KB | +6,788 KB | +106 KB | **+17 KB (395× less)** |
| `parse` `cursor` (valid) | 475.9 ns | 17.6 ns | 19.5 ns | 404.3 ns | **23.4 ns (20.4× faster)** |
| `safeParse` `cursor` (valid) | 469.3 ns | 15.4 ns | 16.0 ns | 402.7 ns | **20.0 ns (23.5× faster)** |
| `safeParse` `patch[3]` (valid) | 1,284.0 ns | 76.0 ns | 40.7 ns | 894.1 ns | **81.7 ns (15.7× faster)** |
| `safeParse` `cursor` (invalid) | 1,300.8 ns | 1,094.9 ns | 5,613.0 ns | 517.8 ns | **9.8 ns (133× faster)** |
| `stringify` `cursor` | 70.3 ns | 75.9 ns | 70.4 ns | 70.8 ns | **9.8 ns (7.2× faster)** |

<sub>Heap deltas via V8 CDP <code>Runtime.getHeapUsage</code> vs empty Worker; RSS via 16-isolate median boot.</sub>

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
| `@turboschema/zod` | Zod v4 frontend & optional `compileJson` / `compileStringify` helpers |
| `@turboschema/valibot` | Valibot v1 frontend & optional `compileJson` / `compileStringify` helpers |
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
