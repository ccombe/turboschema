# turboschema

**A drop-in, bundle-time optimizing parser for Zod, Valibot, and more.**

- **1 line in your bundler config** — compiles schemas at build time into plain, zero-library JS (zero `zod`, zero `valibot`, zero `eval`, zero `new Function`).
- **Make your existing schemas fly** — **51× smaller** Zod v4 bundles (`92 KB → 1.8 KB`), **137× less** isolate heap (`1.8 MB → 13 KB`), **29× faster** parsing, and **<1 ms** cold starts (and **25× faster** parsing / **7× less** heap on Valibot 1.6).
- **Rich errors in dev/test, minimal fail-fast errors in prod** — keep your existing Zod / Valibot diagnostics while developing and testing; ship tiny fail-fast `{ ok: false, path, message }` checks in production.

---

## 1-line bundler setup

```ts
// vite.config.ts — also works with esbuild, Bun.build, Rollup, and CLI
import { defineConfig } from "vite";
import { turboschema } from "@turboschema/vite";

export default defineConfig({
  plugins: [turboschema()],
});
```

---

## What you write

```ts
import * as z from "zod";
import { compile } from "zod-opt"; // or "valibot-opt"

const Message = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("join"), user: z.string().min(1).max(32) }),
  z.strictObject({ type: z.literal("cursor"), x: z.int32().min(0), y: z.int32().min(0) }),
]);

export const parseMessage = compile(Message);
```

## What ships in production

```js
// zod is completely gone (~400 B tree-shakeable runtime)
function parse(v) {
  if (typeof v !== "object" || v === null) return _fail("expected object");
  switch (v.type) {
    case "join":   /* inlined checks, zero-copy return */
    case "cursor": /* inlined checks, zero-copy return */
    default:       return _prop(".type");
  }
}
```

---

## Benchmarks (`workerd` V8)

Native Cloudflare `workerd`, 3-variant WebSocket union (`bun run bench:workerd`):

| Library | Bundle (gz) | Cold heap Δ | Startup Δ | `safeParse` (ok / err) | `stringify` |
| --- | ---: | ---: | ---: | ---: | ---: |
| **Zod v4 + turboschema** | **1.8 KB** | **+13 KB** | **+0.4 ms** | **29 / 115 ns** | **26 ns** |
| Valibot 1.6 | 2.8 KB | +89 KB | ~0 ms | 724 / 1,493 ns | 229 ns |
| Zod v4 | 92.4 KB | +1,786 KB | +29.5 ms | 832 / 2,164 ns | 133 ns |
| Zod `z.compile` | 92.4 KB | +2,089 KB | +28.1 ms | 34 / 1,942 ns | 114 ns |
| `zod-aot` | 94.7 KB | +1,802 KB | +21.7 ms | 28 / 9,960 ns | 120 ns |

<sub>Heap deltas via V8 CDP <code>Runtime.getHeapUsage</code> vs empty Worker; startup via 16-isolate median cold boot.</sub>

---

## Usage

**Zod v4 (`zod-opt`):**

```ts
import * as z from "zod";
import { compile, compileJson, compileStringify } from "zod-opt";

const Event = z.strictObject({ id: z.uuid(), count: z.int32().min(0) });

export const parseEvent = compile(Event);          // { parse, safeParse, is }
export const parseEventJson = compileJson(Event);  // JSON.parse + validate
export const stringifyEvent = compileStringify(Event);
```

**Valibot v1 (`valibot-opt`):**

```ts
import * as v from "valibot";
import { compile, compileJson, compileStringify } from "valibot-opt";

const Event = v.strictObject({
  id: v.pipe(v.string(), v.uuid()),
  count: v.pipe(v.number(), v.safeInteger(), v.minValue(0)),
});

export const parseEvent = compile(Event);
export const parseEventJson = compileJson(Event);
export const stringifyEvent = compileStringify(Event);
```

---

## Tradeoffs

- **Fail-fast errors in prod** — returns the first failing path and reason (`{ ok: false, path: "$.count", message: "..." }`) instead of collecting every issue. Dev/tests keep full Zod/Valibot errors.
- **No arbitrary closures** — `.refine()`, non-identity `.transform()`, `z.custom()`, `v.check()`, and dynamic defaults fail loudly at build time (`TurboSchemaCompileError`) so checks are never silently skipped. Identity branding transforms `(v) => v` and `.brand()` compile cleanly.
- **Static schemas only** — schemas must be evaluable at build time.
- **No runtime reflection** — run OpenAPI / JSON Schema generation against the original schema at build time.

---

## Packages

| Package | Role |
| --- | --- |
| `zod-opt` | Zod v4 frontend (`compile`, `compileJson`, `compileStringify`) |
| `valibot-opt` | Valibot v1 frontend (`compile`, `compileJson`, `compileStringify`) |
| `@turboschema/vite` | Vite plugin (`apply: "build"` by default) |
| `@turboschema/esbuild` | esbuild plugin |
| `@turboschema/bun` | `Bun.build` plugin |
| `@turboschema/rollup` | Rollup / Rolldown plugin |
| `@turboschema/cli` | `turboschema build` CLI for plain Wrangler builds |
| `@turboschema/{ir,codegen,runtime,transform}` | Shared compiler internals (zero dep on Zod or Valibot) |

---

## Development

```bash
bun install
bun run check          # TypeScript typecheck
bun run lint           # semguard architectural rules
spock test specs/      # formal model checks
bun test               # unit, oracle, AST fuzzer & bundler E2E tests
bun run bench:workerd  # native workerd benchmark
```
