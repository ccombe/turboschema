/**
 * Shared optimizing code generator for @turboschema/ir.
 *
 * Emits standalone, zero-eval, zero-schema-library ES modules for parser,
 * JSON parser, and specialized JSON stringifier targets.
 */

import type { CompiledIR } from "@turboschema/ir";
import {
  emitParserModule,
  emitParserWithLto,
  type EmitParseOptions,
  type EmitParserResult,
  type ParserResultStyle,
} from "./emit-parse.js";
import { emitStringifierModule, type EmitStringifyOptions } from "./emit-stringify.js";
import {
  resolveCodegenOptimize,
  type CodegenOptimizeOptions,
  type InlineLevel,
  type OptimizePreset,
  type ResolvedCodegenOptimize,
  type SharedVirtualModule,
} from "./lto.js";

export {
  emitParserModule,
  emitParserWithLto,
  emitStringifierModule,
  resolveCodegenOptimize,
  type CodegenOptimizeOptions,
  type EmitParseOptions,
  type EmitParserResult,
  type EmitStringifyOptions,
  type InlineLevel,
  type OptimizePreset,
  type ParserResultStyle,
  type ResolvedCodegenOptimize,
  type SharedVirtualModule,
};

export type CompileTarget = "parser" | "json" | "stringify";

export interface CompileIRToCodeOptions extends CodegenOptimizeOptions {
  readonly target: CompileTarget;
  readonly runtimeSpecifier?: string;
  readonly resultStyle?: ParserResultStyle;
}

export interface CompiledModuleOutput {
  readonly ir: CompiledIR;
  readonly code: string;
  /** Additional content-addressed LTO sub-validator virtual modules when lto is enabled. */
  readonly sharedModules?: ReadonlyArray<SharedVirtualModule>;
}

export function compileIRToCode(
  ir: CompiledIR,
  options: CompileIRToCodeOptions,
): CompiledModuleOutput {
  const runtimeSpecifier = options.runtimeSpecifier ?? "@turboschema/runtime";
  if (options.target === "stringify") {
    return { ir, code: emitStringifierModule(ir, { runtimeSpecifier }) };
  }
  // Standalone callers default to lto: false (single self-contained module); bundler plugins opt into LTO via options.
  const lto = options.lto ?? false;
  const emitted = emitParserWithLto(ir, {
    runtimeSpecifier,
    kind: options.target,
    lto,
    ...(options.resultStyle !== undefined ? { resultStyle: options.resultStyle } : {}),
    ...(options.optimize !== undefined ? { optimize: options.optimize } : {}),
    ...(options.inline !== undefined ? { inline: options.inline } : {}),
  });
  return {
    ir,
    code: emitted.code,
    ...(emitted.sharedModules.length > 0 ? { sharedModules: emitted.sharedModules } : {}),
  };
}
