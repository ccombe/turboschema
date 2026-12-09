# @turboschema/esbuild

Drop-in esbuild plugin for `turboschema`. Batteries included for Zod v4, Valibot v1, ArkType v3, Effect Schema v3, Yup v1, and Typia.

```bash
bun add -D @turboschema/esbuild
```

```ts
import * as esbuild from "esbuild";
import { turboschemaEsbuild } from "@turboschema/esbuild";

await esbuild.build({
  entryPoints: ["src/index.ts"],
  bundle: true,
  plugins: [turboschemaEsbuild()],
});
```
