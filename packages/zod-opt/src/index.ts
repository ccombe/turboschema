/**
 * Public entry point for zod-opt.
 *
 * In development and tests (when the build plugin is not active), these functions
 * delegate directly to your Zod v4 schema so you get full ZodError diagnostics
 * and instant HMR with zero build-time compilation overhead.
 *
 * In production builds (with zod-opt/vite or zod-opt/esbuild), calls to compile(),
 * compileJson(), and compileStringify() are replaced ahead-of-time with specialized,
 * zero-eval, zero-zod JS functions.
 */

import type { $ZodType, output as ZodOutput } from "zod/v4/core";
import {
  TurboSchemaError,
  ZodOptError,
  type CompiledJsonParser,
  type CompiledParser,
  type ParseErr,
  type ParseOk,
  type ParseResult,
} from "@turboschema/runtime";

export { TurboSchemaError, ZodOptError };
export type { CompiledJsonParser, CompiledParser, ParseErr, ParseOk, ParseResult };

interface RuntimeZodSchema<T> {
  parse(input: unknown): T;
  safeParse(
    input: unknown,
  ):
    | { success: true; data: T }
    | {
        success: false;
        error: {
          message: string;
          issues?: ReadonlyArray<{ path?: ReadonlyArray<PropertyKey>; message?: string }>;
        };
      };
}

function formatZodPath(path?: ReadonlyArray<PropertyKey>): string {
  if (!path || path.length === 0) return "$";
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

function toParseErr(error: {
  message: string;
  issues?: ReadonlyArray<{ path?: ReadonlyArray<PropertyKey>; message?: string }>;
}): ParseErr {
  const first = error.issues?.[0];
  return {
    ok: false,
    path: formatZodPath(first?.path),
    message: first?.message ?? error.message,
    zodError: error,
  };
}

/**
 * Compile a Zod v4 schema into an optimized parser ({ parse, safeParse, is }).
 *
 * - Dev / test: delegates to Zod v4 at runtime.
 * - Prod build (with zod-opt plugin): compiled AOT to standalone JS; Zod is tree-shaken out.
 */
function isRuntimeZodSchema<T>(value: unknown): value is RuntimeZodSchema<T> {
  if (typeof value !== "object" || value === null) return false;
  return (
    "parse" in value &&
    typeof value.parse === "function" &&
    "safeParse" in value &&
    typeof value.safeParse === "function"
  );
}

export function compile<S extends $ZodType>(schema: S): CompiledParser<ZodOutput<S>> {
  if (!isRuntimeZodSchema<ZodOutput<S>>(schema)) {
    throw new ZodOptError("$", "expected a Zod v4 schema with parse() and safeParse()");
  }
  const s = schema;
  return {
    parse(input: unknown): ZodOutput<S> {
      return s.parse(input);
    },
    safeParse(input: unknown): ParseResult<ZodOutput<S>> {
      const res = s.safeParse(input);
      if (res.success) return { ok: true, value: res.data };
      return toParseErr(res.error);
    },
    is(input: unknown): input is ZodOutput<S> {
      return s.safeParse(input).success;
    },
  };
}

/**
 * Compile a Zod v4 schema into a JSON string parser ({ parse, safeParse }).
 *
 * - Dev / test: JSON.parse + Zod v4 at runtime.
 * - Prod build (with zod-opt plugin): JSON.parse + compiled AOT parser.
 */
export function compileJson<S extends $ZodType>(schema: S): CompiledJsonParser<ZodOutput<S>> {
  const parser = compile(schema);
  return {
    parse(json: string): ZodOutput<S> {
      let parsed: unknown;
      try {
        parsed = JSON.parse(json);
      } catch (err) {
        throw new ZodOptError("$", err instanceof Error ? `invalid JSON: ${err.message}` : "invalid JSON", {
          cause: err,
        });
      }
      return parser.parse(parsed);
    },
    safeParse(json: string): ParseResult<ZodOutput<S>> {
      let parsed: unknown;
      try {
        parsed = JSON.parse(json);
      } catch (err) {
        return {
          ok: false,
          path: "$",
          message: err instanceof Error ? `invalid JSON: ${err.message}` : "invalid JSON",
        };
      }
      return parser.safeParse(parsed);
    },
  };
}

/**
 * Compile a Zod v4 schema into a fast specialized JSON stringifier.
 *
 * - Dev / test: delegates to JSON.stringify.
 * - Prod build (with zod-opt plugin): emits schema-specialized string concatenation.
 */
export function compileStringify<S extends $ZodType>(_schema: S): (value: ZodOutput<S>) => string {
  return (value: ZodOutput<S>): string => JSON.stringify(value);
}
