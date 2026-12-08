/**
 * Shared TypeScript AST transform and build-time schema evaluator for zod-opt plugins.
 *
 * Strategy:
 *  1. Parse source file with TypeScript's parser to find compile / compileJson /
 *     compileStringify calls imported from "zod-opt" (or configured packageName),
 *     respecting lexical shadowing.
 *  2. For each call site, compute the minimal transitive AST dependency slice needed
 *     to evaluate the schema argument — so files importing `cloudflare:workers` or
 *     DurableObject classes never fail during build-time evaluation.
 *  3. Bundle the tiny slice via esbuild to a temp .mjs file and dynamically import it
 *     in Node/Bun to obtain the live Zod v4 schema object.
 *  4. Compile the schema via compileSchemaToCode() into a zero-eval, zero-zod module.
 *  5. Rewrite the call site to import the compiled virtual module, and prune any
 *     now-unreferenced non-exported schema imports / local consts / helpers so bundlers
 *     tree-shake `zod` 100% out of the production bundle.
 */

import { createHash } from "node:crypto";
import { rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import { compileSchemaToCode, type CompileTarget } from "@zod-opt/compiler";

export interface ZodOptTransformOptions {
  /** Package name to intercept macro imports from (default: "zod-opt"). */
  readonly packageName?: string;
  /** Runtime helper import specifier emitted in compiled modules (default: "zod-opt/runtime"). */
  readonly runtimeSpecifier?: string;
  /** Virtual module prefix for generated compiled modules (default: "virtual:zod-opt/"). */
  readonly virtualPrefix?: string;
  /** Optional custom esbuild resolveDir / alias map. */
  readonly alias?: Record<string, string>;
}

export interface CompiledVirtualModule {
  readonly id: string;
  readonly code: string;
}

export interface TransformFileResult {
  readonly code: string;
  readonly virtualModules: ReadonlyArray<CompiledVirtualModule>;
}

const MACRO_TARGETS: Record<string, CompileTarget> = {
  compile: "parser",
  compileJson: "json",
  compileStringify: "stringify",
};

interface MacroBinding {
  readonly localName: string;
  readonly target: CompileTarget;
}

interface MacroCallSite {
  readonly callNode: ts.CallExpression;
  readonly argNode: ts.Expression;
  readonly target: CompileTarget;
}

interface TextEdit {
  readonly start: number;
  readonly end: number;
  readonly replacement: string;
}

function collectBindingNames(name: ts.BindingName, out: Set<string>): void {
  if (ts.isIdentifier(name)) {
    out.add(name.text);
  } else if (ts.isObjectBindingPattern(name) || ts.isArrayBindingPattern(name)) {
    for (const el of name.elements) {
      if (ts.isBindingElement(el)) collectBindingNames(el.name, out);
    }
  }
}

function collectBlockDeclaredNames(stmts: ts.NodeArray<ts.Statement>, out: Set<string>): void {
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

function findMacroImports(
  sf: ts.SourceFile,
  packageName: string,
): {
  named: Map<string, MacroBinding>;
  namespaces: Set<string>;
  importDecls: Set<ts.ImportDeclaration>;
} {
  const named = new Map<string, MacroBinding>();
  const namespaces = new Set<string>();
  const importDecls = new Set<ts.ImportDeclaration>();

  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt)) continue;
    if (!ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    if (stmt.moduleSpecifier.text !== packageName) continue;
    const clause = stmt.importClause;
    if (!clause || clause.isTypeOnly) continue;

    if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
      let matched = false;
      for (const spec of clause.namedBindings.elements) {
        if (spec.isTypeOnly) continue;
        const importedName = spec.propertyName ? spec.propertyName.text : spec.name.text;
        const target = MACRO_TARGETS[importedName];
        if (target) {
          named.set(spec.name.text, { localName: spec.name.text, target });
          matched = true;
        }
      }
      if (matched) importDecls.add(stmt);
    } else if (clause.namedBindings && ts.isNamespaceImport(clause.namedBindings)) {
      namespaces.add(clause.namedBindings.name.text);
      importDecls.add(stmt);
    }
  }

  return { named, namespaces, importDecls };
}

function findMacroCalls(
  sf: ts.SourceFile,
  named: Map<string, MacroBinding>,
  namespaces: Set<string>,
): MacroCallSite[] {
  const calls: MacroCallSite[] = [];

  function walk(node: ts.Node, shadowed: ReadonlySet<string>): void {
    if (ts.isCallExpression(node) && node.arguments.length >= 1) {
      const expr = node.expression;
      let target: CompileTarget | undefined;
      if (ts.isIdentifier(expr) && !shadowed.has(expr.text)) {
        target = named.get(expr.text)?.target;
      } else if (
        ts.isPropertyAccessExpression(expr) &&
        ts.isIdentifier(expr.expression) &&
        !shadowed.has(expr.expression.text) &&
        namespaces.has(expr.expression.text)
      ) {
        target = MACRO_TARGETS[expr.name.text];
      }
      const firstArg = node.arguments[0];
      if (target && firstArg) {
        calls.push({
          callNode: node,
          argNode: firstArg,
          target,
        });
        return;
      }
    }

    let nextShadowed = shadowed;
    if (
      ts.isArrowFunction(node) ||
      ts.isFunctionExpression(node) ||
      ts.isFunctionDeclaration(node) ||
      ts.isMethodDeclaration(node) ||
      ts.isConstructorDeclaration(node) ||
      ts.isGetAccessorDeclaration(node) ||
      ts.isSetAccessorDeclaration(node)
    ) {
      const added = new Set<string>(shadowed);
      if (
        (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node)) &&
        node.name &&
        node.parent !== sf
      ) {
        added.add(node.name.text);
      }
      for (const param of node.parameters) collectBindingNames(param.name, added);
      nextShadowed = added;
    } else if (ts.isBlock(node)) {
      const added = new Set<string>(shadowed);
      collectBlockDeclaredNames(node.statements, added);
      nextShadowed = added;
    } else if (ts.isCatchClause(node) && node.variableDeclaration) {
      const added = new Set<string>(shadowed);
      collectBindingNames(node.variableDeclaration.name, added);
      nextShadowed = added;
    } else if (
      (ts.isForStatement(node) || ts.isForInStatement(node) || ts.isForOfStatement(node)) &&
      node.initializer &&
      ts.isVariableDeclarationList(node.initializer)
    ) {
      const added = new Set<string>(shadowed);
      for (const decl of node.initializer.declarations) collectBindingNames(decl.name, added);
      nextShadowed = added;
    }

    ts.forEachChild(node, (child) => walk(child, nextShadowed));
  }

  walk(sf, new Set<string>());
  return calls;
}

/**
 * Collects free identifier names referenced as values inside a node (ignoring property access
 * right-hand names, type positions, and lexically scoped local parameter/variable names).
 */
function collectReferencedIdentifiers(root: ts.Node): Set<string> {
  const refs = new Set<string>();

  function walk(node: ts.Node, scope: ReadonlySet<string>): void {
    if (ts.isTypeNode(node)) return;

    if (ts.isIdentifier(node)) {
      const parent = node.parent;
      if (
        parent &&
        ((ts.isPropertyAccessExpression(parent) && parent.name === node) ||
          (ts.isPropertyAssignment(parent) && parent.name === node) ||
          (ts.isMethodDeclaration(parent) && parent.name === node) ||
          (ts.isBindingElement(parent) && parent.propertyName === node) ||
          (ts.isImportSpecifier(parent) && parent.propertyName === node) ||
          (ts.isTypeReferenceNode(parent) && parent.typeName === node))
      ) {
        return;
      }
      if (!scope.has(node.text)) {
        refs.add(node.text);
      }
      return;
    }

    let nextScope = scope;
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
      if ((ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node)) && node.name) {
        added.add(node.name.text);
      }
      for (const param of node.parameters) collectBindingNames(param.name, added);
      nextScope = added;
    } else if (ts.isBlock(node)) {
      const added = new Set<string>(scope);
      collectBlockDeclaredNames(node.statements, added);
      nextScope = added;
    } else if (ts.isCatchClause(node) && node.variableDeclaration) {
      const added = new Set<string>(scope);
      collectBindingNames(node.variableDeclaration.name, added);
      nextScope = added;
    } else if (
      (ts.isForStatement(node) || ts.isForInStatement(node) || ts.isForOfStatement(node)) &&
      node.initializer &&
      ts.isVariableDeclarationList(node.initializer)
    ) {
      const added = new Set<string>(scope);
      for (const decl of node.initializer.declarations) collectBindingNames(decl.name, added);
      nextScope = added;
    } else if (ts.isVariableDeclaration(node) && node !== root) {
      // Only traverse the initializer (not the binding pattern LHS!)
      if (node.initializer) walk(node.initializer, scope);
      return;
    }

    if (ts.isVariableDeclaration(node) && node === root) {
      if (node.initializer) walk(node.initializer, scope);
      return;
    }

    ts.forEachChild(node, (child) => walk(child, nextScope));
  }

  walk(root, new Set<string>());
  return refs;
}

interface TopLevelBinding {
  readonly name: string;
  readonly stmt: ts.Statement;
  readonly declNode: ts.Node;
  readonly exported: boolean;
}

function indexTopLevelBindings(sf: ts.SourceFile): Map<string, TopLevelBinding> {
  const map = new Map<string, TopLevelBinding>();

  function hasExportModifier(node: ts.Node): boolean {
    if (!ts.canHaveModifiers(node)) return false;
    return Boolean(ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
  }

  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) && stmt.importClause && !stmt.importClause.isTypeOnly) {
      const clause = stmt.importClause;
      if (clause.name) {
        map.set(clause.name.text, { name: clause.name.text, stmt, declNode: clause, exported: false });
      }
      if (clause.namedBindings) {
        if (ts.isNamespaceImport(clause.namedBindings)) {
          const n = clause.namedBindings.name.text;
          map.set(n, { name: n, stmt, declNode: clause.namedBindings, exported: false });
        } else if (ts.isNamedImports(clause.namedBindings)) {
          for (const el of clause.namedBindings.elements) {
            if (!el.isTypeOnly) {
              map.set(el.name.text, { name: el.name.text, stmt, declNode: el, exported: false });
            }
          }
        }
      }
    } else if (ts.isVariableStatement(stmt)) {
      const exported = hasExportModifier(stmt);
      for (const decl of stmt.declarationList.declarations) {
        const names = new Set<string>();
        collectBindingNames(decl.name, names);
        for (const name of names) {
          map.set(name, { name, stmt, declNode: decl, exported });
        }
      }
    } else if (
      (ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt) || ts.isEnumDeclaration(stmt)) &&
      stmt.name
    ) {
      map.set(stmt.name.text, {
        name: stmt.name.text,
        stmt,
        declNode: stmt,
        exported: hasExportModifier(stmt),
      });
    }
  }

  return map;
}

/**
 * Extracts a minimal self-contained TypeScript slice that evaluates `argNode`,
 * excluding unrelated Durable Object classes or runtime imports like `cloudflare:workers`.
 */
function buildEvaluationSlice(
  sf: ts.SourceFile,
  sourceText: string,
  argNode: ts.Expression,
  bindings: Map<string, TopLevelBinding>,
): { sliceCode: string; usedTopLevelNames: Set<string> } {
  const neededStmts = new Set<ts.Statement>();
  const neededDeclsByStmt = new Map<ts.VariableStatement, Set<ts.VariableDeclaration>>();
  const usedTopLevelNames = new Set<string>();
  const worklist = Array.from(collectReferencedIdentifiers(argNode));
  const visited = new Set<string>();

  while (worklist.length > 0) {
    const name = worklist.pop();
    if (name === undefined) break;
    if (visited.has(name)) continue;
    visited.add(name);

    const binding = bindings.get(name);
    if (!binding) continue;

    usedTopLevelNames.add(name);
    if (
      ts.isVariableStatement(binding.stmt) &&
      ts.isVariableDeclaration(binding.declNode) &&
      binding.stmt.declarationList.declarations.length > 1
    ) {
      let declSet = neededDeclsByStmt.get(binding.stmt);
      if (!declSet) {
        declSet = new Set<ts.VariableDeclaration>();
        neededDeclsByStmt.set(binding.stmt, declSet);
      }
      if (!declSet.has(binding.declNode)) {
        declSet.add(binding.declNode);
        neededStmts.add(binding.stmt);
        for (const dep of collectReferencedIdentifiers(binding.declNode)) {
          if (!visited.has(dep)) worklist.push(dep);
        }
      }
    } else if (!neededStmts.has(binding.stmt)) {
      neededStmts.add(binding.stmt);
      if (!ts.isImportDeclaration(binding.stmt)) {
        for (const dep of collectReferencedIdentifiers(binding.stmt)) {
          if (!visited.has(dep)) worklist.push(dep);
        }
      }
    }
  }

  // Emit statements in original source order, stripping `export` modifiers to keep slice clean
  const lines: string[] = [];
  for (const stmt of sf.statements) {
    if (!neededStmts.has(stmt)) continue;
    if (ts.isVariableStatement(stmt)) {
      const partialDecls = neededDeclsByStmt.get(stmt);
      if (partialDecls && partialDecls.size < stmt.declarationList.declarations.length) {
        const kw =
          (stmt.declarationList.flags & ts.NodeFlags.Const) !== 0
            ? "const"
            : (stmt.declarationList.flags & ts.NodeFlags.Let) !== 0
              ? "let"
              : "var";
        for (const decl of stmt.declarationList.declarations) {
          if (!partialDecls.has(decl)) continue;
          lines.push(`${kw} ${sourceText.slice(decl.getStart(sf), decl.getEnd())};`);
        }
        continue;
      }
    }
    let text = sourceText.slice(stmt.getStart(sf), stmt.getEnd());
    if (!ts.isImportDeclaration(stmt)) {
      text = text.replace(/^export\s+(?:default\s+)?/, "");
    }
    lines.push(text);
  }

  const argText = sourceText.slice(argNode.getStart(sf), argNode.getEnd());
  lines.push(`export default (${argText});`);

  return { sliceCode: lines.join("\n"), usedTopLevelNames };
}

/**
 * Evaluates a TypeScript schema slice using esbuild + native dynamic import().
 */
async function evaluateSchemaSlice(
  sliceCode: string,
  sourceFilePath: string,
  alias?: Record<string, string>,
): Promise<unknown> {
  const esbuild = await import("esbuild");
  const resolveDir = dirname(resolve(sourceFilePath));
  const hash = createHash("sha256")
    .update(sourceFilePath)
    .update("\0")
    .update(sliceCode)
    .digest("hex")
    .slice(0, 16);

  const outFile = join(tmpdir(), `zod-opt-eval-${process.pid}-${hash}-${Date.now()}.mjs`);

  try {
    const result = await esbuild.build({
      stdin: {
        contents: sliceCode,
        resolveDir,
        sourcefile: sourceFilePath,
        loader: sourceFilePath.endsWith(".tsx") ? "tsx" : "ts",
      },
      bundle: true,
      format: "esm",
      platform: "node",
      target: "es2022",
      nodePaths: [join(process.cwd(), "node_modules")],
      write: false,
      ...(alias ? { alias } : {}),
    });

    const js = result.outputFiles[0]?.text;
    if (!js) {
      throw new Error("[zod-opt] esbuild produced empty output while evaluating schema slice");
    }
    await writeFile(outFile, js, "utf8");
    const mod: unknown = await import(pathToFileURL(outFile).href);
    if (typeof mod !== "object" || mod === null || !("default" in mod)) {
      throw new Error("[zod-opt] evaluated schema slice had no default export");
    }
    return mod.default;
  } finally {
    await rm(outFile, { force: true }).catch(() => {});
  }
}

/**
 * Counts remaining identifier references outside the replaced call-site spans
 * so we can safely prune dead local schema bindings and dead schema/zod imports.
 */
function collectRemainingRefs(
  sf: ts.SourceFile,
  excludedSpans: ReadonlyArray<{ start: number; end: number }>,
  prunedStmts: Set<ts.Statement>,
): Set<string> {
  const refs = new Set<string>();

  function isExcluded(node: ts.Node): boolean {
    const start = node.getStart(sf);
    const end = node.getEnd();
    return excludedSpans.some((s) => start >= s.start && end <= s.end);
  }

  function walk(node: ts.Node): void {
    if (ts.isStatement(node) && prunedStmts.has(node)) return;
    if (ts.isImportDeclaration(node)) return;
    if (ts.isTypeNode(node)) return;
    if (isExcluded(node)) return;

    if (ts.isIdentifier(node)) {
      const parent = node.parent;
      if (
        parent &&
        ((ts.isPropertyAccessExpression(parent) && parent.name === node) ||
          (ts.isPropertyAssignment(parent) && parent.name === node) ||
          (ts.isVariableDeclaration(parent) && parent.name === node) ||
          (ts.isFunctionDeclaration(parent) && parent.name === node) ||
          (ts.isClassDeclaration(parent) && parent.name === node))
      ) {
        return;
      }
      refs.add(node.text);
      return;
    }

    ts.forEachChild(node, walk);
  }

  walk(sf);
  return refs;
}

const ZOD_SPECIFIERS = new Set([
  "zod",
  "zod/v4",
  "zod/mini",
  "zod/v4-mini",
  "zod/v4/mini",
  "zod/v4/classic",
]);

function collectZodImportBindings(sf: ts.SourceFile): Set<string> {
  const names = new Set<string>();
  for (const stmt of sf.statements) {
    if (!ts.isImportDeclaration(stmt) || !ts.isStringLiteral(stmt.moduleSpecifier)) continue;
    if (!ZOD_SPECIFIERS.has(stmt.moduleSpecifier.text)) continue;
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

function isPureZodArg(expr: ts.Expression, zodBindings: ReadonlySet<string>): boolean {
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
    return isPureZodArg(expr.operand, zodBindings);
  }
  if (ts.isParenthesizedExpression(expr)) {
    return isPureZodArg(expr.expression, zodBindings);
  }
  if (ts.isAsExpression(expr) || ts.isSatisfiesExpression(expr)) {
    return isPureZodArg(expr.expression, zodBindings);
  }
  if (ts.isPropertyAccessExpression(expr)) {
    return isPureZodArg(expr.expression, zodBindings);
  }
  if (ts.isArrayLiteralExpression(expr)) {
    return expr.elements.every((el) =>
      ts.isSpreadElement(el) ? isPureZodArg(el.expression, zodBindings) : isPureZodArg(el, zodBindings),
    );
  }
  if (ts.isObjectLiteralExpression(expr)) {
    return expr.properties.every((prop) => {
      if (ts.isPropertyAssignment(prop)) return isPureZodArg(prop.initializer, zodBindings);
      if (ts.isShorthandPropertyAssignment(prop)) return true;
      if (ts.isSpreadAssignment(prop)) return isPureZodArg(prop.expression, zodBindings);
      return false;
    });
  }
  return isPureZodSchemaExpr(expr, zodBindings);
}

/**
 * Returns true iff `expr` is a pure Zod schema builder call chain rooted in a
 * direct import from `zod` (or `zod/mini` / `zod/v4`), with no arbitrary
 * non-Zod function calls inside its arguments.
 */
function isPureZodSchemaExpr(expr: ts.Expression, zodBindings: ReadonlySet<string>): boolean {
  if (zodBindings.size === 0) return false;
  if (ts.isParenthesizedExpression(expr) || ts.isAsExpression(expr) || ts.isSatisfiesExpression(expr)) {
    return isPureZodSchemaExpr(expr.expression, zodBindings);
  }
  if (!ts.isCallExpression(expr)) return false;
  if (!expr.arguments.every((arg) => isPureZodArg(arg, zodBindings))) return false;

  let callee: ts.Expression = expr.expression;
  while (ts.isPropertyAccessExpression(callee)) {
    callee = callee.expression;
  }
  if (ts.isIdentifier(callee)) return zodBindings.has(callee.text);
  return isPureZodSchemaExpr(callee, zodBindings);
}

function applyTextEdits(source: string, edits: TextEdit[]): string {
  const sorted = [...edits].sort((a, b) => b.start - a.start);
  let out = source;
  for (const edit of sorted) {
    out = out.slice(0, edit.start) + edit.replacement + out.slice(edit.end);
  }
  return out;
}

function pickLocalVarPrefix(sourceText: string): string {
  let prefix = "__zodOpt_";
  while (sourceText.includes(prefix)) {
    prefix = `_${prefix}`;
  }
  return prefix;
}

export async function transformSource(
  sourceText: string,
  filePath: string,
  options: ZodOptTransformOptions = {},
): Promise<TransformFileResult | null> {
  const packageName = options.packageName ?? "zod-opt";
  const runtimeSpecifier = options.runtimeSpecifier ?? "zod-opt/runtime";
  const virtualPrefix = options.virtualPrefix ?? "virtual:zod-opt/";

  // Fast pre-check: skip files that don't import from packageName
  if (!sourceText.includes(packageName)) return null;

  const scriptKind = filePath.endsWith(".tsx")
    ? ts.ScriptKind.TSX
    : filePath.endsWith(".jsx")
      ? ts.ScriptKind.JSX
      : filePath.endsWith(".js") || filePath.endsWith(".mjs")
        ? ts.ScriptKind.JS
        : ts.ScriptKind.TS;

  const sf = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.ESNext, true, scriptKind);
  const { named, namespaces, importDecls } = findMacroImports(sf, packageName);
  if (named.size === 0 && namespaces.size === 0) return null;

  const calls = findMacroCalls(sf, named, namespaces);
  if (calls.length === 0) return null;

  const bindings = indexTopLevelBindings(sf);
  const virtualModuleMap = new Map<string, CompiledVirtualModule>();
  const edits: TextEdit[] = [];
  const prependedImports: string[] = [];
  const excludedSpans: Array<{ start: number; end: number }> = [];
  const candidatePruneNames = new Set<string>();
  const localPrefix = pickLocalVarPrefix(sourceText);

  const slices = calls.map((call) => {
    const slice = buildEvaluationSlice(sf, sourceText, call.argNode, bindings);
    for (const name of slice.usedTopLevelNames) candidatePruneNames.add(name);
    return { call, sliceCode: slice.sliceCode };
  });

  const schemas = await Promise.all(
    slices.map(({ sliceCode }) => evaluateSchemaSlice(sliceCode, filePath, options.alias)),
  );

  for (const [i, { call }] of slices.entries()) {
    const schema = schemas[i];
    const compiled = compileSchemaToCode(schema, {
      target: call.target,
      runtimeSpecifier,
    });

    const hash = createHash("sha256")
      .update(call.target)
      .update("\0")
      .update(compiled.code)
      .digest("hex")
      .slice(0, 14);
    const virtualId = `${virtualPrefix}${call.target}-${hash}.js`;
    const localVar = `${localPrefix}${i}`;

    if (!virtualModuleMap.has(virtualId)) {
      virtualModuleMap.set(virtualId, { id: virtualId, code: compiled.code });
    }
    prependedImports.push(`import ${localVar} from ${JSON.stringify(virtualId)};`);

    const start = call.callNode.getStart(sf);
    const end = call.callNode.getEnd();
    excludedSpans.push({ start, end });
    edits.push({ start, end, replacement: localVar });
  }

  // Iteratively prune non-exported local schema declarations, helpers & imports that were ONLY
  // used by replaced compile() calls — plus unused non-exported sibling pure `z.*`
  // builder declarations in the same file — so bundlers tree-shake `zod` 100% cleanly.
  const zodBindings = collectZodImportBindings(sf);
  const prunedStmts = new Set<ts.Statement>();
  let changed = true;
  while (changed) {
    changed = false;
    const remaining = collectRemainingRefs(sf, excludedSpans, prunedStmts);

    for (const stmt of sf.statements) {
      if (prunedStmts.has(stmt)) continue;

      if (ts.isVariableStatement(stmt)) {
        const hasExport =
          ts.canHaveModifiers(stmt) &&
          Boolean(ts.getModifiers(stmt)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
        if (hasExport) continue;
        if (stmt.declarationList.declarations.length !== 1) continue;
        const decl = stmt.declarationList.declarations[0];
        if (!decl) continue;
        const names = new Set<string>();
        collectBindingNames(decl.name, names);
        const isPureZodDecl =
          decl.initializer !== undefined && isPureZodSchemaExpr(decl.initializer, zodBindings);
        if (
          names.size > 0 &&
          Array.from(names).every(
            (n) => (candidatePruneNames.has(n) || isPureZodDecl) && !remaining.has(n),
          )
        ) {
          prunedStmts.add(stmt);
          changed = true;
        }
      } else if (ts.isFunctionDeclaration(stmt) && stmt.name) {
        const hasExport =
          ts.canHaveModifiers(stmt) &&
          Boolean(ts.getModifiers(stmt)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword));
        if (hasExport) continue;
        const name = stmt.name.text;
        if (candidatePruneNames.has(name) && !remaining.has(name)) {
          prunedStmts.add(stmt);
          changed = true;
        }
      } else if (ts.isImportDeclaration(stmt) && stmt.importClause && !stmt.importClause.isTypeOnly) {
        const importedNames: string[] = [];
        const clause = stmt.importClause;
        if (clause.name) importedNames.push(clause.name.text);
        if (clause.namedBindings) {
          if (ts.isNamespaceImport(clause.namedBindings)) {
            importedNames.push(clause.namedBindings.name.text);
          } else if (ts.isNamedImports(clause.namedBindings)) {
            for (const el of clause.namedBindings.elements) {
              if (!el.isTypeOnly) importedNames.push(el.name.text);
            }
          }
        }
        if (importedNames.length === 0) continue;

        const isRelevantImport =
          importDecls.has(stmt) ||
          importedNames.some((n) => candidatePruneNames.has(n) || zodBindings.has(n));
        if (isRelevantImport && importedNames.every((n) => !remaining.has(n))) {
          prunedStmts.add(stmt);
          changed = true;
        }
      }
    }
  }

  for (const stmt of prunedStmts) {
    edits.push({ start: stmt.getStart(sf), end: stmt.getEnd(), replacement: "" });
  }

  const edited = applyTextEdits(sourceText, edits);
  const importsBlock = prependedImports.join("\n");
  let transformed: string;
  if (edited.startsWith("#!")) {
    const nl = edited.indexOf("\n");
    if (nl === -1) {
      transformed = `${edited}\n${importsBlock}\n`;
    } else {
      transformed = `${edited.slice(0, nl + 1)}${importsBlock}\n${edited.slice(nl + 1)}`;
    }
  } else {
    transformed = `${importsBlock}\n${edited}`;
  }

  return { code: transformed, virtualModules: Array.from(virtualModuleMap.values()) };
}
