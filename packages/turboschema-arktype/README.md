# @turboschema/arktype

ArkType v3 frontend for `turboschema`.

- Auto mode compiles `Schema(x)` (including `instanceof type.errors`), `Schema.assert(x)`, and `Schema.allows(x)` ahead-of-time with zero `new Function` or `eval`.
- Optional `compile`, `compileJson`, and `compileStringify` helpers delegate to ArkType in dev/test and compile away `arktype` in production.
