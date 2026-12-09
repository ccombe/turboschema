import { createHash } from "node:crypto";
import { rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { $ZodType, output as ZodOutput } from "zod/v4/core";
import { compileSchemaToCode } from "@turboschema/zod/extractor";
import type { CompiledJsonParser, CompiledParser } from "@turboschema/runtime";

const RUNTIME_URL = pathToFileURL(resolve(import.meta.dir, "../packages/turboschema-runtime/dist/index.js")).href;
let seq = 0;

async function loadDefaultExport(code: string): Promise<unknown> {
  const hash = createHash("sha256").update(code).digest("hex").slice(0, 12);
  const file = join(tmpdir(), `zod-opt-test-${process.pid}-${++seq}-${hash}.mjs`);
  await writeFile(file, code, "utf8");
  try {
    const mod: unknown = await import(pathToFileURL(file).href);
    if (typeof mod !== "object" || mod === null || !("default" in mod)) {
      throw new Error("emitted module missing default export");
    }
    return mod.default;
  } finally {
    await rm(file, { force: true }).catch(() => {});
  }
}

function isCompiledParser<T>(v: unknown): v is CompiledParser<T> {
  return (
    typeof v === "object" &&
    v !== null &&
    "parse" in v &&
    typeof v.parse === "function" &&
    "safeParse" in v &&
    typeof v.safeParse === "function" &&
    "is" in v &&
    typeof v.is === "function"
  );
}

function isCompiledJsonParser<T>(v: unknown): v is CompiledJsonParser<T> {
  return (
    typeof v === "object" &&
    v !== null &&
    "parse" in v &&
    typeof v.parse === "function" &&
    "safeParse" in v &&
    typeof v.safeParse === "function"
  );
}

function isStringifier<T>(v: unknown): v is (val: T) => string {
  return typeof v === "function";
}

export async function buildCompiledParser<S extends $ZodType>(
  schema: S,
): Promise<{ parser: CompiledParser<ZodOutput<S>>; code: string }> {
  const { code } = compileSchemaToCode(schema, {
    target: "parser",
    runtimeSpecifier: RUNTIME_URL,
  });
  const exported = await loadDefaultExport(code);
  if (!isCompiledParser<ZodOutput<S>>(exported)) {
    throw new Error("emitted module default export is not a CompiledParser");
  }
  return { parser: exported, code };
}

export async function buildCompiledJsonParser<S extends $ZodType>(
  schema: S,
): Promise<{ parser: CompiledJsonParser<ZodOutput<S>>; code: string }> {
  const { code } = compileSchemaToCode(schema, {
    target: "json",
    runtimeSpecifier: RUNTIME_URL,
  });
  const exported = await loadDefaultExport(code);
  if (!isCompiledJsonParser<ZodOutput<S>>(exported)) {
    throw new Error("emitted module default export is not a CompiledJsonParser");
  }
  return { parser: exported, code };
}

export async function buildCompiledStringifier<S extends $ZodType>(
  schema: S,
): Promise<{ stringify: (v: ZodOutput<S>) => string; code: string }> {
  const { code } = compileSchemaToCode(schema, {
    target: "stringify",
    runtimeSpecifier: RUNTIME_URL,
  });
  const exported = await loadDefaultExport(code);
  if (!isStringifier<ZodOutput<S>>(exported)) {
    throw new Error("emitted module default export is not a stringifier function");
  }
  return { stringify: exported, code };
}
