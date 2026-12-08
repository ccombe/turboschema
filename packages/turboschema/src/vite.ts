import type { Plugin } from "vite";
import {
  turboschema as baseTurboschema,
  type TurboSchemaViteOptions,
} from "@turboschema/vite";

export type { TurboSchemaViteOptions };

export function turboschema(options: TurboSchemaViteOptions = {}): Plugin {
  return baseTurboschema({
    runtimeSpecifier: "turboschema/runtime",
    ...options,
  });
}

export default turboschema;
