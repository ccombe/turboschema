# @turboschema/codegen

Optimizing, zero-`eval`, zero-`new Function` JavaScript code generator for `@turboschema/ir`.

Emits:
- Fail-fast sentinel-unwinding parsers (`emitParseModule`) with inlined leaf checks, O(1) discriminated-union `switch` dispatch, and zero-copy strict object fast paths.
- Specialized JSON stringifiers (`emitStringifyModule`) matching `JSON.stringify` semantics.

Zero dependency on any schema library, bundler, or TypeScript compiler.
