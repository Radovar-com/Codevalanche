import path from "node:path"

import ts from "typescript"

export type CodevalancheDesktopLocalEngineCompositionCensus = {
  readonly rootPaths: readonly string[]
  readonly unwiredRootPaths: readonly string[]
  readonly selectionBlindRootPaths: readonly string[]
}

type Symbols = {
  readonly resolver: ts.Symbol
  readonly selectedBuilder: ts.Symbol
  readonly selectionBlindBuilder: ts.Symbol
  readonly rustStarterBuilder: ts.Symbol
}

type ForwardingState = "correct" | "absent" | "incorrect"

type TraceState = {
  readonly checker: ts.TypeChecker
  readonly symbols: Symbols
  readonly resolving: Set<ts.Symbol>
}

export function analyzeCodevalancheDesktopLocalEngineComposition(input: {
  readonly repoRoot: string
  readonly sourcePaths: readonly string[]
}): CodevalancheDesktopLocalEngineCompositionCensus {
  const contractPaths = [
    path.join(input.repoRoot, "lib", "desktop", "local-models", "codevalancheDesktopLocalEngineStartupPolicy.ts"),
    path.join(input.repoRoot, "lib", "desktop", "local-models", "codevalancheDesktopManagedLocalEngineLlamaServerPrompt.ts"),
    path.join(input.repoRoot, "lib", "desktop", "codevalancheDesktopRustEngineHostLauncher.ts"),
  ]
  const sourcePaths = [...new Set(input.sourcePaths.map((sourcePath) => path.resolve(sourcePath)))].sort()
  const rootNames = [...new Set([...sourcePaths, ...contractPaths])].sort()
  const program = ts.createProgram({
    rootNames,
    options: compilerOptions(input.repoRoot),
  })
  const checker = program.getTypeChecker()
  const symbols: Symbols = {
    resolver: requiredExport(program, checker, path.join(input.repoRoot, "lib", "desktop", "local-models", "codevalancheDesktopLocalEngineStartupPolicy.ts"), "resolveCodevalancheDesktopLocalEngineStarter"),
    selectedBuilder: requiredExport(program, checker, path.join(input.repoRoot, "lib", "desktop", "local-models", "codevalancheDesktopManagedLocalEngineLlamaServerPrompt.ts"), "buildCodevalancheDesktopLocalEngineStartersForSelectedEngine"),
    selectionBlindBuilder: requiredExport(program, checker, path.join(input.repoRoot, "lib", "desktop", "local-models", "codevalancheDesktopLocalEngineStartupPolicy.ts"), "buildCodevalancheDesktopLocalEngineStarters"),
    rustStarterBuilder: requiredExport(program, checker, path.join(input.repoRoot, "lib", "desktop", "codevalancheDesktopRustEngineHostLauncher.ts"), "buildCodevalancheDesktopRustEngineHostStarter"),
  }
  const roots = new Set<string>()
  const unwired = new Set<string>()
  const selectionBlind = new Set<string>()
  for (const sourcePath of sourcePaths) {
    const sourceFile = program.getSourceFile(sourcePath)
    if (!sourceFile) throw new Error(`composition census could not load ${sourcePath}`)
    const trace: TraceState = { checker, symbols, resolving: new Set() }
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && isCallToSymbol(node, symbols.resolver, checker)) {
        roots.add(sourcePath)
        const verdict = inspectResolverCall(node, trace)
        if (!verdict.wired) unwired.add(sourcePath)
        if (verdict.selectionBlind) selectionBlind.add(sourcePath)
      }
      ts.forEachChild(node, visit)
    }
    visit(sourceFile)
  }
  return {
    rootPaths: [...roots].sort(),
    unwiredRootPaths: [...unwired].sort(),
    selectionBlindRootPaths: [...selectionBlind].sort(),
  }
}

function compilerOptions(repoRoot: string): ts.CompilerOptions {
  const configPath = path.join(repoRoot, "tsconfig.typecheck.json")
  const config = ts.readConfigFile(configPath, ts.sys.readFile)
  if (config.error) throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, "\n"))
  const parsed = ts.parseJsonConfigFileContent(
    config.config,
    ts.sys,
    repoRoot,
    { incremental: false, noEmit: true },
    configPath,
  )
  if (parsed.errors.length > 0) {
    throw new Error(parsed.errors.map((error) => ts.flattenDiagnosticMessageText(error.messageText, "\n")).join("\n"))
  }
  return parsed.options
}

function requiredExport(
  program: ts.Program,
  checker: ts.TypeChecker,
  sourcePath: string,
  exportName: string,
): ts.Symbol {
  const sourceFile = program.getSourceFile(path.resolve(sourcePath))
  if (!sourceFile) throw new Error(`composition census could not load contract module ${sourcePath}`)
  const moduleSymbol = checker.getSymbolAtLocation(sourceFile)
  if (!moduleSymbol) throw new Error(`composition census could not resolve module symbol for ${sourcePath}`)
  const symbol = checker.getExportsOfModule(moduleSymbol).find((candidate) => candidate.name === exportName)
  if (!symbol) throw new Error(`composition census could not resolve export ${exportName} from ${sourcePath}`)
  return dealiasedSymbol(symbol, checker)
}

function dealiasedSymbol(symbol: ts.Symbol, checker: ts.TypeChecker): ts.Symbol {
  return symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol
}

function isCallToSymbol(call: ts.CallExpression, expected: ts.Symbol, checker: ts.TypeChecker): boolean {
  const expression = call.expression
  const locations = ts.isPropertyAccessExpression(expression)
    ? [expression.name, expression]
    : ts.isElementAccessExpression(expression)
      ? [expression.argumentExpression, expression]
      : [expression]
  for (const location of locations) {
    const symbol = checker.getSymbolAtLocation(location)
    if (symbol && dealiasedSymbol(symbol, checker) === expected) return true
  }
  if (!ts.isElementAccessExpression(expression)) return false
  const propertyName = elementAccessStringLiteral(expression)
  if (!propertyName) return false
  const property = checker.getPropertyOfType(checker.getTypeAtLocation(expression.expression), propertyName)
  return Boolean(property && dealiasedSymbol(property, checker) === expected)
}

function elementAccessStringLiteral(expression: ts.ElementAccessExpression): string | null {
  const argument = expression.argumentExpression && unwrapExpression(expression.argumentExpression)
  return argument && ts.isStringLiteral(argument) ? argument.text : null
}

function inspectResolverCall(call: ts.CallExpression, trace: TraceState): { readonly wired: boolean; readonly selectionBlind: boolean } {
  const input = call.arguments[0]
  if (!input) return { wired: false, selectionBlind: false }
  const inputObjects = resolveObjectVariants(input, trace)
  if (!inputObjects || inputObjects.length === 0) return { wired: false, selectionBlind: false }
  let selectionBlind = false
  for (const object of inputObjects) {
    const starters = readObjectPropertyVariants(object, "starters", trace)
    if (!starters || starters.length === 0) return { wired: false, selectionBlind }
    for (const starterExpression of starters) {
      const builderCalls = resolveExpressionVariants(starterExpression, trace)
      if (!builderCalls || builderCalls.length === 0) return { wired: false, selectionBlind }
      for (const builderCall of builderCalls) {
        if (!ts.isCallExpression(builderCall)) return { wired: false, selectionBlind }
        if (isCallToSymbol(builderCall, trace.symbols.selectionBlindBuilder, trace.checker)) selectionBlind = true
        if (!isCallToSymbol(builderCall, trace.symbols.selectedBuilder, trace.checker)) {
          return { wired: false, selectionBlind }
        }
        const builderInput = builderCall.arguments[0]
        const builderObjects = builderInput ? resolveObjectVariants(builderInput, trace) : null
        if (!builderObjects || builderObjects.length === 0) return { wired: false, selectionBlind }
        if (builderObjects.some((object) => forwardingStateForObject(object, trace) !== "correct")) {
          return { wired: false, selectionBlind }
        }
      }
    }
  }
  return { wired: true, selectionBlind }
}

function resolveObjectVariants(expression: ts.Expression, trace: TraceState): readonly ts.ObjectLiteralExpression[] | null {
  const variants = resolveExpressionVariants(expression, trace)
  if (!variants || variants.length === 0 || variants.some((variant) => !ts.isObjectLiteralExpression(variant))) return null
  return variants as readonly ts.ObjectLiteralExpression[]
}

function resolveExpressionVariants(expression: ts.Expression, trace: TraceState): readonly ts.Expression[] | null {
  const unwrapped = unwrapExpression(expression)
  if (ts.isConditionalExpression(unwrapped)) {
    const whenTrue = resolveExpressionVariants(unwrapped.whenTrue, trace)
    const whenFalse = resolveExpressionVariants(unwrapped.whenFalse, trace)
    return whenTrue && whenFalse ? [...whenTrue, ...whenFalse] : null
  }
  if (!ts.isIdentifier(unwrapped)) return [unwrapped]
  const symbol = trace.checker.getSymbolAtLocation(unwrapped)
  if (!symbol) return null
  const resolved = dealiasedSymbol(symbol, trace.checker)
  if (trace.resolving.has(resolved)) return null
  const initializers = (resolved.declarations ?? []).flatMap((declaration) => (
    ts.isVariableDeclaration(declaration) && declaration.initializer ? [declaration.initializer] : []
  ))
  if (initializers.length === 0) return [unwrapped]
  trace.resolving.add(resolved)
  try {
    const variants = initializers.flatMap((initializer) => resolveExpressionVariants(initializer, trace) ?? [])
    return variants.length > 0 ? variants : null
  } finally {
    trace.resolving.delete(resolved)
  }
}

function readObjectPropertyVariants(
  object: ts.ObjectLiteralExpression,
  expectedName: string,
  trace: TraceState,
): readonly ts.Expression[] | null {
  const values: ts.Expression[] = []
  for (const property of object.properties) {
    if (ts.isSpreadAssignment(property)) {
      const spreadObjects = resolveObjectVariants(property.expression, trace)
      if (!spreadObjects) return null
      for (const spreadObject of spreadObjects) {
        const spreadValues = readObjectPropertyVariants(spreadObject, expectedName, trace)
        if (spreadValues === null) return null
        values.push(...spreadValues)
      }
      continue
    }
    if (propertyName(property, trace) !== expectedName) continue
    if (ts.isPropertyAssignment(property)) values.push(property.initializer)
    if (ts.isShorthandPropertyAssignment(property)) values.push(property.name)
  }
  return values
}

function forwardingStateForObject(object: ts.ObjectLiteralExpression, trace: TraceState): ForwardingState {
  let sawCorrect = false
  for (const property of object.properties) {
    if (ts.isSpreadAssignment(property)) {
      const state = forwardingStateForSpread(property.expression, trace)
      if (state === "incorrect") return "incorrect"
      if (state === "correct") sawCorrect = true
      continue
    }
    if (propertyName(property, trace) !== "ensureRustEngineHostStarted") continue
    const expression = ts.isPropertyAssignment(property) ? property.initializer : property.name
    if (!isCorrectRustForwardingExpression(expression, trace)) return "incorrect"
    sawCorrect = true
  }
  return sawCorrect ? "correct" : "absent"
}

function forwardingStateForSpread(expression: ts.Expression, trace: TraceState): ForwardingState {
  const unwrapped = unwrapExpression(expression)
  if (ts.isConditionalExpression(unwrapped)) {
    const whenTrue = forwardingStateForSpread(unwrapped.whenTrue, trace)
    const whenFalse = forwardingStateForSpread(unwrapped.whenFalse, trace)
    if (whenTrue === "incorrect" || whenFalse === "incorrect") return "incorrect"
    if (whenTrue === "correct" && whenFalse === "correct") return "correct"
    if (
      (whenTrue === "correct" || whenFalse === "correct")
      && (whenTrue === "absent" || whenFalse === "absent")
      && isCorrectRustForwardingExpression(unwrapped.condition, trace)
    ) return "correct"
    return "incorrect"
  }
  if (ts.isObjectLiteralExpression(unwrapped)) return forwardingStateForObject(unwrapped, trace)
  if (!ts.isIdentifier(unwrapped)) return "incorrect"
  const symbol = trace.checker.getSymbolAtLocation(unwrapped)
  if (!symbol) return "incorrect"
  const resolved = dealiasedSymbol(symbol, trace.checker)
  if (trace.resolving.has(resolved)) return "incorrect"
  const initializers = (resolved.declarations ?? []).flatMap((declaration) => (
    ts.isVariableDeclaration(declaration) && declaration.initializer ? [declaration.initializer] : []
  ))
  if (initializers.length === 0) return "incorrect"
  trace.resolving.add(resolved)
  try {
    const states = initializers.map((initializer) => forwardingStateForSpread(initializer, trace))
    return states.every((state) => state === "correct") ? "correct" : "incorrect"
  } finally {
    trace.resolving.delete(resolved)
  }
}

function isCorrectRustForwardingExpression(expression: ts.Expression, trace: TraceState): boolean {
  const unwrapped = unwrapExpression(expression)
  if (
    ts.isBinaryExpression(unwrapped)
    && unwrapped.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken
  ) {
    return isCorrectRustForwardingExpression(unwrapped.left, trace)
      && isCorrectRustForwardingExpression(unwrapped.right, trace)
  }
  if (ts.isIdentifier(unwrapped) && unwrapped.text === "ensureRustEngineHostStarted") return true
  if (
    ts.isPropertyAccessExpression(unwrapped)
    && (unwrapped.name.text === "ensureRustEngineHostStarted" || unwrapped.name.text === "rustEngineHostStarter")
  ) return true
  if (ts.isCallExpression(unwrapped) && isCallToSymbol(unwrapped, trace.symbols.rustStarterBuilder, trace.checker)) return true
  if (!ts.isIdentifier(unwrapped)) return false
  const symbol = trace.checker.getSymbolAtLocation(unwrapped)
  if (!symbol) return false
  const resolved = dealiasedSymbol(symbol, trace.checker)
  if (trace.resolving.has(resolved)) return false
  const initializers = (resolved.declarations ?? []).flatMap((declaration) => (
    ts.isVariableDeclaration(declaration) && declaration.initializer ? [declaration.initializer] : []
  ))
  if (initializers.length === 0) return false
  trace.resolving.add(resolved)
  try {
    return initializers.every((initializer) => isCorrectRustForwardingExpression(initializer, trace))
  } finally {
    trace.resolving.delete(resolved)
  }
}

function propertyName(property: ts.ObjectLiteralElementLike, trace: TraceState): string | null {
  if (!ts.isPropertyAssignment(property) && !ts.isShorthandPropertyAssignment(property)) return null
  const name = property.name
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) return name.text
  if (!ts.isComputedPropertyName(name)) return null
  const expression = unwrapExpression(name.expression)
  if (ts.isStringLiteral(expression) || ts.isNumericLiteral(expression)) return expression.text
  if (!ts.isIdentifier(expression)) return null
  const variants = resolveExpressionVariants(expression, trace)
  return variants && variants.length === 1 && ts.isStringLiteral(variants[0]) ? variants[0].text : null
}

function unwrapExpression(expression: ts.Expression): ts.Expression {
  if (ts.isParenthesizedExpression(expression)) return unwrapExpression(expression.expression)
  if (ts.isAsExpression(expression)) return unwrapExpression(expression.expression)
  if (ts.isTypeAssertionExpression(expression)) return unwrapExpression(expression.expression)
  if (ts.isSatisfiesExpression(expression)) return unwrapExpression(expression.expression)
  if (ts.isNonNullExpression(expression)) return unwrapExpression(expression.expression)
  return expression
}
