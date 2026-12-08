/**
 * Native Bun.build plugin for zod-opt.
 */

import { readFile } from "node:fs/promises";
import type { BunPlugin, Loader } from "bun";
import { transformSource, type ZodOptTransformOptions } from "@zod-opt/transform";

export interface ZodOptBunOptions extends ZodOptTransformOptions {
  /** File filter regex (default: /\.[cm]?[jt]sx?$/). */
  readonly filter?: RegExp;
}

const VIRTUAL_PREFIX = "virtual:zod-opt/";
const VIRTUAL_NS = "zod-opt-virtual";

function loaderForPath(filePath: string): Loader {
  if (filePath.endsWith(".tsx")) return "tsx";
  if (filePath.endsWith(".jsx")) return "jsx";
  if (filePath.endsWith(".ts") || filePath.endsWith(".mts") || filePath.endsWith(".cts")) {
    return "ts";
  }
  return "js";
}

export function zodOptBun(options: ZodOptBunOptions = {}): BunPlugin {
  const filter = options.filter ?? /\.[cm]?[jt]sx?$/;
  const virtualModules = new Map<string, string>();

  return {
    name: "zod-opt",
    setup(build) {
      build.onResolve({ filter: /^virtual:zod-opt\// }, (args) => ({
        path: args.path,
        namespace: VIRTUAL_NS,
      }));

      build.onLoad({ filter: /.*/, namespace: VIRTUAL_NS }, (args) => {
        const contents = virtualModules.get(args.path);
        if (contents === undefined) {
          throw new Error(`[zod-opt] missing virtual module ${args.path}`);
        }
        return { contents, loader: "js" };
      });

      build.onLoad({ filter }, async (args) => {
        if (args.path.includes("node_modules")) return undefined;
        const source = await readFile(args.path, "utf8");
        const result = await transformSource(source, args.path, {
          ...options,
          virtualPrefix: VIRTUAL_PREFIX,
        });
        if (!result) return undefined;

        for (const mod of result.virtualModules) {
          virtualModules.set(mod.id, mod.code);
        }

        return {
          contents: result.code,
          loader: loaderForPath(args.path),
        };
      });
    },
  };
}

export default zodOptBun;
