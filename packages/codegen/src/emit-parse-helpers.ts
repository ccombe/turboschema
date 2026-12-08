import type {
  ConstExprIR,
  IRNode,
  NodeId,
  NumberCheckIR,
  PrimitiveLiteral,
  RegexSpec,
} from "@turboschema/ir";

export const PROTO_KEYS = new Set<string>([
  "__proto__",
  "constructor",
  "toString",
  "valueOf",
  "hasOwnProperty",
  "isPrototypeOf",
  "propertyIsEnumerable",
  "toLocaleString",
]);

export function jsString(s: string): string {
  return JSON.stringify(s);
}

export function jsPropAccess(objExpr: string, key: string): string {
  if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) && key !== "__proto__") {
    return `${objExpr}.${key}`;
  }
  return `${objExpr}[${jsString(key)}]`;
}

export function jsPropAssign(objExpr: string, key: string, valExpr: string): string {
  if (key === "__proto__") {
    return `Object.defineProperty(${objExpr}, "__proto__", { value: ${valExpr}, enumerable: true, configurable: true, writable: true });`;
  }
  return `${jsPropAccess(objExpr, key)} = ${valExpr};`;
}

export function jsDynamicPropAssign(objExpr: string, keyExpr: string, valExpr: string): string {
  return `if (${keyExpr} !== "__proto__") ${objExpr}[${keyExpr}] = ${valExpr};`;
}

export function jsPrimitive(val: PrimitiveLiteral): string {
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

export function jsConstExpr(expr: ConstExprIR): string {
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

export function jsRegexLiteral(spec: RegexSpec): string {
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

export function isIntegerNumberFormat(checks: ReadonlyArray<NumberCheckIR>): boolean {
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
export function mayAcceptUndefined(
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
export function canRejectKeys(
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
