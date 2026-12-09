# turboschema

A drop-in, bundle-time optimizing parser for Zod, Valibot, ArkType, Effect Schema, Yup, and TypeScript types.

- 1 line in your bundler config — zero changes to your schema or application code.
- Zero library in production — strips `zod`, `valibot`, `arktype`, `effect`, `yup`, and `typia` from your bundle with zero `eval` or `new Function` (safe for Cloudflare Workers / `workerd` CSP).
- Rich errors in dev/test, fail-fast errors in prod — keep native library diagnostics locally; ship minimal `{ path, message }` errors in production.

| Metric (12-schema Worker + DO app) | Zod v4 | Valibot 1.6 | ArkType v3 | Effect v3 | Yup v1.7 |
| --- | ---: | ---: | ---: | ---: | ---: |
| Minified bundle | 13× smaller<br>(451.8 → 36.1&nbsp;KB) | 2.4× larger<br>(14.9 → 35.2&nbsp;KB) | 11× smaller<br>(368.3 → 33.6&nbsp;KB) | 5.0× smaller<br>(182.6 → 36.5&nbsp;KB) | 1.2× smaller<br>(50.4 → 41.5&nbsp;KB) |
| Gzipped bundle | 13× smaller<br>(94.4 → 7.26&nbsp;KB) | 1.4× larger<br>(4.96 → 6.85&nbsp;KB) | 19× smaller<br>(123.5 → 6.39&nbsp;KB) | 8.4× smaller<br>(58.5 → 7.00&nbsp;KB) | 2.2× smaller<br>(16.0 → 7.25&nbsp;KB) |
| Uses `eval` / `new Function` | no → no | no → no | yes<sup>†</sup> → no | yes → no | no → no |
| Cold V8 heap Δ | 21× less<br>(2,303 → 107.5&nbsp;KB) | 2.4× less<br>(254.5 → 105.6&nbsp;KB) | 13× less<br>(1,444 → 114.6&nbsp;KB) | 19× less<br>(2,068 → 109.6&nbsp;KB) | 3.4× less<br>(480 → 140.3&nbsp;KB) |
| OS RSS Δ / isolate | 51× less<br>(7,259 → 142&nbsp;KB) | 2.5× less<br>(374 → 149&nbsp;KB) | 17× less<br>(5,685 → 343&nbsp;KB) | 39× less<br>(5,880 → 151&nbsp;KB) | 16× less<br>(3,002 → 193&nbsp;KB) |
| Cold boot Δ / isolate | 28× faster<br>(21.2 → 0.77&nbsp;ms) | 1.8× faster<br>(1.30 → 0.71&nbsp;ms) | 23× faster<br>(19.9 → 0.88&nbsp;ms) | 75× faster<br>(27.6 → 0.37&nbsp;ms) | 10× faster<br>(7.66 → 0.76&nbsp;ms) |
| `JSON.parse` + validate (16 mixed valid) | 2.8× faster<br>(2,227 → 798&nbsp;ns) | 2.1× faster<br>(1,468 → 688&nbsp;ns) | 2.0× faster<br>(1,578 → 786&nbsp;ns) | 5.8× faster<br>(5,055 → 870&nbsp;ns) | 12× faster<br>(10,981 → 922&nbsp;ns) |
| Validate only (16 mixed valid) | 9.1× faster<br>(1,699 → 186&nbsp;ns) | 5.4× faster<br>(926 → 172&nbsp;ns) | 4.7× faster<br>(977 → 210&nbsp;ns) | 20× faster<br>(4,108 → 211&nbsp;ns) | 44× faster<br>(9,480 → 216&nbsp;ns) |
| `JSON.parse` + reject (16 mixed invalid) | 5.1× faster<br>(3,137 → 613&nbsp;ns) | 2.5× faster<br>(1,457 → 591&nbsp;ns) | 1.7× faster<br>(1,110 → 641&nbsp;ns) | 2.1× faster<br>(9,225 → 4,379&nbsp;ns) | 27× faster<br>(22,633 → 827&nbsp;ns) |
| Validate reject (16 mixed invalid) | 11× faster<br>(2,625 → 241&nbsp;ns) | 8.2× faster<br>(977 → 120&nbsp;ns) | 4.0× faster<br>(579 → 145&nbsp;ns) | 2.2× faster<br>(7,905 → 3,574&nbsp;ns) | 116× faster<br>(18,243 → 157&nbsp;ns) |

<sub>Exact same 12-schema Worker + Durable Object TypeScript source before → after adding <code>turboschemaEsbuild()</code> in zero-code-change auto mode, measured in native Cloudflare <code>workerd</code> V8 across 16 mixed valid &amp; 16 mixed invalid payloads (<code>bun run bench:workerd</code>, raw provenance in <code>bench/results/workerd.json</code>). Heap deltas via V8 CDP <code>Runtime.getHeapUsage</code> vs empty Worker; OS RSS &amp; cold boot via 16-isolate median. Also compiles plain TypeScript types via Typia with zero <code>ts-patch</code> on the same 12 schemas (6.42&nbsp;KB gz, +103.8&nbsp;KB cold heap, +134&nbsp;KB RSS, 854&nbsp;ns JSON+validate / 196&nbsp;ns validate, zero <code>eval</code>). † ArkType's JIT uses <code>new Function()</code> and falls back to interpreted mode under <code>workerd</code> CSP; <code>turboschema</code> compiles it AOT with zero <code>eval</code>.</sub>

## 1-line setup

```bash
bun add -D @turboschema/vite
# also available: @turboschema/esbuild, @turboschema/bun, @turboschema/rollup
```

```ts
// vite.config.ts
import { defineConfig } from "vite";
import { turboschema } from "@turboschema/vite";

export default defineConfig({
  plugins: [turboschema()],
});
```

## What you write

Keep writing normal Zod, Valibot, ArkType, Effect Schema, Yup, or Typia — no wrapper imports required:

```ts
// Zod v4
import * as z from "zod";
const Message = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("join"), user: z.string().min(1).max(32) }),
  z.strictObject({ type: z.literal("cursor"), x: z.int32().min(0), y: z.int32().min(0) }),
]);
export const handle = (raw: unknown) => Message.safeParse(raw);
```

```ts
// Valibot v1
import * as v from "valibot";
const Message = v.variant("type", [
  v.strictObject({ type: v.literal("join"), user: v.pipe(v.string(), v.minLength(1), v.maxLength(32)) }),
  v.strictObject({ type: v.literal("cursor"), x: v.pipe(v.number(), v.safeInteger(), v.minValue(0)), y: v.pipe(v.number(), v.safeInteger(), v.minValue(0)) }),
]);
export const handle = (raw: unknown) => v.safeParse(Message, raw);
```

```ts
// ArkType v3 (zero `new Function` in production — runs natively under workerd CSP)
import { type } from "arktype";
const Message = type({ "+": "reject", type: "'join'", user: "1 <= string <= 32" })
  .or({ "+": "reject", type: "'cursor'", x: "0 <= number.integer", y: "0 <= number.integer" });
export const handle = (raw: unknown) => Message(raw);
```

```ts
// Effect Schema v3
import * as S from "effect/Schema";
const Message = S.Union(
  S.Struct({ type: S.Literal("join"), user: S.String.pipe(S.minLength(1), S.maxLength(32)) }),
  S.Struct({ type: S.Literal("cursor"), x: S.Int.pipe(S.greaterThanOrEqualTo(0)), y: S.Int.pipe(S.greaterThanOrEqualTo(0)) }),
);
export const handle = S.decodeUnknownSync(Message);
```

```ts
// Yup v1
import * as yup from "yup";
const User = yup.object({ name: yup.string().min(1).max(32).required(), age: yup.number().integer().min(0).required() }).strict(true).noUnknown(true);
export const handle = (raw: unknown) => User.validateSync(raw);
```

```ts
// Typia — zero ts-patch, zero tsconfig plugins, compiled straight from TypeScript types
import typia, { type tags } from "typia";
type Message =
  | { type: "join"; user: string & tags.MinLength<1> & tags.MaxLength<32> }
  | { type: "cursor"; x: number & tags.Type<"int32"> & tags.Minimum<0>; y: number & tags.Type<"int32"> & tags.Minimum<0> };
export const handle = typia.createValidateEquals<Message>();
```

## What ships in production

```js
// schema library is gone (~400 B tree-shakeable runtime)
function parse(v) {
  if (typeof v !== "object" || v === null) return _fail("expected object");
  switch (v.type) {
    case "join":   /* inlined checks, zero-copy return */
    case "cursor": /* inlined checks, zero-copy return */
    default:       return _prop(".type");
  }
}
```

## Optional helpers: JSON parsing & fast stringify

If you also want AOT `JSON.parse + validate` or specialized `JSON.stringify` (~7× faster on small payloads):

```ts
import * as z from "zod";
import { compileJson, compileStringify } from "@turboschema/zod"; // also @turboschema/{valibot,arktype,effect,yup}

const Event = z.strictObject({ id: z.uuid(), count: z.int32().min(0) });

export const parseEventJson = compileJson(Event);
export const stringifyEvent = compileStringify(Event);
```

## Tradeoffs

- Fail-fast errors in production — returns the first failing path and reason (`{ path, message }`) instead of collecting every issue. Dev and tests keep full native errors.
- Closures fall back safely — schemas with `.refine()`, non-identity `.transform()`, `z.custom()`, `v.check()`, `.narrow()`, `Schema.filter()`, `.test()`, or dynamic defaults fall back to the native library in auto mode (or fail the build with `onUnsupported: "error"`). Identity branding transforms `(v) => v` and `.brand()` compile cleanly.
- Static schemas only — schemas must be statically evaluable at build time.
- No runtime reflection — run OpenAPI / JSON Schema generation against the original schema at build time.

## Packages

| Package | Role |
| --- | --- |
| `@turboschema/vite` | Drop-in Vite plugin (`apply: "build"` by default; batteries included for all 6 libraries) |
| `@turboschema/esbuild` | Drop-in esbuild plugin (batteries included for all 6 libraries) |
| `@turboschema/bun` | Drop-in `Bun.build` plugin (batteries included for all 6 libraries) |
| `@turboschema/rollup` | Drop-in Rollup / Rolldown plugin (batteries included for all 6 libraries) |
| `@turboschema/zod` | Zod v4 frontend & optional `compileJson` / `compileStringify` helpers |
| `@turboschema/valibot` | Valibot v1 frontend & optional `compileJson` / `compileStringify` helpers |
| `@turboschema/arktype` | ArkType v3 frontend & optional `compileJson` / `compileStringify` helpers |
| `@turboschema/effect` | Effect Schema v3 frontend & optional `compileJson` / `compileStringify` helpers |
| `@turboschema/yup` | Yup v1 frontend & optional `compileJson` / `compileStringify` helpers |
| `@turboschema/typia` | Zero-`ts-patch` TypeScript-type & `typia.tags.*` compiler |
| `@turboschema/{ir,codegen,runtime,transform}` | Shared compiler internals (zero dep on any schema library) |

## Development

```bash
bun install
bun run check          # TypeScript typecheck
bun run lint           # semguard architectural rules
spock test specs/      # formal model checks
bun test               # unit, oracle, AST fuzzer, auto-mode & bundler E2E tests
bun run bench:workerd  # native workerd benchmark across all 6 frontends
```
