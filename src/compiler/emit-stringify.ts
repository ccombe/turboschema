/**
 * Emits a schema-specialized JSON serializer from a CompiledIR.
 *
 * For fixed-shape objects and discriminated unions, this skips object-key
 * enumeration and pre-bakes escaped property names directly into string templates,
 * matching JSON.stringify() output for valid values of the schema.
 */

import type { CompiledIR, IRNode, NodeId } from "./ir.ts";

export interface EmitStringifyOptions {
  /** Import specifier for zod-opt runtime helpers (default: "zod-opt/runtime"). */
  readonly runtimeSpecifier?: string;
}

function jsString(s: string): string {
  return JSON.stringify(s);
}

function jsPropAccess(objExpr: string, key: string): string {
  if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) && key !== "__proto__") {
    return `${objExpr}.${key}`;
  }
  return `${objExpr}[${jsString(key)}]`;
}

function canBeUndefined(nodes: ReadonlyArray<IRNode>, id: NodeId, visited = new Set<NodeId>()): boolean {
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
      return true;
    case "readonly":
    case "default":
    case "prefault":
    case "catch":
      return canBeUndefined(nodes, n.inner, visited);
    case "union":
      return n.options.some((o) => canBeUndefined(nodes, o, visited));
    default:
      return false;
  }
}

function emitInlineExpr(nodes: ReadonlyArray<IRNode>, id: NodeId, expr: string, usedStr: () => void): string {
  const n = nodes[id];
  if (!n) return `s_${id}(${expr})`;
  switch (n.kind) {
    case "string":
      usedStr();
      return `_str(${expr})`;
    case "number":
      return `(Number.isFinite(${expr}) ? "" + ${expr} : "null")`;
    case "boolean":
      return `(${expr} ? "true" : "false")`;
    case "null":
      return `"null"`;
    case "literal": {
      if (n.values.length === 1) {
        const v = n.values[0];
        if (typeof v === "string" || typeof v === "number" || typeof v === "boolean" || v === null) {
          return jsString(JSON.stringify(v));
        }
      }
      return `s_${id}(${expr})`;
    }
    case "enum": {
      // If every enum value is a clean JSON-safe string (no quotes/backslashes/control chars),
      // wrapping in quotes is guaranteed exact with zero escaping!
      const allSafeStrings =
        n.values.length > 0 &&
        n.values.every((v): v is string => typeof v === "string" && !/["\\\u0000-\u001f\ud800-\udfff]/.test(v));
      if (allSafeStrings) {
        return `('"' + ${expr} + '"')`;
      }
      if (n.values.length > 0 && n.values.every((v) => typeof v === "number")) {
        return `("" + ${expr})`;
      }
      return `s_${id}(${expr})`;
    }
    default:
      return `s_${id}(${expr})`;
  }
}

export function emitStringifierModule(ir: CompiledIR, options: EmitStringifyOptions = {}): string {
  const runtimeSpecifier = options.runtimeSpecifier ?? "zod-opt/runtime";
  let usesStr = false;
  const markStr = () => {
    usesStr = true;
  };

  const fns: string[] = [];

  for (const [id, node] of ir.nodes.entries()) {
    const lines: string[] = [`function s_${id}(v) {`];

    switch (node.kind) {
      case "string":
        markStr();
        lines.push(`  return _str(v);`);
        break;
      case "number":
        lines.push(`  return Number.isFinite(v) ? "" + v : "null";`);
        break;
      case "boolean":
        lines.push(`  return v ? "true" : "false";`);
        break;
      case "null":
        lines.push(`  return "null";`);
        break;
      case "date":
        lines.push(`  return '"' + v.toISOString() + '"';`);
        break;
      case "literal":
      case "enum":
        lines.push(`  return JSON.stringify(v);`);
        break;
      case "optional":
        lines.push(`  return v === undefined ? "null" : ${emitInlineExpr(ir.nodes, node.inner, "v", markStr)};`);
        break;
      case "nullable":
        lines.push(`  return v === null ? "null" : ${emitInlineExpr(ir.nodes, node.inner, "v", markStr)};`);
        break;
      case "nonoptional":
      case "readonly":
      case "default":
      case "prefault":
      case "catch":
        lines.push(`  return ${emitInlineExpr(ir.nodes, node.inner, "v", markStr)};`);
        break;
      case "pipe":
        lines.push(`  return ${emitInlineExpr(ir.nodes, node.out, "v", markStr)};`);
        break;
      case "object": {
        if (node.mode.kind === "loose" || node.mode.kind === "catchall") {
          lines.push(`  return JSON.stringify(v);`);
          break;
        }
        if (node.properties.length === 0) {
          lines.push(`  return "{}";`);
          break;
        }
        const allRequired = node.properties.every((p) => !canBeUndefined(ir.nodes, p.schema));
        if (allRequired) {
          const parts = node.properties.map((p) => {
            const keyPrefix = JSON.stringify(p.key) + ":";
            const valExpr = emitInlineExpr(ir.nodes, p.schema, jsPropAccess("v", p.key), markStr);
            return `${jsString(keyPrefix)} + ${valExpr}`;
          });
          lines.push(`  return "{" + ${parts.join(` + "," + `)} + "}";`);
        } else {
          lines.push(`  let _s = "{";`);
          lines.push(`  let _sep = "";`);
          for (const p of node.properties) {
            const access = jsPropAccess("v", p.key);
            const keyPrefix = jsString(JSON.stringify(p.key) + ":");
            const maybeUndef = canBeUndefined(ir.nodes, p.schema);
            if (maybeUndef) {
              const innerNode = ir.nodes[p.schema];
              const targetId = innerNode?.kind === "optional" ? innerNode.inner : p.schema;
              const valExpr = emitInlineExpr(ir.nodes, targetId, "_fv", markStr);
              lines.push(`  { const _fv = ${access}; if (_fv !== undefined) { _s += _sep + ${keyPrefix} + ${valExpr}; _sep = ","; } }`);
            } else {
              const valExpr = emitInlineExpr(ir.nodes, p.schema, access, markStr);
              lines.push(`  _s += _sep + ${keyPrefix} + ${valExpr}; _sep = ",";`);
            }
          }
          lines.push(`  return _s + "}";`);
        }
        break;
      }
      case "array": {
        const elExpr = emitInlineExpr(ir.nodes, node.element, "v[_i]", markStr);
        lines.push(`  const _len = v.length;`);
        lines.push(`  if (_len === 0) return "[]";`);
        lines.push(`  let _s = "[" + ${emitInlineExpr(ir.nodes, node.element, "v[0]", markStr)};`);
        lines.push(`  for (let _i = 1; _i < _len; _i++) _s += "," + ${elExpr};`);
        lines.push(`  return _s + "]";`);
        break;
      }
      case "tuple": {
        if (node.items.length === 0 && node.rest === null) {
          lines.push(`  return "[]";`);
          break;
        }
        if (node.rest === null) {
          const parts = node.items.map((itemId, i) =>
            emitInlineExpr(ir.nodes, itemId, `v[${i}]`, markStr),
          );
          lines.push(`  return "[" + ${parts.join(` + "," + `)} + "]";`);
        } else {
          lines.push(`  return JSON.stringify(v);`);
        }
        break;
      }
      case "record": {
        markStr();
        const valExpr = emitInlineExpr(ir.nodes, node.value, "v[_k]", markStr);
        lines.push(`  let _s = "{";`);
        lines.push(`  let _sep = "";`);
        lines.push(`  for (const _k in v) {`);
        lines.push(`    if (!Object.hasOwn(v, _k)) continue;`);
        lines.push(`    if (v[_k] === undefined) continue;`);
        lines.push(`    _s += _sep + _str(_k) + ":" + ${valExpr};`);
        lines.push(`    _sep = ",";`);
        lines.push(`  }`);
        lines.push(`  return _s + "}";`);
        break;
      }
      case "union": {
        if (node.discriminator) {
          const disc = node.discriminator;
          lines.push(`  switch (${jsPropAccess("v", disc.key)}) {`);
          for (const c of disc.cases) {
            const lit =
              c.value === null
                ? "null"
                : typeof c.value === "string"
                  ? jsString(c.value)
                  : String(c.value);
            lines.push(`    case ${lit}: return s_${c.target}(v);`);
          }
          lines.push(`    default: return JSON.stringify(v);`);
          lines.push(`  }`);
        } else {
          lines.push(`  return JSON.stringify(v);`);
        }
        break;
      }
      default:
        lines.push(`  return JSON.stringify(v);`);
        break;
    }

    lines.push(`}`);
    fns.push(lines.join("\n"));
  }

  const parts: string[] = [];
  if (usesStr) {
    parts.push(`import { _str } from ${jsString(runtimeSpecifier)};`);
  }
  parts.push(fns.join("\n\n"));
  parts.push(`export function stringify(v) {\n  return s_${ir.rootId}(v);\n}\n\nexport default stringify;`);
  return parts.join("\n\n") + "\n";
}
