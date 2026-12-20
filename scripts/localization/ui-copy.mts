import ts from "typescript"
import { CODEVALANCHE_LOCALE_KEY_DEFINITIONS, getCodevalancheLocaleKeyDefinition } from "../../lib/localization/codevalancheLocaleKeys.ts"

const attributes = /^(?:aria-label|aria-description|retryLabel|actionLabel|primaryLabel|secondaryLabel|notice|error|errorMessage|buttonLabel|emptyMessage|title|placeholder|alt|label|ariaLabel|triggerLabel|clearLabel|description|detail|hint|tooltip|confirmLabel|cancelLabel|pendingLabel|closeLabel|heading|subtitle|caption|emptyLabel|helperText|text|trailing|message|content)$/
const setters = /(?:^|\.)(?:setError|setNotice|setMessage|setFeedback|setStudioFeedbackToast|setWarning|showToast|reportActionError|onComposerValidationError)$|^toast(?:\.|$)/

type ReportCall = (key: string, line: number, reason: string) => void
const translations = /^(?:(?:\w+\.)?t|studioT|settingsT|translateCodevalanche(?:Studio|Settings)|createCodevalanche(?:Studio|Settings)Message)$/

const translationRoots = new Set(CODEVALANCHE_LOCALE_KEY_DEFINITIONS.map(({ key }) => key.split(".")[0]))

function checkCall(node: ts.CallExpression, source: ts.SourceFile, report: ReportCall) {
  const [key, values] = node.arguments
  if (!key || !(ts.isStringLiteralLike(key) || ts.isConditionalExpression(key) || ts.isParenthesizedExpression(key) ||
    ts.isAsExpression(key) || ts.isSatisfiesExpression(key)) || !translations.test(node.expression.getText(source))) return
  function visit(expression: ts.Expression) {
    if (ts.isStringLiteralLike(expression)) checkLiteral(expression, values, source, report)
    else if (ts.isConditionalExpression(expression)) {
      visit(expression.whenTrue)
      visit(expression.whenFalse)
    } else if (ts.isParenthesizedExpression(expression) || ts.isAsExpression(expression) || ts.isSatisfiesExpression(expression)) {
      visit(expression.expression)
    }
  }
  visit(key)
}

function checkLiteral(literal: ts.StringLiteralLike, values: ts.Expression | undefined, source: ts.SourceFile, report: ReportCall) {
  const key = literal.text
  const definition = getCodevalancheLocaleKeyDefinition(key)
  const warn = (reason: string) => report(key, source.getLineAndCharacterOfPosition(literal.getStart(source)).line + 1, reason)
  if (!definition) {
    if (key.includes(".") && translationRoots.has(key.split(".")[0])) warn("cheie nedeclarată")
    return
  }
  if (!definition.placeholders?.length || (values && !ts.isObjectLiteralExpression(values))) return
  const supplied = new Set<string>()
  for (const prop of values?.properties ?? []) {
    // Computed names and spreads may supply the entire contract at runtime.
    if (!prop.name || ts.isComputedPropertyName(prop.name)) return
    const name = prop.name.getText(source).replace(/^['"]|['"]$/g, "")
    supplied.add(name)
    if (definition.plural && name === "count" && ts.isPropertyAssignment(prop) &&
        (ts.isStringLiteralLike(prop.initializer) || [ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword, ts.SyntaxKind.NullKeyword].includes(prop.initializer.kind))) {
      warn("count trebuie să fie numeric pentru plural")
    }
  }
  const missing = definition.placeholders.filter(name => !supplied.has(name))
  if (missing.length) warn("lipsesc valori pentru " + missing.join(", "))
}

export function scanUiCopy(file: string, text: string, report?: ReportCall, renderedValues?: Set<string>): string[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
  const found = new Set<string>()
  const bindings = new Map<ts.Node, Map<string, ts.Expression | ts.FunctionDeclaration | null>>()
  const isScope = (n: ts.Node) => ts.isSourceFile(n) || ts.isFunctionLike(n) || ts.isBlock(n) || ts.isForStatement(n) || ts.isForOfStatement(n) || ts.isForInStatement(n)
  function bind(scope: ts.Node, name: ts.BindingName, value: ts.Expression | ts.FunctionDeclaration | null) {
    if (!ts.isIdentifier(name)) {
      for (const element of name.elements) if (ts.isBindingElement(element)) bind(scope, element.name, null)
      return
    }
    while (scope.parent && !isScope(scope)) scope = scope.parent
    if (!bindings.has(scope)) bindings.set(scope, new Map())
    bindings.get(scope)!.set(name.text, value)
  }
  function collect(node: ts.Node) {
    if (ts.isVariableDeclaration(node)) bind(node.parent, node.name, node.initializer ?? null)
    if (ts.isFunctionDeclaration(node) && node.name && node.body) bind(node.parent, node.name, node)
    if (ts.isParameter(node)) bind(node.parent, node.name, null)
    ts.forEachChild(node, collect)
  }
  collect(source)
  function resolve(node: ts.Identifier) {
    for (let scope: ts.Node | undefined = node.parent; scope; scope = scope.parent) {
      const values = bindings.get(scope)
      if (values?.has(node.text)) return values.get(node.text)
    }
  }
  // Inspect only the result of a local call used as copy. Nested callbacks and
  // arguments (including translation keys) are not themselves displayed.
  function returned(node: ts.Node) {
    if (ts.isFunctionLike(node)) return
    if (ts.isReturnStatement(node) && node.expression) displayed(node.expression)
    else ts.forEachChild(node, returned)
  }
  const resolving = new Set<ts.Node>()
  let rendered = false
  function add(value: string) {
    value = value.trim().replace(/\s+/g, " ")
    // Localized Git errors end with a support identifier. Still scan each
    // interpolation and report any literal words beside the identifier.
    if (/^(?:\{…\}[. ]+)+\(CV-PR-\d{3}\)$/.test(value)) return
    if (!rendered && getCodevalancheLocaleKeyDefinition(value)) return
    if (/\p{L}/u.test(value)) {
      found.add(value)
      if (rendered) renderedValues?.add(value)
    }
  }
  function displayed(node: ts.Node) {
    if (ts.isObjectLiteralExpression(node)) for (const property of node.properties) {
      if (ts.isPropertyAssignment(property) && /^(?:title|description|message|text|label)$/.test(property.name.getText(source))) displayed(property.initializer)
    }
    if (ts.isIdentifier(node)) {
      const value = resolve(node)
      if (value && !resolving.has(value)) { resolving.add(value); displayed(value); resolving.delete(value) }
    }
    if (ts.isCallExpression(node)) {
      let callee: ts.Expression | undefined = node.expression
      while (ts.isParenthesizedExpression(callee)) callee = callee.expression
      if (ts.isPropertyAccessExpression(callee) && callee.name.text === "map") callee = node.arguments[0]
      if (callee && /^(?:React\.)?useMemo$/.test(callee.getText(source))) callee = node.arguments[0]
      let fn = callee && ts.isIdentifier(callee) ? resolve(callee) : callee
      if (fn && ts.isCallExpression(fn) && /^(?:React\.)?useCallback$/.test(fn.expression.getText(source))) {
        const callback = fn.arguments[0]
        fn = callback && ts.isIdentifier(callback) ? resolve(callback) : callback
      }
      if (fn && !resolving.has(fn) && (ts.isFunctionDeclaration(fn) || ts.isFunctionExpression(fn) || ts.isArrowFunction(fn)) && fn.body) {
        resolving.add(fn)
        if (ts.isBlock(fn.body)) returned(fn.body)
        else displayed(fn.body)
        resolving.delete(fn)
      }
    }
    if (ts.isArrayLiteralExpression(node)) node.elements.forEach(displayed)
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "join") displayed(node.expression.expression)
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) add(node.text)
    else if (ts.isTemplateExpression(node)) {
      add([node.head.text, ...node.templateSpans.map(span => `{…}${span.literal.text}`)].join(""))
      for (const span of node.templateSpans) displayed(span.expression)
    } else if (ts.isConditionalExpression(node)) { displayed(node.whenTrue); displayed(node.whenFalse) }
    else if (ts.isBinaryExpression(node)) {
      if ([ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.PlusToken].includes(node.operatorToken.kind)) { displayed(node.left); displayed(node.right) }
      else if (node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) displayed(node.right)
    }
    else if (ts.isJsxExpression(node) && node.expression) displayed(node.expression)
    else if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isNonNullExpression(node)) displayed(node.expression)
  }
  function visit(node: ts.Node) {
    if (report && ts.isCallExpression(node)) checkCall(node, source, report)
    // A key kept in state can be translated later. A literal in rendered
    // children or a native attribute is already the final string.
    rendered = ts.isJsxText(node) || ts.isJsxExpression(node) ||
      (ts.isJsxAttribute(node) && ts.isJsxAttributes(node.parent) &&
        /^[a-z]/.test(node.parent.parent.tagName.getText(source)))
    if (ts.isJsxText(node)) add(node.text)
    if (ts.isJsxAttribute(node) && attributes.test(node.name.getText(source)) && node.initializer) displayed(node.initializer)
    if (ts.isJsxExpression(node) && (ts.isJsxElement(node.parent) || ts.isJsxFragment(node.parent))) {
      const parent = node.parent
      if (!ts.isJsxElement(parent) || !["style", "script"].includes(parent.openingElement.tagName.getText(source))) displayed(node)
    }
    rendered = false
    if (ts.isBindingElement(node) && attributes.test(node.name.getText(source)) && node.initializer) displayed(node.initializer)
    if (ts.isVariableDeclaration(node) && /^(?:rotateLabel|forkLineageTitle|STATUS_LABEL)$/.test(node.name.getText(source)) && node.initializer) {
      if (ts.isObjectLiteralExpression(node.initializer)) node.initializer.properties.forEach(p => { if (ts.isPropertyAssignment(p)) displayed(p.initializer) })
      else displayed(node.initializer)
    }
    if ((ts.isCallExpression(node) && setters.test(node.expression.getText(source))) || (ts.isNewExpression(node) && /Error$/.test(node.expression.getText(source)))) {
      // Library provider invariants are developer diagnostics, never UI copy.
      if (!(file.startsWith("lib/") && ts.isNewExpression(node) && node.expression.getText(source) === "CodevalancheUiError")) {
        for (const arg of node.arguments ?? []) displayed(arg)
      }
    }
    if (ts.isCallExpression(node) && /^(?:React\.)?createElement$/.test(node.expression.getText(source))) {
      const [tag, props, ...children] = node.arguments
      rendered = !!tag && ts.isStringLiteralLike(tag)
      if (props && ts.isObjectLiteralExpression(props)) for (const prop of props.properties) {
        if (ts.isPropertyAssignment(prop) && attributes.test(prop.name.getText(source).replace(/^['"]|['"]$/g, ""))) displayed(prop.initializer)
      }
      rendered = true
      children.forEach(displayed)
      rendered = false
    }
    if (ts.isCallExpression(node) && node.expression.getText(source) === "reportCodevalancheProfileAvatarError" && node.arguments[1]) displayed(node.arguments[1])
    if (ts.isReturnStatement(node) && node.expression) {
      let parent: ts.Node | undefined = node.parent
      while (parent && !ts.isFunctionDeclaration(parent)) parent = parent.parent
      if (parent && parent.name?.text === "formatVisualDiffStatus") displayed(node.expression)
    }
    if (ts.isVariableDeclaration(node) && node.name.getText(source) === "FILE_TEMPLATE_OPTIONS" && node.initializer) {
      function labels(n: ts.Node) { if (ts.isPropertyAssignment(n) && n.name.getText(source) === "label") displayed(n.initializer); ts.forEachChild(n, labels) }
      labels(node.initializer)
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return [...found].sort()
}
