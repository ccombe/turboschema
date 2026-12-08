# @turboschema/yup

Yup v1 frontend for `turboschema`.

- Auto mode compiles `Schema.validateSync(x)`, `Schema.isValidSync(x)`, and `Schema.cast(x)` with zero app-code changes.
- Optional `compile`, `compileJson`, and `compileStringify` helpers delegate to Yup in dev/test and compile away `yup` in production.
