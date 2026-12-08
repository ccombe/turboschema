# @turboschema/bun

`Bun.build` plugin for `turboschema` AOT schema compilation.

```ts
import { turboschemaBun } from "turboschema/bun";

await Bun.build({
  entrypoints: ["src/index.ts"],
  plugins: [turboschemaBun()],
});
```
