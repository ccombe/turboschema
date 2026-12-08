import { createHash } from "node:crypto";
import { rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { $ZodType, output as ZodOutput } from "zod/v4/core";
import { compileSchemaToCode } from "../src/compiler/index.ts";
import type { CompiledJsonParser, CompiledParser } from "../src/runtime.ts";

const RUNTIME_URL = pathToFileURL(resolve(import.meta.dir, "../src/runtime.ts")).href;
let seq = 0;

async function loadEmittedModule<T>(code: string): Promise<T> {
  const hash = createHash("sha256").update(code).digest("hex").slice(0, 12);
  const file = join(tmpdir(), `zod-do-test-${process.pid}-${++seq}-${hash}.mjs`);
  await writeFile(file, code, "utf8");
  try {
    return (await import(pathToFileURL(file).href)) as T;
  } finally {
    await rm(file, { force: true }).catch(() => {});
  }
}

export async function buildCompiledParser<S extends $ZodType>(
  schema: S,
): Promise<{ parser: CompiledParser<ZodOutput<S>>; code: string }> {
  const { code } = compileSchemaToCode(schema, {
    target: "parser",
    runtimeSpecifier: RUNTIME_URL,
  });
  const mod = await loadEmittedModule<{ default: CompiledParser<ZodOutput<S>> }>(code);
  return { parser: mod.default, code };
}

export async function buildCompiledJsonParser<S extends $ZodType>(
  schema: S,
): Promise<{ parser: CompiledJsonParser<ZodOutput<S>>; code: string }> {
  const { code } = compileSchemaToCode(schema, {
    target: "json",
    runtimeSpecifier: RUNTIME_URL,
  });
  const mod = await loadEmittedModule<{ default: CompiledJsonParser<ZodOutput<S>> }>(code);
  return { parser: mod.default, code };
}

export async function buildCompiledStringifier<S extends $ZodType>(
  schema: S,
): Promise<{ stringify: (v: ZodOutput<S>) => string; code: string }> {
  const { code } = compileSchemaToCode(schema, {
    target: "stringify",
    runtimeSpecifier: RUNTIME_URL,
  });
  const mod = await loadEmittedModule<{ default: (v: ZodOutput<S>) => string }>(code);
  return { stringify: mod.default, code };
}
