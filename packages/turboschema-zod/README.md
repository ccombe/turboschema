# @turboschema/zod

Zod v4 frontend for `turboschema`.

- Auto mode compiles `Schema.parse(x)` and `Schema.safeParse(x)` with zero app-code changes.
- Optional `compile`, `compileJson`, and `compileStringify` helpers delegate to Zod v4 in dev/test and compile away `zod` in production.
