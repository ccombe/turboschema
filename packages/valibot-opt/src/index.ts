/**
 * Public entry point for valibot-opt (Valibot v1 frontend for turboschema).
 *
 * In development and tests (when no build plugin is active), these functions
 * delegate directly to Valibot's runtime parser so you get full Valibot issues
 * and instant HMR with zero build-time compilation overhead.
 *
 * In production builds (with @turboschema/vite, @turboschema/esbuild, @turboschema/bun,
 * or @turboschema/rollup), calls to compile(), compileJson(), and compileStringify()
 * are replaced ahead-of-time with standalone, zero-eval, zero-valibot JS functions.
 */

import * as v from "valibot";
import {
  TurboSchemaError,
  ValibotOptError,
  type CompiledJsonParser,
  type CompiledParser,
  type ParseErr,
  type ParseOk,
  type ParseResult,
} from "@turboschema/runtime";

export { TurboSchemaError, ValibotOptError };
export type { CompiledJsonParser, CompiledParser, ParseErr, ParseOk, ParseResult };

type AnyValibotSchema = v.BaseSchema<unknown, unknown, v.BaseIssue<unknown>>;

function formatValibotPath(path?: ReadonlyArray<{ key?: unknown }>): string {
  if (!path || path.length === 0) return "$";
  let out = "$";
  for (const item of path) {
    const seg = item.key;
    if (typeof seg === "number") {
      out += `[${seg}]`;
    } else if (seg !== undefined) {
      out += `.${String(seg)}`;
    }
  }
  return out;
}

function toParseErr(issues: ReadonlyArray<v.BaseIssue<unknown>>): ParseErr {
  const first = issues[0];
  return {
    ok: false,
    path: formatValibotPath(first?.path),
    message: first?.message ?? "validation failed",
    zodError: issues,
  };
}

/**
 * Compile a Valibot v1 schema into an optimized parser ({ parse, safeParse, is }).
 *
 * - Dev / test: delegates to Valibot at runtime.
 * - Prod build (with @turboschema/* plugin): compiled AOT to standalone JS; Valibot is tree-shaken out.
 */
export function compile<S extends AnyValibotSchema>(
  schema: S,
): CompiledParser<v.InferOutput<S>> {
  return {
    parse(input: unknown): v.InferOutput<S> {
      return v.parse(schema, input);
    },
    safeParse(input: unknown): ParseResult<v.InferOutput<S>> {
      const res = v.safeParse(schema, input);
      if (res.success) return { ok: true, value: res.output };
      return toParseErr(res.issues);
    },
    is(input: unknown): input is v.InferOutput<S> {
      return v.safeParse(schema, input).success;
    },
  };
}

/**
 * Compile a Valibot v1 schema into a JSON string parser ({ parse, safeParse }).
 */
export function compileJson<S extends AnyValibotSchema>(
  schema: S,
): CompiledJsonParser<v.InferOutput<S>> {
  const parser = compile(schema);
  return {
    parse(json: string): v.InferOutput<S> {
      let parsed: unknown;
      try {
        parsed = JSON.parse(json);
      } catch (err) {
        throw new TurboSchemaError(
          "$",
          err instanceof Error ? `invalid JSON: ${err.message}` : "invalid JSON",
          { cause: err },
        );
      }
      return parser.parse(parsed);
    },
    safeParse(json: string): ParseResult<v.InferOutput<S>> {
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
 * Compile a Valibot v1 schema into a fast specialized JSON stringifier.
 */
export function compileStringify<S extends AnyValibotSchema>(
  _schema: S,
): (value: v.InferOutput<S>) => string {
  return (value: v.InferOutput<S>): string => JSON.stringify(value);
}
