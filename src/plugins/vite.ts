/**
 * Vite plugin for zod-do (compatible with @cloudflare/vite-plugin and Vite 6/7/8).
 *
 * By default, only activates during production builds (apply: "build"), so
 * development and tests continue using runtime Zod v4 with full ZodError messages.
 */

import type { Plugin } from "vite";
import { transformSource, type ZodDoTransformOptions } from "./transform.ts";

export interface ZodDoViteOptions extends ZodDoTransformOptions {
  /** Also compile schemas during `vite dev` (default: false — dev stays on Zod v4). */
  readonly dev?: boolean;
  /** File extensions to transform (default: /\.[cm]?[jt]sx?$/). */
  readonly include?: RegExp;
}

const VIRTUAL_PREFIX = "virtual:zod-do/";
const RESOLVED_PREFIX = "\0" + VIRTUAL_PREFIX;

export function zodDo(options: ZodDoViteOptions = {}): Plugin {
  const include = options.include ?? /\.[cm]?[jt]sx?$/;
  const virtualModules = new Map<string, string>();

  return {
    name: "zod-do",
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
      const cleanId = id.split("?")[0]!;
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

export default zodDo;
