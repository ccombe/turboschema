/**
 * Strictly typed Intermediate Representation (IR) for Zod v4 schemas.
 *
 * The IR is an indexed directed graph (allowing deduplication of shared sub-schemas
 * and cycles via z.lazy()). Every node carries enough semantic information to emit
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
  | { readonly kind: "regex"; readonly pattern: RegexSpec; readonly format: string }
  | { readonly kind: "starts_with"; readonly prefix: string }
  | { readonly kind: "ends_with"; readonly suffix: string }
  | { readonly kind: "includes"; readonly needle: string; readonly position: number | undefined }
  | {
      readonly kind: "url";
      readonly protocol: RegexSpec | undefined;
      readonly hostname: RegexSpec | undefined;
      readonly normalize: boolean;
    }
  | { readonly kind: "jwt"; readonly alg: string | undefined }
  | { readonly kind: "ipv6" }
  | { readonly kind: "cidrv6" }
  | { readonly kind: "base64" }
  | { readonly kind: "base64url" }
  | { readonly kind: "credit_card" }
  | { readonly kind: "iban" }
  | { readonly kind: "overwrite"; readonly op: "trim" | "toLowerCase" | "toUpperCase" };

export type NumberFormatIR = "safeint" | "int32" | "uint32" | "float32" | "float64";

export type NumberCheckIR =
  | { readonly kind: "format"; readonly format: NumberFormatIR }
  | { readonly kind: "gt"; readonly value: number; readonly inclusive: boolean }
  | { readonly kind: "lt"; readonly value: number; readonly inclusive: boolean }
  | { readonly kind: "multiple_of"; readonly value: number };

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
  | { readonly kind: "catchall"; readonly schema: NodeId };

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
 * A statically serializable constant value (used by .default(), .prefault(), .catch()).
 * Emitted as a fresh JS expression on every invocation so mutable defaults (arrays/objects)
 * are never aliased across parses.
 */
export type ConstExprIR =
  | { readonly kind: "primitive"; readonly value: PrimitiveLiteral }
  | { readonly kind: "date"; readonly ms: number }
  | { readonly kind: "array"; readonly items: ReadonlyArray<ConstExprIR> }
  | { readonly kind: "object"; readonly entries: ReadonlyArray<readonly [string, ConstExprIR]> };

export type IRNode =
  | { readonly kind: "string"; readonly coerce: boolean; readonly checks: ReadonlyArray<StringCheckIR> }
  | { readonly kind: "number"; readonly coerce: boolean; readonly checks: ReadonlyArray<NumberCheckIR> }
  | { readonly kind: "bigint"; readonly coerce: boolean; readonly checks: ReadonlyArray<BigIntCheckIR> }
  | { readonly kind: "boolean"; readonly coerce: boolean }
  | { readonly kind: "date"; readonly coerce: boolean; readonly checks: ReadonlyArray<DateCheckIR> }
  | { readonly kind: "null" }
  | { readonly kind: "undefined" }
  | { readonly kind: "void" }
  | { readonly kind: "nan" }
  | { readonly kind: "any" }
  | { readonly kind: "unknown" }
  | { readonly kind: "never" }
  | { readonly kind: "literal"; readonly values: ReadonlyArray<PrimitiveLiteral> }
  | { readonly kind: "enum"; readonly values: ReadonlyArray<string | number> }
  | {
      readonly kind: "object";
      readonly mode: ObjectModeIR;
      readonly properties: ReadonlyArray<ObjectPropertyIR>;
    }
  | { readonly kind: "array"; readonly element: NodeId; readonly checks: ReadonlyArray<LengthCheckIR> }
  | { readonly kind: "tuple"; readonly items: ReadonlyArray<NodeId>; readonly rest: NodeId | null }
  | {
      readonly kind: "record";
      readonly key: NodeId;
      readonly value: NodeId;
      readonly partial: boolean;
      readonly requiredKeys: ReadonlyArray<string | number> | null;
    }
  | { readonly kind: "set"; readonly value: NodeId; readonly checks: ReadonlyArray<SizeCheckIR> }
  | { readonly kind: "map"; readonly key: NodeId; readonly value: NodeId; readonly checks: ReadonlyArray<SizeCheckIR> }
  | { readonly kind: "optional"; readonly inner: NodeId }
  | { readonly kind: "nullable"; readonly inner: NodeId }
  | { readonly kind: "nonoptional"; readonly inner: NodeId }
  | { readonly kind: "readonly"; readonly inner: NodeId }
  | { readonly kind: "default"; readonly inner: NodeId; readonly value: ConstExprIR }
  | { readonly kind: "prefault"; readonly inner: NodeId; readonly value: ConstExprIR }
  | { readonly kind: "catch"; readonly inner: NodeId; readonly value: ConstExprIR }
  | {
      readonly kind: "union";
      readonly options: ReadonlyArray<NodeId>;
      readonly discriminator: DiscriminatorTableIR | null;
    }
  | { readonly kind: "intersection"; readonly left: NodeId; readonly right: NodeId }
  | { readonly kind: "pipe"; readonly in: NodeId; readonly out: NodeId };

export type OptInKind = "optional" | "defaulted" | undefined;
export type OptOutKind = "optional" | undefined;

export interface CompiledIR {
  readonly rootId: NodeId;
  readonly nodes: ReadonlyArray<IRNode>;
  /**
   * True if node i can return a value !== its input (e.g. coercion, defaults, stripping,
   * string overwrites, readonly freeze, or containing a mutating child).
   * When false, strict containers can validate in-place with zero allocation!
   */
  readonly mutates: ReadonlyArray<boolean>;
  /**
   * Exact Zod v4 input optionality ladder per node ("defaulted" > "optional" > undefined).
   */
  readonly optin: ReadonlyArray<OptInKind>;
  /**
   * Exact Zod v4 output optionality per node ("optional" | undefined).
   */
  readonly optout: ReadonlyArray<OptOutKind>;
}

export class ZodOptCompileError extends Error {
  readonly schemaPath: string;

  constructor(schemaPath: string, message: string) {
    super(`[zod-opt] cannot compile schema at ${schemaPath}: ${message}`);
    this.name = "ZodOptCompileError";
    this.schemaPath = schemaPath;
  }
}
