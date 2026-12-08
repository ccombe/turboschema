/**
 * Compiler entry point for zod-do.
 */

import { emitParserModule, type EmitParseOptions } from "./emit-parse.ts";
import { emitStringifierModule, type EmitStringifyOptions } from "./emit-stringify.ts";
import { extractIR } from "./extract.ts";
import { ZodDoCompileError, type CompiledIR } from "./ir.ts";

export {
  ZodDoCompileError,
  emitParserModule,
  emitStringifierModule,
  extractIR,
  type CompiledIR,
  type EmitParseOptions,
  type EmitStringifyOptions,
};

export type CompileTarget = "parser" | "json" | "stringify";

export interface CompileToCodeOptions {
  readonly target: CompileTarget;
  readonly runtimeSpecifier?: string;
}

export interface CompiledModuleOutput {
  readonly ir: CompiledIR;
  readonly code: string;
}

export function compileSchemaToCode(
  schema: unknown,
  options: CompileToCodeOptions,
): CompiledModuleOutput {
  const ir = extractIR(schema);
  const runtimeSpecifier = options.runtimeSpecifier ?? "zod-do/runtime";
  if (options.target === "stringify") {
    return { ir, code: emitStringifierModule(ir, { runtimeSpecifier }) };
  }
  return {
    ir,
    code: emitParserModule(ir, { runtimeSpecifier, kind: options.target }),
  };
}
