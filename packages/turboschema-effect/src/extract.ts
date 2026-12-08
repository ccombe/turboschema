/**
 * Extracts a live Effect Schema (v3) `.ast` graph into @turboschema/ir's CompiledIR.
 *
 * Invariants:
 *  - Zero runtime dependency on `effect`: inspects live `schema.ast` (`SchemaAST.AST`)
 *    and well-known `Symbol.for("effect/...")` annotations directly.
 *  - Never silently drops a refinement, transformation, or unknown AST node.
 *  - Preserves exact Effect v3 semantics (UTF-16 string length, `Schema.Number` accepting
 *    `NaN` and `±Infinity` unless refined by `int`/`finite`/`nonNaN`, `Schema.Void` accepting
 *    any value, `Schema.Struct({})` accepting non-nullable values, own-key optionality,
 *    default excess-property stripping, `optionalWith` exact/default/nullable, `Record`
 *    filtering, `Schema.is`/`Schema.asserts` validating the Type side).
 *  - Hard-fails with TurboSchemaCompileError on arbitrary user `Schema.filter((x) => ...)`,
 *    arbitrary `Schema.transform` / `Schema.transformOrFail`, dynamic defaults, or
 *    unrecognized `Declaration` / `PropertySignatureTransformation` nodes.
 */

import {
  TurboSchemaCompileError,
  finalizeIR,
  serializeConstValue,
  toRegexSpec,
  tryBuildDiscriminator,
  type BigIntCheckIR,
  type CompiledIR,
  type ConstExprIR,
  type DateCheckIR,
  type IRNode,
  type LengthCheckIR,
  type NodeId,
  type NumberCheckIR,
  type ObjectModeIR,
  type ObjectPropertyIR,
  type PrimitiveLiteral,
  type StringCheckIR,
} from "@turboschema/ir";
import {
  compileIRToCode,
  type CompileTarget,
  type CompiledModuleOutput,
} from "@turboschema/codegen";

// Well-known Effect v3 global symbols (registered via Symbol.for)
const SCHEMA_TYPE_ID = Symbol.for("effect/Schema");
const OPTION_TYPE_ID = Symbol.for("effect/Option");

const ANN_SCHEMA_ID = Symbol.for("effect/annotation/SchemaId");
const ANN_IDENTIFIER = Symbol.for("effect/annotation/Identifier");
const ANN_DESCRIPTION = Symbol.for("effect/annotation/Description");
const ANN_JSON_SCHEMA = Symbol.for("effect/annotation/JSONSchema");
const ANN_TYPE_CONSTRUCTOR = Symbol.for("effect/annotation/TypeConstructor");

const SID_MIN_LENGTH = Symbol.for("effect/SchemaId/MinLength");
const SID_MAX_LENGTH = Symbol.for("effect/SchemaId/MaxLength");
const SID_LENGTH = Symbol.for("effect/SchemaId/Length");
const SID_PATTERN = Symbol.for("effect/SchemaId/Pattern");
const SID_UUID = Symbol.for("effect/SchemaId/UUID");
const SID_ULID = Symbol.for("effect/SchemaId/ULID");
const SID_STARTS_WITH = Symbol.for("effect/SchemaId/StartsWith");
const SID_ENDS_WITH = Symbol.for("effect/SchemaId/EndsWith");
const SID_INCLUDES = Symbol.for("effect/SchemaId/Includes");
const SID_TRIMMED = Symbol.for("effect/SchemaId/Trimmed");
const SID_LOWERCASED = Symbol.for("effect/SchemaId/Lowercased");
const SID_UPPERCASED = Symbol.for("effect/SchemaId/Uppercased");
const SID_CAPITALIZED = Symbol.for("effect/SchemaId/Capitalized");
const SID_UNCAPITALIZED = Symbol.for("effect/SchemaId/Uncapitalized");

const SID_INT = Symbol.for("effect/SchemaId/Int");
const SID_FINITE = Symbol.for("effect/SchemaId/Finite");
const SID_JSON_NUMBER = Symbol.for("effect/SchemaId/JsonNumber");
const SID_NON_NAN = Symbol.for("effect/SchemaId/NonNaN");
const SID_GREATER_THAN = Symbol.for("effect/SchemaId/GreaterThan");
const SID_GREATER_THAN_OR_EQUAL_TO = Symbol.for("effect/SchemaId/GreaterThanOrEqualTo");
const SID_LESS_THAN = Symbol.for("effect/SchemaId/LessThan");
const SID_LESS_THAN_OR_EQUAL_TO = Symbol.for("effect/SchemaId/LessThanOrEqualTo");
const SID_BETWEEN = Symbol.for("effect/SchemaId/Between");
const SID_MULTIPLE_OF = Symbol.for("effect/SchemaId/MultipleOf");

const SID_GT_BIGINT = Symbol.for("effect/SchemaId/GreaterThanBigint");
const SID_GTE_BIGINT = Symbol.for("effect/SchemaId/GreaterThanOrEqualToBigint");
const SID_LT_BIGINT = Symbol.for("effect/SchemaId/LessThanBigint");
const SID_LTE_BIGINT = Symbol.for("effect/SchemaId/LessThanOrEqualToBigint");
const SID_BETWEEN_BIGINT = Symbol.for("effect/SchemaId/BetweenBigint");

const SID_MIN_ITEMS = Symbol.for("effect/SchemaId/MinItems");
const SID_MAX_ITEMS = Symbol.for("effect/SchemaId/MaxItems");
const SID_ITEMS_COUNT = Symbol.for("effect/SchemaId/ItemsCount");

const SID_DATE_FROM_SELF = Symbol.for("effect/SchemaId/DateFromSelf");
const SID_VALID_DATE = Symbol.for("effect/SchemaId/ValidDate");
const SID_GT_DATE = Symbol.for("effect/SchemaId/GreaterThanDate");
const SID_GTE_DATE = Symbol.for("effect/schema/GreaterThanOrEqualToDate");
const SID_LT_DATE = Symbol.for("effect/SchemaId/LessThanDate");
const SID_LTE_DATE = Symbol.for("effect/schema/LessThanOrEqualToDate");
const SID_BETWEEN_DATE = Symbol.for("effect/SchemaId/BetweenDate");

const SID_PARSE_JSON = Symbol.for("effect/schema/ParseJson");

type RawAnnotations = Record<symbol, unknown>;

interface RawPropertySignature {
  readonly name: PropertyKey;
  readonly type: RawEffectAST;
  readonly isOptional: boolean;
  readonly isReadonly: boolean;
  readonly annotations?: RawAnnotations;
}

interface RawIndexSignature {
  readonly parameter: RawEffectAST;
  readonly type: RawEffectAST;
  readonly isReadonly: boolean;
}

interface RawTupleElement {
  readonly type: RawEffectAST;
  readonly isOptional: boolean;
}

interface RawTupleRest {
  readonly type: RawEffectAST;
}

interface RawPropertySignatureTransformation {
  readonly from: PropertyKey;
  readonly to: PropertyKey;
  readonly decode: (o: unknown) => unknown;
  readonly encode: (o: unknown) => unknown;
}

interface RawTransformationKind {
  readonly _tag: string;
  readonly decode?: (...args: unknown[]) => unknown;
  readonly encode?: (...args: unknown[]) => unknown;
  readonly propertySignatureTransformations?: ReadonlyArray<RawPropertySignatureTransformation>;
}

interface RawEffectAST {
  readonly _tag: string;
  readonly annotations?: RawAnnotations;
  readonly literal?: unknown;
  readonly enums?: ReadonlyArray<readonly [string, string | number]>;
  readonly propertySignatures?: ReadonlyArray<RawPropertySignature>;
  readonly indexSignatures?: ReadonlyArray<RawIndexSignature>;
  readonly elements?: ReadonlyArray<RawTupleElement>;
  readonly rest?: ReadonlyArray<RawTupleRest>;
  readonly types?: ReadonlyArray<RawEffectAST>;
  readonly from?: RawEffectAST;
  readonly to?: RawEffectAST;
  readonly transformation?: RawTransformationKind;
  readonly filter?: (...args: unknown[]) => unknown;
  readonly f?: () => RawEffectAST;
  readonly typeParameters?: ReadonlyArray<RawEffectAST>;
}

export interface EffectExtractOptions {
  /**
   * Which side of the schema to extract:
   * - "decode" (default): Encoded -> Type (for Schema.decodeUnknownSync / compile)
   * - "type": Type-side validation only (for Schema.is / Schema.asserts)
   */
  readonly side?: "decode" | "type";
  /**
   * Excess property behavior on Struct / Record (default: "ignore", matching Effect v3).
   */
  readonly onExcessProperty?: "ignore" | "error" | "preserve";
}

function fail(path: string, message: string): never {
  throw new TurboSchemaCompileError(path, message, "@turboschema/effect");
}

function isRawAST(val: unknown): val is RawEffectAST {
  return (
    typeof val === "object" &&
    val !== null &&
    "_tag" in val &&
    typeof Reflect.get(val, "_tag") === "string"
  );
}

export function isEffectSchema(val: unknown): boolean {
  if ((typeof val !== "object" && typeof val !== "function") || val === null) return false;
  if (!(SCHEMA_TYPE_ID in val)) return false;
  return isRawAST(Reflect.get(val, "ast"));
}

function getRootAST(schema: unknown): RawEffectAST {
  if ((typeof schema === "object" || typeof schema === "function") && schema !== null && SCHEMA_TYPE_ID in schema) {
    const ast: unknown = Reflect.get(schema, "ast");
    if (isRawAST(ast)) return ast;
  }
  if (isRawAST(schema)) return schema;
  fail("$", "input is not an Effect Schema (v3) instance");
}

function getAnn(ast: RawEffectAST, key: symbol): unknown {
  return ast.annotations ? ast.annotations[key] : undefined;
}

function getJsonSchemaProp(ast: RawEffectAST, key: string): unknown {
  const js = getAnn(ast, ANN_JSON_SCHEMA);
  return typeof js === "object" && js !== null ? Reflect.get(js, key) : undefined;
}

function getObjProp(obj: unknown, key: string): unknown {
  return typeof obj === "object" && obj !== null ? Reflect.get(obj, key) : undefined;
}

function isPrimitiveLiteral(v: unknown): v is PrimitiveLiteral {
  return (
    v === null ||
    v === undefined ||
    typeof v === "string" ||
    typeof v === "number" ||
    typeof v === "boolean" ||
    typeof v === "bigint"
  );
}

function isDeepEqualConst(a: ConstExprIR, b: ConstExprIR): boolean {
  if (a.kind !== b.kind) return false;
  switch (a.kind) {
    case "primitive":
      return b.kind === "primitive" && Object.is(a.value, b.value);
    case "date":
      return b.kind === "date" && Object.is(a.ms, b.ms);
    case "array":
      return (
        b.kind === "array" &&
        a.items.length === b.items.length &&
        a.items.every((item, i) => {
          const bi = b.items[i];
          return bi !== undefined && isDeepEqualConst(item, bi);
        })
      );
    case "object":
      return (
        b.kind === "object" &&
        a.entries.length === b.entries.length &&
        a.entries.every(([ak, av], i) => {
          const be = b.entries[i];
          return be !== undefined && ak === be[0] && isDeepEqualConst(av, be[1]);
        })
      );
    case "closure":
      return false;
  }
}

interface EffectOptionShape {
  readonly _tag: "None" | "Some";
  readonly value?: unknown;
}

function makePlainNone(): Record<PropertyKey, unknown> {
  return { [OPTION_TYPE_ID]: { _A: (x: never) => x }, _tag: "None" };
}

function makePlainSome(value: unknown): Record<PropertyKey, unknown> {
  return { [OPTION_TYPE_ID]: { _A: (x: never) => x }, _tag: "Some", value };
}

function asOptionResult(val: unknown): EffectOptionShape | null {
  if (typeof val !== "object" || val === null) return null;
  const tag = Reflect.get(val, "_tag");
  if (tag === "None") return { _tag: "None" };
  if (tag === "Some" && "value" in val) {
    return { _tag: "Some", value: Reflect.get(val, "value") };
  }
  return null;
}

function stripNullAndUndefinedFromAST(
  ast: RawEffectAST,
  stripNull: boolean,
  stripUndefined: boolean,
): RawEffectAST | null {
  if (ast._tag === "Union" && Array.isArray(ast.types)) {
    const remaining = ast.types.filter((t) => {
      if (stripUndefined && t._tag === "UndefinedKeyword") return false;
      if (stripNull && t._tag === "Literal" && t.literal === null) return false;
      return true;
    });
    if (remaining.length === 0) return null;
    if (remaining.length === 1) return remaining[0] ?? null;
    return { ...ast, types: remaining };
  }
  if (stripUndefined && ast._tag === "UndefinedKeyword") return null;
  if (stripNull && ast._tag === "Literal" && ast.literal === null) return null;
  return ast;
}

function astAllowsNull(ast: RawEffectAST): boolean {
  if (ast._tag === "Literal" && ast.literal === null) return true;
  if (ast._tag === "Union" && Array.isArray(ast.types)) {
    return ast.types.some((t) => t._tag === "Literal" && t.literal === null);
  }
  return false;
}

function astAllowsUndefined(ast: RawEffectAST): boolean {
  if (ast._tag === "UndefinedKeyword") return true;
  if (ast._tag === "Union" && Array.isArray(ast.types)) {
    return ast.types.some((t) => t._tag === "UndefinedKeyword");
  }
  return false;
}

type OptionalWithDecode =
  | {
      readonly kind: "omit_null";
      readonly exact: boolean;
    }
  | {
      readonly kind: "default";
      readonly exact: boolean;
      readonly nullAsDefault: boolean;
      readonly value: ConstExprIR;
    };

function classifyPropertyTransformation(
  pst: RawPropertySignatureTransformation,
  fromPs: RawPropertySignature,
  toPs: RawPropertySignature,
  path: string,
): OptionalWithDecode {
  if (typeof pst.from !== "string" || pst.from !== pst.to) {
    fail(path, "property key renaming (Schema.fromKey) is not supported AOT");
  }

  const sentinel = Symbol("turboschema.effect.probe");
  const probeObj = Object.freeze({ __probe: true });

  let rNone1: EffectOptionShape | null;
  let rUndef: EffectOptionShape | null;
  let rNull: EffectOptionShape | null;
  let rSentinel: EffectOptionShape | null;
  let rObj: EffectOptionShape | null;
  try {
    rNone1 = asOptionResult(pst.decode(makePlainNone()));
    rUndef = asOptionResult(pst.decode(makePlainSome(undefined)));
    rNull = asOptionResult(pst.decode(makePlainSome(null)));
    rSentinel = asOptionResult(pst.decode(makePlainSome(sentinel)));
    rObj = asOptionResult(pst.decode(makePlainSome(probeObj)));
  } catch (err) {
    fail(
      path,
      `custom property signature transformation cannot be compiled AOT (${err instanceof Error ? err.message : String(err)})`,
    );
  }

  if (!rNone1 || !rUndef || !rNull || !rSentinel || !rObj) {
    fail(path, "unrecognized property signature transformation cannot be compiled AOT");
  }

  // Non-nullish values MUST pass through strictly unchanged (rejects custom mappers!)
  if (
    rSentinel._tag !== "Some" ||
    rSentinel.value !== sentinel ||
    rObj._tag !== "Some" ||
    rObj.value !== probeObj
  ) {
    fail(path, "custom property signature transformation closure cannot be compiled AOT");
  }

  // Case 1: Schema.optionalWith(S, { nullable: true, exact? }) (no default)
  if (rNone1._tag === "None" && rNull._tag === "None" && toPs.isOptional) {
    if (rUndef._tag !== "Some" || rUndef.value !== undefined) {
      fail(path, "unrecognized optional property transformation cannot be compiled AOT");
    }
    // Verify encode is identity (Option -> Option)
    let encNone: EffectOptionShape | null = null;
    let encSome: EffectOptionShape | null = null;
    try {
      encNone = asOptionResult(pst.encode(makePlainNone()));
      encSome = asOptionResult(pst.encode(makePlainSome(sentinel)));
    } catch {
      fail(path, "custom optional property encoder cannot be compiled AOT");
    }
    if (
      !encNone ||
      encNone._tag !== "None" ||
      !encSome ||
      encSome._tag !== "Some" ||
      encSome.value !== sentinel
    ) {
      fail(path, "custom optional property transformation cannot be compiled AOT");
    }
    return { kind: "omit_null", exact: !astAllowsUndefined(fromPs.type) };
  }

  // Case 2: Schema.optionalWith(S, { default: () => D, exact?, nullable? })
  if (rNone1._tag === "Some" && !toPs.isOptional) {
    // Verify encode is Option.flatMap(Option.some) (Some(v) -> Some(v), None -> None)
    let encSome: EffectOptionShape | null = null;
    let encNone: EffectOptionShape | null = null;
    try {
      encSome = asOptionResult(pst.encode(makePlainSome(sentinel)));
      encNone = asOptionResult(pst.encode(makePlainNone()));
    } catch {
      fail(path, "custom property transformation encoder cannot be compiled AOT");
    }
    if (
      !encNone ||
      encNone._tag !== "None" ||
      !encSome ||
      encSome._tag !== "Some" ||
      encSome.value !== sentinel
    ) {
      fail(path, "custom property transformation cannot be compiled AOT");
    }

    // Re-evaluate default thunk to detect non-deterministic dynamic defaults (e.g. Math.random())
    let rNone2: EffectOptionShape | null;
    try {
      rNone2 = asOptionResult(pst.decode(makePlainNone()));
    } catch (err) {
      fail(
        path,
        `dynamic default callback threw during AOT evaluation (${err instanceof Error ? err.message : String(err)})`,
      );
    }
    if (!rNone2 || rNone2._tag !== "Some") {
      fail(path, "non-deterministic default callback cannot be compiled AOT");
    }

    const c1 = serializeConstValue(rNone1.value, `${path}(default)`);
    const c2 = serializeConstValue(rNone2.value, `${path}(default)`);
    if (!isDeepEqualConst(c1, c2)) {
      fail(
        path,
        "non-deterministic default callback (returned different values on repeated evaluation) cannot be compiled AOT",
      );
    }

    let exact: boolean;
    if (rUndef._tag === "Some" && rUndef.value === undefined) {
      exact = true;
    } else if (
      rUndef._tag === "Some" &&
      isDeepEqualConst(serializeConstValue(rUndef.value, `${path}(default)`), c1)
    ) {
      exact = false;
    } else {
      fail(path, "unrecognized default property transformation cannot be compiled AOT");
    }

    let nullAsDefault: boolean;
    if (rNull._tag === "Some" && rNull.value === null) {
      nullAsDefault = false;
    } else if (
      rNull._tag === "Some" &&
      isDeepEqualConst(serializeConstValue(rNull.value, `${path}(default)`), c1)
    ) {
      nullAsDefault = true;
    } else {
      fail(path, "unrecognized nullable default property transformation cannot be compiled AOT");
    }

    return { kind: "default", exact, nullAsDefault, value: c1 };
  }

  fail(path, "unsupported Effect property signature transformation cannot be compiled AOT");
}

function applyStringRefinement(
  refAst: RawEffectAST,
  checks: StringCheckIR[],
  path: string,
): boolean {
  const sid = getAnn(refAst, ANN_SCHEMA_ID);
  if (sid === SID_MIN_LENGTH) {
    const min = getJsonSchemaProp(refAst, "minLength");
    if (typeof min !== "number") fail(path, "malformed minLength refinement annotation");
    checks.push({ kind: "min_length", min });
    return true;
  }
  if (sid === SID_MAX_LENGTH) {
    const max = getJsonSchemaProp(refAst, "maxLength");
    if (typeof max !== "number") fail(path, "malformed maxLength refinement annotation");
    checks.push({ kind: "max_length", max });
    return true;
  }
  if (sid === SID_LENGTH) {
    const min = getJsonSchemaProp(refAst, "minLength");
    const max = getJsonSchemaProp(refAst, "maxLength");
    if (typeof min !== "number" || typeof max !== "number") {
      fail(path, "malformed length refinement annotation");
    }
    if (min === max) {
      checks.push({ kind: "length_equals", length: min });
    } else {
      checks.push({ kind: "min_length", min });
      checks.push({ kind: "max_length", max });
    }
    return true;
  }
  if (sid === SID_PATTERN || sid === SID_UUID || sid === SID_ULID) {
    const patternAnn = getAnn(refAst, SID_PATTERN);
    const regex = getObjProp(patternAnn, "regex");
    if (!(regex instanceof RegExp)) {
      fail(path, "malformed pattern refinement annotation (missing RegExp)");
    }
    const format = sid === SID_UUID ? "uuid" : sid === SID_ULID ? "ulid" : "pattern";
    checks.push({ kind: "regex", pattern: toRegexSpec(regex, path), format });
    return true;
  }
  if (sid === SID_STARTS_WITH) {
    const prefix = getObjProp(getAnn(refAst, SID_STARTS_WITH), "startsWith");
    if (typeof prefix !== "string") fail(path, "malformed startsWith refinement annotation");
    checks.push({ kind: "starts_with", prefix });
    return true;
  }
  if (sid === SID_ENDS_WITH) {
    const suffix = getObjProp(getAnn(refAst, SID_ENDS_WITH), "endsWith");
    if (typeof suffix !== "string") fail(path, "malformed endsWith refinement annotation");
    checks.push({ kind: "ends_with", suffix });
    return true;
  }
  if (sid === SID_INCLUDES) {
    const needle = getObjProp(getAnn(refAst, SID_INCLUDES), "includes");
    if (typeof needle !== "string") fail(path, "malformed includes refinement annotation");
    checks.push({ kind: "includes", needle, position: undefined });
    return true;
  }
  if (sid === SID_TRIMMED) {
    checks.push({ kind: "string_pred", pred: "trimmed" });
    return true;
  }
  if (sid === SID_LOWERCASED) {
    checks.push({ kind: "string_pred", pred: "lowercased" });
    return true;
  }
  if (sid === SID_UPPERCASED) {
    checks.push({ kind: "string_pred", pred: "uppercased" });
    return true;
  }
  if (sid === SID_CAPITALIZED) {
    checks.push({ kind: "string_pred", pred: "capitalized" });
    return true;
  }
  if (sid === SID_UNCAPITALIZED) {
    checks.push({ kind: "string_pred", pred: "uncapitalized" });
    return true;
  }
  return false;
}

interface NumberFlags {
  allowInfinity: boolean;
  allowNaN: boolean;
}

function applyNumberRefinement(
  refAst: RawEffectAST,
  checks: NumberCheckIR[],
  flags: NumberFlags,
  path: string,
): boolean {
  const sid = getAnn(refAst, ANN_SCHEMA_ID);
  if (sid === SID_INT) {
    flags.allowInfinity = false;
    flags.allowNaN = false;
    checks.push({ kind: "format", format: "safeint" });
    return true;
  }
  if (sid === SID_FINITE || sid === SID_JSON_NUMBER) {
    flags.allowInfinity = false;
    flags.allowNaN = false;
    return true;
  }
  if (sid === SID_NON_NAN) {
    flags.allowNaN = false;
    return true;
  }
  if (sid === SID_GREATER_THAN) {
    const val = getJsonSchemaProp(refAst, "exclusiveMinimum");
    if (typeof val !== "number") fail(path, "malformed greaterThan refinement annotation");
    checks.push({ kind: "gt", value: val, inclusive: false });
    return true;
  }
  if (sid === SID_GREATER_THAN_OR_EQUAL_TO) {
    const val = getJsonSchemaProp(refAst, "minimum");
    if (typeof val !== "number") {
      fail(path, "malformed greaterThanOrEqualTo refinement annotation");
    }
    checks.push({ kind: "gt", value: val, inclusive: true });
    return true;
  }
  if (sid === SID_LESS_THAN) {
    const val = getJsonSchemaProp(refAst, "exclusiveMaximum");
    if (typeof val !== "number") fail(path, "malformed lessThan refinement annotation");
    checks.push({ kind: "lt", value: val, inclusive: false });
    return true;
  }
  if (sid === SID_LESS_THAN_OR_EQUAL_TO) {
    const val = getJsonSchemaProp(refAst, "maximum");
    if (typeof val !== "number") fail(path, "malformed lessThanOrEqualTo refinement annotation");
    checks.push({ kind: "lt", value: val, inclusive: true });
    return true;
  }
  if (sid === SID_BETWEEN) {
    const min = getJsonSchemaProp(refAst, "minimum");
    const max = getJsonSchemaProp(refAst, "maximum");
    if (typeof min !== "number" || typeof max !== "number") {
      fail(path, "malformed between refinement annotation");
    }
    checks.push({ kind: "gt", value: min, inclusive: true });
    checks.push({ kind: "lt", value: max, inclusive: true });
    return true;
  }
  if (sid === SID_MULTIPLE_OF) {
    const val = getJsonSchemaProp(refAst, "multipleOf");
    if (typeof val !== "number") fail(path, "malformed multipleOf refinement annotation");
    checks.push({ kind: "multiple_of", value: val, decimalFixed: true });
    return true;
  }
  return false;
}

function applyBigIntRefinement(
  refAst: RawEffectAST,
  checks: BigIntCheckIR[],
  path: string,
): boolean {
  const sid = getAnn(refAst, ANN_SCHEMA_ID);
  if (sid === SID_GT_BIGINT) {
    const min = getObjProp(getAnn(refAst, SID_GT_BIGINT), "min");
    if (typeof min !== "bigint") fail(path, "malformed greaterThanBigInt annotation");
    checks.push({ kind: "gt", value: min, inclusive: false });
    return true;
  }
  if (sid === SID_GTE_BIGINT) {
    const min = getObjProp(getAnn(refAst, SID_GTE_BIGINT), "min");
    if (typeof min !== "bigint") fail(path, "malformed greaterThanOrEqualToBigInt annotation");
    checks.push({ kind: "gt", value: min, inclusive: true });
    return true;
  }
  if (sid === SID_LT_BIGINT) {
    const max = getObjProp(getAnn(refAst, SID_LT_BIGINT), "max");
    if (typeof max !== "bigint") fail(path, "malformed lessThanBigInt annotation");
    checks.push({ kind: "lt", value: max, inclusive: false });
    return true;
  }
  if (sid === SID_LTE_BIGINT) {
    const max = getObjProp(getAnn(refAst, SID_LTE_BIGINT), "max");
    if (typeof max !== "bigint") fail(path, "malformed lessThanOrEqualToBigInt annotation");
    checks.push({ kind: "lt", value: max, inclusive: true });
    return true;
  }
  if (sid === SID_BETWEEN_BIGINT) {
    const ann = getAnn(refAst, SID_BETWEEN_BIGINT);
    const min = getObjProp(ann, "min");
    const max = getObjProp(ann, "max");
    if (typeof min !== "bigint" || typeof max !== "bigint") {
      fail(path, "malformed betweenBigInt annotation");
    }
    checks.push({ kind: "gt", value: min, inclusive: true });
    checks.push({ kind: "lt", value: max, inclusive: true });
    return true;
  }
  return false;
}

function applyDateRefinement(
  refAst: RawEffectAST,
  checks: DateCheckIR[],
  flags: { allowInvalid: boolean },
  path: string,
): boolean {
  const sid = getAnn(refAst, ANN_SCHEMA_ID);
  if (sid === SID_VALID_DATE) {
    flags.allowInvalid = false;
    return true;
  }
  if (sid === SID_GT_DATE) {
    const min = getObjProp(getAnn(refAst, SID_GT_DATE), "min");
    if (!(min instanceof Date)) fail(path, "malformed greaterThanDate annotation");
    checks.push({ kind: "gt", valueMs: min.getTime(), inclusive: false });
    return true;
  }
  if (sid === SID_GTE_DATE) {
    const min = getObjProp(getAnn(refAst, SID_GTE_DATE), "min");
    if (!(min instanceof Date)) fail(path, "malformed greaterThanOrEqualToDate annotation");
    checks.push({ kind: "gt", valueMs: min.getTime(), inclusive: true });
    return true;
  }
  if (sid === SID_LT_DATE) {
    const max = getObjProp(getAnn(refAst, SID_LT_DATE), "max");
    if (!(max instanceof Date)) fail(path, "malformed lessThanDate annotation");
    checks.push({ kind: "lt", valueMs: max.getTime(), inclusive: false });
    return true;
  }
  if (sid === SID_LTE_DATE) {
    const max = getObjProp(getAnn(refAst, SID_LTE_DATE), "max");
    if (!(max instanceof Date)) fail(path, "malformed lessThanOrEqualToDate annotation");
    checks.push({ kind: "lt", valueMs: max.getTime(), inclusive: true });
    return true;
  }
  if (sid === SID_BETWEEN_DATE) {
    const ann = getAnn(refAst, SID_BETWEEN_DATE);
    const min = getObjProp(ann, "min");
    const max = getObjProp(ann, "max");
    if (!(min instanceof Date) || !(max instanceof Date)) {
      fail(path, "malformed betweenDate annotation");
    }
    checks.push({ kind: "gt", valueMs: min.getTime(), inclusive: true });
    checks.push({ kind: "lt", valueMs: max.getTime(), inclusive: true });
    return true;
  }
  return false;
}

function applyArrayRefinement(
  refAst: RawEffectAST,
  checks: LengthCheckIR[],
  path: string,
): boolean {
  const sid = getAnn(refAst, ANN_SCHEMA_ID);
  if (sid === SID_MIN_ITEMS) {
    const min = getJsonSchemaProp(refAst, "minItems");
    if (typeof min !== "number") fail(path, "malformed minItems refinement annotation");
    checks.push({ kind: "min_length", min });
    return true;
  }
  if (sid === SID_MAX_ITEMS) {
    const max = getJsonSchemaProp(refAst, "maxItems");
    if (typeof max !== "number") fail(path, "malformed maxItems refinement annotation");
    checks.push({ kind: "max_length", max });
    return true;
  }
  if (sid === SID_ITEMS_COUNT) {
    const len = getJsonSchemaProp(refAst, "minItems");
    if (typeof len !== "number") fail(path, "malformed itemsCount refinement annotation");
    checks.push({ kind: "length_equals", length: len });
    return true;
  }
  return false;
}

function isDateFromSelfAST(ast: RawEffectAST): boolean {
  return ast._tag === "Declaration" && getAnn(ast, ANN_SCHEMA_ID) === SID_DATE_FROM_SELF;
}

function extractBuiltinFinalTransform(
  ast: RawEffectAST,
  path: string,
): IRNode {
  const from = ast.from;
  const to = ast.to;
  if (!from || !to) fail(path, "malformed Transformation AST");

  const id = getAnn(ast, ANN_IDENTIFIER);
  const sid = getAnn(ast, ANN_SCHEMA_ID);
  const fromDesc = getAnn(from, ANN_DESCRIPTION);
  const toSid = getAnn(to, ANN_SCHEMA_ID);

  if (sid === SID_PARSE_JSON && from._tag === "StringKeyword" && to._tag === "UnknownKeyword") {
    return { kind: "builtin_transform", op: "parse_json" };
  }

  if (from._tag === "StringKeyword") {
    if (id === "Trim" || (fromDesc === "a string that will be trimmed" && toSid === SID_TRIMMED)) {
      return {
        kind: "string",
        coerce: false,
        checks: [{ kind: "overwrite", op: "trim" }],
        lengthUnit: "utf16",
      };
    }
    if (
      id === "Lowercase" ||
      (fromDesc === "a string that will be converted to lowercase" && toSid === SID_LOWERCASED)
    ) {
      return {
        kind: "string",
        coerce: false,
        checks: [{ kind: "overwrite", op: "toLowerCase" }],
        lengthUnit: "utf16",
      };
    }
    if (
      id === "Uppercase" ||
      (fromDesc === "a string that will be converted to uppercase" && toSid === SID_UPPERCASED)
    ) {
      return {
        kind: "string",
        coerce: false,
        checks: [{ kind: "overwrite", op: "toUpperCase" }],
        lengthUnit: "utf16",
      };
    }
    if (
      id === "Capitalize" ||
      (fromDesc === "a string that will be converted to a capitalized format" &&
        toSid === SID_CAPITALIZED)
    ) {
      return {
        kind: "string",
        coerce: false,
        checks: [{ kind: "overwrite", op: "capitalize" }],
        lengthUnit: "utf16",
      };
    }
    if (
      id === "Uncapitalize" ||
      (fromDesc === "a string that will be converted to an uncapitalized format" &&
        toSid === SID_UNCAPITALIZED)
    ) {
      return {
        kind: "string",
        coerce: false,
        checks: [{ kind: "overwrite", op: "uncapitalize" }],
        lengthUnit: "utf16",
      };
    }
    if (
      (id === "NumberFromString" || fromDesc === "a string to be decoded into a number") &&
      to._tag === "NumberKeyword"
    ) {
      return { kind: "builtin_transform", op: "number_from_string" };
    }
    if (
      (id === "DateFromString" || fromDesc === "a string to be decoded into a Date") &&
      isDateFromSelfAST(to)
    ) {
      return { kind: "builtin_transform", op: "date_from_string" };
    }
  }

  if (
    from._tag === "NumberKeyword" &&
    (id === "DateFromNumber" || fromDesc === "a number to be decoded into a Date") &&
    isDateFromSelfAST(to)
  ) {
    return { kind: "builtin_transform", op: "date_from_number" };
  }

  fail(
    path,
    `unsupported Effect transformation${typeof id === "string" ? ` '${id}'` : ""} (arbitrary Schema.transform closures cannot be compiled AOT)`,
  );
}

export function extractEffectIR(
  schema: unknown,
  options: EffectExtractOptions = {},
): CompiledIR {
  const rootAst = getRootAST(schema);
  const rootSide = options.side ?? "decode";
  const onExcessProperty = options.onExcessProperty ?? "ignore";

  const nodes: Array<IRNode | undefined> = [];
  const decodeSeen = new Map<RawEffectAST, NodeId>();
  const typeSeen = new Map<RawEffectAST, NodeId>();

  function alloc(node: IRNode): NodeId {
    const id = nodes.length;
    nodes.push(node);
    return id;
  }

  function reserve(): NodeId {
    const id = nodes.length;
    nodes.push(undefined);
    return id;
  }

  function visit(ast: RawEffectAST, path: string, curSide: "decode" | "type" = rootSide): NodeId {
    const seen = curSide === "type" ? typeSeen : decodeSeen;
    const existing = seen.get(ast);
    if (existing !== undefined) return existing;

    // Handle recursive Suspend nodes without losing cycle identity
    if (ast._tag === "Suspend") {
      if (typeof ast.f !== "function") {
        fail(path, "malformed Suspend AST (missing thunk)");
      }
      const id = reserve();
      seen.set(ast, id);
      const target = ast.f();
      if (!isRawAST(target)) {
        fail(path, "Suspend thunk did not return a valid Effect AST");
      }
      const existingTarget = seen.get(target);
      if (existingTarget !== undefined) {
        seen.set(ast, existingTarget);
        if (nodes.length - 1 === id) nodes.pop();
        return existingTarget;
      }
      const node = buildNode(target, path, id, curSide);
      nodes[id] = node;
      return id;
    }

    const id = reserve();
    seen.set(ast, id);
    const node = buildNode(ast, path, id, curSide);
    nodes[id] = node;
    return id;
  }

  function buildRefinementChain(
    ast: RawEffectAST,
    path: string,
    curSide: "decode" | "type",
  ): IRNode {
    const chain: RawEffectAST[] = [];
    let base: RawEffectAST = ast;
    while (base._tag === "Refinement" || (curSide === "type" && base._tag === "Transformation")) {
      if (base._tag === "Refinement") {
        chain.push(base);
        if (!base.from) fail(path, "malformed Refinement AST (missing from)");
        base = base.from;
      } else {
        if (!base.to) fail(path, "malformed Transformation AST (missing to)");
        base = base.to;
      }
    }
    chain.reverse(); // inner-to-outer evaluation order

    const effectiveBase = base;

    if (effectiveBase._tag === "StringKeyword") {
      const checks: StringCheckIR[] = [];
      for (const ref of chain) {
        if (!applyStringRefinement(ref, checks, path)) {
          fail(
            path,
            "unsupported Effect string filter/refinement (custom Schema.filter predicates cannot be compiled AOT)",
          );
        }
      }
      return { kind: "string", coerce: false, checks, lengthUnit: "utf16" };
    }

    if (effectiveBase._tag === "NumberKeyword") {
      const checks: NumberCheckIR[] = [];
      const flags: NumberFlags = { allowInfinity: true, allowNaN: true };
      for (const ref of chain) {
        if (!applyNumberRefinement(ref, checks, flags, path)) {
          fail(
            path,
            "unsupported Effect number filter/refinement (custom Schema.filter predicates cannot be compiled AOT)",
          );
        }
      }
      return {
        kind: "number",
        coerce: false,
        checks,
        allowInfinity: flags.allowInfinity,
        allowNaN: flags.allowNaN,
      };
    }

    if (effectiveBase._tag === "BigIntKeyword") {
      const checks: BigIntCheckIR[] = [];
      for (const ref of chain) {
        if (!applyBigIntRefinement(ref, checks, path)) {
          fail(
            path,
            "unsupported Effect bigint filter/refinement (custom Schema.filter predicates cannot be compiled AOT)",
          );
        }
      }
      return { kind: "bigint", coerce: false, checks };
    }

    if (isDateFromSelfAST(effectiveBase)) {
      const checks: DateCheckIR[] = [];
      const flags = { allowInvalid: true };
      for (const ref of chain) {
        if (!applyDateRefinement(ref, checks, flags, path)) {
          fail(
            path,
            "unsupported Effect Date filter/refinement (custom Schema.filter predicates cannot be compiled AOT)",
          );
        }
      }
      return { kind: "date", coerce: false, checks, allowInvalid: flags.allowInvalid };
    }

    if (effectiveBase._tag === "TupleType") {
      const baseNode = buildTupleType(effectiveBase, path, curSide);
      if (baseNode.kind === "array") {
        const checks: LengthCheckIR[] = [...baseNode.checks];
        for (const ref of chain) {
          if (!applyArrayRefinement(ref, checks, path)) {
            fail(
              path,
              "unsupported Effect array filter/refinement (custom Schema.filter predicates cannot be compiled AOT)",
            );
          }
        }
        return { ...baseNode, checks };
      }
      fail(
        path,
        "unsupported Effect tuple filter/refinement (custom Schema.filter predicates cannot be compiled AOT)",
      );
    }

    // Refinement layered on top of a Transformation (e.g. Schema.Date = DateFromString.pipe(validDate()),
    // Schema.FiniteFromString = NumberFromString.pipe(finite()), Schema.Trim.pipe(minLength(1)))
    if (curSide === "decode" && base._tag === "Transformation") {
      const inId = visit(base, `${path}(from)`, curSide);
      const inNode = nodes[inId];
      const outBase = unwrapTypeAST(base);

      if (inNode?.kind === "string" && outBase._tag === "StringKeyword") {
        const checks: StringCheckIR[] = [...inNode.checks];
        for (const ref of chain) {
          if (!applyStringRefinement(ref, checks, path)) {
            fail(
              path,
              "unsupported Effect string filter/refinement (custom Schema.filter predicates cannot be compiled AOT)",
            );
          }
        }
        return { kind: "string", coerce: false, checks, lengthUnit: "utf16" };
      }

      if (outBase._tag === "StringKeyword") {
        const checks: StringCheckIR[] = [];
        for (const ref of chain) {
          if (!applyStringRefinement(ref, checks, path)) {
            fail(path, "unsupported Effect string filter/refinement cannot be compiled AOT");
          }
        }
        const outId = alloc({ kind: "string", coerce: false, checks, lengthUnit: "utf16" });
        return { kind: "pipe", in: inId, out: outId };
      }

      if (outBase._tag === "NumberKeyword") {
        const checks: NumberCheckIR[] = [];
        const flags: NumberFlags = { allowInfinity: true, allowNaN: true };
        for (const ref of chain) {
          if (!applyNumberRefinement(ref, checks, flags, path)) {
            fail(path, "unsupported Effect number filter/refinement cannot be compiled AOT");
          }
        }
        const outId = alloc({
          kind: "number",
          coerce: false,
          checks,
          allowInfinity: flags.allowInfinity,
          allowNaN: flags.allowNaN,
        });
        return { kind: "pipe", in: inId, out: outId };
      }

      if (isDateFromSelfAST(outBase)) {
        const checks: DateCheckIR[] = [];
        const flags = { allowInvalid: true };
        for (const ref of chain) {
          if (!applyDateRefinement(ref, checks, flags, path)) {
            fail(path, "unsupported Effect Date filter/refinement cannot be compiled AOT");
          }
        }
        const outId = alloc({
          kind: "date",
          coerce: false,
          checks,
          allowInvalid: flags.allowInvalid,
        });
        return { kind: "pipe", in: inId, out: outId };
      }
    }

    fail(
      path,
      `unsupported Effect Refinement over '${effectiveBase._tag}' (custom Schema.filter predicates cannot be compiled AOT)`,
    );
  }

  function unwrapTypeAST(ast: RawEffectAST): RawEffectAST {
    let cur = ast;
    while (cur._tag === "Transformation" || cur._tag === "Refinement") {
      if (cur._tag === "Transformation") {
        if (!cur.to) break;
        cur = cur.to;
      } else {
        if (!cur.from) break;
        cur = cur.from;
      }
    }
    return cur;
  }

  function buildTupleType(
    ast: RawEffectAST,
    path: string,
    curSide: "decode" | "type",
  ): IRNode {
    const elements = ast.elements ?? [];
    const rest = ast.rest ?? [];

    if (rest.length > 1) {
      fail(path, "Effect tuples with post-rest elements are not supported AOT");
    }

    if (elements.length === 0 && rest.length === 1) {
      const restItem = rest[0];
      if (!restItem) fail(path, "malformed TupleType rest");
      return { kind: "array", element: visit(restItem.type, `${path}[]`, curSide), checks: [] };
    }

    if (
      elements.length === 1 &&
      rest.length === 1 &&
      elements[0] &&
      rest[0] &&
      !elements[0].isOptional &&
      elements[0].type === rest[0].type
    ) {
      return {
        kind: "array",
        element: visit(rest[0].type, `${path}[]`, curSide),
        checks: [{ kind: "min_length", min: 1 }],
      };
    }

    let seenOptional = false;
    const items: NodeId[] = [];
    for (const [i, el] of elements.entries()) {
      if (el.isOptional) {
        seenOptional = true;
        const inner = visit(el.type, `${path}[${i}]`, curSide);
        items.push(alloc({ kind: "optional", inner, exact: true }));
      } else {
        if (seenOptional) {
          fail(path, "required tuple element after optional element is not supported AOT");
        }
        items.push(visit(el.type, `${path}[${i}]`, curSide));
      }
    }

    if (seenOptional && rest.length > 0) {
      fail(path, "tuple with both optional elements and rest is not supported AOT");
    }

    const restItem = rest[0];
    const restId = restItem ? visit(restItem.type, `${path}[...rest]`, curSide) : null;
    return { kind: "tuple", items, rest: restId, explicitOptionalOnly: true };
  }

  function buildTypeLiteral(
    ast: RawEffectAST,
    path: string,
    curSide: "decode" | "type",
    propOverrides?: ReadonlyMap<string, NodeId>,
  ): IRNode {
    const pss = ast.propertySignatures ?? [];
    const iss = ast.indexSignatures ?? [];

    if (pss.length === 0 && iss.length === 0) {
      return { kind: "not_nullable" };
    }

    if (pss.length === 0 && iss.length === 1) {
      const ix = iss[0];
      if (!ix) fail(path, "malformed indexSignature");
      if (ix.parameter._tag === "SymbolKeyword" || ix.parameter._tag === "UniqueSymbol") {
        fail(path, "symbol-keyed Effect Record is not supported AOT");
      }
      const keyId = visit(ix.parameter, `${path}.<key>`, curSide);
      const valueId = visit(ix.type, `${path}.<value>`, curSide);
      return {
        kind: "record",
        key: keyId,
        value: valueId,
        partial: false,
        requiredKeys: null,
        looseObjectGuard: true,
        validateProtoKey: true,
        skipInvalidKeys: onExcessProperty === "ignore",
        preserveInvalidKeys: onExcessProperty === "preserve",
      };
    }

    if (pss.length === 0 && iss.length > 1) {
      fail(path, "multiple index signatures on Effect TypeLiteral are not supported AOT");
    }

    let mode: ObjectModeIR;
    if (iss.length === 0) {
      mode =
        onExcessProperty === "error"
          ? { kind: "strict" }
          : onExcessProperty === "preserve"
            ? { kind: "loose" }
            : { kind: "strip" };
    } else if (iss.length === 1 && iss[0]?.parameter._tag === "StringKeyword") {
      mode = {
        kind: "catchall",
        schema: visit(iss[0].type, `${path}.<rest>`, curSide),
        validateDeclaredProps: true,
      };
    } else {
      fail(
        path,
        "Struct combined with filtered or multiple index signatures is not supported AOT",
      );
    }

    const properties: ObjectPropertyIR[] = [];
    for (const ps of pss) {
      if (typeof ps.name !== "string") {
        fail(path, `symbol property key '${String(ps.name)}' on Struct is not supported AOT`);
      }
      const key = ps.name;
      const overrideId = propOverrides?.get(key);
      if (overrideId !== undefined) {
        properties.push({ key, schema: overrideId });
        continue;
      }

      const propPath = `${path}.${key}`;
      if (ps.isOptional) {
        if (ps.type._tag === "UndefinedKeyword") {
          const inner = alloc({ kind: "undefined" });
          properties.push({ key, schema: alloc({ kind: "optional", inner }) });
        } else if (astAllowsUndefined(ps.type)) {
          const stripped = stripNullAndUndefinedFromAST(ps.type, false, true);
          const inner = stripped
            ? visit(stripped, propPath, curSide)
            : alloc({ kind: "undefined" });
          properties.push({ key, schema: alloc({ kind: "optional", inner }) });
        } else {
          const inner = visit(ps.type, propPath, curSide);
          properties.push({ key, schema: alloc({ kind: "optional", inner, exact: true }) });
        }
      } else {
        properties.push({ key, schema: visit(ps.type, propPath, curSide) });
      }
    }

    return {
      kind: "object",
      mode,
      properties,
      ownKeysOnly: true,
      includeNonEnumOwnKeys: true,
      validateDeclaredProto: true,
      optionalOwnKeysOnly: true,
      allowMissingUndefinedRequired: curSide === "decode",
    };
  }

  function buildTypeLiteralTransformationTypeSide(ast: RawEffectAST, path: string): IRNode {
    const from = ast.from;
    const to = ast.to;
    const tr = ast.transformation;
    if (
      !from ||
      !to ||
      from._tag !== "TypeLiteral" ||
      to._tag !== "TypeLiteral" ||
      !tr?.propertySignatureTransformations
    ) {
      fail(path, "malformed TypeLiteralTransformation AST");
    }

    const toMap = new Map<string, RawPropertySignature>();
    for (const ps of to.propertySignatures ?? []) {
      if (typeof ps.name !== "string") {
        fail(path, `symbol property '${String(ps.name)}' is not supported AOT`);
      }
      toMap.set(ps.name, ps);
    }

    const pstSet = new Set<string>();
    for (const pst of tr.propertySignatureTransformations) {
      if (typeof pst.from !== "string" || pst.from !== pst.to) {
        fail(path, "property key renaming (Schema.fromKey) is not supported AOT");
      }
      pstSet.add(pst.from);
    }

    // Build Type-side property overrides from `ast.from` (preserving original Suspend object identity!)
    // combined with `ast.to`'s optionality and stripped null/undefined wrappers.
    const overrides = new Map<string, NodeId>();
    for (const fromPs of from.propertySignatures ?? []) {
      if (typeof fromPs.name !== "string") {
        fail(path, `symbol property '${String(fromPs.name)}' is not supported AOT`);
      }
      const key = fromPs.name;
      const toPs = toMap.get(key);
      if (!toPs) fail(`${path}.${key}`, "malformed property signature transformation");
      const propPath = `${path}.${key}`;

      if (!pstSet.has(key)) continue;

      const stripNull = astAllowsNull(fromPs.type) && !astAllowsNull(toPs.type);
      const stripUndef = astAllowsUndefined(fromPs.type) && !astAllowsUndefined(toPs.type);
      const stripped = stripNullAndUndefinedFromAST(fromPs.type, stripNull, stripUndef);
      const innerAst = stripped ?? toPs.type;

      if (toPs.isOptional) {
        if (innerAst._tag === "UndefinedKeyword") {
          const inner = alloc({ kind: "undefined" });
          overrides.set(key, alloc({ kind: "optional", inner }));
        } else if (astAllowsUndefined(toPs.type)) {
          const withoutUndef = stripNullAndUndefinedFromAST(innerAst, false, true);
          const inner = withoutUndef
            ? visit(withoutUndef, propPath, "type")
            : alloc({ kind: "undefined" });
          overrides.set(key, alloc({ kind: "optional", inner }));
        } else {
          const inner = visit(innerAst, propPath, "type");
          overrides.set(key, alloc({ kind: "optional", inner, exact: true }));
        }
      } else {
        overrides.set(key, visit(innerAst, propPath, "type"));
      }
    }

    return buildTypeLiteral(from, path, "type", overrides);
  }

  function buildTypeLiteralTransformation(ast: RawEffectAST, path: string): IRNode {
    const from = ast.from;
    const to = ast.to;
    const tr = ast.transformation;
    if (
      !from ||
      !to ||
      from._tag !== "TypeLiteral" ||
      to._tag !== "TypeLiteral" ||
      !tr?.propertySignatureTransformations
    ) {
      fail(path, "malformed TypeLiteralTransformation AST");
    }

    const fromMap = new Map<string, RawPropertySignature>();
    for (const ps of from.propertySignatures ?? []) {
      if (typeof ps.name !== "string") {
        fail(path, `symbol property '${String(ps.name)}' is not supported AOT`);
      }
      if (ps.name === "__proto__") {
        fail(path, 'declared "__proto__" property on TypeLiteralTransformation is not supported AOT');
      }
      fromMap.set(ps.name, ps);
    }
    const toMap = new Map<string, RawPropertySignature>();
    for (const ps of to.propertySignatures ?? []) {
      if (typeof ps.name !== "string") {
        fail(path, `symbol property '${String(ps.name)}' is not supported AOT`);
      }
      toMap.set(ps.name, ps);
    }

    const overrides = new Map<string, NodeId>();
    for (const pst of tr.propertySignatureTransformations) {
      if (typeof pst.from !== "string" || pst.from !== pst.to) {
        fail(path, "property key renaming (Schema.fromKey) is not supported AOT");
      }
      const key = pst.from;
      const fromPs = fromMap.get(key);
      const toPs = toMap.get(key);
      if (!fromPs || !toPs) {
        fail(`${path}.${key}`, "malformed property signature transformation");
      }
      const propPath = `${path}.${key}`;
      const classified = classifyPropertyTransformation(pst, fromPs, toPs, propPath);

      if (classified.kind === "omit_null") {
        const stripped = stripNullAndUndefinedFromAST(fromPs.type, true, !classified.exact);
        const innerId = stripped ? visit(stripped, propPath, "decode") : alloc({ kind: "never" });
        overrides.set(
          key,
          alloc({
            kind: "optional",
            inner: innerId,
            exact: classified.exact,
            omitNull: true,
          }),
        );
      } else {
        const stripped = stripNullAndUndefinedFromAST(
          fromPs.type,
          classified.nullAsDefault,
          !classified.exact,
        );
        const innerId = stripped ? visit(stripped, propPath, "decode") : alloc({ kind: "never" });
        const defId = alloc({
          kind: "default",
          inner: innerId,
          value: classified.value,
          exact: classified.exact,
          nullAsDefault: classified.nullAsDefault,
        });
        // Validate defaulted value against `to` type when `from` had a transformation
        if (stripped && stripped._tag === "Transformation") {
          const outId = visit(stripped, propPath, "type");
          overrides.set(key, alloc({ kind: "pipe", in: defId, out: outId }));
        } else {
          overrides.set(key, defId);
        }
      }
    }

    const fromNode = buildTypeLiteral(from, path, "decode", overrides);
    // When TypeLiteralTransformation also carries an index signature (e.g. Struct(fields, Record(...))),
    // Effect validates the post-transformation output (including defaulted properties!) against `to`'s index signature.
    const fromIss = from.indexSignatures ?? [];
    if (fromIss.length === 1 && fromIss[0]?.parameter._tag === "StringKeyword") {
      const inId = alloc(fromNode);
      const keyId = alloc({ kind: "string", coerce: false, checks: [], lengthUnit: "utf16" });
      const valId = visit(fromIss[0].type, `${path}.<rest>`, "type");
      const outId = alloc({
        kind: "record",
        key: keyId,
        value: valId,
        partial: false,
        requiredKeys: null,
        looseObjectGuard: true,
        validateProtoKey: true,
      });
      return { kind: "pipe", in: inId, out: outId };
    }
    return fromNode;
  }

  function buildNode(
    ast: RawEffectAST,
    path: string,
    _reservedId: NodeId,
    curSide: "decode" | "type",
  ): IRNode {
    switch (ast._tag) {
      case "StringKeyword":
        return { kind: "string", coerce: false, checks: [], lengthUnit: "utf16" };

      case "NumberKeyword":
        return {
          kind: "number",
          coerce: false,
          checks: [],
          allowInfinity: true,
          allowNaN: true,
        };

      case "BooleanKeyword":
        return { kind: "boolean", coerce: false };

      case "BigIntKeyword":
        return { kind: "bigint", coerce: false, checks: [] };

      case "UndefinedKeyword":
        return { kind: "undefined" };

      case "VoidKeyword":
        // Effect VoidKeyword accepts any value (ParseResult.js: VoidKeyword -> Either.right)
        return { kind: "unknown" };

      case "UnknownKeyword":
        return { kind: "unknown" };

      case "AnyKeyword":
        return { kind: "any" };

      case "NeverKeyword":
        return { kind: "never" };

      case "Literal":
        if (ast.literal === null) return { kind: "null" };
        if (!isPrimitiveLiteral(ast.literal)) {
          fail(path, `unsupported literal value of type '${typeof ast.literal}'`);
        }
        return { kind: "literal", values: [ast.literal] };

      case "Enums": {
        const entries = ast.enums ?? [];
        const values = entries.map(([, v]) => v);
        return { kind: "enum", values };
      }

      case "TypeLiteral":
        return buildTypeLiteral(ast, path, curSide);

      case "TupleType":
        return buildTupleType(ast, path, curSide);

      case "Union": {
        const types = ast.types ?? [];
        if (types.length === 0) return { kind: "never" };
        if (types.length === 1 && types[0]) return buildNode(types[0], path, _reservedId, curSide);

        // Collapse Union of pure primitive literals (e.g. Schema.Literal("a", "b", 1))
        const litVals: PrimitiveLiteral[] = [];
        let allLiterals = true;
        for (const t of types) {
          if (t._tag === "Literal" && isPrimitiveLiteral(t.literal)) {
            litVals.push(t.literal);
          } else {
            allLiterals = false;
            break;
          }
        }
        if (allLiterals) {
          return { kind: "literal", values: litVals };
        }

        // Collapse Schema.NullOr(T) -> nullable(T)
        if (types.length === 2) {
          const t0 = types[0];
          const t1 = types[1];
          if (t0 && t1) {
            if (t0._tag === "Literal" && t0.literal === null && t1._tag !== "Literal") {
              return { kind: "nullable", inner: visit(t1, path, curSide) };
            }
            if (t1._tag === "Literal" && t1.literal === null && t0._tag !== "Literal") {
              return { kind: "nullable", inner: visit(t0, path, curSide) };
            }
          }
        }

        const optionIds = types.map((t, i) => visit(t, `${path}|[${i}]`, curSide));
        const discriminator = tryBuildDiscriminator(nodes, optionIds);
        return { kind: "union", options: optionIds, discriminator };
      }

      case "Refinement":
        return buildRefinementChain(ast, path, curSide);

      case "Transformation": {
        if (curSide === "type") {
          if (ast.transformation?._tag === "TypeLiteralTransformation") {
            return buildTypeLiteralTransformationTypeSide(ast, path);
          }
          if (!ast.to) fail(path, "malformed Transformation AST (missing to)");
          return buildNode(ast.to, path, _reservedId, curSide);
        }
        const tr = ast.transformation;
        if (!tr) fail(path, "malformed Transformation AST (missing transformation)");
        switch (tr._tag) {
          case "ComposeTransformation": {
            if (!ast.from || !ast.to) fail(path, "malformed ComposeTransformation");
            const inId = visit(ast.from, `${path}(in)`, curSide);
            const outId = visit(ast.to, `${path}(out)`, curSide);
            return { kind: "pipe", in: inId, out: outId };
          }
          case "TypeLiteralTransformation":
            return buildTypeLiteralTransformation(ast, path);
          case "FinalTransformation":
            return extractBuiltinFinalTransform(ast, path);
          default:
            fail(path, `unsupported Effect transformation kind '${tr._tag}'`);
        }
      }

      case "Declaration": {
        if (isDateFromSelfAST(ast)) {
          return { kind: "date", coerce: false, checks: [], allowInvalid: true };
        }
        const tc = getAnn(ast, ANN_TYPE_CONSTRUCTOR);
        const tcTag = getObjProp(tc, "_tag");
        const params = ast.typeParameters ?? [];
        if (tcTag === "ReadonlySet" && params.length === 1 && params[0]) {
          return { kind: "set", value: visit(params[0], `${path}<set>`, curSide), checks: [] };
        }
        if (tcTag === "ReadonlyMap" && params.length === 2 && params[0] && params[1]) {
          return {
            kind: "map",
            key: visit(params[0], `${path}<key>`, curSide),
            value: visit(params[1], `${path}<value>`, curSide),
            checks: [],
          };
        }
        const id = getAnn(ast, ANN_IDENTIFIER);
        fail(
          path,
          `unsupported Effect Declaration${typeof id === "string" ? ` '${id}'` : ""} cannot be compiled AOT`,
        );
      }

      default:
        fail(path, `unsupported Effect AST node '${ast._tag}'`);
    }
  }

  const rootId = visit(rootAst, "$", rootSide);
  return finalizeIR(rootId, nodes);
}

export function compileEffectToCode(
  schema: unknown,
  options: {
    readonly target: CompileTarget;
    readonly runtimeSpecifier?: string;
    readonly side?: "decode" | "type";
    readonly onExcessProperty?: "ignore" | "error" | "preserve";
  },
): CompiledModuleOutput {
  const ir = extractEffectIR(schema, {
    ...(options.side !== undefined ? { side: options.side } : {}),
    ...(options.onExcessProperty !== undefined
      ? { onExcessProperty: options.onExcessProperty }
      : {}),
  });
  return compileIRToCode(ir, {
    target: options.target,
    runtimeSpecifier: options.runtimeSpecifier ?? "@turboschema/runtime",
  });
}

export const effectFrontend = {
  name: "@turboschema/effect",
  packageNames: ["@turboschema/effect", "turboschema/effect"],
  schemaImportSpecifiers: ["effect/Schema", "effect"],
  defaultRuntimeSpecifier: "@turboschema/runtime",
  match: isEffectSchema,
  extract: extractEffectIR,
} as const;
