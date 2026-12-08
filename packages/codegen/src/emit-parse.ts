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
  BigIntCheckIR,
  CompiledIR,
  ConstExprIR,
  DateCheckIR,
  IRNode,
  LengthCheckIR,
  NodeId,
  NumberCheckIR,
  PrimitiveLiteral,
  RegexSpec,
  SizeCheckIR,
  StringCheckIR,
} from "@turboschema/ir";

export type ParserResultStyle = "turboschema" | "zod" | "valibot" | "arktype" | "effect" | "typia";

export interface EmitParseOptions {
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

const PROTO_KEYS = new Set<string>([
  "__proto__",
  "constructor",
  "toString",
  "valueOf",
  "hasOwnProperty",
  "isPrototypeOf",
  "propertyIsEnumerable",
  "toLocaleString",
]);

function jsString(s: string): string {
  return JSON.stringify(s);
}

function jsPropAccess(objExpr: string, key: string): string {
  if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) && key !== "__proto__") {
    return `${objExpr}.${key}`;
  }
  return `${objExpr}[${jsString(key)}]`;
}

function jsPropAssign(objExpr: string, key: string, valExpr: string): string {
  if (key === "__proto__") {
    return `Object.defineProperty(${objExpr}, "__proto__", { value: ${valExpr}, enumerable: true, configurable: true, writable: true });`;
  }
  return `${jsPropAccess(objExpr, key)} = ${valExpr};`;
}

function jsDynamicPropAssign(objExpr: string, keyExpr: string, valExpr: string): string {
  return `if (${keyExpr} !== "__proto__") ${objExpr}[${keyExpr}] = ${valExpr};`;
}

function jsPrimitive(val: PrimitiveLiteral): string {
  if (val === undefined) return "undefined";
  if (val === null) return "null";
  if (typeof val === "string") return jsString(val);
  if (typeof val === "boolean") return val ? "true" : "false";
  if (typeof val === "bigint") return `${val.toString()}n`;
  if (Number.isNaN(val)) return "NaN";
  if (Object.is(val, -0)) return "-0";
  if (val === Infinity) return "Infinity";
  if (val === -Infinity) return "-Infinity";
  return String(val);
}

function jsConstExpr(expr: ConstExprIR): string {
  switch (expr.kind) {
    case "primitive":
      return jsPrimitive(expr.value);
    case "date":
      return `new Date(${expr.ms})`;
    case "array":
      return `[${expr.items.map(jsConstExpr).join(", ")}]`;
    case "object": {
      if (expr.entries.length === 0) return "{}";
      const hasProto = expr.entries.some(([k]) => k === "__proto__");
      if (!hasProto) {
        const props = expr.entries.map(([k, v]) => `${jsString(k)}: ${jsConstExpr(v)}`).join(", ");
        return `{ ${props} }`;
      }
      const stmts = expr.entries
        .map(([k, v]) => jsPropAssign("_d", k, jsConstExpr(v)))
        .join(" ");
      return `(() => { const _d = {}; ${stmts} return _d; })()`;
    }
  }
}

function jsRegexLiteral(spec: RegexSpec): string {
  let escaped = "";
  let inClass = false;
  for (let i = 0; i < spec.source.length; i++) {
    const ch = spec.source.charAt(i);
    if (ch === "\\" && i + 1 < spec.source.length) {
      escaped += ch + spec.source.charAt(i + 1);
      i++;
      continue;
    }
    if (ch === "\n") {
      escaped += "\\n";
      continue;
    }
    if (ch === "\r") {
      escaped += "\\r";
      continue;
    }
    if (ch === "\u2028") {
      escaped += "\\u2028";
      continue;
    }
    if (ch === "\u2029") {
      escaped += "\\u2029";
      continue;
    }
    if (ch === "[") inClass = true;
    else if (ch === "]") inClass = false;
    else if (ch === "/" && !inClass) {
      escaped += "\\/";
      continue;
    }
    escaped += ch;
  }
  return `/${escaped || "(?:)"}/${spec.flags}`;
}

function isIntegerNumberFormat(checks: ReadonlyArray<NumberCheckIR>): boolean {
  return checks.some(
    (c) =>
      c.kind === "format" &&
      (c.format === "integer" ||
        c.format === "safeint" ||
        c.format === "int32" ||
        c.format === "uint32"),
  );
}

/**
 * True if node can validly accept `undefined` as input (used for sparse-array hole
 * materialization and safe omission of `key in v` on required non-proto inline leaves).
 */
function mayAcceptUndefined(
  nodes: ReadonlyArray<IRNode>,
  id: NodeId,
  visited = new Set<NodeId>(),
): boolean {
  if (visited.has(id)) return true;
  visited.add(id);
  const n = nodes[id];
  if (!n) return true;
  switch (n.kind) {
    case "optional":
      return n.exact ? mayAcceptUndefined(nodes, n.inner, visited) : true;
    case "default":
      return n.exact ? mayAcceptUndefined(nodes, n.inner, visited) : true;
    case "undefined":
    case "void":
    case "any":
    case "unknown":
    case "prefault":
    case "catch":
      return true;
    case "default":
      return n.exact ? mayAcceptUndefined(nodes, n.inner, visited) : true;
    case "string":
    case "number":
    case "bigint":
    case "boolean":
    case "date":
      return n.coerce && (n.kind === "bigint" || n.coerceMode !== "yup");
    case "exclude":
      return !n.values.includes(undefined) && mayAcceptUndefined(nodes, n.inner, visited);
    case "literal":
      return n.values.includes(undefined);
    case "readonly":
    case "nullable":
    case "nonoptional":
      return mayAcceptUndefined(nodes, n.inner, visited);
    case "pipe":
      return mayAcceptUndefined(nodes, n.in, visited);
    case "union":
      return n.options.some((opt) => mayAcceptUndefined(nodes, opt, visited));
    case "intersection":
      return (
        mayAcceptUndefined(nodes, n.left, visited) &&
        mayAcceptUndefined(nodes, n.right, visited)
      );
    default:
      return false;
  }
}

/**
 * True if a node can reject unrecognized/invalid object keys (strict objects and records),
 * used for Zod v4 intersection key reconciliation.
 */
function canRejectKeys(
  nodes: ReadonlyArray<IRNode>,
  id: NodeId,
  visited = new Set<NodeId>(),
): boolean {
  if (visited.has(id)) return false;
  visited.add(id);
  const n = nodes[id];
  if (!n) return false;
  if (n.kind === "object" && n.mode.kind === "strict") return true;
  if (n.kind === "record") return true;
  if (
    n.kind === "readonly" ||
    n.kind === "optional" ||
    n.kind === "nullable" ||
    n.kind === "nonoptional" ||
    n.kind === "default" ||
    n.kind === "prefault"
  ) {
    return canRejectKeys(nodes, n.inner, visited);
  }
  if (n.kind === "pipe") {
    return canRejectKeys(nodes, n.in, visited);
  }
  if (n.kind === "intersection") {
    return (
      !n.preserveStrict &&
      canRejectKeys(nodes, n.left, visited) &&
      canRejectKeys(nodes, n.right, visited)
    );
  }
  return false;
}

class ParseEmitter {
  private readonly ir: CompiledIR;
  private readonly runtimeImports = new Set<string>([
    "_ERR",
    "_errPath",
    "_errMsg",
    "_fail",
    "TurboSchemaError",
  ]);
  private readonly regexes = new Map<string, string>();
  private readonly valueSets = new Map<string, string>();
  private readonly keySets = new Map<string, string>();
  private readonly calledFns = new Set<NodeId>();
  private readonly emittedFns = new Map<NodeId, string>();
  private readonly calledNonStrictFns = new Set<NodeId>();
  private readonly emittedNonStrictFns = new Map<NodeId, string>();
  private usesNumKeyRegex = false;

  constructor(ir: CompiledIR) {
    this.ir = ir;
  }

  private useProp(): void {
    this.runtimeImports.add("_prop");
  }

  private callFn(id: NodeId): string {
    this.calledFns.add(id);
    return `p_${id}`;
  }

  private callNonStrictFn(id: NodeId): string {
    if (!canRejectKeys(this.ir.nodes, id)) return this.callFn(id);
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

  private failStmt(msgExpr: string, propSegExpr?: string): string {
    if (propSegExpr) {
      this.useProp();
      return `{ _fail(${msgExpr}); return _prop(${propSegExpr}); }`;
    }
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
    if (this.ir.mutates[id] === true) return null;
    const node = this.ir.nodes[id];
    if (!node) return null;

    switch (node.kind) {
      case "string": {
        if (node.coerce) return null;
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
            case "string_pred":
              lines.push(this.emitStringPredLine(c.pred, vVar, indent, propSegExpr));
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
              if (c.exact) {
                lines.push(`${indent}if (${vVar} % ${jsPrimitive(c.value)} !== 0) ${this.failStmt(`"expected multiple of ${c.value}"`, propSegExpr)}`);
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

  private emitStringChecks(
    checks: ReadonlyArray<StringCheckIR>,
    utf16 = false,
  ): string[] {
    const lines: string[] = [];
    for (const c of checks) {
      switch (c.kind) {
        case "min_length":
          if (utf16 || c.min <= 1) {
            lines.push(`  if (v.length < ${c.min}) return _fail("string length < ${c.min}");`);
          } else {
            this.runtimeImports.add("_codePointLength");
            lines.push(
              `  if (v.length < ${c.min} || (v.length < ${c.min * 2} && _codePointLength(v) < ${c.min})) return _fail("string length < ${c.min}");`,
            );
          }
          break;
        case "max_length":
          if (utf16) {
            lines.push(`  if (v.length > ${c.max}) return _fail("string length > ${c.max}");`);
          } else {
            this.runtimeImports.add("_codePointLength");
            lines.push(
              `  if (v.length > ${c.max} && _codePointLength(v) > ${c.max}) return _fail("string length > ${c.max}");`,
            );
          }
          break;
        case "length_equals":
          if (utf16) {
            lines.push(`  if (v.length !== ${c.length}) return _fail("string length !== ${c.length}");`);
          } else {
            this.runtimeImports.add("_codePointLength");
            lines.push(
              `  if (v.length < ${c.length} || v.length > ${c.length * 2} || _codePointLength(v) !== ${c.length}) return _fail("string length !== ${c.length}");`,
            );
          }
          break;
        case "starts_with":
          lines.push(`  if (!v.startsWith(${jsString(c.prefix)})) return _fail("expected prefix");`);
          break;
        case "ends_with":
          lines.push(`  if (!v.endsWith(${jsString(c.suffix)})) return _fail("expected suffix");`);
          break;
        case "includes": {
          const pos = c.position !== undefined ? `, ${c.position}` : "";
          lines.push(`  if (!v.includes(${jsString(c.needle)}${pos})) return _fail("missing substring");`);
          break;
        }
        case "regex": {
          const reName = this.addRegex(c.pattern);
          if (c.allowEmpty) {
            lines.push(`  if (v !== "" && !${reName}.test(v)) return _fail(${jsString(`invalid ${c.format}`)});`);
          } else {
            lines.push(`  if (!${reName}.test(v)) return _fail(${jsString(`invalid ${c.format}`)});`);
          }
          break;
        }
        case "is_normalized":
          lines.push(`  if (v !== v.${c.op}()) return _fail(${jsString(`string not ${c.op}`)});`);
          break;
        case "url": {
          if (c.preserveRaw) {
            this.runtimeImports.add("_checkUrlRaw");
            lines.push(`  if (!_checkUrlRaw(v)) return _fail("invalid url");`);
          } else {
            this.runtimeImports.add("_checkUrl");
            const proto = c.protocol ? this.addRegex(c.protocol) : "undefined";
            const host = c.hostname ? this.addRegex(c.hostname) : "undefined";
            const norm = c.normalize ? "true" : "false";
            lines.push(
              `  { const _u = _checkUrl(v, ${proto}, ${host}, ${norm}); if (_u === null) return _fail("invalid url"); v = _u; }`,
            );
          }
          break;
        }
        case "jwt": {
          this.runtimeImports.add("_checkJwt");
          const alg = c.alg !== undefined ? jsString(c.alg) : "undefined";
          lines.push(`  if (!_checkJwt(v, ${alg})) return _fail("invalid jwt");`);
          break;
        }
        case "ipv6":
          this.runtimeImports.add("_checkIPv6");
          lines.push(`  if (!_checkIPv6(v)) return _fail("invalid ipv6");`);
          break;
        case "cidrv6":
          this.runtimeImports.add("_checkCIDRv6");
          lines.push(`  if (!_checkCIDRv6(v)) return _fail("invalid cidrv6");`);
          break;
        case "base64":
          this.runtimeImports.add("_checkBase64");
          lines.push(`  if (!_checkBase64(v)) return _fail("invalid base64");`);
          break;
        case "base64url":
          this.runtimeImports.add("_checkBase64URL");
          lines.push(`  if (!_checkBase64URL(v)) return _fail("invalid base64url");`);
          break;
        case "credit_card":
          this.runtimeImports.add("_checkCreditCard");
          lines.push(`  if (!_checkCreditCard(v)) return _fail("invalid credit_card");`);
          break;
        case "iban":
          this.runtimeImports.add("_checkIban");
          lines.push(`  if (!_checkIban(v)) return _fail("invalid iban");`);
          break;
        case "string_pred":
          lines.push(this.emitStringPredLine(c.pred, "v", "  "));
          break;
        case "overwrite":
          if (c.op === "capitalize") {
            lines.push(`  if (v.length > 0) v = v[0].toUpperCase() + v.slice(1);`);
          } else if (c.op === "uncapitalize") {
            lines.push(`  if (v.length > 0) v = v[0].toLowerCase() + v.slice(1);`);
          } else {
            lines.push(`  v = v.${c.op}();`);
          }
          break;
      }
    }
    return lines;
  }

  private emitStringPredLine(
    pred: "trimmed" | "lowercased" | "uppercased" | "capitalized" | "uncapitalized",
    vVar: string,
    indent: string,
    propSegExpr?: string,
  ): string {
    switch (pred) {
      case "trimmed":
        return `${indent}if (${vVar} !== ${vVar}.trim()) ${this.failStmt('"expected trimmed string"', propSegExpr)}`;
      case "lowercased":
        return `${indent}if (${vVar} !== ${vVar}.toLowerCase()) ${this.failStmt('"expected lowercase string"', propSegExpr)}`;
      case "uppercased":
        return `${indent}if (${vVar} !== ${vVar}.toUpperCase()) ${this.failStmt('"expected uppercase string"', propSegExpr)}`;
      case "capitalized":
        return `${indent}if (${vVar}.length > 0 && ${vVar}[0].toUpperCase() !== ${vVar}[0]) ${this.failStmt('"expected capitalized string"', propSegExpr)}`;
      case "uncapitalized":
        return `${indent}if (${vVar}.length > 0 && ${vVar}[0].toLowerCase() !== ${vVar}[0]) ${this.failStmt('"expected uncapitalized string"', propSegExpr)}`;
    }
  }

  private emitNumberChecks(checks: ReadonlyArray<NumberCheckIR>, allowNaN = false): string[] {
    const lines: string[] = [];
    for (const c of checks) {
      switch (c.kind) {
        case "format":
          switch (c.format) {
            case "integer":
              lines.push(`  if (!Number.isInteger(v)) return _fail("expected integer");`);
              break;
            case "safeint":
              lines.push(`  if (!Number.isSafeInteger(v)) return _fail("expected safe integer");`);
              break;
            case "int32":
              lines.push(
                `  if (!Number.isInteger(v) || v < -2147483648 || v > 2147483647) return _fail("expected int32");`,
              );
              break;
            case "uint32":
              lines.push(
                `  if (!Number.isInteger(v) || v < 0 || v > 4294967295) return _fail("expected uint32");`,
              );
              break;
            case "float32":
              lines.push(
                `  if (v < -3.4028234663852886e38 || v > 3.4028234663852886e38) return _fail("expected float32");`,
              );
              break;
            case "float64":
              break;
          }
          break;
        case "gt": {
          const cmp = c.inclusive ? ">=" : ">";
          const cond = allowNaN
            ? `!(v ${cmp} ${jsPrimitive(c.value)})`
            : `v ${c.inclusive ? "<" : "<="} ${jsPrimitive(c.value)}`;
          lines.push(`  if (${cond}) return _fail("expected number ${cmp} ${c.value}");`);
          break;
        }
        case "lt": {
          const cmp = c.inclusive ? "<=" : "<";
          const cond = allowNaN
            ? `!(v ${cmp} ${jsPrimitive(c.value)})`
            : `v ${c.inclusive ? ">" : ">="} ${jsPrimitive(c.value)}`;
          lines.push(`  if (${cond}) return _fail("expected number ${cmp} ${c.value}");`);
          break;
        }
        case "multiple_of":
          if (c.exact) {
            lines.push(`  if (v % ${jsPrimitive(c.value)} !== 0) return _fail("expected multiple of ${c.value}");`);
          } else {
            this.runtimeImports.add("_floatSafeRemainder");
            lines.push(
              `  if (_floatSafeRemainder(v, ${jsPrimitive(c.value)}) !== 0) return _fail("expected multiple of ${c.value}");`,
            );
          }
          break;
      }
    }
    return lines;
  }

  private emitBigIntChecks(checks: ReadonlyArray<BigIntCheckIR>): string[] {
    const lines: string[] = [];
    for (const c of checks) {
      switch (c.kind) {
        case "format":
          if (c.format === "int64") {
            lines.push(
              `  if (v < -9223372036854775808n || v > 9223372036854775807n) return _fail("expected int64");`,
            );
          } else {
            lines.push(
              `  if (v < 0n || v > 18446744073709551615n) return _fail("expected uint64");`,
            );
          }
          break;
        case "gt": {
          const op = c.inclusive ? "<" : "<=";
          lines.push(`  if (v ${op} ${c.value.toString()}n) return _fail("bigint too small");`);
          break;
        }
        case "lt": {
          const op = c.inclusive ? ">" : ">=";
          lines.push(`  if (v ${op} ${c.value.toString()}n) return _fail("bigint too big");`);
          break;
        }
        case "multiple_of":
          if (c.value === 0n) {
            lines.push(`  return _fail("cannot be multiple of 0n");`);
          } else {
            lines.push(`  if (v % ${c.value.toString()}n !== 0n) return _fail("bigint not multiple");`);
          }
          break;
      }
    }
    return lines;
  }

  private emitDateChecks(checks: ReadonlyArray<DateCheckIR>, allowInvalid = false): string[] {
    if (checks.length === 0) return [];
    const lines = [`  const _t = v.getTime();`];
    for (const c of checks) {
      if (c.kind === "gt") {
        const cmp = c.inclusive ? ">=" : ">";
        const cond = allowInvalid ? `!(_t ${cmp} ${c.valueMs})` : `_t ${c.inclusive ? "<" : "<="} ${c.valueMs}`;
        lines.push(`  if (${cond}) return _fail("date too early");`);
      } else {
        const cmp = c.inclusive ? "<=" : "<";
        const cond = allowInvalid ? `!(_t ${cmp} ${c.valueMs})` : `_t ${c.inclusive ? ">" : ">="} ${c.valueMs}`;
        lines.push(`  if (${cond}) return _fail("date too late");`);
      }
    }
    return lines;
  }

  private emitLengthChecks(checks: ReadonlyArray<LengthCheckIR>): string[] {
    const lines: string[] = [];
    for (const c of checks) {
      switch (c.kind) {
        case "min_length":
          lines.push(`  if (v.length < ${c.min}) return _fail("array length < ${c.min}");`);
          break;
        case "max_length":
          lines.push(`  if (v.length > ${c.max}) return _fail("array length > ${c.max}");`);
          break;
        case "length_equals":
          lines.push(`  if (v.length !== ${c.length}) return _fail("array length !== ${c.length}");`);
          break;
      }
    }
    return lines;
  }

  private emitSizeChecks(checks: ReadonlyArray<SizeCheckIR>, label: string, targetVar = "v"): string[] {
    const lines: string[] = [];
    for (const c of checks) {
      switch (c.kind) {
        case "min_size":
          lines.push(`  if (${targetVar}.size < ${c.min}) return _fail("${label} size < ${c.min}");`);
          break;
        case "max_size":
          lines.push(`  if (${targetVar}.size > ${c.max}) return _fail("${label} size > ${c.max}");`);
          break;
        case "size_equals":
          lines.push(`  if (${targetVar}.size !== ${c.size}) return _fail("${label} size !== ${c.size}");`);
          break;
      }
    }
    return lines;
  }

  private emitObjectBody(
    node: Extract<IRNode, { kind: "object" }>,
    mut: boolean,
    suppressStrict: boolean,
  ): string[] {
    const objGuard = node.acceptsFunction
      ? `  if ((typeof v !== "object" || v === null) && typeof v !== "function") return _fail("expected object");`
      : node.acceptsArray
        ? `  if (typeof v !== "object" || v === null) return _fail("expected object");`
        : node.plainObjectOnly
          ? `  if (Object.prototype.toString.call(v) !== "[object Object]") return _fail("expected object");`
        : `  if (typeof v !== "object" || v === null || Array.isArray(v)) return _fail("expected object");`;
    const lines: string[] = [objGuard];

    const effectiveMode =
      suppressStrict && node.mode.kind === "strict" ? ({ kind: "strip" } as const) : node.mode;
    const needsOutputObj = mut || effectiveMode.kind === "strip";
    if (needsOutputObj) {
      lines.push(`  const _o = {};`);
    }

    // Zod v4 deliberately skips "__proto__" in the shape loop (never validated, never copied),
    // while Valibot validates declared "__proto__" entries (without copying own "__proto__").
    const activeProps = node.ownExtraKeys
      ? node.properties
      : node.properties.filter((p) => p.key !== "__proto__");
    const assignProp = (objVar: string, key: string, valExpr: string): string => {
      if (node.ownExtraKeys && key === "__proto__") return "";
      if (node.omitUndefinedProps) {
        return `if (${valExpr} !== undefined) { ${jsPropAssign(objVar, key, valExpr)} }`;
      }
      return jsPropAssign(objVar, key, valExpr);
    };
    const assignOut = (key: string, valExpr: string): string => assignProp("_o", key, valExpr);
    const propMeta = activeProps.map((prop) => {
      const optin = this.ir.optin[prop.schema];
      const optout = this.ir.optout[prop.schema];
      const protoKey = PROTO_KEYS.has(prop.key);
      const acceptsUndef = mayAcceptUndefined(this.ir.nodes, prop.schema);
      return { prop, optin, optout, protoKey, acceptsUndef };
    });

    const allRequiredNonProto = propMeta.every((m) => m.optin === undefined && !m.protoKey);
    const useInlineStrictKeyCheck = effectiveMode.kind === "strict" && node.properties.length <= 6;
    const trackPresentCount =
      !needsOutputObj && effectiveMode.kind === "strict" && !allRequiredNonProto;
    const checkNonEnumProps =
      !needsOutputObj &&
      (effectiveMode.kind === "loose" || effectiveMode.kind === "catchall") &&
      activeProps.length > 0;
    const hasProtoKey = !needsOutputObj && propMeta.some((m) => m.protoKey);
    const needsInhFlag = hasProtoKey || checkNonEnumProps;
    const needsSubValTracking = !needsOutputObj && activeProps.length > 0;

    if (trackPresentCount) {
      lines.push(`  let _kn = 0;`);
    }
    if (needsInhFlag) {
      lines.push(`  let _inh = false;`);
    }
    if (needsSubValTracking) {
      lines.push(`  let _ch = false;`);
    }

    if (activeProps.length > 0 || effectiveMode.kind === "catchall") {
      this.useProp();
    }

    for (const [idx, { prop, optin, optout, protoKey, acceptsUndef }] of propMeta.entries()) {
      const keyLit = jsString(prop.key);
      const segLit = jsString(`.${prop.key}`);
      const readExpr = jsPropAccess("v", prop.key);
      const fVar = `_f${idx}`;
      const pVar = `_p${idx}`;
      const propNode = this.ir.nodes[prop.schema];

      // Valibot v.fallback(schema, val): when key is missing, assign fallback directly without invoking inner
      if (propNode?.kind === "catch" && propNode.fallbackOnMissing) {
        if (needsSubValTracking) {
          lines.push(`  let ${fVar}; let ${pVar} = false;`);
        }
        lines.push(`  if (${keyLit} in v) {`);
        if (needsSubValTracking) lines.push(`    ${pVar} = true;`);
        if (trackPresentCount) lines.push(`    _kn++;`);
        if (checkNonEnumProps) {
          lines.push(`    if (!Object.prototype.propertyIsEnumerable.call(v, ${keyLit})) _inh = true;`);
        } else if (hasProtoKey && protoKey) {
          lines.push(`    if (!Object.hasOwn(v, ${keyLit})) _inh = true;`);
        }
        lines.push(`    const _iv = ${readExpr};`);
        lines.push(`    const _r = ${this.callFn(prop.schema)}(_iv);`);
        lines.push(`    if (_r === _ERR) return _prop(${segLit});`);
        if (needsSubValTracking) lines.push(`    ${fVar} = _r; if (_r !== _iv) _ch = true;`);
        if (needsOutputObj) {
          const stmt = assignProp("_o", prop.key, "_r");
          if (stmt) lines.push(`    ${stmt}`);
        }
        lines.push(`  } else {`);
        const fbExpr = jsConstExpr(propNode.value);
        if (needsSubValTracking) lines.push(`    ${fVar} = ${fbExpr}; ${pVar} = true; _ch = true;`);
        if (needsOutputObj) {
          const stmt = assignProp("_o", prop.key, fbExpr);
          if (stmt) lines.push(`    ${stmt}`);
        }
        lines.push(`  }`);
        continue;
      }

      // Fast path 1: required (`optin === undefined`), non-proto key, pure inlineable leaf rejecting undefined
      const inlineLines =
        optin === undefined && !protoKey && !acceptsUndef
          ? this.tryEmitInlineLeaf(prop.schema, fVar, "  ", segLit)
          : null;

      if (inlineLines) {
        lines.push(`  const ${fVar} = ${readExpr};`);
        lines.push(...inlineLines);
        if (trackPresentCount) lines.push(`  _kn++;`);
        if (checkNonEnumProps) lines.push(`  if (!Object.prototype.propertyIsEnumerable.call(v, ${keyLit})) _inh = true;`);
        if (needsOutputObj) lines.push(`  ${jsPropAssign("_o", prop.key, fVar)}`);
        continue;
      }

      // Fast path 2: pure optional leaf (`optin === "optional" && optout === "optional"`), non-proto
      const optPresenceExpr = node.optionalOwnKeysOnly ? `Object.hasOwn(v, ${keyLit})` : `${keyLit} in v`;
      const optInlineLines =
        !protoKey &&
        optin === "optional" &&
        optout === "optional" &&
        propNode?.kind === "optional" &&
        !propNode.exact &&
        !propNode.omitNull &&
        this.ir.mutates[propNode.inner] !== true
          ? this.tryEmitInlineLeaf(propNode.inner, fVar, "    ", segLit)
          : null;

      if (optInlineLines) {
        if (needsSubValTracking) {
          lines.push(`  let ${fVar}; let ${pVar} = false;`);
        }
        lines.push(`  if (${optPresenceExpr}) {`);
        if (needsSubValTracking) lines.push(`    ${pVar} = true;`);
        if (trackPresentCount) lines.push(`    _kn++;`);
        if (checkNonEnumProps) lines.push(`    if (!Object.prototype.propertyIsEnumerable.call(v, ${keyLit})) _inh = true;`);
        lines.push(`    ${needsSubValTracking ? "" : "const "}${fVar} = ${readExpr};`);
        lines.push(`    if (${fVar} !== undefined) {`);
        lines.push(...optInlineLines.map((l) => `  ${l}`));
        lines.push(`    }`);
        if (needsOutputObj) lines.push(`    ${assignOut(prop.key, fVar)}`);
        lines.push(`  }`);
        continue;
      }

      // Fast path 3: required non-proto key rejecting undefined, calling sub-parser
      if (optin === undefined && !protoKey && !acceptsUndef) {
        lines.push(`  const _i${idx} = ${readExpr};`);
        lines.push(`  const ${fVar} = ${this.callFn(prop.schema)}(_i${idx});`);
        lines.push(`  if (${fVar} === _ERR) return _prop(${segLit});`);
        if (needsSubValTracking) lines.push(`  if (${fVar} !== _i${idx}) _ch = true;`);
        if (trackPresentCount) lines.push(`  _kn++;`);
        if (checkNonEnumProps) lines.push(`  if (!Object.prototype.propertyIsEnumerable.call(v, ${keyLit})) _inh = true;`);
        if (needsOutputObj) {
          const stmt = assignOut(prop.key, fVar);
          if (stmt) lines.push(`  ${stmt}`);
        }
        continue;
      }

      // General exact Zod v4 / Valibot handlePropertyResult cases
      if (needsSubValTracking) {
        lines.push(`  let ${fVar}; let ${pVar} = false;`);
      }
      if (optin === undefined) {
        // Required key: MUST be present via `key in v` (unless allowMissingUndefinedRequired)
        if (!node.allowMissingUndefinedRequired) {
          lines.push(`  if (!(${keyLit} in v)) { _fail("missing required key"); return _prop(${segLit}); }`);
        }
        if (needsSubValTracking) lines.push(`  ${pVar} = true;`);
        if (trackPresentCount) {
          lines.push(node.allowMissingUndefinedRequired ? `  if (Object.hasOwn(v, ${keyLit})) _kn++;` : `  _kn++;`);
        }
        if (checkNonEnumProps) {
          lines.push(`  if (!Object.prototype.propertyIsEnumerable.call(v, ${keyLit})) _inh = true;`);
        } else if (hasProtoKey && protoKey) {
          lines.push(`  if (!Object.hasOwn(v, ${keyLit})) _inh = true;`);
        }
        if (node.allowMissingUndefinedRequired && needsSubValTracking) {
          lines.push(`  if (!Object.hasOwn(v, ${keyLit})) _ch = true;`);
        }
        lines.push(`  { const _iv = ${readExpr}; const _r = ${this.callFn(prop.schema)}(_iv); if (_r === _ERR) return _prop(${segLit});${needsSubValTracking ? ` ${fVar} = _r; if (_r !== _iv) _ch = true;` : ""}${needsOutputObj ? ` ${assignProp("_o", prop.key, "_r")}` : ""} }`);
      } else if (optin === "optional" && optout === "optional") {
        // Absence permitted, nothing supplied in its place
        const omitNull = propNode?.kind === "optional" && propNode.omitNull === true;
        lines.push(`  if (${optPresenceExpr}) {`);
        if (trackPresentCount) lines.push(`    _kn++;`);
        if (checkNonEnumProps) {
          lines.push(`    if (!Object.prototype.propertyIsEnumerable.call(v, ${keyLit})) _inh = true;`);
        } else if (hasProtoKey && protoKey) {
          lines.push(`    if (!Object.hasOwn(v, ${keyLit})) _inh = true;`);
        }
        lines.push(`    const _iv = ${readExpr};`);
        if (omitNull) {
          lines.push(`    if (_iv === null) {${needsSubValTracking ? " _ch = true;" : ""}} else {`);
          if (needsSubValTracking) lines.push(`      ${pVar} = true;`);
          lines.push(`      const _r = ${this.callFn(prop.schema)}(_iv);`);
          lines.push(`      if (_r === _ERR) return _prop(${segLit});`);
          if (needsSubValTracking) lines.push(`      ${fVar} = _r; if (_r !== _iv) _ch = true;`);
          if (needsOutputObj) {
            const stmt = assignProp("_o", prop.key, "_r");
            if (stmt) lines.push(`      ${stmt}`);
          }
          lines.push(`    }`);
        } else {
          if (needsSubValTracking) lines.push(`    ${pVar} = true;`);
          lines.push(`    const _r = ${this.callFn(prop.schema)}(_iv);`);
          lines.push(`    if (_r === _ERR) return _prop(${segLit});`);
          if (needsSubValTracking) lines.push(`    ${fVar} = _r; if (_r !== _iv) _ch = true;`);
          if (needsOutputObj) {
            const stmt = assignProp("_o", prop.key, "_r");
            if (stmt) lines.push(`    ${stmt}`);
          }
        }
        lines.push(`  }`);
      } else if (optin === "defaulted" && optout === "optional") {
        // Defaulted in, optional out: if absent, swallow error and omit if undefined
        lines.push(`  if (${keyLit} in v) {`);
        if (needsSubValTracking) lines.push(`    ${pVar} = true;`);
        if (trackPresentCount) lines.push(`    _kn++;`);
        if (checkNonEnumProps) {
          lines.push(`    if (!Object.prototype.propertyIsEnumerable.call(v, ${keyLit})) _inh = true;`);
        } else if (hasProtoKey && protoKey) {
          lines.push(`    if (!Object.hasOwn(v, ${keyLit})) _inh = true;`);
        }
        lines.push(`    const _iv = ${readExpr};`);
        lines.push(`    const _r = ${this.callFn(prop.schema)}(_iv);`);
        lines.push(`    if (_r === _ERR) return _prop(${segLit});`);
        if (needsSubValTracking) lines.push(`    ${fVar} = _r; if (_r !== _iv) _ch = true;`);
        if (needsOutputObj) {
          const stmt = assignProp("_o", prop.key, "_r");
          if (stmt) lines.push(`    ${stmt}`);
        }
        lines.push(`  } else {`);
        lines.push(`    const _r = ${this.callFn(prop.schema)}(undefined);`);
        if (needsSubValTracking) lines.push(`    if (_r !== _ERR && _r !== undefined) { ${fVar} = _r; ${pVar} = true; _ch = true; }`);
        if (needsOutputObj) {
          const stmt = assignProp("_o", prop.key, "_r");
          if (stmt) lines.push(`    if (_r !== _ERR && _r !== undefined) { ${stmt} }`);
        }
        lines.push(`  }`);
      } else if (optin === "defaulted") {
        // Defaulted in, required out: always assign (even if default is undefined)
        let exactDef: { readonly value: ConstExprIR; readonly postId: NodeId | null } | null = null;
        if (propNode?.kind === "default" && propNode.exact) {
          exactDef = { value: propNode.value, postId: null };
        } else if (propNode?.kind === "pipe") {
          const pipeIn = this.ir.nodes[propNode.in];
          if (pipeIn?.kind === "default" && pipeIn.exact) {
            exactDef = { value: pipeIn.value, postId: propNode.out };
          }
        }
        lines.push(`  {`);
        lines.push(`    const _p = ${optPresenceExpr};`);
        if (trackPresentCount) lines.push(`    if (_p) _kn++;`);
        if (checkNonEnumProps) {
          lines.push(`    if (_p && !Object.prototype.propertyIsEnumerable.call(v, ${keyLit})) _inh = true;`);
        } else if (hasProtoKey && protoKey) {
          lines.push(`    if (_p && !Object.hasOwn(v, ${keyLit})) _inh = true;`);
        }
        if (exactDef) {
          lines.push(`    let _r;`);
          lines.push(`    let _iv;`);
          lines.push(`    if (_p) { _iv = ${readExpr}; _r = ${this.callFn(prop.schema)}(_iv); }`);
          lines.push(
            exactDef.postId !== null
              ? `    else { _r = ${this.callFn(exactDef.postId)}(${jsConstExpr(exactDef.value)}); }`
              : `    else { _r = ${jsConstExpr(exactDef.value)}; }`,
          );
        } else {
          lines.push(`    const _iv = _p ? ${readExpr} : undefined;`);
          lines.push(`    const _r = ${this.callFn(prop.schema)}(_iv);`);
        }
        lines.push(`    if (_r === _ERR) return _prop(${segLit});`);
        if (needsSubValTracking) lines.push(`    ${fVar} = _r; ${pVar} = true; if (!_p || _r !== _iv) _ch = true;`);
        if (needsOutputObj) {
          const stmt = assignProp("_o", prop.key, "_r");
          if (stmt) lines.push(`    ${stmt}`);
        }
        lines.push(`  }`);
      } else {
        // optin === "optional" && optout === undefined (e.g. .catch() or optional().pipe(non-opt))
        lines.push(`  {`);
        lines.push(`    const _p = ${keyLit} in v;`);
        if (trackPresentCount) lines.push(`    if (_p) _kn++;`);
        if (checkNonEnumProps) {
          lines.push(`    if (_p && !Object.prototype.propertyIsEnumerable.call(v, ${keyLit})) _inh = true;`);
        } else if (hasProtoKey && protoKey) {
          lines.push(`    if (_p && !Object.hasOwn(v, ${keyLit})) _inh = true;`);
        }
        lines.push(`    const _iv = _p ? ${readExpr} : undefined;`);
        lines.push(`    const _r = ${this.callFn(prop.schema)}(_iv);`);
        lines.push(`    if (_r === _ERR) return _prop(${segLit});`);
        if (needsSubValTracking) lines.push(`    if (_r !== undefined || _p) { ${fVar} = _r; ${pVar} = true; if (!_p || _r !== _iv) _ch = true; }`);
        if (needsOutputObj) {
          const stmt = assignProp("_o", prop.key, "_r");
          if (stmt) {
            lines.push(
              node.omitUndefinedProps
                ? `    if (_r !== undefined) { ${jsPropAssign("_o", prop.key, "_r")} }`
                : `    if (_r !== undefined || _p) { ${stmt} }`,
            );
          }
        }
        lines.push(`  }`);
      }
    }

    const ks =
      effectiveMode.kind !== "strip" && !useInlineStrictKeyCheck
        ? this.addKeySet(node.properties.map((pr) => pr.key))
        : null;

    const emitMaterializeProps = (targetVar: string): void => {
      for (const [idx, { prop, optin, protoKey, acceptsUndef }] of propMeta.entries()) {
        const fVar = `_f${idx}`;
        const pVar = `_p${idx}`;
        const propNode = this.ir.nodes[prop.schema];
        const alwaysAssigned =
          optin === undefined &&
          !protoKey &&
          !acceptsUndef &&
          !(propNode?.kind === "catch" && propNode.fallbackOnMissing);
        if (alwaysAssigned) {
          lines.push(`  ${jsPropAssign(targetVar, prop.key, fVar)}`);
        } else {
          lines.push(`  if (${pVar}) ${jsPropAssign(targetVar, prop.key, fVar)}`);
        }
      }
    };

    const expectedCount = allRequiredNonProto ? String(activeProps.length) : "_kn";
    const zeroCopyGuardParts: string[] = [`(_pr === Object.prototype || _pr === null)`];
    if (needsInhFlag) zeroCopyGuardParts.push(`!_inh`);
    if (needsSubValTracking) zeroCopyGuardParts.push(`!_ch`);

    const extraKeyLoop = node.ownKeysOnly ? `for (const _k of Object.keys(v))` : `for (const _k in v)`;
    const extraKeySkipExpr = (kVar: string): string => {
      if (node.ownExtraKeys) {
        return `Object.hasOwn(v, ${kVar}) && !${ks}.has(${kVar}) && ${kVar} !== "__proto__" && ${kVar} !== "constructor" && ${kVar} !== "prototype"`;
      }
      return `!${ks}.has(${kVar}) && ${kVar} !== "__proto__"`;
    };

    const declaredKeyNames = new Set(node.properties.map((pr) => pr.key));
    const addOwnExtraZeroCopyGuards = (): void => {
      zeroCopyGuardParts.push(`!Object.hasOwn(v, "__proto__")`);
      if (node.ownExtraKeys) {
        if (!declaredKeyNames.has("constructor")) {
          zeroCopyGuardParts.push(`!Object.hasOwn(v, "constructor")`);
        }
        if (!declaredKeyNames.has("prototype")) {
          zeroCopyGuardParts.push(`!Object.hasOwn(v, "prototype")`);
        }
      }
    };

    if (effectiveMode.kind === "strict") {
      if (useInlineStrictKeyCheck) {
        if (node.properties.length === 0) {
          lines.push(`  ${extraKeyLoop} return _fail("unrecognized keys");`);
          if (needsOutputObj) {
            lines.push(`  return _o;`);
          } else {
            lines.push(`  const _pr = Object.getPrototypeOf(v);`);
            lines.push(`  if (${zeroCopyGuardParts.join(" && ")}) return v;`);
            lines.push(`  return {};`);
          }
        } else {
          const cond = node.properties.map((pr) => `_k !== ${jsString(pr.key)}`).join(" && ");
          if (needsOutputObj) {
            lines.push(`  ${extraKeyLoop} { if (${cond}) return _fail("unrecognized keys"); }`);
            lines.push(`  return _o;`);
          } else {
            lines.push(`  let _kc = 0;`);
            lines.push(`  ${extraKeyLoop} { if (${cond}) return _fail("unrecognized keys"); _kc++; }`);
            lines.push(`  const _pr = Object.getPrototypeOf(v);`);
            lines.push(`  if (${zeroCopyGuardParts.join(" && ")} && _kc === ${expectedCount}) return v;`);
            lines.push(`  const _m = {};`);
            emitMaterializeProps("_m");
            lines.push(`  return _m;`);
          }
        }
      } else if (needsOutputObj) {
        lines.push(`  ${extraKeyLoop} {`);
        lines.push(`    if (!${ks}.has(_k)) return _fail("unrecognized keys");`);
        lines.push(`  }`);
        lines.push(`  return _o;`);
      } else {
        lines.push(`  let _kc = 0;`);
        lines.push(`  ${extraKeyLoop} {`);
        lines.push(`    if (!${ks}.has(_k)) return _fail("unrecognized keys");`);
        lines.push(`    _kc++;`);
        lines.push(`  }`);
        lines.push(`  const _pr = Object.getPrototypeOf(v);`);
        lines.push(`  if (${zeroCopyGuardParts.join(" && ")} && _kc === ${expectedCount}) return v;`);
        lines.push(`  const _m = {};`);
        emitMaterializeProps("_m");
        lines.push(`  return _m;`);
      }
    } else if (effectiveMode.kind === "loose") {
      if (needsOutputObj) {
        lines.push(`  ${extraKeyLoop} {`);
        lines.push(`    if (${extraKeySkipExpr("_k")}) {`);
        lines.push(`      _o[_k] = v[_k];`);
        lines.push(`    }`);
        lines.push(`  }`);
        lines.push(`  return _o;`);
      } else {
        addOwnExtraZeroCopyGuards();
        lines.push(`  const _pr = Object.getPrototypeOf(v);`);
        lines.push(`  if (${zeroCopyGuardParts.join(" && ")}) return v;`);
        lines.push(`  const _m = {};`);
        emitMaterializeProps("_m");
        lines.push(`  ${extraKeyLoop} {`);
        lines.push(`    if (${extraKeySkipExpr("_k")}) _m[_k] = v[_k];`);
        lines.push(`  }`);
        lines.push(`  return _m;`);
      }
    } else if (effectiveMode.kind === "catchall") {
      if (needsOutputObj) {
        lines.push(`  ${extraKeyLoop} {`);
        lines.push(`    if (${extraKeySkipExpr("_k")}) {`);
        lines.push(`      const _cr = ${this.callFn(effectiveMode.schema)}(v[_k]);`);
        lines.push(`      if (_cr === _ERR) return _prop("." + _k);`);
        lines.push(`      _o[_k] = _cr;`);
        lines.push(`    }`);
        lines.push(`  }`);
        lines.push(`  return _o;`);
      } else {
        lines.push(`  let _cm = null;`);
        lines.push(`  ${extraKeyLoop} {`);
        lines.push(`    if (${extraKeySkipExpr("_k")}) {`);
        lines.push(`      const _cv = v[_k];`);
        lines.push(`      const _cr = ${this.callFn(effectiveMode.schema)}(_cv);`);
        lines.push(`      if (_cr === _ERR) return _prop("." + _k);`);
        lines.push(`      if (_cr !== _cv) { if (_cm === null) _cm = new Map(); _cm.set(_k, _cr); }`);
        lines.push(`    }`);
        lines.push(`  }`);
        zeroCopyGuardParts.push(`_cm === null`);
        addOwnExtraZeroCopyGuards();
        lines.push(`  const _pr = Object.getPrototypeOf(v);`);
        lines.push(`  if (${zeroCopyGuardParts.join(" && ")}) return v;`);
        lines.push(`  const _m = {};`);
        emitMaterializeProps("_m");
        lines.push(`  ${extraKeyLoop} {`);
        lines.push(`    if (${extraKeySkipExpr("_k")}) _m[_k] = _cm !== null && _cm.has(_k) ? _cm.get(_k) : v[_k];`);
        lines.push(`  }`);
        lines.push(`  return _m;`);
      }
    } else {
      lines.push(`  return _o;`);
    }

    return lines;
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
        lines.push(...this.emitStringChecks(node.checks, node.lengthUnit === "utf16"));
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
        lines.push(...this.emitNumberChecks(node.checks, node.allowNaN === true));
        lines.push(`  return v;`);
        break;

      case "bigint":
        if (node.coerce) {
          lines.push(`  try { v = BigInt(v); } catch { return _fail("expected bigint"); }`);
        }
        lines.push(`  if (typeof v !== "bigint") return _fail("expected bigint");`);
        lines.push(...this.emitBigIntChecks(node.checks));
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
        lines.push(...this.emitDateChecks(node.checks, node.allowInvalid === true));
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
        lines.push(...this.emitLengthChecks(node.checks));
        if (mut) {
          lines.push(`  const _len = v.length;`);
          lines.push(`  const _out = new Array(_len);`);
          lines.push(`  for (let _i = 0; _i < _len; _i++) {`);
          lines.push(`    const _r = ${this.callFn(node.element)}(v[_i]);`);
          lines.push(`    if (_r === _ERR) return _prop("[" + _i + "]");`);
          lines.push(`    _out[_i] = _r;`);
          lines.push(`  }`);
          lines.push(`  return _out;`);
        } else {
          const checkHoles = mayAcceptUndefined(this.ir.nodes, node.element);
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
          lines.push(...this.emitLengthChecks(node.checks));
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
            if (itemId !== undefined && this.ir.optin[itemId] !== undefined) {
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
            if (itemId !== undefined && this.ir.optout[itemId] === "optional") {
              optoutStart = i;
            } else {
              break;
            }
          }
        }

        const restCanShorten =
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

        if (optinStart < node.items.length || restCanShorten) {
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
        } else {
          const checkHoles =
            node.items.some((itemId) => mayAcceptUndefined(this.ir.nodes, itemId)) ||
            (node.rest !== null && mayAcceptUndefined(this.ir.nodes, node.rest));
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
          const isBlocked = (kVar: string): string =>
            node.skipProtoKeys
              ? `${kVar} === "__proto__" || ${kVar} === "constructor" || ${kVar} === "prototype"`
              : `${kVar} === "__proto__"`;
          if (mut || nonStrict) {
            lines.push(`  const _o = {};`);
            lines.push(`  for (const _k of Object.keys(v)) {`);
            lines.push(`    if (${isBlocked("_k")}) continue;`);
            lines.push(`    let _kr = ${this.callFn(node.key)}(_k);`);
            if (allowNumKeyCoerce) {
              lines.push(`    if (_kr === _ERR && _NUM_KEY_RE.test(_k)) _kr = ${this.callFn(node.key)}(Number(_k));`);
            }
            lines.push(
              skipBadKey
                ? `    if (_kr === _ERR) continue;`
                : `    if (_kr === _ERR) return _prop("." + _k);`,
            );
            lines.push(`    const _ok = String(_kr);`);
            if (!node.skipProtoKeys) {
              lines.push(`    if (${isBlocked("_ok")}) continue;`);
            }
            lines.push(`    const _vr = ${this.callFn(node.value)}(v[_k]);`);
            lines.push(`    if (_vr === _ERR) return _prop("." + _k);`);
            lines.push(`    ${jsDynamicPropAssign("_o", "_ok", "_vr")}`);
            lines.push(`  }`);
            lines.push(`  return _o;`);
          } else {
            lines.push(`  let _skip = false;`);
            lines.push(`  let _cm = null;`);
            lines.push(`  for (const _k of Object.keys(v)) {`);
            lines.push(`    if (${isBlocked("_k")}) { _skip = true; continue; }`);
            lines.push(`    let _kr = ${this.callFn(node.key)}(_k);`);
            if (allowNumKeyCoerce) {
              lines.push(`    if (_kr === _ERR && _NUM_KEY_RE.test(_k)) _kr = ${this.callFn(node.key)}(Number(_k));`);
            }
            lines.push(`    if (_kr === _ERR) return _prop("." + _k);`);
            lines.push(`    const _ok = String(_kr);`);
            if (!node.skipProtoKeys) {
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
              ...this.emitSizeChecks(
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
          lines.push(...this.emitSizeChecks(node.checks, "set", "_out"));
          lines.push(`  return _out;`);
        } else {
          lines.push(...this.emitSizeChecks(node.checks, "set", "v"));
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
              ...this.emitSizeChecks(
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
          lines.push(...this.emitSizeChecks(node.checks, "map", "_out"));
          lines.push(`  return _out;`);
        } else {
          lines.push(...this.emitSizeChecks(node.checks, "map", "v"));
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
          if (node.exact) {
            if (node.nullAsDefault) {
              lines.push(`  if (v === null) return ${jsConstExpr(node.value)};`);
              lines.push(`  const _r = ${defInner}(v);`);
              lines.push(`  if (_r === _ERR) return _ERR;`);
              lines.push(`  return _r === null ? ${jsConstExpr(node.value)} : _r;`);
            } else {
              lines.push(`  return ${defInner}(v);`);
            }
          } else if (node.nullAsDefault) {
            lines.push(`  if (v === undefined || v === null) return ${jsConstExpr(node.value)};`);
            lines.push(`  const _r = ${defInner}(v);`);
            lines.push(`  if (_r === _ERR) return _ERR;`);
            lines.push(`  return _r === undefined || _r === null ? ${jsConstExpr(node.value)} : _r;`);
          } else {
            lines.push(`  if (v === undefined) return ${jsConstExpr(node.value)};`);
            lines.push(`  const _r = ${defInner}(v);`);
            lines.push(`  if (_r === _ERR) return _ERR;`);
            lines.push(`  return _r === undefined ? ${jsConstExpr(node.value)} : _r;`);
          }
        }
        break;

      case "prefault":
        lines.push(`  if (v === undefined) v = ${jsConstExpr(node.value)};`);
        lines.push(`  return ${nonStrict ? this.callNonStrictFn(node.inner) : this.callFn(node.inner)}(v);`);
        break;

      case "catch":
        lines.push(`  const _r = ${this.callFn(node.inner)}(v);`);
        lines.push(`  return _r === _ERR ? ${jsConstExpr(node.value)} : _r;`);
        break;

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

  emit(options: EmitParseOptions): string {
    const runtimeSpecifier = options.runtimeSpecifier ?? "@turboschema/runtime";
    const kind = options.kind ?? "parser";
    const resultStyle = options.resultStyle ?? "turboschema";
    if (resultStyle === "typia") {
      this.runtimeImports.add("_valueAt");
    }

    // Demand-driven emission from rootId: inlined leaf nodes with zero callers are never emitted!
    this.calledFns.add(this.ir.rootId);
    const worklist: Array<{ id: NodeId; nonStrict: boolean }> = [
      { id: this.ir.rootId, nonStrict: false },
    ];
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

    if (resultStyle === "arktype" && kind !== "json") {
      this.runtimeImports.add("ArkTypeErrors");
    }

    const header: string[] = [
      `import { ${Array.from(this.runtimeImports).sort((a, b) => a.localeCompare(b)).join(", ")} } from ${jsString(runtimeSpecifier)};`,
    ];

    if (this.usesNumKeyRegex) {
      header.push(`const _NUM_KEY_RE = /^-?\\d+(?:\\.\\d+)?$/;`);
    }
    for (const [literal, name] of this.regexes) {
      header.push(`const ${name} = ${literal};`);
    }
    for (const [key, name] of this.valueSets) {
      header.push(`const ${name} = new Set([${key}]);`);
    }
    for (const [key, name] of this.keySets) {
      header.push(`const ${name} = new Set([${key}]);`);
    }

    const rootCall = `p_${this.ir.rootId}`;
    let exportsBlock: string;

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
      ? `return _r === _ERR ? { success: false, error: new TurboSchemaError("$" + _errPath, _errMsg) } : { success: true, data: _r };`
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

    return [header.join("\n"), fnBodies.join("\n\n"), exportsBlock].join("\n\n") + "\n";
  }
}

export function emitParserModule(ir: CompiledIR, options: EmitParseOptions = {}): string {
  return new ParseEmitter(ir).emit(options);
}
