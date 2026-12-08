/**
 * Public entry point for @turboschema/arktype (ArkType frontend for turboschema).
 *
 * In development and tests (when no build plugin is active), these functions
 * delegate directly to ArkType's runtime parser so you get full ArkType error
 * messages and instant HMR with zero build-time compilation overhead.
 *
 * In production builds (with @turboschema/vite, @turboschema/esbuild, @turboschema/bun,
 * or @turboschema/rollup), calls to compile(), compileJson(), and compileStringify()
 * — as well as standard ArkType call sites in auto mode — are replaced ahead-of-time
 * with standalone, zero-eval, zero-arktype JS functions safe for Cloudflare workerd CSP.
 */

import { type, type ArkErrors } from "arktype";
import {
  ArkTypeErrors,
  ArkTypeOptError,
  TurboSchemaError,
  createJsonParser,
  type CompiledJsonParser,
  type CompiledParser,
  type ParseErr,
  type ParseOk,
  type ParseResult,
} from "@turboschema/runtime";

export { ArkTypeErrors, ArkTypeOptError, TurboSchemaError };
export type { CompiledJsonParser, CompiledParser, ParseErr, ParseOk, ParseResult };

export interface AnyArkTypeSchema<Out = unknown> {
  readonly infer: Out;
  (data: unknown): Out | ArkErrors;
  assert(data: unknown): Out;
}

type InferArkOutput<S extends AnyArkTypeSchema> = S["infer"];

function formatArkPath(path: Iterable<PropertyKey>): string {
  let out = "$";
  for (const seg of path) {
    if (typeof seg === "number") {
      out += `[${seg}]`;
    } else {
      out += `.${String(seg)}`;
    }
  }
  return out;
}

function toParseErr(errors: ArkErrors): ParseErr {
  let firstPath = "$";
  let firstMessage = errors.summary;
  for (const issue of errors) {
    firstPath = formatArkPath(issue.path);
    firstMessage = issue.message;
    break;
  }
  return {
    ok: false,
    path: firstPath,
    message: firstMessage,
    zodError: errors,
  };
}

/**
 * Compile an ArkType schema into an optimized parser ({ parse, safeParse, is }).
 *
 * - Dev / test: delegates to ArkType at runtime.
 * - Prod build (with @turboschema/* plugin): compiled AOT to standalone zero-eval JS;
 *   ArkType is tree-shaken out completely.
 */
export function compile<S extends AnyArkTypeSchema>(
  schema: S,
): CompiledParser<InferArkOutput<S>> {
  return {
    parse(input: unknown): InferArkOutput<S> {
      return schema.assert(input);
    },
    safeParse(input: unknown): ParseResult<InferArkOutput<S>> {
      const out = schema(input);
      if (out instanceof type.errors) return toParseErr(out);
      return { ok: true, value: out };
    },
    is(input: unknown): input is InferArkOutput<S> {
      return !(schema(input) instanceof type.errors);
    },
  };
}

/**
 * Compile an ArkType schema into a JSON string parser ({ parse, safeParse }).
 */
function compileArkJson<S extends AnyArkTypeSchema>(
  schema: S,
): CompiledJsonParser<InferArkOutput<S>> {
  return createJsonParser(compile(schema));
}

/**
 * Compile an ArkType schema into a fast specialized JSON stringifier.
 */
function compileArkStringify<S extends AnyArkTypeSchema>(
  _schema: S,
): (value: InferArkOutput<S>) => string {
  return (value: InferArkOutput<S>): string => JSON.stringify(value);
}

export { compileArkJson as compileJson, compileArkStringify as compileStringify };
