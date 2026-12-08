/**
 * Pure TypeScript AST lexical-scope, dead-code reference analysis, pure-schema
 * expression detection, and text-edit utilities for @turboschema/transform.
 */

import ts from "typescript";

export interface TextEdit {
  readonly start: number;
  readonly end: number;
  readonly replacement: string;
}

export function collectBindingNames(name: ts.BindingName, out: Set<string>): void {
  if (ts.isIdentifier(name)) {
    out.add(name.text);
  } else if (ts.isObjectBindingPattern(name) || ts.isArrayBindingPattern(name)) {
    for (const el of name.elements) {
      if (ts.isBindingElement(el)) collectBindingNames(el.name, out);
    }
  }
}

export function collectBlockDeclaredNames(stmts: ts.NodeArray<ts.Statement>, out: Set<string>): void {
  for (const stmt of stmts) {
    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        collectBindingNames(decl.name, out);
      }
    } else if (
      (ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt) || ts.isEnumDeclaration(stmt)) &&
      stmt.name
    ) {
      out.add(stmt.name.text);
    }
  }
}

/**
 * Returns the lexical scope inside `node`, adding any parameters or local declarations
 * introduced by function/method bodies, blocks, catch clauses, for-loops, and switch case blocks.
 */
export function extendLexicalScope(
  node: ts.Node,
  scope: ReadonlySet<string>,
  sf?: ts.SourceFile,
): ReadonlySet<string> {
  if (
    ts.isArrowFunction(node) ||
    ts.isFunctionExpression(node) ||
    ts.isFunctionDeclaration(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isConstructorDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node)
  ) {
    const added = new Set<string>(scope);
    if (
      (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node)) &&
      node.name &&
      (!sf || node.parent !== sf)
    ) {
      added.add(node.name.text);
    }
    for (const param of node.parameters) collectBindingNames(param.name, added);
    return added;
  }
  if (ts.isBlock(node)) {
    const added = new Set<string>(scope);
    collectBlockDeclaredNames(node.statements, added);
    return added;
  }
  if (ts.isCaseBlock(node)) {
    const added = new Set<string>(scope);
    for (const clause of node.clauses) {
      collectBlockDeclaredNames(clause.statements, added);
    }
    return added;
  }
  if (ts.isCatchClause(node) && node.variableDeclaration) {
    const added = new Set<string>(scope);
    collectBindingNames(node.variableDeclaration.name, added);
    return added;
  }
  if (
    (ts.isForStatement(node) || ts.isForInStatement(node) || ts.isForOfStatement(node)) &&
    node.initializer &&
    ts.isVariableDeclarationList(node.initializer)
  ) {
    const added = new Set<string>(scope);
    for (const decl of node.initializer.declarations) collectBindingNames(decl.name, added);
    return added;
  }
  return scope;
}

/**
 * Maps each remaining referenced identifier (outside replaced call-site spans and
 * already-pruned statements) to the set of top-level statements referencing it, so
 * dead self-recursive schema declarations (`Schema.suspend(() => Tree)`, `z.lazy(() => Tree)`)
 * and dead schema imports can be pruned cleanly.
 */
export function collectRemainingRefOwners(
  sf: ts.SourceFile,
  excludedSpans: ReadonlyArray<{ start: number; end: number }>,
  prunedStmts: Set<ts.Statement>,
): Map<string, Set<ts.Statement>> {
  const refOwners = new Map<string, Set<ts.Statement>>();

  function isExcluded(node: ts.Node): boolean {
    const start = node.getStart(sf);
    const end = node.getEnd();
    return excludedSpans.some((s) => start >= s.start && end <= s.end);
  }

  for (const stmt of sf.statements) {
    if (prunedStmts.has(stmt)) continue;
    if (ts.isImportDeclaration(stmt)) continue;

    function walk(node: ts.Node, scope: ReadonlySet<string>): void {
      if (ts.isTypeNode(node)) return;
      if (isExcluded(node)) return;

      if (ts.isParameter(node)) {
        if (node.initializer) walk(node.initializer, scope);
        return;
      }
      if (ts.isVariableDeclaration(node)) {
        if (node.initializer) walk(node.initializer, scope);
        return;
      }

      if (ts.isIdentifier(node)) {
        const parent = node.parent;
        if (
          parent &&
          ((ts.isPropertyAccessExpression(parent) && parent.name === node) ||
            (ts.isPropertyAssignment(parent) && parent.name === node) ||
            (ts.isMethodDeclaration(parent) && parent.name === node) ||
            (ts.isBindingElement(parent) && parent.propertyName === node) ||
            (ts.isVariableDeclaration(parent) && parent.name === node) ||
            (ts.isBindingElement(parent) && (parent.name === node || parent.propertyName === node)) ||
            (ts.isFunctionDeclaration(parent) && parent.name === node) ||
            (ts.isClassDeclaration(parent) && parent.name === node))
        ) {
          return;
        }
        if (!scope.has(node.text)) {
          let owners = refOwners.get(node.text);
          if (!owners) {
            owners = new Set<ts.Statement>();
            refOwners.set(node.text, owners);
          }
          owners.add(stmt);
        }
        return;
      }

      const nextScope = extendLexicalScope(node, scope, sf);
      ts.forEachChild(node, (child) => walk(child, nextScope));
    }

    walk(stmt, new Set<string>());
  }

  return refOwners;
}

export function collectSchemaImportBindings(
  sf: ts.SourceFile,
  schemaSpecifiers: ReadonlySet<string>,
): Set<string> {
  const names = new Set<string>();
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    if (!schemaSpecifiers.has(stmt.moduleSpecifier.text)) continue;
    const clause = stmt.importClause;
    if (!clause || clause.isTypeOnly) continue;
    if (clause.name) names.add(clause.name.text);
    if (clause.namedBindings) {
      if (ts.isNamespaceImport(clause.namedBindings)) {
        names.add(clause.namedBindings.name.text);
      } else if (ts.isNamedImports(clause.namedBindings)) {
        for (const el of clause.namedBindings.elements) {
          if (!el.isTypeOnly) names.add(el.name.text);
        }
      }
    }
  }
  return names;
}

function isPureSchemaArg(expr: ts.Expression, schemaBindings: ReadonlySet<string>): boolean {
  if (
    ts.isStringLiteral(expr) ||
    ts.isNoSubstitutionTemplateLiteral(expr) ||
    ts.isNumericLiteral(expr) ||
    ts.isRegularExpressionLiteral(expr) ||
    expr.kind === ts.SyntaxKind.TrueKeyword ||
    expr.kind === ts.SyntaxKind.FalseKeyword ||
    expr.kind === ts.SyntaxKind.NullKeyword ||
    ts.isIdentifier(expr)
  ) {
    return true;
  }
  if (ts.isPrefixUnaryExpression(expr)) {
    return isPureSchemaArg(expr.operand, schemaBindings);
  }
  if (ts.isParenthesizedExpression(expr)) {
    return isPureSchemaArg(expr.expression, schemaBindings);
  }
  if (ts.isAsExpression(expr) || ts.isSatisfiesExpression(expr)) {
    return isPureSchemaArg(expr.expression, schemaBindings);
  }
  if (ts.isPropertyAccessExpression(expr)) {
    return isPureSchemaArg(expr.expression, schemaBindings);
  }
  if (ts.isArrayLiteralExpression(expr)) {
    return expr.elements.every((el) =>
      ts.isSpreadElement(el)
        ? isPureSchemaArg(el.expression, schemaBindings)
        : isPureSchemaArg(el, schemaBindings),
    );
  }
  if (ts.isObjectLiteralExpression(expr)) {
    return expr.properties.every((prop) => {
      if (ts.isPropertyAssignment(prop)) return isPureSchemaArg(prop.initializer, schemaBindings);
      if (ts.isShorthandPropertyAssignment(prop)) return true;
      if (ts.isSpreadAssignment(prop)) return isPureSchemaArg(prop.expression, schemaBindings);
      return false;
    });
  }
  return isPureSchemaExpr(expr, schemaBindings);
}

/**
 * Runtime validation/execution methods that perform parsing or side effects
 * (throwing on invalid input) and therefore MUST NEVER be treated as pure
 * dead schema builder declarations or builder chain receivers.
 */
const EXECUTION_METHOD_NAMES = new Set<string>([
  "parse",
  "safeParse",
  "parseAsync",
  "safeParseAsync",
  "spa",
  "decode",
  "safeDecode",
  "decodeAsync",
  "safeDecodeAsync",
  "encode",
  "safeEncode",
  "encodeAsync",
  "safeEncodeAsync",
  "is",
  "assert",
  "parser",
  "safeParser",
  "compile",
  "compileJson",
  "compileStringify",
]);

export function isExecutionCall(
  expr: ts.CallExpression,
  extraExecNames?: ReadonlySet<string>,
): boolean {
  const callee = expr.expression;
  if (ts.isPropertyAccessExpression(callee)) {
    return EXECUTION_METHOD_NAMES.has(callee.name.text);
  }
  if (ts.isIdentifier(callee)) {
    return (
      EXECUTION_METHOD_NAMES.has(callee.text) ||
      (extraExecNames !== undefined && extraExecNames.has(callee.text))
    );
  }
  return false;
}

/**
 * Returns true iff `expr` is a pure schema builder call chain rooted in a
 * direct import from a registered schema library (e.g. `zod`, `valibot`),
 * with no arbitrary non-schema or runtime execution calls inside its arguments.
 */
export function isPureSchemaExpr(
  expr: ts.Expression,
  schemaBindings: ReadonlySet<string>,
  extraExecNames?: ReadonlySet<string>,
): boolean {
  if (schemaBindings.size === 0) return false;
  if (ts.isParenthesizedExpression(expr) || ts.isAsExpression(expr) || ts.isSatisfiesExpression(expr)) {
    return isPureSchemaExpr(expr.expression, schemaBindings, extraExecNames);
  }
  if (ts.isPropertyAccessExpression(expr)) {
    let base: ts.Expression = expr.expression;
    while (ts.isPropertyAccessExpression(base)) {
      base = base.expression;
    }
    if (ts.isIdentifier(base)) return schemaBindings.has(base.text);
    return isPureSchemaExpr(base, schemaBindings);
  }
  if (!ts.isCallExpression(expr)) return false;
  if (isExecutionCall(expr, extraExecNames)) return false;
  if (!expr.arguments.every((arg) => isPureSchemaArg(arg, schemaBindings))) return false;

  let callee: ts.Expression = expr.expression;
  while (ts.isPropertyAccessExpression(callee)) {
    callee = callee.expression;
  }
  if (ts.isIdentifier(callee)) return schemaBindings.has(callee.text);
  return isPureSchemaExpr(callee, schemaBindings, extraExecNames);
}

export function applyTextEdits(source: string, edits: TextEdit[]): string {
  const sorted = [...edits].sort((a, b) => b.start - a.start || b.end - a.end);
  let prevStart = source.length;
  let out = source;
  for (const edit of sorted) {
    if (edit.end > prevStart) {
      throw new Error(
        `[turboschema] internal error: overlapping TextEdits [${edit.start}, ${edit.end}) and [${prevStart}, ...)`,
      );
    }
    out = out.slice(0, edit.start) + edit.replacement + out.slice(edit.end);
    prevStart = edit.start;
  }
  return out;
}

export function pickLocalVarPrefix(sourceText: string): string {
  let prefix = "__turboschema_";
  while (sourceText.includes(prefix)) {
    prefix = `_${prefix}`;
  }
  return prefix;
}
