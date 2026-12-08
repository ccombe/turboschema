import type {
  ClosureIR,
  CompiledIR,
  ConstExprIR,
  IRNode,
  NodeId,
  NumberCheckIR,
  ObjectModeIR,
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

export function jsConstExpr(
  expr: ConstExprIR,
  refClosure?: (c: ClosureIR) => string,
): string {
  switch (expr.kind) {
    case "primitive":
      return jsPrimitive(expr.value);
    case "date":
      return `new Date(${expr.ms})`;
    case "array":
      return `[${expr.items.map((item) => jsConstExpr(item, refClosure)).join(", ")}]`;
    case "object": {
      if (expr.entries.length === 0) return "{}";
      const hasProto = expr.entries.some(([k]) => k === "__proto__");
      if (!hasProto) {
        const props = expr.entries
          .map(([k, v]) => `${jsString(k)}: ${jsConstExpr(v, refClosure)}`)
          .join(", ");
        return `{ ${props} }`;
      }
      const stmts = expr.entries
        .map(([k, v]) => jsPropAssign("_d", k, jsConstExpr(v, refClosure)))
        .join(" ");
      return `(() => { const _d = {}; ${stmts} return _d; })()`;
    }
    case "closure": {
      if (refClosure) return `${refClosure(expr.closure)}()`;
      return expr.closure.kind === "inline"
        ? `(${expr.closure.source})()`
        : `_c${expr.closure.index}()`;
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
    case "custom_check":
    case "custom_transform":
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

export interface YupObjectEmitHooks {
  readonly ir: CompiledIR;
  readonly callFn: (id: NodeId) => string;
  readonly addKeySet: (keys: ReadonlyArray<string>) => string;
  readonly useProp: () => void;
  readonly useRuntime: (name: string) => void;
  readonly tryEmitInlineLeaf: (
    id: NodeId,
    vVar: string,
    indent: string,
    propSegExpr?: string,
  ) => string[] | null;
}

function unwrapYupCoreNode(nodes: ReadonlyArray<IRNode>, id: NodeId): IRNode | undefined {
  let cur: IRNode | undefined = nodes[id];
  const seen = new Set<NodeId>();
  while (cur) {
    let nextId: NodeId | undefined;
    if (
      cur.kind === "optional" ||
      cur.kind === "nullable" ||
      cur.kind === "default" ||
      cur.kind === "prefault" ||
      cur.kind === "exclude"
    ) {
      nextId = cur.inner;
    } else if (cur.kind === "pipe") {
      nextId = cur.in;
    } else {
      return cur;
    }
    if (seen.has(nextId)) return undefined;
    seen.add(nextId);
    cur = nodes[nextId];
  }
  return undefined;
}

function emitYupFnCastMutatesStmt(
  propSchemaId: NodeId,
  hooks: YupObjectEmitHooks,
): string | null {
  const core = unwrapYupCoreNode(hooks.ir.nodes, propSchemaId);
  if (!core) return null;
  switch (core.kind) {
    case "string": {
      const overwrites = core.checks.filter(
        (c): c is Extract<typeof c, { kind: "overwrite" }> => c.kind === "overwrite",
      );
      if (!core.coerce && overwrites.length === 0) return null;
      const steps: string[] = [];
      if (core.coerce) {
        hooks.useRuntime("_yupCoerceString");
        steps.push(`let _c = _yupCoerceString(_iv);`);
      } else {
        steps.push(`let _c = _iv;`);
      }
      if (overwrites.length > 0) {
        const ops = overwrites
          .map((o) =>
            o.op === "trim"
              ? `_c = _c.trim();`
              : o.op === "toLowerCase"
                ? `_c = _c.toLowerCase();`
                : o.op === "toUpperCase"
                  ? `_c = _c.toUpperCase();`
                  : "",
          )
          .filter(Boolean)
          .join(" ");
        if (ops) steps.push(`if (typeof _c === "string") { ${ops} }`);
      }
      steps.push(`if (_c !== _iv) _fc = true;`);
      return steps.join(" ");
    }
    case "number":
      if (!core.coerce) return null;
      hooks.useRuntime("_yupCoerceNumber");
      return `if (_yupCoerceNumber(_iv) !== _iv) _fc = true;`;
    case "boolean":
      if (!core.coerce) return null;
      hooks.useRuntime("_yupCoerceBoolean");
      return `if (_yupCoerceBoolean(_iv) !== _iv) _fc = true;`;
    case "date":
      if (!core.coerce) return null;
      hooks.useRuntime("_yupCoerceDate");
      return `if (_yupCoerceDate(_iv) !== _iv) _fc = true;`;
    case "array":
    case "tuple":
      return `if (Array.isArray(_iv)) { const _r = ${hooks.callFn(propSchemaId)}(_iv); if (_r !== _ERR && _r !== _iv) _fc = true; }`;
    case "object":
      return `if (typeof _iv === "function") { if (${hooks.callFn(propSchemaId)}(_iv) !== _iv) _fc = true; } else if (Object.prototype.toString.call(_iv) === "[object Object]") { const _r = ${hooks.callFn(propSchemaId)}(_iv); if (_r !== _ERR && _r !== _iv) _fc = true; }`;
    default:
      return null;
  }
}

/**
 * Emits exact Yup v1 ObjectSchema validation / cast semantics:
 *  - Accepts `[object Object]` or `typeof v === "function"`
 *  - Strict mode: validates fields on plain objects, checks own unknown keys when exact/noUnknown,
 *    skips field validation on functions, and returns `v` zero-copy without cloning
 *  - Non-strict validate & cast: tracks `isChanged` matching Yup's `ObjectSchema._cast`,
 *    omits undefined declared fields, copies only own enumerable unknown keys (`Object.keys(v)`),
 *    returns `v` unchanged when `!isChanged` (preserving non-enumerable props & function identity),
 *    and skips field validation on functions that `_cast` leaves unchanged.
 */
export function emitYupObjectBody(
  node: Extract<IRNode, { kind: "object" }>,
  effectiveMode: ObjectModeIR,
  hooks: YupObjectEmitHooks,
): string[] {
  const yupMode = node.yupObject;
  const activeProps = node.properties.filter((p) => p.key !== "__proto__");
  if (activeProps.length > 0) hooks.useProp();

  const lines: string[] = [
    `  if (Object.prototype.toString.call(v) !== "[object Object]" && typeof v !== "function") return _fail("expected object");`,
  ];

  const needKeySet =
    effectiveMode.kind === "strict" ||
    effectiveMode.kind === "strip" ||
    effectiveMode.kind === "loose";
  const ks = needKeySet && activeProps.length > 0 ? hooks.addKeySet(activeProps.map((p) => p.key)) : null;
  const isUnknownCond = ks ? `!${ks}.has(_k)` : "true";

  if (yupMode === "strict") {
    if (effectiveMode.kind === "strict") {
      lines.push(`  for (const _k of Object.keys(v)) { if (${isUnknownCond}) return _fail("unrecognized keys"); }`);
    }
    lines.push(`  if (typeof v === "function") return v;`);
    for (const [idx, prop] of activeProps.entries()) {
      const keyLit = jsString(prop.key);
      const segLit = jsString(`.${prop.key}`);
      const readExpr = jsPropAccess("v", prop.key);
      const optin = hooks.ir.optin[prop.schema];
      const protoKey = PROTO_KEYS.has(prop.key);
      const acceptsUndef = mayAcceptUndefined(hooks.ir.nodes, prop.schema);
      const inlineLines =
        optin === undefined && !protoKey && !acceptsUndef
          ? hooks.tryEmitInlineLeaf(prop.schema, `_f${idx}`, "  ", segLit)
          : null;
      if (inlineLines) {
        lines.push(`  const _f${idx} = ${readExpr};`);
        lines.push(...inlineLines);
      } else {
        lines.push(`  { const _r = ${hooks.callFn(prop.schema)}(${keyLit} in v ? ${readExpr} : undefined); if (_r === _ERR) return _prop(${segLit}); }`);
      }
    }
    lines.push(`  return v;`);
    return lines;
  }

  // Non-strict validate or cast mode
  if (yupMode === "validate") {
    const defaultKeys = new Set(node.yupFnDefaultKeys ?? []);
    const strictFieldKeys = new Set(node.yupStrictFieldKeys ?? []);
    lines.push(`  if (typeof v === "function") {`);
    if (effectiveMode.kind === "strict") {
      lines.push(`    for (const _k of Object.keys(v)) { if (${isUnknownCond}) return _fail("unrecognized keys"); }`);
    }
    lines.push(`    let _fc = false;`);
    if (effectiveMode.kind === "strip") {
      lines.push(`    for (const _k of Object.keys(v)) { if (${isUnknownCond}) { _fc = true; break; } }`);
    }
    for (const prop of activeProps) {
      if (strictFieldKeys.has(prop.key)) continue;
      const keyLit = jsString(prop.key);
      const readExpr = jsPropAccess("v", prop.key);
      const hasDef = defaultKeys.has(prop.key);
      const castStmt = emitYupFnCastMutatesStmt(prop.schema, hooks);
      if (!hasDef && !castStmt) {
        lines.push(`    if (!_fc && (${keyLit} in v) && ${readExpr} === undefined) _fc = true;`);
      } else {
        lines.push(`    if (!_fc) {`);
        lines.push(`      const _ex = ${keyLit} in v;`);
        lines.push(`      const _iv = _ex ? ${readExpr} : undefined;`);
        if (hasDef) {
          lines.push(`      if (_iv === undefined) { _fc = true; }`);
        } else {
          lines.push(`      if (_iv === undefined) { if (_ex) _fc = true; }`);
        }
        if (castStmt) {
          lines.push(`      else { ${castStmt} }`);
        }
        lines.push(`    }`);
      }
    }
    lines.push(`    if (!_fc) return v;`);
    lines.push(`  }`);
  }

  const protoRejectKeys = new Set(node.yupProtoRejectKeys ?? []);
  lines.push(`  const _o = {};`);
  lines.push(`  let _ch = false;`);

  for (const [idx, prop] of activeProps.entries()) {
    const keyLit = jsString(prop.key);
    const segLit = jsString(`.${prop.key}`);
    const readExpr = jsPropAccess("v", prop.key);
    const optin = hooks.ir.optin[prop.schema];
    const protoKey = PROTO_KEYS.has(prop.key);
    const acceptsUndef = mayAcceptUndefined(hooks.ir.nodes, prop.schema);
    const propMut = hooks.ir.mutates[prop.schema] === true;
    const inlineLines =
      optin === undefined && !protoKey && !acceptsUndef && !propMut
        ? hooks.tryEmitInlineLeaf(prop.schema, `_f${idx}`, "  ", segLit)
        : null;
    if (inlineLines) {
      lines.push(`  const _f${idx} = ${readExpr};`);
      lines.push(...inlineLines);
      lines.push(`  ${jsPropAssign("_o", prop.key, `_f${idx}`)}`);
    } else {
      lines.push(`  {`);
      lines.push(`    const _ex = ${keyLit} in v;`);
      lines.push(`    const _iv = _ex ? ${readExpr} : undefined;`);
      lines.push(`    const _r = ${hooks.callFn(prop.schema)}(_iv);`);
      lines.push(`    if (_r === _ERR) return _prop(${segLit});`);
      if (yupMode === "validate" && protoRejectKeys.has(prop.key)) {
        lines.push(`    if (_r !== undefined) { ${jsPropAssign("_o", prop.key, "_r")} if (!_ex || _r !== _iv) _ch = true; } else { _fail("invalid inherited property"); return _prop(${segLit}); }`);
      } else if (yupMode === "validate" && protoKey) {
        lines.push(`    if (_r !== undefined) { ${jsPropAssign("_o", prop.key, "_r")} if (!_ex || _r !== _iv) _ch = true; } else { _ch = true; }`);
      } else {
        lines.push(`    if (_r !== undefined) { ${jsPropAssign("_o", prop.key, "_r")} if (!_ex || _r !== _iv) _ch = true; } else if (_ex) { _ch = true; }`);
      }
      lines.push(`  }`);
    }
  }

  if (effectiveMode.kind === "strict") {
    lines.push(`  for (const _k of Object.keys(v)) { if (${isUnknownCond}) return _fail("unrecognized keys"); }`);
  } else if (effectiveMode.kind === "strip") {
    lines.push(`  if (!_ch) { for (const _k of Object.keys(v)) { if (${isUnknownCond}) { _ch = true; break; } } }`);
  } else if (effectiveMode.kind === "loose") {
    lines.push(`  for (const _k of Object.keys(v)) { if (${isUnknownCond} && _k !== "__proto__") _o[_k] = v[_k]; }`);
  }

  lines.push(`  return _ch ? _o : v;`);
  return lines;
}
