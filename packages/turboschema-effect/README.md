# @turboschema/effect

Effect Schema (v3) frontend for `turboschema`.

- Auto mode compiles `Schema.decodeUnknownSync(S)`, `Schema.decodeSync(S)`, `Schema.is(S)`, and `Schema.asserts(S)` ahead-of-time with zero `eval`.
- Optional `compile`, `compileJson`, and `compileStringify` helpers delegate to `effect/Schema` in dev/test and compile away `effect` in production.
