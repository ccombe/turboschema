/**
 * Emits a schema-specialized JSON serializer from a CompiledIR.
 *
 * For fixed-shape objects and discriminated unions, this skips object-key
 * enumeration and pre-bakes escaped property names directly into string templates,
 * matching JSON.stringify() output for valid values of the schema.
 */

import type { CompiledIR, ConstExprIR, IRNode, NodeId } from "@turboschema/ir";

export interface EmitStringifyOptions {
  /** Import specifier for zod-opt runtime helpers (default: "@turboschema/zod/runtime"). */
  readonly runtimeSpecifier?: string;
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

function isArrayIndexKey(key: string): number {
  if (key.length === 0 || key.length > 10) return -1;
  if (key === "0") return 0;
  if (key.charCodeAt(0) < 49 || key.charCodeAt(0) > 57) return -1;
  for (let i = 1; i < key.length; i++) {
    const c = key.charCodeAt(i);
    if (c < 48 || c > 57) return -1;
  }
  const n = Number(key);
  return n < 0xffffffff ? n : -1;
}

/**
 * Sorts object properties into ECMAScript OrdinaryOwnPropertyKeys order:
 * canonical array-index keys (0..2^32-2) ascending first, then remaining keys in declaration order.
 */
function orderObjectPropsForJson<T extends { readonly key: string }>(props: ReadonlyArray<T>): T[] {
  const indexProps: Array<{ readonly idx: number; readonly prop: T }> = [];
  const otherProps: T[] = [];
  for (const prop of props) {
    const idx = isArrayIndexKey(prop.key);
    if (idx >= 0) indexProps.push({ idx, prop });
    else otherProps.push(prop);
  }
  if (indexProps.length === 0) return [...props];
  indexProps.sort((a, b) => a.idx - b.idx);
  return [...indexProps.map((e) => e.prop), ...otherProps];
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

/**
 * True if a value valid for `id` may be omitted as an object property by JSON.stringify
 * (i.e. could be `undefined`, a `function`, or a `symbol`), or if its stringifier may return `undefined`.
 */
function canOmitInObject(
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
    case "not_nullable":
    case "function":
    case "custom_check":
    case "custom_transform":
      return true;
    case "builtin_transform":
      return n.op === "parse_json";
    case "literal":
      return n.values.includes(undefined);
    case "nullable":
    case "readonly":
    case "prefault":
    case "nonoptional":
      return canOmitInObject(nodes, n.inner, visited);
    case "exclude":
      return !n.values.includes(undefined) && canOmitInObject(nodes, n.inner, visited);
    case "default":
    case "catch":
      return (
        (n.value.kind === "primitive" && n.value.value === undefined) ||
        canOmitInObject(nodes, n.inner, visited)
      );
    case "pipe": {
      const outNode = nodes[n.out];
      return canOmitInObject(nodes, outNode?.kind === "custom_check" ? n.in : n.out, visited);
    }
    case "object":
      return n.acceptsFunction === true;
    case "union":
      return n.options.some((o) => canOmitInObject(nodes, o, visited));
    case "intersection":
      return canOmitInObject(nodes, n.left, visited) || canOmitInObject(nodes, n.right, visited);
    default:
      return false;
  }
}

/**
 * Checks whether a static ConstExprIR (from .default() or .catch()) has a compatible
 * runtime shape with the wrapped IRNode so specialized serialization is guaranteed safe.
 */
function isConstCompatibleWithNode(
  nodes: ReadonlyArray<IRNode>,
  expr: ConstExprIR,
  targetId: NodeId,
  visited = new Set<NodeId>(),
): boolean {
  if (expr.kind === "closure") return false;
  if (visited.has(targetId)) return false;
  visited.add(targetId);
  const n = nodes[targetId];
  if (!n) return false;

  switch (n.kind) {
    case "any":
    case "unknown":
      return true;
    case "not_nullable":
      return !(expr.kind === "primitive" && (expr.value === null || expr.value === undefined));
    case "builtin_transform":
      if (n.op === "number_from_string") return expr.kind === "primitive" && typeof expr.value === "number";
      if (n.op === "date_from_string" || n.op === "date_from_number") return expr.kind === "date";
      return true;
    case "string":
      return expr.kind === "primitive" && typeof expr.value === "string";
    case "number":
    case "nan":
      return expr.kind === "primitive" && typeof expr.value === "number";
    case "boolean":
      return expr.kind === "primitive" && typeof expr.value === "boolean";
    case "null":
      return expr.kind === "primitive" && expr.value === null;
    case "undefined":
    case "void":
      return expr.kind === "primitive" && expr.value === undefined;
    case "bigint":
      return expr.kind === "primitive" && typeof expr.value === "bigint";
    case "date":
      return expr.kind === "date";
    case "literal":
      return (
        expr.kind === "primitive" &&
        n.values.some((v) => Object.is(v, expr.value))
      );
    case "enum":
      return (
        expr.kind === "primitive" &&
        (typeof expr.value === "string" || typeof expr.value === "number") &&
        n.values.includes(expr.value)
      );
    case "array":
      return (
        expr.kind === "array" &&
        expr.items.every((item) => isConstCompatibleWithNode(nodes, item, n.element, new Set(visited)))
      );
    case "tuple":
      if (expr.kind !== "array") return false;
      if (n.rest === null && expr.items.length !== n.items.length) return false;
      if (expr.items.length < n.items.length) return false;
      return expr.items.every((item, i) => {
        const subId = i < n.items.length ? n.items[i] : n.rest;
        return subId !== undefined && subId !== null && isConstCompatibleWithNode(nodes, item, subId, new Set(visited));
      });
    case "object": {
      if (expr.kind !== "object") return false;
      if (n.mode.kind === "loose" || n.mode.kind === "catchall") return true;
      const activeKeys = new Set(
        n.properties.filter((p) => p.key !== "__proto__").map((p) => p.key),
      );
      const entryMap = new Map(expr.entries);
      for (const [k] of expr.entries) {
        if (!activeKeys.has(k)) return false;
      }
      for (const prop of n.properties) {
        if (prop.key === "__proto__") continue;
        const val = entryMap.get(prop.key);
        if (val === undefined) {
          if (!canOmitInObject(nodes, prop.schema)) return false;
        } else if (!isConstCompatibleWithNode(nodes, val, prop.schema, new Set(visited))) {
          return false;
        }
      }
      return true;
    }
    case "record":
      return (
        expr.kind === "object" &&
        expr.entries.every(([, v]) => isConstCompatibleWithNode(nodes, v, n.value, new Set(visited)))
      );
    case "optional":
      return (
        (expr.kind === "primitive" && expr.value === undefined) ||
        isConstCompatibleWithNode(nodes, expr, n.inner, visited)
      );
    case "nullable":
      return (
        (expr.kind === "primitive" && expr.value === null) ||
        isConstCompatibleWithNode(nodes, expr, n.inner, visited)
      );
    case "nonoptional":
    case "readonly":
    case "prefault":
    case "exclude":
      return isConstCompatibleWithNode(nodes, expr, n.inner, visited);
    case "default":
    case "catch":
      return isConstCompatibleWithNode(nodes, expr, n.inner, visited);
    case "pipe": {
      const outNode = nodes[n.out];
      return isConstCompatibleWithNode(
        nodes,
        expr,
        outNode?.kind === "custom_check" ? n.in : n.out,
        visited,
      );
    }
    case "union":
      return n.options.some((opt) => isConstCompatibleWithNode(nodes, expr, opt, new Set(visited)));
    default:
      return false;
  }
}

function emitInlineExpr(
  nodes: ReadonlyArray<IRNode>,
  id: NodeId,
  expr: string,
  usedStr: () => void,
  markCalled: (targetId: NodeId) => void,
): string {
  const n = nodes[id];
  if (!n) {
    markCalled(id);
    return `s_${id}(${expr})`;
  }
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
      markCalled(id);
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
        return `(Number.isFinite(${expr}) ? "" + ${expr} : "null")`;
      }
      markCalled(id);
      return `s_${id}(${expr})`;
    }
    default:
      markCalled(id);
      return `s_${id}(${expr})`;
  }
}

function emitArrayElementExpr(
  nodes: ReadonlyArray<IRNode>,
  id: NodeId,
  expr: string,
  usedStr: () => void,
  markCalled: (targetId: NodeId) => void,
): string {
  const raw = emitInlineExpr(nodes, id, expr, usedStr, markCalled);
  if (canOmitInObject(nodes, id)) {
    return `((_e) => _e === undefined ? "null" : _e)(${raw})`;
  }
  return raw;
}

export function emitStringifierModule(ir: CompiledIR, options: EmitStringifyOptions = {}): string {
  const runtimeSpecifier = options.runtimeSpecifier ?? "@turboschema/runtime";
  let usesStr = false;
  const markStr = () => {
    usesStr = true;
  };

  const emitted = new Map<NodeId, string>();
  const queued = new Set<NodeId>([ir.rootId]);
  const worklist: NodeId[] = [ir.rootId];
  const markCalled = (targetId: NodeId) => {
    if (!queued.has(targetId)) {
      queued.add(targetId);
      worklist.push(targetId);
    }
  };

  while (worklist.length > 0) {
    const id = worklist.pop();
    if (id === undefined || emitted.has(id)) continue;
    const node = ir.nodes[id];
    if (!node) continue;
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
        lines.push(`  return Number.isNaN(v.getTime()) ? "null" : '"' + v.toISOString() + '"';`);
        break;
      case "builtin_transform":
        if (node.op === "number_from_string") {
          lines.push(`  return Number.isFinite(v) ? "" + v : "null";`);
        } else if (node.op === "date_from_string" || node.op === "date_from_number") {
          lines.push(`  return Number.isNaN(v.getTime()) ? "null" : '"' + v.toISOString() + '"';`);
        } else {
          lines.push(`  return JSON.stringify(v);`);
        }
        break;
      case "literal":
      case "enum":
      case "function":
      case "custom_check":
      case "custom_transform":
        lines.push(`  return JSON.stringify(v);`);
        break;
      case "optional":
        lines.push(`  return v === undefined ? undefined : ${emitInlineExpr(ir.nodes, node.inner, "v", markStr, markCalled)};`);
        break;
      case "nullable":
        lines.push(`  return v === null ? "null" : ${emitInlineExpr(ir.nodes, node.inner, "v", markStr, markCalled)};`);
        break;
      case "nonoptional":
      case "readonly":
      case "prefault":
      case "exclude":
        lines.push(`  return ${emitInlineExpr(ir.nodes, node.inner, "v", markStr, markCalled)};`);
        break;
      case "default":
      case "catch":
        if (isConstCompatibleWithNode(ir.nodes, node.value, node.inner)) {
          lines.push(`  return ${emitInlineExpr(ir.nodes, node.inner, "v", markStr, markCalled)};`);
        } else {
          lines.push(`  return JSON.stringify(v);`);
        }
        break;
      case "pipe": {
        const outNode = ir.nodes[node.out];
        const target = outNode?.kind === "custom_check" ? node.in : node.out;
        lines.push(`  return ${emitInlineExpr(ir.nodes, target, "v", markStr, markCalled)};`);
        break;
      }
      case "object": {
        if (
          node.mode.kind === "loose" ||
          node.mode.kind === "catchall" ||
          (node.preserveObjectIdentity && node.properties.some((p) => p.key === "__proto__"))
        ) {
          lines.push(`  return JSON.stringify(v);`);
          break;
        }
        if (node.preserveObjectIdentity) {
          lines.push(
            `  if (typeof v === "function" || Array.isArray(v) || typeof v.toJSON === "function" || Object.getPrototypeOf(v) !== Object.prototype) return JSON.stringify(v);`,
          );
        } else if (node.acceptsArray || node.acceptsFunction) {
          lines.push(
            `  if (typeof v === "function" || Array.isArray(v) || typeof v.toJSON === "function") return JSON.stringify(v);`,
          );
        }
        const rawActiveProps = node.preserveRef
          ? node.properties
          : node.properties.filter((p) => p.key !== "__proto__");
        const activeProps = orderObjectPropsForJson(rawActiveProps);
        const isYupObj = node.yupObject !== undefined;
        if (activeProps.length === 0) {
          lines.push(`  return "{}";`);
          break;
        }
        const isSafeReq = (p: (typeof activeProps)[number]): boolean =>
          !isYupObj && !node.preserveObjectIdentity && !canOmitInObject(ir.nodes, p.schema) && !PROTO_KEYS.has(p.key);
        const allRequiredSafe =
          !isYupObj && !node.preserveObjectIdentity && activeProps.every(isSafeReq);
        if (allRequiredSafe) {
          const exprs: string[] = [];
          for (let i = 0; i < activeProps.length; i++) {
            const p = activeProps[i];
            if (!p) continue;
            const prefix = (i === 0 ? "{" : ",") + JSON.stringify(p.key) + ":";
            const valExpr = emitInlineExpr(ir.nodes, p.schema, jsPropAccess("v", p.key), markStr, markCalled);
            exprs.push(`${jsString(prefix)} + ${valExpr}`);
          }
          lines.push(`  return ${exprs.join(" + ")} + "}";`);
        } else if (node.preserveObjectIdentity && activeProps.every((p) => !canOmitInObject(ir.nodes, p.schema) && !PROTO_KEYS.has(p.key))) {
          const nonEnumGuard = activeProps
            .map((p) => `!Object.prototype.propertyIsEnumerable.call(v, ${jsString(p.key)})`)
            .join(" || ");
          lines.push(`  if (${nonEnumGuard}) return JSON.stringify(v);`);
          const exprs: string[] = [];
          for (let i = 0; i < activeProps.length; i++) {
            const p = activeProps[i];
            if (!p) continue;
            const prefix = (i === 0 ? "{" : ",") + JSON.stringify(p.key) + ":";
            const valExpr = emitInlineExpr(ir.nodes, p.schema, jsPropAccess("v", p.key), markStr, markCalled);
            exprs.push(`${jsString(prefix)} + ${valExpr}`);
          }
          lines.push(`  return ${exprs.join(" + ")} + "}";`);
        } else {
          // Fold any leading required non-proto properties into a single initial expression
          let leading = 0;
          while (leading < activeProps.length) {
            const p = activeProps[leading];
            if (!p || !isSafeReq(p)) break;
            leading++;
          }
          const hasLeading = leading > 0;
          if (hasLeading) {
            const initParts: string[] = [];
            for (let i = 0; i < leading; i++) {
              const p = activeProps[i];
              if (!p) continue;
              const prefix = (i === 0 ? "{" : ",") + JSON.stringify(p.key) + ":";
              const valExpr = emitInlineExpr(ir.nodes, p.schema, jsPropAccess("v", p.key), markStr, markCalled);
              initParts.push(`${jsString(prefix)} + ${valExpr}`);
            }
            lines.push(`  let _s = ${initParts.join(" + ")};`);
          } else {
            lines.push(`  let _s = "{";`);
            lines.push(`  let _sep = "";`);
          }
          for (let i = leading; i < activeProps.length; i++) {
            const p = activeProps[i];
            if (!p) continue;
            const keyLit = jsString(p.key);
            const access = jsPropAccess("v", p.key);
            const keyPrefix = jsString((hasLeading ? "," : "") + JSON.stringify(p.key) + ":");
            const sepExpr = hasLeading ? "" : "_sep + ";
            const setSep = hasLeading ? "" : ' _sep = ",";';
            const maybeOmit = canOmitInObject(ir.nodes, p.schema);
            const isProto = PROTO_KEYS.has(p.key);
            if (isYupObj || maybeOmit || isProto || node.preserveObjectIdentity) {
              const innerNode = ir.nodes[p.schema];
              const targetId = innerNode?.kind === "optional" ? innerNode.inner : p.schema;
              const valExpr = emitInlineExpr(ir.nodes, targetId, "_fv", markStr, markCalled);
              const read = isYupObj || node.preserveObjectIdentity
                ? `Object.prototype.propertyIsEnumerable.call(v, ${keyLit}) ? ${access} : undefined`
                : isProto
                  ? `Object.hasOwn(v, ${keyLit}) ? ${access} : undefined`
                  : access;
              lines.push(`  {`);
              lines.push(`    const _fv = ${read};`);
              lines.push(`    if (_fv !== undefined && typeof _fv !== "function" && typeof _fv !== "symbol") {`);
              if (canOmitInObject(ir.nodes, targetId)) {
                lines.push(`      const _js = ${valExpr};`);
                lines.push(`      if (_js !== undefined) { _s += ${sepExpr}${keyPrefix} + _js;${setSep} }`);
              } else {
                lines.push(`      _s += ${sepExpr}${keyPrefix} + ${valExpr};${setSep}`);
              }
              lines.push(`    }`);
              lines.push(`  }`);
            } else {
              const valExpr = emitInlineExpr(ir.nodes, p.schema, access, markStr, markCalled);
              lines.push(`  _s += ${sepExpr}${keyPrefix} + ${valExpr};${setSep}`);
            }
          }
          lines.push(`  return _s + "}";`);
        }
        break;
      }
      case "array": {
        const wrapSparse = (vExpr: string, expr: string): string =>
          node.preserveSparseHoles !== undefined ? `(${vExpr} === undefined ? "null" : ${expr})` : expr;
        const firstExpr = wrapSparse("v[0]", emitArrayElementExpr(ir.nodes, node.element, "v[0]", markStr, markCalled));
        const elExpr = wrapSparse("v[_i]", emitArrayElementExpr(ir.nodes, node.element, "v[_i]", markStr, markCalled));
        lines.push(`  const _len = v.length;`);
        lines.push(`  if (_len === 0) return "[]";`);
        lines.push(`  let _s = "[" + ${firstExpr};`);
        lines.push(`  for (let _i = 1; _i < _len; _i++) _s += "," + ${elExpr};`);
        lines.push(`  return _s + "]";`);
        break;
      }
      case "tuple": {
        if (node.items.length === 0 && node.rest === null) {
          lines.push(`  return "[]";`);
          break;
        }
        const canShorten =
          !node.exactLength && node.items.some((itemId) => ir.optin[itemId] !== undefined);
        if (node.rest === null && !canShorten) {
          const parts = node.items.map((itemId, i) => {
            const raw = emitArrayElementExpr(ir.nodes, itemId, `v[${i}]`, markStr, markCalled);
            return node.exactLength ? `(v[${i}] === undefined ? "null" : ${raw})` : raw;
          });
          lines.push(`  return "[" + ${parts.join(` + "," + `)} + "]";`);
        } else {
          lines.push(`  return JSON.stringify(v);`);
        }
        break;
      }
      case "record": {
        if (node.preserveInvalidKeys) {
          lines.push(`  return JSON.stringify(v);`);
          break;
        }
        markStr();
        const valExpr = emitInlineExpr(ir.nodes, node.value, "_rv", markStr, markCalled);
        const mayOmitVal = canOmitInObject(ir.nodes, node.value);
        lines.push(`  let _s = "{";`);
        lines.push(`  let _sep = "";`);
        lines.push(`  for (const _k in v) {`);
        lines.push(`    if (!Object.hasOwn(v, _k)) continue;`);
        lines.push(`    const _rv = v[_k];`);
        lines.push(`    if (_rv === undefined || typeof _rv === "function" || typeof _rv === "symbol") continue;`);
        if (mayOmitVal) {
          lines.push(`    const _js = ${valExpr};`);
          lines.push(`    if (_js === undefined) continue;`);
          lines.push(`    _s += _sep + _str(_k) + ":" + _js;`);
        } else {
          lines.push(`    _s += _sep + _str(_k) + ":" + ${valExpr};`);
        }
        lines.push(`    _sep = ",";`);
        lines.push(`  }`);
        lines.push(`  return _s + "}";`);
        break;
      }
      case "union": {
        if (node.discriminator) {
          const disc = node.discriminator;
          lines.push(`  if (typeof v !== "object" || v === null) return JSON.stringify(v);`);
          lines.push(`  switch (${jsPropAccess("v", disc.key)}) {`);
          for (const c of disc.cases) {
            markCalled(c.target);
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
    emitted.set(id, lines.join("\n"));
  }

  const fns: string[] = [];
  for (let id = 0; id < ir.nodes.length; id++) {
    const fn = emitted.get(id);
    if (fn !== undefined) fns.push(fn);
  }

  const parts: string[] = [];
  if (usesStr) {
    parts.push(`import { _str } from ${jsString(runtimeSpecifier)};`);
  }
  parts.push(fns.join("\n\n"));
  parts.push(`export function stringify(v) {\n  return s_${ir.rootId}(v);\n}\n\nexport default stringify;`);
  return parts.join("\n\n") + "\n";
}
