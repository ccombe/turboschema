/**
 * Extracts TypeScript `ts.Type` graphs (including Typia `tags.*` intersections)
 * into @turboschema/ir's CompiledIR.
 *
 * Invariants:
 *  - Never silently drops a validation tag, method, symbol, or unsupported TS type.
 *  - Preserves Typia validation semantics (finite JS numbers, Unicode code-point string
 *    lengths, RFC/Typia format regexes, bit-width numeric bounds, recursive cycles via
 *    NodeId reservation, auto-detected O(1) discriminated unions).
 *  - Hard-fails with TurboSchemaCompileError on unsupported constructs: functions,
 *    classes with methods or private/protected members, symbols, unsupported built-ins
 *    (RegExp, Promise, WeakMap, etc.), uninstantiated generics, and unsupported custom tags.
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import ts from "typescript";
import {
  TurboSchemaCompileError,
  finalizeIR,
  toRegexSpec,
  tryBuildDiscriminator,
  type BigIntCheckIR,
  type CompiledIR,
  type IRNode,
  type LengthCheckIR,
  type NodeId,
  type NumberCheckIR,
  type ObjectModeIR,
  type ObjectPropertyIR,
  type PrimitiveLiteral,
  type RegexSpec,
  type StringCheckIR,
} from "@turboschema/ir";
import {
  compileIRToCode,
  type CompileTarget,
  type CompiledModuleOutput,
  type ParserResultStyle,
} from "@turboschema/codegen";

export interface TypiaFrontendMeta {
  readonly name: "typia";
  readonly packageNames: ReadonlyArray<string>;
  readonly schemaImportSpecifiers: ReadonlyArray<string>;
  readonly defaultRuntimeSpecifier: string;
}

export const typiaFrontendMeta: TypiaFrontendMeta = {
  name: "typia",
  packageNames: ["@turboschema/typia", "turboschema/typia"],
  schemaImportSpecifiers: ["typia"],
  defaultRuntimeSpecifier: "@turboschema/runtime",
};

export interface ExtractTypeIROptions {
  /**
   * Object property validation mode:
   * - "loose" (default): matches typia.is/assert/validate (allows extra properties, zero-copy)
   * - "strict": matches typia.equals/assertEquals/validateEquals and enables fast stringify
   */
  readonly objectMode?: "loose" | "strict";
}

export interface CompileTypeToCodeOptions extends ExtractTypeIROptions {
  readonly target: CompileTarget;
  readonly runtimeSpecifier?: string;
  readonly resultStyle?: ParserResultStyle;
  readonly node?: ts.Node;
}

function fail(path: string, message: string): never {
  throw new TurboSchemaCompileError(path, message, "@turboschema/typia");
}

// Exact Gregorian calendar date regex (0000-01-01 .. 9999-12-31, full leap-year rule)
const GREGORIAN_DATE_SRC =
  "(?:\\d{4}-(?:(?:0[13578]|1[02])-(?:0[1-9]|[12]\\d|3[01])|(?:0[469]|11)-(?:0[1-9]|[12]\\d|30)|02-(?:0[1-9]|1\\d|2[0-8]))|(?:(?:[02468][048]|[13579][26])00|\\d\\d(?:0[48]|[2468][048]|[13579][26]))-02-29)";

const RFC3339_TIME_SRC =
  "(?:[01]\\d|2[0-3]):[0-5]\\d:(?:[0-5]\\d|60)(?:\\.\\d+)?(?:[Zz]|[+-](?:[01]\\d|2[0-3]):[0-5]\\d)";

/**
 * Typia-compatible format regexes matching typia's internal _isFormat* predicates.
 */
const TYPIA_FORMAT_REGEXES: Record<string, RegexSpec> = {
  email: {
    source:
      "^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*@(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\\.)+[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$",
    flags: "i",
  },
  "idn-email": {
    source:
      "^(([^<>()[\\]\\.,;:\\s@\\\"]+(\\.[^<>()[\\]\\.,;:\\s@\\\"]+)*)|(\\\".+\\\"))@(([^<>()[\\]\\.,;:\\s@\\\"]+\\.)+[^<>()[\\]\\.,;:\\s@\\\"]{2,})$",
    flags: "i",
  },
  uuid: {
    source: "^(?:urn:uuid:)?[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$",
    flags: "i",
  },
  url: {
    source:
      "^(?:https?|ftp):\\/\\/(?:[^\\s/?#@]+(?::[^\\s/?#@]*)?@)?(?:(?!(?:10|127)(?:\\.\\d{1,3}){3})(?!(?:169\\.254|192\\.168)(?:\\.\\d{1,3}){2})(?!172\\.(?:1[6-9]|2\\d|3[0-1])(?:\\.\\d{1,3}){2})(?:[1-9]\\d?|1\\d\\d|2[01]\\d|22[0-3])(?:\\.(?:1?\\d{1,2}|2[0-4]\\d|25[0-5])){2}(?:\\.(?:[1-9]\\d?|1\\d\\d|2[0-4]\\d|25[0-4]))|(?=.{1,253}(?::\\d{2,5})?(?:\\/[^\\s]*)?$)(?:[a-z0-9\\u00a1-\\uffff](?:[-a-z0-9\\u00a1-\\uffff]{0,61}[a-z0-9\\u00a1-\\uffff])?\\.)+(?:[a-z\\u00a1-\\uffff](?:[-a-z0-9\\u00a1-\\uffff]{0,61}[a-z0-9\\u00a1-\\uffff])))(?::\\d{2,5})?(?:\\/[^\\s]*)?$",
    flags: "iu",
  },
  uri: {
    source:
      "^(?:[a-z][a-z0-9+\\-.]*:)(?:\\/?\\/(?:(?:[a-z0-9\\-._~!$&'()*+,;=:]|%[0-9a-f]{2})*@)?(?:\\[(?:(?:(?:(?:[0-9a-f]{1,4}:){6}|::(?:[0-9a-f]{1,4}:){5}|(?:[0-9a-f]{1,4})?::(?:[0-9a-f]{1,4}:){4}|(?:(?:[0-9a-f]{1,4}:){0,1}[0-9a-f]{1,4})?::(?:[0-9a-f]{1,4}:){3}|(?:(?:[0-9a-f]{1,4}:){0,2}[0-9a-f]{1,4})?::(?:[0-9a-f]{1,4}:){2}|(?:(?:[0-9a-f]{1,4}:){0,3}[0-9a-f]{1,4})?::[0-9a-f]{1,4}:|(?:(?:[0-9a-f]{1,4}:){0,4}[0-9a-f]{1,4})?::)(?:[0-9a-f]{1,4}:[0-9a-f]{1,4}|(?:(?:25[0-5]|2[0-4]\\d|[01]?\\d\\d?)\\.){3}(?:25[0-5]|2[0-4]\\d|[01]?\\d\\d?))|(?:(?:[0-9a-f]{1,4}:){0,5}[0-9a-f]{1,4})?::[0-9a-f]{1,4}|(?:(?:[0-9a-f]{1,4}:){0,6}[0-9a-f]{1,4})?::)|[Vv][0-9a-f]+\\.[a-z0-9\\-._~!$&'()*+,;=:]+)\\]|(?:(?:25[0-5]|2[0-4]\\d|[01]?\\d\\d?)\\.){3}(?:25[0-5]|2[0-4]\\d|[01]?\\d\\d?)|(?:[a-z0-9\\-._~!$&'()*+,;=]|%[0-9a-f]{2})*)(?::\\d*)?(?:\\/(?:[a-z0-9\\-._~!$&'()*+,;=:@]|%[0-9a-f]{2})*)*|\\/(?:(?:[a-z0-9\\-._~!$&'()*+,;=:@]|%[0-9a-f]{2})+(?:\\/(?:[a-z0-9\\-._~!$&'()*+,;=:@]|%[0-9a-f]{2})*)*)?|(?:[a-z0-9\\-._~!$&'()*+,;=:@]|%[0-9a-f]{2})+(?:\\/(?:[a-z0-9\\-._~!$&'()*+,;=:@]|%[0-9a-f]{2})*)*)(?:\\?(?:[a-z0-9\\-._~!$&'()*+,;=:@/?]|%[0-9a-f]{2})*)?(?:#(?:[a-z0-9\\-._~!$&'()*+,;=:@/?]|%[0-9a-f]{2})*)?$",
    flags: "i",
  },
  "uri-reference": {
    source:
      "^(?:(?:[a-z][a-z0-9+\\-.]*:)?(?:\\/?\\/(?:(?:[a-z0-9\\-._~!$&'()*+,;=:]|%[0-9a-f]{2})*@)?(?:\\[(?:(?:(?:(?:[0-9a-f]{1,4}:){6}|::(?:[0-9a-f]{1,4}:){5}|(?:[0-9a-f]{1,4})?::(?:[0-9a-f]{1,4}:){4}|(?:(?:[0-9a-f]{1,4}:){0,1}[0-9a-f]{1,4})?::(?:[0-9a-f]{1,4}:){3}|(?:(?:[0-9a-f]{1,4}:){0,2}[0-9a-f]{1,4})?::(?:[0-9a-f]{1,4}:){2}|(?:(?:[0-9a-f]{1,4}:){0,3}[0-9a-f]{1,4})?::[0-9a-f]{1,4}:|(?:(?:[0-9a-f]{1,4}:){0,4}[0-9a-f]{1,4})?::)(?:[0-9a-f]{1,4}:[0-9a-f]{1,4}|(?:(?:25[0-5]|2[0-4]\\d|[01]?\\d\\d?)\\.){3}(?:25[0-5]|2[0-4]\\d|[01]?\\d\\d?))|(?:(?:[0-9a-f]{1,4}:){0,5}[0-9a-f]{1,4})?::[0-9a-f]{1,4}|(?:(?:[0-9a-f]{1,4}:){0,6}[0-9a-f]{1,4})?::)|[Vv][0-9a-f]+\\.[a-z0-9\\-._~!$&'()*+,;=:]+)\\]|(?:(?:25[0-5]|2[0-4]\\d|[01]?\\d\\d?)\\.){3}(?:25[0-5]|2[0-4]\\d|[01]?\\d\\d?)|(?:[a-z0-9\\-._~!$&'()*+,;=]|%[0-9a-f]{2})*)(?::\\d*)?(?:\\/(?:[a-z0-9\\-._~!$&'()*+,;=:@]|%[0-9a-f]{2})*)*|\\/(?:(?:[a-z0-9\\-._~!$&'()*+,;=:@]|%[0-9a-f]{2})+(?:\\/(?:[a-z0-9\\-._~!$&'()*+,;=:@]|%[0-9a-f]{2})*)*)?)?|(?:[a-z][a-z0-9+\\-.]*:)(?:[a-z0-9\\-._~!$&'()*+,;=:@]|%[0-9a-f]{2})+(?:\\/(?:[a-z0-9\\-._~!$&'()*+,;=:@]|%[0-9a-f]{2})*)*|(?:[a-z0-9\\-._~!$&'()*+,;=@]|%[0-9a-f]{2})+(?:\\/(?:[a-z0-9\\-._~!$&'()*+,;=:@]|%[0-9a-f]{2})*)*)(?:\\?(?:[a-z0-9\\-._~!$&'()*+,;=:@/?]|%[0-9a-f]{2})*)?(?:#(?:[a-z0-9\\-._~!$&'()*+,;=:@/?]|%[0-9a-f]{2})*)?$",
    flags: "i",
  },
  "uri-template": {
    source:
      "^(?:(?:[^\\x00-\\x20\"'<>%\\\\^`{|}]|%[0-9a-f]{2})|\\{[+#./;?&=,!@|]?(?:[a-z0-9_]|%[0-9a-f]{2})(?:\\.?(?:[a-z0-9_]|%[0-9a-f]{2}))*(?::[1-9][0-9]{0,3}|\\*)?(?:,(?:[a-z0-9_]|%[0-9a-f]{2})(?:\\.?(?:[a-z0-9_]|%[0-9a-f]{2}))*(?::[1-9][0-9]{0,3}|\\*)?)*\\})*$",
    flags: "i",
  },
  iri: {
    source:
      "^(?![\\s\\S]*[\\u0000-\\u0020\\u007f-\\u009f\\ud800-\\udfff\"<>\\\\^`{|}])(?![\\s\\S]*%(?![0-9A-Fa-f]{2}))[A-Za-z][A-Za-z0-9+.-]*:[\\s\\S]*$",
    flags: "u",
  },
  "iri-reference": {
    source:
      "^(?![\\s\\S]*[\\u0000-\\u0020\\u007f-\\u009f\\ud800-\\udfff\"<>\\\\^`{|}])(?![\\s\\S]*%(?![0-9A-Fa-f]{2}))(?:[A-Za-z][A-Za-z0-9+.-]*:[\\s\\S]*|[^:/?#]*(?:[/?#][\\s\\S]*)?)$",
    flags: "u",
  },
  ipv4: {
    source: "^(?:(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)\\.){3}(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)$",
    flags: "",
  },
  ipv6: {
    source:
      "^((([0-9a-f]{1,4}:){7}([0-9a-f]{1,4}|:))|(([0-9a-f]{1,4}:){6}(:[0-9a-f]{1,4}|((25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)(\\.(25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)){3})|:))|(([0-9a-f]{1,4}:){5}(((:[0-9a-f]{1,4}){1,2})|:((25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)(\\.(25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)){3})|:))|(([0-9a-f]{1,4}:){4}(((:[0-9a-f]{1,4}){1,3})|((:[0-9a-f]{1,4})?:((25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)(\\.(25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)){3}))|:))|(([0-9a-f]{1,4}:){3}(((:[0-9a-f]{1,4}){1,4})|((:[0-9a-f]{1,4}){0,2}:((25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)(\\.(25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)){3}))|:))|(([0-9a-f]{1,4}:){2}(((:[0-9a-f]{1,4}){1,5})|((:[0-9a-f]{1,4}){0,3}:((25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)(\\.(25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)){3}))|:))|(([0-9a-f]{1,4}:){1}(((:[0-9a-f]{1,4}){1,6})|((:[0-9a-f]{1,4}){0,4}:((25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)(\\.(25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)){3}))|:))|(:(((:[0-9a-f]{1,4}){1,7})|((:[0-9a-f]{1,4}){0,5}:((25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)(\\.(25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)){3}))|:)))$",
    flags: "i",
  },
  hostname: {
    source:
      "^(?=.{1,253}\\.?$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\\.[a-z0-9](?:[-0-9a-z]{0,61}[0-9a-z])?)*\\.?$",
    flags: "i",
  },
  "idn-hostname": {
    source:
      "^(?=.{1,253}\\.?$)[a-z0-9\\u00a1-\\uffff](?:[a-z0-9\\u00a1-\\uffff-]{0,61}[a-z0-9\\u00a1-\\uffff])?(?:\\.[a-z0-9\\u00a1-\\uffff](?:[a-z0-9\\u00a1-\\uffff-]{0,61}[a-z0-9\\u00a1-\\uffff])?)*\\.?$",
    flags: "i",
  },
  date: {
    source: `^${GREGORIAN_DATE_SRC}$`,
    flags: "",
  },
  "date-time": {
    source: `^${GREGORIAN_DATE_SRC}[Tt]${RFC3339_TIME_SRC}$`,
    flags: "",
  },
  time: {
    source: `^${RFC3339_TIME_SRC}$`,
    flags: "",
  },
  duration: {
    source: "^P(?!$)((\\d+Y)?(\\d+M)?(\\d+D)?(T(?=\\d)(\\d+H)?(\\d+M)?(\\d+S)?)?|(\\d+W)?)$",
    flags: "",
  },
  byte: {
    source: "^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$",
    flags: "",
  },
  "json-pointer": {
    source: "^(?:\\/(?:[^~/]|~0|~1)*)*$",
    flags: "",
  },
  "relative-json-pointer": {
    source: "^(?:0|[1-9][0-9]*)(?:#|(?:\\/(?:[^~/]|~0|~1)*)*)$",
    flags: "",
  },
};

const METADATA_ONLY_TAG_KINDS = new Set<string>([
  "default",
  "example",
  "examples",
  "contentMediaType",
  "constant",
  "jsonPlugin",
  "sequence",
  "probability",
]);

const UNSUPPORTED_BUILTINS = new Set<string>([
  "RegExp",
  "Promise",
  "Error",
  "Function",
  "WeakMap",
  "WeakSet",
  "ArrayBuffer",
  "SharedArrayBuffer",
  "DataView",
  "Int8Array",
  "Uint8Array",
  "Uint8ClampedArray",
  "Int16Array",
  "Uint16Array",
  "Int32Array",
  "Uint32Array",
  "Float32Array",
  "Float64Array",
  "BigInt64Array",
  "BigUint64Array",
  "String",
  "Number",
  "Boolean",
  "BigInt",
  "Symbol",
]);

const MAX_RECURSION_DEPTH = 64;

interface ExtractedTag {
  readonly kind: string;
  readonly value: string | number | bigint | boolean | undefined;
  readonly hasValidate: boolean;
}

function parsePseudoBigInt(v: ts.PseudoBigInt): bigint {
  return BigInt((v.negative ? "-" : "") + v.base10Value);
}

function getSymbolType(checker: ts.TypeChecker, sym: ts.Symbol, node?: ts.Node): ts.Type {
  if (node) return checker.getTypeOfSymbolAtLocation(sym, node);
  return checker.getTypeOfSymbol(sym);
}

function isDefaultLibSymbol(sym: ts.Symbol | undefined): boolean {
  if (!sym?.declarations || sym.declarations.length === 0) return false;
  return sym.declarations.some((decl) => {
    const fn = decl.getSourceFile().fileName;
    return /(?:^|[/\\])lib\.[^/\\]+\.d\.ts$/.test(fn);
  });
}

function isBigIntLiteralType(type: ts.Type): type is ts.BigIntLiteralType {
  return (type.flags & ts.TypeFlags.BigIntLiteral) !== 0 && "value" in type;
}

function isTemplateLiteralType(type: ts.Type): type is ts.TemplateLiteralType {
  return (type.flags & ts.TypeFlags.TemplateLiteral) !== 0 && "texts" in type && "types" in type;
}

function isTypeReference(type: ts.Type): type is ts.TypeReference {
  return (type.flags & ts.TypeFlags.Object) !== 0 && "target" in type;
}

function isTupleTarget(type: ts.GenericType): type is ts.TupleType {
  return "elementFlags" in type;
}

function readSingleLiteral(
  checker: ts.TypeChecker,
  type: ts.Type,
): { ok: true; value: string | number | bigint | boolean | undefined } | { ok: false } {
  if (type.isStringLiteral()) {
    return { ok: true, value: type.value };
  }
  if (type.isNumberLiteral()) {
    return { ok: true, value: type.value };
  }
  if (isBigIntLiteralType(type)) {
    return { ok: true, value: parsePseudoBigInt(type.value) };
  }
  if ((type.flags & ts.TypeFlags.BooleanLiteral) !== 0) {
    return { ok: true, value: checker.typeToString(type) === "true" };
  }
  if ((type.flags & ts.TypeFlags.Undefined) !== 0) {
    return { ok: true, value: undefined };
  }
  return { ok: false };
}

function isTagObjectType(type: ts.Type): boolean {
  if ((type.flags & ts.TypeFlags.Object) === 0) return false;
  if (type.getCallSignatures().length > 0 || type.getConstructSignatures().length > 0) return false;
  if (type.getStringIndexType() || type.getNumberIndexType()) return false;
  const props = type.getProperties();
  return props.length === 1 && props[0]?.name === "typia.tag";
}

function extractTagPropsFromObject(
  checker: ts.TypeChecker,
  propsType: ts.Type,
  node: ts.Node | undefined,
  path: string,
): ExtractedTag {
  const kindSym = propsType.getProperty("kind");
  if (!kindSym) {
    fail(path, "malformed typia.tag: missing 'kind' property");
  }
  const kindLit = readSingleLiteral(checker, getSymbolType(checker, kindSym, node));
  if (!kindLit.ok || typeof kindLit.value !== "string") {
    fail(path, "malformed typia.tag: 'kind' must be a string literal");
  }
  const kind = kindLit.value;

  const validateSym = propsType.getProperty("validate");
  let hasValidate = false;
  if (validateSym) {
    const valType = getSymbolType(checker, validateSym, node);
    const nonUndef = checker.getNonNullableType(valType);
    hasValidate = (nonUndef.flags & (ts.TypeFlags.Never | ts.TypeFlags.Undefined)) === 0;
  }

  if (METADATA_ONLY_TAG_KINDS.has(kind) && !hasValidate) {
    return { kind, value: undefined, hasValidate: false };
  }

  const valueSym = propsType.getProperty("value");
  if (!valueSym) {
    fail(path, `malformed typia.tag '${kind}': missing 'value' property`);
  }
  const valueLit = readSingleLiteral(checker, getSymbolType(checker, valueSym, node));
  if (!valueLit.ok) {
    fail(path, `typia tag '${kind}' requires a single literal parameter`);
  }

  return { kind, value: valueLit.value, hasValidate };
}

function extractTagsFromMember(
  checker: ts.TypeChecker,
  tagObjType: ts.Type,
  node: ts.Node | undefined,
  path: string,
): ExtractedTag[] {
  const tagSym = tagObjType.getProperty("typia.tag");
  if (!tagSym) return [];
  const rawPropType = getSymbolType(checker, tagSym, node);
  const stripped = stripUndefinedTypes(rawPropType);
  if (stripped.length === 0) return [];

  const out: ExtractedTag[] = [];
  for (const part of stripped) {
    const constituents = part.isIntersection() ? part.types : [part];
    for (const c of constituents) {
      out.push(extractTagPropsFromObject(checker, c, node, path));
    }
  }
  return out;
}

function stripUndefinedTypes(type: ts.Type): ts.Type[] {
  if (type.isUnion()) {
    return type.types.filter((t) => (t.flags & ts.TypeFlags.Undefined) === 0);
  }
  if ((type.flags & ts.TypeFlags.Undefined) !== 0) return [];
  return [type];
}

function ensureNoRuntimeTags(tags: ReadonlyArray<ExtractedTag>, targetLabel: string, path: string): void {
  for (const tag of tags) {
    if (!tag.hasValidate && METADATA_ONLY_TAG_KINDS.has(tag.kind)) continue;
    fail(path, `typia tag '${tag.kind}' is not supported on ${targetLabel}`);
  }
}

function applyStringTags(tags: ReadonlyArray<ExtractedTag>, path: string): StringCheckIR[] {
  const checks: StringCheckIR[] = [];
  for (const tag of tags) {
    if (!tag.hasValidate && METADATA_ONLY_TAG_KINDS.has(tag.kind)) continue;
    switch (tag.kind) {
      case "minLength":
        if (typeof tag.value !== "number" || !Number.isFinite(tag.value)) {
          fail(path, "tags.MinLength requires a finite numeric literal");
        }
        checks.push({ kind: "min_length", min: tag.value });
        break;
      case "maxLength":
        if (typeof tag.value !== "number" || !Number.isFinite(tag.value)) {
          fail(path, "tags.MaxLength requires a finite numeric literal");
        }
        checks.push({ kind: "max_length", max: tag.value });
        break;
      case "pattern": {
        if (typeof tag.value !== "string") {
          fail(path, "tags.Pattern requires a string literal");
        }
        let re: RegExp;
        try {
          re = new RegExp(tag.value);
        } catch (err) {
          fail(
            path,
            `invalid regex in tags.Pattern<${JSON.stringify(tag.value)}>: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        checks.push({ kind: "regex", pattern: toRegexSpec(re, path), format: "pattern" });
        break;
      }
      case "format": {
        if (typeof tag.value !== "string") {
          fail(path, "tags.Format requires a string literal");
        }
        if (tag.value === "password") {
          // Documentation-only in Typia (_isFormatPassword = () => true)
          break;
        }
        if (tag.value === "date-time") {
          checks.push({ kind: "typia_date_time" });
          break;
        }
        if (tag.value === "time") {
          checks.push({ kind: "typia_time" });
          break;
        }
        if (tag.value === "regex") {
          checks.push({ kind: "typia_regex" });
          break;
        }
        const spec = TYPIA_FORMAT_REGEXES[tag.value];
        if (!spec) {
          fail(path, `unsupported tags.Format<${JSON.stringify(tag.value)}>`);
        }
        checks.push({ kind: "regex", pattern: spec, format: tag.value });
        break;
      }
      default:
        fail(path, `unsupported string tag '${tag.kind}'`);
    }
  }
  return checks;
}

function applyNumberTypeTag(value: string, path: string, checks: NumberCheckIR[]): void {
  switch (value) {
    case "int8":
      checks.push(
        { kind: "format", format: "integer" },
        { kind: "gt", value: -128, inclusive: true },
        { kind: "lt", value: 127, inclusive: true },
      );
      break;
    case "uint8":
      checks.push(
        { kind: "format", format: "integer" },
        { kind: "gt", value: 0, inclusive: true },
        { kind: "lt", value: 255, inclusive: true },
      );
      break;
    case "int16":
      checks.push(
        { kind: "format", format: "integer" },
        { kind: "gt", value: -32768, inclusive: true },
        { kind: "lt", value: 32767, inclusive: true },
      );
      break;
    case "uint16":
      checks.push(
        { kind: "format", format: "integer" },
        { kind: "gt", value: 0, inclusive: true },
        { kind: "lt", value: 65535, inclusive: true },
      );
      break;
    case "int32":
      checks.push({ kind: "format", format: "int32" });
      break;
    case "uint32":
      checks.push({ kind: "format", format: "uint32" });
      break;
    case "int64":
      checks.push(
        { kind: "format", format: "integer" },
        { kind: "gt", value: -(2 ** 63), inclusive: true },
        { kind: "lt", value: 2 ** 63 - 1, inclusive: true },
      );
      break;
    case "uint64":
      checks.push(
        { kind: "format", format: "integer" },
        { kind: "gt", value: 0, inclusive: true },
        { kind: "lt", value: 2 ** 64 - 1, inclusive: true },
      );
      break;
    case "float":
      // Match official typia `_isTypeFloat` bounds (±34028235e31).
      checks.push(
        { kind: "gt", value: -34028235e31, inclusive: true },
        { kind: "lt", value: 34028235e31, inclusive: true },
      );
      break;
    case "double":
      checks.push({ kind: "format", format: "float64" });
      break;
    default:
      fail(path, `unsupported numeric tags.Type<${JSON.stringify(value)}>`);
  }
}

function applyNumberTags(tags: ReadonlyArray<ExtractedTag>, path: string): NumberCheckIR[] {
  const checks: NumberCheckIR[] = [];
  for (const tag of tags) {
    if (!tag.hasValidate && METADATA_ONLY_TAG_KINDS.has(tag.kind)) continue;
    switch (tag.kind) {
      case "type":
        if (typeof tag.value !== "string") {
          fail(path, "tags.Type requires a string literal");
        }
        applyNumberTypeTag(tag.value, path, checks);
        break;
      case "minimum":
        if (typeof tag.value !== "number" || !Number.isFinite(tag.value)) {
          fail(path, "tags.Minimum on number requires a finite numeric literal");
        }
        checks.push({ kind: "gt", value: tag.value, inclusive: true });
        break;
      case "maximum":
        if (typeof tag.value !== "number" || !Number.isFinite(tag.value)) {
          fail(path, "tags.Maximum on number requires a finite numeric literal");
        }
        checks.push({ kind: "lt", value: tag.value, inclusive: true });
        break;
      case "exclusiveMinimum":
        if (typeof tag.value !== "number" || !Number.isFinite(tag.value)) {
          fail(path, "tags.ExclusiveMinimum on number requires a finite numeric literal");
        }
        checks.push({ kind: "gt", value: tag.value, inclusive: false });
        break;
      case "exclusiveMaximum":
        if (typeof tag.value !== "number" || !Number.isFinite(tag.value)) {
          fail(path, "tags.ExclusiveMaximum on number requires a finite numeric literal");
        }
        checks.push({ kind: "lt", value: tag.value, inclusive: false });
        break;
      case "multipleOf":
        if (typeof tag.value !== "number" || !Number.isFinite(tag.value) || tag.value === 0) {
          fail(path, "tags.MultipleOf on number requires a non-zero finite numeric literal");
        }
        checks.push({ kind: "multiple_of", value: tag.value, decimal: true });
        break;
      default:
        fail(path, `unsupported number tag '${tag.kind}'`);
    }
  }
  return checks;
}

function toBigIntBound(val: string | number | bigint | boolean | undefined, path: string, tagName: string): bigint {
  if (typeof val === "bigint") return val;
  if (typeof val === "number" && Number.isInteger(val)) return BigInt(val);
  fail(path, `tags.${tagName} on bigint requires a bigint or integer literal`);
}

function applyBigIntTags(tags: ReadonlyArray<ExtractedTag>, path: string): BigIntCheckIR[] {
  const checks: BigIntCheckIR[] = [];
  for (const tag of tags) {
    if (!tag.hasValidate && METADATA_ONLY_TAG_KINDS.has(tag.kind)) continue;
    switch (tag.kind) {
      case "type":
        if (tag.value === "int64" || tag.value === "uint64") {
          checks.push({ kind: "format", format: tag.value });
        } else {
          fail(path, `unsupported bigint tags.Type<${JSON.stringify(tag.value)}>`);
        }
        break;
      case "minimum":
        checks.push({ kind: "gt", value: toBigIntBound(tag.value, path, "Minimum"), inclusive: true });
        break;
      case "maximum":
        checks.push({ kind: "lt", value: toBigIntBound(tag.value, path, "Maximum"), inclusive: true });
        break;
      case "exclusiveMinimum":
        checks.push({ kind: "gt", value: toBigIntBound(tag.value, path, "ExclusiveMinimum"), inclusive: false });
        break;
      case "exclusiveMaximum":
        checks.push({ kind: "lt", value: toBigIntBound(tag.value, path, "ExclusiveMaximum"), inclusive: false });
        break;
      case "multipleOf": {
        const div = toBigIntBound(tag.value, path, "MultipleOf");
        if (div === 0n) fail(path, "tags.MultipleOf<0n> is invalid");
        checks.push({ kind: "multiple_of", value: div });
        break;
      }
      default:
        fail(path, `unsupported bigint tag '${tag.kind}'`);
    }
  }
  return checks;
}

function applyArrayTags(tags: ReadonlyArray<ExtractedTag>, path: string): LengthCheckIR[] {
  const checks: LengthCheckIR[] = [];
  for (const tag of tags) {
    if (!tag.hasValidate && METADATA_ONLY_TAG_KINDS.has(tag.kind)) continue;
    switch (tag.kind) {
      case "minItems":
        if (typeof tag.value !== "number" || !Number.isFinite(tag.value)) {
          fail(path, "tags.MinItems requires a finite numeric literal");
        }
        checks.push({ kind: "min_length", min: tag.value });
        break;
      case "maxItems":
        if (typeof tag.value !== "number" || !Number.isFinite(tag.value)) {
          fail(path, "tags.MaxItems requires a finite numeric literal");
        }
        checks.push({ kind: "max_length", max: tag.value });
        break;
      case "uniqueItems":
        if (tag.value === false) break;
        fail(path, "tags.UniqueItems<true> is not supported AOT");
        break;
      default:
        fail(path, `unsupported array tag '${tag.kind}'`);
    }
  }
  return checks;
}

function escapeRegexLiteral(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function templateSlotToRegex(checker: ts.TypeChecker, t: ts.Type, path: string): string {
  if ((t.flags & ts.TypeFlags.String) !== 0) return "[\\s\\S]*";
  if ((t.flags & ts.TypeFlags.Number) !== 0) return "-?(?:\\d+(?:\\.\\d+)?|\\.\\d+)(?:[eE][+-]?\\d+)?";
  if ((t.flags & ts.TypeFlags.BigInt) !== 0) return "-?\\d+";
  if ((t.flags & ts.TypeFlags.Boolean) !== 0) return "(?:true|false)";
  const lit = readSingleLiteral(checker, t);
  if (lit.ok && lit.value !== undefined) {
    return escapeRegexLiteral(String(lit.value));
  }
  if (t.isUnion()) {
    const parts = t.types.map((sub) => templateSlotToRegex(checker, sub, path));
    return `(?:${parts.join("|")})`;
  }
  fail(path, `unsupported template literal substitution '${checker.typeToString(t)}'`);
}

function extractTemplateLiteralRegex(
  checker: ts.TypeChecker,
  type: ts.TemplateLiteralType,
  path: string,
): RegexSpec {
  let src = "^";
  for (let i = 0; i < type.texts.length; i++) {
    const txt = type.texts[i];
    if (txt) src += escapeRegexLiteral(txt);
    const sub = type.types[i];
    if (sub) src += templateSlotToRegex(checker, sub, path);
  }
  src += "$";
  return { source: src, flags: "" };
}

function checkNoDisallowedClassMembers(type: ts.Type, path: string): void {
  const sym = type.symbol;
  if (!sym?.declarations) return;
  for (const decl of sym.declarations) {
    if (!ts.isClassDeclaration(decl) && !ts.isClassExpression(decl)) continue;
    for (const member of decl.members) {
      if (ts.isMethodDeclaration(member)) {
        fail(path, `class '${sym.getName()}' has method '${member.name.getText()}' which is not supported`);
      }
      if (ts.isGetAccessorDeclaration(member) || ts.isSetAccessorDeclaration(member)) {
        fail(path, `class '${sym.getName()}' has accessor '${member.name.getText()}' which is not supported`);
      }
      if (member.name && ts.isPrivateIdentifier(member.name)) {
        fail(path, `class '${sym.getName()}' has private field '${member.name.getText()}' which is not supported`);
      }
      const modFlags = ts.getCombinedModifierFlags(member);
      if ((modFlags & (ts.ModifierFlags.Private | ts.ModifierFlags.Protected)) !== 0) {
        fail(path, `class '${sym.getName()}' has private/protected member which is not supported`);
      }
    }
  }
}

function checkPropertySymbolValid(prop: ts.Symbol, path: string): void {
  const escaped = String(prop.escapedName);
  if (escaped.startsWith("__@")) {
    fail(path, `symbol-keyed property '${prop.name}' is not supported`);
  }
  if ((prop.flags & ts.SymbolFlags.Method) !== 0) {
    fail(`${path}.${prop.name}`, "methods are not supported");
  }
  if ((prop.flags & (ts.SymbolFlags.GetAccessor | ts.SymbolFlags.SetAccessor)) !== 0) {
    fail(`${path}.${prop.name}`, "getter/setter accessors are not supported");
  }
  for (const decl of prop.declarations ?? []) {
    if (ts.isMethodSignature(decl) || ts.isMethodDeclaration(decl)) {
      fail(`${path}.${prop.name}`, "methods are not supported");
    }
    const modFlags = ts.getCombinedModifierFlags(decl);
    if ((modFlags & (ts.ModifierFlags.Private | ts.ModifierFlags.Protected)) !== 0) {
      fail(`${path}.${prop.name}`, "private/protected properties are not supported");
    }
  }
}

function isPlainObjectCandidate(checker: ts.TypeChecker, type: ts.Type): boolean {
  if ((type.flags & ts.TypeFlags.Object) === 0) return false;
  if (type.getCallSignatures().length > 0 || type.getConstructSignatures().length > 0) return false;
  if (checker.isTupleType(type) || checker.isArrayType(type)) return false;
  if (isDefaultLibSymbol(type.symbol)) {
    const name = type.symbol?.getName();
    if (
      name === "Date" ||
      name === "Set" ||
      name === "ReadonlySet" ||
      name === "Map" ||
      name === "ReadonlyMap" ||
      (name !== undefined && UNSUPPORTED_BUILTINS.has(name))
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Extracts a TypeScript `ts.Type` into a finalized @turboschema/ir `CompiledIR`.
 */
export function extractTypeIR(
  checker: ts.TypeChecker,
  type: ts.Type,
  node?: ts.Node,
  options: ExtractTypeIROptions = {},
): CompiledIR {
  const objectMode: ObjectModeIR =
    options.objectMode === "strict" ? { kind: "strict" } : { kind: "loose" };

  const nodes: Array<IRNode | undefined> = [];
  const seen = new Map<ts.Type, NodeId>();

  function reserve(): NodeId {
    const id = nodes.length;
    nodes.push(undefined);
    return id;
  }

  function add(irNode: IRNode): NodeId {
    const id = nodes.length;
    nodes.push(irNode);
    return id;
  }

  function extractObjectShape(
    objType: ts.Type,
    cacheKey: ts.Type | null,
    tags: ReadonlyArray<ExtractedTag>,
    path: string,
    depth: number,
  ): NodeId {
    ensureNoRuntimeTags(tags, "object", path);
    checkNoDisallowedClassMembers(objType, path);

    // Reject symbol or template-literal index signatures
    for (const info of checker.getIndexInfosOfType(objType)) {
      const kf = info.keyType.flags;
      if ((kf & (ts.TypeFlags.String | ts.TypeFlags.Number)) === 0) {
        fail(path, `unsupported index signature key type '${checker.typeToString(info.keyType)}'`);
      }
    }

    const props = checker.getPropertiesOfType(objType);
    const strIndex = objType.getStringIndexType();
    const numIndex = objType.getNumberIndexType();

    const id = reserve();
    if (cacheKey) seen.set(cacheKey, id);

    if (props.length === 0 && strIndex !== undefined) {
      const keyId = add({ kind: "string", coerce: false, checks: [] });
      const valId = visit(strIndex, [], `${path}[string]`, depth + 1);
      nodes[id] = {
        kind: "record",
        key: keyId,
        value: valId,
        partial: true,
        requiredKeys: null,
        validateAllOwnKeys: true,
      };
      return id;
    }

    if (props.length === 0 && numIndex !== undefined) {
      const keyId = add({ kind: "number", coerce: false, checks: [] });
      const valId = visit(numIndex, [], `${path}[number]`, depth + 1);
      nodes[id] = {
        kind: "record",
        key: keyId,
        value: valId,
        partial: true,
        requiredKeys: null,
        validateAllOwnKeys: true,
      };
      return id;
    }

    const irProps: ObjectPropertyIR[] = [];
    for (const prop of props) {
      checkPropertySymbolValid(prop, path);
      const propPath = `${path}.${prop.name}`;
      const propType = getSymbolType(checker, prop, node);
      const isOptional = (prop.flags & ts.SymbolFlags.Optional) !== 0;

      let schemaId: NodeId;
      if (isOptional) {
        const nonUndef = stripUndefinedTypes(propType);
        if (nonUndef.length === 0) {
          const undefId = add({ kind: "undefined" });
          schemaId = add({ kind: "optional", inner: undefId });
        } else if (nonUndef.length === 1 && nonUndef[0]) {
          const innerId = visit(nonUndef[0], [], propPath, depth + 1);
          schemaId = add({ kind: "optional", inner: innerId });
        } else {
          const innerId = extractUnionMembers(nonUndef, null, propPath, depth + 1);
          schemaId = add({ kind: "optional", inner: innerId });
        }
      } else {
        schemaId = visit(propType, [], propPath, depth + 1);
      }
      irProps.push({ key: prop.name, schema: schemaId });
    }

    let mode: ObjectModeIR = objectMode;
    if (strIndex !== undefined) {
      mode = { kind: "catchall", schema: visit(strIndex, [], `${path}[string]`, depth + 1) };
    } else if (numIndex !== undefined) {
      mode = { kind: "catchall", schema: visit(numIndex, [], `${path}[number]`, depth + 1) };
    }

    nodes[id] = {
      kind: "object",
      mode,
      properties: irProps,
      preserveRef: true,
    };
    return id;
  }

  function extractUnionMembers(
    rawMembers: ReadonlyArray<ts.Type>,
    cacheKey: ts.Type | null,
    path: string,
    depth: number,
  ): NodeId {
    // Collapse `false | true` back into `boolean`, and drop `never`
    let hasTrue = false;
    let hasFalse = false;
    const members: ts.Type[] = [];

    for (const m of rawMembers) {
      if ((m.flags & ts.TypeFlags.Never) !== 0) continue;
      if ((m.flags & ts.TypeFlags.BooleanLiteral) !== 0) {
        const isTrue = checker.typeToString(m) === "true";
        if (isTrue) hasTrue = true;
        else hasFalse = true;
        continue;
      }
      members.push(m);
    }

    const collapsedBoolean = hasTrue && hasFalse;
    if (hasTrue && !hasFalse) {
      const trueMember = rawMembers.find(
        (m) => (m.flags & ts.TypeFlags.BooleanLiteral) !== 0 && checker.typeToString(m) === "true",
      );
      if (trueMember) members.push(trueMember);
    }
    if (hasFalse && !hasTrue) {
      const falseMember = rawMembers.find(
        (m) => (m.flags & ts.TypeFlags.BooleanLiteral) !== 0 && checker.typeToString(m) === "false",
      );
      if (falseMember) members.push(falseMember);
    }

    if (collapsedBoolean && members.length === 0) {
      const id = add({ kind: "boolean", coerce: false });
      if (cacheKey) seen.set(cacheKey, id);
      return id;
    }

    if (!collapsedBoolean && members.length === 0) {
      return add({ kind: "never" });
    }

    if (!collapsedBoolean && members.length === 1 && members[0]) {
      return visit(members[0], [], path, depth + 1);
    }

    // Fast path: union of all string/number literals (including TS enums) -> IR `enum`
    if (!collapsedBoolean) {
      const enumVals: Array<string | number> = [];
      let allEnumLiterals = true;
      for (const m of members) {
        if (m.isStringLiteral()) {
          enumVals.push(m.value);
        } else if (m.isNumberLiteral()) {
          enumVals.push(m.value);
        } else {
          allEnumLiterals = false;
          break;
        }
      }
      if (allEnumLiterals && enumVals.length > 0) {
        const id = add({ kind: "enum", values: enumVals });
        if (cacheKey) seen.set(cacheKey, id);
        return id;
      }

      // Fast path: `T | null` -> IR `nullable`
      if (members.length === 2) {
        const m0 = members[0];
        const m1 = members[1];
        if (m0 && m1) {
          const isNull0 = (m0.flags & ts.TypeFlags.Null) !== 0;
          const isNull1 = (m1.flags & ts.TypeFlags.Null) !== 0;
          if (isNull0 !== isNull1) {
            const innerType = isNull0 ? m1 : m0;
            const id = reserve();
            if (cacheKey) seen.set(cacheKey, id);
            const innerId = visit(innerType, [], path, depth + 1);
            nodes[id] = { kind: "nullable", inner: innerId };
            return id;
          }
        }
      }
    }

    const id = reserve();
    if (cacheKey) seen.set(cacheKey, id);

    const optionIds: NodeId[] = [];
    if (collapsedBoolean) {
      optionIds.push(add({ kind: "boolean", coerce: false }));
    }
    for (const [i, m] of members.entries()) {
      optionIds.push(visit(m, [], `${path}|[${i}]`, depth + 1));
    }

    const discriminator = tryBuildDiscriminator(nodes, optionIds);
    nodes[id] = { kind: "union", options: optionIds, discriminator };
    return id;
  }

  function extractTuple(
    tupleType: ts.TypeReference,
    cacheKey: ts.Type | null,
    tags: ReadonlyArray<ExtractedTag>,
    path: string,
    depth: number,
  ): NodeId {
    ensureNoRuntimeTags(tags, "tuple", path);
    if (!isTupleTarget(tupleType.target)) {
      fail(path, "malformed tuple type target");
    }
    const typeArgs = checker.getTypeArguments(tupleType);
    const elemFlags = tupleType.target.elementFlags;

    const id = reserve();
    if (cacheKey) seen.set(cacheKey, id);

    const items: NodeId[] = [];
    let rest: NodeId | null = null;

    for (let i = 0; i < typeArgs.length; i++) {
      const arg = typeArgs[i];
      const ef = elemFlags[i] ?? ts.ElementFlags.Required;
      if (!arg) continue;

      if ((ef & ts.ElementFlags.Variadic) !== 0) {
        fail(`${path}[${i}]`, "variadic tuple spreads are not supported");
      }
      if ((ef & ts.ElementFlags.Rest) !== 0) {
        if (i !== typeArgs.length - 1) {
          fail(`${path}[${i}]`, "non-trailing tuple rest elements are not supported");
        }
        rest = visit(arg, [], `${path}[...${i}]`, depth + 1);
      } else if ((ef & ts.ElementFlags.Optional) !== 0) {
        const nonUndef = stripUndefinedTypes(arg);
        const innerId =
          nonUndef.length === 0
            ? add({ kind: "undefined" })
            : nonUndef.length === 1 && nonUndef[0]
              ? visit(nonUndef[0], [], `${path}[${i}]`, depth + 1)
              : extractUnionMembers(nonUndef, null, `${path}[${i}]`, depth + 1);
        items.push(add({ kind: "optional", inner: innerId }));
      } else {
        items.push(visit(arg, [], `${path}[${i}]`, depth + 1));
      }
    }

    nodes[id] = { kind: "tuple", items, rest, preserveRef: true };
    return id;
  }

  function extractBuiltinOrObject(
    objType: ts.Type,
    cacheKey: ts.Type | null,
    tags: ReadonlyArray<ExtractedTag>,
    path: string,
    depth: number,
  ): NodeId {
    if (objType.getCallSignatures().length > 0 || objType.getConstructSignatures().length > 0) {
      fail(path, "function and constructor types are not supported");
    }

    if (checker.isTupleType(objType) && isTypeReference(objType)) {
      return extractTuple(objType, cacheKey, tags, path, depth);
    }

    if (checker.isArrayType(objType)) {
      const checks = applyArrayTags(tags, path);
      const id = reserve();
      if (cacheKey) seen.set(cacheKey, id);
      const args = isTypeReference(objType) ? checker.getTypeArguments(objType) : [];
      const elemType = args[0] ?? objType.getNumberIndexType();
      if (!elemType) {
        fail(path, "could not resolve array element type");
      }
      const element = visit(elemType, [], `${path}[]`, depth + 1);
      nodes[id] = { kind: "array", element, checks, preserveRef: true };
      return id;
    }

    if (isDefaultLibSymbol(objType.symbol)) {
      const symName = objType.symbol?.getName();
      if (symName === "Date") {
        ensureNoRuntimeTags(tags, "Date", path);
        return add({ kind: "date", coerce: false, checks: [] });
      }
      if (symName === "Set" || symName === "ReadonlySet") {
        ensureNoRuntimeTags(tags, symName, path);
        const id = reserve();
        if (cacheKey) seen.set(cacheKey, id);
        const valArg = isTypeReference(objType) ? checker.getTypeArguments(objType)[0] : undefined;
        if (!valArg) fail(path, `${symName} is missing element type argument`);
        const value = visit(valArg, [], `${path}<set>`, depth + 1);
        nodes[id] = { kind: "set", value, checks: [] };
        return id;
      }
      if (symName === "Map" || symName === "ReadonlyMap") {
        ensureNoRuntimeTags(tags, symName, path);
        const id = reserve();
        if (cacheKey) seen.set(cacheKey, id);
        const args = isTypeReference(objType) ? checker.getTypeArguments(objType) : [];
        if (!args[0] || !args[1]) fail(path, `${symName} is missing key/value type arguments`);
        const key = visit(args[0], [], `${path}<key>`, depth + 1);
        const value = visit(args[1], [], `${path}<value>`, depth + 1);
        nodes[id] = { kind: "map", key, value, checks: [] };
        return id;
      }
      if (symName !== undefined && UNSUPPORTED_BUILTINS.has(symName)) {
        fail(path, `built-in type '${symName}' is not supported`);
      }
    }

    return extractObjectShape(objType, cacheKey, tags, path, depth);
  }

  function visit(
    t: ts.Type,
    inheritedTags: ReadonlyArray<ExtractedTag>,
    path: string,
    depth: number,
  ): NodeId {
    if (depth > MAX_RECURSION_DEPTH) {
      fail(path, "maximum type recursion depth exceeded (infinite generic instantiation)");
    }

    const canMemo = inheritedTags.length === 0;
    if (canMemo) {
      const cached = seen.get(t);
      if (cached !== undefined) return cached;
    }

    const flags = t.flags;

    if ((flags & ts.TypeFlags.Any) !== 0) {
      ensureNoRuntimeTags(inheritedTags, "any", path);
      return add({ kind: "any" });
    }
    if ((flags & ts.TypeFlags.Unknown) !== 0) {
      ensureNoRuntimeTags(inheritedTags, "unknown", path);
      return add({ kind: "unknown" });
    }
    if ((flags & ts.TypeFlags.Never) !== 0) {
      ensureNoRuntimeTags(inheritedTags, "never", path);
      return add({ kind: "never" });
    }
    if ((flags & ts.TypeFlags.Null) !== 0) {
      ensureNoRuntimeTags(inheritedTags, "null", path);
      return add({ kind: "null" });
    }
    if ((flags & ts.TypeFlags.Undefined) !== 0) {
      ensureNoRuntimeTags(inheritedTags, "undefined", path);
      return add({ kind: "undefined" });
    }
    if ((flags & ts.TypeFlags.Void) !== 0) {
      ensureNoRuntimeTags(inheritedTags, "void", path);
      return add({ kind: "void" });
    }
    if ((flags & (ts.TypeFlags.ESSymbol | ts.TypeFlags.UniqueESSymbol)) !== 0) {
      fail(path, "symbol types are not supported");
    }

    // Must check Boolean BEFORE isUnion() because TS represents `boolean` as `false | true`!
    if ((flags & ts.TypeFlags.Boolean) !== 0) {
      ensureNoRuntimeTags(inheritedTags, "boolean", path);
      return add({ kind: "boolean", coerce: false });
    }
    if ((flags & ts.TypeFlags.String) !== 0) {
      const checks = applyStringTags(inheritedTags, path);
      return add({ kind: "string", coerce: false, checks });
    }
    if ((flags & ts.TypeFlags.Number) !== 0) {
      const checks = applyNumberTags(inheritedTags, path);
      return add({ kind: "number", coerce: false, checks });
    }
    if ((flags & ts.TypeFlags.BigInt) !== 0) {
      const checks = applyBigIntTags(inheritedTags, path);
      return add({ kind: "bigint", coerce: false, checks });
    }

    // Single literals (including single-member EnumLiteral)
    if (
      (flags &
        (ts.TypeFlags.StringLiteral |
          ts.TypeFlags.NumberLiteral |
          ts.TypeFlags.BigIntLiteral |
          ts.TypeFlags.BooleanLiteral)) !==
      0
    ) {
      ensureNoRuntimeTags(inheritedTags, "literal", path);
      const lit = readSingleLiteral(checker, t);
      if (!lit.ok) fail(path, `could not read literal type '${checker.typeToString(t)}'`);
      const values: PrimitiveLiteral[] = [lit.value];
      return add({ kind: "literal", values });
    }

    if (isTemplateLiteralType(t)) {
      const checks = applyStringTags(inheritedTags, path);
      const pattern = extractTemplateLiteralRegex(checker, t, path);
      return add({
        kind: "string",
        coerce: false,
        checks: [{ kind: "regex", pattern, format: "template_literal" }, ...checks],
      });
    }

    // Intersections: separate Typia `TagBase` members from real type members
    if (t.isIntersection()) {
      const collectedTags: ExtractedTag[] = [...inheritedTags];
      const baseMembers: ts.Type[] = [];

      for (const m of t.types) {
        if (isTagObjectType(m)) {
          collectedTags.push(...extractTagsFromMember(checker, m, node, path));
        } else {
          baseMembers.push(m);
        }
      }

      if (baseMembers.length === 0) {
        fail(path, "bare typia tag without a base type cannot be compiled");
      }

      if (baseMembers.length === 1 && baseMembers[0]) {
        const resId = visit(baseMembers[0], collectedTags, path, depth + 1);
        if (canMemo) seen.set(t, resId);
        return resId;
      }

      // Multiple non-tag members: valid iff all are plain object types (e.g. `A & B`)
      for (const m of baseMembers) {
        if (!isPlainObjectCandidate(checker, m)) {
          fail(
            path,
            `unsupported intersection member '${checker.typeToString(m)}' in '${checker.typeToString(t)}'`,
          );
        }
        checkNoDisallowedClassMembers(m, path);
      }
      return extractObjectShape(t, canMemo ? t : null, collectedTags, path, depth);
    }

    if (t.isUnion()) {
      ensureNoRuntimeTags(inheritedTags, "union", path);
      return extractUnionMembers(t.types, canMemo ? t : null, path, depth);
    }

    if ((flags & ts.TypeFlags.Object) !== 0) {
      return extractBuiltinOrObject(t, canMemo ? t : null, inheritedTags, path, depth);
    }

    if ((flags & ts.TypeFlags.NonPrimitive) !== 0) {
      fail(path, "bare 'object' type is not supported; use Record<string, unknown> or an interface");
    }

    fail(path, `unsupported TypeScript type '${checker.typeToString(t)}'`);
  }

  const rootId = visit(type, [], "$", 0);
  return finalizeIR(rootId, nodes);
}

export function compileTypeToCode(
  checker: ts.TypeChecker,
  type: ts.Type,
  options: CompileTypeToCodeOptions,
): CompiledModuleOutput {
  const ir = extractTypeIR(checker, type, options.node, {
    ...(options.objectMode !== undefined ? { objectMode: options.objectMode } : {}),
  });
  return compileIRToCode(ir, {
    target: options.target,
    runtimeSpecifier: options.runtimeSpecifier ?? "@turboschema/runtime",
    resultStyle: options.resultStyle ?? "typia",
  });
}

/* Fast, cache-aware TypeScript Program builder for build plugins & tests. */

const staticFileCache = new Map<string, ts.SourceFile>();
let cachedProgram: ts.Program | undefined;

function isCacheableLibOrNodeModule(fileName: string): boolean {
  return (
    fileName.includes("/node_modules/") ||
    fileName.includes("\\node_modules\\") ||
    /(?:^|[/\\])lib\.[^/\\]+\.d\.ts$/.test(fileName)
  );
}

function loadCompilerOptionsForFile(absPath: string): ts.CompilerOptions {
  const defaultOpts: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    strict: true,
    strictNullChecks: true,
    esModuleInterop: true,
    skipLibCheck: true,
    noEmit: true,
    allowImportingTsExtensions: true,
  };

  const configPath = ts.findConfigFile(dirname(absPath), ts.sys.fileExists, "tsconfig.json");
  if (!configPath) return defaultOpts;

  const read = ts.readConfigFile(configPath, ts.sys.readFile);
  if (read.error || !read.config) return defaultOpts;

  const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, dirname(configPath));
  return {
    ...defaultOpts,
    ...parsed.options,
    strictNullChecks: true,
    noEmit: true,
    skipLibCheck: true,
  };
}

export interface TypiaProgramResult {
  readonly program: ts.Program;
  readonly sourceFile: ts.SourceFile;
  readonly checker: ts.TypeChecker;
}

/**
 * Creates (or incrementally updates) a TypeScript Program for `filePath` using
 * in-memory `sourceText`, resolving bare specifiers like `"typia"` / `"typia-opt"`
 * from `process.cwd()` as a fallback when compiling files outside the repo (e.g. tmpdir tests).
 */
export function createTypiaProgram(
  sourceText: string,
  filePath: string,
  alias?: Record<string, string>,
): TypiaProgramResult {
  const absPath = resolve(filePath);
  const compilerOptions = loadCompilerOptionsForFile(absPath);
  const cwdVirtualFile = join(process.cwd(), "__turboschema_resolve__.ts");
  const cwdOptions = loadCompilerOptionsForFile(cwdVirtualFile);

  const host = ts.createCompilerHost(compilerOptions, true);
  const baseGetSourceFile = host.getSourceFile.bind(host);
  const baseFileExists = host.fileExists.bind(host);
  const baseReadFile = host.readFile.bind(host);

  host.fileExists = (fileName: string): boolean => {
    if (resolve(fileName) === absPath) return true;
    return baseFileExists(fileName);
  };

  host.readFile = (fileName: string): string | undefined => {
    if (resolve(fileName) === absPath) return sourceText;
    return baseReadFile(fileName);
  };

  host.getSourceFile = (
    fileName: string,
    languageVersionOrOptions: ts.ScriptTarget | ts.CreateSourceFileOptions,
    onError?: (message: string) => void,
    shouldCreateNewSourceFile?: boolean,
  ): ts.SourceFile | undefined => {
    const resolved = resolve(fileName);
    if (resolved === absPath) {
      return ts.createSourceFile(fileName, sourceText, languageVersionOrOptions, true);
    }
    if (isCacheableLibOrNodeModule(resolved)) {
      const hit = staticFileCache.get(resolved);
      if (hit) return hit;
      const loaded = baseGetSourceFile(
        fileName,
        languageVersionOrOptions,
        onError,
        shouldCreateNewSourceFile,
      );
      if (loaded) staticFileCache.set(resolved, loaded);
      return loaded;
    }
    if (existsSync(resolved)) {
      const content = readFileSync(resolved, "utf8");
      return ts.createSourceFile(fileName, content, languageVersionOrOptions, true);
    }
    return baseGetSourceFile(
      fileName,
      languageVersionOrOptions,
      onError,
      shouldCreateNewSourceFile,
    );
  };

  host.resolveModuleNameLiterals = (
    moduleLiterals: readonly ts.StringLiteralLike[],
    containingFile: string,
    redirectedReference: ts.ResolvedProjectReference | undefined,
    opts: ts.CompilerOptions,
  ): readonly ts.ResolvedModuleWithFailedLookupLocations[] => {
    return moduleLiterals.map((lit) => {
      const spec = lit.text;
      if (alias && spec in alias) {
        const mapped = alias[spec];
        if (mapped && existsSync(mapped)) {
          const siblingDts = mapped.endsWith(".js") ? `${mapped.slice(0, -3)}.d.ts` : undefined;
          const resolvedTarget =
            siblingDts && existsSync(siblingDts) ? siblingDts : mapped;
          return {
            resolvedModule: {
              resolvedFileName: resolve(resolvedTarget),
              extension: resolvedTarget.endsWith(".d.ts")
                ? ts.Extension.Dts
                : resolvedTarget.endsWith(".tsx")
                  ? ts.Extension.Tsx
                  : ts.Extension.Ts,
              isExternalLibraryImport: false,
            },
          };
        }
      }
      const primary = ts.resolveModuleName(spec, containingFile, opts, host, undefined, redirectedReference);
      if (primary.resolvedModule) return primary;
      if (!spec.startsWith(".") && !spec.startsWith("/")) {
        const fallback = ts.resolveModuleName(spec, cwdVirtualFile, cwdOptions, host);
        if (fallback.resolvedModule) return fallback;
      }
      return primary;
    });
  };

  const program = ts.createProgram([absPath], compilerOptions, host, cachedProgram);
  cachedProgram = program;

  const sourceFile = program.getSourceFile(absPath);
  if (!sourceFile) {
    fail("$", `TypeScript could not load source file '${filePath}'`);
  }
  return { program, sourceFile, checker: program.getTypeChecker() };
}

/**
 * Convenience helper: extracts a named `interface`, `type`, `enum`, or `class`
 * from a TypeScript source snippet directly into CompiledIR.
 */
export function extractTypeFromSource(
  sourceText: string,
  typeName: string,
  options: ExtractTypeIROptions & { readonly filePath?: string } = {},
): CompiledIR {
  const filePath = options.filePath ?? join(process.cwd(), "__turboschema_inline__.ts");
  const { sourceFile, checker } = createTypiaProgram(sourceText, filePath);

  for (const stmt of sourceFile.statements) {
    if (
      (ts.isTypeAliasDeclaration(stmt) ||
        ts.isInterfaceDeclaration(stmt) ||
        ts.isEnumDeclaration(stmt) ||
        ts.isClassDeclaration(stmt)) &&
      stmt.name?.text === typeName
    ) {
      const type = checker.getTypeAtLocation(stmt);
      return extractTypeIR(checker, type, stmt, options);
    }
  }

  fail("$", `type '${typeName}' not found in source`);
}
