/**
 * Shared optimizing code generator for @turboschema/ir.
 *
 * Emits standalone, zero-eval, zero-schema-library ES modules for parser,
 * JSON parser, and specialized JSON stringifier targets.
 */

import type { CompiledIR } from "@turboschema/ir";
import { emitParserModule, type EmitParseOptions } from "./emit-parse.ts";
import { emitStringifierModule, type EmitStringifyOptions } from "./emit-stringify.ts";

export {
  emitParserModule,
  emitStringifierModule,
  type EmitParseOptions,
  type EmitStringifyOptions,
};

export type CompileTarget = "parser" | "json" | "stringify";

export interface CompileIRToCodeOptions {
  readonly target: CompileTarget;
  readonly runtimeSpecifier?: string;
}

export interface CompiledModuleOutput {
  readonly ir: CompiledIR;
  readonly code: string;
}

export function compileIRToCode(
  ir: CompiledIR,
  options: CompileIRToCodeOptions,
): CompiledModuleOutput {
  const runtimeSpecifier = options.runtimeSpecifier ?? "@turboschema/runtime";
  if (options.target === "stringify") {
    return { ir, code: emitStringifierModule(ir, { runtimeSpecifier }) };
  }
  return {
    ir,
    code: emitParserModule(ir, { runtimeSpecifier, kind: options.target }),
  };
}
