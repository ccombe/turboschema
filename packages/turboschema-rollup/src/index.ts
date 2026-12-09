/**
 * Rollup / Rolldown plugin for turboschema (zod-opt, valibot-opt, custom frontends).
 */

import { transformSource, type TurboSchemaTransformOptions } from "@turboschema/transform";

export interface TurboSchemaRollupOptions extends TurboSchemaTransformOptions {
  /** File extensions to transform (default: /\.[cm]?[jt]sx?$/). */
  readonly include?: RegExp;
}

export type ZodOptRollupOptions = TurboSchemaRollupOptions;

export interface RollupCompatiblePlugin {
  readonly name: string;
  readonly enforce: "pre";
  resolveId(id: string): string | null;
  load(id: string): string | null;
  transform(code: string, id: string): Promise<{ code: string; map: null } | null>;
}

const VIRTUAL_PREFIX = "virtual:turboschema/";
const RESOLVED_PREFIX = "\0" + VIRTUAL_PREFIX;

export function turboschemaRollup(options: TurboSchemaRollupOptions = {}): RollupCompatiblePlugin {
  const include = options.include ?? /\.[cm]?[jt]sx?$/;
  const virtualModules = new Map<string, string>();

  return {
    name: "turboschema",
    enforce: "pre",

    resolveId(id: string): string | null {
      if (id.startsWith(VIRTUAL_PREFIX)) {
        return "\0" + id;
      }
      return null;
    },

    load(id: string): string | null {
      if (id.startsWith(RESOLVED_PREFIX)) {
        return virtualModules.get(id.slice(1)) ?? null;
      }
      return null;
    },

    async transform(code: string, id: string): Promise<{ code: string; map: null } | null> {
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

export const turboschema = turboschemaRollup;
export const zodOptRollup = turboschemaRollup;
export default turboschemaRollup;
