/**
 * CLI for turboschema — zero-Vite production compiler for plain Wrangler [build] pipelines.
 *
 * Usage:
 *   turboschema build <entry> --outfile <out.mjs> [--minify] [--external cloudflare:workers]
 */

import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import * as esbuild from "esbuild";
import { turboschemaEsbuild } from "@turboschema/esbuild";

export interface BuildCliOptions {
  readonly entry: string;
  readonly outfile: string;
  readonly minify?: boolean;
  readonly externals?: ReadonlyArray<string>;
  readonly runtimeSpecifier?: string;
  readonly alias?: Record<string, string>;
}

export async function runBuild(opts: BuildCliOptions): Promise<{ bytes: number; outfile: string }> {
  const entry = resolve(opts.entry);
  const outfile = resolve(opts.outfile);
  const externals = opts.externals ? [...opts.externals] : ["cloudflare:workers"];

  const result = await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    minify: Boolean(opts.minify),
    format: "esm",
    platform: "neutral",
    mainFields: ["module", "main"],
    external: externals,
    write: false,
    ...(opts.alias ? { alias: opts.alias } : {}),
    plugins: [
      turboschemaEsbuild({
        ...(opts.runtimeSpecifier ? { runtimeSpecifier: opts.runtimeSpecifier } : {}),
        ...(opts.alias ? { alias: opts.alias } : {}),
      }),
    ],
  });

  const out = result.outputFiles?.[0];
  if (!out) {
    throw new Error("[turboschema] build produced no output");
  }

  await mkdir(dirname(outfile), { recursive: true });
  await writeFile(outfile, out.contents);
  return { bytes: out.contents.byteLength, outfile };
}

function parseArgs(argv: ReadonlyArray<string>): BuildCliOptions | null {
  if (argv[0] !== "build" || !argv[1]) return null;
  const entry = argv[1];
  let outfile = "";
  let minify = false;
  const externals: string[] = [];

  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i];
    if ((arg === "-o" || arg === "--outfile") && argv[i + 1]) {
      outfile = argv[++i] ?? "";
    } else if (arg === "--minify") {
      minify = true;
    } else if (arg === "--external" && argv[i + 1]) {
      const ext = argv[++i];
      if (ext) externals.push(ext);
    }
  }

  if (!outfile) return null;
  return {
    entry,
    outfile,
    minify,
    ...(externals.length > 0 ? { externals } : {}),
  };
}

export async function runCli(
  argv: ReadonlyArray<string>,
  defaults?: { readonly runtimeSpecifier?: string },
): Promise<void> {
  const parsed = parseArgs(argv);
  if (!parsed) {
    process.stderr.write(
      "Usage: turboschema build <entry> --outfile <out.mjs> [--minify] [--external <pkg>]\n",
    );
    process.exitCode = 1;
    return;
  }
  const { bytes, outfile } = await runBuild({
    ...parsed,
    ...(defaults?.runtimeSpecifier ? { runtimeSpecifier: defaults.runtimeSpecifier } : {}),
  });
  process.stdout.write(`[turboschema] built ${outfile} (${bytes} bytes)\n`);
}

