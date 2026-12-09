# @turboschema/bun

Drop-in `Bun.build` plugin for `turboschema`. Batteries included for Zod v4, Valibot v1, ArkType v3, Effect Schema v3, Yup v1, and Typia.

```bash
bun add -D @turboschema/bun
```

```ts
import { turboschemaBun } from "@turboschema/bun";

await Bun.build({
  entrypoints: ["src/index.ts"],
  plugins: [turboschemaBun()],
});
```
