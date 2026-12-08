import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/worker.ts" with { type: "cf-worker" };

export default defineConfig(({ isPreview }) => ({
  worker: {
    name: isPreview ? "turboschema-site-preview" : "turboschema-site",
    compatibilityDate: "2026-11-15",
    entrypoint,
    domains: isPreview ? [] : ["turboschema.leostera.dev"],
    workersDev: false,
    assets: { runWorkerFirst: ["/llms.txt"] },
    env: { ASSETS: bindings.assets() },
  },
}));
