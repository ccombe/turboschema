import type { CompiledIR, ConstExprIR, IRNode, NodeId } from "@turboschema/ir";
import {
  PROTO_KEYS,
  jsConstExpr,
  jsPropAccess,
  jsPropAssign,
  jsString,
  mayAcceptUndefined,
} from "./emit-parse-helpers.js";

export interface ArkObjectEmitHooks {
  readonly ir: CompiledIR;
  callFn(id: NodeId): string;
  addKeySet(keys: ReadonlyArray<string>): string;
  useProp(): void;
  useArkClone(): void;
  tryEmitInlineLeaf(
    id: NodeId,
    valExpr: string,
    indent: string,
    propSeg?: string,
  ): string[] | null;
}

/**
 * Emits an identity-preserving object parser body matching ArkType semantics:
 * - Preserves input identity/prototype/kind (Array, Date, Function, null-proto, inherited/non-enum props)
 *   whenever no property value changes, no default is applied, and no undeclared own key is deleted.
 * - Validates both declared and undeclared `"__proto__"` keys accurately without prototype pollution.
 * - Clones lazily via `_arkClone(v)` only when mutating a property, inserting a default, or deleting keys.
 * - Runs `inner` on missing-key defaults when `parseDefault: true`.
 */
export function emitIdentityPreservingObjectBody(
  hooks: ArkObjectEmitHooks,
  node: Extract<IRNode, { kind: "object" }>,
  mut: boolean,
  suppressStrict: boolean,
): string[] {
  const objGuard = node.acceptsFunction
    ? `  if ((typeof v !== "object" || v === null) && typeof v !== "function") return _fail("expected object");`
    : `  if (typeof v !== "object" || v === null) return _fail("expected object");`;
  const lines: string[] = [objGuard];

  const effectiveMode =
    suppressStrict && node.mode.kind === "strict" ? ({ kind: "strip" } as const) : node.mode;
  const mayClone =
    mut ||
    effectiveMode.kind === "strip" ||
    (effectiveMode.kind === "catchall" && hooks.ir.mutates[effectiveMode.schema] === true);

  if (mayClone) {
    hooks.useArkClone();
    lines.push(`  let _o = v;`);
  }

  if (node.properties.length > 0 || effectiveMode.kind === "catchall") {
    hooks.useProp();
  }

  const emitWriteProp = (indent: string, key: string, valExpr: string): string =>
    `${indent}${jsPropAssign("_o", key, valExpr)}`;

  const emitEnsureClone = (indent: string): string => `${indent}if (_o === v) _o = _arkClone(v);`;

  for (const [idx, prop] of node.properties.entries()) {
    const optin = hooks.ir.optin[prop.schema];
    const protoKey = PROTO_KEYS.has(prop.key);
    const acceptsUndef = mayAcceptUndefined(hooks.ir.nodes, prop.schema);
    const keyLit = jsString(prop.key);
    const segLit = jsString(`.${prop.key}`);
    const readExpr = jsPropAccess("v", prop.key);
    const fVar = `_f${idx}`;
    const propNode = hooks.ir.nodes[prop.schema];

    // Fast path: required non-proto inline leaf rejecting undefined (never mutates)
    const inlineLines =
      optin === undefined && !protoKey && !acceptsUndef
        ? hooks.tryEmitInlineLeaf(prop.schema, fVar, "  ", segLit)
        : null;
    if (inlineLines) {
      lines.push(`  const ${fVar} = ${readExpr};`);
      lines.push(...inlineLines);
      continue;
    }

    if (optin === undefined) {
      // Required property: must satisfy `key in v` (also guards proto keys & undefined-accepting types)
      if (acceptsUndef || protoKey) {
        lines.push(`  if (!(${keyLit} in v)) { _fail("missing required key"); return _prop(${segLit}); }`);
      }
      lines.push(`  {`);
      lines.push(`    const _iv = ${readExpr};`);
      lines.push(`    const _r = ${hooks.callFn(prop.schema)}(_iv);`);
      lines.push(`    if (_r === _ERR) return _prop(${segLit});`);
      if (mayClone && hooks.ir.mutates[prop.schema] === true) {
        lines.push(`    if (!Object.is(_r, _iv)) {`);
        lines.push(emitEnsureClone("      "));
        lines.push(emitWriteProp("      ", prop.key, "_r"));
        lines.push(`    }`);
      }
      lines.push(`  }`);
    } else if (optin === "optional") {
      lines.push(`  if (${keyLit} in v) {`);
      lines.push(`    const _iv = ${readExpr};`);
      lines.push(`    const _r = ${hooks.callFn(prop.schema)}(_iv);`);
      lines.push(`    if (_r === _ERR) return _prop(${segLit});`);
      if (mayClone && hooks.ir.mutates[prop.schema] === true) {
        lines.push(`    if (!Object.is(_r, _iv)) {`);
        lines.push(emitEnsureClone("      "));
        lines.push(emitWriteProp("      ", prop.key, "_r"));
        lines.push(`    }`);
      }
      lines.push(`  }`);
    } else {
      // Exact default property (`optin === "defaulted"`)
      let exactDef: {
        readonly value: ConstExprIR;
        readonly innerId: NodeId | null;
        readonly postId: NodeId | null;
      } | null = null;
      if (propNode?.kind === "default" && propNode.exact) {
        exactDef = {
          value: propNode.value,
          innerId: propNode.parseDefault ? propNode.inner : null,
          postId: null,
        };
      } else if (propNode?.kind === "pipe") {
        const pipeIn = hooks.ir.nodes[propNode.in];
        if (pipeIn?.kind === "default" && pipeIn.exact) {
          exactDef = {
            value: pipeIn.value,
            innerId: pipeIn.parseDefault ? pipeIn.inner : null,
            postId: propNode.out,
          };
        }
      }

      lines.push(`  if (${keyLit} in v) {`);
      lines.push(`    const _iv = ${readExpr};`);
      lines.push(`    const _r = ${hooks.callFn(prop.schema)}(_iv);`);
      lines.push(`    if (_r === _ERR) return _prop(${segLit});`);
      if (mayClone) {
        lines.push(`    if (!Object.is(_r, _iv)) {`);
        lines.push(emitEnsureClone("      "));
        lines.push(emitWriteProp("      ", prop.key, "_r"));
        lines.push(`    }`);
      }
      lines.push(`  } else {`);
      if (exactDef) {
        const defLiteral = jsConstExpr(exactDef.value);
        if (exactDef.innerId !== null && exactDef.postId !== null) {
          lines.push(`    const _dv = ${hooks.callFn(exactDef.innerId)}(${defLiteral});`);
          lines.push(`    const _r = _dv === _ERR ? _ERR : ${hooks.callFn(exactDef.postId)}(_dv);`);
        } else if (exactDef.innerId !== null) {
          lines.push(`    const _r = ${hooks.callFn(exactDef.innerId)}(${defLiteral});`);
        } else if (exactDef.postId !== null) {
          lines.push(`    const _r = ${hooks.callFn(exactDef.postId)}(${defLiteral});`);
        } else {
          lines.push(`    const _r = ${defLiteral};`);
        }
      } else {
        lines.push(`    const _r = ${hooks.callFn(prop.schema)}(undefined);`);
      }
      lines.push(`    if (_r === _ERR) return _prop(${segLit});`);
      if (mayClone) {
        lines.push(emitEnsureClone("    "));
        lines.push(emitWriteProp("    ", prop.key, "_r"));
      }
      lines.push(`  }`);
    }
  }

  const useInlineKeyCheck = node.properties.length <= 6;
  const ks =
    (effectiveMode.kind === "strict" || effectiveMode.kind === "strip") && !useInlineKeyCheck
      ? hooks.addKeySet(node.properties.map((p) => p.key))
      : null;

  const isUndeclaredExpr = (): string => {
    if (node.properties.length === 0) return "true";
    if (useInlineKeyCheck) {
      return node.properties.map((p) => `_k !== ${jsString(p.key)}`).join(" && ");
    }
    return `!${ks}.has(_k)`;
  };

  if (effectiveMode.kind === "strict") {
    if (node.properties.length === 0) {
      lines.push(`  for (const _k of Object.keys(v)) return _fail("unrecognized keys");`);
    } else {
      lines.push(`  for (const _k of Object.keys(v)) { if (${isUndeclaredExpr()}) return _fail("unrecognized keys"); }`);
    }
  } else if (effectiveMode.kind === "strip") {
    if (node.properties.length === 0) {
      lines.push(`  for (const _k of Object.keys(v)) {`);
      lines.push(emitEnsureClone("    "));
      lines.push(`    delete _o[_k];`);
      lines.push(`  }`);
    } else {
      lines.push(`  for (const _k of Object.keys(v)) {`);
      lines.push(`    if (${isUndeclaredExpr()}) {`);
      lines.push(emitEnsureClone("      "));
      lines.push(`      delete _o[_k];`);
      lines.push(`    }`);
      lines.push(`  }`);
    }
    // Match ArkType's plain-object delete literal behavior: plain Object.prototype inputs
    // always produce a fresh object copy (also materializing own non-enumerable declared keys).
    lines.push(`  if (_o === v && Object.getPrototypeOf(v) === Object.prototype) {`);
    lines.push(`    _o = _arkClone(v);`);
    lines.push(`  }`);
  } else if (effectiveMode.kind === "catchall") {
    // In ArkType, `[string]: V` index signatures validate every own enumerable key,
    // including declared properties (matching TypeScript / ArkType structure.index semantics).
    lines.push(`  for (const _k of Object.keys(v)) {`);
    lines.push(`    const _cv = v[_k];`);
    lines.push(`    const _cr = ${hooks.callFn(effectiveMode.schema)}(_cv);`);
    lines.push(`    if (_cr === _ERR) return _prop("." + _k);`);
    if (mayClone) {
      lines.push(`    if (!Object.is(_cr, _cv)) {`);
      lines.push(emitEnsureClone(`      `));
      lines.push(
        `      if (_k === "__proto__") Object.defineProperty(_o, "__proto__", { value: _cr, enumerable: true, configurable: true, writable: true }); else _o[_k] = _cr;`,
      );
      lines.push(`    }`);
    }
    lines.push(`  }`);
  }

  // Match ArkType's jsDeclaredCopy & plain-object delete literal behavior: when a clone was
  // produced, materialize own non-enumerable declared properties (and inherited Object.prototype
  // properties with morphing schemas on plain-object delete outputs).
  if (mayClone && node.properties.length > 0) {
    lines.push(`  if (_o !== v) {`);
    for (const prop of node.properties) {
      const keyLit = jsString(prop.key);
      if (
        effectiveMode.kind === "strip" &&
        hooks.ir.mutates[prop.schema] === true &&
        PROTO_KEYS.has(prop.key) &&
        prop.key !== "__proto__"
      ) {
        lines.push(
          `    if (!Object.hasOwn(_o, ${keyLit}) && (Object.hasOwn(v, ${keyLit}) || (Object.getPrototypeOf(v) === Object.prototype && ${keyLit} in v))) { ${jsPropAssign("_o", prop.key, jsPropAccess("v", prop.key))} }`,
        );
      } else {
        lines.push(
          `    if (Object.hasOwn(v, ${keyLit}) && !Object.hasOwn(_o, ${keyLit})) { ${jsPropAssign("_o", prop.key, jsPropAccess("v", prop.key))} }`,
        );
      }
    }
    lines.push(`  }`);
  }

  lines.push(mayClone ? `  return _o;` : `  return v;`);
  return lines;
}
