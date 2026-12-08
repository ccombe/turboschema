# @turboschema/vite

Vite plugin for `turboschema` (`apply: "build"` by default so dev/test keep native schema errors).

```ts
import { defineConfig } from "vite";
import { turboschema } from "turboschema/vite";

export default defineConfig({
  plugins: [turboschema()],
});
```
