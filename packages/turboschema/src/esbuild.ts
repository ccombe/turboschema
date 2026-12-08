import type { Plugin } from "esbuild";
import {
  turboschemaEsbuild as baseTurboschemaEsbuild,
  type TurboSchemaEsbuildOptions,
} from "@turboschema/esbuild";

export type { TurboSchemaEsbuildOptions };

export function turboschema(options: TurboSchemaEsbuildOptions = {}): Plugin {
  return baseTurboschemaEsbuild({
    runtimeSpecifier: "turboschema/runtime",
    ...options,
  });
}

export const turboschemaEsbuild = turboschema;
export default turboschema;
