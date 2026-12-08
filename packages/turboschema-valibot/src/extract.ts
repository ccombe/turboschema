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
  type ClosureAnalyzer,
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
  readonly check?: unknown;
  readonly message?: unknown;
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
): StringCheckIR[] {
  const checks: StringCheckIR[] = [];

  for (const action of actions) {
    if (action.kind === "metadata") continue;
    if (action.kind === "transformation") {
      switch (action.type) {
        case "brand":
        case "flavor":
        case "readonly":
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
        checks.push({ kind: "url", protocol: undefined, hostname: undefined, normalize: false, preserveRaw: true });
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

  return checks;
}

function extractPipeNumberChecks(
  actions: ReadonlyArray<RawValibotItem>,
  path: string,
): { checks: NumberCheckIR[]; allowInfinity: boolean } {
  const checks: NumberCheckIR[] = [];
  let allowInfinity = true;

  for (const action of actions) {
    if (action.kind === "metadata") continue;
    if (action.kind === "transformation") {
      if (action.type === "brand" || action.type === "flavor" || action.type === "readonly") continue;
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
        checks.push({ kind: "multiple_of", value: action.requirement, exact: true });
        break;
      default:
        fail(path, `unsupported Valibot number validation '${action.type}'`);
    }
  }

  return { checks, allowInfinity };
}

function extractPipeBigIntChecks(
  actions: ReadonlyArray<RawValibotItem>,
  path: string,
): BigIntCheckIR[] {
  const checks: BigIntCheckIR[] = [];
  for (const action of actions) {
    if (action.kind === "metadata") continue;
    if (action.kind === "transformation") {
      if (action.type === "brand" || action.type === "flavor" || action.type === "readonly") continue;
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
  return checks;
}

function extractPipeDateChecks(
  actions: ReadonlyArray<RawValibotItem>,
  path: string,
): DateCheckIR[] {
  const checks: DateCheckIR[] = [];
  for (const action of actions) {
    if (action.kind === "metadata") continue;
    if (action.kind === "transformation") {
      if (action.type === "brand" || action.type === "flavor" || action.type === "readonly") continue;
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
  return checks;
}

function extractPipeLengthChecks(
  actions: ReadonlyArray<RawValibotItem>,
  path: string,
): LengthCheckIR[] {
  const checks: LengthCheckIR[] = [];
  for (const action of actions) {
    if (action.kind === "metadata") continue;
    if (action.kind === "transformation") {
      if (action.type === "brand" || action.type === "flavor" || action.type === "readonly") continue;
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
  return checks;
}

function extractPipeSizeChecks(
  actions: ReadonlyArray<RawValibotItem>,
  path: string,
): SizeCheckIR[] {
  const checks: SizeCheckIR[] = [];
  for (const action of actions) {
    if (action.kind === "metadata") continue;
    if (action.kind === "transformation") {
      if (action.type === "brand" || action.type === "flavor" || action.type === "readonly") continue;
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
  return checks;
}

function assertOnlyPassthroughPipeActions(
  actions: ReadonlyArray<RawValibotItem>,
  schemaType: string,
  path: string,
): void {
  for (const action of actions) {
    if (action.kind === "metadata") continue;
    if (action.kind === "transformation") {
      if (action.type === "brand" || action.type === "flavor" || action.type === "readonly") continue;
      if (action.type === "transform" && isIdentityTransform(action.operation)) continue;
    }
    fail(path, `unsupported Valibot pipe action '${action.type}' on '${schemaType}'`);
  }
}

function collectPipeActions(raw: RawValibotItem): RawValibotItem[] {
  if (!raw.pipe || raw.pipe.length <= 1) return [];
  const base = raw.pipe[0];
  const inner = base && base !== raw ? collectPipeActions(base) : [];
  return [...inner, ...raw.pipe.slice(1)];
}

export interface ValibotExtractOptions {
  readonly analyzeClosure?: ClosureAnalyzer;
}

function isCustomPipeAction(action: RawValibotItem): boolean {
  if (action.kind === "validation" && action.type === "check") return true;
  if (
    action.kind === "transformation" &&
    action.type === "transform" &&
    !isIdentityTransform(action.operation)
  ) {
    return true;
  }
  return false;
}

function extractValibotConstOrClosure(
  value: unknown,
  label: string,
  path: string,
  analyzeClosure: ClosureAnalyzer | undefined,
): { readonly expr: ConstExprIR; readonly isClosure: boolean } {
  if (typeof value === "function") {
    const closure = analyzeClosure?.(value, { maxArgs: 0 }) ?? null;
    if (!closure) {
      fail(path, `dynamic ${label} functions capturing external state cannot be compiled AOT`);
    }
    return { expr: { kind: "closure", closure }, isClosure: true };
  }
  return { expr: serializeConstValue(value, `${path}(${label})`), isClosure: false };
}

export function extractValibotIR(
  schema: unknown,
  options?: ValibotExtractOptions,
): CompiledIR {
  const analyzeClosure = options?.analyzeClosure;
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

    // Handle v.pipe(v.fallback(...), ...afterActions) cleanly without reordering fallback vs pipe actions
    if (raw.pipe && raw.pipe.length > 1 && raw.pipe[0] && Object.hasOwn(raw.pipe[0], "fallback")) {
      const afterActions = raw.pipe.slice(1);
      const innerId = visit(raw.pipe[0], path);
      if (afterActions.some(isCustomPipeAction)) {
        const pipedNode = applyCustomPipeTail(innerId, afterActions, path);
        const id = alloc(pipedNode);
        seen.set(raw, id);
        return id;
      }
      assertOnlyPassthroughPipeActions(afterActions, "fallback", path);
      seen.set(raw, innerId);
      return innerId;
    }

    // Handle v.fallback(schema, value) wrapper — Valibot sets own property `.fallback` on the cloned schema
    if (Object.hasOwn(raw, "fallback")) {
      const { expr: fallbackVal } = extractValibotConstOrClosure(
        raw.fallback,
        "v.fallback(() => ...)",
        path,
        analyzeClosure,
      );
      const { fallback: _ignoredFallback, ...rest } = raw;
      const innerRaw: RawValibotItem = rest;
      const innerId = visit(innerRaw, path);
      const id = alloc({
        kind: "catch",
        inner: innerId,
        value: fallbackVal,
        fallbackOnMissing: raw.fallback !== undefined,
        inheritOptionality: raw.fallback === undefined,
      });
      seen.set(raw, id);
      return id;
    }

    // Handle v.lazy(() => ...) cycles cleanly
    if (raw.type === "lazy") {
      if (typeof raw.getter !== "function") {
        fail(path, "malformed v.lazy() schema (missing getter)");
      }
      if (raw.pipe && raw.pipe.length > 1) {
        assertOnlyPassthroughPipeActions(collectPipeActions(raw), "lazy", path);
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

    // Extract flattened pipe actions across nested v.pipe(v.pipe(base, ...), ...)
    const pipeActions = collectPipeActions(raw);
    nodes[id] = buildNodeWithPipe(raw, pipeActions, path);
    return id;
  }

  function buildNode(raw: RawValibotItem, path: string): IRNode {
    const pipeActions = collectPipeActions(raw);
    return buildNodeWithPipe(raw, pipeActions, path);
  }

  function applyCustomPipeTail(
    initialId: NodeId,
    tail: ReadonlyArray<RawValibotItem>,
    path: string,
  ): IRNode {
    let accId = initialId;
    let lastPipe: IRNode | null = null;
    for (let i = 0; i < tail.length; i++) {
      const action = tail[i];
      if (!action) continue;
      if (action.kind === "metadata") continue;
      if (
        action.kind === "transformation" &&
        (action.type === "brand" || action.type === "flavor" || action.type === "readonly")
      ) {
        continue;
      }
      if (action.kind === "validation" && action.type === "check") {
        if (action.message !== undefined && typeof action.message !== "string") {
          fail(path, "v.check() with function message cannot be compiled AOT");
        }
        const closure = analyzeClosure?.(action.requirement, { maxArgs: 1 }) ?? null;
        if (!closure) {
          fail(path, "v.check() closures capturing external state cannot be compiled AOT");
        }
        const checkNode: IRNode =
          typeof action.message === "string"
            ? { kind: "custom_check", closure, message: action.message }
            : { kind: "custom_check", closure };
        const checkId = alloc(checkNode);
        const pipeNode: IRNode = { kind: "pipe", in: accId, out: checkId };
        if (i === tail.length - 1) return pipeNode;
        accId = alloc(pipeNode);
        lastPipe = pipeNode;
        continue;
      }
      if (action.kind === "transformation" && action.type === "transform") {
        if (isIdentityTransform(action.operation)) continue;
        const closure = analyzeClosure?.(action.operation, { maxArgs: 1 }) ?? null;
        if (!closure) {
          fail(path, "v.transform() closures capturing external state cannot be compiled AOT");
        }
        const txId = alloc({ kind: "custom_transform", closure });
        const pipeNode: IRNode = { kind: "pipe", in: accId, out: txId };
        if (i === tail.length - 1) return pipeNode;
        accId = alloc(pipeNode);
        lastPipe = pipeNode;
        continue;
      }
      if (action.kind === "transformation" && action.type === "parse_json") {
        if (
          typeof action.config === "object" &&
          action.config !== null &&
          Reflect.get(action.config, "reviver") !== undefined
        ) {
          fail(path, "v.parseJson({ reviver }) cannot be compiled AOT");
        }
        const pjId = alloc({ kind: "builtin_transform", op: "parse_json" });
        const pipeNode: IRNode = { kind: "pipe", in: accId, out: pjId };
        if (i === tail.length - 1) return pipeNode;
        accId = alloc(pipeNode);
        lastPipe = pipeNode;
        continue;
      }
      if (action.kind === "schema") {
        const nextActions = [...collectPipeActions(action), ...tail.slice(i + 1)];
        const nextNode = buildNodeWithPipe(action, nextActions, `${path}|pipe`);
        const nextId = alloc(nextNode);
        return { kind: "pipe", in: accId, out: nextId };
      }
      fail(path, `unsupported Valibot pipe action '${action.type}' after custom check/transform`);
    }
    if (lastPipe) return lastPipe;
    const finalNode = nodes[accId];
    if (!finalNode) fail(path, "internal error in Valibot custom pipe");
    return finalNode;
  }

  function buildNodeWithPipe(
    raw: RawValibotItem,
    actions: ReadonlyArray<RawValibotItem>,
    path: string,
  ): IRNode {
    const firstCustomIdx = actions.findIndex(isCustomPipeAction);
    if (firstCustomIdx !== -1) {
      const parseJsonIdx =
        raw.type === "string"
          ? actions.findIndex((a) => a.kind === "transformation" && a.type === "parse_json")
          : -1;
      if (parseJsonIdx === -1 || firstCustomIdx < parseJsonIdx) {
        const baseNode = buildNodeWithPipe(raw, actions.slice(0, firstCustomIdx), path);
        const baseId = alloc(baseNode);
        return applyCustomPipeTail(baseId, actions.slice(firstCustomIdx), path);
      }
    }

    switch (raw.type) {
      case "string": {
        const parseJsonIdx = actions.findIndex(
          (a) => a.kind === "transformation" && a.type === "parse_json",
        );
        if (parseJsonIdx !== -1) {
          const pjAction = actions[parseJsonIdx];
          if (
            pjAction &&
            typeof pjAction.config === "object" &&
            pjAction.config !== null &&
            Reflect.get(pjAction.config, "reviver") !== undefined
          ) {
            fail(path, "v.parseJson({ reviver }) cannot be compiled AOT");
          }
          const beforeChecks = extractPipeStringChecks(actions.slice(0, parseJsonIdx), path);
          const strId = alloc({
            kind: "string",
            coerce: false,
            checks: beforeChecks,
            lengthUnit: "utf16",
          });
          const pjId = alloc({ kind: "builtin_transform", op: "parse_json" });
          const parsedId = alloc({ kind: "pipe", in: strId, out: pjId });
          const after = actions.slice(parseJsonIdx + 1);
          if (after.length === 0) {
            return { kind: "pipe", in: strId, out: pjId };
          }
          const firstAfter = after[0];
          if (firstAfter && firstAfter.kind === "schema") {
            const nextActions = [...collectPipeActions(firstAfter), ...after.slice(1)];
            const nextNode = buildNodeWithPipe(firstAfter, nextActions, `${path}|parseJson`);
            const nextId = alloc(nextNode);
            return { kind: "pipe", in: parsedId, out: nextId };
          }
          assertOnlyPassthroughPipeActions(after, "parse_json", path);
          return { kind: "pipe", in: strId, out: pjId };
        }
        const checks = extractPipeStringChecks(actions, path);
        return { kind: "string", coerce: false, checks, lengthUnit: "utf16" };
      }

      case "number": {
        const { checks, allowInfinity } = extractPipeNumberChecks(actions, path);
        return { kind: "number", coerce: false, checks, allowInfinity };
      }

      case "bigint": {
        const checks = extractPipeBigIntChecks(actions, path);
        return { kind: "bigint", coerce: false, checks };
      }

      case "boolean": {
        assertOnlyPassthroughPipeActions(actions, "boolean", path);
        return { kind: "boolean", coerce: false };
      }

      case "date": {
        const checks = extractPipeDateChecks(actions, path);
        return { kind: "date", coerce: false, checks };
      }

      case "null": {
        assertOnlyPassthroughPipeActions(actions, "null", path);
        return { kind: "null" };
      }

      case "undefined": {
        assertOnlyPassthroughPipeActions(actions, "undefined", path);
        return { kind: "undefined" };
      }

      case "void": {
        assertOnlyPassthroughPipeActions(actions, "void", path);
        return { kind: "void" };
      }

      case "nan": {
        assertOnlyPassthroughPipeActions(actions, "nan", path);
        return { kind: "nan" };
      }

      case "any": {
        assertOnlyPassthroughPipeActions(actions, "any", path);
        return { kind: "any" };
      }

      case "unknown": {
        assertOnlyPassthroughPipeActions(actions, "unknown", path);
        return { kind: "unknown" };
      }

      case "never": {
        assertOnlyPassthroughPipeActions(actions, "never", path);
        return { kind: "never" };
      }

      case "function": {
        assertOnlyPassthroughPipeActions(actions, "function", path);
        return { kind: "function" };
      }

      case "literal": {
        assertOnlyPassthroughPipeActions(actions, "literal", path);
        if (!isPrimitiveLiteral(raw.literal)) {
          fail(path, `non-primitive literal '${typeof raw.literal}' is not supported`);
        }
        return { kind: "literal", values: [raw.literal] };
      }

      case "picklist":
      case "enum": {
        assertOnlyPassthroughPipeActions(actions, raw.type, path);
        const opts = Array.isArray(raw.options) ? raw.options : [];
        const values: Array<string | number> = [];
        for (const opt of opts) {
          if (typeof opt !== "string" && typeof opt !== "number") {
            fail(path, `non-string/number ${raw.type} option '${typeof opt}' is not supported`);
          }
          values.push(opt);
        }
        return { kind: "enum", values };
      }

      case "object":
      case "strict_object":
      case "loose_object":
      case "object_with_rest": {
        assertOnlyPassthroughPipeActions(actions, raw.type, path);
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
          kind: "object",
          mode,
          properties,
          acceptsArray: true,
          ownExtraKeys: true,
        };
      }

      case "array": {
        const checks = extractPipeLengthChecks(actions, path);
        return { kind: "array", element: visit(raw.item, `${path}[]`), checks };
      }

      case "tuple":
      case "tuple_with_rest": {
        assertOnlyPassthroughPipeActions(actions, raw.type, path);
        const items = (raw.items ?? []).map((item, i) => visit(item, `${path}[${i}]`));
        const rest = raw.type === "tuple_with_rest" ? visit(raw.rest, `${path}[...]`) : null;
        return { kind: "tuple", items, rest, stripExtra: true };
      }

      case "strict_tuple": {
        assertOnlyPassthroughPipeActions(actions, "strict_tuple", path);
        const items = (raw.items ?? []).map((item, i) => visit(item, `${path}[${i}]`));
        const neverId = alloc({ kind: "never" });
        return { kind: "tuple", items, rest: neverId, stripExtra: true };
      }

      case "record": {
        assertOnlyPassthroughPipeActions(actions, "record", path);
        const keyId = visit(raw.key, `${path}.<key>`);
        const valueId = visit(raw.value, `${path}.<value>`);
        return {
          kind: "record",
          key: keyId,
          value: valueId,
          partial: true,
          requiredKeys: null,
          skipProtoKeys: true,
        };
      }

      case "set": {
        const checks = extractPipeSizeChecks(actions, path);
        return {
          kind: "set",
          value: visit(raw.value, `${path}<set>`),
          checks,
          checkSizeAfterTransform: true,
        };
      }

      case "map": {
        const checks = extractPipeSizeChecks(actions, path);
        return {
          kind: "map",
          key: visit(raw.key, `${path}<key>`),
          value: visit(raw.value, `${path}<value>`),
          checks,
          checkSizeAfterTransform: true,
        };
      }

      case "optional": {
        assertOnlyPassthroughPipeActions(actions, "optional", path);
        const inner = visit(raw.wrapped, path);
        if ("default" in raw && raw.default !== undefined) {
          const { expr: value, isClosure } = extractValibotConstOrClosure(
            raw.default,
            "v.optional(schema, () => ...)",
            path,
            analyzeClosure,
          );
          const targetInner = isClosure ? alloc({ kind: "optional", inner, shallow: true }) : inner;
          return { kind: "prefault", inner: targetInner, value };
        }
        return { kind: "optional", inner, shallow: true };
      }

      case "exact_optional": {
        assertOnlyPassthroughPipeActions(actions, "exact_optional", path);
        if ("default" in raw && raw.default !== undefined) {
          fail(path, "v.exactOptional() with default value is not supported AOT");
        }
        const inner = visit(raw.wrapped, path);
        return { kind: "optional", inner, exact: true, shallow: true };
      }

      case "nullable": {
        assertOnlyPassthroughPipeActions(actions, "nullable", path);
        const inner = visit(raw.wrapped, path);
        if ("default" in raw && raw.default !== undefined) {
          if (raw.default === null) {
            return { kind: "nullable", inner, shallow: true };
          }
          const { expr: value, isClosure } = extractValibotConstOrClosure(
            raw.default,
            "v.nullable(schema, () => ...)",
            path,
            analyzeClosure,
          );
          const targetInner = isClosure ? alloc({ kind: "nullable", inner, shallow: true }) : inner;
          return { kind: "prefault", inner: targetInner, value, trigger: "null", requiredKey: true };
        }
        return { kind: "nullable", inner, shallow: true };
      }

      case "nullish": {
        assertOnlyPassthroughPipeActions(actions, "nullish", path);
        const inner = visit(raw.wrapped, path);
        if ("default" in raw && raw.default !== undefined) {
          if (raw.default === null) {
            const nullableId = alloc({ kind: "nullable", inner, shallow: true });
            return {
              kind: "default",
              inner: nullableId,
              value: { kind: "primitive", value: null },
            };
          }
          const { expr: value, isClosure } = extractValibotConstOrClosure(
            raw.default,
            "v.nullish(schema, () => ...)",
            path,
            analyzeClosure,
          );
          const targetInner = isClosure
            ? alloc({
                kind: "optional",
                inner: alloc({ kind: "nullable", inner, shallow: true }),
                shallow: true,
              })
            : inner;
          return { kind: "prefault", inner: targetInner, value, trigger: "nullish" };
        }
        const nullableId = alloc({ kind: "nullable", inner, shallow: true });
        return { kind: "optional", inner: nullableId, shallow: true };
      }

      case "undefinedable": {
        assertOnlyPassthroughPipeActions(actions, "undefinedable", path);
        const inner = visit(raw.wrapped, path);
        if ("default" in raw && raw.default !== undefined) {
          const { expr: value, isClosure } = extractValibotConstOrClosure(
            raw.default,
            "v.undefinedable(schema, () => ...)",
            path,
            analyzeClosure,
          );
          const targetInner = isClosure
            ? alloc({
                kind: "union",
                options: [alloc({ kind: "undefined" }), inner],
                discriminator: null,
                shallow: true,
              })
            : inner;
          return { kind: "prefault", inner: targetInner, value, requiredKey: true };
        }
        const undefId = alloc({ kind: "undefined" });
        return { kind: "union", options: [undefId, inner], discriminator: null, shallow: true };
      }

      case "non_optional": {
        assertOnlyPassthroughPipeActions(actions, "non_optional", path);
        return { kind: "nonoptional", inner: visit(raw.wrapped, path) };
      }

      case "union": {
        assertOnlyPassthroughPipeActions(actions, "union", path);
        const optionIds = (raw.options ?? []).map((opt, i) => visit(opt, `${path}|[${i}]`));
        const discriminator = tryBuildDiscriminator(nodes, optionIds);
        return { kind: "union", options: optionIds, discriminator, shallow: true };
      }

      case "variant": {
        assertOnlyPassthroughPipeActions(actions, "variant", path);
        if (typeof raw.key !== "string") fail(path, "malformed v.variant() discriminator key");
        const flatOpts: RawValibotItem[] = [];
        collectVariantOptions(raw.options ?? [], raw.key, path, flatOpts);
        const optionIds = flatOpts.map((opt, i) => visit(opt, `${path}|[${i}]`));
        const discriminator = tryBuildDiscriminator(nodes, optionIds, raw.key);
        return { kind: "union", options: optionIds, discriminator, shallow: true };
      }

      case "intersect": {
        assertOnlyPassthroughPipeActions(actions, "intersect", path);
        const opts = raw.options ?? [];
        if (opts.length === 0) fail(path, "empty v.intersect() is not supported");
        let acc = visit(opts[0], `${path}&[0]`);
        for (let i = 1; i < opts.length; i++) {
          const right = visit(opts[i], `${path}&[${i}]`);
          if (i === opts.length - 1) {
            return { kind: "intersection", left: acc, right, preserveStrict: true };
          }
          acc = alloc({ kind: "intersection", left: acc, right, preserveStrict: true });
        }
        const single = nodes[acc];
        if (!single) fail(path, "internal error in v.intersect()");
        return single;
      }

      case "custom": {
        assertOnlyPassthroughPipeActions(actions, "custom", path);
        if (raw.message !== undefined && typeof raw.message !== "string") {
          fail(path, "v.custom() with function message cannot be compiled AOT");
        }
        const closure = analyzeClosure?.(raw.check, { maxArgs: 1 }) ?? null;
        if (!closure) {
          fail(path, "v.custom() predicate closures capturing external state cannot be compiled AOT");
        }
        return typeof raw.message === "string"
          ? { kind: "custom_check", closure, message: raw.message }
          : { kind: "custom_check", closure };
      }

      default:
        fail(path, `unsupported Valibot schema type '${raw.type}'`);
    }
  }

  const rootId = visit(schema, "$");
  return finalizeIR(rootId, nodes);
}

export function compileValibotToCode(
  schema: unknown,
  options: {
    readonly target: CompileTarget;
    readonly runtimeSpecifier?: string;
    readonly analyzeClosure?: ClosureAnalyzer;
  },
): CompiledModuleOutput {
  const ir = extractValibotIR(
    schema,
    options.analyzeClosure ? { analyzeClosure: options.analyzeClosure } : undefined,
  );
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
