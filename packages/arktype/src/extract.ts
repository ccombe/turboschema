/**
 * Extracts a live ArkType (v2/v3) schema graph into @turboschema/ir's CompiledIR.
 *
 * Invariants:
 *  - Never silently drops a validation, morph, predicate, index signature, or unknown node kind.
 *  - Preserves exact ArkType semantics:
 *    - UTF-16 string lengths (`lengthUnit: "utf16"`)
 *    - Finite numbers on `number` (rejects NaN and ±Infinity)
 *    - Exact modulo (`v % k === 0`) on `divisor` (`number % k`)
 *    - Non-mutating `string.url` (`preserveRaw: true`)
 *    - Exact optional object keys (`"k?"`) and exact missing-only defaults (`"k = v"`)
 *    - Exact undeclared key modes: default/ignore (`loose`), `"+": "reject"` (`strict`),
 *      `"+": "delete"` (`strip`), and own-enumerable key checks (`ownKeysOnly: true`)
 *    - `domain: "object"` accepts plain objects, arrays, and functions
 *    - Built-in pure string morphs (`string.trim`, `string.lower`, `string.upper`) & identity pipes
 *    - Cyclic / mutually recursive `scope(...)` types via `alias` resolution
 *  - Hard-fails with TurboSchemaCompileError on arbitrary closures: `.narrow()`, custom `.pipe()`,
 *    dynamic default factories `() => ...`, unsupported morphs (e.g. `string.json.parse`),
 *    symbol keys, postfix tuples, constrained index signatures, or custom class prototypes.
 */

import {
  TurboSchemaCompileError,
  finalizeIR,
  isIdentityTransform,
  serializeConstValue,
  toRegexSpec,
  tryBuildDiscriminator,
  type CompiledIR,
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

interface RawArkNode {
  readonly kind: string;
  readonly inner: Record<string, unknown>;
  readonly internal?: unknown;
  readonly resolution?: unknown;
  readonly in?: unknown;
  readonly allows?: unknown;
  readonly assert?: unknown;
  readonly " arkKind"?: unknown;
}

const KNOWN_INTERSECTION_KEYS = new Set<string>([
  "domain",
  "proto",
  "min",
  "max",
  "minLength",
  "maxLength",
  "exactLength",
  "divisor",
  "pattern",
  "after",
  "before",
  "structure",
  "predicate",
]);

const KNOWN_STRUCTURE_KEYS = new Set<string>([
  "required",
  "optional",
  "index",
  "undeclared",
  "sequence",
  "order",
]);

function isRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null;
}

function isRawArkNodeLike(val: unknown): val is RawArkNode {
  if (typeof val !== "function" && (typeof val !== "object" || val === null)) {
    return false;
  }
  const kind: unknown = Reflect.get(val, "kind");
  const inner: unknown = Reflect.get(val, "inner");
  return typeof kind === "string" && isRecord(inner);
}

function unwrapArkNode(val: unknown): RawArkNode | null {
  if (typeof val !== "function" && (typeof val !== "object" || val === null)) {
    return null;
  }
  const internal: unknown = Reflect.get(val, "internal");
  if (internal !== undefined && internal !== val && isRawArkNodeLike(internal)) {
    return internal;
  }
  return isRawArkNodeLike(val) ? val : null;
}

export function isArkTypeSchema(val: unknown): boolean {
  const node = unwrapArkNode(val);
  if (!node) return false;
  const arkKind: unknown = Reflect.get(node, " arkKind");
  if (arkKind === "root") return true;
  // Fallback structural check for ArkType v2 root types
  return (
    typeof val === "function" &&
    typeof Reflect.get(val, "allows") === "function" &&
    typeof Reflect.get(val, "assert") === "function"
  );
}

function fail(path: string, message: string): never {
  throw new TurboSchemaCompileError(path, message, "arktype");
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

function fnSource(fn: unknown): string {
  if (typeof fn !== "function") return "";
  return Function.prototype.toString.call(fn).trim();
}

function isBuiltinTrimMorph(fn: unknown): boolean {
  if (typeof fn !== "function") return false;
  const src = fnSource(fn);
  return /^\(?\s*([A-Za-z_$][\w$]*)\s*\)?\s*=>\s*\1\.trim\(\)$/.test(src);
}

function isBuiltinLowerMorph(fn: unknown): boolean {
  if (typeof fn !== "function") return false;
  const src = fnSource(fn);
  return /^\(?\s*([A-Za-z_$][\w$]*)\s*\)?\s*=>\s*\1\.toLowerCase\(\)$/.test(src);
}

function isBuiltinUpperMorph(fn: unknown): boolean {
  if (typeof fn !== "function") return false;
  const src = fnSource(fn);
  return /^\(?\s*([A-Za-z_$][\w$]*)\s*\)?\s*=>\s*\1\.toUpperCase\(\)$/.test(src);
}

function isBuiltinParsableUrlPredicate(fn: unknown): boolean {
  if (typeof fn !== "function") return false;
  if (fn.name !== "isParsableUrl") return false;
  const src = fnSource(fn);
  return src.includes("URL.canParse") || src.includes("new URL");
}

function isBuiltinLuhnPredicate(fn: unknown): boolean {
  if (typeof fn !== "function") return false;
  return fn.name === "isLuhnValid";
}

function extractLengthBound(
  raw: unknown,
  kind: "minLength" | "maxLength" | "exactLength",
  path: string,
): LengthCheckIR {
  const node = unwrapArkNode(raw);
  const rule = node ? node.inner.rule : undefined;
  const exclusive = node ? node.inner.exclusive === true : false;
  if (typeof rule !== "number" || !Number.isFinite(rule)) {
    fail(path, `malformed ${kind} rule`);
  }
  if (kind === "minLength") {
    return { kind: "min_length", min: exclusive ? rule + 1 : rule };
  }
  if (kind === "maxLength") {
    return { kind: "max_length", max: exclusive ? rule - 1 : rule };
  }
  return { kind: "length_equals", length: rule };
}

function extractStringChecks(inner: Record<string, unknown>, path: string): StringCheckIR[] {
  const checks: StringCheckIR[] = [];

  if (inner.minLength !== undefined) {
    const c = extractLengthBound(inner.minLength, "minLength", path);
    if (c.kind === "min_length") checks.push(c);
  }
  if (inner.maxLength !== undefined) {
    const c = extractLengthBound(inner.maxLength, "maxLength", path);
    if (c.kind === "max_length") checks.push(c);
  }
  if (inner.exactLength !== undefined) {
    const c = extractLengthBound(inner.exactLength, "exactLength", path);
    if (c.kind === "length_equals") checks.push(c);
  }

  if (inner.pattern !== undefined) {
    const patterns = Array.isArray(inner.pattern) ? inner.pattern : [inner.pattern];
    for (const rawPat of patterns) {
      const patNode = unwrapArkNode(rawPat);
      if (!patNode) fail(path, "malformed pattern constraint");
      const rule = patNode.inner.rule;
      const flags = patNode.inner.flags;
      if (typeof rule !== "string") fail(path, "malformed regex pattern rule");
      if (flags !== undefined && typeof flags !== "string") {
        fail(path, "malformed regex pattern flags");
      }
      const re = new RegExp(rule, flags ?? "");
      checks.push({ kind: "regex", pattern: toRegexSpec(re, path), format: "regex" });
    }
  }

  if (inner.predicate !== undefined) {
    const preds = Array.isArray(inner.predicate) ? inner.predicate : [inner.predicate];
    for (const rawPred of preds) {
      const predNode = unwrapArkNode(rawPred);
      const predFn = predNode?.inner.predicate;
      if (isBuiltinParsableUrlPredicate(predFn)) {
        checks.push({
          kind: "url",
          protocol: undefined,
          hostname: undefined,
          normalize: false,
          preserveRaw: true,
        });
      } else if (isBuiltinLuhnPredicate(predFn)) {
        checks.push({ kind: "credit_card" });
      } else {
        fail(
          path,
          "ArkType .narrow() / custom predicate closures cannot be compiled AOT",
        );
      }
    }
  }

  return checks;
}

function extractNumberChecks(inner: Record<string, unknown>, path: string): NumberCheckIR[] {
  const checks: NumberCheckIR[] = [];

  if (inner.divisor !== undefined) {
    const divNode = unwrapArkNode(inner.divisor);
    const rule = divNode?.inner.rule;
    if (typeof rule !== "number" || !Number.isFinite(rule) || rule === 0) {
      fail(path, "malformed divisor rule");
    }
    if (rule === 1) {
      checks.push({ kind: "format", format: "integer" });
    } else {
      checks.push({ kind: "multiple_of", value: rule, exact: true });
    }
  }

  if (inner.min !== undefined) {
    const minNode = unwrapArkNode(inner.min);
    const rule = minNode?.inner.rule;
    const exclusive = minNode?.inner.exclusive === true;
    if (typeof rule !== "number" || !Number.isFinite(rule)) {
      fail(path, "malformed min bound");
    }
    checks.push({ kind: "gt", value: rule, inclusive: !exclusive });
  }

  if (inner.max !== undefined) {
    const maxNode = unwrapArkNode(inner.max);
    const rule = maxNode?.inner.rule;
    const exclusive = maxNode?.inner.exclusive === true;
    if (typeof rule !== "number" || !Number.isFinite(rule)) {
      fail(path, "malformed max bound");
    }
    checks.push({ kind: "lt", value: rule, inclusive: !exclusive });
  }

  return checks;
}

function extractDateChecks(inner: Record<string, unknown>, path: string): DateCheckIR[] {
  const checks: DateCheckIR[] = [];

  if (inner.after !== undefined) {
    const afterNode = unwrapArkNode(inner.after);
    const rule = afterNode?.inner.rule;
    const exclusive = afterNode?.inner.exclusive === true;
    if (!(rule instanceof Date) || Number.isNaN(rule.getTime())) {
      fail(path, "malformed Date after bound");
    }
    checks.push({ kind: "gt", valueMs: rule.getTime(), inclusive: !exclusive });
  }

  if (inner.before !== undefined) {
    const beforeNode = unwrapArkNode(inner.before);
    const rule = beforeNode?.inner.rule;
    const exclusive = beforeNode?.inner.exclusive === true;
    if (!(rule instanceof Date) || Number.isNaN(rule.getTime())) {
      fail(path, "malformed Date before bound");
    }
    checks.push({ kind: "lt", valueMs: rule.getTime(), inclusive: !exclusive });
  }

  return checks;
}

function extractArrayLengthChecks(inner: Record<string, unknown>, path: string): LengthCheckIR[] {
  const checks: LengthCheckIR[] = [];
  if (inner.minLength !== undefined) {
    checks.push(extractLengthBound(inner.minLength, "minLength", path));
  }
  if (inner.maxLength !== undefined) {
    checks.push(extractLengthBound(inner.maxLength, "maxLength", path));
  }
  if (inner.exactLength !== undefined) {
    checks.push(extractLengthBound(inner.exactLength, "exactLength", path));
  }
  return checks;
}

function assertOnlyKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  context: string,
  path: string,
): void {
  for (const key of Object.keys(obj)) {
    if (obj[key] !== undefined && !allowed.has(key)) {
      fail(path, `unsupported ArkType ${context} constraint '${key}'`);
    }
  }
}

export function extractArkTypeIR(schema: unknown): CompiledIR {
  const nodes: Array<IRNode | undefined> = [];
  const seen = new Map<object, NodeId>();

  function alloc(node: IRNode): NodeId {
    const id = nodes.length;
    nodes.push(node);
    return id;
  }

  function visit(raw: unknown, path: string): NodeId {
    const node = unwrapArkNode(raw);
    if (!node) {
      fail(path, "expected an ArkType schema");
    }

    // Resolve recursive scope aliases through the target node identity
    if (node.kind === "alias") {
      const target = unwrapArkNode(node.resolution);
      if (!target) {
        fail(path, "unresolved ArkType cyclic alias");
      }
      const existingTarget = seen.get(target);
      if (existingTarget !== undefined) return existingTarget;
      return visit(target, path);
    }

    const existing = seen.get(node);
    if (existing !== undefined) return existing;

    const id = nodes.length;
    nodes.push(undefined);
    seen.set(node, id);

    nodes[id] = buildNode(node, path);
    return id;
  }

  function buildObjectNode(structInner: Record<string, unknown>, path: string): IRNode {
    assertOnlyKeys(structInner, KNOWN_STRUCTURE_KEYS, "object structure", path);
    if (structInner.sequence !== undefined) {
      fail(path, "sequence constraint on non-Array object is not supported AOT");
    }

    const properties: ObjectPropertyIR[] = [];

    if (Array.isArray(structInner.required)) {
      for (const rawProp of structInner.required) {
        const propNode = unwrapArkNode(rawProp);
        if (!propNode) fail(path, "malformed required property node");
        const key = propNode.inner.key;
        if (typeof key !== "string") {
          fail(path, `symbol or non-string object key '${String(key)}' is not supported AOT`);
        }
        properties.push({
          key,
          schema: visit(propNode.inner.value, `${path}.${key}`),
        });
      }
    }

    if (Array.isArray(structInner.optional)) {
      for (const rawProp of structInner.optional) {
        const propNode = unwrapArkNode(rawProp);
        if (!propNode) fail(path, "malformed optional property node");
        const key = propNode.inner.key;
        if (typeof key !== "string") {
          fail(path, `symbol or non-string object key '${String(key)}' is not supported AOT`);
        }
        const valId = visit(propNode.inner.value, `${path}.${key}`);
        if ("default" in propNode.inner) {
          const defVal = propNode.inner.default;
          if (typeof defVal === "function") {
            fail(
              `${path}.${key}`,
              "dynamic default factory closures (() => ...) cannot be compiled AOT",
            );
          }
          const serialized = serializeConstValue(defVal, `${path}.${key}(default)`);
          const defId = alloc({
            kind: "default",
            inner: valId,
            value: serialized,
            exact: true,
            parseDefault: true,
          });
          properties.push({ key, schema: defId });
        } else {
          const optId = alloc({ kind: "optional", inner: valId, exact: true });
          properties.push({ key, schema: optId });
        }
      }
    }

    // Preserve user-declared property order (ArkType sorts required/optional alphabetically
    // for canonicalization and records original key order in `structInner.order`).
    if (Array.isArray(structInner.order) && structInner.order.length > 0) {
      const rank = new Map<string, number>();
      for (const [i, k] of structInner.order.entries()) {
        if (typeof k === "string") rank.set(k, i);
      }
      properties.sort((a, b) => {
        const ra = rank.get(a.key) ?? Number.MAX_SAFE_INTEGER;
        const rb = rank.get(b.key) ?? Number.MAX_SAFE_INTEGER;
        return ra - rb;
      });
    }

    const undeclared = structInner.undeclared;
    if (
      undeclared !== undefined &&
      undeclared !== "reject" &&
      undeclared !== "delete" &&
      undeclared !== "ignore"
    ) {
      fail(path, `unsupported undeclared key mode '${String(undeclared)}'`);
    }

    const indexList = Array.isArray(structInner.index) ? structInner.index : [];
    let mode: ObjectModeIR;

    if (indexList.length === 0) {
      if (undeclared === "reject") {
        mode = { kind: "strict" };
      } else if (undeclared === "delete") {
        mode = { kind: "strip" };
      } else {
        mode = { kind: "loose" };
      }
    } else if (indexList.length === 1) {
      const idxNode = unwrapArkNode(indexList[0]);
      if (!idxNode) fail(path, "malformed index signature node");
      const sigNode = unwrapArkNode(idxNode.inner.signature);
      if (!sigNode) fail(path, "malformed index signature key");
      const isPlainStringKey =
        sigNode.kind === "domain" && sigNode.inner.domain === "string";
      if (!isPlainStringKey) {
        fail(
          path,
          "constrained index signatures (e.g. [pattern] or [symbol]) cannot be compiled AOT",
        );
      }
      const valId = visit(idxNode.inner.value, `${path}.*`);
      mode = { kind: "catchall", schema: valId };
    } else {
      fail(path, "multiple index signatures on a single object cannot be compiled AOT");
    }

    return {
      kind: "object",
      mode,
      properties,
      acceptsArray: true,
      acceptsFunction: true,
      ownKeysOnly: true,
      preserveObjectIdentity: true,
    };
  }

  function buildArrayOrTupleNode(inner: Record<string, unknown>, path: string): IRNode {
    const lengthChecks = extractArrayLengthChecks(inner, path);
    const structRaw = inner.structure;
    if (structRaw === undefined) {
      return {
        kind: "array",
        element: alloc({ kind: "unknown" }),
        checks: lengthChecks,
        preserveHoles: true,
      };
    }

    const structNode = unwrapArkNode(structRaw);
    if (!structNode) fail(path, "malformed array structure node");
    const structInner = structNode.inner;
    assertOnlyKeys(structInner, KNOWN_STRUCTURE_KEYS, "array structure", path);

    if (
      (Array.isArray(structInner.required) && structInner.required.length > 0) ||
      (Array.isArray(structInner.optional) && structInner.optional.length > 0) ||
      (Array.isArray(structInner.index) && structInner.index.length > 0) ||
      structInner.undeclared !== undefined
    ) {
      fail(path, "named properties or undeclared modes on Array schemas are not supported AOT");
    }

    const seqNode = unwrapArkNode(structInner.sequence);
    if (!seqNode) {
      return {
        kind: "array",
        element: alloc({ kind: "unknown" }),
        checks: lengthChecks,
        preserveHoles: true,
      };
    }

    const seq = seqNode.inner;
    const prefix = Array.isArray(seq.prefix) ? seq.prefix : [];
    const optionals = Array.isArray(seq.optionals) ? seq.optionals : [];
    const postfix = Array.isArray(seq.postfix) ? seq.postfix : [];
    const variadic = seq.variadic;

    if (postfix.length > 0) {
      fail(path, "postfix tuple elements (e.g. ['...', 'string[]', 'number']) are not supported AOT");
    }

    if (prefix.length === 0 && optionals.length === 0) {
      if (variadic !== undefined) {
        return {
          kind: "array",
          element: visit(variadic, `${path}[]`),
          checks: lengthChecks,
          preserveHoles: true,
        };
      }
      return {
        kind: "tuple",
        items: [],
        rest: null,
        ...(lengthChecks.length > 0 ? { checks: lengthChecks } : {}),
        preserveHoles: true,
      };
    }

    const items: NodeId[] = [];
    for (const [i, item] of prefix.entries()) {
      items.push(visit(item, `${path}[${i}]`));
    }
    for (const [j, opt] of optionals.entries()) {
      const idx = prefix.length + j;
      const innerId = visit(opt, `${path}[${idx}]`);
      items.push(alloc({ kind: "optional", inner: innerId, exact: true }));
    }
    const rest = variadic !== undefined ? visit(variadic, `${path}[...]`) : null;

    return {
      kind: "tuple",
      items,
      rest,
      ...(lengthChecks.length > 0 ? { checks: lengthChecks } : {}),
      preserveHoles: true,
    };
  }

  function buildIntersectionNode(inner: Record<string, unknown>, path: string): IRNode {
    const keys = Object.keys(inner).filter((k) => inner[k] !== undefined);
    if (keys.length === 0) {
      return { kind: "unknown" };
    }
    assertOnlyKeys(inner, KNOWN_INTERSECTION_KEYS, "intersection", path);

    const domainNode = inner.domain !== undefined ? unwrapArkNode(inner.domain) : null;
    const domain = typeof domainNode?.inner.domain === "string" ? domainNode.inner.domain : null;
    const protoNode = inner.proto !== undefined ? unwrapArkNode(inner.proto) : null;
    const proto = protoNode?.inner.proto;

    if (domain === "string") {
      assertOnlyKeys(
        inner,
        new Set(["domain", "minLength", "maxLength", "exactLength", "pattern", "predicate"]),
        "string",
        path,
      );
      const checks = extractStringChecks(inner, path);
      return { kind: "string", coerce: false, checks, lengthUnit: "utf16" };
    }

    if (domain === "number") {
      assertOnlyKeys(inner, new Set(["domain", "min", "max", "divisor"]), "number", path);
      const checks = extractNumberChecks(inner, path);
      return { kind: "number", coerce: false, checks };
    }

    if (domain === "object") {
      assertOnlyKeys(inner, new Set(["domain", "structure"]), "object", path);
      const structNode = inner.structure !== undefined ? unwrapArkNode(inner.structure) : null;
      if (!structNode) {
        return {
          kind: "object",
          mode: { kind: "loose" },
          properties: [],
          acceptsArray: true,
          acceptsFunction: true,
          ownKeysOnly: true,
          preserveObjectIdentity: true,
        };
      }
      return buildObjectNode(structNode.inner, path);
    }

    if (proto === Date) {
      assertOnlyKeys(inner, new Set(["proto", "after", "before"]), "Date", path);
      const checks = extractDateChecks(inner, path);
      return { kind: "date", coerce: false, checks };
    }

    if (proto === Array) {
      assertOnlyKeys(
        inner,
        new Set(["proto", "minLength", "maxLength", "exactLength", "structure"]),
        "Array",
        path,
      );
      return buildArrayOrTupleNode(inner, path);
    }

    if (inner.predicate !== undefined) {
      fail(path, "ArkType .narrow() / custom predicate closures cannot be compiled AOT");
    }

    fail(
      path,
      `unsupported ArkType intersection (domain=${String(domain)}, proto=${typeof proto === "function" ? proto.name : String(proto)})`,
    );
  }

  function buildMorphNode(inner: Record<string, unknown>, path: string): IRNode {
    const morphs = inner.morphs;
    if (!Array.isArray(morphs) || morphs.length === 0) {
      fail(path, "malformed ArkType morph node");
    }

    let accId = visit(morphs[0], path);

    for (let i = 1; i < morphs.length; i++) {
      const step = morphs[i];
      const stepNode = unwrapArkNode(step);
      if (stepNode) {
        const outId = visit(stepNode, `${path}|>`);
        accId = alloc({ kind: "pipe", in: accId, out: outId });
        continue;
      }

      if (typeof step === "function") {
        if (isBuiltinTrimMorph(step)) {
          const trimId = alloc({
            kind: "string",
            coerce: false,
            checks: [{ kind: "overwrite", op: "trim" }],
            lengthUnit: "utf16",
          });
          accId = alloc({ kind: "pipe", in: accId, out: trimId });
          continue;
        }
        if (isBuiltinLowerMorph(step)) {
          const lowerId = alloc({
            kind: "string",
            coerce: false,
            checks: [{ kind: "overwrite", op: "toLowerCase" }],
            lengthUnit: "utf16",
          });
          accId = alloc({ kind: "pipe", in: accId, out: lowerId });
          continue;
        }
        if (isBuiltinUpperMorph(step)) {
          const upperId = alloc({
            kind: "string",
            coerce: false,
            checks: [{ kind: "overwrite", op: "toUpperCase" }],
            lengthUnit: "utf16",
          });
          accId = alloc({ kind: "pipe", in: accId, out: upperId });
          continue;
        }
        if (isIdentityTransform(step)) {
          continue;
        }
        fail(
          path,
          "custom ArkType morph/.pipe() closures cannot be compiled AOT; apply domain transforms after parse()",
        );
      }

      fail(path, "unsupported morph pipeline step");
    }

    const resultNode = nodes[accId];
    if (!resultNode) {
      fail(path, "internal error resolving ArkType morph pipeline");
    }
    return resultNode;
  }

  function buildUnionNode(inner: Record<string, unknown>, path: string): IRNode {
    const branches = Array.isArray(inner.branches) ? inner.branches : [];
    if (branches.length === 0) {
      return { kind: "never" };
    }

    // Detect canonical boolean union: [{ unit: false }, { unit: true }]
    if (branches.length === 2) {
      const b0 = unwrapArkNode(branches[0]);
      const b1 = unwrapArkNode(branches[1]);
      if (
        b0?.kind === "unit" &&
        b1?.kind === "unit" &&
        ((b0.inner.unit === false && b1.inner.unit === true) ||
          (b0.inner.unit === true && b1.inner.unit === false))
      ) {
        return { kind: "boolean", coerce: false };
      }
    }

    // Collapse pure primitive-unit unions into compact enum/literal IR nodes
    const unitValues: PrimitiveLiteral[] = [];
    let allUnits = true;
    let allStringOrNum = true;
    for (const br of branches) {
      const bn = unwrapArkNode(br);
      if (bn?.kind !== "unit" || !isPrimitiveLiteral(bn.inner.unit)) {
        allUnits = false;
        break;
      }
      const u = bn.inner.unit;
      if (typeof u === "number" && Number.isNaN(u)) {
        allStringOrNum = false;
      } else if (typeof u !== "string" && typeof u !== "number") {
        allStringOrNum = false;
      }
      unitValues.push(u);
    }

    if (allUnits && unitValues.length > 0) {
      if (allStringOrNum) {
        const enumValues: Array<string | number> = [];
        for (const u of unitValues) {
          if (typeof u === "string" || typeof u === "number") {
            enumValues.push(u);
          }
        }
        return { kind: "enum", values: enumValues };
      }
      return { kind: "literal", values: unitValues };
    }

    const optionIds = branches.map((br, i) => visit(br, `${path}|[${i}]`));
    const discriminator = tryBuildDiscriminator(nodes, optionIds);
    return { kind: "union", options: optionIds, discriminator };
  }

  function buildNode(node: RawArkNode, path: string): IRNode {
    switch (node.kind) {
      case "domain": {
        const d = node.inner.domain;
        switch (d) {
          case "string":
            return { kind: "string", coerce: false, checks: [], lengthUnit: "utf16" };
          case "number":
            return { kind: "number", coerce: false, checks: [] };
          case "bigint":
            return { kind: "bigint", coerce: false, checks: [] };
          case "null":
            return { kind: "null" };
          case "undefined":
            return { kind: "undefined" };
          case "object":
            return {
              kind: "object",
              mode: { kind: "loose" },
              properties: [],
              acceptsArray: true,
              acceptsFunction: true,
              ownKeysOnly: true,
              preserveObjectIdentity: true,
            };
          default:
            fail(path, `unsupported ArkType domain '${String(d)}'`);
        }
      }

      case "unit": {
        const u = node.inner.unit;
        if (u === null) return { kind: "null" };
        if (u === undefined) return { kind: "undefined" };
        if (typeof u === "number" && Number.isNaN(u)) return { kind: "nan" };
        if (!isPrimitiveLiteral(u)) {
          fail(path, `non-primitive unit literal '${typeof u}' is not supported AOT`);
        }
        return { kind: "literal", values: [u] };
      }

      case "proto": {
        const proto = node.inner.proto;
        if (proto === Date) return { kind: "date", coerce: false, checks: [] };
        if (proto === Array) {
          return { kind: "array", element: alloc({ kind: "unknown" }), checks: [], preserveHoles: true };
        }
        if (proto === Set) {
          return { kind: "set", value: alloc({ kind: "unknown" }), checks: [] };
        }
        if (proto === Map) {
          return {
            kind: "map",
            key: alloc({ kind: "unknown" }),
            value: alloc({ kind: "unknown" }),
            checks: [],
          };
        }
        fail(
          path,
          `unsupported ArkType prototype '${typeof proto === "function" ? proto.name : String(proto)}'`,
        );
      }

      case "union":
        return buildUnionNode(node.inner, path);

      case "intersection":
        return buildIntersectionNode(node.inner, path);

      case "morph":
        return buildMorphNode(node.inner, path);

      default:
        fail(path, `unsupported ArkType node kind '${node.kind}'`);
    }
  }

  const rootId = visit(schema, "$");
  return finalizeIR(rootId, nodes);
}

/**
 * Extracts the input-domain IR for ArkType's `.allows(x)` type guard, which
 * validates `schema.in` without executing post-morph output checks.
 */
export function extractArkTypeAllowsIR(schema: unknown): CompiledIR {
  const node = unwrapArkNode(schema);
  if (!node) {
    fail("$", "expected an ArkType schema");
  }
  const inNode = node.in !== undefined ? node.in : node;
  return extractArkTypeIR(inNode);
}

export function compileArkTypeToCode(
  schema: unknown,
  options: { readonly target: CompileTarget; readonly runtimeSpecifier?: string },
): CompiledModuleOutput {
  const ir = extractArkTypeIR(schema);
  return compileIRToCode(ir, {
    target: options.target,
    runtimeSpecifier: options.runtimeSpecifier ?? "@turboschema/runtime",
  });
}

export const arktypeFrontend = {
  name: "@turboschema/arktype",
  packageNames: ["@turboschema/arktype", "turboschema/arktype"],
  schemaImportSpecifiers: ["arktype"],
  defaultRuntimeSpecifier: "@turboschema/runtime",
  match: isArkTypeSchema,
  extract: extractArkTypeIR,
  extractAllows: extractArkTypeAllowsIR,
} as const;
