/**
 * Yup v1 -> @turboschema/ir extractor.
 *
 * Inspects live Yup v1 schema instances (`.type`, `.spec`, `.fields`, `.tests`,
 * `.internalTests`, `.transforms`, `.innerType`, `._whitelist`, `._blacklist`,
 * `.conditions`, `.deps`) and lowers them into strictly typed CompiledIR with
 * exact Yup v1 semantics:
 *  - Optional by default (`spec.optional === true`), non-nullable by default (`spec.nullable === false`)
 *  - Strict mode (`spec.strict === true`, propagated cleanly through containers) vs
 *    non-strict Yup casting (`_yupCoerceString` / `_yupCoerceNumber` / `_yupCoerceBoolean` / `_yupCoerceDate`)
 *  - String `.required()` rejecting empty strings, `.email()`/`.url()`/`.datetime()` allowing empty strings
 *    unless `.required()` is also present, `.trim()`/`.lowercase()`/`.uppercase()` transforming in non-strict
 *    mode and validating normalization in strict mode
 *  - Object modes: loose (default), strip (`.noUnknown()` / `.stripUnknown()` in non-strict),
 *    strict (`.exact()`, or `.noUnknown().strict()`)
 *  - `.oneOf()` (whitelist, skips null/undefined) & `.notOneOf()` (blacklist, checks null/undefined)
 *  - `yup.array()`, `yup.tuple()` (exact length), `yup.date()`, `yup.mixed()`, `yup.lazy(() => ...)`
 *
 * Hard-fails with TurboSchemaCompileError on ANY custom `.test()` closure, `.when()`,
 * custom `.transform()`, `yup.ref()` / sibling refs, dynamic `.default(() => ...)`,
 * value-dependent `yup.lazy(val => ...)`, custom `yup.mixed(fn)`, or unsupported transforms —
 * never silently skips checks.
 */

import {
  compileIRToCode,
  type CompiledModuleOutput,
  type CompileTarget,
} from "@turboschema/codegen";
import {
  finalizeIR,
  serializeConstValue,
  toRegexSpec,
  TurboSchemaCompileError,
  type CompiledIR,
  type IRNode,
  type LengthCheckIR,
  type NodeId,
  type NumberCheckIR,
  type ObjectModeIR,
  type ObjectPropertyIR,
  type PrimitiveLiteral,
  type StringCheckIR,
  type DateCheckIR,
} from "@turboschema/ir";

export interface RawYupTestOptions {
  readonly name?: string;
  readonly test?: unknown;
  readonly params?: Record<string, unknown>;
  readonly exclusive?: boolean;
  readonly skipAbsent?: boolean;
}

export interface RawYupTest {
  readonly OPTIONS?: RawYupTestOptions;
}

export interface RawYupSpec {
  readonly strip?: boolean;
  readonly strict?: boolean;
  readonly abortEarly?: boolean;
  readonly recursive?: boolean;
  readonly nullable?: boolean;
  readonly optional?: boolean;
  readonly coerce?: boolean;
  readonly noUnknown?: boolean;
  readonly default?: unknown;
  readonly types?: unknown;
}

export interface RawYupSchema {
  readonly __isYupSchema__: true;
  readonly type: string;
  readonly spec?: RawYupSpec;
  readonly tests?: ReadonlyArray<RawYupTest>;
  readonly internalTests?: Record<string, unknown>;
  readonly transforms?: ReadonlyArray<unknown>;
  readonly conditions?: ReadonlyArray<unknown>;
  readonly deps?: ReadonlyArray<unknown>;
  readonly _whitelist?: ReadonlySet<unknown>;
  readonly _blacklist?: ReadonlySet<unknown>;
  readonly _typeCheck?: unknown;
  readonly fields?: Record<string, unknown>;
  readonly innerType?: unknown;
  readonly builder?: unknown;
  readonly cast?: (value: unknown, options?: Record<string, unknown>) => unknown;
  readonly isValidSync?: (value: unknown, options?: Record<string, unknown>) => boolean;
  readonly isType?: (value: unknown) => boolean;
  readonly getDefault?: (options?: Record<string, unknown>) => unknown;
}

export function isYupSchema(schema: unknown): schema is RawYupSchema {
  return (
    typeof schema === "object" &&
    schema !== null &&
    "__isYupSchema__" in schema &&
    Reflect.get(schema, "__isYupSchema__") === true &&
    "type" in schema &&
    typeof Reflect.get(schema, "type") === "string"
  );
}

function isYupRef(val: unknown): boolean {
  return (
    typeof val === "object" &&
    val !== null &&
    "__isYupRef" in val &&
    Reflect.get(val, "__isYupRef") === true
  );
}

function isPrimitiveLiteral(val: unknown): val is PrimitiveLiteral {
  return (
    val === null ||
    val === undefined ||
    typeof val === "string" ||
    typeof val === "number" ||
    typeof val === "boolean" ||
    typeof val === "bigint"
  );
}

function fail(path: string, message: string): never {
  throw new TurboSchemaCompileError(path, message, "@turboschema/yup");
}

/**
 * Normalizes a JS function's `.toString()` representation so Yup's built-in
 * transforms and tests are recognized identically whether loaded directly from
 * `node_modules/yup` or bundled by esbuild (`!0`/`!1`, single-param parens, etc.).
 */
function normFnSrc(fn: unknown): string {
  if (typeof fn !== "function") return "";
  return Function.prototype.toString
    .call(fn)
    .replace(/\s+/g, " ")
    .trim()
    .replace(/!0\b/g, "true")
    .replace(/!1\b/g, "false")
    .replace(/==\s*undefined\b/g, "== null")
    .replace(/^\(([A-Za-z_$][\w$]*)\)\s*=>/, "$1 =>");
}

const RE_MIXED_DEFAULT_CHECK =
  /^(?:\(\)\s*=>\s*true|function(?:\s+[A-Za-z_$][\w$]*)?\s*\(\)\s*\{\s*return\s+true;?\s*\})$/;

const RE_STR_TRIM_TRANSFORM = /^val\s*=>\s*val\s*!=\s*null\s*\?\s*val\.trim\(\)\s*:\s*val$/;
const RE_STR_LOWER_TRANSFORM =
  /^value\s*=>\s*!isAbsent\d*\(value\)\s*\?\s*value\.toLowerCase\(\)\s*:\s*value$/;
const RE_STR_UPPER_TRANSFORM =
  /^value\s*=>\s*!isAbsent\d*\(value\)\s*\?\s*value\.toUpperCase\(\)\s*:\s*value$/;

const RE_STR_REQ_TEST = /^value\s*=>\s*!!value\.length$/;
const RE_STR_MIN_TEST =
  /^test\(value\)\s*\{\s*return\s+value\.length\s*>=\s*this\.resolve\(min\);?\s*\}$/;
const RE_STR_MAX_TEST =
  /^test\(value\)\s*\{\s*return\s+value\.length\s*<=\s*this\.resolve\(max\);?\s*\}$/;
const RE_STR_LEN_TEST =
  /^test\(value\)\s*\{\s*return\s+value\.length\s*===\s*this\.resolve\(length\);?\s*\}$/;
const RE_STR_MATCHES_TEST =
  /^value\s*=>\s*value\s*===\s*['"]['"]\s*&&\s*excludeEmptyString\s*\|\|\s*value\.search\(regex\)\s*!==\s*-1$/;
const RE_STR_TRIM_TEST =
  /^value\s*=>\s*isAbsent\d*\(value\)\s*\|\|\s*value\s*===\s*value\.trim\(\)$/;
const RE_STR_LOWER_TEST =
  /^value\s*=>\s*isAbsent\d*\(value\)\s*\|\|\s*value\s*===\s*value\.toLowerCase\(\)$/;
const RE_STR_UPPER_TEST =
  /^value\s*=>\s*isAbsent\d*\(value\)\s*\|\|\s*value\s*===\s*value\.toUpperCase\(\)$/;

const RE_NUM_MIN_TEST =
  /^test\(value\)\s*\{\s*return\s+value\s*>=\s*this\.resolve\(min\);?\s*\}$/;
const RE_NUM_MORE_TEST =
  /^test\(value\)\s*\{\s*return\s+value\s*>\s*this\.resolve\(more\);?\s*\}$/;
const RE_NUM_MAX_TEST =
  /^test\(value\)\s*\{\s*return\s+value\s*<=\s*this\.resolve\(max\);?\s*\}$/;
const RE_NUM_LESS_TEST =
  /^test\(value\)\s*\{\s*return\s+value\s*<\s*this\.resolve\(less\);?\s*\}$/;
const RE_NUM_INT_TEST = /^val\s*=>\s*Number\.isInteger\(val\)$/;

const RE_BOOL_IS_VALUE_TEST =
  /^test\(value\)\s*\{\s*return\s+isAbsent\d*\(value\)\s*\|\|\s*value\s*===\s*(true|false);?\s*\}$/;

const RE_DATE_MIN_TEST =
  /^test\(value\)\s*\{\s*return\s+value\s*>=\s*this\.resolve\(limit\);?\s*\}$/;
const RE_DATE_MAX_TEST =
  /^test\(value\)\s*\{\s*return\s+value\s*<=\s*this\.resolve\(limit\);?\s*\}$/;

const KNOWN_INTERNAL_TESTS = new Set<string>([
  "typeError",
  "nullable",
  "optionality",
  "whiteList",
  "blacklist",
]);

function isBuiltinStringCoerceTransform(src: string): boolean {
  return (
    src.includes("this.spec.coerce") &&
    src.includes("Array.isArray(value)") &&
    src.includes("objStringTag")
  );
}

function isBuiltinNumberCoerceTransform(src: string): boolean {
  return (
    src.includes("this.spec.coerce") &&
    src.includes("parsed.replace(/\\s/g") &&
    src.includes("parseFloat(parsed)")
  );
}

function isBuiltinBooleanCoerceTransform(src: string): boolean {
  return (
    src.includes("this.spec.coerce") &&
    src.includes("/^(true|1)$/i.test(String(value))") &&
    src.includes("/^(false|0)$/i.test(String(value))")
  );
}

function isBuiltinDateCoerceTransform(src: string): boolean {
  return (
    src.includes("this.spec.coerce") &&
    src.includes("parseIsoDate") &&
    src.includes("INVALID_DATE")
  );
}

function isDatetimeOffsetTest(src: string): boolean {
  return (
    src.includes("allowOffset") &&
    src.includes("parseDateStruct") &&
    src.includes("!!struct.z")
  );
}

function isDatetimePrecisionTest(src: string): boolean {
  return (
    src.includes("precision") &&
    src.includes("parseDateStruct") &&
    src.includes("struct.precision === precision")
  );
}

function isObjectExactTest(src: string): boolean {
  return (
    src.includes("unknown(this.schema, value)") &&
    src.includes("properties: unknownKeys.join")
  );
}

function isObjectNoUnknownTest(src: string): boolean {
  return (
    src.includes("unknown(this.schema, value)") &&
    src.includes("!noAllow || unknownKeys.length === 0")
  );
}

function extractRefCheckedNumber(val: unknown, label: string, path: string): number {
  if (isYupRef(val)) {
    fail(path, `yup.ref() in .${label}() cannot be compiled AOT`);
  }
  if (typeof val !== "number" || Number.isNaN(val)) {
    fail(path, `non-numeric parameter in .${label}() cannot be compiled AOT`);
  }
  return val;
}

function extractPrimitiveSet(
  set: ReadonlySet<unknown>,
  label: string,
  path: string,
): PrimitiveLiteral[] {
  const out: PrimitiveLiteral[] = [];
  for (const val of set) {
    if (isYupRef(val)) {
      fail(path, `yup.ref() in .${label}() cannot be compiled AOT`);
    }
    if (!isPrimitiveLiteral(val)) {
      fail(path, `non-primitive value '${typeof val}' in .${label}() cannot be compiled AOT`);
    }
    out.push(val);
  }
  return out;
}

function checkCommonUnsupported(raw: RawYupSchema, path: string): void {
  if (raw.conditions && raw.conditions.length > 0) {
    fail(path, ".when() conditional schemas cannot be compiled AOT");
  }
  if (raw.deps && raw.deps.length > 0) {
    fail(path, "sibling ref dependencies cannot be compiled AOT");
  }
  if (raw.spec?.strip === true) {
    fail(path, ".strip() field transform is not supported AOT");
  }
  if (raw.spec?.recursive === false) {
    fail(path, "non-recursive schemas (spec.recursive = false) are not supported AOT");
  }
  if (raw.internalTests) {
    for (const [key, val] of Object.entries(raw.internalTests)) {
      if (val && !KNOWN_INTERNAL_TESTS.has(key)) {
        fail(path, `unsupported internal Yup test '${key}'`);
      }
    }
  }
}

export interface ExtractYupOptions {
  /**
   * "validate" (default): exact `validateSync()` / `isValidSync()` semantics.
   * "cast": exact `cast()` semantics (always casts, skips validation tests, enforces `isType`).
   */
  readonly mode?: "validate" | "cast";
}

export function extractYupIR(schema: unknown, options: ExtractYupOptions = {}): CompiledIR {
  const mode = options.mode ?? "validate";
  const nodes: Array<IRNode | undefined> = [];
  // Cache keyed by (effectiveStrict, inValidatingObject) so shared schemas with different
  // inherited strictness contexts never alias each other.
  const seenMaps: [
    Map<object, NodeId>,
    Map<object, NodeId>,
    Map<object, NodeId>,
    Map<object, NodeId>,
  ] = [new Map(), new Map(), new Map(), new Map()];

  function getSeen(effectiveStrict: boolean, inValidatingObject: boolean): Map<object, NodeId> {
    const idx = (effectiveStrict ? 2 : 0) + (inValidatingObject ? 1 : 0);
    return seenMaps[idx] ?? seenMaps[0];
  }

  function alloc(node: IRNode): NodeId {
    const id = nodes.length;
    nodes.push(node);
    return id;
  }

  function visit(
    raw: unknown,
    path: string,
    parentStrict: boolean,
    inValidatingObject: boolean,
    ignoreOwnStrict = false,
  ): NodeId {
    if (isYupRef(raw)) {
      fail(path, "yup.ref() cannot be compiled AOT");
    }
    if (!isYupSchema(raw)) {
      fail(path, "expected a Yup v1 schema");
    }

    // Handle yup.lazy(() => ...) recursive thunks cleanly; reject value-dependent lazy(v => ...)
    if (raw.type === "lazy") {
      if (typeof raw.builder !== "function") {
        fail(path, "malformed yup.lazy() schema (missing builder function)");
      }
      const builderSrc = Function.prototype.toString.call(raw.builder);
      if (raw.builder.length > 0 || /\barguments\b/.test(builderSrc)) {
        fail(path, "value-dependent yup.lazy(value => ...) cannot be compiled AOT");
      }
      const lazySeen = getSeen(parentStrict, inValidatingObject);
      const existingLazy = lazySeen.get(raw);
      if (existingLazy !== undefined) return existingLazy;

      const resolved: unknown = Reflect.apply(raw.builder, raw, [undefined, {}]);
      if (resolved === raw) {
        fail(path, "direct cyclic yup.lazy(() => self) without container is uninhabited");
      }
      if (!isYupSchema(resolved)) {
        fail(path, "yup.lazy() builder did not return a Yup schema");
      }

      const resolvedStrict =
        mode === "cast"
          ? false
          : parentStrict || (!ignoreOwnStrict && resolved.spec?.strict === true);
      const resolvedInVal =
        mode === "cast"
          ? false
          : inValidatingObject || (resolved.type === "object" && !ignoreOwnStrict);
      const resolvedSeen = getSeen(resolvedStrict, resolvedInVal);
      const existingTarget = resolvedSeen.get(resolved);

      if (existingTarget !== undefined) {
        if (raw.spec?.optional === true) {
          const optId = alloc({ kind: "optional", inner: existingTarget });
          lazySeen.set(raw, optId);
          return optId;
        }
        lazySeen.set(raw, existingTarget);
        return existingTarget;
      }

      const id = nodes.length;
      nodes.push(undefined);
      lazySeen.set(raw, id);

      if (raw.spec?.optional === true) {
        const targetId = visit(resolved, path, parentStrict, inValidatingObject, ignoreOwnStrict);
        nodes[id] = { kind: "optional", inner: targetId };
        return id;
      }

      if (resolved.type === "lazy") {
        const targetId = visit(resolved, path, parentStrict, inValidatingObject, ignoreOwnStrict);
        const targetNode = nodes[targetId];
        if (!targetNode) {
          fail(path, "direct cyclic yup.lazy(() => self) without container is uninhabited");
        }
        nodes[id] = targetNode;
        return id;
      }

      resolvedSeen.set(resolved, id);
      nodes[id] = buildSchemaNode(resolved, path, resolvedStrict, resolvedInVal);
      return id;
    }

    const effectiveStrict =
      mode === "cast" ? false : parentStrict || (!ignoreOwnStrict && raw.spec?.strict === true);
    const nextInValidatingObject =
      mode === "cast"
        ? false
        : inValidatingObject || (raw.type === "object" && !ignoreOwnStrict);

    const seen = getSeen(effectiveStrict, nextInValidatingObject);
    const existing = seen.get(raw);
    if (existing !== undefined) return existing;

    const id = nodes.length;
    nodes.push(undefined);
    seen.set(raw, id);

    nodes[id] = buildSchemaNode(raw, path, effectiveStrict, nextInValidatingObject);
    return id;
  }

  function buildSchemaNode(
    raw: RawYupSchema,
    path: string,
    effectiveStrict: boolean,
    inValidatingObject: boolean,
  ): IRNode {
    checkCommonUnsupported(raw, path);

    const spec = raw.spec ?? {};
    const allowCoerce = !effectiveStrict && spec.coerce !== false;
    const isNullable = spec.nullable === true;
    const isOptional = spec.optional !== false;
    const hasExplicitDefault = "default" in spec;
    const defaultRawVal = spec.default;

    if (!effectiveStrict && hasExplicitDefault && typeof defaultRawVal === "function") {
      fail(path, "dynamic .default(() => ...) functions cannot be compiled AOT");
    }

    // Validate whitelist / blacklist up front so refs/non-primitives fail even in strict mode
    const hasWhitelist = Boolean(raw.internalTests?.whiteList);
    const hasBlacklist = Boolean(raw.internalTests?.blacklist);
    const whitelistValues =
      hasWhitelist && raw._whitelist
        ? extractPrimitiveSet(raw._whitelist, "oneOf", path)
        : null;
    const blacklistValues =
      hasBlacklist && raw._blacklist
        ? extractPrimitiveSet(raw._blacklist, "notOneOf", path)
        : null;

    // 1. Build core type node (with type-specific transforms and tests)
    let coreNode: IRNode;
    switch (raw.type) {
      case "string":
        coreNode = buildStringNode(raw, path, effectiveStrict, allowCoerce);
        break;
      case "number":
        coreNode = buildNumberNode(raw, path, allowCoerce);
        break;
      case "boolean":
        coreNode = buildBooleanNode(raw, path, allowCoerce);
        break;
      case "date":
        coreNode = buildDateNode(raw, path, allowCoerce);
        break;
      case "array":
        coreNode = buildArrayNode(raw, path, effectiveStrict, inValidatingObject);
        break;
      case "tuple":
        coreNode = buildTupleNode(raw, path, effectiveStrict, inValidatingObject);
        break;
      case "object":
        coreNode = buildObjectNode(raw, path, effectiveStrict, inValidatingObject);
        break;
      case "mixed":
        coreNode = buildMixedNode(raw, path);
        break;
      default:
        fail(path, `unsupported Yup schema type '${raw.type}'`);
    }

    // 2. Apply oneOf (whitelist — skips null/undefined because skipAbsent is true in Yup;
    //    null and undefined are governed exclusively by spec.nullable and default/spec.optional)
    if (mode === "validate" && whitelistValues !== null) {
      const nonAbsentWhitelist = whitelistValues.filter((v) => v !== null && v !== undefined);
      if (nonAbsentWhitelist.length === 0) {
        coreNode = { kind: "never" };
      } else if (raw.type === "mixed") {
        // mixed().oneOf([...]) has no type coercion or other checks; literal is exact!
        coreNode = { kind: "literal", values: nonAbsentWhitelist };
      } else {
        const baseId = alloc(coreNode);
        const litId = alloc({ kind: "literal", values: nonAbsentWhitelist });
        coreNode = { kind: "pipe", in: baseId, out: litId };
      }
    }

    // 3. Apply nullable wrapper uniformly across all schema types (including mixed)
    let wrappedNode: IRNode = coreNode;
    if (isNullable) {
      wrappedNode = { kind: "nullable", inner: alloc(wrappedNode) };
    }

    // 4. Apply defaults / prefaults (only in non-strict / cast mode)
    let handledUndefined = false;
    if (!effectiveStrict) {
      if (hasExplicitDefault) {
        if (defaultRawVal !== undefined) {
          const constVal = serializeConstValue(defaultRawVal, `${path}(default)`);
          if (raw.type === "object" || raw.type === "array" || raw.type === "tuple") {
            // Container _cast runs field/element casts on the explicit default value
            wrappedNode = { kind: "prefault", inner: alloc(wrappedNode), value: constVal };
            handledUndefined = true;
          } else {
            // Primitive/mixed _cast does NOT run transforms on the default value, then validates it.
            // Evaluate at compile time whether the constant default passes!
            const defaultValid =
              mode === "cast"
                ? Boolean(raw.isType?.(defaultRawVal))
                : Boolean(raw.isValidSync?.(undefined, { strict: false }));
            if (defaultValid) {
              wrappedNode = { kind: "default", inner: alloc(wrappedNode), value: constVal };
              handledUndefined = true;
            } else {
              // Default value fails validation/isType on `undefined` -> do NOT wrap in optional!
              handledUndefined = true;
            }
          }
        }
      } else if (raw.type === "object" && raw.fields && Object.keys(raw.fields).length > 0) {
        // Non-empty non-strict ObjectSchema invents a default object via _getDefault() on `undefined`
        // input (setting every declared key to `field.getDefault()`, shadowing Object.prototype keys
        // like `constructor` and honoring strict child defaults), then casts it.
        // Place prefault INSIDE nullable so `null` still returns `null` when `.nullable()` is set.
        const rawDefObj =
          typeof raw.getDefault === "function" ? raw.getDefault() : {};
        const defConst = serializeConstValue(
          rawDefObj !== undefined ? rawDefObj : {},
          `${path}(default)`,
        );
        if (isNullable && wrappedNode.kind === "nullable") {
          const prefaultedId = alloc({
            kind: "prefault",
            inner: wrappedNode.inner,
            value: defConst,
          });
          wrappedNode = { kind: "nullable", inner: prefaultedId };
        } else {
          wrappedNode = {
            kind: "prefault",
            inner: alloc(wrappedNode),
            value: defConst,
          };
        }
        handledUndefined = true;
      }
    }

    // 5. Apply optional wrapper (when spec.optional is true and undefined wasn't defaulted/prefaulted)
    if (!handledUndefined && isOptional) {
      wrappedNode = { kind: "optional", inner: alloc(wrappedNode) };
    }

    // 6. Apply notOneOf (blacklist — wraps outermost because skipAbsent is false in Yup)
    if (mode === "validate" && blacklistValues !== null && blacklistValues.length > 0) {
      wrappedNode = { kind: "exclude", inner: alloc(wrappedNode), values: blacklistValues };
    }

    return wrappedNode;
  }

  function buildStringNode(
    raw: RawYupSchema,
    path: string,
    effectiveStrict: boolean,
    allowCoerce: boolean,
  ): IRNode {
    const checks: StringCheckIR[] = [];

    // Inspect transforms in exact order (constructor coerce + trim/lowercase/uppercase)
    const transforms = raw.transforms ?? [];
    for (const [idx, fn] of transforms.entries()) {
      const src = normFnSrc(fn);
      if (idx === 0 && isBuiltinStringCoerceTransform(src)) {
        continue;
      }
      if (RE_STR_TRIM_TRANSFORM.test(src)) {
        if (!effectiveStrict) checks.push({ kind: "overwrite", op: "trim" });
        continue;
      }
      if (RE_STR_LOWER_TRANSFORM.test(src)) {
        if (!effectiveStrict) checks.push({ kind: "overwrite", op: "toLowerCase" });
        continue;
      }
      if (RE_STR_UPPER_TRANSFORM.test(src)) {
        if (!effectiveStrict) checks.push({ kind: "overwrite", op: "toUpperCase" });
        continue;
      }
      fail(path, "custom or unsupported string .transform() cannot be compiled AOT");
    }

    // Validate tests (always inspect so custom .test() fails loudly in validate mode)
    const tests = raw.tests ?? [];
    if (mode === "validate") {
      for (const t of tests) {
        const opts = t.OPTIONS;
        if (!opts || typeof opts.test !== "function") {
          fail(path, "malformed Yup string test");
        }
        const name = opts.name ?? "";
        const src = normFnSrc(opts.test);
        const params = opts.params ?? {};

        if (name === "required" && RE_STR_REQ_TEST.test(src)) {
          checks.push({ kind: "min_length", min: 1 });
          continue;
        }
        if (name === "min" && RE_STR_MIN_TEST.test(src)) {
          const min = extractRefCheckedNumber(params.min, "min", path);
          checks.push({ kind: "min_length", min });
          continue;
        }
        if (name === "max" && RE_STR_MAX_TEST.test(src)) {
          const max = extractRefCheckedNumber(params.max, "max", path);
          checks.push({ kind: "max_length", max });
          continue;
        }
        if (name === "length" && RE_STR_LEN_TEST.test(src)) {
          const length = extractRefCheckedNumber(params.length, "length", path);
          checks.push({ kind: "length_equals", length });
          continue;
        }
        if (params.regex instanceof RegExp && RE_STR_MATCHES_TEST.test(src)) {
          const pattern = toRegexSpec(params.regex, path);
          // Probe the verified Yup matches closure on "" to detect `excludeEmptyString: true`
          const allowEmpty =
            !params.regex.test("") && Reflect.apply(opts.test, null, [""]) === true;
          checks.push({
            kind: "regex",
            pattern,
            format: name || "matches",
            ...(allowEmpty ? { allowEmpty: true } : {}),
          });
          continue;
        }
        if (name === "datetime_offset" && isDatetimeOffsetTest(src)) {
          if (params.allowOffset !== true) {
            checks.push({
              kind: "regex",
              pattern: { source: "Z$", flags: "" },
              format: "datetime_offset",
              allowEmpty: true,
            });
          }
          continue;
        }
        if (name === "datetime_precision" && isDatetimePrecisionTest(src)) {
          const precision = params.precision;
          if (precision !== undefined) {
            if (typeof precision !== "number" || !Number.isInteger(precision) || precision <= 0) {
              checks.push({
                kind: "regex",
                pattern: { source: "(?!)", flags: "" },
                format: "datetime_precision",
                allowEmpty: true,
              });
            } else {
              checks.push({
                kind: "regex",
                pattern: {
                  source: `\\.\\d{${precision}}(?:Z|[+-]\\d{2}(?::?\\d{2})?)$`,
                  flags: "",
                },
                format: "datetime_precision",
                allowEmpty: true,
              });
            }
          }
          continue;
        }
        if (name === "trim" && RE_STR_TRIM_TEST.test(src)) {
          if (effectiveStrict) {
            checks.push({ kind: "is_normalized", op: "trim" });
          }
          continue;
        }
        if (name === "string_case") {
          if (RE_STR_LOWER_TEST.test(src)) {
            if (effectiveStrict) {
              checks.push({ kind: "is_normalized", op: "toLowerCase" });
            }
            continue;
          }
          if (RE_STR_UPPER_TEST.test(src)) {
            if (effectiveStrict) {
              checks.push({ kind: "is_normalized", op: "toUpperCase" });
            }
            continue;
          }
        }
        fail(path, `custom or unsupported string .test('${name || "anonymous"}') cannot be compiled AOT`);
      }
    }

    return {
      kind: "string",
      coerce: allowCoerce,
      ...(allowCoerce ? { coerceMode: "yup" as const } : {}),
      checks,
      lengthUnit: "utf16",
    };
  }

  function buildNumberNode(
    raw: RawYupSchema,
    path: string,
    allowCoerce: boolean,
  ): IRNode {
    const transforms = raw.transforms ?? [];
    for (const [idx, fn] of transforms.entries()) {
      const src = normFnSrc(fn);
      if (idx === 0 && isBuiltinNumberCoerceTransform(src)) continue;
      fail(path, "custom or unsupported number .transform() cannot be compiled AOT");
    }

    const checks: NumberCheckIR[] = [];
    if (mode === "validate") {
      for (const t of raw.tests ?? []) {
        const opts = t.OPTIONS;
        if (!opts || typeof opts.test !== "function") {
          fail(path, "malformed Yup number test");
        }
        const name = opts.name ?? "";
        const src = normFnSrc(opts.test);
        const params = opts.params ?? {};

        if (name === "min" && RE_NUM_MIN_TEST.test(src)) {
          const min = extractRefCheckedNumber(params.min, "min", path);
          checks.push({ kind: "gt", value: min, inclusive: true });
          continue;
        }
        if (name === "min" && RE_NUM_MORE_TEST.test(src)) {
          const more = extractRefCheckedNumber(params.more, "moreThan", path);
          checks.push({ kind: "gt", value: more, inclusive: false });
          continue;
        }
        if (name === "max" && RE_NUM_MAX_TEST.test(src)) {
          const max = extractRefCheckedNumber(params.max, "max", path);
          checks.push({ kind: "lt", value: max, inclusive: true });
          continue;
        }
        if (name === "max" && RE_NUM_LESS_TEST.test(src)) {
          const less = extractRefCheckedNumber(params.less, "lessThan", path);
          checks.push({ kind: "lt", value: less, inclusive: false });
          continue;
        }
        if (name === "integer" && RE_NUM_INT_TEST.test(src)) {
          checks.push({ kind: "format", format: "integer" });
          continue;
        }
        fail(path, `custom or unsupported number .test('${name || "anonymous"}') cannot be compiled AOT`);
      }
    }

    return {
      kind: "number",
      coerce: allowCoerce,
      ...(allowCoerce ? { coerceMode: "yup" as const } : {}),
      checks,
      allowInfinity: true,
    };
  }

  function buildBooleanNode(
    raw: RawYupSchema,
    path: string,
    allowCoerce: boolean,
  ): IRNode {
    const transforms = raw.transforms ?? [];
    for (const [idx, fn] of transforms.entries()) {
      const src = normFnSrc(fn);
      if (idx === 0 && isBuiltinBooleanCoerceTransform(src)) continue;
      fail(path, "custom or unsupported boolean .transform() cannot be compiled AOT");
    }

    let exactBool: boolean | undefined;
    if (mode === "validate") {
      for (const t of raw.tests ?? []) {
        const opts = t.OPTIONS;
        if (!opts || typeof opts.test !== "function") {
          fail(path, "malformed Yup boolean test");
        }
        const name = opts.name ?? "";
        const src = normFnSrc(opts.test);
        const match = name === "is-value" ? RE_BOOL_IS_VALUE_TEST.exec(src) : null;
        if (match) {
          exactBool = match[1] === "true";
          continue;
        }
        fail(path, `custom or unsupported boolean .test('${name || "anonymous"}') cannot be compiled AOT`);
      }
    }

    const baseNode: IRNode = {
      kind: "boolean",
      coerce: allowCoerce,
      ...(allowCoerce ? { coerceMode: "yup" as const } : {}),
    };
    if (exactBool === undefined) return baseNode;
    if (!allowCoerce) {
      return { kind: "literal", values: [exactBool] };
    }
    return {
      kind: "pipe",
      in: alloc(baseNode),
      out: alloc({ kind: "literal", values: [exactBool] }),
    };
  }

  function buildDateNode(
    raw: RawYupSchema,
    path: string,
    allowCoerce: boolean,
  ): IRNode {
    const transforms = raw.transforms ?? [];
    for (const [idx, fn] of transforms.entries()) {
      const src = normFnSrc(fn);
      if (idx === 0 && isBuiltinDateCoerceTransform(src)) continue;
      fail(path, "custom or unsupported date .transform() cannot be compiled AOT");
    }

    const checks: DateCheckIR[] = [];
    if (mode === "validate") {
      for (const t of raw.tests ?? []) {
        const opts = t.OPTIONS;
        if (!opts || typeof opts.test !== "function") {
          fail(path, "malformed Yup date test");
        }
        const name = opts.name ?? "";
        const src = normFnSrc(opts.test);
        const params = opts.params ?? {};

        if (name === "min" && RE_DATE_MIN_TEST.test(src)) {
          const limit = resolveDateParam(raw, params.min, "min", path);
          checks.push({ kind: "gt", valueMs: limit.getTime(), inclusive: true });
          continue;
        }
        if (name === "max" && RE_DATE_MAX_TEST.test(src)) {
          const limit = resolveDateParam(raw, params.max, "max", path);
          checks.push({ kind: "lt", valueMs: limit.getTime(), inclusive: true });
          continue;
        }
        fail(path, `custom or unsupported date .test('${name || "anonymous"}') cannot be compiled AOT`);
      }
    }

    return {
      kind: "date",
      coerce: allowCoerce,
      ...(allowCoerce ? { coerceMode: "yup" as const } : {}),
      checks,
    };
  }

  function resolveDateParam(raw: RawYupSchema, param: unknown, label: string, path: string): Date {
    if (isYupRef(param)) {
      fail(path, `yup.ref() in date .${label}() cannot be compiled AOT`);
    }
    if (param instanceof Date && !Number.isNaN(param.getTime())) {
      return param;
    }
    if (typeof raw.cast === "function") {
      const castVal = raw.cast(param);
      if (castVal instanceof Date && !Number.isNaN(castVal.getTime())) {
        return castVal;
      }
    }
    fail(path, `invalid date bound in .${label}()`);
  }

  function buildArrayNode(
    raw: RawYupSchema,
    path: string,
    effectiveStrict: boolean,
    inValidatingObject: boolean,
  ): IRNode {
    if (raw.transforms && raw.transforms.length > 0) {
      fail(path, "custom or unsupported array .transform() cannot be compiled AOT");
    }

    const checks: LengthCheckIR[] = [];
    if (mode === "validate") {
      for (const t of raw.tests ?? []) {
        const opts = t.OPTIONS;
        if (!opts || typeof opts.test !== "function") {
          fail(path, "malformed Yup array test");
        }
        const name = opts.name ?? "";
        const src = normFnSrc(opts.test);
        const params = opts.params ?? {};

        if (name === "min" && RE_STR_MIN_TEST.test(src)) {
          const min = extractRefCheckedNumber(params.min, "min", path);
          checks.push({ kind: "min_length", min });
          continue;
        }
        if (name === "max" && RE_STR_MAX_TEST.test(src)) {
          const max = extractRefCheckedNumber(params.max, "max", path);
          checks.push({ kind: "max_length", max });
          continue;
        }
        if (name === "length" && RE_STR_LEN_TEST.test(src)) {
          const length = extractRefCheckedNumber(params.length, "length", path);
          checks.push({ kind: "length_equals", length });
          continue;
        }
        fail(path, `custom or unsupported array .test('${name || "anonymous"}') cannot be compiled AOT`);
      }
    }

    // In Yup, ArraySchema._cast calls innerType.cast() unconditionally when the array itself is non-strict
    // (ignoring innerType.spec.strict!). When the array is strict, inner elements do NOT cast.
    const element =
      raw.innerType !== undefined
        ? visit(raw.innerType, `${path}[]`, effectiveStrict, inValidatingObject, !effectiveStrict)
        : alloc({ kind: "unknown" });

    let sparseMode: "skip" | "reject" = "skip";
    if (mode === "validate" && isYupSchema(raw.innerType)) {
      const holeValid =
        typeof raw.innerType.isValidSync === "function"
          ? Boolean(raw.innerType.isValidSync(undefined, { strict: true }))
          : raw.innerType.spec?.optional !== false;
      sparseMode = holeValid ? "skip" : "reject";
    }

    return {
      kind: "array",
      element,
      checks,
      preserveSparseHoles: sparseMode,
    };
  }

  function buildTupleNode(
    raw: RawYupSchema,
    path: string,
    effectiveStrict: boolean,
    inValidatingObject: boolean,
  ): IRNode {
    if (raw.transforms && raw.transforms.length > 0) {
      fail(path, "custom or unsupported tuple .transform() cannot be compiled AOT");
    }
    if (mode === "validate" && raw.tests && raw.tests.length > 0) {
      const name = raw.tests[0]?.OPTIONS?.name ?? "anonymous";
      fail(path, `custom or unsupported tuple .test('${name}') cannot be compiled AOT`);
    }
    const rawTypes = raw.spec?.types;
    if (!Array.isArray(rawTypes)) {
      fail(path, "malformed yup.tuple() schema (missing types array)");
    }
    const items = rawTypes.map((itemSchema, i) =>
      visit(itemSchema, `${path}[${i}]`, effectiveStrict, inValidatingObject, !effectiveStrict),
    );
    return { kind: "tuple", items, rest: null, exactLength: true };
  }

  function buildObjectNode(
    raw: RawYupSchema,
    path: string,
    effectiveStrict: boolean,
    inValidatingObject: boolean,
  ): IRNode {
    if (raw.transforms && raw.transforms.length > 0) {
      fail(path, "custom or unsupported object .transform() cannot be compiled AOT");
    }

    let hasExactTest = false;
    let hasNoUnknownTest = false;
    if (mode === "validate") {
      for (const t of raw.tests ?? []) {
        const opts = t.OPTIONS;
        if (!opts || typeof opts.test !== "function") {
          fail(path, "malformed Yup object test");
        }
        const name = opts.name ?? "";
        const src = normFnSrc(opts.test);

        if (name === "exact" && isObjectExactTest(src)) {
          hasExactTest = true;
          continue;
        }
        if (name === "noUnknown" && isObjectNoUnknownTest(src)) {
          hasNoUnknownTest = true;
          continue;
        }
        fail(path, `custom or unsupported object .test('${name || "anonymous"}') cannot be compiled AOT`);
      }
    }

    const specNoUnknown = raw.spec?.noUnknown === true;
    let objMode: ObjectModeIR;
    if (mode === "cast") {
      objMode = specNoUnknown ? { kind: "strip" } : { kind: "loose" };
    } else if (hasExactTest) {
      objMode = { kind: "strict" };
    } else if (hasNoUnknownTest && specNoUnknown) {
      objMode = effectiveStrict ? { kind: "strict" } : { kind: "strip" };
    } else if (specNoUnknown) {
      objMode = effectiveStrict ? { kind: "loose" } : { kind: "strip" };
    } else {
      objMode = { kind: "loose" };
    }

    const fields = raw.fields ?? {};
    const properties: ObjectPropertyIR[] = [];
    const yupFnDefaultKeys: string[] = [];
    const yupStrictFieldKeys: string[] = [];
    const yupProtoRejectKeys: string[] = [];
    for (const [k, fieldSchema] of Object.entries(fields)) {
      if (isYupRef(fieldSchema)) {
        fail(`${path}.${k}`, "yup.ref() in object shape cannot be compiled AOT");
      }
      // Inside a non-strict ObjectSchema._cast, a field's own `.strict()` is only honored
      // when `__validating` is true (i.e. inside ObjectSchema._validate, not ArraySchema._cast at root).
      const ignoreFieldStrict = !effectiveStrict && !inValidatingObject;
      const fieldId = visit(
        fieldSchema,
        `${path}.${k}`,
        effectiveStrict,
        inValidatingObject,
        ignoreFieldStrict,
      );
      properties.push({ key: k, schema: fieldId });

      // Track per-field strictness and default-on-undefined for exact Yup ObjectSchema._cast
      // behavior on function inputs (unwrapping yup.lazy() just like ObjectSchema._cast's field.resolve()).
      if (mode === "validate" && !effectiveStrict && isYupSchema(fieldSchema)) {
        let resolvedField: RawYupSchema = fieldSchema;
        if (resolvedField.type === "lazy" && typeof resolvedField.builder === "function") {
          const r: unknown = Reflect.apply(resolvedField.builder, resolvedField, [undefined, {}]);
          if (isYupSchema(r)) resolvedField = r;
        }
        if (resolvedField.spec?.strict === true && inValidatingObject) {
          yupStrictFieldKeys.push(k);
        } else {
          try {
            if (typeof resolvedField.cast === "function") {
              const casted = resolvedField.cast(undefined, { assert: false });
              if (casted !== undefined) yupFnDefaultKeys.push(k);
            }
          } catch {
            yupFnDefaultKeys.push(k);
          }
        }
        // When a declared key exists on Object.prototype (e.g. toString/constructor/valueOf) and
        // casting yields `undefined`, ObjectSchema._cast omits it from intermediateValue = {}, so
        // ObjectSchema._validate subsequently validates Object.prototype[k] strictly.
        if (k !== "__proto__" && Object.prototype.hasOwnProperty.call(Object.prototype, k)) {
          const protoVal: unknown = Reflect.get(Object.prototype, k);
          let protoOk = false;
          try {
            protoOk =
              typeof resolvedField.isValidSync === "function"
                ? Boolean(resolvedField.isValidSync(protoVal, { strict: true }))
                : false;
          } catch {
            protoOk = false;
          }
          if (!protoOk) yupProtoRejectKeys.push(k);
        }
      }
    }

    return {
      kind: "object",
      mode: objMode,
      properties,
      plainObjectOnly: true,
      ownKeysOnly: true,
      yupObject: mode === "cast" ? "cast" : effectiveStrict ? "strict" : "validate",
      ...(yupFnDefaultKeys.length > 0 ? { yupFnDefaultKeys } : {}),
      ...(yupStrictFieldKeys.length > 0 ? { yupStrictFieldKeys } : {}),
      ...(yupProtoRejectKeys.length > 0 ? { yupProtoRejectKeys } : {}),
      ...(effectiveStrict ? {} : { omitUndefinedProps: true }),
    };
  }

  function buildMixedNode(raw: RawYupSchema, path: string): IRNode {
    if (raw.transforms && raw.transforms.length > 0) {
      fail(path, "custom or unsupported mixed .transform() cannot be compiled AOT");
    }
    const checkSrc = normFnSrc(raw._typeCheck);
    if (!RE_MIXED_DEFAULT_CHECK.test(checkSrc)) {
      fail(path, "custom yup.mixed(checkFn) predicate closures cannot be compiled AOT");
    }
    if (mode === "validate" && raw.tests && raw.tests.length > 0) {
      const name = raw.tests[0]?.OPTIONS?.name ?? "anonymous";
      fail(path, `custom or unsupported mixed .test('${name}') cannot be compiled AOT`);
    }

    return { kind: "exclude", inner: alloc({ kind: "unknown" }), values: [null, undefined] };
  }

  const rootId = visit(schema, "$", false, false);
  return finalizeIR(rootId, nodes);
}

export function extractYupCastIR(schema: unknown): CompiledIR {
  return extractYupIR(schema, { mode: "cast" });
}

export function compileYupToCode(
  schema: unknown,
  options: { readonly target: CompileTarget; readonly runtimeSpecifier?: string },
): CompiledModuleOutput {
  const ir = extractYupIR(schema);
  return compileIRToCode(ir, {
    target: options.target,
    runtimeSpecifier: options.runtimeSpecifier ?? "@turboschema/runtime",
  });
}

export const yupFrontend = {
  name: "@turboschema/yup",
  packageNames: ["@turboschema/yup", "turboschema/yup"],
  schemaImportSpecifiers: ["yup"],
  defaultRuntimeSpecifier: "@turboschema/runtime",
  match: isYupSchema,
  extract: (schema: unknown): CompiledIR => extractYupIR(schema),
  extractCast: extractYupCastIR,
} as const;
