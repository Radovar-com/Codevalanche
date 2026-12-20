import ts from "typescript"
import { pureDelayValues, clockCallbackDelay, subscriberMinimumDelay, callerOptionDelay, boundedCounterMinimum, MISSING_OPTION, readDelaySource, withDelayAnalysisScope, type DelayReader } from "./codevalancheStudioDelayProof.mts"

export type TimerFinding = {
  readonly rule: "chain" | "loop" | "interval"
  readonly file: string
  readonly line: number
  readonly start: number
  readonly owner: string
  readonly periods: readonly number[]
  readonly deadline: boolean
  readonly unresolved: boolean
  readonly delay: string
}

const DEADLINE = "deadline" as const
const UNKNOWN = "unknown" as const
type Resolved = number | typeof DEADLINE | typeof UNKNOWN

export function analyzeStudioTimers(sourceText: string, fileLabel: string, fileName = fileLabel, reader: DelayReader = readDelaySource): TimerFinding[] {
  return withDelayAnalysisScope(() => analyzeStudioTimersInScope(sourceText, fileLabel, fileName, reader))
}

function analyzeStudioTimersInScope(sourceText: string, fileLabel: string, fileName: string, reader: DelayReader): TimerFinding[] {
  const sourceFile = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, true,
    fileName.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
  const lineOf = (node: ts.Node) => sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1
  type FunctionNode = ts.SignatureDeclaration & { body?: ts.ConciseBody | ts.Block }
  const isFunctionLike = (node: ts.Node): node is FunctionNode => ts.isArrowFunction(node) || ts.isFunctionExpression(node)
    || ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node) || ts.isGetAccessorDeclaration(node)
    || ts.isSetAccessorDeclaration(node) || ts.isConstructorDeclaration(node)
  const isScopeNode = (node: ts.Node) => ts.isSourceFile(node) || ts.isBlock(node) || isFunctionLike(node) || ts.isForStatement(node)
    || ts.isForOfStatement(node) || ts.isForInStatement(node) || ts.isCatchClause(node) || ts.isCaseBlock(node) || ts.isModuleBlock(node)
  const unwrap = (expression: ts.Node | undefined): ts.Node | undefined => {
    let current = expression
    while (current && (ts.isParenthesizedExpression(current) || ts.isAsExpression(current) || ts.isNonNullExpression(current)
      || ts.isTypeAssertionExpression(current) || ts.isSatisfiesExpression(current) || ts.isVoidExpression(current)
      || ts.isAwaitExpression(current))) current = current.expression
    return current
  }
  const textOf = (expression: ts.Node | undefined): string | null => {
    const node = unwrap(expression)
    if (!node) return null
    if (ts.isIdentifier(node)) return node.text
    if (ts.isPropertyAccessExpression(node)) {
      const left = textOf(node.expression)
      return left ? `${left}.${node.name.text}` : null
    }
    return null
  }
  const lastName = (text: string | null) => (text ? text.split(".").at(-1) ?? null : null)
  const isDirectTimer = (expression: ts.Node) => lastName(textOf(expression)) === "setTimeout"

  // Lexical scopes.
  const scopes = new Map<ts.Node, Map<string, ts.Node>>()
  const declare = (scope: ts.Node, name: string, declaration: ts.Node) => {
    if (!scopes.has(scope)) scopes.set(scope, new Map())
    if (!scopes.get(scope)!.has(name)) scopes.get(scope)!.set(name, declaration)
  }
  const nearestScope = (node: ts.Node, functionOnly: boolean): ts.Node => {
    for (let current = node.parent; current; current = current.parent) {
      if (functionOnly ? (isFunctionLike(current) || ts.isSourceFile(current)) : isScopeNode(current)) return current
    }
    return sourceFile
  }
  const declareBinding = (name: ts.BindingName, scope: ts.Node, declaration: ts.Node) => {
    if (ts.isIdentifier(name)) declare(scope, name.text, declaration)
    else for (const element of name.elements) if (ts.isBindingElement(element)) declareBinding(element.name, scope, element)
  }
  const collectScopes = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node)) {
      const list = node.parent
      const isVar = ts.isVariableDeclarationList(list) && !(list.flags & ts.NodeFlags.BlockScoped)
      const owner = list.parent && (ts.isForStatement(list.parent) || ts.isForOfStatement(list.parent) || ts.isForInStatement(list.parent))
        ? list.parent
        : nearestScope(list, isVar)
      declareBinding(node.name, owner, node)
    }
    if ((ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) && node.name) declare(nearestScope(node, false), node.name.text, node)
    if (ts.isFunctionExpression(node) && node.name) declare(node, node.name.text, node)
    if (isFunctionLike(node)) for (const parameter of node.parameters) declareBinding(parameter.name, node, parameter)
    if (ts.isCatchClause(node) && node.variableDeclaration) declareBinding(node.variableDeclaration.name, node, node.variableDeclaration)
    if (ts.isImportDeclaration(node) && node.importClause) {
      const clause = node.importClause
      if (clause.name) declare(sourceFile, clause.name.text, clause)
      const bindings = clause.namedBindings
      if (bindings && ts.isNamedImports(bindings)) for (const element of bindings.elements) declare(sourceFile, element.name.text, element)
      if (bindings && ts.isNamespaceImport(bindings)) declare(sourceFile, bindings.name.text, bindings)
    }
    ts.forEachChild(node, collectScopes)
  }
  collectScopes(sourceFile)
  const resolveIdentifier = (identifier: ts.Identifier): ts.Node | null => {
    for (let current: ts.Node | undefined = identifier.parent; current; current = current.parent) {
      const declared = scopes.get(current)?.get(identifier.text)
      if (declared) return declared
    }
    return null
  }
  const ids = new Map<ts.Node, string>()
  const idOf = (declaration: ts.Node) => {
    if (!ids.has(declaration)) ids.set(declaration, `d${ids.size}`)
    return ids.get(declaration)!
  }
  const keyOf = (expression: ts.Node | undefined): string | null => {
    const node = unwrap(expression)
    if (!node) return null
    if (ts.isIdentifier(node)) {
      const declaration = resolveIdentifier(node)
      return declaration ? idOf(declaration) : `global:${node.text}`
    }
    if (ts.isPropertyAccessExpression(node)) {
      const left = keyOf(node.expression)
      return left ? `${left}.${node.name.text}` : null
    }
    return null
  }

  // Values and functions bound to each key.
  const valuesOf = new Map<string, ts.Expression[]>()
  const functionsOf = new Map<string, Set<FunctionNode>>()
  const namesOf = new Map<FunctionNode, Set<string>>()
  const aliasesOf = new Map<string, Set<string>>()
  const addValue = (key: string | null, value: ts.Expression | undefined) => {
    if (!key || !value) return
    if (!valuesOf.has(key)) valuesOf.set(key, [])
    valuesOf.get(key)!.push(value)
  }
  const addFunction = (key: string, fn: FunctionNode, name: string) => {
    if (!functionsOf.has(key)) functionsOf.set(key, new Set())
    functionsOf.get(key)!.add(fn)
    if (!namesOf.has(fn)) namesOf.set(fn, new Set())
    namesOf.get(fn)!.add(name)
  }
  const functionExpressionsOf = (expression: ts.Node | undefined): FunctionNode[] => {
    const node = unwrap(expression)
    if (!node) return []
    if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) return [node]
    if (ts.isBinaryExpression(node) && (node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken || node.operatorToken.kind === ts.SyntaxKind.BarBarToken)) {
      return [...functionExpressionsOf(node.left), ...functionExpressionsOf(node.right)]
    }
    if (ts.isConditionalExpression(node)) return [...functionExpressionsOf(node.whenTrue), ...functionExpressionsOf(node.whenFalse)]
    if (ts.isCallExpression(node)) {
      const callee = lastName(textOf(node.expression))
      if ((callee === "useCallback" || callee === "useEffectEvent") && node.arguments[0]) return functionExpressionsOf(node.arguments[0])
      if (callee === "useMemo" && node.arguments[0]) {
        const inner = unwrap(node.arguments[0])
        if (inner && ts.isArrowFunction(inner) && !ts.isBlock(inner.body)) return functionExpressionsOf(inner.body)
      }
    }
    return []
  }
  const referenceKeysOf = (expression: ts.Node | undefined): string[] => {
    const node = unwrap(expression)
    if (!node) return []
    if (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node)) {
      const key = keyOf(node)
      return key ? [key] : []
    }
    if (ts.isBinaryExpression(node) && (node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken || node.operatorToken.kind === ts.SyntaxKind.BarBarToken)) {
      return [...referenceKeysOf(node.left), ...referenceKeysOf(node.right)]
    }
    if (ts.isConditionalExpression(node)) return [...referenceKeysOf(node.whenTrue), ...referenceKeysOf(node.whenFalse)]
    return []
  }
  const bind = (key: string | null, name: string | null, value: ts.Expression) => {
    if (!key) return
    addValue(key, value)
    for (const fn of functionExpressionsOf(value)) addFunction(key, fn, name ?? key)
    for (const alias of referenceKeysOf(value)) {
      if (alias === key) continue
      if (!aliasesOf.has(key)) aliasesOf.set(key, new Set())
      aliasesOf.get(key)!.add(alias)
    }
  }
  const collectBindings = (node: ts.Node) => {
    if ((ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node)) && node.name) addFunction(idOf(node), node, node.name.text)
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) bind(idOf(node), node.name.text, node.initializer)
    if ((ts.isBindingElement(node) || ts.isParameter(node)) && ts.isIdentifier(node.name) && node.initializer) addValue(idOf(node), node.initializer)
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) bind(keyOf(node.left), textOf(node.left), node.right)
    if (ts.isPropertyAssignment(node) && ts.isIdentifier(node.name)) {
      for (const fn of functionExpressionsOf(node.initializer)) addFunction(`member:${node.name.text}`, fn, node.name.text)
    }
    if (ts.isMethodDeclaration(node) && ts.isIdentifier(node.name)) addFunction(`member:${node.name.text}`, node, node.name.text)
    ts.forEachChild(node, collectBindings)
  }
  collectBindings(sourceFile)
  const resolveFunctions = (key: string | null, seen = new Set<string>()): FunctionNode[] => {
    if (!key || seen.has(key)) return []
    seen.add(key)
    const found = [...(functionsOf.get(key) ?? [])]
    for (const alias of aliasesOf.get(key) ?? []) found.push(...resolveFunctions(alias, seen))
    return found
  }
  const functionsCalledBy = (callee: ts.Node): FunctionNode[] => {
    const direct = resolveFunctions(keyOf(callee))
    const node = unwrap(callee)
    if (direct.length === 0 && node && ts.isPropertyAccessExpression(node)) return [...(functionsOf.get(`member:${node.name.text}`) ?? [])]
    return direct
  }
  const nameOf = (fn: FunctionNode) => [...(namesOf.get(fn) ?? [])].join("|") || "(anonymous)"
  const parameterOwner = new Map<ts.Node, { fn: FunctionNode; index: number }>()
  const callSitesOf = new Map<FunctionNode, ts.CallExpression[]>()
  const collectCalls = (node: ts.Node) => {
    if (isFunctionLike(node)) node.parameters.forEach((parameter, index) => parameterOwner.set(parameter, { fn: node, index }))
    if (ts.isCallExpression(node)) {
      for (const fn of functionsCalledBy(node.expression)) {
        if (!callSitesOf.has(fn)) callSitesOf.set(fn, [])
        callSitesOf.get(fn)!.push(node)
      }
    }
    ts.forEachChild(node, collectCalls)
  }
  collectCalls(sourceFile)

  // Smallest possible values of a period.
  const valuesAt = (expression: ts.Node | undefined, depth = 0, seen = new Set<string>()): Resolved[] => {
    const node = unwrap(expression)
    if (!node || depth > 12) return [UNKNOWN]
    if (ts.isNumericLiteral(node)) return [Number(node.text.replaceAll("_", ""))]
    if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.MinusToken) {
      return valuesAt(node.operand, depth + 1, seen).map((value) => (typeof value === "number" ? -value : value))
    }
    if (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node)) {
      if (ts.isPropertyAccessExpression(node)) {
        const option = callerOptionDelay(node, reader)
        if (option === MISSING_OPTION) return [UNKNOWN]
        if (option) return option
      }
      const key = keyOf(node)
      if (!key || seen.has(key)) return [UNKNOWN]
      const imported = pureDelayValues(node, reader)
      if (imported) return imported
      if (ts.isIdentifier(node)) {
        const counter = boundedCounterMinimum(node, reader)
        if (counter) return counter
      }
      const next = new Set(seen).add(key)
      const values = (valuesOf.get(key) ?? []).flatMap((value) => valuesAt(value, depth + 1, next))
      if (ts.isIdentifier(node)) {
        const declaration = resolveIdentifier(node)
        const owner = declaration ? parameterOwner.get(declaration) : undefined
        if (declaration && ts.isParameter(declaration)) {
          const clock = clockCallbackDelay(declaration, candidate => {
            const values = valuesAt(candidate, depth + 1, next)
            return values.every(value => typeof value === "number") ? values as number[] : null
          }, reader)
          if (clock) return clock
        }
        if (owner) for (const call of callSitesOf.get(owner.fn) ?? []) {
          const argument = call.arguments[owner.index]
          if (argument) values.push(...valuesAt(argument, depth + 1, next))
          else if (!ts.isParameter(declaration!) || !declaration!.initializer) values.push(UNKNOWN)
        }
      }
      return values.length ? values : [UNKNOWN]
    }
    if (ts.isElementAccessExpression(node)) {
      const key = keyOf(node.expression)
      if (!key || seen.has(key)) return []
      const next = new Set(seen).add(key)
      return (valuesOf.get(key) ?? []).flatMap((value) => {
        const array = unwrap(value)
        if (array && ts.isArrayLiteralExpression(array)) return array.elements.flatMap((element) => valuesAt(element, depth + 1, next))
        if (array && (ts.isIdentifier(array) || ts.isPropertyAccessExpression(array))) {
          return (valuesOf.get(keyOf(array) ?? "") ?? []).flatMap((inner) => {
            const literal = unwrap(inner)
            return literal && ts.isArrayLiteralExpression(literal) ? literal.elements.flatMap((element) => valuesAt(element, depth + 1, next)) : []
          })
        }
        return []
      })
    }
    if (ts.isConditionalExpression(node)) return [...valuesAt(node.whenTrue, depth + 1, seen), ...valuesAt(node.whenFalse, depth + 1, seen)]
    if (ts.isBinaryExpression(node)) {
      const kind = node.operatorToken.kind
      if (kind === ts.SyntaxKind.QuestionQuestionToken || kind === ts.SyntaxKind.BarBarToken) {
        if (ts.isPropertyAccessExpression(node.left) && callerOptionDelay(node.left, reader) === MISSING_OPTION) return valuesAt(node.right, depth + 1, seen)
        return [...valuesAt(node.left, depth + 1, seen), ...valuesAt(node.right, depth + 1, seen)]
      }
      if (kind === ts.SyntaxKind.MinusToken) {
        const right = unwrap(node.right)
        const rightText = right && ts.isCallExpression(right) ? textOf(right.expression) : null
        if (rightText === "Date.now" || rightText === "now" || rightText === "performance.now") return [DEADLINE]
      }
      const rawLeft = valuesAt(node.left, depth + 1, seen), rawRight = valuesAt(node.right, depth + 1, seen)
      if (rawLeft.includes(UNKNOWN) || rawRight.includes(UNKNOWN)) return [UNKNOWN]
      const left = rawLeft.filter((value): value is number => typeof value === "number")
      const right = rawRight.filter((value): value is number => value !== DEADLINE)
      if (left.length === 0 || right.length === 0) return [UNKNOWN]
      const combine = (fn: (a: number, b: number) => number) => left.flatMap((a) => right.map((b) => fn(a, b)))
      if (kind === ts.SyntaxKind.AsteriskToken) return combine((a, b) => a * b)
      if (kind === ts.SyntaxKind.PlusToken) return combine((a, b) => a + b)
      if (kind === ts.SyntaxKind.MinusToken) return combine((a, b) => a - b)
      if (kind === ts.SyntaxKind.SlashToken) return combine((a, b) => a / b)
      return []
    }
    if (ts.isCallExpression(node)) {
      const subscriberPeriods = subscriberMinimumDelay(node, reader)
      if (subscriberPeriods) return subscriberPeriods
      const callee = textOf(node.expression)
      if (callee?.startsWith("Math.") && ts.isPropertyAccessExpression(node.expression) && ts.isIdentifier(node.expression.expression) && resolveIdentifier(node.expression.expression)) return [UNKNOWN]
      if (callee === "Math.max") {
        const all = node.arguments.map((argument) => valuesAt(argument, depth + 1, seen))
        if (all.some((values) => values.includes(UNKNOWN))) return [UNKNOWN]
        if (all.some((values) => values.includes(DEADLINE))) return [DEADLINE]
        const floors = all.filter((values) => values.length > 0).map((values) => Math.min(...(values as number[])))
        return floors.length > 0 ? [Math.max(...floors)] : []
      }
      if (callee === "Math.min") {
        const all = node.arguments.map((argument) => valuesAt(argument, depth + 1, seen).filter((value): value is number => value !== DEADLINE))
        return all.some((values) => values.length === 0) ? [] : [Math.min(...all.flat())]
      }
      if (callee === "Math.round" || callee === "Math.floor" || callee === "Math.ceil" || callee === "Number") {
        return valuesAt(node.arguments[0], depth + 1, seen)
      }
      const values: Resolved[] = []
      for (const fn of functionsCalledBy(node.expression)) {
        const fnKey = `fn:${idOf(fn)}`
        if (seen.has(fnKey)) continue
        const next = new Set(seen).add(fnKey)
        if (fn.body && !ts.isBlock(fn.body)) values.push(...valuesAt(fn.body, depth + 1, next))
        const visit = (child: ts.Node) => {
          if (child !== fn && isFunctionLike(child)) return
          if (ts.isReturnStatement(child) && child.expression) values.push(...valuesAt(child.expression, depth + 1, next))
          ts.forEachChild(child, visit)
        }
        if (fn.body && ts.isBlock(fn.body)) visit(fn.body)
      }
      return values.length ? values : [UNKNOWN]
    }
    return [UNKNOWN]
  }

  // Timer helpers: a callback helper calls setTimeout with a callback that is,
  // or calls, one of its parameters; a sleep helper is / returns `new Promise`
  // whose executor calls setTimeout.
  type Helper = { kind: "callback" | "sleep"; callbackIndex: number; delayIndex: number; fixedDelay: ts.Expression | null }
  const helperCache = new Map<FunctionNode, Helper | null>()
  const helperOf = (fn: FunctionNode): Helper | null => {
    if (helperCache.has(fn)) return helperCache.get(fn)!
    helperCache.set(fn, null)
    const parameters = fn.parameters.map((parameter) => (ts.isIdentifier(parameter.name) ? parameter.name.text : null))
    const body = fn.body
    let result: Helper | null = null
    const promiseOf = (expression: ts.Node | undefined) => {
      const node = unwrap(expression)
      return node && ts.isNewExpression(node) && textOf(node.expression) === "Promise" ? node : null
    }
    let promise = body && !ts.isBlock(body) ? promiseOf(body) : null
    if (!promise && body && ts.isBlock(body)) {
      const last = body.statements.at(-1)
      if (last && ts.isReturnStatement(last) && last.expression) promise = promiseOf(last.expression)
    }
    const setTimeoutCalls = (root: ts.Node): ts.CallExpression[] => {
      const calls: ts.CallExpression[] = []
      const visit = (child: ts.Node) => {
        if (ts.isCallExpression(child) && isDirectTimer(child.expression)) calls.push(child)
        ts.forEachChild(child, visit)
      }
      visit(root)
      return calls
    }
    if (promise?.arguments?.[0]) {
      const call = setTimeoutCalls(promise.arguments[0])[0]
      if (call?.arguments[1]) {
        const delayIndex = parameters.indexOf(textOf(call.arguments[1]))
        result = { kind: "sleep", callbackIndex: -1, delayIndex, fixedDelay: delayIndex >= 0 ? null : call.arguments[1] }
      }
    } else if (body) {
      for (const call of setTimeoutCalls(body)) {
        const callbackArgument = call.arguments[0]
        if (!callbackArgument || !call.arguments[1]) continue
        let callbackIndex = parameters.indexOf(textOf(callbackArgument))
        if (callbackIndex < 0) {
          const inner = unwrap(callbackArgument)
          if (inner && (ts.isArrowFunction(inner) || ts.isFunctionExpression(inner))) {
            const called = new Set<string | null>()
            const gather = (child: ts.Node) => {
              if (ts.isCallExpression(child)) called.add(textOf(child.expression))
              ts.forEachChild(child, gather)
            }
            gather(inner.body)
            callbackIndex = parameters.findIndex((name) => name !== null && called.has(name))
          }
        }
        if (callbackIndex < 0) continue
        const delayIndex = parameters.indexOf(textOf(call.arguments[1]))
        result = { kind: "callback", callbackIndex, delayIndex, fixedDelay: delayIndex >= 0 ? null : call.arguments[1] }
        break
      }
    }
    helperCache.set(fn, result)
    return result
  }
  const helperFor = (callee: ts.Node): Helper | null => {
    for (const fn of functionsCalledBy(callee)) {
      const helper = helperOf(fn)
      if (helper) return helper
    }
    // An injected seam named like the timer, with no body here: `input.setTimeoutImpl(cb, ms)`.
    return /setTimeout/iu.test(lastName(textOf(callee)) ?? "") ? { kind: "callback", callbackIndex: 0, delayIndex: 1, fixedDelay: null } : null
  }
  const timerShape = (call: ts.CallExpression) => {
    if (isDirectTimer(call.expression)) return { callbackIndex: 0, delay: call.arguments[1] }
    const helper = helperFor(call.expression)
    if (!helper || helper.kind !== "callback") return null
    return { callbackIndex: helper.callbackIndex, delay: helper.fixedDelay ?? call.arguments[helper.delayIndex] }
  }

  // The call graph over named functions (anonymous functions belong to the named one around them).
  const namedFunctions = new Set(namesOf.keys())
  const CONTINUATIONS = new Set(["then", "catch", "finally", "queueMicrotask"])
  const reachedFrom = (root: ts.Node): Set<FunctionNode> => {
    const reached = new Set<FunctionNode>()
    const visit = (node: ts.Node, isRoot: boolean) => {
      if (!isRoot && isFunctionLike(node) && namedFunctions.has(node)) return
      if (ts.isCallExpression(node)) {
        for (const fn of functionsCalledBy(node.expression)) reached.add(fn)
        if (CONTINUATIONS.has(lastName(textOf(node.expression)) ?? "")) {
          for (const argument of node.arguments) for (const fn of functionsCalledBy(argument)) reached.add(fn)
        }
        const shape = timerShape(node)
        const callback = shape ? node.arguments[shape.callbackIndex] : undefined
        if (callback) for (const fn of functionsCalledBy(callback)) reached.add(fn)
      }
      ts.forEachChild(node, (child) => visit(child, false))
    }
    visit(root, true)
    return reached
  }
  const edges = new Map<FunctionNode, Set<FunctionNode>>()
  const edgesOf = (fn: FunctionNode) => {
    if (!edges.has(fn)) edges.set(fn, reachedFrom(fn.body ?? fn))
    return edges.get(fn)!
  }
  const enclosingNamed = (node: ts.Node): FunctionNode | null => {
    for (let current = node.parent; current; current = current.parent) {
      if (isFunctionLike(current) && namedFunctions.has(current)) return current
    }
    return null
  }
  const finding = (rule: TimerFinding["rule"], node: ts.Node, owner: string, delay: ts.Node | undefined): TimerFinding => {
    const values = delay ? valuesAt(delay) : []
    const deadline = values.includes(DEADLINE) && !values.includes(UNKNOWN)
    const invalid = values.includes(UNKNOWN) || values.some(value => typeof value === "number" && (!Number.isFinite(value) || value < 0))
    const periods = deadline ? [] : [...new Set(values.filter((value): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0))].sort((a, b) => a - b)
    return { rule, file: fileLabel, line: lineOf(node), start: node.getStart(sourceFile), owner, periods, deadline, unresolved: !deadline && (invalid || periods.length === 0),
      delay: delay ? delay.getText(sourceFile) : "(none)" }
  }

  const findings: TimerFinding[] = []
  const inspect = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && /(?:POLL|WATCH|REFRESH).*_MS$/u.test(node.name.text) && node.initializer) findings.push(finding("interval", node, node.name.text, node.initializer))
    if (ts.isPropertyAssignment(node) && ((ts.isIdentifier(node.name) || ts.isStringLiteral(node.name)) && node.name.text === "refreshInterval")) findings.push(finding("interval", node, "refreshInterval", node.initializer))
    if (ts.isCallExpression(node)) {
      if (lastName(textOf(node.expression)) === "setInterval" || lastName(textOf(node.expression)) === "startCompletionScheduledBrowserPoll"
        || lastName(textOf(node.expression)) === "startVisibleCompletionScheduledBrowserPoll") {
        const owner = enclosingNamed(node)
        findings.push(finding("interval", node, owner ? nameOf(owner) : "(module)", node.arguments[1]))
      }
      const shape = timerShape(node)
      const callback = shape ? node.arguments[shape.callbackIndex] : undefined
      const owner = shape && callback ? enclosingNamed(node) : null
      if (shape && callback && owner) {
        const callbackNode = unwrap(callback)
        const start = new Set<FunctionNode>()
        if (callbackNode && (ts.isArrowFunction(callbackNode) || ts.isFunctionExpression(callbackNode)) && !namedFunctions.has(callbackNode)) {
          for (const fn of reachedFrom(callbackNode)) start.add(fn)
        } else if (callbackNode && isFunctionLike(callbackNode) && namedFunctions.has(callbackNode)) {
          start.add(callbackNode)
        } else {
          for (const fn of functionsCalledBy(callback)) start.add(fn)
        }
        const seen = new Set<FunctionNode>()
        const queue = [...start]
        while (queue.length > 0) {
          const current = queue.shift()!
          if (seen.has(current)) continue
          seen.add(current)
          if (current === owner) {
            findings.push(finding("chain", node, nameOf(owner), shape.delay))
            break
          }
          queue.push(...edgesOf(current))
        }
      }
    }
    if (ts.isAwaitExpression(node)) {
      const operand = unwrap(node.expression)
      let delay: ts.Node | undefined
      let isDelay = false
      if (operand && ts.isNewExpression(operand) && textOf(operand.expression) === "Promise" && operand.arguments?.[0]) {
        const visit = (child: ts.Node) => {
          if (isDelay) return
          if (ts.isCallExpression(child) && isDirectTimer(child.expression)) {
            isDelay = true
            delay = child.arguments[1]
          }
          ts.forEachChild(child, visit)
        }
        visit(operand.arguments[0])
      } else if (operand && ts.isCallExpression(operand)) {
        const helper = helperFor(operand.expression)
        if (helper?.kind === "sleep") {
          isDelay = true
          delay = helper.fixedDelay ?? operand.arguments[helper.delayIndex]
        }
      }
      if (isDelay) {
        for (let current = node.parent; current && !isFunctionLike(current); current = current.parent) {
          if (ts.isWhileStatement(current) || ts.isDoStatement(current) || ts.isForStatement(current)
            || ts.isForOfStatement(current) || ts.isForInStatement(current)) {
            const owner = enclosingNamed(node)
            findings.push(finding("loop", node, owner ? nameOf(owner) : "(module)", delay))
            break
          }
        }
      }
    }
    ts.forEachChild(node, inspect)
  }
  inspect(sourceFile)
  return findings
}
