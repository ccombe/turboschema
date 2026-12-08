/**
 * Extracts a Zod v4 schema's live _zod.def graph into our typed CompiledIR.
 *
 * Invariants:
 *  - Never silently drops a check, refinement, transform, or unknown def type.
 *  - Deduplicates shared sub-schemas by object identity and breaks z.lazy() cycles.
 *  - Computes exact fixed-point mutates[] flags so pure strict schemas run zero-copy.
 */

import {
  ZodOptCompileError,
  type BigIntCheckIR,
  type BigIntFormatIR,
  type CompiledIR,
  type ConstExprIR,
  type DateCheckIR,
  type DiscriminatorCaseIR,
  type DiscriminatorTableIR,
  type IRNode,
  type LengthCheckIR,
  type NodeId,
  type NumberCheckIR,
  type NumberFormatIR,
  type ObjectModeIR,
  type ObjectPropertyIR,
  type OptInKind,
  type OptOutKind,
  type PrimitiveLiteral,
  type RegexSpec,
  type SizeCheckIR,
  type StringCheckIR,
} from "./ir.ts";

interface RawCheckDef {
  check?: string;
  format?: string;
  pattern?: RegExp;
  minimum?: number;
  maximum?: number;
  length?: number;
  size?: number;
  value?: unknown;
  inclusive?: boolean;
  prefix?: string;
  suffix?: string;
  includes?: string;
  position?: number;
  protocol?: RegExp;
  hostname?: RegExp;
  normalize?: boolean;
  alg?: string;
  tx?: (v: unknown) => unknown;
  [k: string]: unknown;
}

interface RawCheck {
  _zod?: {
    def?: RawCheckDef;
  };
}

interface RawSchemaDef {
  type: string;
  coerce?: boolean;
  checks?: ReadonlyArray<RawCheck>;
  check?: string;
  format?: string;
  pattern?: RegExp;
  protocol?: RegExp;
  hostname?: RegExp;
  normalize?: boolean;
  alg?: string;
  values?: ReadonlyArray<unknown>;
  entries?: Record<string, string | number>;
  shape?: Record<string, unknown>;
  catchall?: unknown;
  element?: unknown;
  items?: ReadonlyArray<unknown>;
  rest?: unknown;
  keyType?: unknown;
  valueType?: unknown;
  partial?: boolean;
  innerType?: unknown;
  defaultValue?: unknown;
  catchValue?: (ctx: unknown) => unknown;
  options?: ReadonlyArray<unknown>;
  discriminator?: string;
  left?: unknown;
  right?: unknown;
  in?: unknown;
  out?: unknown;
  getter?: () => unknown;
  [k: string]: unknown;
}

interface RawSchema {
  _zod?: {
    def?: RawSchemaDef;
  };
}

function parseNumberFormat(format: unknown): NumberFormatIR | null {
  switch (format) {
    case "safeint":
    case "int32":
    case "uint32":
    case "float32":
    case "float64":
      return format;
    default:
      return null;
  }
}

function parseBigIntFormat(format: unknown): BigIntFormatIR | null {
  switch (format) {
    case "int64":
    case "uint64":
      return format;
    default:
      return null;
  }
}

function isRawSchemaDef(value: unknown): value is RawSchemaDef {
  return (
    typeof value === "object" &&
    value !== null &&
    "type" in value &&
    typeof value.type === "string"
  );
}

function getRawSchemaDef(value: unknown): RawSchemaDef | null {
  if (typeof value !== "object" || value === null || !("_zod" in value)) return null;
  const zod = value._zod;
  if (typeof zod !== "object" || zod === null || !("def" in zod)) return null;
  return isRawSchemaDef(zod.def) ? zod.def : null;
}

function toRegexSpec(re: RegExp): RegexSpec {
  if (re.flags.includes("g") || re.flags.includes("y")) {
    throw new Error(
      `Stateful regex flags ('g'/'y') in /${re.source}/${re.flags} are not supported in AOT mode`,
    );
  }
  return { source: re.source, flags: re.flags };
}

function getZodEnumValues(entries: Record<string, string | number>): Array<string | number> {
  // Exact match to Zod v4's util.getEnumValues (filters reverse mappings of TS numeric enums)
  const numericValues = Object.values(entries).filter((v): v is number => typeof v === "number");
  return Object.entries(entries)
    .filter(([k]) => !numericValues.includes(+k))
    .map(([, v]) => v);
}

/**
 * Returns true iff `fn` is a provably side-effect-free identity function such as
 * `(value) => value`, `value => value`, `(value) => { return value; }`, or
 * `function(value) { return value; }`.
 *
 * Supports TypeScript nominal-branding transforms like
 * `z.string().regex(...).transform((v): Brand => v as Brand)` while continuing
 * to reject every non-trivial closure.
 */
function isIdentityTransform(fn: unknown): boolean {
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

function serializeConstValue(val: unknown, path: string, seenObjs = new Set<object>()): ConstExprIR {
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
      throw new ZodOptCompileError(path, "cyclic default/catch value cannot be serialized AOT");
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
        throw new ZodOptCompileError(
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
  throw new ZodOptCompileError(
    path,
    `default/catch value of type '${typeof val}' cannot be serialized AOT`,
  );
}

function isDeepEqualConst(a: ConstExprIR, b: ConstExprIR): boolean {
  if (a.kind === "primitive" && b.kind === "primitive") {
    return Object.is(a.value, b.value);
  }
  if (a.kind === "date" && b.kind === "date") {
    return Object.is(a.ms, b.ms);
  }
  if (a.kind === "array" && b.kind === "array") {
    if (a.items.length !== b.items.length) return false;
    return a.items.every((item, i) => {
      const other = b.items[i];
      return other !== undefined && isDeepEqualConst(item, other);
    });
  }
  if (a.kind === "object" && b.kind === "object") {
    if (a.entries.length !== b.entries.length) return false;
    return a.entries.every(([k, v], i) => {
      const other = b.entries[i];
      return other !== undefined && other[0] === k && isDeepEqualConst(v, other[1]);
    });
  }
  return false;
}

function extractStaticFnConst(
  fn: (ctx: unknown) => unknown,
  path: string,
  label: string,
): ConstExprIR {
  const trap = new Proxy(
    {},
    {
      get(_target, prop) {
        throw new ZodOptCompileError(
          path,
          `dynamic ${label} callback accesses context property '${String(prop)}' and cannot be compiled AOT`,
        );
      },
    },
  );
  let v1: unknown;
  let v2: unknown;
  try {
    v1 = fn(trap);
    v2 = fn(trap);
  } catch (err) {
    if (err instanceof ZodOptCompileError) throw err;
    throw new ZodOptCompileError(
      path,
      `dynamic ${label} callback threw during AOT evaluation: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const c1 = serializeConstValue(v1, path);
  const c2 = serializeConstValue(v2, path);
  if (!isDeepEqualConst(c1, c2)) {
    throw new ZodOptCompileError(
      path,
      `non-deterministic ${label} callback (returned different values on repeated evaluation) cannot be compiled AOT`,
    );
  }
  return c1;
}

function recognizeStringOverwrite(
  tx: (v: unknown) => unknown,
): "trim" | "toLowerCase" | "toUpperCase" | null {
  const src = tx.toString().replace(/\s+/g, " ").trim();
  if (/^\(?\s*(\w+)\s*\)?\s*=>\s*\1\.trim\(\)$/.test(src)) return "trim";
  if (/^\(?\s*(\w+)\s*\)?\s*=>\s*\1\.toLowerCase\(\)$/.test(src)) return "toLowerCase";
  if (/^\(?\s*(\w+)\s*\)?\s*=>\s*\1\.toUpperCase\(\)$/.test(src)) return "toUpperCase";
  return null;
}

function assertNoUnsupportedChecks(def: RawSchemaDef, path: string): void {
  if (def.checks && def.checks.length > 0) {
    const names = def.checks.map((c) => c._zod?.def?.check ?? "unknown").join(", ");
    throw new ZodOptCompileError(
      path,
      `schema of type '${def.type}' has unsupported checks [${names}] (e.g. .refine() / .superRefine()); run custom domain checks after parse()`,
    );
  }
}

function extractStringFormatCheck(raw: RawCheckDef, path: string): StringCheckIR {
  const fmt = raw.format ?? "unknown";
  if (fmt === "starts_with" && typeof raw.prefix === "string") {
    return { kind: "starts_with", prefix: raw.prefix };
  }
  if (fmt === "ends_with" && typeof raw.suffix === "string") {
    return { kind: "ends_with", suffix: raw.suffix };
  }
  if (fmt === "includes" && typeof raw.includes === "string") {
    return { kind: "includes", needle: raw.includes, position: raw.position };
  }
  if (fmt === "url") {
    try {
      return {
        kind: "url",
        protocol: raw.protocol ? toRegexSpec(raw.protocol) : undefined,
        hostname: raw.hostname ? toRegexSpec(raw.hostname) : undefined,
        normalize: Boolean(raw.normalize),
      };
    } catch (err) {
      throw new ZodOptCompileError(path, err instanceof Error ? err.message : String(err));
    }
  }
  if (fmt === "jwt") {
    return { kind: "jwt", alg: raw.alg };
  }
  if (fmt === "ipv6") return { kind: "ipv6" };
  if (fmt === "cidrv6") return { kind: "cidrv6" };
  if (fmt === "base64") return { kind: "base64" };
  if (fmt === "base64url") return { kind: "base64url" };
  if (fmt === "credit_card") return { kind: "credit_card" };
  if (fmt === "iban") return { kind: "iban" };
  if (raw.pattern instanceof RegExp) {
    try {
      return { kind: "regex", pattern: toRegexSpec(raw.pattern), format: fmt };
    } catch (err) {
      throw new ZodOptCompileError(path, err instanceof Error ? err.message : String(err));
    }
  }
  throw new ZodOptCompileError(path, `unsupported string format '${fmt}' (no compiled pattern)`);
}

function extractStringChecks(def: RawSchemaDef, path: string): StringCheckIR[] {
  const checks: StringCheckIR[] = [];

  if (def.check === "string_format" || def.format !== undefined) {
    checks.push(extractStringFormatCheck(def, path));
  }

  for (const c of def.checks ?? []) {
    const cd = c._zod?.def;
    if (!cd?.check) {
      throw new ZodOptCompileError(path, "malformed check on string schema");
    }
    switch (cd.check) {
      case "min_length":
        if (typeof cd.minimum !== "number") {
          throw new ZodOptCompileError(path, "invalid min_length check");
        }
        checks.push({ kind: "min_length", min: cd.minimum });
        break;
      case "max_length":
        if (typeof cd.maximum !== "number") {
          throw new ZodOptCompileError(path, "invalid max_length check");
        }
        checks.push({ kind: "max_length", max: cd.maximum });
        break;
      case "length_equals":
        if (typeof cd.length !== "number") {
          throw new ZodOptCompileError(path, "invalid length_equals check");
        }
        checks.push({ kind: "length_equals", length: cd.length });
        break;
      case "string_format":
        checks.push(extractStringFormatCheck(cd, path));
        break;
      case "overwrite": {
        if (typeof cd.tx !== "function") {
          throw new ZodOptCompileError(path, "invalid overwrite check");
        }
        const op = recognizeStringOverwrite(cd.tx);
        if (!op) {
          throw new ZodOptCompileError(
            path,
            "custom .overwrite() closure cannot be compiled AOT (only built-in trim/toLowerCase/toUpperCase are supported)",
          );
        }
        checks.push({ kind: "overwrite", op });
        break;
      }
      default:
        throw new ZodOptCompileError(
          path,
          `unsupported string check '${cd.check}' (e.g. .refine() cannot be compiled AOT)`,
        );
    }
  }
  return checks;
}

function extractNumberChecks(def: RawSchemaDef, path: string): NumberCheckIR[] {
  const checks: NumberCheckIR[] = [];

  if (def.check === "number_format" && typeof def.format === "string") {
    const fmt = parseNumberFormat(def.format);
    if (!fmt) {
      throw new ZodOptCompileError(path, `unsupported number format '${def.format}'`);
    }
    checks.push({ kind: "format", format: fmt });
  }

  for (const c of def.checks ?? []) {
    const cd = c._zod?.def;
    if (!cd?.check) {
      throw new ZodOptCompileError(path, "malformed check on number schema");
    }
    switch (cd.check) {
      case "number_format": {
        const fmt = parseNumberFormat(cd.format);
        if (!fmt) {
          throw new ZodOptCompileError(path, `unsupported number format '${String(cd.format)}'`);
        }
        checks.push({ kind: "format", format: fmt });
        break;
      }
      case "greater_than":
        if (typeof cd.value !== "number") {
          throw new ZodOptCompileError(path, "non-numeric greater_than check on number schema");
        }
        checks.push({ kind: "gt", value: cd.value, inclusive: Boolean(cd.inclusive) });
        break;
      case "less_than":
        if (typeof cd.value !== "number") {
          throw new ZodOptCompileError(path, "non-numeric less_than check on number schema");
        }
        checks.push({ kind: "lt", value: cd.value, inclusive: Boolean(cd.inclusive) });
        break;
      case "multiple_of":
        if (typeof cd.value !== "number") {
          throw new ZodOptCompileError(path, "non-numeric multiple_of check on number schema");
        }
        checks.push({ kind: "multiple_of", value: cd.value });
        break;
      default:
        throw new ZodOptCompileError(path, `unsupported number check '${cd.check}'`);
    }
  }
  return checks;
}

function extractBigIntChecks(def: RawSchemaDef, path: string): BigIntCheckIR[] {
  const checks: BigIntCheckIR[] = [];

  if (def.check === "bigint_format" && typeof def.format === "string") {
    const fmt = parseBigIntFormat(def.format);
    if (!fmt) {
      throw new ZodOptCompileError(path, `unsupported bigint format '${def.format}'`);
    }
    checks.push({ kind: "format", format: fmt });
  }

  for (const c of def.checks ?? []) {
    const cd = c._zod?.def;
    if (!cd?.check) {
      throw new ZodOptCompileError(path, "malformed check on bigint schema");
    }
    switch (cd.check) {
      case "bigint_format": {
        const fmt = parseBigIntFormat(cd.format);
        if (!fmt) {
          throw new ZodOptCompileError(path, `unsupported bigint format '${String(cd.format)}'`);
        }
        checks.push({ kind: "format", format: fmt });
        break;
      }
      case "greater_than":
        if (typeof cd.value !== "bigint") {
          throw new ZodOptCompileError(path, "non-bigint greater_than check on bigint schema");
        }
        checks.push({ kind: "gt", value: cd.value, inclusive: Boolean(cd.inclusive) });
        break;
      case "less_than":
        if (typeof cd.value !== "bigint") {
          throw new ZodOptCompileError(path, "non-bigint less_than check on bigint schema");
        }
        checks.push({ kind: "lt", value: cd.value, inclusive: Boolean(cd.inclusive) });
        break;
      case "multiple_of":
        if (typeof cd.value !== "bigint") {
          throw new ZodOptCompileError(path, "non-bigint multiple_of check on bigint schema");
        }
        checks.push({ kind: "multiple_of", value: cd.value });
        break;
      default:
        throw new ZodOptCompileError(path, `unsupported bigint check '${cd.check}'`);
    }
  }
  return checks;
}

function extractDateChecks(def: RawSchemaDef, path: string): DateCheckIR[] {
  const checks: DateCheckIR[] = [];
  for (const c of def.checks ?? []) {
    const cd = c._zod?.def;
    if (!cd?.check) {
      throw new ZodOptCompileError(path, "malformed check on date schema");
    }
    const ms =
      cd.value instanceof Date
        ? cd.value.getTime()
        : typeof cd.value === "number"
          ? cd.value
          : Number.NaN;
    if (Number.isNaN(ms)) {
      throw new ZodOptCompileError(path, `invalid date bound in check '${cd.check}'`);
    }
    switch (cd.check) {
      case "greater_than":
        checks.push({ kind: "gt", valueMs: ms, inclusive: Boolean(cd.inclusive) });
        break;
      case "less_than":
        checks.push({ kind: "lt", valueMs: ms, inclusive: Boolean(cd.inclusive) });
        break;
      default:
        throw new ZodOptCompileError(path, `unsupported date check '${cd.check}'`);
    }
  }
  return checks;
}

function extractLengthChecks(def: RawSchemaDef, path: string): LengthCheckIR[] {
  const checks: LengthCheckIR[] = [];
  for (const c of def.checks ?? []) {
    const cd = c._zod?.def;
    if (!cd?.check) {
      throw new ZodOptCompileError(path, "malformed check on array schema");
    }
    switch (cd.check) {
      case "min_length":
        if (typeof cd.minimum !== "number") throw new ZodOptCompileError(path, "invalid min_length");
        checks.push({ kind: "min_length", min: cd.minimum });
        break;
      case "max_length":
        if (typeof cd.maximum !== "number") throw new ZodOptCompileError(path, "invalid max_length");
        checks.push({ kind: "max_length", max: cd.maximum });
        break;
      case "length_equals":
        if (typeof cd.length !== "number")
          throw new ZodOptCompileError(path, "invalid length_equals");
        checks.push({ kind: "length_equals", length: cd.length });
        break;
      default:
        throw new ZodOptCompileError(path, `unsupported array check '${cd.check}'`);
    }
  }
  return checks;
}

function extractSizeChecks(def: RawSchemaDef, path: string): SizeCheckIR[] {
  const checks: SizeCheckIR[] = [];
  for (const c of def.checks ?? []) {
    const cd = c._zod?.def;
    if (!cd?.check) {
      throw new ZodOptCompileError(path, "malformed check on sizable schema");
    }
    switch (cd.check) {
      case "min_size":
        if (typeof cd.minimum !== "number") throw new ZodOptCompileError(path, "invalid min_size");
        checks.push({ kind: "min_size", min: cd.minimum });
        break;
      case "max_size":
        if (typeof cd.maximum !== "number") throw new ZodOptCompileError(path, "invalid max_size");
        checks.push({ kind: "max_size", max: cd.maximum });
        break;
      case "size_equals":
        if (typeof cd.size !== "number") throw new ZodOptCompileError(path, "invalid size_equals");
        checks.push({ kind: "size_equals", size: cd.size });
        break;
      default:
        throw new ZodOptCompileError(path, `unsupported size check '${cd.check}'`);
    }
  }
  return checks;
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
  propSchemaId: NodeId,
): Array<string | number | boolean | null> | null {
  const node = nodes[propSchemaId];
  if (!node) return null;
  if (node.kind === "literal") {
    const vals: Array<string | number | boolean | null> = [];
    for (const v of node.values) {
      if (
        typeof v === "string" ||
        (typeof v === "number" && !Number.isNaN(v)) ||
        typeof v === "boolean" ||
        v === null
      ) {
        vals.push(v);
      } else {
        return null;
      }
    }
    return vals.length > 0 ? vals : null;
  }
  if (node.kind === "enum") {
    return [...node.values];
  }
  if (node.kind === "null") {
    return [null];
  }
  return null;
}

/**
 * Builds an O(1) switch dispatch table when a union is discriminated on a key.
 * Works both for explicit z.discriminatedUnion() AND auto-detected plain z.union()!
 */
function tryBuildDiscriminator(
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

function getFiniteRecordKeys(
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

function computeOptionality(nodes: ReadonlyArray<IRNode>): {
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
          nextIn = optin[n.inner] === "defaulted" ? "defaulted" : "optional";
          nextOut = "optional";
          break;
        case "default":
        case "prefault":
          nextIn = "defaulted";
          nextOut = undefined;
          break;
        case "catch":
          nextIn = optin[n.inner] === "defaulted" ? "defaulted" : "optional";
          nextOut = optout[n.inner];
          break;
        case "nullable":
        case "readonly":
          nextIn = optin[n.inner];
          nextOut = optout[n.inner];
          break;
        case "pipe":
          nextIn = optin[n.in];
          nextOut = optout[n.out];
          break;
        case "union": {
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

function computeMutates(nodes: ReadonlyArray<IRNode>, optin: ReadonlyArray<OptInKind>): boolean[] {
  const mutates = new Array<boolean>(nodes.length).fill(false);

  for (const [i, n] of nodes.entries()) {
    switch (n.kind) {
      case "string":
        if (n.coerce || n.checks.some((c) => c.kind === "overwrite" || c.kind === "url")) {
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
        if (n.mode.kind === "strip" || n.properties.some((p) => p.key === "__proto__")) {
          mutates[i] = true;
        }
        break;
      case "tuple": {
        const lastItem = n.items[n.items.length - 1];
        if (lastItem !== undefined && optin[lastItem] !== undefined) {
          mutates[i] = true;
        }
        break;
      }
      case "default":
      case "prefault":
      case "catch":
      case "readonly":
      case "intersection":
      case "pipe":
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

export function extractIR(schema: unknown): CompiledIR {
  const nodes: Array<IRNode | undefined> = [];
  const seen = new Map<object, NodeId>();

  function visit(raw: unknown, path: string): NodeId {
    if (typeof raw !== "object" || raw === null) {
      throw new ZodOptCompileError(path, "expected a Zod v4 schema object");
    }
    const existing = seen.get(raw);
    if (existing !== undefined) return existing;

    const def = getRawSchemaDef(raw);
    if (!def) {
      throw new ZodOptCompileError(
        path,
        "object does not look like a Zod v4 schema (missing _zod.def.type)",
      );
    }

    if (def.type === "lazy") {
      assertNoUnsupportedChecks(def, path);
      if (typeof def.getter !== "function") {
        throw new ZodOptCompileError(path, "malformed z.lazy() schema (missing getter)");
      }
      const id = nodes.length;
      nodes.push(undefined);
      seen.set(raw, id);

      const target = def.getter();
      if (typeof target !== "object" || target === null) {
        throw new ZodOptCompileError(path, "z.lazy() getter did not return a Zod v4 schema");
      }
      const targetDef = getRawSchemaDef(target);
      if (!targetDef) {
        throw new ZodOptCompileError(path, "z.lazy() getter did not return a Zod v4 schema");
      }
      const existingTargetId = seen.get(target);
      if (existingTargetId === undefined) {
        seen.set(target, id);
        nodes[id] = buildNode(targetDef, path);
        return id;
      }
      const targetId = existingTargetId;
      const targetNode = nodes[targetId];
      if (!targetNode) {
        throw new ZodOptCompileError(
          path,
          "direct cyclic z.lazy(() => self) without container is uninhabited",
        );
      }
      nodes[id] = targetNode;
      return id;
    }

    if (def.type === "pipe") {
      const outDef = getRawSchemaDef(def.out);
      if (outDef?.type === "transform" && isIdentityTransform(outDef.transform)) {
        assertNoUnsupportedChecks(def, path);
        assertNoUnsupportedChecks(outDef, `${path}(out)`);
        const innerId = visit(def.in, path);
        seen.set(raw, innerId);
        return innerId;
      }
    }

    const id = nodes.length;
    nodes.push(undefined);
    seen.set(raw, id);
    nodes[id] = buildNode(def, path);
    return id;
  }

  function buildNode(def: RawSchemaDef, path: string): IRNode {
    switch (def.type) {
      case "string":
        return {
          kind: "string",
          coerce: Boolean(def.coerce),
          checks: extractStringChecks(def, path),
        };

      case "number":
        return {
          kind: "number",
          coerce: Boolean(def.coerce),
          checks: extractNumberChecks(def, path),
        };

      case "bigint":
        return {
          kind: "bigint",
          coerce: Boolean(def.coerce),
          checks: extractBigIntChecks(def, path),
        };

      case "boolean":
        assertNoUnsupportedChecks(def, path);
        return { kind: "boolean", coerce: Boolean(def.coerce) };

      case "date":
        return {
          kind: "date",
          coerce: Boolean(def.coerce),
          checks: extractDateChecks(def, path),
        };

      case "null":
        assertNoUnsupportedChecks(def, path);
        return { kind: "null" };

      case "undefined":
        assertNoUnsupportedChecks(def, path);
        return { kind: "undefined" };

      case "void":
        assertNoUnsupportedChecks(def, path);
        return { kind: "void" };

      case "nan":
        assertNoUnsupportedChecks(def, path);
        return { kind: "nan" };

      case "any":
        assertNoUnsupportedChecks(def, path);
        return { kind: "any" };

      case "unknown":
        assertNoUnsupportedChecks(def, path);
        return { kind: "unknown" };

      case "never":
        assertNoUnsupportedChecks(def, path);
        return { kind: "never" };

      case "literal": {
        assertNoUnsupportedChecks(def, path);
        const values: PrimitiveLiteral[] = [];
        for (const v of def.values ?? []) {
          if (
            v === null ||
            v === undefined ||
            typeof v === "string" ||
            typeof v === "number" ||
            typeof v === "bigint" ||
            typeof v === "boolean"
          ) {
            values.push(v);
          } else {
            throw new ZodOptCompileError(path, `unsupported literal value of type '${typeof v}'`);
          }
        }
        return { kind: "literal", values };
      }

      case "enum": {
        assertNoUnsupportedChecks(def, path);
        if (!def.entries || typeof def.entries !== "object") {
          throw new ZodOptCompileError(path, "malformed enum schema (missing entries)");
        }
        return { kind: "enum", values: getZodEnumValues(def.entries) };
      }

      case "object": {
        assertNoUnsupportedChecks(def, path);
        const shape = def.shape ?? {};
        const properties: ObjectPropertyIR[] = [];
        for (const [key, propSchema] of Object.entries(shape)) {
          properties.push({
            key,
            schema: visit(propSchema, `${path}.${key}`),
          });
        }

        let mode: ObjectModeIR = { kind: "strip" };
        if (def.catchall !== undefined && def.catchall !== null) {
          const catchDef = getRawSchemaDef(def.catchall);
          if (!catchDef) {
            throw new ZodOptCompileError(path, "malformed object catchall schema");
          }
          if (catchDef.type === "never") {
            mode = { kind: "strict" };
          } else if (
            catchDef.type === "unknown" &&
            (!catchDef.checks || catchDef.checks.length === 0)
          ) {
            mode = { kind: "loose" };
          } else {
            mode = { kind: "catchall", schema: visit(def.catchall, `${path}[*]`) };
          }
        }

        return { kind: "object", mode, properties };
      }

      case "array":
        return {
          kind: "array",
          element: visit(def.element, `${path}[]`),
          checks: extractLengthChecks(def, path),
        };

      case "tuple": {
        assertNoUnsupportedChecks(def, path);
        const items = (def.items ?? []).map((item, i) => visit(item, `${path}[${i}]`));
        const rest = def.rest ? visit(def.rest, `${path}[...rest]`) : null;
        return { kind: "tuple", items, rest };
      }

      case "record": {
        assertNoUnsupportedChecks(def, path);
        const key = visit(def.keyType, `${path}.<key>`);
        const value = visit(def.valueType, `${path}.<value>`);
        const partial = Boolean(def.partial);
        const requiredKeys = partial ? null : getFiniteRecordKeys(nodes, key);
        return { kind: "record", key, value, partial, requiredKeys };
      }

      case "set":
        return {
          kind: "set",
          value: visit(def.valueType, `${path}.<set>`),
          checks: extractSizeChecks(def, path),
        };

      case "map":
        return {
          kind: "map",
          key: visit(def.keyType, `${path}.<mapKey>`),
          value: visit(def.valueType, `${path}.<mapValue>`),
          checks: extractSizeChecks(def, path),
        };

      case "optional":
        assertNoUnsupportedChecks(def, path);
        return { kind: "optional", inner: visit(def.innerType, path) };

      case "nullable":
        assertNoUnsupportedChecks(def, path);
        return { kind: "nullable", inner: visit(def.innerType, path) };

      case "nonoptional":
        assertNoUnsupportedChecks(def, path);
        return { kind: "nonoptional", inner: visit(def.innerType, path) };

      case "readonly":
        assertNoUnsupportedChecks(def, path);
        return { kind: "readonly", inner: visit(def.innerType, path) };

      case "default": {
        assertNoUnsupportedChecks(def, path);
        const val = extractStaticFnConst(() => def.defaultValue, path, ".default()");
        return { kind: "default", inner: visit(def.innerType, path), value: val };
      }

      case "prefault": {
        assertNoUnsupportedChecks(def, path);
        const val = extractStaticFnConst(() => def.defaultValue, path, ".prefault()");
        return { kind: "prefault", inner: visit(def.innerType, path), value: val };
      }

      case "catch": {
        assertNoUnsupportedChecks(def, path);
        if (typeof def.catchValue !== "function") {
          throw new ZodOptCompileError(path, "malformed .catch() schema");
        }
        const val = extractStaticFnConst(def.catchValue, path, ".catch()");
        return { kind: "catch", inner: visit(def.innerType, path), value: val };
      }

      case "union": {
        assertNoUnsupportedChecks(def, path);
        const optionIds = (def.options ?? []).map((opt, i) => visit(opt, `${path}|[${i}]`));
        const discriminator = tryBuildDiscriminator(nodes, optionIds, def.discriminator);
        return { kind: "union", options: optionIds, discriminator };
      }

      case "intersection":
        assertNoUnsupportedChecks(def, path);
        return {
          kind: "intersection",
          left: visit(def.left, `${path}&L`),
          right: visit(def.right, `${path}&R`),
        };

      case "pipe": {
        assertNoUnsupportedChecks(def, path);
        const outDef = getRawSchemaDef(def.out);
        if (outDef?.type === "transform") {
          throw new ZodOptCompileError(
            path,
            ".transform() closures cannot be compiled AOT; apply domain transformations after parse()",
          );
        }
        return {
          kind: "pipe",
          in: visit(def.in, `${path}(in)`),
          out: visit(def.out, `${path}(out)`),
        };
      }

      case "transform":
        throw new ZodOptCompileError(
          path,
          ".transform() closures cannot be compiled AOT; apply domain transformations after parse()",
        );

      case "custom":
        throw new ZodOptCompileError(path, "z.custom() predicate closures cannot be compiled AOT");

      default:
        throw new ZodOptCompileError(path, `unsupported Zod v4 schema type '${def.type}'`);
    }
  }

  const rootId = visit(schema, "$");

  const finalized: IRNode[] = nodes.map((n, idx) => {
    if (!n) {
      throw new ZodOptCompileError("$", `internal compiler error: unresolved IR node ${idx}`);
    }
    return n;
  });

  const { optin, optout } = computeOptionality(finalized);
  const mutates = computeMutates(finalized, optin);
  return { rootId, nodes: finalized, mutates, optin, optout };
}
