/**
 * Extracts a live Valibot v1 schema graph into @turboschema/ir's CompiledIR.
 *
 * Invariants:
 *  - Never silently drops a validation, transformation, custom check, or unknown schema type.
 *  - Preserves exact Valibot semantics (UTF-16 string length, ±Infinity on v.number() unless
 *    v.finite() is present, array-accepting v.object(), blocked proto keys on v.record(),
 *    ordered pipe actions, exactOptional vs optional vs undefinedable vs nullish).
 *  - Hard-fails with TurboSchemaCompileError on arbitrary JS closures (v.custom, v.check,
 *    v.rawCheck, non-identity v.transform, v.rawTransform, dynamic defaults/fallbacks, async).
 */

import {
  TurboSchemaCompileError,
  finalizeIR,
  isIdentityTransform,
  serializeConstValue,
  toRegexSpec,
  tryBuildDiscriminator,
  type BigIntCheckIR,
  type CompiledIR,
  type DateCheckIR,
  type IRNode,
  type LengthCheckIR,
  type NodeId,
  type NumberCheckIR,
  type ObjectModeIR,
  type ObjectPropertyIR,
  type PrimitiveLiteral,
  type SizeCheckIR,
  type StringCheckIR,
} from "@turboschema/ir";
import {
  compileIRToCode,
  type CompileTarget,
  type CompiledModuleOutput,
} from "@turboschema/codegen";

interface RawValibotItem {
  readonly kind: string;
  readonly type: string;
  readonly async?: boolean;
  readonly pipe?: ReadonlyArray<RawValibotItem>;
  readonly literal?: unknown;
  readonly options?: ReadonlyArray<unknown>;
  readonly entries?: Record<string, unknown>;
  readonly rest?: unknown;
  readonly item?: unknown;
  readonly items?: ReadonlyArray<unknown>;
  readonly key?: unknown;
  readonly value?: unknown;
  readonly wrapped?: unknown;
  readonly default?: unknown;
  readonly fallback?: unknown;
  readonly getter?: (dataset?: unknown) => unknown;
  readonly requirement?: unknown;
  readonly operation?: unknown;
  readonly [k: string]: unknown;
}

function isRawValibotItem(val: unknown): val is RawValibotItem {
  if (typeof val !== "object" || val === null) return false;
  if (!("kind" in val) || !("type" in val)) return false;
  return typeof val.kind === "string" && typeof val.type === "string";
}

export function isValibotSchema(val: unknown): boolean {
  return isRawValibotItem(val) && val.kind === "schema";
}

function fail(path: string, message: string): never {
  throw new TurboSchemaCompileError(path, message, "@turboschema/valibot");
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

function collectVariantOptions(
  options: ReadonlyArray<unknown>,
  key: string,
  path: string,
  out: RawValibotItem[],
): void {
  for (const [i, opt] of options.entries()) {
    if (!isRawValibotItem(opt) || opt.kind !== "schema") {
      fail(`${path}|[${i}]`, "variant option is not a Valibot schema");
    }
    if (opt.type === "variant" && opt.key === key && Array.isArray(opt.options)) {
      collectVariantOptions(opt.options, key, `${path}|[${i}]`, out);
    } else {
      out.push(opt);
    }
  }
}

function extractPipeStringChecks(
  actions: ReadonlyArray<RawValibotItem>,
  path: string,
): { checks: StringCheckIR[]; readonlyWrap: boolean } {
  const checks: StringCheckIR[] = [];
  let readonlyWrap = false;

  for (const action of actions) {
    if (action.kind === "metadata") continue;
    if (action.kind === "transformation") {
      switch (action.type) {
        case "brand":
        case "flavor":
          continue;
        case "readonly":
          readonlyWrap = true;
          continue;
        case "trim":
          checks.push({ kind: "overwrite", op: "trim" });
          continue;
        case "trim_start":
          checks.push({ kind: "overwrite", op: "trimStart" });
          continue;
        case "trim_end":
          checks.push({ kind: "overwrite", op: "trimEnd" });
          continue;
        case "to_lower_case":
          checks.push({ kind: "overwrite", op: "toLowerCase" });
          continue;
        case "to_upper_case":
          checks.push({ kind: "overwrite", op: "toUpperCase" });
          continue;
        case "transform":
          if (isIdentityTransform(action.operation)) continue;
          fail(path, "v.transform() closures cannot be compiled AOT; apply domain transforms after parse()");
        default:
          fail(path, `unsupported Valibot string transformation '${action.type}'`);
      }
    }

    if (action.kind !== "validation") {
      fail(path, `unsupported Valibot pipe item kind '${action.kind}' (${action.type})`);
    }

    switch (action.type) {
      case "min_length":
        if (typeof action.requirement !== "number") fail(path, "malformed minLength requirement");
        checks.push({ kind: "min_length", min: action.requirement });
        break;
      case "max_length":
        if (typeof action.requirement !== "number") fail(path, "malformed maxLength requirement");
        checks.push({ kind: "max_length", max: action.requirement });
        break;
      case "length":
        if (typeof action.requirement !== "number") fail(path, "malformed length requirement");
        checks.push({ kind: "length_equals", length: action.requirement });
        break;
      case "non_empty":
        checks.push({ kind: "min_length", min: 1 });
        break;
      case "starts_with":
        if (typeof action.requirement !== "string") fail(path, "malformed startsWith requirement");
        checks.push({ kind: "starts_with", prefix: action.requirement });
        break;
      case "ends_with":
        if (typeof action.requirement !== "string") fail(path, "malformed endsWith requirement");
        checks.push({ kind: "ends_with", suffix: action.requirement });
        break;
      case "includes":
        if (typeof action.requirement !== "string") fail(path, "malformed includes requirement");
        checks.push({ kind: "includes", needle: action.requirement, position: undefined });
        break;
      case "url":
        checks.push({ kind: "url", protocol: undefined, hostname: undefined, normalize: false });
        break;
      case "ipv6":
        if (action.requirement instanceof RegExp) {
          checks.push({ kind: "regex", pattern: toRegexSpec(action.requirement, path), format: "ipv6" });
        } else {
          checks.push({ kind: "ipv6" });
        }
        break;
      case "base64":
        if (action.requirement instanceof RegExp) {
          checks.push({ kind: "regex", pattern: toRegexSpec(action.requirement, path), format: "base64" });
        } else {
          checks.push({ kind: "base64" });
        }
        break;
      case "regex":
        if (!(action.requirement instanceof RegExp)) fail(path, "malformed regex requirement");
        checks.push({ kind: "regex", pattern: toRegexSpec(action.requirement, path), format: "regex" });
        break;
      case "value":
        if (typeof action.requirement !== "string") fail(path, "malformed value requirement");
        checks.push({ kind: "starts_with", prefix: action.requirement });
        checks.push({ kind: "length_equals", length: action.requirement.length });
        break;
      default:
        // Valibot format validators (email, uuid, ulid, cuid2, ipv4, iso_date, iso_timestamp,
        // hexadecimal, digits, slug, mac, hex_color, etc.) expose their exact RegExp as requirement.
        if (action.requirement instanceof RegExp) {
          checks.push({
            kind: "regex",
            pattern: toRegexSpec(action.requirement, path),
            format: action.type,
          });
        } else {
          fail(path, `unsupported Valibot string validation '${action.type}'`);
        }
        break;
    }
  }

  return { checks, readonlyWrap };
}

function extractPipeNumberChecks(
  actions: ReadonlyArray<RawValibotItem>,
  path: string,
): { checks: NumberCheckIR[]; allowInfinity: boolean; readonlyWrap: boolean } {
  const checks: NumberCheckIR[] = [];
  let allowInfinity = true;
  let readonlyWrap = false;

  for (const action of actions) {
    if (action.kind === "metadata") continue;
    if (action.kind === "transformation") {
      if (action.type === "brand" || action.type === "flavor") continue;
      if (action.type === "readonly") {
        readonlyWrap = true;
        continue;
      }
      if (action.type === "transform" && isIdentityTransform(action.operation)) continue;
      fail(path, `unsupported Valibot number transformation '${action.type}'`);
    }
    if (action.kind !== "validation") {
      fail(path, `unsupported Valibot pipe item '${action.kind}' (${action.type})`);
    }

    switch (action.type) {
      case "finite":
        allowInfinity = false;
        break;
      case "integer":
        allowInfinity = false;
        checks.push({ kind: "format", format: "integer" });
        break;
      case "safe_integer":
        allowInfinity = false;
        checks.push({ kind: "format", format: "safeint" });
        break;
      case "min_value":
        if (typeof action.requirement !== "number") fail(path, "malformed minValue requirement");
        checks.push({ kind: "gt", value: action.requirement, inclusive: true });
        break;
      case "max_value":
        if (typeof action.requirement !== "number") fail(path, "malformed maxValue requirement");
        checks.push({ kind: "lt", value: action.requirement, inclusive: true });
        break;
      case "gt_value":
        if (typeof action.requirement !== "number") fail(path, "malformed gtValue requirement");
        checks.push({ kind: "gt", value: action.requirement, inclusive: false });
        break;
      case "lt_value":
        if (typeof action.requirement !== "number") fail(path, "malformed ltValue requirement");
        checks.push({ kind: "lt", value: action.requirement, inclusive: false });
        break;
      case "value":
        if (typeof action.requirement !== "number") fail(path, "malformed value requirement");
        checks.push({ kind: "gt", value: action.requirement, inclusive: true });
        checks.push({ kind: "lt", value: action.requirement, inclusive: true });
        break;
      case "multiple_of":
        if (typeof action.requirement !== "number") fail(path, "malformed multipleOf requirement");
        checks.push({ kind: "multiple_of", value: action.requirement });
        break;
      default:
        fail(path, `unsupported Valibot number validation '${action.type}'`);
    }
  }

  return { checks, allowInfinity, readonlyWrap };
}

function extractPipeBigIntChecks(
  actions: ReadonlyArray<RawValibotItem>,
  path: string,
): { checks: BigIntCheckIR[]; readonlyWrap: boolean } {
  const checks: BigIntCheckIR[] = [];
  let readonlyWrap = false;
  for (const action of actions) {
    if (action.kind === "metadata") continue;
    if (action.kind === "transformation") {
      if (action.type === "brand" || action.type === "flavor") continue;
      if (action.type === "readonly") {
        readonlyWrap = true;
        continue;
      }
      if (action.type === "transform" && isIdentityTransform(action.operation)) continue;
      fail(path, `unsupported Valibot bigint transformation '${action.type}'`);
    }
    if (action.kind !== "validation") fail(path, `unsupported Valibot pipe item '${action.type}'`);
    switch (action.type) {
      case "min_value":
        if (typeof action.requirement !== "bigint") fail(path, "malformed bigint minValue");
        checks.push({ kind: "gt", value: action.requirement, inclusive: true });
        break;
      case "max_value":
        if (typeof action.requirement !== "bigint") fail(path, "malformed bigint maxValue");
        checks.push({ kind: "lt", value: action.requirement, inclusive: true });
        break;
      case "gt_value":
        if (typeof action.requirement !== "bigint") fail(path, "malformed bigint gtValue");
        checks.push({ kind: "gt", value: action.requirement, inclusive: false });
        break;
      case "lt_value":
        if (typeof action.requirement !== "bigint") fail(path, "malformed bigint ltValue");
        checks.push({ kind: "lt", value: action.requirement, inclusive: false });
        break;
      case "multiple_of":
        if (typeof action.requirement !== "bigint") fail(path, "malformed bigint multipleOf");
        checks.push({ kind: "multiple_of", value: action.requirement });
        break;
      default:
        fail(path, `unsupported Valibot bigint validation '${action.type}'`);
    }
  }
  return { checks, readonlyWrap };
}

function extractPipeDateChecks(
  actions: ReadonlyArray<RawValibotItem>,
  path: string,
): { checks: DateCheckIR[]; readonlyWrap: boolean } {
  const checks: DateCheckIR[] = [];
  let readonlyWrap = false;
  for (const action of actions) {
    if (action.kind === "metadata") continue;
    if (action.kind === "transformation") {
      if (action.type === "brand" || action.type === "flavor") continue;
      if (action.type === "readonly") {
        readonlyWrap = true;
        continue;
      }
      if (action.type === "transform" && isIdentityTransform(action.operation)) continue;
      fail(path, `unsupported Valibot date transformation '${action.type}'`);
    }
    if (action.kind !== "validation") fail(path, `unsupported Valibot pipe item '${action.type}'`);
    if (!(action.requirement instanceof Date)) {
      fail(path, `unsupported Valibot date validation '${action.type}'`);
    }
    const ms = action.requirement.getTime();
    switch (action.type) {
      case "min_value":
        checks.push({ kind: "gt", valueMs: ms, inclusive: true });
        break;
      case "max_value":
        checks.push({ kind: "lt", valueMs: ms, inclusive: true });
        break;
      case "gt_value":
        checks.push({ kind: "gt", valueMs: ms, inclusive: false });
        break;
      case "lt_value":
        checks.push({ kind: "lt", valueMs: ms, inclusive: false });
        break;
      default:
        fail(path, `unsupported Valibot date validation '${action.type}'`);
    }
  }
  return { checks, readonlyWrap };
}

function extractPipeLengthChecks(
  actions: ReadonlyArray<RawValibotItem>,
  path: string,
): { checks: LengthCheckIR[]; readonlyWrap: boolean } {
  const checks: LengthCheckIR[] = [];
  let readonlyWrap = false;
  for (const action of actions) {
    if (action.kind === "metadata") continue;
    if (action.kind === "transformation") {
      if (action.type === "brand" || action.type === "flavor") continue;
      if (action.type === "readonly") {
        readonlyWrap = true;
        continue;
      }
      if (action.type === "transform" && isIdentityTransform(action.operation)) continue;
      fail(path, `unsupported Valibot array transformation '${action.type}'`);
    }
    if (action.kind !== "validation") fail(path, `unsupported Valibot pipe item '${action.type}'`);
    switch (action.type) {
      case "min_length":
        if (typeof action.requirement !== "number") fail(path, "malformed minLength");
        checks.push({ kind: "min_length", min: action.requirement });
        break;
      case "max_length":
        if (typeof action.requirement !== "number") fail(path, "malformed maxLength");
        checks.push({ kind: "max_length", max: action.requirement });
        break;
      case "length":
        if (typeof action.requirement !== "number") fail(path, "malformed length");
        checks.push({ kind: "length_equals", length: action.requirement });
        break;
      case "non_empty":
        checks.push({ kind: "min_length", min: 1 });
        break;
      default:
        fail(path, `unsupported Valibot array validation '${action.type}'`);
    }
  }
  return { checks, readonlyWrap };
}

function extractPipeSizeChecks(
  actions: ReadonlyArray<RawValibotItem>,
  path: string,
): { checks: SizeCheckIR[]; readonlyWrap: boolean } {
  const checks: SizeCheckIR[] = [];
  let readonlyWrap = false;
  for (const action of actions) {
    if (action.kind === "metadata") continue;
    if (action.kind === "transformation") {
      if (action.type === "brand" || action.type === "flavor") continue;
      if (action.type === "readonly") {
        readonlyWrap = true;
        continue;
      }
      if (action.type === "transform" && isIdentityTransform(action.operation)) continue;
      fail(path, `unsupported Valibot collection transformation '${action.type}'`);
    }
    if (action.kind !== "validation") fail(path, `unsupported Valibot pipe item '${action.type}'`);
    switch (action.type) {
      case "min_size":
        if (typeof action.requirement !== "number") fail(path, "malformed minSize");
        checks.push({ kind: "min_size", min: action.requirement });
        break;
      case "max_size":
        if (typeof action.requirement !== "number") fail(path, "malformed maxSize");
        checks.push({ kind: "max_size", max: action.requirement });
        break;
      case "size":
        if (typeof action.requirement !== "number") fail(path, "malformed size");
        checks.push({ kind: "size_equals", size: action.requirement });
        break;
      case "non_empty":
        checks.push({ kind: "min_size", min: 1 });
        break;
      default:
        fail(path, `unsupported Valibot collection validation '${action.type}'`);
    }
  }
  return { checks, readonlyWrap };
}

function extractGenericPipeFlags(
  actions: ReadonlyArray<RawValibotItem>,
  schemaType: string,
  path: string,
): { readonlyWrap: boolean } {
  let readonlyWrap = false;
  for (const action of actions) {
    if (action.kind === "metadata") continue;
    if (action.kind === "transformation") {
      if (action.type === "brand" || action.type === "flavor") continue;
      if (action.type === "readonly") {
        readonlyWrap = true;
        continue;
      }
      if (action.type === "transform" && isIdentityTransform(action.operation)) continue;
    }
    fail(path, `unsupported Valibot pipe action '${action.type}' on '${schemaType}'`);
  }
  return { readonlyWrap };
}

export function extractValibotIR(schema: unknown): CompiledIR {
  const nodes: Array<IRNode | undefined> = [];
  const seen = new Map<object, NodeId>();

  function alloc(node: IRNode): NodeId {
    const id = nodes.length;
    nodes.push(node);
    return id;
  }

  function visit(raw: unknown, path: string): NodeId {
    if (!isRawValibotItem(raw) || raw.kind !== "schema") {
      fail(path, "expected a Valibot v1 schema");
    }
    if (raw.async) {
      fail(path, "async Valibot schemas cannot be compiled AOT");
    }

    const existing = seen.get(raw);
    if (existing !== undefined) return existing;

    // Handle v.fallback(schema, value) wrapper — Valibot sets `.fallback` on the cloned schema
    if ("fallback" in raw && raw.fallback !== undefined) {
      if (typeof raw.fallback === "function") {
        fail(path, "dynamic v.fallback(() => ...) functions cannot be compiled AOT");
      }
      const fallbackVal = serializeConstValue(raw.fallback, `${path}(fallback)`);
      const innerRaw: RawValibotItem = { ...raw, fallback: undefined };
      const innerId = visit(innerRaw, path);
      const id = alloc({ kind: "catch", inner: innerId, value: fallbackVal });
      seen.set(raw, id);
      return id;
    }

    // Handle v.lazy(() => ...) cycles cleanly
    if (raw.type === "lazy") {
      if (typeof raw.getter !== "function") {
        fail(path, "malformed v.lazy() schema (missing getter)");
      }
      if (raw.pipe && raw.pipe.length > 1) {
        extractGenericPipeFlags(raw.pipe.slice(1), "lazy", path);
      }
      const id = nodes.length;
      nodes.push(undefined);
      seen.set(raw, id);
      const target = raw.getter(undefined);
      if (!isRawValibotItem(target) || target.kind !== "schema") {
        fail(path, "v.lazy() getter did not return a Valibot schema");
      }
      const existingTarget = seen.get(target);
      if (existingTarget === undefined) {
        seen.set(target, id);
        nodes[id] = buildNode(target, path);
        return id;
      }
      const targetNode = nodes[existingTarget];
      if (!targetNode) {
        fail(path, "direct cyclic v.lazy(() => self) without container is uninhabited");
      }
      nodes[id] = targetNode;
      return id;
    }

    const id = nodes.length;
    nodes.push(undefined);
    seen.set(raw, id);

    // Extract pipe actions (element 0 of `raw.pipe` is the base schema itself)
    const pipeActions = raw.pipe && raw.pipe.length > 1 ? raw.pipe.slice(1) : [];
    const { node, readonlyWrap } = buildNodeWithPipe(raw, pipeActions, path);
    if (readonlyWrap) {
      const innerId = alloc(node);
      nodes[id] = { kind: "readonly", inner: innerId };
    } else {
      nodes[id] = node;
    }
    return id;
  }

  function buildNode(raw: RawValibotItem, path: string): IRNode {
    const pipeActions = raw.pipe && raw.pipe.length > 1 ? raw.pipe.slice(1) : [];
    const { node, readonlyWrap } = buildNodeWithPipe(raw, pipeActions, path);
    if (readonlyWrap) {
      const innerId = alloc(node);
      return { kind: "readonly", inner: innerId };
    }
    return node;
  }

  function buildNodeWithPipe(
    raw: RawValibotItem,
    actions: ReadonlyArray<RawValibotItem>,
    path: string,
  ): { node: IRNode; readonlyWrap: boolean } {
    switch (raw.type) {
      case "string": {
        const { checks, readonlyWrap } = extractPipeStringChecks(actions, path);
        return {
          node: { kind: "string", coerce: false, checks, lengthUnit: "utf16" },
          readonlyWrap,
        };
      }

      case "number": {
        const { checks, allowInfinity, readonlyWrap } = extractPipeNumberChecks(actions, path);
        return {
          node: { kind: "number", coerce: false, checks, allowInfinity },
          readonlyWrap,
        };
      }

      case "bigint": {
        const { checks, readonlyWrap } = extractPipeBigIntChecks(actions, path);
        return { node: { kind: "bigint", coerce: false, checks }, readonlyWrap };
      }

      case "boolean": {
        const { readonlyWrap } = extractGenericPipeFlags(actions, "boolean", path);
        return { node: { kind: "boolean", coerce: false }, readonlyWrap };
      }

      case "date": {
        const { checks, readonlyWrap } = extractPipeDateChecks(actions, path);
        return { node: { kind: "date", coerce: false, checks }, readonlyWrap };
      }

      case "null": {
        const { readonlyWrap } = extractGenericPipeFlags(actions, "null", path);
        return { node: { kind: "null" }, readonlyWrap };
      }

      case "undefined": {
        const { readonlyWrap } = extractGenericPipeFlags(actions, "undefined", path);
        return { node: { kind: "undefined" }, readonlyWrap };
      }

      case "void": {
        const { readonlyWrap } = extractGenericPipeFlags(actions, "void", path);
        return { node: { kind: "void" }, readonlyWrap };
      }

      case "nan": {
        const { readonlyWrap } = extractGenericPipeFlags(actions, "nan", path);
        return { node: { kind: "nan" }, readonlyWrap };
      }

      case "any": {
        const { readonlyWrap } = extractGenericPipeFlags(actions, "any", path);
        return { node: { kind: "any" }, readonlyWrap };
      }

      case "unknown": {
        const { readonlyWrap } = extractGenericPipeFlags(actions, "unknown", path);
        return { node: { kind: "unknown" }, readonlyWrap };
      }

      case "never": {
        const { readonlyWrap } = extractGenericPipeFlags(actions, "never", path);
        return { node: { kind: "never" }, readonlyWrap };
      }

      case "literal": {
        const { readonlyWrap } = extractGenericPipeFlags(actions, "literal", path);
        if (!isPrimitiveLiteral(raw.literal)) {
          fail(path, `non-primitive literal '${typeof raw.literal}' is not supported`);
        }
        return { node: { kind: "literal", values: [raw.literal] }, readonlyWrap };
      }

      case "picklist":
      case "enum": {
        const { readonlyWrap } = extractGenericPipeFlags(actions, raw.type, path);
        const opts = Array.isArray(raw.options) ? raw.options : [];
        const values: Array<string | number> = [];
        for (const opt of opts) {
          if (typeof opt !== "string" && typeof opt !== "number") {
            fail(path, `non-string/number ${raw.type} option '${typeof opt}' is not supported`);
          }
          values.push(opt);
        }
        return { node: { kind: "enum", values }, readonlyWrap };
      }

      case "object":
      case "strict_object":
      case "loose_object":
      case "object_with_rest": {
        const { readonlyWrap } = extractGenericPipeFlags(actions, raw.type, path);
        const entries = raw.entries ?? {};
        const properties: ObjectPropertyIR[] = [];
        for (const [k, propSchema] of Object.entries(entries)) {
          properties.push({ key: k, schema: visit(propSchema, `${path}.${k}`) });
        }
        let mode: ObjectModeIR;
        if (raw.type === "strict_object") {
          mode = { kind: "strict" };
        } else if (raw.type === "loose_object") {
          mode = { kind: "loose" };
        } else if (raw.type === "object_with_rest") {
          mode = { kind: "catchall", schema: visit(raw.rest, `${path}.*`) };
        } else {
          mode = { kind: "strip" };
        }
        return {
          node: { kind: "object", mode, properties, acceptsArray: true, skipProtoKeys: true },
          readonlyWrap,
        };
      }

      case "array": {
        const { checks, readonlyWrap } = extractPipeLengthChecks(actions, path);
        return {
          node: { kind: "array", element: visit(raw.item, `${path}[]`), checks },
          readonlyWrap,
        };
      }

      case "tuple":
      case "tuple_with_rest": {
        const { readonlyWrap } = extractGenericPipeFlags(actions, raw.type, path);
        const items = (raw.items ?? []).map((item, i) => visit(item, `${path}[${i}]`));
        const rest = raw.type === "tuple_with_rest" ? visit(raw.rest, `${path}[...]`) : null;
        return { node: { kind: "tuple", items, rest }, readonlyWrap };
      }

      case "record": {
        const { readonlyWrap } = extractGenericPipeFlags(actions, "record", path);
        const keyId = visit(raw.key, `${path}.<key>`);
        const valueId = visit(raw.value, `${path}.<value>`);
        return {
          node: {
            kind: "record",
            key: keyId,
            value: valueId,
            partial: true,
            requiredKeys: null,
            skipProtoKeys: true,
          },
          readonlyWrap,
        };
      }

      case "set": {
        const { checks, readonlyWrap } = extractPipeSizeChecks(actions, path);
        return {
          node: { kind: "set", value: visit(raw.value, `${path}<set>`), checks },
          readonlyWrap,
        };
      }

      case "map": {
        const { checks, readonlyWrap } = extractPipeSizeChecks(actions, path);
        return {
          node: {
            kind: "map",
            key: visit(raw.key, `${path}<key>`),
            value: visit(raw.value, `${path}<value>`),
            checks,
          },
          readonlyWrap,
        };
      }

      case "optional": {
        const { readonlyWrap } = extractGenericPipeFlags(actions, "optional", path);
        const inner = visit(raw.wrapped, path);
        if ("default" in raw && raw.default !== undefined) {
          if (typeof raw.default === "function") {
            fail(path, "dynamic v.optional(schema, () => ...) defaults cannot be compiled AOT");
          }
          const value = serializeConstValue(raw.default, `${path}(default)`);
          return { node: { kind: "default", inner, value }, readonlyWrap };
        }
        return { node: { kind: "optional", inner }, readonlyWrap };
      }

      case "exact_optional": {
        const { readonlyWrap } = extractGenericPipeFlags(actions, "exact_optional", path);
        if ("default" in raw && raw.default !== undefined) {
          fail(path, "v.exactOptional() with default value is not supported AOT");
        }
        const inner = visit(raw.wrapped, path);
        return { node: { kind: "optional", inner, exact: true }, readonlyWrap };
      }

      case "nullable": {
        const { readonlyWrap } = extractGenericPipeFlags(actions, "nullable", path);
        if ("default" in raw && raw.default !== undefined) {
          fail(path, "v.nullable() with default value is not supported AOT");
        }
        return { node: { kind: "nullable", inner: visit(raw.wrapped, path) }, readonlyWrap };
      }

      case "nullish": {
        const { readonlyWrap } = extractGenericPipeFlags(actions, "nullish", path);
        if ("default" in raw && raw.default !== undefined) {
          fail(path, "v.nullish() with default value is not supported AOT");
        }
        const nullableId = alloc({ kind: "nullable", inner: visit(raw.wrapped, path) });
        return { node: { kind: "optional", inner: nullableId }, readonlyWrap };
      }

      case "undefinedable": {
        const { readonlyWrap } = extractGenericPipeFlags(actions, "undefinedable", path);
        const inner = visit(raw.wrapped, path);
        if ("default" in raw && raw.default !== undefined) {
          if (typeof raw.default === "function") {
            fail(path, "dynamic v.undefinedable(schema, () => ...) defaults cannot be compiled AOT");
          }
          const value = serializeConstValue(raw.default, `${path}(default)`);
          return { node: { kind: "default", inner, value }, readonlyWrap };
        }
        const undefId = alloc({ kind: "undefined" });
        return {
          node: { kind: "union", options: [inner, undefId], discriminator: null },
          readonlyWrap,
        };
      }

      case "non_optional": {
        const { readonlyWrap } = extractGenericPipeFlags(actions, "non_optional", path);
        return { node: { kind: "nonoptional", inner: visit(raw.wrapped, path) }, readonlyWrap };
      }

      case "union": {
        const { readonlyWrap } = extractGenericPipeFlags(actions, "union", path);
        const optionIds = (raw.options ?? []).map((opt, i) => visit(opt, `${path}|[${i}]`));
        const discriminator = tryBuildDiscriminator(nodes, optionIds);
        return { node: { kind: "union", options: optionIds, discriminator }, readonlyWrap };
      }

      case "variant": {
        const { readonlyWrap } = extractGenericPipeFlags(actions, "variant", path);
        if (typeof raw.key !== "string") fail(path, "malformed v.variant() discriminator key");
        const flatOpts: RawValibotItem[] = [];
        collectVariantOptions(raw.options ?? [], raw.key, path, flatOpts);
        const optionIds = flatOpts.map((opt, i) => visit(opt, `${path}|[${i}]`));
        const discriminator = tryBuildDiscriminator(nodes, optionIds, raw.key);
        return { node: { kind: "union", options: optionIds, discriminator }, readonlyWrap };
      }

      case "intersect": {
        const { readonlyWrap } = extractGenericPipeFlags(actions, "intersect", path);
        const opts = raw.options ?? [];
        if (opts.length === 0) fail(path, "empty v.intersect() is not supported");
        let acc = visit(opts[0], `${path}&[0]`);
        for (let i = 1; i < opts.length; i++) {
          const right = visit(opts[i], `${path}&[${i}]`);
          if (i === opts.length - 1) {
            return {
              node: { kind: "intersection", left: acc, right, reconcileKeys: false },
              readonlyWrap,
            };
          }
          acc = alloc({ kind: "intersection", left: acc, right, reconcileKeys: false });
        }
        const single = nodes[acc];
        if (!single) fail(path, "internal error in v.intersect()");
        return { node: single, readonlyWrap };
      }

      case "custom":
        fail(path, "v.custom() predicate closures cannot be compiled AOT");

      default:
        fail(path, `unsupported Valibot schema type '${raw.type}'`);
    }
  }

  const rootId = visit(schema, "$");
  return finalizeIR(rootId, nodes);
}

export function compileValibotToCode(
  schema: unknown,
  options: { readonly target: CompileTarget; readonly runtimeSpecifier?: string },
): CompiledModuleOutput {
  const ir = extractValibotIR(schema);
  return compileIRToCode(ir, {
    target: options.target,
    runtimeSpecifier: options.runtimeSpecifier ?? "@turboschema/valibot/runtime",
  });
}

export const valibotFrontend = {
  name: "@turboschema/valibot",
  packageNames: ["@turboschema/valibot", "turboschema/valibot"],
  schemaImportSpecifiers: ["valibot"],
  defaultRuntimeSpecifier: "@turboschema/valibot/runtime",
  match: isValibotSchema,
  extract: extractValibotIR,
} as const;
