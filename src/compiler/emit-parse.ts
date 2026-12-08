/**
 * Emits standalone, zero-eval, zero-Zod JavaScript parser code from a CompiledIR.
 *
 * Uses a single module-level failure sentinel (_ERR) with lazy error-path unwinding
 * (_prop): happy paths allocate zero wrapper objects and zero path strings.
 * Pure strict containers run zero-copy, and pure primitive leaf checks are inlined
 * directly into object/array/tuple validators with dead helper elimination.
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
} from "./ir.ts";

export interface EmitParseOptions {
  /** Import specifier for zod-opt runtime helpers (default: "zod-opt/runtime"). */
  readonly runtimeSpecifier?: string;
  /** Target export kind: "parser" (compile) or "json" (compileJson). */
  readonly kind?: "parser" | "json";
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
  return `if (${keyExpr} === "__proto__") Object.defineProperty(${objExpr}, "__proto__", { value: ${valExpr}, enumerable: true, configurable: true, writable: true }); else ${objExpr}[${keyExpr}] = ${valExpr};`;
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
      (c.format === "safeint" || c.format === "int32" || c.format === "uint32"),
  );
}

/**
 * True if node can validly accept `undefined` or replace `undefined` via default/prefault/catch.
 */
function mayAcceptMissing(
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
    case "undefined":
    case "void":
    case "any":
    case "unknown":
    case "default":
    case "prefault":
    case "catch":
      return true;
    case "string":
    case "number":
    case "bigint":
    case "boolean":
    case "date":
      return n.coerce;
    case "literal":
      return n.values.includes(undefined);
    case "readonly":
    case "nullable":
      return mayAcceptMissing(nodes, n.inner, visited);
    case "pipe":
      return mayAcceptMissing(nodes, n.in, visited);
    case "union":
      return n.options.some((opt) => mayAcceptMissing(nodes, opt, visited));
    case "intersection":
      return (
        mayAcceptMissing(nodes, n.left, visited) &&
        mayAcceptMissing(nodes, n.right, visited)
      );
    default:
      return false;
  }
}

class ParseEmitter {
  private readonly ir: CompiledIR;
  private readonly runtimeImports = new Set<string>([
    "_ERR",
    "_errPath",
    "_errMsg",
    "_fail",
    "ZodOptError",
  ]);
  private readonly regexes = new Map<string, string>();
  private readonly valueSets = new Map<string, string>();
  private readonly keySets = new Map<string, string>();
  private readonly calledFns = new Set<NodeId>();
  private readonly emittedFns = new Map<NodeId, string>();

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

  /**
   * Emits a pure fail-expression for an inlined leaf check.
   * When `propSegExpr` is provided, sets _errMsg and unwinds the property segment immediately.
   */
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
        const lines: string[] = [
          `${indent}if (typeof ${vVar} !== "string") ${this.failStmt('"expected string"', propSegExpr)}`,
        ];
        for (const c of node.checks) {
          switch (c.kind) {
            case "min_length":
              lines.push(`${indent}if (${vVar}.length < ${c.min}) ${this.failStmt(`"string length < ${c.min}"`, propSegExpr)}`);
              break;
            case "max_length":
              lines.push(`${indent}if (${vVar}.length > ${c.max}) ${this.failStmt(`"string length > ${c.max}"`, propSegExpr)}`);
              break;
            case "length_equals":
              lines.push(`${indent}if (${vVar}.length !== ${c.length}) ${this.failStmt(`"string length !== ${c.length}"`, propSegExpr)}`);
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
              lines.push(`${indent}if (!${reName}.test(${vVar})) ${this.failStmt(jsString(`invalid ${c.format}`), propSegExpr)}`);
              break;
            }
            case "jwt": {
              this.runtimeImports.add("_checkJwt");
              const alg = c.alg !== undefined ? jsString(c.alg) : "undefined";
              lines.push(`${indent}if (!_checkJwt(${vVar}, ${alg})) ${this.failStmt('"invalid jwt"', propSegExpr)}`);
              break;
            }
            case "url":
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
        if (!hasIntFmt) {
          lines.push(
            `${indent}if (typeof ${vVar} !== "number" || !Number.isFinite(${vVar})) ${this.failStmt('"expected finite number"', propSegExpr)}`,
          );
        } else {
          lines.push(
            `${indent}if (typeof ${vVar} !== "number") ${this.failStmt('"expected finite number"', propSegExpr)}`,
          );
        }
        for (const c of node.checks) {
          switch (c.kind) {
            case "format":
              switch (c.format) {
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
              const op = c.inclusive ? "<" : "<=";
              const cmp = c.inclusive ? ">=" : ">";
              lines.push(`${indent}if (${vVar} ${op} ${jsPrimitive(c.value)}) ${this.failStmt(`"expected number ${cmp} ${c.value}"`, propSegExpr)}`);
              break;
            }
            case "lt": {
              const op = c.inclusive ? ">" : ">=";
              const cmp = c.inclusive ? "<=" : "<";
              lines.push(`${indent}if (${vVar} ${op} ${jsPrimitive(c.value)}) ${this.failStmt(`"expected number ${cmp} ${c.value}"`, propSegExpr)}`);
              break;
            }
            case "multiple_of":
              this.runtimeImports.add("_floatSafeRemainder");
              lines.push(`${indent}if (_floatSafeRemainder(${vVar}, ${jsPrimitive(c.value)}) !== 0) ${this.failStmt(`"expected multiple of ${c.value}"`, propSegExpr)}`);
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

  private emitStringChecks(checks: ReadonlyArray<StringCheckIR>): string[] {
    const lines: string[] = [];
    for (const c of checks) {
      switch (c.kind) {
        case "min_length":
          lines.push(`  if (v.length < ${c.min}) return _fail("string length < ${c.min}");`);
          break;
        case "max_length":
          lines.push(`  if (v.length > ${c.max}) return _fail("string length > ${c.max}");`);
          break;
        case "length_equals":
          lines.push(`  if (v.length !== ${c.length}) return _fail("string length !== ${c.length}");`);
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
          lines.push(`  if (!${reName}.test(v)) return _fail(${jsString(`invalid ${c.format}`)});`);
          break;
        }
        case "url": {
          this.runtimeImports.add("_checkUrl");
          const proto = c.protocol ? this.addRegex(c.protocol) : "undefined";
          const host = c.hostname ? this.addRegex(c.hostname) : "undefined";
          const norm = c.normalize ? "true" : "false";
          lines.push(
            `  { const _u = _checkUrl(v, ${proto}, ${host}, ${norm}); if (_u === null) return _fail("invalid url"); v = _u; }`,
          );
          break;
        }
        case "jwt": {
          this.runtimeImports.add("_checkJwt");
          const alg = c.alg !== undefined ? jsString(c.alg) : "undefined";
          lines.push(`  if (!_checkJwt(v, ${alg})) return _fail("invalid jwt");`);
          break;
        }
        case "overwrite":
          lines.push(`  v = v.${c.op}();`);
          break;
      }
    }
    return lines;
  }

  private emitNumberChecks(checks: ReadonlyArray<NumberCheckIR>): string[] {
    const lines: string[] = [];
    for (const c of checks) {
      switch (c.kind) {
        case "format":
          switch (c.format) {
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
          const op = c.inclusive ? "<" : "<=";
          const cmp = c.inclusive ? ">=" : ">";
          lines.push(`  if (v ${op} ${jsPrimitive(c.value)}) return _fail("expected number ${cmp} ${c.value}");`);
          break;
        }
        case "lt": {
          const op = c.inclusive ? ">" : ">=";
          const cmp = c.inclusive ? "<=" : "<";
          lines.push(`  if (v ${op} ${jsPrimitive(c.value)}) return _fail("expected number ${cmp} ${c.value}");`);
          break;
        }
        case "multiple_of":
          this.runtimeImports.add("_floatSafeRemainder");
          lines.push(
            `  if (_floatSafeRemainder(v, ${jsPrimitive(c.value)}) !== 0) return _fail("expected multiple of ${c.value}");`,
          );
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

  private emitDateChecks(checks: ReadonlyArray<DateCheckIR>): string[] {
    if (checks.length === 0) return [];
    const lines = [`  const _t = v.getTime();`];
    for (const c of checks) {
      if (c.kind === "gt") {
        const op = c.inclusive ? "<" : "<=";
        lines.push(`  if (_t ${op} ${c.valueMs}) return _fail("date too early");`);
      } else {
        const op = c.inclusive ? ">" : ">=";
        lines.push(`  if (_t ${op} ${c.valueMs}) return _fail("date too late");`);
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

  private emitSizeChecks(checks: ReadonlyArray<SizeCheckIR>, label: string): string[] {
    const lines: string[] = [];
    for (const c of checks) {
      switch (c.kind) {
        case "min_size":
          lines.push(`  if (v.size < ${c.min}) return _fail("${label} size < ${c.min}");`);
          break;
        case "max_size":
          lines.push(`  if (v.size > ${c.max}) return _fail("${label} size > ${c.max}");`);
          break;
        case "size_equals":
          lines.push(`  if (v.size !== ${c.size}) return _fail("${label} size !== ${c.size}");`);
          break;
      }
    }
    return lines;
  }

  private emitNodeFn(id: NodeId, node: IRNode): string {
    const mut = this.ir.mutates[id] === true;
    const lines: string[] = [`function p_${id}(v) {`];

    switch (node.kind) {
      case "string":
        if (node.coerce) {
          lines.push(`  try { v = String(v); } catch { return _fail("expected string"); }`);
        }
        lines.push(`  if (typeof v !== "string") return _fail("expected string");`);
        lines.push(...this.emitStringChecks(node.checks));
        lines.push(`  return v;`);
        break;

      case "number":
        if (node.coerce) {
          lines.push(`  try { v = Number(v); } catch { return _fail("expected number"); }`);
        }
        if (isIntegerNumberFormat(node.checks)) {
          lines.push(`  if (typeof v !== "number") return _fail("expected finite number");`);
        } else {
          lines.push(`  if (typeof v !== "number" || !Number.isFinite(v)) return _fail("expected finite number");`);
        }
        lines.push(...this.emitNumberChecks(node.checks));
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
          lines.push(`  v = Boolean(v);`);
        }
        lines.push(`  if (typeof v !== "boolean") return _fail("expected boolean");`);
        lines.push(`  return v;`);
        break;

      case "date":
        if (node.coerce) {
          lines.push(`  try { v = new Date(v); } catch { return _fail("expected date"); }`);
        }
        lines.push(`  if (!(v instanceof Date) || Number.isNaN(v.getTime())) return _fail("expected valid Date");`);
        lines.push(...this.emitDateChecks(node.checks));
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
        lines.push(`  if (typeof v !== "object" || v === null || Array.isArray(v)) return _fail("expected object");`);

        const needsOutputObj = mut;
        if (needsOutputObj) {
          lines.push(`  const _o = {};`);
        }

        const propMeta = node.properties.map((prop) => ({
          prop,
          required: !mayAcceptMissing(this.ir.nodes, prop.schema),
          protoKey: PROTO_KEYS.has(prop.key),
        }));
        const allRequired = propMeta.every((m) => m.required);

        if (node.mode.kind === "strict" && !allRequired) {
          lines.push(`  let _kn = 0;`);
        }

        if (node.properties.length > 0 || node.mode.kind === "catchall") {
          this.useProp();
        }

        for (const [idx, { prop, required, protoKey }] of propMeta.entries()) {
          const keyLit = jsString(prop.key);
          const segLit = jsString(`.${prop.key}`);
          const readExpr = jsPropAccess("v", prop.key);
          const fVar = `_f${idx}`;

          // Fast path: strictly required non-proto key with pure inlineable leaf!
          const inlineLines =
            required && !protoKey
              ? this.tryEmitInlineLeaf(prop.schema, fVar, "  ", segLit)
              : null;

          if (inlineLines) {
            lines.push(`  const ${fVar} = ${readExpr};`);
            lines.push(...inlineLines);
            if (node.mode.kind === "strict" && !allRequired) {
              lines.push(`  _kn++;`);
            }
            if (needsOutputObj) {
              lines.push(`  ${jsPropAssign("_o", prop.key, fVar)}`);
            }
            continue;
          }

          // Fast path: pure optional leaf (`z.string().optional()` etc.)
          const propNode = this.ir.nodes[prop.schema];
          const optInlineLines =
            !protoKey &&
            propNode?.kind === "optional" &&
            this.ir.mutates[propNode.inner] !== true
              ? this.tryEmitInlineLeaf(propNode.inner, fVar, "    ", segLit)
              : null;

          if (optInlineLines) {
            lines.push(`  if (Object.hasOwn(v, ${keyLit})) {`);
            if (node.mode.kind === "strict" && !allRequired) {
              lines.push(`    _kn++;`);
            }
            lines.push(`    const ${fVar} = ${readExpr};`);
            lines.push(`    if (${fVar} !== undefined) {`);
            lines.push(...optInlineLines.map((l) => `  ${l}`));
            lines.push(`    }`);
            if (needsOutputObj) {
              lines.push(`    ${jsPropAssign("_o", prop.key, fVar)}`);
            }
            lines.push(`  }`);
            continue;
          }

          // Fast path: strictly required non-proto key calling a sub-parser (no `else` branch!)
          if (required && !protoKey) {
            lines.push(`  const ${fVar} = ${this.callFn(prop.schema)}(${readExpr});`);
            lines.push(`  if (${fVar} === _ERR) return _prop(${segLit});`);
            if (node.mode.kind === "strict" && !allRequired) {
              lines.push(`  _kn++;`);
            }
            if (needsOutputObj) {
              lines.push(`  ${jsPropAssign("_o", prop.key, fVar)}`);
            }
            continue;
          }

          // General path (optional / default / proto key)
          lines.push(`  if (Object.hasOwn(v, ${keyLit})) {`);
          if (node.mode.kind === "strict" && !allRequired) {
            lines.push(`    _kn++;`);
          }
          lines.push(`    const _r = ${this.callFn(prop.schema)}(${readExpr});`);
          lines.push(`    if (_r === _ERR) return _prop(${segLit});`);
          if (needsOutputObj) {
            lines.push(`    ${jsPropAssign("_o", prop.key, "_r")}`);
          }
          lines.push(`  } else {`);
          lines.push(`    const _r = ${this.callFn(prop.schema)}(undefined);`);
          lines.push(`    if (_r === _ERR) return _prop(${segLit});`);
          if (needsOutputObj) {
            lines.push(`    if (_r !== undefined) { ${jsPropAssign("_o", prop.key, "_r")} }`);
          }
          lines.push(`  }`);
        }

        if (node.mode.kind === "strict") {
          const expectedCount = allRequired ? String(node.properties.length) : "_kn";
          lines.push(`  if (Object.keys(v).length !== ${expectedCount}) return _fail("unrecognized keys");`);
        } else if (node.mode.kind === "loose" && needsOutputObj) {
          const ks = this.addKeySet(node.properties.map((pr) => pr.key));
          lines.push(`  for (const _k in v) {`);
          lines.push(`    if (Object.hasOwn(v, _k) && !${ks}.has(_k)) {`);
          lines.push(`      ${jsDynamicPropAssign("_o", "_k", "v[_k]")}`);
          lines.push(`    }`);
          lines.push(`  }`);
        } else if (node.mode.kind === "catchall") {
          const ks = this.addKeySet(node.properties.map((pr) => pr.key));
          lines.push(`  for (const _k in v) {`);
          lines.push(`    if (Object.hasOwn(v, _k) && !${ks}.has(_k)) {`);
          lines.push(`      const _cr = ${this.callFn(node.mode.schema)}(v[_k]);`);
          lines.push(`      if (_cr === _ERR) return _prop("." + _k);`);
          if (needsOutputObj) {
            lines.push(`      ${jsDynamicPropAssign("_o", "_k", "_cr")}`);
          }
          lines.push(`    }`);
          lines.push(`  }`);
        }

        lines.push(needsOutputObj ? `  return _o;` : `  return v;`);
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
          const inlineEl = this.tryEmitInlineLeaf(node.element, "_el", "    ", '"[" + _i + "]"');
          lines.push(`  for (let _i = 0, _len = v.length; _i < _len; _i++) {`);
          if (inlineEl) {
            lines.push(`    const _el = v[_i];`);
            lines.push(...inlineEl);
          } else {
            lines.push(`    if (${this.callFn(node.element)}(v[_i]) === _ERR) return _prop("[" + _i + "]");`);
          }
          lines.push(`  }`);
          lines.push(`  return v;`);
        }
        break;
      }

      case "tuple": {
        if (node.items.length > 0 || node.rest !== null) this.useProp();
        lines.push(`  if (!Array.isArray(v)) return _fail("expected tuple");`);
        if (node.rest === null) {
          lines.push(`  if (v.length !== ${node.items.length}) return _fail("expected tuple of length ${node.items.length}");`);
        } else {
          lines.push(`  if (v.length < ${node.items.length}) return _fail("expected tuple of length >= ${node.items.length}");`);
        }
        if (mut) {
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
          for (let i = 0; i < node.items.length; i++) {
            const itemId = node.items[i];
            if (itemId === undefined) continue;
            const tVar = `_t${i}`;
            const inlineItem = this.tryEmitInlineLeaf(itemId, tVar, "  ", `"[${i}]"`);
            if (inlineItem) {
              lines.push(`  const ${tVar} = v[${i}];`);
              lines.push(...inlineItem);
            } else {
              lines.push(`  if (${this.callFn(itemId)}(v[${i}]) === _ERR) return _prop("[${i}]");`);
            }
          }
          if (node.rest !== null) {
            lines.push(`  for (let _i = ${node.items.length}; _i < v.length; _i++) {`);
            lines.push(`    if (${this.callFn(node.rest)}(v[_i]) === _ERR) return _prop("[" + _i + "]");`);
            lines.push(`  }`);
          }
          lines.push(`  return v;`);
        }
        break;
      }

      case "record": {
        this.useProp();
        lines.push(`  if (typeof v !== "object" || v === null) return _fail("expected record object");`);
        lines.push(`  { const _pr = Object.getPrototypeOf(v); if (_pr !== Object.prototype && _pr !== null) return _fail("expected plain record object"); }`);
        if (node.requiredKeys !== null && node.requiredKeys.length > 0) {
          for (const reqKey of node.requiredKeys) {
            lines.push(
              `  if (!Object.hasOwn(v, ${jsString(reqKey)})) { _fail("missing required record key"); return _prop(${jsString(`.${reqKey}`)}); }`,
            );
          }
        }
        if (mut) {
          lines.push(`  const _o = {};`);
          lines.push(`  for (const _k in v) {`);
          lines.push(`    if (!Object.hasOwn(v, _k)) continue;`);
          lines.push(`    const _kr = ${this.callFn(node.key)}(_k);`);
          lines.push(`    if (_kr === _ERR) return _prop("." + _k);`);
          lines.push(`    const _vr = ${this.callFn(node.value)}(v[_k]);`);
          lines.push(`    if (_vr === _ERR) return _prop("." + _k);`);
          lines.push(`    ${jsDynamicPropAssign("_o", "String(_kr)", "_vr")}`);
          lines.push(`  }`);
          lines.push(`  return _o;`);
        } else {
          lines.push(`  for (const _k in v) {`);
          lines.push(`    if (!Object.hasOwn(v, _k)) continue;`);
          lines.push(`    if (${this.callFn(node.key)}(_k) === _ERR) return _prop("." + _k);`);
          lines.push(`    if (${this.callFn(node.value)}(v[_k]) === _ERR) return _prop("." + _k);`);
          lines.push(`  }`);
          lines.push(`  return v;`);
        }
        break;
      }

      case "set": {
        this.useProp();
        lines.push(`  if (!(v instanceof Set)) return _fail("expected Set");`);
        lines.push(...this.emitSizeChecks(node.checks, "set"));
        if (mut) {
          lines.push(`  const _out = new Set();`);
          lines.push(`  let _i = 0;`);
          lines.push(`  for (const _item of v) {`);
          lines.push(`    const _r = ${this.callFn(node.value)}(_item);`);
          lines.push(`    if (_r === _ERR) return _prop("[" + _i + "]");`);
          lines.push(`    _out.add(_r);`);
          lines.push(`    _i++;`);
          lines.push(`  }`);
          lines.push(`  return _out;`);
        } else {
          lines.push(`  let _i = 0;`);
          lines.push(`  for (const _item of v) {`);
          lines.push(`    if (${this.callFn(node.value)}(_item) === _ERR) return _prop("[" + _i + "]");`);
          lines.push(`    _i++;`);
          lines.push(`  }`);
          lines.push(`  return v;`);
        }
        break;
      }

      case "map": {
        this.useProp();
        lines.push(`  if (!(v instanceof Map)) return _fail("expected Map");`);
        lines.push(...this.emitSizeChecks(node.checks, "map"));
        if (mut) {
          lines.push(`  const _out = new Map();`);
          lines.push(`  for (const [_mk, _mv] of v) {`);
          lines.push(`    const _kr = ${this.callFn(node.key)}(_mk);`);
          lines.push(`    if (_kr === _ERR) return _prop(".<key>");`);
          lines.push(`    const _vr = ${this.callFn(node.value)}(_mv);`);
          lines.push(`    if (_vr === _ERR) return _prop("[" + String(_mk) + "]");`);
          lines.push(`    _out.set(_kr, _vr);`);
          lines.push(`  }`);
          lines.push(`  return _out;`);
        } else {
          lines.push(`  for (const [_mk, _mv] of v) {`);
          lines.push(`    if (${this.callFn(node.key)}(_mk) === _ERR) return _prop(".<key>");`);
          lines.push(`    if (${this.callFn(node.value)}(_mv) === _ERR) return _prop("[" + String(_mk) + "]");`);
          lines.push(`  }`);
          lines.push(`  return v;`);
        }
        break;
      }

      case "optional":
        lines.push(`  if (v === undefined) return undefined;`);
        lines.push(`  return ${this.callFn(node.inner)}(v);`);
        break;

      case "nullable":
        lines.push(`  if (v === null) return null;`);
        lines.push(`  return ${this.callFn(node.inner)}(v);`);
        break;

      case "nonoptional":
        lines.push(`  if (v === undefined) return _fail("expected non-undefined");`);
        lines.push(`  return ${this.callFn(node.inner)}(v);`);
        break;

      case "readonly":
        lines.push(`  const _r = ${this.callFn(node.inner)}(v);`);
        lines.push(`  if (_r === _ERR) return _ERR;`);
        lines.push(`  return typeof _r === "object" && _r !== null ? Object.freeze(_r) : _r;`);
        break;

      case "default":
        lines.push(`  if (v === undefined) return ${jsConstExpr(node.value)};`);
        lines.push(`  return ${this.callFn(node.inner)}(v);`);
        break;

      case "prefault":
        lines.push(`  if (v === undefined) v = ${jsConstExpr(node.value)};`);
        lines.push(`  return ${this.callFn(node.inner)}(v);`);
        break;

      case "catch":
        lines.push(`  const _r = ${this.callFn(node.inner)}(v);`);
        lines.push(`  return _r === _ERR ? ${jsConstExpr(node.value)} : _r;`);
        break;

      case "union": {
        if (node.discriminator) {
          this.useProp();
          const disc = node.discriminator;
          const segLit = jsString(`.${disc.key}`);
          lines.push(`  if (typeof v !== "object" || v === null || Array.isArray(v)) return _fail("expected object");`);
          lines.push(`  if (!Object.hasOwn(v, ${jsString(disc.key)})) { _fail("missing discriminator"); return _prop(${segLit}); }`);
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

      case "intersection":
        this.runtimeImports.add("_mergeValues");
        lines.push(`  const _l = ${this.callFn(node.left)}(v);`);
        lines.push(`  if (_l === _ERR) return _ERR;`);
        lines.push(`  const _r = ${this.callFn(node.right)}(v);`);
        lines.push(`  if (_r === _ERR) return _ERR;`);
        lines.push(`  const _m = _mergeValues(_l, _r);`);
        lines.push(`  if (_m === _ERR) return _fail("intersection values could not be merged");`);
        lines.push(`  return _m;`);
        break;

      case "pipe":
        lines.push(`  const _a = ${this.callFn(node.in)}(v);`);
        lines.push(`  if (_a === _ERR) return _ERR;`);
        lines.push(`  return ${this.callFn(node.out)}(_a);`);
        break;
    }

    lines.push(`}`);
    return lines.join("\n");
  }

  emit(options: EmitParseOptions): string {
    const runtimeSpecifier = options.runtimeSpecifier ?? "zod-opt/runtime";
    const kind = options.kind ?? "parser";

    // Demand-driven emission from rootId: inlined leaf nodes with zero callers are never emitted!
    this.calledFns.add(this.ir.rootId);
    const worklist: NodeId[] = [this.ir.rootId];
    while (worklist.length > 0) {
      const id = worklist.pop();
      if (id === undefined || this.emittedFns.has(id)) continue;
      const node = this.ir.nodes[id];
      if (!node) continue;
      const before = this.calledFns.size;
      const body = this.emitNodeFn(id, node);
      this.emittedFns.set(id, body);
      if (this.calledFns.size > before) {
        for (const nextId of this.calledFns) {
          if (!this.emittedFns.has(nextId)) worklist.push(nextId);
        }
      }
    }

    const fnBodies: string[] = [];
    for (let id = 0; id < this.ir.nodes.length; id++) {
      const body = this.emittedFns.get(id);
      if (body !== undefined) fnBodies.push(body);
    }

    const header: string[] = [
      `import { ${Array.from(this.runtimeImports).sort((a, b) => a.localeCompare(b)).join(", ")} } from ${jsString(runtimeSpecifier)};`,
    ];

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

    if (kind === "json") {
      exportsBlock = `export function parse(json) {
  let _parsed;
  try {
    _parsed = JSON.parse(json);
  } catch (err) {
    throw new ZodOptError("$", err instanceof Error ? "invalid JSON: " + err.message : "invalid JSON", { cause: err });
  }
  const _r = ${rootCall}(_parsed);
  if (_r === _ERR) throw new ZodOptError("$" + _errPath, _errMsg);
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
    } else {
      exportsBlock = `export function parse(v) {
  const _r = ${rootCall}(v);
  if (_r === _ERR) throw new ZodOptError("$" + _errPath, _errMsg);
  return _r;
}

export function safeParse(v) {
  const _r = ${rootCall}(v);
  return _r === _ERR ? { ok: false, path: "$" + _errPath, message: _errMsg } : { ok: true, value: _r };
}

export function is(v) {
  return ${rootCall}(v) !== _ERR;
}

export default { parse, safeParse, is };`;
    }

    return [header.join("\n"), fnBodies.join("\n\n"), exportsBlock].join("\n\n") + "\n";
  }
}

export function emitParserModule(ir: CompiledIR, options: EmitParseOptions = {}): string {
  return new ParseEmitter(ir).emit(options);
}
