/**
 * Static JS closure verifier for AOT compilation (Tier 1).
 *
 * Accepts:
 *  1. Allowlisted native builtin functions by reference identity (e.g. Array.isArray,
 *     Number.isFinite, Date.now, Boolean, Number, String) without relying on toString().
 *  2. Pure, synchronous, non-generator, non-bound JS arrow or function expressions whose
 *     lexical free variables are strictly limited to safe ES + Web/Workers globals
 *     (never eval, Function, globalThis, this, super, arguments when disallowed, or
 *     module-level captures).
 *
 * Returns null for anything uncertain so callers fall back cleanly to the native library.
 */

import ts from "typescript";
import type { ClosureAnalyzer, ClosureIR } from "@turboschema/ir";

const NATIVE_BUILTINS = new Map<unknown, { readonly expr: string; readonly minArgs: number }>([
  [Array.isArray, { expr: "Array.isArray", minArgs: 1 }],
  [Number.isFinite, { expr: "Number.isFinite", minArgs: 1 }],
  [Number.isInteger, { expr: "Number.isInteger", minArgs: 1 }],
  [Number.isSafeInteger, { expr: "Number.isSafeInteger", minArgs: 1 }],
  [Number.isNaN, { expr: "Number.isNaN", minArgs: 1 }],
  [Boolean, { expr: "Boolean", minArgs: 1 }],
  [Number, { expr: "Number", minArgs: 1 }],
  [String, { expr: "String", minArgs: 1 }],
  [BigInt, { expr: "BigInt", minArgs: 1 }],
  [Date.now, { expr: "Date.now", minArgs: 0 }],
  [Math.abs, { expr: "Math.abs", minArgs: 1 }],
  [Math.floor, { expr: "Math.floor", minArgs: 1 }],
  [Math.ceil, { expr: "Math.ceil", minArgs: 1 }],
  [Math.round, { expr: "Math.round", minArgs: 1 }],
  [Math.trunc, { expr: "Math.trunc", minArgs: 1 }],
  [Object.keys, { expr: "Object.keys", minArgs: 1 }],
  [Object.values, { expr: "Object.values", minArgs: 1 }],
  [Object.entries, { expr: "Object.entries", minArgs: 1 }],
  [Object.freeze, { expr: "Object.freeze", minArgs: 1 }],
  [encodeURI, { expr: "encodeURI", minArgs: 1 }],
  [encodeURIComponent, { expr: "encodeURIComponent", minArgs: 1 }],
  [decodeURI, { expr: "decodeURI", minArgs: 1 }],
  [decodeURIComponent, { expr: "decodeURIComponent", minArgs: 1 }],
  [JSON.parse, { expr: "JSON.parse", minArgs: 1 }],
  [JSON.stringify, { expr: "JSON.stringify", minArgs: 1 }],
  [structuredClone, { expr: "structuredClone", minArgs: 1 }],
]);

/**
 * Standard ES + Web/Cloudflare Workers globals safe to reference from compiled schemas.
 * Explicitly excludes eval, Function, globalThis, window, self, global, process,
 * require, module, exports, fetch, timers, and host-specific globals.
 */
const SAFE_GLOBALS = new Set<string>([
  "undefined",
  "NaN",
  "Infinity",
  "Object",
  "Array",
  "String",
  "Number",
  "Boolean",
  "BigInt",
  "Symbol",
  "Date",
  "RegExp",
  "Math",
  "JSON",
  "Map",
  "Set",
  "WeakMap",
  "WeakSet",
  "Error",
  "TypeError",
  "RangeError",
  "SyntaxError",
  "URIError",
  "ReferenceError",
  "EvalError",
  "AggregateError",
  "Promise",
  "Reflect",
  "Proxy",
  "Intl",
  "ArrayBuffer",
  "SharedArrayBuffer",
  "DataView",
  "Int8Array",
  "Uint8Array",
  "Uint8ClampedArray",
  "Int16Array",
  "Uint16Array",
  "Int32Array",
  "Uint32Array",
  "Float32Array",
  "Float64Array",
  "BigInt64Array",
  "BigUint64Array",
  "isNaN",
  "isFinite",
  "parseInt",
  "parseFloat",
  "encodeURI",
  "encodeURIComponent",
  "decodeURI",
  "decodeURIComponent",
  "structuredClone",
  "atob",
  "btoa",
  "URL",
  "URLSearchParams",
  "TextEncoder",
  "TextDecoder",
  "Headers",
  "Request",
  "Response",
  "ReadableStream",
  "WritableStream",
  "TransformStream",
  "Blob",
  "File",
  "FormData",
  "AbortController",
  "AbortSignal",
  "crypto",
  "Crypto",
  "SubtleCrypto",
  "CryptoKey",
  "DOMException",
  "Event",
  "EventTarget",
  "MessageChannel",
  "MessagePort",
  "CompressionStream",
  "DecompressionStream",
]);

interface WalkState {
  readonly scopes: Array<Set<string>>;
  readonly allowArguments: boolean;
  valid: boolean;
}

function isBound(scopes: ReadonlyArray<ReadonlySet<string>>, name: string): boolean {
  for (let i = scopes.length - 1; i >= 0; i--) {
    if (scopes[i]?.has(name)) return true;
  }
  return false;
}

function bindPatternNames(name: ts.BindingName, scope: Set<string>): void {
  if (ts.isIdentifier(name)) {
    scope.add(name.text);
    return;
  }
  if (ts.isObjectBindingPattern(name)) {
    for (const el of name.elements) {
      bindPatternNames(el.name, scope);
    }
    return;
  }
  for (const el of name.elements) {
    if (!ts.isOmittedExpression(el)) {
      bindPatternNames(el.name, scope);
    }
  }
}

function hoistFunctionDecls(node: ts.Node, fnScope: Set<string>): void {
  if (ts.isVariableDeclarationList(node)) {
    const isBlockScoped =
      (node.flags & ts.NodeFlags.Let) !== 0 || (node.flags & ts.NodeFlags.Const) !== 0;
    if (!isBlockScoped) {
      for (const decl of node.declarations) {
        bindPatternNames(decl.name, fnScope);
      }
    }
    return;
  }
  if (ts.isFunctionDeclaration(node)) {
    if (node.name) fnScope.add(node.name.text);
    return;
  }
  if (
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isClassExpression(node) ||
    ts.isClassDeclaration(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node)
  ) {
    return;
  }
  node.forEachChild((child) => {
    hoistFunctionDecls(child, fnScope);
  });
}

function hoistBlockDecls(stmts: ReadonlyArray<ts.Statement>, blockScope: Set<string>): void {
  for (const stmt of stmts) {
    if (ts.isVariableStatement(stmt)) {
      const flags = stmt.declarationList.flags;
      const isBlockScoped =
        (flags & ts.NodeFlags.Let) !== 0 || (flags & ts.NodeFlags.Const) !== 0;
      if (isBlockScoped) {
        for (const decl of stmt.declarationList.declarations) {
          bindPatternNames(decl.name, blockScope);
        }
      }
    } else if (ts.isClassDeclaration(stmt) && stmt.name) {
      blockScope.add(stmt.name.text);
    } else if (ts.isFunctionDeclaration(stmt) && stmt.name) {
      blockScope.add(stmt.name.text);
    }
  }
}

function walkBindingPatternExprs(pattern: ts.BindingName, state: WalkState): void {
  if (ts.isIdentifier(pattern)) return;
  if (ts.isObjectBindingPattern(pattern)) {
    for (const el of pattern.elements) {
      if (el.propertyName && ts.isComputedPropertyName(el.propertyName)) {
        walkNode(el.propertyName.expression, state);
      }
      walkBindingPatternExprs(el.name, state);
      if (el.initializer) walkNode(el.initializer, state);
    }
    return;
  }
  for (const el of pattern.elements) {
    if (ts.isOmittedExpression(el)) continue;
    walkBindingPatternExprs(el.name, state);
    if (el.initializer) walkNode(el.initializer, state);
  }
}

function walkFunctionLike(
  node: ts.FunctionLikeDeclaration,
  state: WalkState,
  isTopLevel: boolean,
): void {
  const fnScope = new Set<string>();
  if (
    (ts.isFunctionExpression(node) || ts.isFunctionDeclaration(node)) &&
    node.name
  ) {
    fnScope.add(node.name.text);
  }
  // Top-level closure may not use arguments if disallowed (e.g. maxArgs: 0 or maxArgs: 1).
  // Nested regular function expressions get their own arguments binding.
  if (!isTopLevel && !ts.isArrowFunction(node)) {
    fnScope.add("arguments");
  } else if (isTopLevel && state.allowArguments && !ts.isArrowFunction(node)) {
    fnScope.add("arguments");
  }

  for (const param of node.parameters) {
    bindPatternNames(param.name, fnScope);
  }
  if (node.body && ts.isBlock(node.body)) {
    hoistFunctionDecls(node.body, fnScope);
  }

  state.scopes.push(fnScope);
  for (const param of node.parameters) {
    walkBindingPatternExprs(param.name, state);
    if (param.initializer) walkNode(param.initializer, state);
  }
  if (node.body) {
    if (ts.isBlock(node.body)) {
      walkBlockStatements(node.body.statements, state);
    } else {
      walkNode(node.body, state);
    }
  }
  state.scopes.pop();
}

function walkBlockStatements(stmts: ReadonlyArray<ts.Statement>, state: WalkState): void {
  const blockScope = new Set<string>();
  hoistBlockDecls(stmts, blockScope);
  state.scopes.push(blockScope);
  for (const stmt of stmts) {
    walkNode(stmt, state);
    if (!state.valid) break;
  }
  state.scopes.pop();
}

function walkNode(node: ts.Node, state: WalkState): void {
  if (!state.valid) return;

  if (
    node.kind === ts.SyntaxKind.Unknown ||
    (node.flags & ts.NodeFlags.ThisNodeHasError) !== 0
  ) {
    state.valid = false;
    return;
  }

  // Reject dynamic/contextual constructs that cannot safely be relocated
  if (
    node.kind === ts.SyntaxKind.ThisKeyword ||
    node.kind === ts.SyntaxKind.SuperKeyword ||
    node.kind === ts.SyntaxKind.ImportKeyword ||
    ts.isMetaProperty(node) ||
    ts.isWithStatement(node)
  ) {
    state.valid = false;
    return;
  }

  if (ts.isIdentifier(node)) {
    const name = node.text;
    if (name === "eval" || name === "Function") {
      state.valid = false;
      return;
    }
    if (isBound(state.scopes, name)) return;
    if (SAFE_GLOBALS.has(name)) return;
    state.valid = false;
    return;
  }

  if (ts.isPropertyAccessExpression(node)) {
    walkNode(node.expression, state);
    return;
  }

  if (ts.isPropertyAssignment(node)) {
    if (ts.isComputedPropertyName(node.name)) {
      walkNode(node.name.expression, state);
    }
    walkNode(node.initializer, state);
    return;
  }

  if (ts.isShorthandPropertyAssignment(node)) {
    walkNode(node.name, state);
    if (node.objectAssignmentInitializer) {
      walkNode(node.objectAssignmentInitializer, state);
    }
    return;
  }

  if (
    ts.isMethodDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node)
  ) {
    if (ts.isComputedPropertyName(node.name)) {
      walkNode(node.name.expression, state);
    }
    walkFunctionLike(node, state, false);
    return;
  }

  if (
    ts.isArrowFunction(node) ||
    ts.isFunctionExpression(node) ||
    ts.isFunctionDeclaration(node)
  ) {
    walkFunctionLike(node, state, false);
    return;
  }

  if (ts.isVariableDeclaration(node)) {
    walkBindingPatternExprs(node.name, state);
    if (node.initializer) walkNode(node.initializer, state);
    return;
  }

  if (ts.isBlock(node)) {
    walkBlockStatements(node.statements, state);
    return;
  }

  if (ts.isForStatement(node)) {
    const forScope = new Set<string>();
    if (node.initializer && ts.isVariableDeclarationList(node.initializer)) {
      const flags = node.initializer.flags;
      if ((flags & ts.NodeFlags.Let) !== 0 || (flags & ts.NodeFlags.Const) !== 0) {
        for (const d of node.initializer.declarations) bindPatternNames(d.name, forScope);
      }
    }
    state.scopes.push(forScope);
    if (node.initializer) walkNode(node.initializer, state);
    if (node.condition) walkNode(node.condition, state);
    if (node.incrementor) walkNode(node.incrementor, state);
    walkNode(node.statement, state);
    state.scopes.pop();
    return;
  }

  if (ts.isForInStatement(node) || ts.isForOfStatement(node)) {
    const forScope = new Set<string>();
    if (ts.isVariableDeclarationList(node.initializer)) {
      const flags = node.initializer.flags;
      if ((flags & ts.NodeFlags.Let) !== 0 || (flags & ts.NodeFlags.Const) !== 0) {
        for (const d of node.initializer.declarations) bindPatternNames(d.name, forScope);
      }
    }
    state.scopes.push(forScope);
    walkNode(node.initializer, state);
    walkNode(node.expression, state);
    walkNode(node.statement, state);
    state.scopes.pop();
    return;
  }

  if (ts.isCatchClause(node)) {
    const catchScope = new Set<string>();
    if (node.variableDeclaration) {
      bindPatternNames(node.variableDeclaration.name, catchScope);
    }
    state.scopes.push(catchScope);
    if (node.variableDeclaration) {
      walkBindingPatternExprs(node.variableDeclaration.name, state);
    }
    walkBlockStatements(node.block.statements, state);
    state.scopes.pop();
    return;
  }

  if (ts.isLabeledStatement(node)) {
    walkNode(node.statement, state);
    return;
  }

  if (ts.isBreakStatement(node) || ts.isContinueStatement(node)) {
    return;
  }

  if (ts.isSwitchStatement(node)) {
    walkNode(node.expression, state);
    const switchScope = new Set<string>();
    for (const clause of node.caseBlock.clauses) {
      hoistBlockDecls(clause.statements, switchScope);
    }
    state.scopes.push(switchScope);
    for (const clause of node.caseBlock.clauses) {
      if (ts.isCaseClause(clause)) walkNode(clause.expression, state);
      for (const stmt of clause.statements) {
        walkNode(stmt, state);
        if (!state.valid) break;
      }
      if (!state.valid) break;
    }
    state.scopes.pop();
    return;
  }

  if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
    const clsScope = new Set<string>();
    if (node.name) clsScope.add(node.name.text);
    state.scopes.push(clsScope);
    if (node.heritageClauses) {
      for (const hc of node.heritageClauses) {
        for (const t of hc.types) walkNode(t.expression, state);
      }
    }
    for (const member of node.members) {
      if (member.name && ts.isComputedPropertyName(member.name)) {
        walkNode(member.name.expression, state);
      }
      if (ts.isPropertyDeclaration(member)) {
        if (member.initializer) walkNode(member.initializer, state);
      } else if (
        ts.isMethodDeclaration(member) ||
        ts.isConstructorDeclaration(member) ||
        ts.isGetAccessorDeclaration(member) ||
        ts.isSetAccessorDeclaration(member)
      ) {
        walkFunctionLike(member, state, false);
      } else {
        state.valid = false;
      }
    }
    state.scopes.pop();
    return;
  }

  node.forEachChild((child) => {
    walkNode(child, state);
  });
}

function hasParseError(sf: ts.SourceFile): boolean {
  const diags = Reflect.get(sf, "parseDiagnostics");
  return Array.isArray(diags) && diags.length > 0;
}

export const analyzeClosure: ClosureAnalyzer = (fn, opts): ClosureIR | null => {
  if (typeof fn !== "function") return null;
  const maxArgs = opts?.maxArgs;

  const builtin = NATIVE_BUILTINS.get(fn);
  if (builtin !== undefined) {
    if (maxArgs !== undefined && builtin.minArgs > maxArgs) return null;
    return { kind: "inline", source: builtin.expr };
  }

  // Bound functions lose their bound receiver and pre-applied arguments when stringified.
  if (fn.name.startsWith("bound ")) return null;

  let rawSource: string;
  try {
    rawSource = Function.prototype.toString.call(fn).trim();
  } catch {
    return null;
  }

  if (rawSource.length === 0 || rawSource.includes("[native code]")) return null;

  const wrapped = `(${rawSource})`;
  const sf = ts.createSourceFile("closure.js", wrapped, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
  if (hasParseError(sf)) return null;
  if (sf.statements.length !== 1) return null;

  const stmt = sf.statements[0];
  if (!stmt || !ts.isExpressionStatement(stmt)) return null;
  if (!ts.isParenthesizedExpression(stmt.expression)) return null;

  const expr = stmt.expression.expression;
  if (!ts.isArrowFunction(expr) && !ts.isFunctionExpression(expr)) return null;

  // Reject async functions and generator functions
  const modifiers = ts.getModifiers(expr);
  if (modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword)) return null;
  if (ts.isFunctionExpression(expr) && expr.asteriskToken !== undefined) return null;

  // Enforce strict argument arity when required (e.g. 0-arg defaults, 1-arg checks/transforms)
  if (maxArgs !== undefined) {
    if (expr.parameters.length > maxArgs) return null;
    if (expr.parameters.some((p) => p.dotDotDotToken !== undefined)) return null;
  }

  const state: WalkState = {
    scopes: [],
    allowArguments: maxArgs === undefined,
    valid: true,
  };
  walkFunctionLike(expr, state, true);
  if (!state.valid) return null;

  return { kind: "inline", source: rawSource };
};
