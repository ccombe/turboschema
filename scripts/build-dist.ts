/**
 * Builds the publishable, self-contained `packages/turboschema/dist/` package:
 *  - Node/bundler entries (index, vite, esbuild, bun, rollup, cli) with code-split lazy extractors
 *  - Neutral/Workers entries (runtime, zod, valibot, arktype, effect, yup, typia) with zero Node built-ins
 *  - Clean TypeScript declarations (.d.ts) with zero @turboschema/* specifiers and zero .ts extensions
 */

import { chmod, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import * as esbuild from "esbuild";

const REPO_ROOT = resolve(import.meta.dir, "..");
const PKG_ROOT = resolve(REPO_ROOT, "packages/turboschema");
const SRC_DIR = resolve(PKG_ROOT, "src");
const DIST_DIR = resolve(PKG_ROOT, "dist");
const DECL_DIR = resolve(DIST_DIR, "_d");

const EXTERNAL_PKGS = [
  "esbuild",
  "typescript",
  "vite",
  "zod",
  "zod/*",
  "valibot",
  "arktype",
  "effect",
  "effect/*",
  "yup",
  "typia",
  "typia/*",
];

const WORKSPACE_ALIASES: Record<string, string> = {
  "@turboschema/ir": resolve(REPO_ROOT, "packages/turboschema-ir/src/index.ts"),
  "@turboschema/runtime": resolve(REPO_ROOT, "packages/turboschema-runtime/src/index.ts"),
  "@turboschema/codegen": resolve(REPO_ROOT, "packages/turboschema-codegen/src/index.ts"),
  "@turboschema/transform": resolve(REPO_ROOT, "packages/turboschema-transform/src/index.ts"),
  "@turboschema/vite": resolve(REPO_ROOT, "packages/turboschema-vite/src/index.ts"),
  "@turboschema/esbuild": resolve(REPO_ROOT, "packages/turboschema-esbuild/src/index.ts"),
  "@turboschema/bun": resolve(REPO_ROOT, "packages/turboschema-bun/src/index.ts"),
  "@turboschema/rollup": resolve(REPO_ROOT, "packages/turboschema-rollup/src/index.ts"),
  "@turboschema/cli": resolve(REPO_ROOT, "packages/turboschema-cli/src/index.ts"),
  "@turboschema/zod": resolve(REPO_ROOT, "packages/turboschema-zod/src/index.ts"),
  "@turboschema/zod/runtime": resolve(REPO_ROOT, "packages/turboschema-zod/src/runtime.ts"),
  "@turboschema/zod/extractor": resolve(REPO_ROOT, "packages/turboschema-zod/src/extract.ts"),
  "@turboschema/valibot": resolve(REPO_ROOT, "packages/turboschema-valibot/src/index.ts"),
  "@turboschema/valibot/runtime": resolve(REPO_ROOT, "packages/turboschema-valibot/src/runtime.ts"),
  "@turboschema/valibot/extractor": resolve(REPO_ROOT, "packages/turboschema-valibot/src/extract.ts"),
  "@turboschema/arktype": resolve(REPO_ROOT, "packages/turboschema-arktype/src/index.ts"),
  "@turboschema/arktype/runtime": resolve(REPO_ROOT, "packages/turboschema-arktype/src/runtime.ts"),
  "@turboschema/arktype/extractor": resolve(REPO_ROOT, "packages/turboschema-arktype/src/extract.ts"),
  "@turboschema/effect": resolve(REPO_ROOT, "packages/turboschema-effect/src/index.ts"),
  "@turboschema/effect/runtime": resolve(REPO_ROOT, "packages/turboschema-effect/src/runtime.ts"),
  "@turboschema/effect/extractor": resolve(REPO_ROOT, "packages/turboschema-effect/src/extract.ts"),
  "@turboschema/yup": resolve(REPO_ROOT, "packages/turboschema-yup/src/index.ts"),
  "@turboschema/yup/runtime": resolve(REPO_ROOT, "packages/turboschema-yup/src/runtime.ts"),
  "@turboschema/yup/extractor": resolve(REPO_ROOT, "packages/turboschema-yup/src/extract.ts"),
  "@turboschema/typia": resolve(REPO_ROOT, "packages/turboschema-typia/src/index.ts"),
  "@turboschema/typia/runtime": resolve(REPO_ROOT, "packages/turboschema-typia/src/runtime.ts"),
  "@turboschema/typia/extractor": resolve(REPO_ROOT, "packages/turboschema-typia/src/extract.ts"),
};

const DECL_SPECIFIER_TARGETS: Record<string, string> = {
  "@turboschema/ir": "turboschema-ir/src/index.js",
  "@turboschema/runtime": "turboschema-runtime/src/index.js",
  "@turboschema/codegen": "turboschema-codegen/src/index.js",
  "@turboschema/transform": "turboschema-transform/src/index.js",
  "@turboschema/vite": "turboschema-vite/src/index.js",
  "@turboschema/esbuild": "turboschema-esbuild/src/index.js",
  "@turboschema/bun": "turboschema-bun/src/index.js",
  "@turboschema/rollup": "turboschema-rollup/src/index.js",
  "@turboschema/cli": "turboschema-cli/src/index.js",
  "@turboschema/zod": "turboschema-zod/src/index.js",
  "@turboschema/zod/runtime": "turboschema-zod/src/runtime.js",
  "@turboschema/zod/extractor": "turboschema-zod/src/extract.js",
  "@turboschema/valibot": "turboschema-valibot/src/index.js",
  "@turboschema/valibot/runtime": "turboschema-valibot/src/runtime.js",
  "@turboschema/valibot/extractor": "turboschema-valibot/src/extract.js",
  "@turboschema/arktype": "turboschema-arktype/src/index.js",
  "@turboschema/arktype/runtime": "turboschema-arktype/src/runtime.js",
  "@turboschema/arktype/extractor": "turboschema-arktype/src/extract.js",
  "@turboschema/effect": "turboschema-effect/src/index.js",
  "@turboschema/effect/runtime": "turboschema-effect/src/runtime.js",
  "@turboschema/effect/extractor": "turboschema-effect/src/extract.js",
  "@turboschema/yup": "turboschema-yup/src/index.js",
  "@turboschema/yup/runtime": "turboschema-yup/src/runtime.js",
  "@turboschema/yup/extractor": "turboschema-yup/src/extract.js",
  "@turboschema/typia": "turboschema-typia/src/index.js",
  "@turboschema/typia/runtime": "turboschema-typia/src/runtime.js",
  "@turboschema/typia/extractor": "turboschema-typia/src/extract.js",
};

const FRONTEND_EXPORTS = ["zod", "valibot", "arktype", "effect", "yup", "typia"] as const;
const NODE_EXPORTS = ["index", "vite", "esbuild", "bun", "rollup", "cli"] as const;

async function listDtsFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const nested = await Promise.all(
    entries.map(async (entry) => {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) return listDtsFiles(full);
      return entry.name.endsWith(".d.ts") ? [full] : [];
    }),
  );
  return nested.flat();
}

function toPosixRelative(fromFile: string, targetFile: string): string {
  const rel = relative(dirname(fromFile), targetFile).replaceAll("\\", "/");
  return rel.startsWith(".") ? rel : `./${rel}`;
}

function rewriteDeclarationImports(filePath: string, content: string): string {
  return content.replace(
    /((?:from|import)\s*\(?\s*["'])([^"']+)(["'])/g,
    (full, prefix: string, spec: string, quote: string) => {
      const mapped = DECL_SPECIFIER_TARGETS[spec];
      if (mapped) {
        const target = join(DECL_DIR, mapped);
        return `${prefix}${toPosixRelative(filePath, target)}${quote}`;
      }
      if ((spec.startsWith("./") || spec.startsWith("../")) && spec.endsWith(".ts")) {
        return `${prefix}${spec.slice(0, -3)}.js${quote}`;
      }
      return full;
    },
  );
}

async function emitDeclarations(): Promise<void> {
  const tmpTsconfig = join(DIST_DIR, "tsconfig.decl.json");
  const config = {
    extends: "../../../tsconfig.json",
    compilerOptions: {
      noEmit: false,
      declaration: true,
      emitDeclarationOnly: true,
      exactOptionalPropertyTypes: true,
      rootDir: "../../../packages",
      outDir: "./_d",
      skipLibCheck: true,
    },
    include: ["../../../packages/*/src/**/*.ts"],
  };
  await writeFile(tmpTsconfig, JSON.stringify(config, null, 2) + "\n", "utf8");

  try {
    const localTsc = join(REPO_ROOT, "node_modules/.bin/tsc");
    const proc = Bun.spawnSync([localTsc, "-p", tmpTsconfig], {
      cwd: REPO_ROOT,
      stdout: "pipe",
      stderr: "pipe",
    });
    if (proc.exitCode !== 0) {
      const out = new TextDecoder().decode(proc.stdout);
      const err = new TextDecoder().decode(proc.stderr);
      throw new Error(`tsc declaration emit failed:\n${out}\n${err}`);
    }
  } finally {
    await rm(tmpTsconfig, { force: true });
  }

  const dtsFiles = await listDtsFiles(DECL_DIR);
  await Promise.all(
    dtsFiles.map(async (file) => {
      const raw = await readFile(file, "utf8");
      const rewritten = rewriteDeclarationImports(file, raw);
      if (rewritten !== raw) {
        await writeFile(file, rewritten, "utf8");
      }
    }),
  );

  // Create top-level dist/<name>.d.ts entrypoints re-exporting from ./_d/turboschema/src/<name>.js
  const allExports = ["index", "vite", "esbuild", "bun", "rollup", "runtime", ...FRONTEND_EXPORTS];
  await Promise.all(
    allExports.map((name) =>
      writeFile(
        join(DIST_DIR, `${name}.d.ts`),
        `export * from "./_d/turboschema/src/${name}.js";\n`,
        "utf8",
      ),
    ),
  );
}

async function build(): Promise<void> {
  await rm(DIST_DIR, { recursive: true, force: true });
  await mkdir(DIST_DIR, { recursive: true });

  // 1. Standalone neutral runtime (zero Node built-ins, tree-shakeable)
  await esbuild.build({
    entryPoints: { runtime: join(SRC_DIR, "runtime.ts") },
    outdir: DIST_DIR,
    bundle: true,
    format: "esm",
    platform: "neutral",
    target: "es2022",
    alias: WORKSPACE_ALIASES,
    external: EXTERNAL_PKGS,
  });

  // 2. Standalone neutral dev-mode frontend wrappers (import "turboschema/runtime" externally)
  await esbuild.build({
    entryPoints: Object.fromEntries(
      FRONTEND_EXPORTS.map((name) => [name, join(SRC_DIR, `${name}.ts`)]),
    ),
    outdir: DIST_DIR,
    bundle: true,
    format: "esm",
    platform: "neutral",
    target: "es2022",
    alias: {
      ...WORKSPACE_ALIASES,
      "@turboschema/runtime": "turboschema/runtime",
    },
    external: [...EXTERNAL_PKGS, "turboschema/runtime"],
  });

  // 3. Node/bundler plugins + CLI with code-splitting so lazy extractors stay split in chunks
  await esbuild.build({
    entryPoints: Object.fromEntries(
      NODE_EXPORTS.map((name) => [name, join(SRC_DIR, `${name}.ts`)]),
    ),
    outdir: DIST_DIR,
    bundle: true,
    splitting: true,
    chunkNames: "chunks/[name]-[hash]",
    format: "esm",
    platform: "node",
    target: "node20",
    alias: WORKSPACE_ALIASES,
    external: EXTERNAL_PKGS,
  });

  // Ensure CLI binary has executable permissions
  await chmod(join(DIST_DIR, "cli.js"), 0o755);

  // 4. Clean .d.ts declarations
  await emitDeclarations();

  // Sanity check: zero unresolved @turboschema/* imports remain in dist/*.js or dist/*.d.ts
  const checkFiles = async (dir: string): Promise<string[]> => {
    const entries = await readdir(dir, { withFileTypes: true });
    const res = await Promise.all(
      entries.map(async (e) => {
        const full = join(dir, e.name);
        if (e.isDirectory()) return checkFiles(full);
        return full.endsWith(".js") || full.endsWith(".d.ts") ? [full] : [];
      }),
    );
    return res.flat();
  };
  const allDist = await checkFiles(DIST_DIR);
  const bad = (
    await Promise.all(
      allDist.map(async (file) => {
        const text = await readFile(file, "utf8");
        if (/(?:from|import)\s*\(?\s*["']@turboschema\//.test(text)) {
          return `unresolved @turboschema/ import in ${relative(PKG_ROOT, file)}`;
        }
        if (file.endsWith(".d.ts") && /(?:from|import)\s*\(?\s*["']\.\.?\/[^"']+\.ts["']/.test(text)) {
          return `.ts extension in ${relative(PKG_ROOT, file)}`;
        }
        return null;
      }),
    )
  ).filter((x): x is string => x !== null);

  if (bad.length > 0) {
    throw new Error(`dist verification failed:\n${bad.join("\n")}`);
  }

  console.log(`[turboschema] built packages/turboschema/dist (${allDist.length} files, 0 unresolved workspace imports)`);
}

await build();
