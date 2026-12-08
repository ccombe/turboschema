/**
 * Strictly typed, library-agnostic Intermediate Representation (IR) for turboschema.
 *
 * Frontends (zod-opt, valibot-opt, etc.) extract live schema graphs into CompiledIR.
 * Shared analysis passes compute exact fixed-point mutability (for zero-copy strict
 * containers) and property optionality ladders, and @turboschema/codegen emits
 * standalone zero-eval JS parsers and specialized JSON stringifiers.
 */

export type NodeId = number;

export interface RegexSpec {
  readonly source: string;
  readonly flags: string;
}

export type StringCheckIR =
  | { readonly kind: "min_length"; readonly min: number }
  | { readonly kind: "max_length"; readonly max: number }
  | { readonly kind: "length_equals"; readonly length: number }
  | { readonly kind: "regex"; readonly pattern: RegexSpec; readonly format: string; readonly allowEmpty?: boolean }
  | { readonly kind: "is_normalized"; readonly op: "trim" | "toLowerCase" | "toUpperCase" }
  | { readonly kind: "starts_with"; readonly prefix: string }
  | { readonly kind: "ends_with"; readonly suffix: string }
  | { readonly kind: "includes"; readonly needle: string; readonly position: number | undefined }
  | {
      readonly kind: "url";
      readonly protocol: RegexSpec | undefined;
      readonly hostname: RegexSpec | undefined;
      readonly normalize: boolean;
      /** When true, validates URL via new URL(raw) without trimming/mutating (Valibot/ArkType semantics). */
      readonly preserveRaw?: boolean;
    }
  | { readonly kind: "jwt"; readonly alg: string | undefined }
  | { readonly kind: "ipv6" }
  | { readonly kind: "cidrv6" }
  | { readonly kind: "base64" }
  | { readonly kind: "base64url" }
  | { readonly kind: "credit_card" }
  | { readonly kind: "iban" }
  | { readonly kind: "typia_date_time" }
  | { readonly kind: "typia_time" }
  | { readonly kind: "typia_regex" }
  | {
      readonly kind: "string_pred";
      readonly pred: "trimmed" | "lowercased" | "uppercased" | "capitalized" | "uncapitalized";
    }
  | {
      readonly kind: "overwrite";
      readonly op:
        | "trim"
        | "trimStart"
        | "trimEnd"
        | "toLowerCase"
        | "toUpperCase"
        | "capitalize"
        | "uncapitalize";
    };

export type NumberFormatIR = "integer" | "safeint" | "int32" | "uint32" | "float32" | "float64";

export type NumberCheckIR =
  | { readonly kind: "format"; readonly format: NumberFormatIR }
  | { readonly kind: "gt"; readonly value: number; readonly inclusive: boolean }
  | { readonly kind: "lt"; readonly value: number; readonly inclusive: boolean }
  | {
      readonly kind: "multiple_of";
      readonly value: number;
      /** Exact JS modulo (v % k === 0) without float epsilon tolerance (Valibot/ArkType semantics). */
      readonly exact?: boolean;
      /** Decimal-fixed remainder matching Effect v3 Number.remainder(v, k) === 0 semantics. */
      readonly decimalFixed?: boolean;
      /** Exact BigInt decimal divisibility (Typia _isMultipleOf semantics). */
      readonly decimal?: boolean;
    };

export type BigIntFormatIR = "int64" | "uint64";

export type BigIntCheckIR =
  | { readonly kind: "format"; readonly format: BigIntFormatIR }
  | { readonly kind: "gt"; readonly value: bigint; readonly inclusive: boolean }
  | { readonly kind: "lt"; readonly value: bigint; readonly inclusive: boolean }
  | { readonly kind: "multiple_of"; readonly value: bigint };

export type DateCheckIR =
  | { readonly kind: "gt"; readonly valueMs: number; readonly inclusive: boolean }
  | { readonly kind: "lt"; readonly valueMs: number; readonly inclusive: boolean };

export type LengthCheckIR =
  | { readonly kind: "min_length"; readonly min: number }
  | { readonly kind: "max_length"; readonly max: number }
  | { readonly kind: "length_equals"; readonly length: number };

export type SizeCheckIR =
  | { readonly kind: "min_size"; readonly min: number }
  | { readonly kind: "max_size"; readonly max: number }
  | { readonly kind: "size_equals"; readonly size: number };

export type PrimitiveLiteral = string | number | bigint | boolean | null | undefined;

export type ObjectModeIR =
  | { readonly kind: "strip" }
  | { readonly kind: "strict" }
  | { readonly kind: "loose" }
  | { readonly kind: "catchall"; readonly schema: NodeId; readonly validateDeclaredProps?: boolean };

export interface ObjectPropertyIR {
  readonly key: string;
  readonly schema: NodeId;
}

export interface DiscriminatorCaseIR {
  readonly value: string | number | boolean | null;
  readonly target: NodeId;
}

export interface DiscriminatorTableIR {
  readonly key: string;
  readonly cases: ReadonlyArray<DiscriminatorCaseIR>;
}

/**
 * A statically serializable constant value (used by .default(), .prefault(), .catch(), v.fallback()).
 * Emitted as a fresh JS expression on every invocation so mutable defaults (arrays/objects)
 * are never aliased across parses.
 */
/**
 * Represents a verified JS closure compiled AOT:
 * - "inline": closed pure JS function expression or native builtin identifier (Tier 1)
 * - "slot":   hoisted closure parameter _c{index} passed to a factory (Tier 2A)
 */
export type ClosureIR =
  | { readonly kind: "inline"; readonly source: string }
  | { readonly kind: "slot"; readonly index: number };

/**
 * Callback provided by @turboschema/transform to analyze live JS closures using TS AST
 * without introducing a TypeScript dependency into @turboschema/ir or schema frontends.
 */
export type ClosureAnalyzer = (
  fn: unknown,
  opts?: { readonly maxArgs?: number },
) => ClosureIR | null;

export type ConstExprIR =
  | { readonly kind: "primitive"; readonly value: PrimitiveLiteral }
  | { readonly kind: "date"; readonly ms: number }
  | { readonly kind: "array"; readonly items: ReadonlyArray<ConstExprIR> }
  | { readonly kind: "object"; readonly entries: ReadonlyArray<readonly [string, ConstExprIR]> }
  | { readonly kind: "closure"; readonly closure: ClosureIR };

export type CoerceModeIR = "zod" | "yup";

export type IRNode =
  | {
      readonly kind: "string";
      readonly coerce: boolean;
      /** Coercion semantics when coerce is true (default: "zod"). */
      readonly coerceMode?: CoerceModeIR;
      readonly checks: ReadonlyArray<StringCheckIR>;
      /** Unit for min/max/length checks (default: "codepoint" for Zod v4; "utf16" for Valibot/Yup). */
      readonly lengthUnit?: "codepoint" | "utf16";
    }
  | {
      readonly kind: "number";
      readonly coerce: boolean;
      /** Coercion semantics when coerce is true (default: "zod"). */
      readonly coerceMode?: CoerceModeIR;
      readonly checks: ReadonlyArray<NumberCheckIR>;
      /** When true, ±Infinity are accepted (Valibot / Effect / Yup semantics). */
      readonly allowInfinity?: boolean;
      /** When true, NaN is also accepted on the base type check (Effect Schema.Number semantics). */
      readonly allowNaN?: boolean;
    }
  | { readonly kind: "bigint"; readonly coerce: boolean; readonly checks: ReadonlyArray<BigIntCheckIR> }
  | { readonly kind: "boolean"; readonly coerce: boolean; readonly coerceMode?: CoerceModeIR }
  | {
      readonly kind: "date";
      readonly coerce: boolean;
      readonly coerceMode?: CoerceModeIR;
      readonly checks: ReadonlyArray<DateCheckIR>;
      /** When true, Invalid Date passes the base instanceof check (Effect Schema.DateFromSelf semantics). */
      readonly allowInvalid?: boolean;
    }
  | { readonly kind: "null" }
  | { readonly kind: "undefined" }
  | { readonly kind: "void" }
  | { readonly kind: "nan" }
  | { readonly kind: "any" }
  | { readonly kind: "unknown" }
  | { readonly kind: "never" }
  | { readonly kind: "function" }
  | { readonly kind: "literal"; readonly values: ReadonlyArray<PrimitiveLiteral> }
  | { readonly kind: "enum"; readonly values: ReadonlyArray<string | number> }
  | {
      readonly kind: "object";
      readonly mode: ObjectModeIR;
      readonly properties: ReadonlyArray<ObjectPropertyIR>;
      /** When true, arrays pass the initial object type guard (Valibot/ArkType object semantics). */
      readonly acceptsArray?: boolean;
      /** When true, loose/catchall extra keys only include own keys excluding __proto__/constructor/prototype (Valibot). */
      readonly ownExtraKeys?: boolean;
      /** When true, functions also pass the initial object type guard (ArkType domain: "object" semantics). */
      readonly acceptsFunction?: boolean;
      /** When true, extra-key checks iterate own enumerable keys only (ArkType semantics). */
      readonly ownKeysOnly?: boolean;
      /** When true, excess-property checks inspect all own string keys including non-enumerable ones (Effect Reflect.ownKeys semantics). */
      readonly includeNonEnumOwnKeys?: boolean;
      /** When true, declared "__proto__" properties are validated on input without assigning own "__proto__" on output (Effect semantics). */
      readonly validateDeclaredProto?: boolean;
      /** When true, optional properties check Object.hasOwn() rather than `in` (Effect TypeLiteral semantics). */
      readonly optionalOwnKeysOnly?: boolean;
      /** When true, required keys whose schema accepts undefined do not reject missing keys (Effect non-exact TypeLiteral semantics). */
      readonly allowMissingUndefinedRequired?: boolean;
      /** When true, only `[object Object]` values pass the object guard (Yup yup.object() semantics). */
      readonly plainObjectOnly?: boolean;
      /** When true, declared properties whose output is `undefined` are omitted (Yup non-strict object cast). */
      readonly omitUndefinedProps?: boolean;
      /** When true, validates in-place and returns the exact input reference without stripping/cloning (Typia semantics). */
      readonly preserveRef?: boolean;
      /** When true, preserves input object identity/prototype/kind (Array, Date, Function, null-proto, inherited/non-enum props) on unchanged outputs, validates declared/undeclared `"__proto__"`, and clones lazily via `_arkClone` on mutation/delete (ArkType semantics). */
      readonly preserveObjectIdentity?: boolean;
      /** Exact Yup v1 ObjectSchema mode: strict (no cast, returns v, skips fields on fn), validate (cast+validate, skips fields on unchanged fn), or cast. */
      readonly yupObject?: "strict" | "validate" | "cast";
      /** Declared non-strict keys whose `_cast(undefined)` produces a non-undefined value (for Yup function-input cast tracking). */
      readonly yupFnDefaultKeys?: ReadonlyArray<string>;
      /** Declared keys whose own `.strict()` is honored inside `ObjectSchema._cast` (skipped during cast). */
      readonly yupStrictFieldKeys?: ReadonlyArray<string>;
      /** Declared Object.prototype keys whose strict validation rejects `Object.prototype[k]` when cast yields `undefined`. */
      readonly yupProtoRejectKeys?: ReadonlyArray<string>;
    }
  | {
      readonly kind: "array";
      readonly element: NodeId;
      readonly checks: ReadonlyArray<LengthCheckIR>;
      /** When true, validates in-place and returns the exact input reference without densifying sparse arrays (Typia semantics). */
      readonly preserveRef?: boolean;
      /** When true, sparse array holes are preserved rather than materialized to own undefined slots (ArkType semantics). */
      readonly preserveHoles?: boolean;
      /** When set (Yup), preserves sparse array holes instead of densifying them ("skip" skips holes; "reject" rejects any hole). */
      readonly preserveSparseHoles?: "skip" | "reject";
    }
  | {
      readonly kind: "tuple";
      readonly items: ReadonlyArray<NodeId>;
      readonly rest: NodeId | null;
      /** When true, strips extra items and never truncates missing trailing slots (Valibot v.tuple()). */
      readonly stripExtra?: boolean;
      readonly checks?: ReadonlyArray<LengthCheckIR>;
      /** When true, input length must equal items.length even for optional trailing items (Yup tuple semantics). */
      readonly exactLength?: boolean;
      /** When true, only items explicitly wrapped in an `optional` node may be omitted (Effect Tuple semantics). */
      readonly explicitOptionalOnly?: boolean;
      /** When true, validates in-place and returns the exact input reference (Typia semantics). */
      readonly preserveRef?: boolean;
      /** When true, sparse array holes are preserved and required prefix elements never allow shorter arrays (ArkType semantics). */
      readonly preserveHoles?: boolean;
    }
  | {
      readonly kind: "record";
      readonly key: NodeId;
      readonly value: NodeId;
      readonly partial: boolean;
      readonly requiredKeys: ReadonlyArray<string | number> | null;
      /** When true, skips raw __proto__, constructor, prototype keys and validates values before writing (Valibot v.record()). */
      readonly skipProtoKeys?: boolean;
      /** When true, keys failing the key schema are ignored/stripped instead of failing (Effect Record default onExcessProperty: "ignore"). */
      readonly skipInvalidKeys?: boolean;
      /** When true, keys failing the key schema are preserved unmodified on output (Effect Record onExcessProperty: "preserve"). */
      readonly preserveInvalidKeys?: boolean;
      /** When true, own "__proto__" keys are validated against key/value schemas rather than silently skipped (Effect Record semantics). */
      readonly validateProtoKey?: boolean;
      /** When true, uses non-null non-array object check and string-only keys (Effect Predicate.isRecord semantics). */
      readonly looseObjectGuard?: boolean;
      /** When true, validates every own enumerable key (including __proto__) in-place and returns the exact input reference (Typia semantics). */
      readonly validateAllOwnKeys?: boolean;
    }
  | {
      readonly kind: "set";
      readonly value: NodeId;
      readonly checks: ReadonlyArray<SizeCheckIR>;
      /** When true, size checks run only on the deduplicated output Set (Valibot v.pipe(v.set(...), ...)). */
      readonly checkSizeAfterTransform?: boolean;
    }
  | {
      readonly kind: "map";
      readonly key: NodeId;
      readonly value: NodeId;
      readonly checks: ReadonlyArray<SizeCheckIR>;
      /** When true, size checks run only on the output Map (Valibot v.pipe(v.map(...), ...)). */
      readonly checkSizeAfterTransform?: boolean;
    }
  | {
      readonly kind: "optional";
      readonly inner: NodeId;
      /** When true, only missing object keys are allowed; explicit undefined is rejected (Valibot v.exactOptional() / Effect optionalWith({ exact: true })). */
      readonly exact?: boolean;
      /** When true, does not bubble up inner defaults/fallbacks in object optionality (Valibot). */
      readonly shallow?: boolean;
      /** When true, explicit null input on an object property is omitted from output (Effect optionalWith({ nullable: true })). */
      readonly omitNull?: boolean;
    }
  | {
      readonly kind: "nullable";
      readonly inner: NodeId;
      /** When true, does not bubble up inner optionality in object properties (Valibot). */
      readonly shallow?: boolean;
    }
  | { readonly kind: "nonoptional"; readonly inner: NodeId }
  | { readonly kind: "not_nullable" }
  | { readonly kind: "readonly"; readonly inner: NodeId }
  | {
      readonly kind: "default";
      readonly inner: NodeId;
      readonly value: ConstExprIR;
      /** When true, only missing keys trigger the default; explicit undefined is validated against inner (ArkType / Effect exact default). */
      readonly exact?: boolean;
      /** When true with `exact: true`, passes the default value through `inner` at runtime (ArkType default morph/validation semantics). */
      readonly parseDefault?: boolean;
      /** When true, explicit null also triggers the default (Effect optionalWith({ nullable: true, default })). */
      readonly nullAsDefault?: boolean;
    }
  | {
      readonly kind: "prefault";
      readonly inner: NodeId;
      readonly value: ConstExprIR;
      /** When true, missing object keys are rejected; default only applies to explicit undefined/null (Valibot v.undefinedable()/v.nullable()). */
      readonly requiredKey?: boolean;
      /** Which nullish values trigger the default before running inner (default: "undefined"). */
      readonly trigger?: "undefined" | "null" | "nullish";
    }
  | {
      readonly kind: "catch";
      readonly inner: NodeId;
      readonly value: ConstExprIR;
      /** When true, missing object keys directly receive fallback without invoking inner (Valibot v.fallback() with defined value). */
      readonly fallbackOnMissing?: boolean;
      /** When true, inherits object optionality verbatim from inner without promoting to optional (Valibot v.fallback(schema, undefined)). */
      readonly inheritOptionality?: boolean;
    }
  | { readonly kind: "exclude"; readonly inner: NodeId; readonly values: ReadonlyArray<PrimitiveLiteral> }
  | {
      readonly kind: "union";
      readonly options: ReadonlyArray<NodeId>;
      readonly discriminator: DiscriminatorTableIR | null;
      /** When true, does not bubble up option optionality in object properties (Valibot). */
      readonly shallow?: boolean;
    }
  | {
      readonly kind: "intersection";
      readonly left: NodeId;
      readonly right: NodeId;
      /** When true, preserves branch strictness and merges NaN with NaN (Valibot v.intersect()). */
      readonly preserveStrict?: boolean;
    }
  | { readonly kind: "pipe"; readonly in: NodeId; readonly out: NodeId }
  | {
      readonly kind: "builtin_transform";
      readonly op: "number_from_string" | "date_from_string" | "date_from_number" | "parse_json";
    }
  | {
      readonly kind: "custom_check";
      readonly closure: ClosureIR;
      readonly message?: string;
      readonly forwardPath?: ReadonlyArray<string | number>;
    }
  | {
      readonly kind: "custom_transform";
      readonly closure: ClosureIR;
    };

export type OptInKind = "optional" | "defaulted" | undefined;
export type OptOutKind = "optional" | undefined;

export interface CompiledIR {
  readonly rootId: NodeId;
  readonly nodes: ReadonlyArray<IRNode>;
  /**
   * True if node i can return a value !== its input (e.g. coercion, defaults, stripping,
   * string overwrites, readonly freeze, or containing a mutating child).
   * When false, strict containers can validate in-place with zero allocation.
   */
  readonly mutates: ReadonlyArray<boolean>;
  /**
   * Exact input optionality ladder per node ("defaulted" > "optional" > undefined).
   */
  readonly optin: ReadonlyArray<OptInKind>;
  /**
   * Exact output optionality per node ("optional" | undefined).
   */
  readonly optout: ReadonlyArray<OptOutKind>;
}

export class TurboSchemaCompileError extends Error {
  readonly schemaPath: string;

  constructor(schemaPath: string, message: string, prefix = "turboschema") {
    super(`[${prefix}] cannot compile schema at ${schemaPath}: ${message}`);
    this.name = "TurboSchemaCompileError";
    this.schemaPath = schemaPath;
  }
}

/** Alias retained for zod-opt ergonomics. */
export const ZodOptCompileError = TurboSchemaCompileError;

export function toRegexSpec(re: RegExp, path = "$"): RegexSpec {
  if (re.flags.includes("g") || re.flags.includes("y")) {
    throw new TurboSchemaCompileError(
      path,
      `stateful regex flags ('g'/'y') in /${re.source}/${re.flags} are not supported in AOT mode`,
    );
  }
  return { source: re.source, flags: re.flags };
}

/**
 * Returns true iff `fn` is a provably side-effect-free identity function such as
 * `(value) => value`, `value => value`, `(value) => { return value; }`, or
 * `function(value) { return value; }`.
 */
export function isIdentityTransform(fn: unknown): boolean {
  if (typeof fn !== "function") return false;
  const src = Function.prototype.toString.call(fn).trim();
  const arrow =
    /^\(?\s*([A-Za-z_$][\w$]*)\s*\)?\s*=>\s*(?:\{\s*return\s+([A-Za-z_$][\w$]*)\s*;?\s*\}|\(?\s*([A-Za-z_$][\w$]*)\s*\)?)$/.exec(
      src,
    );
  if (arrow) return arrow[1] === (arrow[2] ?? arrow[3]);
  const func =
    /^function(?:\s+[A-Za-z_$][\w$]*)?\s*\(\s*([A-Za-z_$][\w$]*)\s*\)\s*\{\s*return\s+([A-Za-z_$][\w$]*)\s*;?\s*\}$/.exec(
      src,
    );
  if (func) return func[1] === func[2];
  return false;
}

export function serializeConstValue(
  val: unknown,
  path: string,
  seenObjs = new Set<object>(),
): ConstExprIR {
  if (
    val === null ||
    val === undefined ||
    typeof val === "string" ||
    typeof val === "number" ||
    typeof val === "boolean" ||
    typeof val === "bigint"
  ) {
    return { kind: "primitive", value: val };
  }
  if (val instanceof Date) {
    return { kind: "date", ms: val.getTime() };
  }
  if (typeof val === "object") {
    if (seenObjs.has(val)) {
      throw new TurboSchemaCompileError(path, "cyclic default/catch value cannot be serialized AOT");
    }
    seenObjs.add(val);
    try {
      if (Array.isArray(val)) {
        return {
          kind: "array",
          items: val.map((item, i) => serializeConstValue(item, `${path}[${i}]`, seenObjs)),
        };
      }
      const proto = Object.getPrototypeOf(val);
      if (proto !== Object.prototype && proto !== null) {
        throw new TurboSchemaCompileError(
          path,
          `non-plain object default/catch value (${proto?.constructor?.name ?? "unknown"}) cannot be serialized AOT`,
        );
      }
      const entries: Array<readonly [string, ConstExprIR]> = [];
      for (const [k, v] of Object.entries(val)) {
        entries.push([k, serializeConstValue(v, `${path}.${k}`, seenObjs)]);
      }
      return { kind: "object", entries };
    } finally {
      seenObjs.delete(val);
    }
  }
  throw new TurboSchemaCompileError(
    path,
    `default/catch value of type '${typeof val}' cannot be serialized AOT`,
  );
}

function unwrapObjectNode(
  nodes: ReadonlyArray<IRNode | undefined>,
  id: NodeId,
): Extract<IRNode, { kind: "object" }> | null {
  const node = nodes[id];
  if (!node) return null;
  if (node.kind === "object") return node;
  if (node.kind === "readonly") return unwrapObjectNode(nodes, node.inner);
  return null;
}

function extractDiscriminatorValues(
  nodes: ReadonlyArray<IRNode | undefined>,
  nodeId: NodeId,
): Array<string | number | boolean | null> | null {
  const node = nodes[nodeId];
  if (!node) return null;
  if (node.kind === "literal") {
    const out: Array<string | number | boolean | null> = [];
    for (const v of node.values) {
      if (
        typeof v === "string" ||
        typeof v === "number" ||
        typeof v === "boolean" ||
        v === null
      ) {
        if (typeof v === "number" && Number.isNaN(v)) return null;
        out.push(v);
      } else {
        return null;
      }
    }
    return out.length > 0 ? out : null;
  }
  if (node.kind === "enum") {
    return [...node.values];
  }
  if (node.kind === "null") {
    return [null];
  }
  return null;
}

export function tryBuildDiscriminator(
  nodes: ReadonlyArray<IRNode | undefined>,
  optionIds: ReadonlyArray<NodeId>,
  explicitKey?: string,
): DiscriminatorTableIR | null {
  if (optionIds.length < 2) return null;
  const objNodes: Array<{ id: NodeId; obj: Extract<IRNode, { kind: "object" }> }> = [];
  for (const id of optionIds) {
    const obj = unwrapObjectNode(nodes, id);
    if (!obj) return null;
    objNodes.push({ id, obj });
  }

  const firstObj = objNodes[0];
  if (!firstObj) return null;
  const candidateKeys: string[] = explicitKey
    ? [explicitKey]
    : firstObj.obj.properties.map((p) => p.key);

  for (const key of candidateKeys) {
    if (key === "__proto__") continue;
    const seen = new Set<string | number | boolean | null>();
    const cases: DiscriminatorCaseIR[] = [];
    let valid = true;

    for (const { id, obj } of objNodes) {
      const prop = obj.properties.find((p) => p.key === key);
      if (!prop) {
        valid = false;
        break;
      }
      const vals = extractDiscriminatorValues(nodes, prop.schema);
      if (!vals) {
        valid = false;
        break;
      }
      for (const v of vals) {
        if (seen.has(v)) {
          valid = false;
          break;
        }
        seen.add(v);
        cases.push({ value: v, target: id });
      }
      if (!valid) break;
    }

    if (valid && cases.length > 0) {
      return { key, cases };
    }
  }
  return null;
}

export function getFiniteRecordKeys(
  nodes: ReadonlyArray<IRNode | undefined>,
  keyNodeId: NodeId,
): Array<string | number> | null {
  const node = nodes[keyNodeId];
  if (!node) return null;
  if (node.kind === "enum") {
    return [...node.values];
  }
  if (node.kind === "literal") {
    const keys: Array<string | number> = [];
    for (const v of node.values) {
      if (typeof v === "string" || typeof v === "number") {
        keys.push(v);
      }
    }
    return keys.length === node.values.length ? keys : null;
  }
  return null;
}

export function computeOptionality(nodes: ReadonlyArray<IRNode>): {
  optin: OptInKind[];
  optout: OptOutKind[];
} {
  const optin = new Array<OptInKind>(nodes.length).fill(undefined);
  const optout = new Array<OptOutKind>(nodes.length).fill(undefined);

  let changed = true;
  while (changed) {
    changed = false;
    for (const [i, n] of nodes.entries()) {
      let nextIn: OptInKind = optin[i];
      let nextOut: OptOutKind = optout[i];

      switch (n.kind) {
        case "optional":
          nextIn = n.shallow ? "optional" : optin[n.inner] === "defaulted" ? "defaulted" : "optional";
          nextOut = "optional";
          break;
        case "default":
          nextIn = "defaulted";
          nextOut = undefined;
          break;
        case "prefault":
          nextIn = n.requiredKey || n.trigger === "null" ? undefined : "defaulted";
          nextOut = undefined;
          break;
        case "catch":
          if (n.inheritOptionality) {
            nextIn = optin[n.inner];
            nextOut = optout[n.inner];
          } else if (n.fallbackOnMissing) {
            nextIn = "defaulted";
            nextOut = undefined;
          } else {
            nextIn = optin[n.inner] === "defaulted" ? "defaulted" : "optional";
            nextOut = optout[n.inner];
          }
          break;
        case "nullable":
          if (n.shallow) {
            nextIn = undefined;
            nextOut = undefined;
          } else {
            nextIn = optin[n.inner];
            nextOut = optout[n.inner];
          }
          break;
        case "readonly":
          nextIn = optin[n.inner];
          nextOut = optout[n.inner];
          break;
        case "exclude": {
          const rejectsUndef = n.values.includes(undefined);
          nextIn = rejectsUndef ? undefined : optin[n.inner];
          nextOut = rejectsUndef ? undefined : optout[n.inner];
          break;
        }
        case "pipe": {
          const outNode = nodes[n.out];
          nextIn = optin[n.in];
          nextOut = outNode?.kind === "custom_check" ? optout[n.in] : optout[n.out];
          break;
        }
        case "union": {
          if (n.shallow) {
            nextIn = undefined;
            nextOut = undefined;
            break;
          }
          let uIn: OptInKind = undefined;
          let uOut: OptOutKind = undefined;
          for (const opt of n.options) {
            const oi = optin[opt];
            if (oi === "defaulted") uIn = "defaulted";
            else if (oi === "optional" && uIn === undefined) uIn = "optional";
            if (optout[opt] === "optional") uOut = "optional";
          }
          nextIn = uIn;
          nextOut = uOut;
          break;
        }
        default:
          nextIn = undefined;
          nextOut = undefined;
          break;
      }

      if (nextIn !== optin[i] || nextOut !== optout[i]) {
        optin[i] = nextIn;
        optout[i] = nextOut;
        changed = true;
      }
    }
  }

  return { optin, optout };
}

export function computeMutates(
  nodes: ReadonlyArray<IRNode>,
  optin: ReadonlyArray<OptInKind>,
): boolean[] {
  const mutates = new Array<boolean>(nodes.length).fill(false);

  for (const [i, n] of nodes.entries()) {
    switch (n.kind) {
      case "string":
        if (
          n.coerce ||
          n.checks.some((c) => c.kind === "overwrite" || (c.kind === "url" && c.normalize))
        ) {
          mutates[i] = true;
        }
        break;
      case "number":
      case "bigint":
      case "boolean":
      case "date":
        if (n.coerce) mutates[i] = true;
        break;
      case "object":
        if (
          !n.preserveRef &&
          (n.mode.kind === "strip" ||
            n.omitUndefinedProps === true ||
            (!n.preserveObjectIdentity && n.properties.some((p) => p.key === "__proto__")))
        ) {
          mutates[i] = true;
        }
        break;
      case "tuple": {
        const lastItem = n.items[n.items.length - 1];
        if (
          !n.preserveRef &&
          (n.stripExtra || (!n.exactLength && lastItem !== undefined && optin[lastItem] !== undefined))
        ) {
          mutates[i] = true;
        }
        break;
      }
      case "record":
        if ((!n.validateAllOwnKeys && n.skipInvalidKeys) || n.preserveInvalidKeys) mutates[i] = true;
        break;
      case "optional":
        if (n.omitNull) mutates[i] = true;
        break;
      case "default":
      case "prefault":
      case "catch":
      case "readonly":
      case "intersection":
      case "pipe":
      case "builtin_transform":
      case "custom_transform":
        mutates[i] = true;
        break;
      default:
        break;
    }
  }

  let changed = true;
  while (changed) {
    changed = false;
    for (const [i, n] of nodes.entries()) {
      if (mutates[i]) continue;
      let m = false;
      switch (n.kind) {
        case "object":
          m =
            n.properties.some((p) => mutates[p.schema]) ||
            (n.mode.kind === "catchall" && mutates[n.mode.schema] === true);
          break;
        case "array":
          m = mutates[n.element] === true;
          break;
        case "tuple":
          m =
            n.items.some((id) => mutates[id]) || (n.rest !== null && mutates[n.rest] === true);
          break;
        case "record":
          m = mutates[n.key] === true || mutates[n.value] === true;
          break;
        case "set":
          m = mutates[n.value] === true;
          break;
        case "map":
          m = mutates[n.key] === true || mutates[n.value] === true;
          break;
        case "optional":
        case "nullable":
        case "nonoptional":
        case "exclude":
          m = mutates[n.inner] === true;
          break;
        case "union":
          m = n.options.some((id) => mutates[id]);
          break;
        default:
          break;
      }
      if (m) {
        mutates[i] = true;
        changed = true;
      }
    }
  }

  return mutates;
}

export function finalizeIR(rootId: NodeId, nodes: ReadonlyArray<IRNode | undefined>): CompiledIR {
  const finalized: IRNode[] = nodes.map((n, idx) => {
    if (!n) {
      throw new TurboSchemaCompileError("$", `internal compiler error: unresolved IR node ${idx}`);
    }
    return n;
  });
  const { optin, optout } = computeOptionality(finalized);
  const mutates = computeMutates(finalized, optin);
  return { rootId, nodes: finalized, mutates, optin, optout };
}
