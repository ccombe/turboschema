/**
 * Vite plugin for turboschema (compatible with @cloudflare/vite-plugin and Vite 6/7/8).
 *
 * Works with zod-opt, valibot-opt, and any custom @turboschema/transform SchemaFrontend.
 * By default, only activates during production builds (apply: "build"), so
 * development and tests continue using the original runtime schema library.
 */

import type { Plugin } from "vite";
import { transformSource, type TurboSchemaTransformOptions } from "@turboschema/transform";

export interface TurboSchemaViteOptions extends TurboSchemaTransformOptions {
  /** Also compile schemas during `vite dev` (default: false — dev stays on runtime library). */
  readonly dev?: boolean;
  /** File extensions to transform (default: /\.[cm]?[jt]sx?$/). */
  readonly include?: RegExp;
}

export type ZodOptViteOptions = TurboSchemaViteOptions;

const VIRTUAL_PREFIX = "virtual:turboschema/";
const RESOLVED_PREFIX = "\0" + VIRTUAL_PREFIX;

export function turboschema(options: TurboSchemaViteOptions = {}): Plugin {
  const include = options.include ?? /\.[cm]?[jt]sx?$/;
  const virtualModules = new Map<string, string>();

  return {
    name: "turboschema",
    enforce: "pre",
    ...(options.dev ? {} : { apply: "build" as const }),

    resolveId(id) {
      if (id.startsWith(VIRTUAL_PREFIX)) {
        return "\0" + id;
      }
      return null;
    },

    load(id) {
      if (id.startsWith(RESOLVED_PREFIX)) {
        const key = id.slice(1);
        return virtualModules.get(key) ?? null;
      }
      return null;
    },

    async transform(code, id) {
      const qIdx = id.indexOf("?");
      const cleanId = qIdx === -1 ? id : id.slice(0, qIdx);
      if (!include.test(cleanId)) return null;
      if (cleanId.includes("node_modules")) return null;

      const result = await transformSource(code, cleanId, {
        ...options,
        virtualPrefix: VIRTUAL_PREFIX,
      });
      if (!result) return null;

      for (const mod of result.virtualModules) {
        virtualModules.set(mod.id, mod.code);
      }

      return { code: result.code, map: null };
    },
  };
}

export const turboschemaVite = turboschema;
export const zodOpt = turboschema;
export default turboschema;
