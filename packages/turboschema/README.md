# turboschema

All-in-one package for `turboschema` — a drop-in, bundle-time optimizing compiler for Zod v4, Valibot v1, ArkType v3, Effect Schema v3, Yup v1, and TypeScript types (Typia).

## Install

```bash
bun add -D turboschema
```

## Subpath exports

- `turboschema/vite` — Vite plugin (`apply: "build"` by default)
- `turboschema/esbuild` — esbuild plugin
- `turboschema/bun` — `Bun.build` plugin
- `turboschema/rollup` — Rollup / Rolldown plugin
- `turboschema/runtime` — zero-dependency production runtime helpers
- `turboschema/{zod,valibot,arktype,effect,yup,typia}` — optional explicit `compile`, `compileJson`, and `compileStringify` helpers
- `turboschema` CLI — `turboschema build <entry> -o <out>` for plain Wrangler builds

See the root [README](../../README.md) for full documentation.
