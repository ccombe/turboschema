# @turboschema/valibot

Valibot v1 frontend for `turboschema`.

- Auto mode compiles `v.parse(Schema, x)`, `v.safeParse(Schema, x)`, and `v.is(Schema, x)` with zero app-code changes.
- Optional `compile`, `compileJson`, and `compileStringify` helpers delegate to Valibot v1 in dev/test and compile away `valibot` in production.
