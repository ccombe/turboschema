# @turboschema/runtime

Zero-dependency, tree-shakeable (~400 B) production runtime imported by compiled `turboschema` validators.

Contains lightweight error classes (`TurboSchemaError`, `ArkTypeErrors`, `TypiaOptError`), exact decimal/regex/format helpers, and string escaping utilities. Marked `sideEffects: false` so unused helpers are completely tree-shaken.
