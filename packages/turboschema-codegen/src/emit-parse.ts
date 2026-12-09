/**
 * Emits standalone, zero-eval, zero-Zod JavaScript parser code from a CompiledIR.
 *
 * Uses a single module-level failure sentinel (_ERR) with lazy error-path unwinding
 * (_prop): happy paths allocate zero wrapper objects and zero path strings.
 * Pure strict containers run zero-copy on plain objects/arrays, and pure primitive
 * leaf checks are inlined directly into object/array/tuple validators with dead
 * helper elimination.
 */

import type {
  ClosureIR,
  CompiledIR,
  ConstExprIR,
  IRNode,
  NodeId,
  PrimitiveLiteral,
  RegexSpec,
} from "@turboschema/ir";
import { emitIdentityPreservingObjectBody } from "./emit-parse-ark-object.js";
import {
  emitBigIntChecks,
  emitDateChecks,
  emitLengthChecks,
  emitNumberChecks,
  emitSizeChecks,
  emitStringChecks,
  emitStringPredLine,
  type CheckEmitHooks,
} from "./emit-parse-checks.js";
import {
  canRejectKeys,
  emitYupObjectBody,
  isIntegerNumberFormat,
  jsConstExpr,
  jsDynamicPropAssign,
  jsPrimitive,
  jsPropAccess,
  jsPropAssign,
  jsRegexLiteral,
  jsString,
  mayAcceptUndefined,
} from "./emit-parse-helpers.js";
import { emitStandardObjectBody } from "./emit-parse-object.js";
import {
  computeLtoHashTable,
  resolveCodegenOptimize,
  type CodegenOptimizeOptions,
  type InlineLevel,
  type LtoHashTable,
  type SharedVirtualModule,
} from "./lto.js";

export type ParserResultStyle = "turboschema" | "zod" | "valibot" | "arktype" | "effect" | "typia";

export interface EmitParseOptions extends CodegenOptimizeOptions {
  /** Import specifier for turboschema runtime helpers (default: "@turboschema/runtime"). */
  readonly runtimeSpecifier?: string;
  /** Target export kind: "parser" (compile) or "json" (compileJson). */
  readonly kind?: "parser" | "json";
  /**
   * Return shape for safeParse() / apply():
   * - "turboschema" (default): { ok: true, value } | { ok: false, path, message }
   * - "zod": { success: true, data } | { success: false, error: TurboSchemaError }
   * - "valibot": { success: true, output } | { success: false, issues: [{ path, message }] }
   * - "arktype": apply(v) returns T | ArkTypeErrors; parse(v) throws TurboSchemaError
   */
  readonly resultStyle?: ParserResultStyle;
}

interface LtoEmitContext {
  readonly hashes: LtoHashTable;
  readonly sharedMap: Map<string, string>;
  readonly runtimeSpecifier: string;
  readonly inline: InlineLevel;
}

class ParseEmitter {
  private readonly ir: CompiledIR;
  private readonly inline: InlineLevel;
  private readonly ltoCtx: LtoEmitContext | null;
  private readonly localRootId: NodeId | null;
  private readonly localRootNonStrict: boolean;
  private readonly runtimeImports = new Set<string>();
  private readonly ltoImports = new Map<string, string>();
  private readonly regexes = new Map<string, string>();
  private readonly closures = new Map<string, string>();
  private readonly valueSets = new Map<string, string>();
  private readonly keySets = new Map<string, string>();
  private readonly strictFieldTables = new Map<string, string>();
  private readonly calledFns = new Set<NodeId>();
  private readonly emittedFns = new Map<NodeId, string>();
  private readonly calledNonStrictFns = new Set<NodeId>();
  private readonly emittedNonStrictFns = new Map<NodeId, string>();
  private usesNumKeyRegex = false;

  constructor(
    ir: CompiledIR,
    inline: InlineLevel = "all",
    ltoCtx: LtoEmitContext | null = null,
    localRootId: NodeId | null = null,
    localRootNonStrict = false,
  ) {
    this.ir = ir;
    this.inline = inline;
    this.ltoCtx = ltoCtx;
    this.localRootId = localRootId;
    this.localRootNonStrict = localRootNonStrict;
  }

  private useProp(): void {
    this.runtimeImports.add("_prop");
  }

  private importLtoSub(id: NodeId, nonStrict: boolean): string | null {
    if (!this.ltoCtx) return null;
    if (this.localRootId === id && this.localRootNonStrict === nonStrict) return null;
    const modId = this.ltoCtx.hashes.getLtoModuleId(id, nonStrict);
    if (!modId) return null;
    const existing = this.ltoImports.get(modId);
    if (existing !== undefined) return existing;
    const localName = `_s${this.ltoImports.size}`;
    this.ltoImports.set(modId, localName);
    if (!this.ltoCtx.sharedMap.has(modId)) {
      this.ltoCtx.sharedMap.set(modId, "");
      const subEmitter = new ParseEmitter(this.ir, this.inline, this.ltoCtx, id, nonStrict);
      this.ltoCtx.sharedMap.set(modId, subEmitter.emitSubModule(id, nonStrict, this.ltoCtx.runtimeSpecifier));
    }
    return localName;
  }

  private callFn(id: NodeId): string {
    const ltoName = this.importLtoSub(id, false);
    if (ltoName !== null) return ltoName;
    this.calledFns.add(id);
    return `p_${id}`;
  }

  private callNonStrictFn(id: NodeId): string {
    if (!canRejectKeys(this.ir.nodes, id)) return this.callFn(id);
    const ltoName = this.importLtoSub(id, true);
    if (ltoName !== null) return ltoName;
    this.calledNonStrictFns.add(id);
    return `pn_${id}`;
  }

  private emitRejectsKeyExpr(id: NodeId, kVar: string): string {
    const n = this.ir.nodes[id];
    if (!n) return "false";
    if (n.kind === "object" && n.mode.kind === "strict") {
      const ks = this.addKeySet(n.properties.map((p) => p.key));
      return `!${ks}.has(${kVar})`;
    }
    if (n.kind === "record") {
      if (n.requiredKeys !== null && !n.partial) {
        const ks = this.addKeySet(n.requiredKeys.map((k) => String(k)));
        return `!${ks}.has(${kVar})`;
      }
      this.usesNumKeyRegex = true;
      const keyFn = this.callFn(n.key);
      return `(Object.hasOwn(v, ${kVar}) && ${kVar} !== "__proto__" && ${keyFn}(${kVar}) === _ERR && (!_NUM_KEY_RE.test(${kVar}) || ${keyFn}(Number(${kVar})) === _ERR))`;
    }
    if (
      n.kind === "readonly" ||
      n.kind === "optional" ||
      n.kind === "nullable" ||
      n.kind === "nonoptional" ||
      n.kind === "default" ||
      n.kind === "prefault"
    ) {
      return this.emitRejectsKeyExpr(n.inner, kVar);
    }
    if (n.kind === "pipe") {
      return this.emitRejectsKeyExpr(n.in, kVar);
    }
    if (n.kind === "intersection") {
      return `(${this.emitRejectsKeyExpr(n.left, kVar)} && ${this.emitRejectsKeyExpr(n.right, kVar)})`;
    }
    return "false";
  }

  private addRegex(spec: RegexSpec): string {
    const literal = jsRegexLiteral(spec);
    const existing = this.regexes.get(literal);
    if (existing) return existing;
    const name = `_re${this.regexes.size}`;
    this.regexes.set(literal, name);
    return name;
  }

  private refClosure(closure: ClosureIR): string {
    if (closure.kind === "slot") return `_c${closure.index}`;
    const existing = this.closures.get(closure.source);
    if (existing) return existing;
    const name = `_fn${this.closures.size}`;
    this.closures.set(closure.source, name);
    return name;
  }

  private emitConstExpr(expr: ConstExprIR): string {
    return jsConstExpr(expr, (c) => this.refClosure(c));
  }

  private addValueSet(values: ReadonlyArray<PrimitiveLiteral>): string {
    const key = values.map(jsPrimitive).join(",");
    const existing = this.valueSets.get(key);
    if (existing) return existing;
    const name = `_vs${this.valueSets.size}`;
    this.valueSets.set(key, name);
    return name;
  }

  private addKeySet(keys: ReadonlyArray<string>): string {
    const key = keys.map(jsString).join(",");
    const existing = this.keySets.get(key);
    if (existing) return existing;
    const name = `_ks${this.keySets.size}`;
    this.keySets.set(key, name);
    return name;
  }

  private addStrictFields(entriesCode: string): string {
    const existing = this.strictFieldTables.get(entriesCode);
    if (existing) return existing;
    const name = `_sf${this.strictFieldTables.size}`;
    this.strictFieldTables.set(entriesCode, name);
    return name;
  }

  /**
   * Returns a compact inline validator function expression for simple leaf nodes
   * in optimize: "size" mode (e.g. `_vStr`, `_vBool`, `v=>_vStr(v,1,80,1)`),
   * avoiding separate sub-module / wrapper boilerplate for every (min, max) pair.
   */
  private compactValidatorExpr(id: NodeId): string | null {
    const node = this.ir.nodes[id];
    if (!node || this.ir.mutates[id] === true) return null;
    if (node.kind === "boolean" && !node.coerce) {
      this.runtimeImports.add("_vBool");
      return "_vBool";
    }
    if (node.kind === "string" && !node.coerce) {
      let min = -1;
      let max = -1;
      for (const c of node.checks) {
        if (c.kind === "min_length") min = Math.max(min, c.min);
        else if (c.kind === "max_length") max = max === -1 ? c.max : Math.min(max, c.max);
        else return null;
      }
      this.runtimeImports.add("_vStr");
      if (min === -1 && max === -1) return "_vStr";
      const utf16 = node.lengthUnit === "utf16" ? ",1" : "";
      return `(v)=>_vStr(v,${min},${max}${utf16})`;
    }
    if (node.kind === "number" && !node.coerce && !node.allowNaN) {
      let min: number | null = null;
      let max: number | null = null;
      let flags = node.allowInfinity ? 1 : 0;
      for (const c of node.checks) {
        if (c.kind === "format" && c.format === "integer") flags |= 2;
        else if (c.kind === "format" && c.format === "safeint") flags |= 4;
        else if (c.kind === "gt") {
          if (min === null || c.value > min || (c.value === min && !c.inclusive)) {
            min = c.value;
            if (c.inclusive) flags &= ~8;
            else flags |= 8;
          }
        } else if (c.kind === "lt") {
          if (max === null || c.value < max || (c.value === max && !c.inclusive)) {
            max = c.value;
            if (c.inclusive) flags &= ~16;
            else flags |= 16;
          }
        } else {
          return null;
        }
      }
      this.runtimeImports.add("_vNum");
      if (min === null && max === null && flags === 0) return "_vNum";
      return `(v)=>_vNum(v,${min ?? "null"},${max ?? "null"},${flags})`;
    }
    if (node.kind === "array" && !node.preserveRef && !node.preserveHoles && !node.preserveSparseHoles) {
      let min = -1;
      let max = -1;
      for (const c of node.checks) {
        if (c.kind === "min_length") min = Math.max(min, c.min);
        else if (c.kind === "max_length") max = max === -1 ? c.max : Math.min(max, c.max);
        else return null;
      }
      const elemExpr = this.compactValidatorExpr(node.element) ?? this.callFn(node.element);
      this.runtimeImports.add("_vArr");
      if (min === -1 && max === -1) return `(v)=>_vArr(v,${elemExpr})`;
      return `(v)=>_vArr(v,${elemExpr},${min},${max})`;
    }
    return null;
  }

  private failStmt(msgExpr: string, propSegExpr?: string): string {
    if (propSegExpr) {
      this.runtimeImports.add("_fp");
      return `return _fp(${msgExpr}, ${propSegExpr});`;
    }
    this.runtimeImports.add("_fail");
    return `return _fail(${msgExpr});`;
  }

  /**
   * Attempts to emit inline validation statements for a pure (non-mutating) leaf node
   * operating on local variable `vVar`. Returns null if the node is not inlineable.
   */
  private tryEmitInlineLeaf(
    id: NodeId,
    vVar: string,
    indent: string,
    propSegExpr?: string,
  ): string[] | null {
    if (this.inline === "none") return null;
    if (this.ir.mutates[id] === true) return null;
    const node = this.ir.nodes[id];
    if (!node) return null;

    switch (node.kind) {
      case "string": {
        if (node.coerce) return null;
        if (
          this.inline === "leaf" &&
          (node.checks.length > 2 ||
            node.checks.some(
              (c) =>
                c.kind === "regex" ||
                c.kind === "url" ||
                c.kind === "jwt" ||
                c.kind === "ipv6" ||
                c.kind === "cidrv6" ||
                c.kind === "base64" ||
                c.kind === "base64url" ||
                c.kind === "credit_card" ||
                c.kind === "iban" ||
                c.kind === "typia_date_time" ||
                c.kind === "typia_time" ||
                c.kind === "typia_regex",
            ))
        ) {
          return null;
        }
        const utf16 = node.lengthUnit === "utf16";
        const lines: string[] = [
          `${indent}if (typeof ${vVar} !== "string") ${this.failStmt('"expected string"', propSegExpr)}`,
        ];
        for (const c of node.checks) {
          switch (c.kind) {
            case "min_length":
              if (utf16 || c.min <= 1) {
                lines.push(
                  `${indent}if (${vVar}.length < ${c.min}) ${this.failStmt(`"string length < ${c.min}"`, propSegExpr)}`,
                );
              } else {
                this.runtimeImports.add("_codePointLength");
                lines.push(
                  `${indent}if (${vVar}.length < ${c.min} || (${vVar}.length < ${c.min * 2} && _codePointLength(${vVar}) < ${c.min})) ${this.failStmt(`"string length < ${c.min}"`, propSegExpr)}`,
                );
              }
              break;
            case "max_length":
              if (utf16) {
                lines.push(
                  `${indent}if (${vVar}.length > ${c.max}) ${this.failStmt(`"string length > ${c.max}"`, propSegExpr)}`,
                );
              } else {
                this.runtimeImports.add("_codePointLength");
                lines.push(
                  `${indent}if (${vVar}.length > ${c.max} && _codePointLength(${vVar}) > ${c.max}) ${this.failStmt(`"string length > ${c.max}"`, propSegExpr)}`,
                );
              }
              break;
            case "length_equals":
              if (utf16) {
                lines.push(
                  `${indent}if (${vVar}.length !== ${c.length}) ${this.failStmt(`"string length !== ${c.length}"`, propSegExpr)}`,
                );
              } else {
                this.runtimeImports.add("_codePointLength");
                lines.push(
                  `${indent}if (${vVar}.length < ${c.length} || ${vVar}.length > ${c.length * 2} || _codePointLength(${vVar}) !== ${c.length}) ${this.failStmt(`"string length !== ${c.length}"`, propSegExpr)}`,
                );
              }
              break;
            case "starts_with":
              lines.push(`${indent}if (!${vVar}.startsWith(${jsString(c.prefix)})) ${this.failStmt('"expected prefix"', propSegExpr)}`);
              break;
            case "ends_with":
              lines.push(`${indent}if (!${vVar}.endsWith(${jsString(c.suffix)})) ${this.failStmt('"expected suffix"', propSegExpr)}`);
              break;
            case "includes": {
              const pos = c.position !== undefined ? `, ${c.position}` : "";
              lines.push(`${indent}if (!${vVar}.includes(${jsString(c.needle)}${pos})) ${this.failStmt('"missing substring"', propSegExpr)}`);
              break;
            }
            case "regex": {
              const reName = this.addRegex(c.pattern);
              if (c.allowEmpty) {
                lines.push(`${indent}if (${vVar} !== "" && !${reName}.test(${vVar})) ${this.failStmt(jsString(`invalid ${c.format}`), propSegExpr)}`);
              } else {
                lines.push(`${indent}if (!${reName}.test(${vVar})) ${this.failStmt(jsString(`invalid ${c.format}`), propSegExpr)}`);
              }
              break;
            }
            case "is_normalized":
              lines.push(`${indent}if (${vVar} !== ${vVar}.${c.op}()) ${this.failStmt(jsString(`string not ${c.op}`), propSegExpr)}`);
              break;
            case "jwt": {
              this.runtimeImports.add("_checkJwt");
              const alg = c.alg !== undefined ? jsString(c.alg) : "undefined";
              lines.push(`${indent}if (!_checkJwt(${vVar}, ${alg})) ${this.failStmt('"invalid jwt"', propSegExpr)}`);
              break;
            }
            case "ipv6":
              this.runtimeImports.add("_checkIPv6");
              lines.push(`${indent}if (!_checkIPv6(${vVar})) ${this.failStmt('"invalid ipv6"', propSegExpr)}`);
              break;
            case "cidrv6":
              this.runtimeImports.add("_checkCIDRv6");
              lines.push(`${indent}if (!_checkCIDRv6(${vVar})) ${this.failStmt('"invalid cidrv6"', propSegExpr)}`);
              break;
            case "base64":
              this.runtimeImports.add("_checkBase64");
              lines.push(`${indent}if (!_checkBase64(${vVar})) ${this.failStmt('"invalid base64"', propSegExpr)}`);
              break;
            case "base64url":
              this.runtimeImports.add("_checkBase64URL");
              lines.push(`${indent}if (!_checkBase64URL(${vVar})) ${this.failStmt('"invalid base64url"', propSegExpr)}`);
              break;
            case "credit_card":
              this.runtimeImports.add("_checkCreditCard");
              lines.push(`${indent}if (!_checkCreditCard(${vVar})) ${this.failStmt('"invalid credit_card"', propSegExpr)}`);
              break;
            case "iban":
              this.runtimeImports.add("_checkIban");
              lines.push(`${indent}if (!_checkIban(${vVar})) ${this.failStmt('"invalid iban"', propSegExpr)}`);
              break;
            case "typia_date_time":
              this.runtimeImports.add("_checkTypiaDateTime");
              lines.push(`${indent}if (!_checkTypiaDateTime(${vVar})) ${this.failStmt('"invalid date-time"', propSegExpr)}`);
              break;
            case "typia_time":
              this.runtimeImports.add("_checkTypiaTime");
              lines.push(`${indent}if (!_checkTypiaTime(${vVar})) ${this.failStmt('"invalid time"', propSegExpr)}`);
              break;
            case "typia_regex":
              this.runtimeImports.add("_checkTypiaRegex");
              lines.push(`${indent}if (!_checkTypiaRegex(${vVar})) ${this.failStmt('"invalid regex"', propSegExpr)}`);
              break;
            case "string_pred":
              lines.push(emitStringPredLine(this.checkHooks, c.pred, vVar, indent, propSegExpr));
              break;
            case "url":
              if (c.preserveRaw) {
                this.runtimeImports.add("_checkUrlRaw");
                lines.push(`${indent}if (!_checkUrlRaw(${vVar})) ${this.failStmt('"invalid url"', propSegExpr)}`);
                break;
              }
              return null;
            case "overwrite":
              return null;
          }
        }
        return lines;
      }

      case "number": {
        if (node.coerce) return null;
        const hasIntFmt = isIntegerNumberFormat(node.checks);
        const lines: string[] = [];
        if (hasIntFmt) {
          lines.push(
            `${indent}if (typeof ${vVar} !== "number") ${this.failStmt('"expected finite number"', propSegExpr)}`,
          );
        } else if (node.allowNaN) {
          lines.push(
            `${indent}if (typeof ${vVar} !== "number") ${this.failStmt('"expected number"', propSegExpr)}`,
          );
        } else if (node.allowInfinity) {
          lines.push(
            `${indent}if (typeof ${vVar} !== "number" || Number.isNaN(${vVar})) ${this.failStmt('"expected number"', propSegExpr)}`,
          );
        } else {
          lines.push(
            `${indent}if (typeof ${vVar} !== "number" || !Number.isFinite(${vVar})) ${this.failStmt('"expected finite number"', propSegExpr)}`,
          );
        }
        for (const c of node.checks) {
          switch (c.kind) {
            case "format":
              switch (c.format) {
                case "integer":
                  lines.push(`${indent}if (!Number.isInteger(${vVar})) ${this.failStmt('"expected integer"', propSegExpr)}`);
                  break;
                case "safeint":
                  lines.push(`${indent}if (!Number.isSafeInteger(${vVar})) ${this.failStmt('"expected safe integer"', propSegExpr)}`);
                  break;
                case "int32":
                  lines.push(`${indent}if (!Number.isInteger(${vVar}) || ${vVar} < -2147483648 || ${vVar} > 2147483647) ${this.failStmt('"expected int32"', propSegExpr)}`);
                  break;
                case "uint32":
                  lines.push(`${indent}if (!Number.isInteger(${vVar}) || ${vVar} < 0 || ${vVar} > 4294967295) ${this.failStmt('"expected uint32"', propSegExpr)}`);
                  break;
                case "float32":
                  lines.push(`${indent}if (${vVar} < -3.4028234663852886e38 || ${vVar} > 3.4028234663852886e38) ${this.failStmt('"expected float32"', propSegExpr)}`);
                  break;
                case "float64":
                  break;
              }
              break;
            case "gt": {
              const cmp = c.inclusive ? ">=" : ">";
              const cond = node.allowNaN
                ? `!(${vVar} ${cmp} ${jsPrimitive(c.value)})`
                : `${vVar} ${c.inclusive ? "<" : "<="} ${jsPrimitive(c.value)}`;
              lines.push(`${indent}if (${cond}) ${this.failStmt(`"expected number ${cmp} ${c.value}"`, propSegExpr)}`);
              break;
            }
            case "lt": {
              const cmp = c.inclusive ? "<=" : "<";
              const cond = node.allowNaN
                ? `!(${vVar} ${cmp} ${jsPrimitive(c.value)})`
                : `${vVar} ${c.inclusive ? ">" : ">="} ${jsPrimitive(c.value)}`;
              lines.push(`${indent}if (${cond}) ${this.failStmt(`"expected number ${cmp} ${c.value}"`, propSegExpr)}`);
              break;
            }
            case "multiple_of":
              if (c.decimal) {
                this.runtimeImports.add("_isDecimalMultipleOf");
                lines.push(`${indent}if (!_isDecimalMultipleOf(${vVar}, ${jsPrimitive(c.value)})) ${this.failStmt(`"expected multiple of ${c.value}"`, propSegExpr)}`);
              } else if (c.exact) {
                lines.push(`${indent}if (${vVar} % ${jsPrimitive(c.value)} !== 0) ${this.failStmt(`"expected multiple of ${c.value}"`, propSegExpr)}`);
              } else if (c.decimalFixed) {
                this.runtimeImports.add("_effectRemainder");
                lines.push(`${indent}if (_effectRemainder(${vVar}, ${jsPrimitive(c.value)}) !== 0) ${this.failStmt(`"expected multiple of ${c.value}"`, propSegExpr)}`);
              } else {
                this.runtimeImports.add("_floatSafeRemainder");
                lines.push(`${indent}if (_floatSafeRemainder(${vVar}, ${jsPrimitive(c.value)}) !== 0) ${this.failStmt(`"expected multiple of ${c.value}"`, propSegExpr)}`);
              }
              break;
          }
        }
        return lines;
      }

      case "boolean":
        if (node.coerce) return null;
        return [`${indent}if (typeof ${vVar} !== "boolean") ${this.failStmt('"expected boolean"', propSegExpr)}`];

      case "null":
        return [`${indent}if (${vVar} !== null) ${this.failStmt('"expected null"', propSegExpr)}`];

      case "not_nullable":
        return [`${indent}if (${vVar} === null || ${vVar} === undefined) ${this.failStmt('"expected non-nullable"', propSegExpr)}`];

      case "literal": {
        if (node.values.length === 0) {
          return [`${indent}${this.failStmt('"empty literal"', propSegExpr)}`];
        }
        if (node.values.length <= 6) {
          const cond = node.values
            .map((val) =>
              typeof val === "number" && Number.isNaN(val)
                ? `!(typeof ${vVar} === "number" && Number.isNaN(${vVar}))`
                : `${vVar} !== ${jsPrimitive(val)}`,
            )
            .join(" && ");
          return [`${indent}if (${cond}) ${this.failStmt('"invalid literal"', propSegExpr)}`];
        }
        const setName = this.addValueSet(node.values);
        return [`${indent}if (!${setName}.has(${vVar})) ${this.failStmt('"invalid literal"', propSegExpr)}`];
      }

      case "enum": {
        if (node.values.length === 0) {
          return [`${indent}${this.failStmt('"empty enum"', propSegExpr)}`];
        }
        if (this.inline === "leaf" && node.values.length > 2) return null;
        if (node.values.length <= 6) {
          const cond = node.values.map((val) => `${vVar} !== ${jsPrimitive(val)}`).join(" && ");
          return [`${indent}if (${cond}) ${this.failStmt('"invalid enum value"', propSegExpr)}`];
        }
        const setName = this.addValueSet(node.values);
        return [`${indent}if (!${setName}.has(${vVar})) ${this.failStmt('"invalid enum value"', propSegExpr)}`];
      }

      default:
        return null;
    }
  }

  private readonly checkHooks: CheckEmitHooks = {
    useRuntime: (name) => {
      this.runtimeImports.add(name);
    },
    addRegex: (spec) => this.addRegex(spec),
    failStmt: (msgExpr, propSegExpr) => this.failStmt(msgExpr, propSegExpr),
  };

  private emitObjectBody(
    node: Extract<IRNode, { kind: "object" }>,
    mut: boolean,
    suppressStrict: boolean,
  ): string[] {
    const effectiveMode =
      suppressStrict && node.mode.kind === "strict" ? ({ kind: "strip" } as const) : node.mode;
    if (node.preserveObjectIdentity) {
      return emitIdentityPreservingObjectBody(
        {
          ir: this.ir,
          callFn: (id) => this.callFn(id),
          addKeySet: (keys) => this.addKeySet(keys),
          useProp: () => this.useProp(),
          useArkClone: () => {
            this.runtimeImports.add("_arkClone");
          },
          tryEmitInlineLeaf: (id, valExpr, indent, propSeg) =>
            this.tryEmitInlineLeaf(id, valExpr, indent, propSeg),
        },
        node,
        mut,
        suppressStrict,
      );
    }
    if (node.yupObject !== undefined) {
      return emitYupObjectBody(node, effectiveMode, {
        ir: this.ir,
        callFn: (id) => this.callFn(id),
        addKeySet: (keys) => this.addKeySet(keys),
        useProp: () => this.useProp(),
        useRuntime: (name) => {
          this.runtimeImports.add(name);
        },
        tryEmitInlineLeaf: (id, vVar, indent, propSegExpr) =>
          this.tryEmitInlineLeaf(id, vVar, indent, propSegExpr),
      });
    }

    return emitStandardObjectBody(
      {
        ir: this.ir,
        isSizeMode: this.inline === "none",
        callFn: (id) => this.callFn(id),
        compactValidatorExpr: (id) => this.compactValidatorExpr(id),
        addKeySet: (keys) => this.addKeySet(keys),
        addStrictFields: (entriesCode) => this.addStrictFields(entriesCode),
        emitConstExpr: (expr) => this.emitConstExpr(expr),
        useProp: () => this.useProp(),
        useRuntime: (name) => {
          this.runtimeImports.add(name);
        },
        tryEmitInlineLeaf: (id, vVar, indent, propSegExpr) =>
          this.tryEmitInlineLeaf(id, vVar, indent, propSegExpr),
      },
      node,
      mut,
      effectiveMode,
    );
  }

  private emitNodeFn(id: NodeId, node: IRNode, nonStrict = false): string {
    const fnName = nonStrict ? `pn_${id}` : `p_${id}`;
    const mut = this.ir.mutates[id] === true;
    const lines: string[] = [`function ${fnName}(v) {`];

    switch (node.kind) {
      case "string":
        if (node.coerce) {
          if (node.coerceMode === "yup") {
            this.runtimeImports.add("_yupCoerceString");
            lines.push(`  v = _yupCoerceString(v);`);
          } else {
            lines.push(`  try { v = String(v); } catch { return _fail("expected string"); }`);
          }
        }
        lines.push(`  if (typeof v !== "string") return _fail("expected string");`);
        lines.push(...emitStringChecks(this.checkHooks, node.checks, node.lengthUnit === "utf16"));
        lines.push(`  return v;`);
        break;

      case "number":
        if (node.coerce) {
          if (node.coerceMode === "yup") {
            this.runtimeImports.add("_yupCoerceNumber");
            lines.push(`  v = _yupCoerceNumber(v);`);
          } else {
            lines.push(`  try { v = Number(v); } catch { return _fail("expected number"); }`);
          }
        }
        if (isIntegerNumberFormat(node.checks)) {
          lines.push(`  if (typeof v !== "number") return _fail("expected finite number");`);
        } else if (node.allowNaN) {
          lines.push(`  if (typeof v !== "number") return _fail("expected number");`);
        } else if (node.allowInfinity) {
          lines.push(`  if (typeof v !== "number" || Number.isNaN(v)) return _fail("expected number");`);
        } else {
          lines.push(`  if (typeof v !== "number" || !Number.isFinite(v)) return _fail("expected finite number");`);
        }
        lines.push(...emitNumberChecks(this.checkHooks, node.checks, node.allowNaN === true));
        lines.push(`  return v;`);
        break;

      case "bigint":
        if (node.coerce) {
          lines.push(`  try { v = BigInt(v); } catch { return _fail("expected bigint"); }`);
        }
        lines.push(`  if (typeof v !== "bigint") return _fail("expected bigint");`);
        lines.push(...emitBigIntChecks(node.checks));
        lines.push(`  return v;`);
        break;

      case "boolean":
        if (node.coerce) {
          if (node.coerceMode === "yup") {
            this.runtimeImports.add("_yupCoerceBoolean");
            lines.push(`  v = _yupCoerceBoolean(v);`);
          } else {
            lines.push(`  v = Boolean(v);`);
          }
        }
        lines.push(`  if (typeof v !== "boolean") return _fail("expected boolean");`);
        lines.push(`  return v;`);
        break;

      case "date":
        if (node.coerce) {
          if (node.coerceMode === "yup") {
            this.runtimeImports.add("_yupCoerceDate");
            lines.push(`  v = _yupCoerceDate(v);`);
          } else {
            lines.push(`  try { v = new Date(v); } catch { return _fail("expected date"); }`);
          }
        }
        if (node.allowInvalid) {
          lines.push(`  if (!(v instanceof Date)) return _fail("expected Date");`);
        } else {
          lines.push(`  if (!(v instanceof Date) || Number.isNaN(v.getTime())) return _fail("expected valid Date");`);
        }
        lines.push(...emitDateChecks(node.checks, node.allowInvalid === true));
        lines.push(`  return v;`);
        break;

      case "null":
        lines.push(`  if (v !== null) return _fail("expected null");`);
        lines.push(`  return null;`);
        break;

      case "undefined":
        lines.push(`  if (v !== undefined) return _fail("expected undefined");`);
        lines.push(`  return undefined;`);
        break;

      case "void":
        lines.push(`  if (v !== undefined) return _fail("expected void");`);
        lines.push(`  return undefined;`);
        break;

      case "nan":
        lines.push(`  if (typeof v !== "number" || !Number.isNaN(v)) return _fail("expected NaN");`);
        lines.push(`  return v;`);
        break;

      case "any":
      case "unknown":
        lines.push(`  return v;`);
        break;

      case "never":
        lines.push(`  return _fail("expected never");`);
        break;

      case "function":
        lines.push(`  if (typeof v !== "function") return _fail("expected function");`);
        lines.push(`  return v;`);
        break;

      case "literal": {
        if (node.values.length === 0) {
          lines.push(`  return _fail("empty literal");`);
        } else if (node.values.length <= 6) {
          const cond = node.values
            .map((val) =>
              typeof val === "number" && Number.isNaN(val)
                ? `!(typeof v === "number" && Number.isNaN(v))`
                : `v !== ${jsPrimitive(val)}`,
            )
            .join(" && ");
          lines.push(`  if (${cond}) return _fail("invalid literal");`);
          lines.push(`  return v;`);
        } else {
          const setName = this.addValueSet(node.values);
          lines.push(`  if (!${setName}.has(v)) return _fail("invalid literal");`);
          lines.push(`  return v;`);
        }
        break;
      }

      case "enum": {
        if (node.values.length === 0) {
          lines.push(`  return _fail("empty enum");`);
        } else if (node.values.length <= 6) {
          const cond = node.values.map((val) => `v !== ${jsPrimitive(val)}`).join(" && ");
          lines.push(`  if (${cond}) return _fail("invalid enum value");`);
          lines.push(`  return v;`);
        } else {
          const setName = this.addValueSet(node.values);
          lines.push(`  if (!${setName}.has(v)) return _fail("invalid enum value");`);
          lines.push(`  return v;`);
        }
        break;
      }

      case "object": {
        lines.push(...this.emitObjectBody(node, mut, nonStrict));
        break;
      }

      case "array": {
        this.useProp();
        lines.push(`  if (!Array.isArray(v)) return _fail("expected array");`);
        lines.push(...emitLengthChecks(node.checks));
        if (node.preserveHoles) {
          lines.push(`  let _out = v;`);
          lines.push(`  for (let _i = 0, _len = v.length; _i < _len; _i++) {`);
          lines.push(`    const _el = v[_i];`);
          lines.push(`    const _r = ${this.callFn(node.element)}(_el);`);
          lines.push(`    if (_r === _ERR) return _prop("[" + _i + "]");`);
          lines.push(`    if (!Object.is(_r, _el)) { if (_out === v) _out = v.slice(); _out[_i] = _r; }`);
          lines.push(`  }`);
          lines.push(`  return _out;`);
        } else if (node.preserveSparseHoles !== undefined) {
          const elNode = this.ir.nodes[node.element];
          if (elNode?.kind === "unknown") {
            lines.push(`  return v;`);
            break;
          }
          lines.push(`  let _out = null;`);
          lines.push(`  for (let _i = 0, _len = v.length; _i < _len; _i++) {`);
          if (node.preserveSparseHoles === "skip") {
            lines.push(`    if (!Object.hasOwn(v, _i)) continue;`);
          } else {
            lines.push(`    if (!Object.hasOwn(v, _i)) { _fail("missing array item"); return _prop("[" + _i + "]"); }`);
          }
          lines.push(`    const _el = v[_i];`);
          lines.push(`    const _r = ${this.callFn(node.element)}(_el);`);
          lines.push(`    if (_r === _ERR) return _prop("[" + _i + "]");`);
          lines.push(`    if (_out !== null) { _out[_i] = _r; } else if (_r !== _el) {`);
          lines.push(`      _out = new Array(_len);`);
          lines.push(`      for (let _j = 0; _j < _i; _j++) { if (Object.hasOwn(v, _j)) _out[_j] = v[_j]; }`);
          lines.push(`      _out[_i] = _r;`);
          lines.push(`    }`);
          lines.push(`  }`);
          lines.push(`  return _out ?? v;`);
        } else if (mut) {
          lines.push(`  const _len = v.length;`);
          lines.push(`  const _out = new Array(_len);`);
          lines.push(`  for (let _i = 0; _i < _len; _i++) {`);
          lines.push(`    const _r = ${this.callFn(node.element)}(v[_i]);`);
          lines.push(`    if (_r === _ERR) return _prop("[" + _i + "]");`);
          lines.push(`    _out[_i] = _r;`);
          lines.push(`  }`);
          lines.push(`  return _out;`);
        } else {
          const checkHoles = !node.preserveRef && mayAcceptUndefined(this.ir.nodes, node.element);
          const inlineEl = this.tryEmitInlineLeaf(node.element, "_el", "    ", '"[" + _i + "]"');
          if (inlineEl) {
            if (checkHoles) lines.push(`  let _hole = false;`);
            lines.push(`  for (let _i = 0, _len = v.length; _i < _len; _i++) {`);
            if (checkHoles) lines.push(`    if (!Object.hasOwn(v, _i)) _hole = true;`);
            lines.push(`    const _el = v[_i];`);
            lines.push(...inlineEl);
            lines.push(`  }`);
            if (checkHoles) {
              lines.push(`  if (_hole) { const _d = new Array(v.length); for (let _i = 0; _i < v.length; _i++) _d[_i] = v[_i]; return _d; }`);
            }
            lines.push(`  return v;`);
          } else {
            lines.push(`  let _out = null;`);
            lines.push(`  for (let _i = 0, _len = v.length; _i < _len; _i++) {`);
            lines.push(`    const _el = v[_i];`);
            lines.push(`    const _r = ${this.callFn(node.element)}(_el);`);
            lines.push(`    if (_r === _ERR) return _prop("[" + _i + "]");`);
            const cowCond = checkHoles ? `_r !== _el || !Object.hasOwn(v, _i)` : `_r !== _el`;
            lines.push(`    if (_out !== null) { _out[_i] = _r; } else if (${cowCond}) {`);
            lines.push(`      _out = new Array(_len);`);
            lines.push(`      for (let _j = 0; _j < _i; _j++) _out[_j] = v[_j];`);
            lines.push(`      _out[_i] = _r;`);
            lines.push(`    }`);
            lines.push(`  }`);
            lines.push(`  return _out ?? v;`);
          }
        }
        break;
      }

      case "tuple": {
        if (node.items.length > 0 || node.rest !== null) this.useProp();
        lines.push(`  if (!Array.isArray(v)) return _fail("expected tuple");`);
        if (node.checks && node.checks.length > 0) {
          lines.push(...emitLengthChecks(node.checks));
        }

        if (node.preserveRef && !mut) {
          let reqCount = node.items.length;
          for (let i = node.items.length - 1; i >= 0; i--) {
            const itemId = node.items[i];
            if (itemId !== undefined && this.ir.optin[itemId] !== undefined) reqCount = i;
            else break;
          }
          if (node.rest === null) {
            if (reqCount === node.items.length) {
              lines.push(`  if (v.length !== ${node.items.length}) return _fail("expected tuple of length ${node.items.length}");`);
            } else {
              lines.push(`  if (v.length < ${reqCount} || v.length > ${node.items.length}) return _fail("invalid tuple length");`);
            }
          } else if (reqCount > 0) {
            lines.push(`  if (v.length < ${reqCount}) return _fail("expected tuple of length >= ${reqCount}");`);
          }
          for (let i = 0; i < node.items.length; i++) {
            const itemId = node.items[i];
            if (itemId === undefined) continue;
            if (i < reqCount) {
              lines.push(`  if (${this.callFn(itemId)}(v[${i}]) === _ERR) return _prop("[${i}]");`);
            } else {
              lines.push(`  if (${i} < v.length && ${this.callFn(itemId)}(v[${i}]) === _ERR) return _prop("[${i}]");`);
            }
          }
          if (node.rest !== null) {
            lines.push(`  for (let _i = ${node.items.length}; _i < v.length; _i++) { if (${this.callFn(node.rest)}(v[_i]) === _ERR) return _prop("[" + _i + "]"); }`);
          }
          lines.push(`  return v;`);
          break;
        }

        if (node.stripExtra) {
          // Exact Valibot v.tuple() / v.tupleWithRest() semantics:
          // Always validates 0..items.length-1 (passing undefined if missing), never truncates,
          // and strips extra elements beyond items.length when rest === null.
          lines.push(
            node.rest !== null
              ? `  const _out = new Array(v.length > ${node.items.length} ? v.length : ${node.items.length});`
              : `  const _out = new Array(${node.items.length});`,
          );
          for (let i = 0; i < node.items.length; i++) {
            const itemId = node.items[i];
            if (itemId === undefined) continue;
            lines.push(`  { const _r = ${this.callFn(itemId)}(v[${i}]); if (_r === _ERR) return _prop("[${i}]"); _out[${i}] = _r; }`);
          }
          if (node.rest !== null) {
            lines.push(`  for (let _i = ${node.items.length}; _i < v.length; _i++) {`);
            lines.push(`    const _r = ${this.callFn(node.rest)}(v[_i]);`);
            lines.push(`    if (_r === _ERR) return _prop("[" + _i + "]");`);
            lines.push(`    _out[_i] = _r;`);
            lines.push(`  }`);
          }
          lines.push(`  return _out;`);
          break;
        }

        let optinStart = node.items.length;
        if (!node.exactLength) {
          for (let i = node.items.length - 1; i >= 0; i--) {
            const itemId = node.items[i];
            const isOpt = node.explicitOptionalOnly
              ? itemId !== undefined && this.ir.nodes[itemId]?.kind === "optional"
              : itemId !== undefined && this.ir.optin[itemId] !== undefined;
            if (isOpt) {
              optinStart = i;
            } else {
              break;
            }
          }
        }
        let optoutStart = node.items.length;
        if (!node.exactLength) {
          for (let i = node.items.length - 1; i >= 0; i--) {
            const itemId = node.items[i];
            const isOpt = node.explicitOptionalOnly
              ? itemId !== undefined && this.ir.nodes[itemId]?.kind === "optional"
              : itemId !== undefined && this.ir.optout[itemId] === "optional";
            if (isOpt) {
              optoutStart = i;
            } else {
              break;
            }
          }
        }

        const restCanShorten =
          !node.explicitOptionalOnly &&
          !node.preserveHoles &&
          node.rest !== null &&
          node.items.some((itemId) => mayAcceptUndefined(this.ir.nodes, itemId));

        if (node.rest === null) {
          if (optinStart === node.items.length) {
            lines.push(`  if (v.length !== ${node.items.length}) return _fail("expected tuple of length ${node.items.length}");`);
          } else {
            lines.push(`  if (v.length < ${optinStart} || v.length > ${node.items.length}) return _fail("invalid tuple length");`);
          }
        } else if (!restCanShorten && optinStart > 0) {
          lines.push(`  if (v.length < ${optinStart}) return _fail("expected tuple of length >= ${optinStart}");`);
        }

        if (node.preserveHoles) {
          lines.push(`  let _out = v;`);
          for (let i = 0; i < node.items.length; i++) {
            const itemId = node.items[i];
            if (itemId === undefined) continue;
            if (i >= optinStart) {
              lines.push(`  if (${i} < v.length) {`);
              lines.push(`    const _el = v[${i}];`);
              lines.push(`    const _r = ${this.callFn(itemId)}(_el);`);
              lines.push(`    if (_r === _ERR) return _prop("[${i}]");`);
              lines.push(`    if (!Object.is(_r, _el)) { if (_out === v) _out = v.slice(); _out[${i}] = _r; }`);
              lines.push(`  }`);
            } else {
              lines.push(`  {`);
              lines.push(`    const _el = v[${i}];`);
              lines.push(`    const _r = ${this.callFn(itemId)}(_el);`);
              lines.push(`    if (_r === _ERR) return _prop("[${i}]");`);
              lines.push(`    if (!Object.is(_r, _el)) { if (_out === v) _out = v.slice(); _out[${i}] = _r; }`);
              lines.push(`  }`);
            }
          }
          if (node.rest !== null) {
            lines.push(`  for (let _i = ${node.items.length}; _i < v.length; _i++) {`);
            lines.push(`    const _el = v[_i];`);
            lines.push(`    const _r = ${this.callFn(node.rest)}(_el);`);
            lines.push(`    if (_r === _ERR) return _prop("[" + _i + "]");`);
            lines.push(`    if (!Object.is(_r, _el)) { if (_out === v) _out = v.slice(); _out[_i] = _r; }`);
            lines.push(`  }`);
          }
          lines.push(`  return _out;`);
        } else if (optinStart < node.items.length || restCanShorten) {
          // Exact Zod v4 handleTupleResults semantics (trailing optional/defaulted items, or rest tuple with undefined-accepting prefix items)
          lines.push(`  const _out = [];`);
          lines.push(`  let _trunc = false;`);
          for (let i = 0; i < node.items.length; i++) {
            const itemId = node.items[i];
            if (itemId === undefined) continue;
            const itemOptIn = this.ir.optin[itemId];
            lines.push(`  if (!_trunc) {`);
            lines.push(`    const _pres = ${i} < v.length;`);
            if (i >= optoutStart && itemOptIn === "optional") {
              lines.push(`    if (!_pres) { _trunc = true; } else {`);
              lines.push(`      const _r = ${this.callFn(itemId)}(v[${i}]);`);
              lines.push(`      if (_r === _ERR) return _prop("[${i}]");`);
              lines.push(`      _out[${i}] = _r;`);
              lines.push(`    }`);
            } else if (i >= optoutStart) {
              lines.push(`    const _r = ${this.callFn(itemId)}(_pres ? v[${i}] : undefined);`);
              lines.push(`    if (_r === _ERR) { if (!_pres) { _trunc = true; } else return _prop("[${i}]"); }`);
              lines.push(`    else { _out[${i}] = _r; }`);
            } else {
              lines.push(`    const _r = ${this.callFn(itemId)}(_pres ? v[${i}] : undefined);`);
              lines.push(`    if (_r === _ERR) return _prop("[${i}]");`);
              lines.push(`    _out[${i}] = _r;`);
            }
            lines.push(`  }`);
          }
          if (node.rest !== null) {
            lines.push(`  for (let _i = ${node.items.length}; _i < v.length; _i++) {`);
            lines.push(`    const _r = ${this.callFn(node.rest)}(v[_i]);`);
            lines.push(`    if (_r === _ERR) return _prop("[" + _i + "]");`);
            lines.push(`    _out[_i] = _r;`);
            lines.push(`  }`);
          }
          for (let i = node.items.length - 1; i >= optoutStart; i--) {
            lines.push(`  if (_out.length === ${i + 1} && ${i} >= v.length && _out[${i}] === undefined) _out.length = ${i};`);
          }
          lines.push(`  return _out;`);
        } else if (mut) {
          lines.push(`  const _out = new Array(v.length);`);
          if (node.exactLength) lines.push(`  let _ch = false;`);
          for (let i = 0; i < node.items.length; i++) {
            const itemId = node.items[i];
            if (itemId === undefined) continue;
            if (node.exactLength) {
              lines.push(`  { const _iv = v[${i}]; const _r = ${this.callFn(itemId)}(_iv); if (_r === _ERR) return _prop("[${i}]"); _out[${i}] = _r; if (_r !== _iv) _ch = true; }`);
            } else {
              lines.push(`  { const _r = ${this.callFn(itemId)}(v[${i}]); if (_r === _ERR) return _prop("[${i}]"); _out[${i}] = _r; }`);
            }
          }
          if (node.rest !== null) {
            lines.push(`  for (let _i = ${node.items.length}; _i < v.length; _i++) {`);
            lines.push(`    const _r = ${this.callFn(node.rest)}(v[_i]);`);
            lines.push(`    if (_r === _ERR) return _prop("[" + _i + "]");`);
            lines.push(`    _out[_i] = _r;`);
            lines.push(`  }`);
          }
          lines.push(node.exactLength ? `  return _ch ? _out : v;` : `  return _out;`);
        } else {
          const checkHoles =
            !node.exactLength &&
            (node.items.some((itemId) => mayAcceptUndefined(this.ir.nodes, itemId)) ||
              (node.rest !== null && mayAcceptUndefined(this.ir.nodes, node.rest)));
          lines.push(`  let _out = null;`);
          for (let i = 0; i < node.items.length; i++) {
            const itemId = node.items[i];
            if (itemId === undefined) continue;
            const tVar = `_t${i}`;
            const inlineItem = this.tryEmitInlineLeaf(itemId, tVar, "  ", `"[${i}]"`);
            if (inlineItem) {
              lines.push(`  const ${tVar} = v[${i}];`);
              lines.push(...inlineItem);
              if (checkHoles) {
                lines.push(`  if (_out !== null) _out[${i}] = ${tVar}; else if (!Object.hasOwn(v, ${i})) { _out = new Array(v.length); for (let _j = 0; _j < ${i}; _j++) _out[_j] = v[_j]; _out[${i}] = ${tVar}; }`);
              } else {
                lines.push(`  if (_out !== null) _out[${i}] = ${tVar};`);
              }
            } else {
              lines.push(`  { const _el = v[${i}]; const _r = ${this.callFn(itemId)}(_el); if (_r === _ERR) return _prop("[${i}]");`);
              const cowCond = checkHoles ? `_r !== _el || !Object.hasOwn(v, ${i})` : `_r !== _el`;
              lines.push(`    if (_out !== null) { _out[${i}] = _r; } else if (${cowCond}) { _out = new Array(v.length); for (let _j = 0; _j < ${i}; _j++) _out[_j] = v[_j]; _out[${i}] = _r; } }`);
            }
          }
          if (node.rest !== null) {
            lines.push(`  for (let _i = ${node.items.length}; _i < v.length; _i++) {`);
            lines.push(`    const _el = v[_i];`);
            lines.push(`    const _r = ${this.callFn(node.rest)}(_el);`);
            lines.push(`    if (_r === _ERR) return _prop("[" + _i + "]");`);
            const cowCond = checkHoles ? `_r !== _el || !Object.hasOwn(v, _i)` : `_r !== _el`;
            lines.push(`    if (_out !== null) { _out[_i] = _r; } else if (${cowCond}) { _out = new Array(v.length); for (let _j = 0; _j < _i; _j++) _out[_j] = v[_j]; _out[_i] = _r; }`);
            lines.push(`  }`);
          }
          lines.push(`  return _out ?? v;`);
        }
        break;
      }

      case "record": {
        this.useProp();
        if (node.validateAllOwnKeys && !mut) {
          lines.push(`  if (typeof v !== "object" || v === null || Array.isArray(v)) return _fail("expected record object");`);
          const keyNode = this.ir.nodes[node.key];
          const isNumKey = keyNode?.kind === "number";
          if (isNumKey) this.usesNumKeyRegex = true;
          lines.push(`  for (const _k of Object.keys(v)) {`);
          if (isNumKey) {
            lines.push(`    if (!_NUM_KEY_RE.test(_k) || ${this.callFn(node.key)}(Number(_k)) === _ERR) return _prop("." + _k);`);
          } else if (keyNode?.kind !== "string" || keyNode.checks.length > 0) {
            lines.push(`    if (${this.callFn(node.key)}(_k) === _ERR) return _prop("." + _k);`);
          }
          lines.push(`    if (${this.callFn(node.value)}(v[_k]) === _ERR) return _prop("." + _k);`);
          lines.push(`  }`);
          lines.push(`  return v;`);
          break;
        }
        if (node.looseObjectGuard) {
          lines.push(`  if (typeof v !== "object" || v === null || Array.isArray(v)) return _fail("expected record object");`);
        } else if (node.skipProtoKeys) {
          lines.push(`  if (typeof v !== "object" || v === null) return _fail("expected record object");`);
        } else {
          this.runtimeImports.add("_isPlainObject");
          lines.push(`  if (!_isPlainObject(v)) return _fail("expected plain record object");`);
        }

        if (node.requiredKeys !== null && !node.partial) {
          const strKeys = node.requiredKeys.map((k) => String(k));
          const ks = this.addKeySet(strKeys);
          const activeKeys = node.requiredKeys.filter((k) => String(k) !== "__proto__");
          const hasProtoKey = activeKeys.length !== node.requiredKeys.length;

          const uniqueActiveKeys: Array<string | number> = [];
          const seenActiveKeys = new Set<string>();
          for (const rk of activeKeys) {
            const sk = String(rk);
            if (!seenActiveKeys.has(sk)) {
              seenActiveKeys.add(sk);
              uniqueActiveKeys.push(rk);
            }
          }

          if (!mut && !nonStrict && !hasProtoKey) {
            lines.push(`  const _pr = Object.getPrototypeOf(v);`);
            lines.push(`  if ((_pr === Object.prototype || _pr === null) && !Object.hasOwn(v, "__proto__") && Object.keys(v).length === ${uniqueActiveKeys.length}) {`);
            lines.push(`    let _allOwn = true;`);
            for (const rk of uniqueActiveKeys) {
              const sk = String(rk);
              lines.push(`    if (!Object.prototype.propertyIsEnumerable.call(v, ${jsString(sk)})) _allOwn = false;`);
            }
            lines.push(`    if (_allOwn) {`);
            lines.push(`      let _o = null;`);
            for (let ki = 0; ki < activeKeys.length; ki++) {
              const rk = activeKeys[ki];
              if (rk === undefined) continue;
              const sk = String(rk);
              lines.push(`      if (${this.callFn(node.key)}(${jsPrimitive(rk)}) === _ERR) return _prop(${jsString(`.${sk}`)});`);
              lines.push(`      { const _iv = ${jsPropAccess("v", sk)}; const _vr = ${this.callFn(node.value)}(_iv); if (_vr === _ERR) return _prop(${jsString(`.${sk}`)});`);
              lines.push(`        if (_o !== null) { ${jsPropAssign("_o", sk, "_vr")} } else if (_vr !== _iv) { _o = {};`);
              for (let prev = 0; prev < ki; prev++) {
                const prk = activeKeys[prev];
                if (prk === undefined) continue;
                const psk = String(prk);
                lines.push(`          ${jsPropAssign("_o", psk, jsPropAccess("v", psk))}`);
              }
              lines.push(`          ${jsPropAssign("_o", sk, "_vr")} } }`);
            }
            lines.push(`      return _o ?? v;`);
            lines.push(`    }`);
            lines.push(`  }`);
          }

          lines.push(`  const _o = {};`);
          for (const rk of activeKeys) {
            const sk = String(rk);
            lines.push(`  {`);
            lines.push(`    const _kr = ${this.callFn(node.key)}(${jsPrimitive(rk)});`);
            lines.push(`    if (_kr === _ERR) return _prop(${jsString(`.${sk}`)});`);
            lines.push(`    const _ok = String(_kr);`);
            lines.push(`    if (_ok !== "__proto__") {`);
            lines.push(`      const _vr = ${this.callFn(node.value)}(${jsPropAccess("v", sk)});`);
            lines.push(`      if (_vr === _ERR) return _prop(${jsString(`.${sk}`)});`);
            lines.push(`      _o[_ok] = _vr;`);
            lines.push(`    }`);
            lines.push(`  }`);
          }
          if (!nonStrict) {
            lines.push(`  for (const _k in v) {`);
            lines.push(`    if (!${ks}.has(_k)) return _fail("unrecognized record key");`);
            lines.push(`  }`);
          }
          lines.push(`  return _o;`);
        } else {
          const allowNumKeyCoerce = !node.skipProtoKeys && !node.looseObjectGuard;
          if (allowNumKeyCoerce) this.usesNumKeyRegex = true;
          const skipBadKey = nonStrict || node.skipInvalidKeys === true;
          const preserveBadKey = !nonStrict && node.preserveInvalidKeys === true;
          const validateProto = node.validateProtoKey === true;
          const isBlocked = (kVar: string): string =>
            node.skipProtoKeys
              ? `${kVar} === "__proto__" || ${kVar} === "constructor" || ${kVar} === "prototype"`
              : `${kVar} === "__proto__"`;
          if (mut || nonStrict) {
            lines.push(`  const _o = {};`);
            if (validateProto && !skipBadKey) {
              lines.push(`  for (const _k of Object.getOwnPropertyNames(v)) {`);
              lines.push(`    if (Object.prototype.propertyIsEnumerable.call(v, _k)) continue;`);
              lines.push(`    if (${this.callFn(node.key)}(_k) === _ERR) {`);
              if (preserveBadKey) {
                lines.push(`      if (_k !== "__proto__") _o[_k] = v[_k];`);
              } else {
                lines.push(`      return _prop("." + _k);`);
              }
              lines.push(`    }`);
              lines.push(`  }`);
            }
            lines.push(`  for (const _k of Object.keys(v)) {`);
            if (!validateProto) {
              lines.push(`    if (${isBlocked("_k")}) continue;`);
            }
            lines.push(`    let _kr = ${this.callFn(node.key)}(_k);`);
            if (allowNumKeyCoerce) {
              lines.push(`    if (_kr === _ERR && _NUM_KEY_RE.test(_k)) _kr = ${this.callFn(node.key)}(Number(_k));`);
            }
            if (preserveBadKey) {
              lines.push(`    if (_kr === _ERR) { if (_k !== "__proto__") _o[_k] = v[_k]; continue; }`);
            } else {
              lines.push(
                skipBadKey
                  ? `    if (_kr === _ERR) continue;`
                  : `    if (_kr === _ERR) return _prop("." + _k);`,
              );
            }
            lines.push(`    const _ok = String(_kr);`);
            if (!node.skipProtoKeys && !validateProto) {
              lines.push(`    if (${isBlocked("_ok")}) continue;`);
            }
            lines.push(`    const _vr = ${this.callFn(node.value)}(v[_k]);`);
            lines.push(`    if (_vr === _ERR) return _prop("." + _k);`);
            lines.push(`    ${jsDynamicPropAssign("_o", "_ok", "_vr")}`);
            lines.push(`  }`);
            lines.push(`  return _o;`);
          } else {
            if (validateProto && !skipBadKey) {
              lines.push(`  for (const _k of Object.getOwnPropertyNames(v)) {`);
              lines.push(`    if (Object.prototype.propertyIsEnumerable.call(v, _k)) continue;`);
              lines.push(`    if (${this.callFn(node.key)}(_k) === _ERR) return _prop("." + _k);`);
              lines.push(`  }`);
            }
            lines.push(`  let _skip = false;`);
            lines.push(`  let _cm = null;`);
            lines.push(`  for (const _k of Object.keys(v)) {`);
            if (!validateProto) {
              lines.push(`    if (${isBlocked("_k")}) { _skip = true; continue; }`);
            }
            lines.push(`    let _kr = ${this.callFn(node.key)}(_k);`);
            if (allowNumKeyCoerce) {
              lines.push(`    if (_kr === _ERR && _NUM_KEY_RE.test(_k)) _kr = ${this.callFn(node.key)}(Number(_k));`);
            }
            lines.push(`    if (_kr === _ERR) return _prop("." + _k);`);
            lines.push(`    const _ok = String(_kr);`);
            if (!node.skipProtoKeys && !validateProto) {
              lines.push(`    if (${isBlocked("_ok")}) { _skip = true; continue; }`);
            }
            lines.push(`    const _iv = v[_k];`);
            lines.push(`    const _vr = ${this.callFn(node.value)}(_iv);`);
            lines.push(`    if (_vr === _ERR) return _prop("." + _k);`);
            lines.push(`    if (_ok === "__proto__") { _skip = true; continue; }`);
            lines.push(`    if (_vr !== _iv) { if (_cm === null) _cm = new Map(); _cm.set(_k, _vr); }`);
            lines.push(`  }`);
            lines.push(`  const _pr = Object.getPrototypeOf(v);`);
            lines.push(`  if (!_skip && _cm === null && (_pr === Object.prototype || _pr === null)) return v;`);
            lines.push(`  const _o = {};`);
            lines.push(`  for (const _k of Object.keys(v)) {`);
            lines.push(`    if (!(${isBlocked("_k")})) _o[_k] = _cm !== null && _cm.has(_k) ? _cm.get(_k) : v[_k];`);
            lines.push(`  }`);
            lines.push(`  return _o;`);
          }
        }
        break;
      }

      case "set": {
        this.useProp();
        lines.push(`  if (!(v instanceof Set)) return _fail("expected Set");`);
        if (mut) {
          // Match Zod v4 capSize: enforce leading upper-bound size caps on input before mapping
          // unless checkSizeAfterTransform is set (Valibot), then enforce all size checks on _out.
          if (!node.checkSizeAfterTransform) {
            lines.push(
              ...emitSizeChecks(
                node.checks.filter((c) => c.kind === "max_size" || c.kind === "size_equals"),
                "set",
                "v",
              ),
            );
          }
          lines.push(`  const _out = new Set();`);
          lines.push(`  let _i = 0;`);
          lines.push(`  for (const _item of v) {`);
          lines.push(`    const _r = ${this.callFn(node.value)}(_item);`);
          lines.push(`    if (_r === _ERR) return _prop("[" + _i + "]");`);
          lines.push(`    _out.add(_r);`);
          lines.push(`    _i++;`);
          lines.push(`  }`);
          lines.push(...emitSizeChecks(node.checks, "set", "_out"));
          lines.push(`  return _out;`);
        } else {
          lines.push(...emitSizeChecks(node.checks, "set", "v"));
          lines.push(`  let _out = null;`);
          lines.push(`  let _i = 0;`);
          lines.push(`  for (const _item of v) {`);
          lines.push(`    const _r = ${this.callFn(node.value)}(_item);`);
          lines.push(`    if (_r === _ERR) return _prop("[" + _i + "]");`);
          lines.push(`    if (_out !== null) { _out.add(_r); } else if (_r !== _item) {`);
          lines.push(`      _out = new Set(); let _j = 0;`);
          lines.push(`      for (const _prev of v) { if (_j++ >= _i) break; _out.add(_prev); }`);
          lines.push(`      _out.add(_r);`);
          lines.push(`    }`);
          lines.push(`    _i++;`);
          lines.push(`  }`);
          lines.push(`  return _out ?? v;`);
        }
        break;
      }

      case "map": {
        this.useProp();
        lines.push(`  if (!(v instanceof Map)) return _fail("expected Map");`);
        if (mut) {
          if (!node.checkSizeAfterTransform) {
            lines.push(
              ...emitSizeChecks(
                node.checks.filter((c) => c.kind === "max_size" || c.kind === "size_equals"),
                "map",
                "v",
              ),
            );
          }
          lines.push(`  const _out = new Map();`);
          lines.push(`  for (const [_mk, _mv] of v) {`);
          lines.push(`    const _kr = ${this.callFn(node.key)}(_mk);`);
          lines.push(`    if (_kr === _ERR) return _prop(".<key>");`);
          lines.push(`    const _vr = ${this.callFn(node.value)}(_mv);`);
          lines.push(`    if (_vr === _ERR) return _prop("[" + String(_mk) + "]");`);
          lines.push(`    _out.set(_kr, _vr);`);
          lines.push(`  }`);
          lines.push(...emitSizeChecks(node.checks, "map", "_out"));
          lines.push(`  return _out;`);
        } else {
          lines.push(...emitSizeChecks(node.checks, "map", "v"));
          lines.push(`  let _out = null;`);
          lines.push(`  let _i = 0;`);
          lines.push(`  for (const [_mk, _mv] of v) {`);
          lines.push(`    const _kr = ${this.callFn(node.key)}(_mk);`);
          lines.push(`    if (_kr === _ERR) return _prop(".<key>");`);
          lines.push(`    const _vr = ${this.callFn(node.value)}(_mv);`);
          lines.push(`    if (_vr === _ERR) return _prop("[" + String(_mk) + "]");`);
          lines.push(`    if (_out !== null) { _out.set(_kr, _vr); } else if (_kr !== _mk || _vr !== _mv) {`);
          lines.push(`      _out = new Map(); let _j = 0;`);
          lines.push(`      for (const [_pk, _pv] of v) { if (_j++ >= _i) break; _out.set(_pk, _pv); }`);
          lines.push(`      _out.set(_kr, _vr);`);
          lines.push(`    }`);
          lines.push(`    _i++;`);
          lines.push(`  }`);
          lines.push(`  return _out ?? v;`);
        }
        break;
      }

      case "optional": {
        const innerCall = nonStrict ? this.callNonStrictFn(node.inner) : this.callFn(node.inner);
        if (node.exact) {
          lines.push(`  return ${innerCall}(v);`);
        } else {
          if (!node.shallow && this.ir.optin[node.inner] === "defaulted") {
            lines.push(`  if (v === undefined) { const _r = ${innerCall}(undefined); return _r === _ERR ? undefined : _r; }`);
          } else {
            lines.push(`  if (v === undefined) return undefined;`);
          }
          lines.push(`  return ${innerCall}(v);`);
        }
        break;
      }

      case "nullable":
        lines.push(`  if (v === null) return null;`);
        lines.push(`  return ${nonStrict ? this.callNonStrictFn(node.inner) : this.callFn(node.inner)}(v);`);
        break;

      case "nonoptional":
        lines.push(`  const _r = ${nonStrict ? this.callNonStrictFn(node.inner) : this.callFn(node.inner)}(v);`);
        lines.push(`  if (_r === _ERR) return _ERR;`);
        lines.push(`  if (_r === undefined) return _fail("expected non-undefined");`);
        lines.push(`  return _r;`);
        break;

      case "not_nullable":
        lines.push(`  if (v === null || v === undefined) return _fail("expected non-nullable");`);
        lines.push(`  return v;`);
        break;

      case "readonly":
        this.runtimeImports.add("_freeze");
        lines.push(`  const _r = ${nonStrict ? this.callNonStrictFn(node.inner) : this.callFn(node.inner)}(v);`);
        lines.push(`  if (_r === _ERR) return _ERR;`);
        lines.push(`  return _freeze(v, _r);`);
        break;

      case "default":
        {
          const defInner = nonStrict ? this.callNonStrictFn(node.inner) : this.callFn(node.inner);
          const defVal = this.emitConstExpr(node.value);
          if (node.exact) {
            if (node.nullAsDefault) {
              lines.push(`  if (v === null) return ${defVal};`);
              lines.push(`  const _r = ${defInner}(v);`);
              lines.push(`  if (_r === _ERR) return _ERR;`);
              lines.push(`  return _r === null ? ${defVal} : _r;`);
            } else {
              lines.push(`  return ${defInner}(v);`);
            }
          } else if (node.nullAsDefault) {
            lines.push(`  if (v === undefined || v === null) return ${defVal};`);
            lines.push(`  const _r = ${defInner}(v);`);
            lines.push(`  if (_r === _ERR) return _ERR;`);
            lines.push(`  return _r === undefined || _r === null ? ${defVal} : _r;`);
          } else {
            lines.push(`  if (v === undefined) return ${defVal};`);
            lines.push(`  const _r = ${defInner}(v);`);
            lines.push(`  if (_r === _ERR) return _ERR;`);
            lines.push(`  return _r === undefined ? ${defVal} : _r;`);
          }
        }
        break;

      case "prefault": {
        const cond =
          node.trigger === "nullish"
            ? "v === undefined || v === null"
            : node.trigger === "null"
              ? "v === null"
              : "v === undefined";
        lines.push(`  if (${cond}) v = ${this.emitConstExpr(node.value)};`);
        lines.push(`  return ${nonStrict ? this.callNonStrictFn(node.inner) : this.callFn(node.inner)}(v);`);
        break;
      }

      case "catch":
        lines.push(`  const _r = ${this.callFn(node.inner)}(v);`);
        lines.push(`  return _r === _ERR ? ${this.emitConstExpr(node.value)} : _r;`);
        break;

      case "custom_check": {
        const fnRef = this.refClosure(node.closure);
        const msgLit = jsString(node.message ?? "custom check failed");
        if (node.forwardPath && node.forwardPath.length > 0) {
          const seg = node.forwardPath
            .map((p) => (typeof p === "number" ? `[${p}]` : `.${p}`))
            .join("");
          this.runtimeImports.add("_fp");
          lines.push(`  if (!${fnRef}(v)) return _fp(${msgLit}, ${jsString(seg)});`);
        } else {
          lines.push(`  if (!${fnRef}(v)) return _fail(${msgLit});`);
        }
        lines.push(`  return v;`);
        break;
      }

      case "custom_transform": {
        const fnRef = this.refClosure(node.closure);
        lines.push(`  return ${fnRef}(v);`);
        break;
      }

      case "exclude": {
        lines.push(`  const _r = ${this.callFn(node.inner)}(v);`);
        lines.push(`  if (_r === _ERR) return _ERR;`);
        if (node.values.length > 0) {
          if (node.values.length <= 6) {
            const cond = node.values
              .map((val) =>
                typeof val === "number" && Number.isNaN(val)
                  ? `(typeof _r === "number" && Number.isNaN(_r))`
                  : `_r === ${jsPrimitive(val)}`,
              )
              .join(" || ");
            lines.push(`  if (${cond}) return _fail("disallowed value");`);
          } else {
            const setName = this.addValueSet(node.values);
            lines.push(`  if (${setName}.has(_r)) return _fail("disallowed value");`);
          }
        }
        lines.push(`  return _r;`);
        break;
      }

      case "union": {
        if (node.discriminator) {
          this.useProp();
          const disc = node.discriminator;
          const segLit = jsString(`.${disc.key}`);
          const discAcceptsFunction = node.options.some((optId) => {
            const optNode = this.ir.nodes[optId];
            return optNode?.kind === "object" && optNode.acceptsFunction === true;
          });
          const discAcceptsArray = node.options.some((optId) => {
            const optNode = this.ir.nodes[optId];
            return optNode?.kind === "object" && optNode.acceptsArray === true;
          });
          lines.push(
            discAcceptsFunction
              ? `  if ((typeof v !== "object" || v === null) && typeof v !== "function") return _fail("expected object");`
              : discAcceptsArray
                ? `  if (typeof v !== "object" || v === null) return _fail("expected object");`
                : `  if (typeof v !== "object" || v === null || Array.isArray(v)) return _fail("expected object");`,
          );
          lines.push(`  if (!(${jsString(disc.key)} in v)) { _fail("missing discriminator"); return _prop(${segLit}); }`);
          lines.push(`  switch (${jsPropAccess("v", disc.key)}) {`);
          for (const c of disc.cases) {
            lines.push(`    case ${jsPrimitive(c.value)}: return ${this.callFn(c.target)}(v);`);
          }
          lines.push(`    default: { _fail("invalid discriminator"); return _prop(${segLit}); }`);
          lines.push(`  }`);
        } else {
          for (const opt of node.options) {
            lines.push(`  { const _r = ${this.callFn(opt)}(v); if (_r !== _ERR) return _r; }`);
          }
          lines.push(`  return _fail("no union variant matched");`);
        }
        break;
      }

      case "intersection": {
        this.runtimeImports.add("_mergeValues");
        if (node.preserveStrict) {
          lines.push(`  const _l = ${this.callFn(node.left)}(v);`);
          lines.push(`  if (_l === _ERR) return _ERR;`);
          lines.push(`  const _r = ${this.callFn(node.right)}(v);`);
          lines.push(`  if (_r === _ERR) return _ERR;`);
          lines.push(`  const _m = _mergeValues(_l, _r, true);`);
          lines.push(`  if (_m === _ERR) return _fail("intersection values could not be merged");`);
          lines.push(`  return _m;`);
          break;
        }
        const leftRejects = canRejectKeys(this.ir.nodes, node.left);
        const rightRejects = canRejectKeys(this.ir.nodes, node.right);
        const leftCall = leftRejects ? this.callNonStrictFn(node.left) : this.callFn(node.left);
        const rightCall = rightRejects ? this.callNonStrictFn(node.right) : this.callFn(node.right);
        lines.push(`  const _l = ${leftCall}(v);`);
        lines.push(`  if (_l === _ERR) return _ERR;`);
        lines.push(`  const _r = ${rightCall}(v);`);
        lines.push(`  if (_r === _ERR) return _ERR;`);
        if (!nonStrict && leftRejects && rightRejects) {
          const rejL = this.emitRejectsKeyExpr(node.left, "_k");
          const rejR = this.emitRejectsKeyExpr(node.right, "_k");
          lines.push(`  if (typeof v === "object" && v !== null) {`);
          lines.push(`    for (const _k in v) { if (${rejL} && ${rejR}) return _fail("unrecognized keys"); }`);
          lines.push(`  }`);
        }
        lines.push(`  const _m = _mergeValues(_l, _r);`);
        lines.push(`  if (_m === _ERR) return _fail("intersection values could not be merged");`);
        lines.push(`  return _m;`);
        break;
      }

      case "pipe":
        lines.push(`  const _a = ${nonStrict ? this.callNonStrictFn(node.in) : this.callFn(node.in)}(v);`);
        lines.push(`  if (_a === _ERR) return _ERR;`);
        lines.push(`  return ${this.callFn(node.out)}(_a);`);
        break;

      case "builtin_transform":
        switch (node.op) {
          case "number_from_string":
            lines.push(`  if (typeof v !== "string") return _fail("expected string");`);
            lines.push(`  if (v === "NaN") return NaN;`);
            lines.push(`  if (v === "Infinity") return Infinity;`);
            lines.push(`  if (v === "-Infinity") return -Infinity;`);
            lines.push(`  if (v.trim() === "") return _fail("invalid number string");`);
            lines.push(`  const _n = Number(v);`);
            lines.push(`  if (Number.isNaN(_n)) return _fail("invalid number string");`);
            lines.push(`  return _n;`);
            break;
          case "date_from_string":
            lines.push(`  if (typeof v !== "string") return _fail("expected string");`);
            lines.push(`  return new Date(v);`);
            break;
          case "date_from_number":
            lines.push(`  if (typeof v !== "number") return _fail("expected number");`);
            lines.push(`  return new Date(v);`);
            break;
          case "parse_json":
            lines.push(`  if (typeof v !== "string") return _fail("expected string");`);
            lines.push(`  try { return JSON.parse(v); } catch { return _fail("invalid JSON"); }`);
            break;
        }
        break;
    }

    lines.push(`}`);
    return lines.join("\n");
  }

  private runWorklist(rootId: NodeId, nonStrict: boolean): string[] {
    if (nonStrict) this.calledNonStrictFns.add(rootId);
    else this.calledFns.add(rootId);
    const worklist: Array<{ id: NodeId; nonStrict: boolean }> = [{ id: rootId, nonStrict }];
    while (worklist.length > 0) {
      const item = worklist.pop();
      if (!item) continue;
      const targetMap = item.nonStrict ? this.emittedNonStrictFns : this.emittedFns;
      if (targetMap.has(item.id)) continue;
      const node = this.ir.nodes[item.id];
      if (!node) continue;
      const beforeNormal = this.calledFns.size;
      const beforeNonStrict = this.calledNonStrictFns.size;
      const body = this.emitNodeFn(item.id, node, item.nonStrict);
      targetMap.set(item.id, body);
      if (this.calledFns.size > beforeNormal) {
        for (const nextId of this.calledFns) {
          if (!this.emittedFns.has(nextId)) worklist.push({ id: nextId, nonStrict: false });
        }
      }
      if (this.calledNonStrictFns.size > beforeNonStrict) {
        for (const nextId of this.calledNonStrictFns) {
          if (!this.emittedNonStrictFns.has(nextId)) worklist.push({ id: nextId, nonStrict: true });
        }
      }
    }

    const fnBodies: string[] = [];
    for (let id = 0; id < this.ir.nodes.length; id++) {
      const body = this.emittedFns.get(id);
      if (body !== undefined) fnBodies.push(body);
      const nsBody = this.emittedNonStrictFns.get(id);
      if (nsBody !== undefined) fnBodies.push(nsBody);
    }
    return fnBodies;
  }

  private buildHeader(runtimeSpecifier: string, fnBodies: ReadonlyArray<string>): string[] {
    const joined = fnBodies.join("\n");
    if (joined.includes("_ERR")) this.runtimeImports.add("_ERR");
    if (joined.includes("_fail(")) this.runtimeImports.add("_fail");
    if (joined.includes("_prop(")) this.runtimeImports.add("_prop");
    if (joined.includes("_fp(")) this.runtimeImports.add("_fp");

    const header: string[] = [];
    if (this.runtimeImports.size > 0) {
      header.push(
        `import { ${Array.from(this.runtimeImports).sort((a, b) => a.localeCompare(b)).join(", ")} } from ${jsString(runtimeSpecifier)};`,
      );
    }
    for (const [modId, localName] of this.ltoImports) {
      header.push(`import ${localName} from ${jsString(modId)};`);
    }
    if (this.usesNumKeyRegex) {
      header.push(`const _NUM_KEY_RE = /^-?\\d+(?:\\.\\d+)?$/;`);
    }
    for (const [literal, name] of this.regexes) {
      header.push(`const ${name} = ${literal};`);
    }
    for (const [source, name] of this.closures) {
      const expr = /^[A-Za-z_$][A-Za-z0-9_$.]*$/.test(source) ? source : `(${source})`;
      header.push(`const ${name} = ${expr};`);
    }
    for (const [key, name] of this.valueSets) {
      header.push(`const ${name} = new Set([${key}]);`);
    }
    for (const [key, name] of this.keySets) {
      header.push(`const ${name} = new Set([${key}]);`);
    }
    for (const [entriesCode, name] of this.strictFieldTables) {
      header.push(`const ${name} = [${entriesCode}];`);
    }
    return header;
  }

  emitSubModule(targetId: NodeId, nonStrict: boolean, runtimeSpecifier: string): string {
    const fnBodies = this.runWorklist(targetId, nonStrict);
    const header = this.buildHeader(runtimeSpecifier, fnBodies);
    const exportName = nonStrict ? `pn_${targetId}` : `p_${targetId}`;
    const parts = [header.join("\n"), fnBodies.join("\n\n"), `export default ${exportName};`].filter(
      (s) => s.length > 0,
    );
    return parts.join("\n\n") + "\n";
  }

  emit(options: EmitParseOptions, useWrapFactory: boolean): string {
    const runtimeSpecifier = options.runtimeSpecifier ?? "@turboschema/runtime";
    const kind = options.kind ?? "parser";
    const resultStyle = options.resultStyle ?? "turboschema";

    // If LTO is enabled and root itself is LTO-worthy, delegate directly to its shared sub-module
    const rootLtoName = this.importLtoSub(this.ir.rootId, false);
    const fnBodies = rootLtoName !== null ? [] : this.runWorklist(this.ir.rootId, false);
    const rootCall = rootLtoName ?? `p_${this.ir.rootId}`;

    let exportsBlock: string;
    if (useWrapFactory) {
      const wrapHelper =
        kind === "json"
          ? resultStyle === "typia"
            ? "_wrapJsonTypia"
            : "_wrapJson"
          : resultStyle === "zod"
            ? "_wrapZod"
            : resultStyle === "valibot"
              ? "_wrapValibot"
              : resultStyle === "arktype"
                ? "_wrapArktype"
                : resultStyle === "effect"
                  ? "_wrapEffect"
                  : resultStyle === "typia"
                    ? "_wrapTypia"
                    : "_wrapParser";
      this.runtimeImports.add(wrapHelper);
      exportsBlock = `export default /* @__PURE__ */ ${wrapHelper}(${rootCall});`;
    } else {
      this.runtimeImports.add("_ERR");
      this.runtimeImports.add("_errPath");
      this.runtimeImports.add("_errMsg");
      this.runtimeImports.add("TurboSchemaError");
      if (resultStyle === "typia") this.runtimeImports.add("_valueAt");
      if (resultStyle === "arktype" && kind !== "json") this.runtimeImports.add("ArkTypeErrors");
      if (resultStyle === "zod" && kind !== "json") this.runtimeImports.add("_safeError");

      const pathRoot = resultStyle === "typia" ? "$input" : "$";
      if (kind === "json") {
        if (resultStyle === "typia") {
          exportsBlock = `export function parse(json) {
  let _parsed;
  try {
    _parsed = JSON.parse(json);
  } catch (err) {
    throw new TurboSchemaError("$input", err instanceof Error ? "invalid JSON: " + err.message : "invalid JSON", { cause: err });
  }
  const _r = ${rootCall}(_parsed);
  if (_r === _ERR) throw new TurboSchemaError("$input" + _errPath, _errMsg);
  return _r;
}

export function safeParse(json) {
  let _parsed;
  try {
    _parsed = JSON.parse(json);
  } catch (err) {
    return { success: false, data: json, errors: [{ path: "$input", expected: err instanceof Error ? "valid JSON: " + err.message : "valid JSON", value: json }] };
  }
  const _r = ${rootCall}(_parsed);
  return _r === _ERR ? { success: false, data: _parsed, errors: [{ path: "$input" + _errPath, expected: _errMsg, value: _valueAt(_parsed, _errPath) }] } : { success: true, data: _r };
}

export function isParse(json) {
  let _parsed;
  try {
    _parsed = JSON.parse(json);
  } catch {
    return null;
  }
  const _r = ${rootCall}(_parsed);
  return _r === _ERR ? null : _r;
}

export default { parse, safeParse, isParse };`;
        } else {
          exportsBlock = `export function parse(json) {
  let _parsed;
  try {
    _parsed = JSON.parse(json);
  } catch (err) {
    throw new TurboSchemaError("$", err instanceof Error ? "invalid JSON: " + err.message : "invalid JSON", { cause: err });
  }
  const _r = ${rootCall}(_parsed);
  if (_r === _ERR) throw new TurboSchemaError("$" + _errPath, _errMsg);
  return _r;
}

export function safeParse(json) {
  let _parsed;
  try {
    _parsed = JSON.parse(json);
  } catch (err) {
    return { ok: false, path: "$", message: err instanceof Error ? "invalid JSON: " + err.message : "invalid JSON" };
  }
  const _r = ${rootCall}(_parsed);
  return _r === _ERR ? { ok: false, path: "$" + _errPath, message: _errMsg } : { ok: true, value: _r };
}

export default { parse, safeParse };`;
        }
      } else if (resultStyle === "arktype") {
        exportsBlock = `export function parse(v) {
  const _r = ${rootCall}(v);
  if (_r === _ERR) throw new TurboSchemaError("$" + _errPath, _errMsg);
  return _r;
}

export function apply(v) {
  const _r = ${rootCall}(v);
  return _r === _ERR ? new ArkTypeErrors("$" + _errPath, _errMsg) : _r;
}

export function safeParse(v) {
  const _r = ${rootCall}(v);
  return _r === _ERR ? { ok: false, path: "$" + _errPath, message: _errMsg } : { ok: true, value: _r };
}

export function is(v) {
  return ${rootCall}(v) !== _ERR;
}

export default { parse, apply, safeParse, is };`;
      } else {
        exportsBlock = `export function parse(v) {
  const _r = ${rootCall}(v);
  if (_r === _ERR) throw new TurboSchemaError("${pathRoot}" + _errPath, _errMsg);
  return _r;
}

export function safeParse(v) {
  const _r = ${rootCall}(v);
  ${
    resultStyle === "zod"
      ? `return _r === _ERR ? { success: false, error: _safeError("$" + _errPath, _errMsg) } : { success: true, data: _r };`
      : resultStyle === "valibot"
        ? `return _r === _ERR ? { success: false, issues: [{ path: "$" + _errPath, message: _errMsg }] } : { success: true, output: _r };`
        : resultStyle === "typia"
          ? `return _r === _ERR ? { success: false, data: v, errors: [{ path: "$input" + _errPath, expected: _errMsg, value: _valueAt(v, _errPath) }] } : { success: true, data: _r };`
          : `return _r === _ERR ? { ok: false, path: "$" + _errPath, message: _errMsg } : { ok: true, value: _r };`
  }
}

export function is(v) {
  return ${rootCall}(v) !== _ERR;
}${
  resultStyle === "effect"
    ? `\n\nexport function asserts(v) {\n  if (${rootCall}(v) === _ERR) throw new TurboSchemaError("$" + _errPath, _errMsg);\n}\n\nexport default { parse, safeParse, is, asserts };`
    : `\n\nexport default { parse, safeParse, is };`
}`;
      }
    }

    const header = this.buildHeader(runtimeSpecifier, fnBodies);
    const parts = [header.join("\n"), fnBodies.join("\n\n"), exportsBlock].filter(
      (s) => s.length > 0,
    );
    return parts.join("\n\n") + "\n";
  }
}

export interface EmitParserResult {
  readonly code: string;
  readonly sharedModules: ReadonlyArray<SharedVirtualModule>;
}

export function emitParserWithLto(
  ir: CompiledIR,
  options: EmitParseOptions = {},
): EmitParserResult {
  const runtimeSpecifier = options.runtimeSpecifier ?? "@turboschema/runtime";
  const resolved = resolveCodegenOptimize(options);
  if (!resolved.lto) {
    const code = new ParseEmitter(ir, resolved.inline).emit(options, resolved.useWrapFactory);
    return { code, sharedModules: [] };
  }
  const sharedMap = new Map<string, string>();
  const hashes = computeLtoHashTable(ir, resolved.inline);
  const ltoCtx: LtoEmitContext = {
    hashes,
    sharedMap,
    runtimeSpecifier,
    inline: resolved.inline,
  };
  const code = new ParseEmitter(ir, resolved.inline, ltoCtx).emit(options, resolved.useWrapFactory);
  const sharedModules: SharedVirtualModule[] = [];
  for (const [id, modCode] of sharedMap) {
    if (modCode.length > 0) sharedModules.push({ id, code: modCode });
  }
  return { code, sharedModules };
}

export function emitParserModule(ir: CompiledIR, options: EmitParseOptions = {}): string {
  const resolved = resolveCodegenOptimize({ ...options, lto: false });
  return new ParseEmitter(ir, resolved.inline).emit(options, resolved.useWrapFactory);
}
