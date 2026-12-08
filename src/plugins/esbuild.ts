/**
 * esbuild plugin for zod-do (for standalone esbuild or custom Wrangler build pipelines).
 */

import { readFile } from "node:fs/promises";
import type { Loader, Plugin } from "esbuild";
import { transformSource, type ZodDoTransformOptions } from "./transform.ts";

export interface ZodDoEsbuildOptions extends ZodDoTransformOptions {
  /** File filter regex (default: /\.[cm]?[jt]sx?$/). */
  readonly filter?: RegExp;
}

const VIRTUAL_PREFIX = "virtual:zod-do/";
const VIRTUAL_NS = "zod-do-virtual";

function loaderForPath(filePath: string): Loader {
  if (filePath.endsWith(".tsx")) return "tsx";
  if (filePath.endsWith(".jsx")) return "jsx";
  if (filePath.endsWith(".ts") || filePath.endsWith(".mts") || filePath.endsWith(".cts")) {
    return "ts";
  }
  return "js";
}

export function zodDoEsbuild(options: ZodDoEsbuildOptions = {}): Plugin {
  const filter = options.filter ?? /\.[cm]?[jt]sx?$/;
  const virtualModules = new Map<string, string>();
  const resolveDirs = new Map<string, string>();

  return {
    name: "zod-do",
    setup(build) {
      build.onResolve({ filter: /^virtual:zod-do\// }, (args) => {
        resolveDirs.set(args.path, args.resolveDir);
        return { path: args.path, namespace: VIRTUAL_NS };
      });

      build.onLoad({ filter: /.*/, namespace: VIRTUAL_NS }, (args) => {
        const contents = virtualModules.get(args.path);
        if (contents === undefined) {
          return { errors: [{ text: `[zod-do] missing virtual module ${args.path}` }] };
        }
        return {
          contents,
          loader: "js",
          resolveDir: resolveDirs.get(args.path) ?? process.cwd(),
        };
      });

      build.onLoad({ filter }, async (args) => {
        if (args.path.includes("node_modules")) return null;
        const source = await readFile(args.path, "utf8");
        const result = await transformSource(source, args.path, {
          ...options,
          virtualPrefix: VIRTUAL_PREFIX,
        });
        if (!result) return null;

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

export default zodDoEsbuild;
