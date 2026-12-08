import type {
  CompiledIR,
  ConstExprIR,
  IRNode,
  NodeId,
} from "@turboschema/ir";
import {
  PROTO_KEYS,
  jsConstExpr,
  jsPropAccess,
  jsPropAssign,
  jsString,
  mayAcceptUndefined,
} from "./emit-parse-helpers.ts";

export interface StandardObjectEmitHost {
  readonly ir: CompiledIR;
  readonly isSizeMode: boolean;
  callFn(id: NodeId): string;
  compactValidatorExpr(id: NodeId): string | null;
  addKeySet(keys: ReadonlyArray<string>): string;
  addStrictFields(entriesCode: string): string;
  emitConstExpr(expr: ConstExprIR): string;
  useProp(): void;
  useRuntime(name: string): void;
  tryEmitInlineLeaf(
    id: NodeId,
    vVar: string,
    indent: string,
    propSegExpr?: string,
  ): string[] | null;
}

/**
 * Returns true if validating node `id` on a non-mutating pass could ever return
 * a different object reference than its input (e.g. a nested object/array/record
 * that falls back to cloning a non-plain-prototype or non-enumerable value).
 */
function canNonMutatingRefChange(nodes: ReadonlyArray<IRNode>, id: NodeId): boolean {
  const n = nodes[id];
  if (!n) return true;
  switch (n.kind) {
    case "string":
    case "number":
    case "bigint":
    case "boolean":
    case "date":
    case "literal":
    case "enum":
    case "null":
    case "undefined":
    case "void":
    case "never":
    case "function":
    case "custom_check":
      return false;
    case "optional":
      return n.omitNull === true || canNonMutatingRefChange(nodes, n.inner);
    case "nullable":
    case "nonoptional":
      return canNonMutatingRefChange(nodes, n.inner);
    case "union":
      return n.options.some((opt) => canNonMutatingRefChange(nodes, opt));
    default:
      return true;
  }
}

export function emitStandardObjectBody(
  host: StandardObjectEmitHost,
  node: Extract<IRNode, { kind: "object" }>,
  mut: boolean,
  effectiveMode: Extract<IRNode, { kind: "object" }>["mode"],
): string[] {
  const objGuard = node.acceptsFunction
    ? `  if ((typeof v !== "object" || v === null) && typeof v !== "function") return _fail("expected object");`
    : node.acceptsArray
      ? `  if (typeof v !== "object" || v === null) return _fail("expected object");`
      : node.plainObjectOnly
        ? `  if (Object.prototype.toString.call(v) !== "[object Object]") return _fail("expected object");`
        : `  if (typeof v !== "object" || v === null || Array.isArray(v)) return _fail("expected object");`;
  const lines: string[] = [objGuard];

  if (node.preserveRef && !mut && effectiveMode.kind !== "strip") {
    if (node.properties.length > 0 || effectiveMode.kind === "catchall") host.useProp();
    for (const [idx, prop] of node.properties.entries()) {
      const segLit = jsString(`.${prop.key}`);
      const readExpr = jsPropAccess("v", prop.key);
      const fVar = `_f${idx}`;
      const propNode = host.ir.nodes[prop.schema];
      if (host.ir.optin[prop.schema] === "optional" && propNode?.kind === "optional") {
        const optInline = host.tryEmitInlineLeaf(propNode.inner, fVar, "    ", segLit);
        lines.push(`  const ${fVar} = ${readExpr};`);
        lines.push(`  if (${fVar} !== undefined) {`);
        if (optInline) {
          lines.push(...optInline);
        } else {
          lines.push(`    if (${host.callFn(propNode.inner)}(${fVar}) === _ERR) return _prop(${segLit});`);
        }
        lines.push(`  }`);
      } else {
        const inlineLines = host.tryEmitInlineLeaf(prop.schema, fVar, "  ", segLit);
        lines.push(`  const ${fVar} = ${readExpr};`);
        if (inlineLines) {
          lines.push(...inlineLines);
        } else {
          lines.push(`  if (${host.callFn(prop.schema)}(${fVar}) === _ERR) return _prop(${segLit});`);
        }
      }
    }
    if (effectiveMode.kind === "strict") {
      if (node.properties.length === 0) {
        lines.push(`  if (Object.keys(v).length > 0) return _fail("unrecognized keys");`);
      } else if (node.properties.length <= 6) {
        const neq = node.properties.map((p) => `_k !== ${jsString(p.key)}`).join(" && ");
        lines.push(`  for (const _k of Object.keys(v)) { if (${neq}) return _fail("unrecognized keys"); }`);
      } else {
        const ks = host.addKeySet(node.properties.map((p) => p.key));
        lines.push(`  for (const _k of Object.keys(v)) { if (!${ks}.has(_k)) return _fail("unrecognized keys"); }`);
      }
    } else if (effectiveMode.kind === "catchall") {
      const catchCall = host.callFn(effectiveMode.schema);
      if (node.properties.length === 0) {
        lines.push(`  for (const _k of Object.keys(v)) { if (${catchCall}(v[_k]) === _ERR) return _prop("." + _k); }`);
      } else {
        const ks = host.addKeySet(node.properties.map((p) => p.key));
        lines.push(`  for (const _k of Object.keys(v)) { if (!${ks}.has(_k) && ${catchCall}(v[_k]) === _ERR) return _prop("." + _k); }`);
      }
    }
    lines.push(`  return v;`);
    return lines;
  }

  const needsOutputObj = mut || effectiveMode.kind === "strip";
  if (needsOutputObj) {
    lines.push(`  const _o = {};`);
  }

  // Zod v4 deliberately skips "__proto__" in the shape loop (never validated, never copied),
  // while Valibot and Effect validate declared "__proto__" entries (without copying own "__proto__").
  const validateProto = node.ownExtraKeys === true || node.validateDeclaredProto === true;
  const activeProps = validateProto
    ? node.properties
    : node.properties.filter((p) => p.key !== "__proto__");
  const assignProp = (objVar: string, key: string, valExpr: string): string => {
    if (validateProto && key === "__proto__") return "";
    if (node.omitUndefinedProps) {
      return `if (${valExpr} !== undefined) { ${jsPropAssign(objVar, key, valExpr)} }`;
    }
    return jsPropAssign(objVar, key, valExpr);
  };
  const assignOut = (key: string, valExpr: string): string => assignProp("_o", key, valExpr);
  const propMeta = activeProps.map((prop) => {
    const optin = host.ir.optin[prop.schema];
    const optout = host.ir.optout[prop.schema];
    const protoKey = PROTO_KEYS.has(prop.key);
    const acceptsUndef = mayAcceptUndefined(host.ir.nodes, prop.schema);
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
  const canUseColdCloneOwn =
    !needsOutputObj &&
    effectiveMode.kind === "strict" &&
    activeProps.length > 0 &&
    !node.omitUndefinedProps &&
    !node.allowMissingUndefinedRequired &&
    propMeta.every(
      (m) =>
        m.optin !== "defaulted" &&
        !(host.ir.nodes[m.prop.schema]?.kind === "catch") &&
        !canNonMutatingRefChange(host.ir.nodes, m.prop.schema),
    );
  const needsSubValTracking = !needsOutputObj && activeProps.length > 0 && !canUseColdCloneOwn;

  // In optimize: "size" mode, emit a single hoisted descriptor + _strictObj() call
  // for standard strictObject nodes (including nested objects/arrays & defaulted fields).
  if (
    host.isSizeMode &&
    effectiveMode.kind === "strict" &&
    activeProps.length > 0 &&
    !hasProtoKey &&
    !node.omitUndefinedProps &&
    !node.allowMissingUndefinedRequired &&
    !node.optionalOwnKeysOnly &&
    !node.includeNonEnumOwnKeys &&
    !node.ownKeysOnly &&
    !node.plainObjectOnly &&
    !node.acceptsFunction &&
    propMeta.every((m) => !m.protoKey)
  ) {
    let allSimple = true;
    const entries: string[] = [];
    for (const { prop, optin, optout, acceptsUndef } of propMeta) {
      const propNode = host.ir.nodes[prop.schema];
      if (propNode?.kind === "catch" && propNode.fallbackOnMissing) {
        allSimple = false;
        break;
      }
      if (optin === undefined) {
        const fnExpr = host.compactValidatorExpr(prop.schema) ?? host.callFn(prop.schema);
        entries.push(
          acceptsUndef
            ? `[${jsString(prop.key)},${fnExpr},2]`
            : `[${jsString(prop.key)},${fnExpr}]`,
        );
      } else if (
        optin === "optional" &&
        optout === "optional" &&
        propNode?.kind === "optional" &&
        !propNode.exact &&
        !propNode.omitNull
      ) {
        const fnExpr = host.compactValidatorExpr(propNode.inner) ?? host.callFn(propNode.inner);
        entries.push(`[${jsString(prop.key)},${fnExpr},1]`);
      } else if (
        optin === "defaulted" &&
        optout !== "optional" &&
        !(propNode?.kind === "default" && propNode.exact)
      ) {
        const fnExpr = host.compactValidatorExpr(prop.schema) ?? host.callFn(prop.schema);
        entries.push(`[${jsString(prop.key)},${fnExpr},3]`);
      } else {
        allSimple = false;
        break;
      }
    }
    if (allSimple) {
      host.useRuntime("_strictObj");
      const sfName = host.addStrictFields(entries.join(","));
      const flags = (node.acceptsArray ? 1 : 0) | (validateProto ? 2 : 0);
      return [
        flags !== 0
          ? `  return _strictObj(v, ${sfName}, ${flags});`
          : `  return _strictObj(v, ${sfName});`,
      ];
    }
  }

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
    host.useProp();
  }

  for (const [idx, { prop, optin, optout, protoKey, acceptsUndef }] of propMeta.entries()) {
    const keyLit = jsString(prop.key);
    const segLit = jsString(`.${prop.key}`);
    const readExpr = jsPropAccess("v", prop.key);
    const fVar = `_f${idx}`;
    const pVar = `_p${idx}`;
    const propNode = host.ir.nodes[prop.schema];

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
      lines.push(`    const _r = ${host.callFn(prop.schema)}(_iv);`);
      lines.push(`    if (_r === _ERR) return _prop(${segLit});`);
      if (needsSubValTracking) lines.push(`    ${fVar} = _r; if (_r !== _iv) _ch = true;`);
      if (needsOutputObj) {
        const stmt = assignProp("_o", prop.key, "_r");
        if (stmt) lines.push(`    ${stmt}`);
      }
      lines.push(`  } else {`);
      const fbExpr = host.emitConstExpr(propNode.value);
      if (needsSubValTracking) lines.push(`    ${fVar} = ${fbExpr}; ${pVar} = true; _ch = true;`);
      if (needsOutputObj) {
        const stmt = assignProp("_o", prop.key, fbExpr);
        if (stmt) lines.push(`    ${stmt}`);
      }
      lines.push(`  }`);
      continue;
    }

    // Fast path 1: required (`optin === undefined`), non-proto key, pure inlineable leaf rejecting undefined
    const reqOwnCheck = node.optionalOwnKeysOnly === true && !node.allowMissingUndefinedRequired;
    const inlineLines =
      optin === undefined && !protoKey && !acceptsUndef
        ? host.tryEmitInlineLeaf(prop.schema, fVar, "  ", segLit)
        : null;

    if (inlineLines) {
      if (reqOwnCheck) {
        host.useRuntime("_fp");
        lines.push(`  if (!Object.hasOwn(v, ${keyLit})) return _fp("missing required key", ${segLit});`);
      }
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
      host.ir.mutates[propNode.inner] !== true
        ? host.tryEmitInlineLeaf(propNode.inner, fVar, "    ", segLit)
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
      if (reqOwnCheck) {
        host.useRuntime("_fp");
        lines.push(`  if (!Object.hasOwn(v, ${keyLit})) return _fp("missing required key", ${segLit});`);
      }
      if (!needsSubValTracking && !needsOutputObj) {
        lines.push(`  if (${host.callFn(prop.schema)}(${readExpr}) === _ERR) return _prop(${segLit});`);
      } else {
        lines.push(`  const _i${idx} = ${readExpr};`);
        lines.push(`  const ${fVar} = ${host.callFn(prop.schema)}(_i${idx});`);
        lines.push(`  if (${fVar} === _ERR) return _prop(${segLit});`);
        if (needsSubValTracking) lines.push(`  if (${fVar} !== _i${idx}) _ch = true;`);
        if (needsOutputObj) {
          const stmt = assignOut(prop.key, fVar);
          if (stmt) lines.push(`  ${stmt}`);
        }
      }
      if (trackPresentCount) lines.push(`  _kn++;`);
      if (checkNonEnumProps) lines.push(`  if (!Object.prototype.propertyIsEnumerable.call(v, ${keyLit})) _inh = true;`);
      continue;
    }

    // General exact Zod v4 / Valibot handlePropertyResult cases
    if (needsSubValTracking) {
      lines.push(`  let ${fVar}; let ${pVar} = false;`);
    }
    if (optin === undefined) {
      // Required key: MUST be present via `key in v` (or `Object.hasOwn` for Effect exact mode)
      if (!node.allowMissingUndefinedRequired) {
        const reqPresence = node.optionalOwnKeysOnly ? `Object.hasOwn(v, ${keyLit})` : `${keyLit} in v`;
        host.useRuntime("_fp");
        lines.push(`  if (!(${reqPresence})) return _fp("missing required key", ${segLit});`);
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
      lines.push(`  { const _iv = ${readExpr}; const _r = ${host.callFn(prop.schema)}(_iv); if (_r === _ERR) return _prop(${segLit});${needsSubValTracking ? ` ${fVar} = _r; if (_r !== _iv) _ch = true;` : ""}${needsOutputObj ? ` ${assignProp("_o", prop.key, "_r")}` : ""} }`);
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
        lines.push(`      const _r = ${host.callFn(prop.schema)}(_iv);`);
        lines.push(`      if (_r === _ERR) return _prop(${segLit});`);
        if (needsSubValTracking) lines.push(`      ${fVar} = _r; if (_r !== _iv) _ch = true;`);
        if (needsOutputObj) {
          const stmt = assignProp("_o", prop.key, "_r");
          if (stmt) lines.push(`      ${stmt}`);
        }
        lines.push(`    }`);
      } else if (
        propNode?.kind === "optional" &&
        !propNode.exact &&
        !needsSubValTracking &&
        !needsOutputObj
      ) {
        lines.push(
          `    if (_iv !== undefined && ${host.callFn(propNode.inner)}(_iv) === _ERR) return _prop(${segLit});`,
        );
      } else {
        if (needsSubValTracking) lines.push(`    ${pVar} = true;`);
        lines.push(`    const _r = ${host.callFn(prop.schema)}(_iv);`);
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
      lines.push(`    const _r = ${host.callFn(prop.schema)}(_iv);`);
      lines.push(`    if (_r === _ERR) return _prop(${segLit});`);
      if (needsSubValTracking) lines.push(`    ${fVar} = _r; if (_r !== _iv) _ch = true;`);
      if (needsOutputObj) {
        const stmt = assignProp("_o", prop.key, "_r");
        if (stmt) lines.push(`    ${stmt}`);
      }
      lines.push(`  } else {`);
      lines.push(`    const _r = ${host.callFn(prop.schema)}(undefined);`);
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
        const pipeIn = host.ir.nodes[propNode.in];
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
        lines.push(`    if (_p) { _iv = ${readExpr}; _r = ${host.callFn(prop.schema)}(_iv); }`);
        lines.push(
          exactDef.postId !== null
            ? `    else { _r = ${host.callFn(exactDef.postId)}(${host.emitConstExpr(exactDef.value)}); }`
            : `    else { _r = ${host.emitConstExpr(exactDef.value)}; }`,
        );
      } else {
        lines.push(`    const _iv = _p ? ${readExpr} : undefined;`);
        lines.push(`    const _r = ${host.callFn(prop.schema)}(_iv);`);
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
      lines.push(`    const _r = ${host.callFn(prop.schema)}(_iv);`);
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
      ? host.addKeySet(node.properties.map((pr) => pr.key))
      : null;

  const emitMaterializeProps = (targetVar: string): void => {
    for (const [idx, { prop, optin, protoKey, acceptsUndef }] of propMeta.entries()) {
      const fVar = `_f${idx}`;
      const pVar = `_p${idx}`;
      const propNode = host.ir.nodes[prop.schema];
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

  const extraKeyLoop = node.includeNonEnumOwnKeys
    ? `for (const _k of Object.getOwnPropertyNames(v))`
    : node.ownKeysOnly
      ? `for (const _k of Object.keys(v))`
      : `for (const _k in v)`;
  const catchallKeyLoop =
    effectiveMode.kind === "catchall" && effectiveMode.validateDeclaredProps
      ? `for (const _k of Object.keys(v))`
      : extraKeyLoop;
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
          if (canUseColdCloneOwn) {
            host.useRuntime("_cloneOwn");
            const keysLit = `[${activeProps.map((p) => jsString(p.key)).join(", ")}]`;
            const ownArg = node.optionalOwnKeysOnly ? ", true" : validateProto ? ", false, true" : "";
            lines.push(
              `  return ${zeroCopyGuardParts.join(" && ")} && _kc === ${expectedCount} ? v : _cloneOwn(v, ${keysLit}${ownArg});`,
            );
          } else {
            lines.push(`  if (${zeroCopyGuardParts.join(" && ")} && _kc === ${expectedCount}) return v;`);
            lines.push(`  const _m = {};`);
            emitMaterializeProps("_m");
            lines.push(`  return _m;`);
          }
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
      if (canUseColdCloneOwn) {
        host.useRuntime("_cloneOwn");
        const skipProto = node.properties.some((p) => p.key === "__proto__");
        const cloneArgs = skipProto
          ? `, ${node.optionalOwnKeysOnly ? "true" : "false"}, true`
          : node.optionalOwnKeysOnly
            ? ", true"
            : "";
        lines.push(
          `  return ${zeroCopyGuardParts.join(" && ")} && _kc === ${expectedCount} ? v : _cloneOwn(v, ${ks}${cloneArgs});`,
        );
      } else {
        lines.push(`  if (${zeroCopyGuardParts.join(" && ")} && _kc === ${expectedCount}) return v;`);
        lines.push(`  const _m = {};`);
        emitMaterializeProps("_m");
        lines.push(`  return _m;`);
      }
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
      if (node.includeNonEnumOwnKeys) {
        zeroCopyGuardParts.push(`Object.getOwnPropertyNames(v).length === Object.keys(v).length`);
      }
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
    if (effectiveMode.validateDeclaredProps) {
      if (needsOutputObj) {
        lines.push(`  ${catchallKeyLoop} {`);
        lines.push(`    const _cr = ${host.callFn(effectiveMode.schema)}(v[_k]);`);
        lines.push(`    if (_cr === _ERR) return _prop("." + _k);`);
        lines.push(`    if (!${ks}.has(_k) && _k !== "__proto__") _o[_k] = _cr;`);
        lines.push(`  }`);
        lines.push(`  return _o;`);
      } else {
        lines.push(`  let _cm = null;`);
        lines.push(`  ${catchallKeyLoop} {`);
        lines.push(`    const _cv = v[_k];`);
        lines.push(`    const _cr = ${host.callFn(effectiveMode.schema)}(_cv);`);
        lines.push(`    if (_cr === _ERR) return _prop("." + _k);`);
        lines.push(`    if (!${ks}.has(_k) && _k !== "__proto__" && _cr !== _cv) { if (_cm === null) _cm = new Map(); _cm.set(_k, _cr); }`);
        lines.push(`  }`);
        zeroCopyGuardParts.push(`_cm === null`);
        addOwnExtraZeroCopyGuards();
        lines.push(`  const _pr = Object.getPrototypeOf(v);`);
        lines.push(`  if (${zeroCopyGuardParts.join(" && ")}) return v;`);
        lines.push(`  const _m = {};`);
        emitMaterializeProps("_m");
        lines.push(`  ${catchallKeyLoop} {`);
        lines.push(`    if (!${ks}.has(_k) && _k !== "__proto__") _m[_k] = _cm !== null && _cm.has(_k) ? _cm.get(_k) : v[_k];`);
        lines.push(`  }`);
        lines.push(`  return _m;`);
      }
    } else if (needsOutputObj) {
      lines.push(`  ${extraKeyLoop} {`);
      lines.push(`    if (${extraKeySkipExpr("_k")}) {`);
      lines.push(`      const _cr = ${host.callFn(effectiveMode.schema)}(v[_k]);`);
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
      lines.push(`      const _cr = ${host.callFn(effectiveMode.schema)}(_cv);`);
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
