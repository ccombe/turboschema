/**
 * Public entry point for @turboschema/effect (Effect Schema v3 frontend for turboschema).
 *
 * In development and tests (when no build plugin is active), these functions
 * delegate directly to Effect Schema's runtime parser so you get full Effect
 * ParseError diagnostics and instant HMR with zero build-time compilation overhead.
 *
 * In production builds (with @turboschema/vite, @turboschema/esbuild, @turboschema/bun,
 * or @turboschema/rollup), calls to compile(), compileJson(), and compileStringify()
 * — as well as standard Schema.decodeUnknownSync / Schema.decodeSync / Schema.is /
 * Schema.asserts call sites in auto mode — are replaced ahead-of-time with standalone,
 * zero-eval, zero-effect JS functions.
 */

import * as Either from "effect/Either";
import * as ParseResult from "effect/ParseResult";
import * as Schema from "effect/Schema";
import {
  EffectOptError,
  TurboSchemaError,
  createJsonParser,
  type CompiledJsonParser,
  type CompiledParser,
  type ParseErr,
  type ParseOk,
  type ParseResult as TurboParseResult,
} from "@turboschema/runtime";

export { EffectOptError, TurboSchemaError };
export type { CompiledJsonParser, CompiledParser, ParseErr, ParseOk, TurboParseResult as ParseResult };



function extractFirstPath(issue: ParseResult.ParseIssue): Array<string | number> {
  switch (issue._tag) {
    case "Pointer": {
      const seg = issue.path;
      const head = typeof seg === "number" ? seg : String(seg);
      return [head, ...extractFirstPath(issue.issue)];
    }
    case "Composite": {
      const first = Array.isArray(issue.issues) ? issue.issues[0] : issue.issues;
      return first ? extractFirstPath(first) : [];
    }
    case "Refinement":
    case "Transformation":
      return extractFirstPath(issue.issue);
    default:
      return [];
  }
}

function formatEffectPath(path: ReadonlyArray<string | number>): string {
  if (path.length === 0) return "$";
  let out = "$";
  for (const seg of path) {
    if (typeof seg === "number") {
      out += `[${seg}]`;
    } else {
      out += `.${seg}`;
    }
  }
  return out;
}

function toParseErr(err: ParseResult.ParseError): ParseErr {
  const path = formatEffectPath(extractFirstPath(err.issue));
  return {
    ok: false,
    path,
    message: ParseResult.TreeFormatter.formatErrorSync(err),
    zodError: err,
  };
}

/**
 * Compile an Effect v3 Schema into an optimized parser ({ parse, safeParse, is }).
 *
 * - Dev / test: delegates to Effect Schema at runtime.
 * - Prod build (with @turboschema/* plugin): compiled AOT to standalone JS; `effect` is tree-shaken out.
 */
export function compile<A, I>(
  schema: Schema.Schema<A, I, never>,
): CompiledParser<A> {
  const decodeSync = Schema.decodeUnknownSync(schema);
  const decodeEither = Schema.decodeUnknownEither(schema);
  return {
    parse(input: unknown): A {
      return decodeSync(input);
    },
    safeParse(input: unknown): TurboParseResult<A> {
      const res = decodeEither(input);
      if (Either.isRight(res)) return { ok: true, value: res.right };
      return toParseErr(res.left);
    },
    is(input: unknown): input is A {
      return Either.isRight(decodeEither(input));
    },
  };
}

function compileEffectJson<A, I>(
  schema: Schema.Schema<A, I, never>,
): CompiledJsonParser<A> {
  return createJsonParser(compile(schema));
}

function compileEffectStringify<A, I>(
  _schema: Schema.Schema<A, I, never>,
): (value: A) => string {
  return (value: A): string => JSON.stringify(value);
}

/**
 * Compile an Effect v3 Schema into a JSON string parser ({ parse, safeParse }).
 */
export { compileEffectJson as compileJson };

/**
 * Compile an Effect v3 Schema into a fast specialized JSON stringifier.
 */
export { compileEffectStringify as compileStringify };
