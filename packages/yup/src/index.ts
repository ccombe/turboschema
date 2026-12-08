/**
 * Public entry point for @turboschema/yup (Yup v1 frontend for turboschema).
 *
 * In development and tests (when no build plugin is active), these functions
 * delegate directly to Yup's synchronous runtime validator so you get full Yup
 * ValidationErrors and instant HMR with zero build-time compilation overhead.
 *
 * In production builds (with @turboschema/vite, @turboschema/esbuild, @turboschema/bun,
 * or @turboschema/rollup), calls to compile(), compileJson(), and compileStringify()
 * are replaced ahead-of-time with standalone, zero-eval, zero-yup JS functions.
 */

import * as yup from "yup";
import {
  createJsonParser,
  TurboSchemaError,
  YupOptError,
  type CompiledJsonParser,
  type CompiledParser,
  type ParseErr,
  type ParseOk,
  type ParseResult,
} from "@turboschema/runtime";

export { TurboSchemaError, YupOptError };
export type { CompiledJsonParser, CompiledParser, ParseErr, ParseOk, ParseResult };

export interface SyncYupSchema<T = unknown> extends yup.ISchema<T> {
  validateSync(value: unknown): T;
  isValidSync(value: unknown): boolean;
}

function formatYupPath(path?: string): string {
  if (!path) return "$";
  if (path.startsWith("[")) return `$${path}`;
  return `$.${path}`;
}

function toParseErr(err: yup.ValidationError): ParseErr {
  return {
    ok: false,
    path: formatYupPath(err.path),
    message: err.message || "validation failed",
    zodError: err,
  };
}

function createYupCompilers(): {
  compile<T>(schema: SyncYupSchema<T>): CompiledParser<T>;
  compileJson<T>(schema: SyncYupSchema<T>): CompiledJsonParser<T>;
  compileStringify<T>(_schema: SyncYupSchema<T>): (value: T) => string;
} {
  function compileSchema<T>(schema: SyncYupSchema<T>): CompiledParser<T> {
    return {
      parse(input: unknown): T {
        return schema.validateSync(input);
      },
      safeParse(input: unknown): ParseResult<T> {
        try {
          return { ok: true, value: schema.validateSync(input) };
        } catch (err) {
          if (err instanceof yup.ValidationError) {
            return toParseErr(err);
          }
          throw err;
        }
      },
      is(input: unknown): input is T {
        return schema.isValidSync(input);
      },
    };
  }

  return {
    compile: compileSchema,
    compileJson<T>(schema: SyncYupSchema<T>): CompiledJsonParser<T> {
      return createJsonParser(compileSchema(schema));
    },
    compileStringify<T>(_schema: SyncYupSchema<T>): (value: T) => string {
      return JSON.stringify;
    },
  };
}

/**
 * Compile a Yup v1 schema into an optimized parser ({ parse, safeParse, is }),
 * JSON parser ({ parse, safeParse }), or specialized JSON stringifier.
 *
 * - Dev / test: delegates to Yup's validateSync() / isValidSync() at runtime.
 * - Prod build (with @turboschema/* plugin): compiled AOT to standalone JS; Yup is tree-shaken out.
 */
export const { compile, compileJson, compileStringify } = createYupCompilers();
