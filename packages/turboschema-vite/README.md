# @turboschema/vite

Drop-in Vite plugin for `turboschema` (compatible with Vite 6/7/8 and `@cloudflare/vite-plugin`). Batteries included for Zod v4, Valibot v1, ArkType v3, Effect Schema v3, Yup v1, and Typia.

```bash
bun add -D @turboschema/vite
```

```ts
import { defineConfig } from "vite";
import { turboschema } from "@turboschema/vite";

export default defineConfig({
  plugins: [turboschema()],
});
```

Activates during `vite build` by default so dev and tests keep full native library diagnostics.
