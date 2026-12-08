# turboschema

A drop-in, bundle-time optimizing parser for Zod, Valibot, ArkType, Effect Schema, Yup, and TypeScript types.

- 1 line in your bundler config — zero changes to your schema or application code.
- Zero library in production — strips `zod`, `valibot`, `arktype`, `effect`, `yup`, and `typia` from your bundle with zero `eval` or `new Function` (safe for Cloudflare Workers / `workerd` CSP).
- Rich errors in dev/test, fail-fast errors in prod — keep native library diagnostics locally; ship minimal `{ path, message }` errors in production.

| Metric | Zod v4 | Valibot 1.6 | ArkType v3 | Effect v3 | Yup v1.7<sup>†</sup> |
| --- | ---: | ---: | ---: | ---: | ---: |
| Minified bundle | 65× smaller<br>(444.7 → 6.8&nbsp;KB) | 1.2× smaller<br>(8.6 → 7.1&nbsp;KB) | 45× smaller<br>(361.4 → 8.0&nbsp;KB) | 30× smaller<br>(175.9 → 5.9&nbsp;KB) | 8.2× smaller<br>(42.3 → 5.1&nbsp;KB) |
| Gzipped bundle | 41× smaller<br>(92.4 → 2.24&nbsp;KB) | 1.3× smaller<br>(2.86 → 2.18&nbsp;KB) | 58× smaller<br>(121.5 → 2.10&nbsp;KB) | 31× smaller<br>(56.3 → 1.82&nbsp;KB) | 8.0× smaller<br>(13.6 → 1.70&nbsp;KB) |
| Uses `eval` / `new Function` | no → no | no → no | yes<sup>‡</sup> → no | yes → no | no → no |
| Cold V8 heap Δ | 108× less<br>(1,786 → 16.5&nbsp;KB) | 5.5× less<br>(88.8 → 16.1&nbsp;KB) | 88× less<br>(1,534 → 17.5&nbsp;KB) | 104× less<br>(1,462 → 14.1&nbsp;KB) | 22× less<br>(325 → 14.9&nbsp;KB) |
| Post-50k heap Δ | 43× less<br>(1,962 → 45.4&nbsp;KB) | 4.2× less<br>(760 → 181&nbsp;KB) | 34× less<br>(2,801 → 83.0&nbsp;KB) | 4.6× less<br>(2,335 → 505&nbsp;KB) | 5.9× less<br>(3,661 → 625&nbsp;KB) |
| OS RSS Δ / isolate | 562× less<br>(6,749 → 12&nbsp;KB) | 8.5× less<br>(111 → 13&nbsp;KB) | 135× less<br>(4,457 → 33&nbsp;KB) | 385× less<br>(4,621 → 12&nbsp;KB) | 94× less<br>(566 → 6&nbsp;KB) |
| `parse` `cursor` (valid) | 20× faster<br>(479.3 → 23.8&nbsp;ns) | 17× faster<br>(407.6 → 24.0&nbsp;ns) | 17× faster<br>(296.9 → 17.4&nbsp;ns) | 63× faster<br>(704.2 → 11.2&nbsp;ns) | — |
| `safeParse` `cursor` (valid) | 24× faster<br>(477.4 → 20.1&nbsp;ns) | 20× faster<br>(406.9 → 20.7&nbsp;ns) | 18× faster<br>(293.2 → 16.2&nbsp;ns) | 67× faster<br>(687.3 → 10.3&nbsp;ns) | — |
| `safeParse` `patch[3]` (valid) | 17× faster<br>(1,335 → 79.3&nbsp;ns) | 11× faster<br>(897.7 → 79.4&nbsp;ns) | 8.9× faster<br>(1,011 → 114.0&nbsp;ns) | 40× faster<br>(1,977 → 49.6&nbsp;ns) | 84× faster<br>(13,120 → 156.8&nbsp;ns) |
| `safeParse` invalid | 135× faster<br>(1,327 → 9.8&nbsp;ns) | 56× faster<br>(522.6 → 9.3&nbsp;ns) | 17× faster<br>(163.7 → 9.7&nbsp;ns) | 248× faster<br>(3,155 → 12.7&nbsp;ns) | 484× faster<br>(13,095 → 27.0&nbsp;ns) |
| `stringify` `cursor` | 7.7× faster<br>(74.2 → 9.7&nbsp;ns) | 6.8× faster<br>(71.9 → 10.6&nbsp;ns) | 0.9×<br>(69.8 → 79.9&nbsp;ns) | 7.5× faster<br>(74.7 → 9.9&nbsp;ns) | — |

<sub>Before → after adding <code>turboschema()</code>, measured in native Cloudflare <code>workerd</code> V8 on a 3-variant WebSocket union (<code>bun run bench:workerd</code>). Heap deltas via V8 CDP <code>Runtime.getHeapUsage</code> vs empty Worker; RSS via 16-isolate median boot. Also compiles plain TypeScript types via Typia with zero <code>ts-patch</code> (2.25&nbsp;KB gz, +16.1&nbsp;KB cold heap, 14.7&nbsp;ns validate, zero <code>eval</code>). † Yup v1 has no discriminated union; measured on the nested strict <code>patch[3]</code> object (<code>isValidSync</code>). ‡ ArkType's JIT uses <code>new Function()</code> and falls back to interpreted mode under <code>workerd</code> CSP; <code>turboschema</code> compiles it AOT with zero <code>eval</code>.</sub>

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
