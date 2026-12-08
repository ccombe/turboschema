# @turboschema/esbuild

esbuild plugin for `turboschema` AOT schema compilation.

```ts
import * as esbuild from "esbuild";
import { turboschemaEsbuild } from "turboschema/esbuild";

await esbuild.build({
  entryPoints: ["src/index.ts"],
  bundle: true,
  plugins: [turboschemaEsbuild()],
});
```
