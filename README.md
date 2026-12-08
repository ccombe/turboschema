# turboschema

A drop-in, bundle-time optimizing parser for Zod, Valibot, ArkType, Effect Schema, Yup, and TypeScript types.

- 1 line in your bundler config — zero changes to your schema or application code.
- Zero library in production — strips `zod`, `valibot`, `arktype`, `effect`, `yup`, and `typia` from your bundle with zero `eval` or `new Function` (safe for Cloudflare Workers / `workerd` CSP).
- Rich errors in dev/test, fail-fast errors in prod — keep native library diagnostics locally; ship minimal `{ path, message }` errors in production.

| Metric | Zod v4 | Valibot 1.6 | ArkType v3 | Effect v3 | Yup v1.7<sup>†</sup> |
| --- | ---: | ---: | ---: | ---: | ---: |
| Minified bundle | 65× smaller<br>(444.7 → 6.8&nbsp;KB) | 1.3× smaller<br>(8.6 → 6.7&nbsp;KB) | 52× smaller<br>(361.4 → 7.0&nbsp;KB) | 30× smaller<br>(175.9 → 5.9&nbsp;KB) | 10× smaller<br>(42.3 → 4.2&nbsp;KB) |
| Gzipped bundle | 41× smaller<br>(92.4 → 2.2&nbsp;KB) | 1.3× smaller<br>(2.86 → 2.15&nbsp;KB) | 55× smaller<br>(121.5 → 2.2&nbsp;KB) | 31× smaller<br>(56.3 → 1.8&nbsp;KB) | 8.8× smaller<br>(13.6 → 1.56&nbsp;KB) |
| Uses `eval` / `new Function` | no → no | no → no | yes<sup>‡</sup> → no | yes → no | no → no |
| Cold V8 heap Δ | 108× less<br>(1,786 → 16.5&nbsp;KB) | 5.5× less<br>(88.8 → 16.1&nbsp;KB) | 92× less<br>(1,534 → 16.7&nbsp;KB) | 104× less<br>(1,462 → 14.1&nbsp;KB) | 25× less<br>(325 → 13.0&nbsp;KB) |
| Post-50k heap Δ | 31× less<br>(1,962 → 63.3&nbsp;KB) | 24× less<br>(773 → 32.5&nbsp;KB) | >100× less<br>(2,734 → <1&nbsp;KB) | 5.6× less<br>(2,073 → 372&nbsp;KB) | 5.8× less<br>(3,702 → 642&nbsp;KB) |
| OS RSS Δ / isolate | 558× less<br>(6,698 → 12&nbsp;KB) | 1.8× less<br>(107 → 61&nbsp;KB) | 561× less<br>(4,488 → 8&nbsp;KB) | 576× less<br>(4,605 → 8&nbsp;KB) | 72× less<br>(503 → 7&nbsp;KB) |
| `parse` `cursor` (valid) | 20× faster<br>(473.3 → 23.6&nbsp;ns) | 17× faster<br>(407.9 → 23.5&nbsp;ns) | 10× faster<br>(290.8 → 29.0&nbsp;ns) | 69× faster<br>(698.8 → 10.1&nbsp;ns) | — |
| `safeParse` `cursor` (valid) | 24× faster<br>(475.6 → 19.9&nbsp;ns) | 20× faster<br>(403.7 → 20.7&nbsp;ns) | 11× faster<br>(291.1 → 27.1&nbsp;ns) | 67× faster<br>(687.8 → 10.3&nbsp;ns) | — |
| `safeParse` `patch[3]` (valid) | 16× faster<br>(1,316 → 79.9&nbsp;ns) | 11× faster<br>(882.5 → 77.5&nbsp;ns) | 5.7× faster<br>(1,001 → 174.1&nbsp;ns) | 38× faster<br>(1,939 → 51.5&nbsp;ns) | 202× faster<br>(12,826 → 63.6&nbsp;ns) |
| `safeParse` invalid | 134× faster<br>(1,291 → 9.6&nbsp;ns) | 54× faster<br>(517.5 → 9.5&nbsp;ns) | 17× faster<br>(156.5 → 9.4&nbsp;ns) | 252× faster<br>(3,125 → 12.4&nbsp;ns) | 1,044× faster<br>(12,739 → 12.2&nbsp;ns) |
| `stringify` `cursor` | 7.4× faster<br>(71.2 → 9.6&nbsp;ns) | 7.3× faster<br>(70.4 → 9.7&nbsp;ns) | 7.4× faster<br>(68.4 → 9.3&nbsp;ns) | 7.4× faster<br>(71.4 → 9.7&nbsp;ns) | — |

<sub>Before → after adding <code>turboschema()</code>, measured in native Cloudflare <code>workerd</code> V8 on a 3-variant WebSocket union (<code>bun run bench:workerd</code>). Heap deltas via V8 CDP <code>Runtime.getHeapUsage</code> vs empty Worker; RSS via 16-isolate median boot. Also compiles plain TypeScript types via Typia with zero <code>ts-patch</code> (2.44&nbsp;KB gz, +16.1&nbsp;KB cold heap, 21.6&nbsp;ns validate, zero <code>eval</code>). † Yup v1 has no discriminated union; measured on the nested strict <code>patch[3]</code> object (<code>isValidSync</code>). ‡ ArkType's JIT uses <code>new Function()</code> and falls back to interpreted mode under <code>workerd</code> CSP; <code>turboschema</code> compiles it AOT with zero <code>eval</code>.</sub>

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
import { compileJson, compileStringify } from "turboschema/zod"; // also valibot, arktype, effect, yup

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
| `turboschema` | All-in-one install (`turboschema/{vite,esbuild,bun,rollup,runtime,zod,valibot,arktype,effect,yup,typia}` + CLI) |
| `@turboschema/vite` | Vite plugin (`apply: "build"` by default) |
| `@turboschema/esbuild` | esbuild plugin |
| `@turboschema/bun` | `Bun.build` plugin |
| `@turboschema/rollup` | Rollup / Rolldown plugin |
| `@turboschema/cli` | `turboschema build` CLI for plain Wrangler builds |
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
