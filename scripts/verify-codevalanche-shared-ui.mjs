#!/usr/bin/env node
import { createHash } from "node:crypto"
import { existsSync, readFileSync, readdirSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import ts from "typescript"

const SCRIPT_PATH = fileURLToPath(import.meta.url)
const REPO_ROOT = path.resolve(path.dirname(SCRIPT_PATH), "..")
const CONTRACT_PATH = path.join(REPO_ROOT, "scripts/codevalanche-shared-ui-contract.json")
const NATIVE_CONTROLS = new Set(["button", "input", "textarea", "select"])
const INTERACTIVE_RADIX_PACKAGES = new Set(["accordion", "alert-dialog", "checkbox", "collapsible", "context-menu", "dialog", "dropdown-menu", "hover-card", "menubar", "navigation-menu", "popover", "radio-group", "scroll-area", "select", "slider", "switch", "tabs", "toggle", "toggle-group", "toolbar", "tooltip"].map((family) => `@radix-ui/react-${family}`))
const printer = ts.createPrinter({ removeComments: true })
const posix = (value) => String(value).replace(/\\/gu, "/").replace(/^\.\//u, "")
const canonicalPath = (value) => /^(?:components\/ui\/|lib\/ui\/)/u.test(posix(value))
const sharedFamily = (specifier) => /(?:^|\/)components\/ui\/([^/.]+)(?:\.[cm]?[jt]sx?)?$/u.exec(posix(specifier))?.[1] ?? null

function location(node, file) {
  const start = file.getLineAndCharacterOfPosition(node.getStart(file))
  return { line: start.line + 1, column: start.character + 1 }
}

function ownerOf(node) {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if ((ts.isFunctionDeclaration(parent) || ts.isMethodDeclaration(parent)) && parent.name) return parent.name.getText()
    if (ts.isVariableDeclaration(parent) && parent.initializer && (ts.isArrowFunction(parent.initializer) || ts.isFunctionExpression(parent.initializer) || (ts.isCallExpression(parent.initializer) && parent.initializer.arguments.some((item) => ts.isArrowFunction(item) || ts.isFunctionExpression(item))))) return parent.name.getText()
  }
  return "<module>"
}

// Retain the reviewed hidden subtree and early-return boundaries. For a local
// native helper, also bind approval to its same-module JSX call-site boundaries.
function boundaryParts(node, file, constants) {
  const parts = []
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (ts.isJsxElement(parent)) for (const attribute of parent.openingElement.attributes.properties) {
      if (!ts.isJsxAttribute(attribute)) continue
      const name = attribute.name.getText(file)
      const initializer = attribute.initializer
      const expression = initializer && ts.isJsxExpression(initializer) ? initializer.expression : initializer
      if (name === "hidden" || name === "aria-hidden" || (name === "className" && classStrings(expression, constants).some((value) => value.split(/\s+/u).includes("hidden")))) parts.push(printer.printNode(ts.EmitHint.Unspecified, attribute, file))
    }
    if (ts.isFunctionDeclaration(parent) || ts.isFunctionExpression(parent) || ts.isArrowFunction(parent)) {
      if (parent.body && ts.isBlock(parent.body)) for (const statement of parent.body.statements) {
        if (!ts.isIfStatement(statement)) continue
        const branch = statement.thenStatement
        const returns = ts.isReturnStatement(branch) ? [branch] : ts.isBlock(branch) ? branch.statements.filter(ts.isReturnStatement) : []
        if (returns.some((item) => item.expression?.kind === ts.SyntaxKind.NullKeyword)) parts.push(printer.printNode(ts.EmitHint.Unspecified, statement, file))
      }
      // Anonymous map/effect callbacks do not own the reviewed renderer gate.
      if (ts.isFunctionDeclaration(parent) && parent.name) break
      if (parent.parent && ts.isVariableDeclaration(parent.parent)) break
    }
  }
  return parts
}

function validateExceptions(exceptions, shared = false) {
  const ids = new Set()
  for (const item of exceptions) {
    if (!item.id || ids.has(item.id) || !item.path || /[*?]/u.test(item.path)
      || !item.context?.trim() || !item.reason?.trim() || !item.kind || !item.mounting
      || !(shared ? /^[A-Z_$][\w.$]*$/u.test(item.selector?.tag ?? "") : NATIVE_CONTROLS.has(item.selector?.tag)) || !item.selector?.owner
      || !/^[a-f0-9]{64}$/u.test(item.selector?.fingerprint ?? "")
      || !/^[a-f0-9]{64}$/u.test(item.selector?.contextFingerprint ?? "")
      || !Number.isInteger(item.selector?.occurrence) || item.selector.occurrence < 1) {
      throw new Error(`Invalid shared UI exception: ${item.id ?? "unnamed"}; require an exact path, finite selector, context, reason, kind and mounting evidence`)
    }
    ids.add(item.id)
  }
}

function validateCanonicalAdapters(adapters) {
  const mountingKinds = new Set(["module-reachable", "render-confirmed", "render-confirmed-hidden", "confirmed-not-rendered", "development-only", "source-only"])
  for (const item of adapters) {
    if (typeof item.path !== "string" || !item.path.trim() || /[*?]/u.test(item.path)
      || typeof item.context !== "string" || !item.context.trim()
      || typeof item.reason !== "string" || !item.reason.trim()
      || item.kind !== "existing-shared-adapter" || !mountingKinds.has(item.mounting)
      || !NATIVE_CONTROLS.has(item.selector?.tag)
      || typeof item.selector?.owner !== "string" || !item.selector.owner.trim()
      || !/^[a-f0-9]{64}$/u.test(item.selector?.fingerprint ?? "")
      || !/^[a-f0-9]{64}$/u.test(item.selector?.contextFingerprint ?? "")
      || !Number.isInteger(item.selector?.occurrence) || item.selector.occurrence < 1) {
      throw new Error(`Invalid shared UI canonical adapter: ${item.path ?? "unnamed"}; require an exact path, finite native selector, context, reason, reviewed kind and mounting evidence`)
    }
  }
}

function matchesSelector(item, sourcePath, selector) {
  return item.path === sourcePath && ["tag", "owner", "fingerprint", "occurrence", "contextFingerprint"].every((key) => item.selector?.[key] === selector[key])
}

function interactionTokenParts(token) {
  const parts = []
  let start = 0, depth = 0
  token = token.replace(/^!|!$/gu, "")
  for (let index = 0; index < token.length; index++) {
    if (token[index] === "\\") { index++; continue }
    if (token[index] === "[" || token[index] === "(") depth++
    else if (token[index] === "]" || token[index] === ")") depth--
    else if (token[index] === ":" && depth === 0) { parts.push(token.slice(start, index)); start = index + 1 }
  }
  parts.push(token.slice(start))
  return { utility: parts.pop().replace(/^!|!$/gu, ""), variants: parts }
}

function hasLocalInteractionOverride(classes) {
  const sharedTokens = new Set(["duration-[var(--motion-base)]", "ease-[var(--ease-out)]"])
  return classes.flatMap((value) => value.split(/\s+/u)).some((token) => {
    const { utility, variants } = interactionTokenParts(token)
    if (sharedTokens.has(utility)) return false
    return /^(?:duration-(?:\d|\[)|ease-|transition-all$)/u.test(utility)
      || (variants.includes("active") && utility.startsWith("scale-"))
      || (variants.includes("focus-visible") && utility === "ring-0")
  })
}

function importRecord(node, file) {
  if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
    const clause = node.importClause
    if (clause?.isTypeOnly) return null
    const bindings = []
    if (clause?.name) bindings.push({ local: clause.name.text, imported: "default" })
    const named = clause?.namedBindings
    if (named && ts.isNamespaceImport(named)) bindings.push({ local: named.name.text, imported: "*" })
    if (named && ts.isNamedImports(named)) for (const item of named.elements) {
      if (!item.isTypeOnly) bindings.push({ local: item.name.text, imported: (item.propertyName ?? item.name).text })
    }
    if (clause && bindings.length === 0) return null
    return { specifier: node.moduleSpecifier.text, kind: "import", bindings, ...location(node, file) }
  }
  if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier) && !node.isTypeOnly) {
    const bindings = []
    if (node.exportClause && ts.isNamedExports(node.exportClause)) for (const item of node.exportClause.elements) {
      if (!item.isTypeOnly) bindings.push({ local: item.name.text, imported: (item.propertyName ?? item.name).text })
    }
    if (node.exportClause && ts.isNamedExports(node.exportClause) && bindings.length === 0) return null
    return { specifier: node.moduleSpecifier.text, kind: "reexport", bindings, ...location(node, file) }
  }
  if (ts.isCallExpression(node) && node.arguments.length > 0 && ts.isStringLiteral(node.arguments[0])) {
    const kind = node.expression.kind === ts.SyntaxKind.ImportKeyword ? "dynamic-import"
      : ts.isIdentifier(node.expression) && node.expression.text === "require" ? "require" : null
    if (kind) return { specifier: node.arguments[0].text, kind, bindings: [], ...location(node, file) }
  }
  return null
}

function classStrings(expression, constants, visited = new Set(), importedReferences = null) {
  if (!expression) return []
  if (Array.isArray(expression)) return expression
  if (ts.isStringLiteralLike(expression)) return [expression.text]
  if (ts.isIdentifier(expression)) {
    if (visited.has(expression.text)) return []
    const next = new Set(visited).add(expression.text)
    if (!constants.has(expression.text) && importedReferences?.has(expression.text)) return [{ imported: expression.text }]
    return classStrings(constants.get(expression.text), constants, next, importedReferences)
  }
  if (ts.isConditionalExpression(expression)) return [expression.whenTrue, expression.whenFalse].flatMap((item) => classStrings(item, constants, visited, importedReferences))
  if (ts.isBinaryExpression(expression)) return (expression.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ? [expression.right] : [expression.left, expression.right]).flatMap((item) => classStrings(item, constants, visited, importedReferences))
  if (ts.isArrayLiteralExpression(expression)) return expression.elements.flatMap((item) => classStrings(item, constants, visited, importedReferences))
  if (ts.isTemplateExpression(expression)) return [expression.head.text, ...expression.templateSpans.flatMap((span) => [...classStrings(span.expression, constants, visited, importedReferences), span.literal.text])]
  if (ts.isParenthesizedExpression(expression) || ts.isAsExpression(expression) || ts.isNonNullExpression(expression)) return classStrings(expression.expression, constants, visited, importedReferences)
  if (ts.isCallExpression(expression)) {
    const callee = expression.expression
    if (ts.isIdentifier(callee) && ["cn", "clsx", "twMerge"].includes(callee.text)) return expression.arguments.flatMap((item) => classStrings(item, constants, visited, importedReferences))
    if (ts.isPropertyAccessExpression(callee) && callee.name.text === "join") return classStrings(callee.expression, constants, visited, importedReferences)
  }
  if (ts.isObjectLiteralExpression(expression)) return expression.properties.flatMap((item) => ts.isPropertyAssignment(item) && ts.isStringLiteralLike(item.name) ? [item.name.text] : [])
  return []
}

function skinReason(family, classes) {
  const tokens = new Set(classes.join(" ").split(/\s+/u))
  const every = (values) => values.every((value) => tokens.has(value))
  if (["dropdown-menu", "context-menu"].includes(family)) {
    if (every(["items-center", "gap-2", "rounded-lg", "px-2", "text-platform-caption"]) && (tokens.has("min-h-8") || tokens.has("h-8"))) return "Compact menu row presentation belongs to the shared compact variant."
    if (every(["rounded-xl", "p-1.5"])) return "Compact menu surface presentation belongs to the shared compact variant."
    if (every(["px-2", "pb-1", "pt-1.5", "text-platform-meta", "uppercase", "tracking-wide"])) return "Compact menu label presentation belongs to the shared compact variant."
  }
  if (family === "select" && (every(["text-platform-caption", "leading-4"]) || every(["text-platform-caption", "leading-normal"]) || every(["text-xs", "leading-4"]))) return "Select label typography belongs to a shared trigger presentation."
  return null
}

/** Read-only AST analysis. Selectors describe exact native openings, never a whole file. */
export function analyzeCodevalancheSharedUiSource({ path: sourcePath, source, exceptions = [], interactionExceptions = [], canonicalAdapters = [], reachability = "source-only", canonicalBindings = {}, importedClassValues = {}, mountingEvidence = [] }) {
  sourcePath = posix(sourcePath)
  validateExceptions(exceptions)
  validateExceptions(interactionExceptions, true)
  validateCanonicalAdapters(canonicalAdapters)
  const file = ts.createSourceFile(sourcePath, source, ts.ScriptTarget.Latest, true, /[jt]sx$/u.test(sourcePath) ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
  if (file.parseDiagnostics.length) {
    const diagnostic = file.parseDiagnostics[0]
    const start = file.getLineAndCharacterOfPosition(diagnostic.start ?? 0)
    throw new Error(`Shared UI source parse failed: ${sourcePath}:${start.line + 1}:${start.character + 1}: ${ts.flattenDiagnosticMessageText(diagnostic.messageText, " ")}`)
  }
  const runtimeImports = [], findings = [], nativeControls = [], sharedControls = []
  const constants = new Map(Object.entries(importedClassValues)), bindings = new Map(Object.entries(canonicalBindings)), occurrences = new Map(), jsxOpenings = [], localExports = {}
  const collect = (node) => {
    const imported = importRecord(node, file)
    if (imported) {
      runtimeImports.push(imported)
      const family = sharedFamily(imported.specifier)
      if (family && imported.kind === "import") for (const binding of imported.bindings) bindings.set(binding.local, { family, imported: binding.imported })
      if (INTERACTIVE_RADIX_PACKAGES.has(imported.specifier) && !canonicalPath(sourcePath)) findings.push({ rule: "direct-primitive-import", path: sourcePath, ...location(node, file), reachability, context: imported.specifier, reason: "Import or extend the shared primitive instead of bypassing it at a feature call site." })
    }
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) constants.set(node.name.text, node.initializer)
    if (ts.isExportDeclaration(node) && !node.moduleSpecifier && !node.isTypeOnly && node.exportClause && ts.isNamedExports(node.exportClause)) for (const item of node.exportClause.elements) if (!item.isTypeOnly) localExports[item.name.text] = (item.propertyName ?? item.name).text
    if (ts.isExportAssignment(node) && ts.isIdentifier(node.expression)) localExports.default = node.expression.text
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) jsxOpenings.push(node)
    ts.forEachChild(node, collect)
  }
  collect(file)
  // Simple local aliases are bounded by the number of declarations; no symbol/type program.
  for (let pass = 0; pass < constants.size; pass++) {
    let changed = false
    for (const [name, expression] of constants) if (!bindings.has(name) && ts.isIdentifier(expression) && bindings.has(expression.text)) { bindings.set(name, bindings.get(expression.text)); changed = true }
    if (!changed) break
  }
  const identifierAliasTarget = (name) => {
    const visited = new Set()
    while (constants.get(name) && !Array.isArray(constants.get(name)) && ts.isIdentifier(constants.get(name))) {
      if (visited.has(name)) return null
      visited.add(name)
      name = constants.get(name).text
    }
    return name
  }
  const selectorFor = (node, tag, owner) => {
    const opening = printer.printNode(ts.EmitHint.Unspecified, node, file).replace(/\r\n/gu, "\n")
    const fingerprint = createHash("sha256").update(opening).digest("hex")
    const key = `${owner}:${tag}:${fingerprint}`
    const occurrence = (occurrences.get(key) ?? 0) + 1
    occurrences.set(key, occurrence)
    const contextFingerprint = createHash("sha256").update(JSON.stringify({ direct: boundaryParts(node, file, constants), helperCallsites: jsxOpenings.filter((item) => identifierAliasTarget(item.tagName.getText(file)) === owner).map((item) => boundaryParts(item, file, constants)) })).digest("hex")
    return { tag, owner, fingerprint, occurrence, contextFingerprint }
  }
  const inspect = (node) => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tag = node.tagName.getText(file)
      const owner = ownerOf(node)
      if (NATIVE_CONTROLS.has(tag) && !canonicalPath(sourcePath)) {
        const selector = selectorFor(node, tag, owner)
        const sameSelector = (item) => matchesSelector(item, sourcePath, selector)
        const exception = exceptions.find(sameSelector) ?? null
        const canonicalAdapter = canonicalAdapters.find(sameSelector) ?? null
        const mounting = mountingEvidence.find(sameSelector)
        const type = node.attributes.properties.find((attribute) => ts.isJsxAttribute(attribute) && attribute.name.getText(file) === "type")
        const nativeType = type?.initializer && ts.isStringLiteral(type.initializer) ? type.initializer.text : tag === "input" ? "text/default" : null
        const item = { path: sourcePath, ...location(node, file), tag, nativeType, owner, selector, reachability: exception?.mounting ?? mounting?.mounting ?? reachability, context: exception?.context ?? canonicalAdapter?.context ?? mounting?.context ?? owner, reason: exception?.reason ?? canonicalAdapter?.reason ?? null, exception, canonicalAdapter }
        nativeControls.push(item)
        if (!exception && !canonicalAdapter) findings.push({ ...item, rule: "native-control", reason: "Ordinary or unreviewed native control: adopt its shared family or obtain a named semantic exception." })
      }
      const [local, member] = tag.split(".")
      const shared = bindings.get(local)
      if (shared && (!member || shared.imported === "*")) {
        const selector = selectorFor(node, tag, owner)
        const interactionException = interactionExceptions.find((item) => matchesSelector(item, sourcePath, selector)) ?? null
        sharedControls.push({ path: sourcePath, ...location(node, file), owner, tag, selector, interactionException, family: shared.family, imported: member ?? shared.imported, reachability: interactionException?.mounting ?? reachability })
        const className = node.attributes.properties.find((attribute) => ts.isJsxAttribute(attribute) && attribute.name.getText(file) === "className")
        const initializer = className?.initializer
        const classes = classStrings(initializer && ts.isJsxExpression(initializer) ? initializer.expression : initializer, constants)
        const copied = skinReason(shared.family, classes)
        if (copied) findings.push({ rule: "copied-family-skin", path: sourcePath, ...location(node, file), reachability, context: `${owner}: ${tag}`, reason: copied, classes })
        if (hasLocalInteractionOverride(classes) && !interactionException) findings.push({ rule: "local-interaction-override", path: sourcePath, ...location(node, file), reachability, context: `${owner}: ${tag}`, reason: "Local timing, press or focus override needs review in the common interaction family.", classes })
      }
    }
    ts.forEachChild(node, inspect)
  }
  inspect(file)
  const importedReferences = new Set(runtimeImports.filter((item) => item.kind === "import").flatMap((item) => item.bindings.map((binding) => binding.local)))
  return { path: sourcePath, findings, nativeControls, runtimeImports, sharedControls, localExports, localAliases: Object.fromEntries([...constants].filter(([, expression]) => !Array.isArray(expression) && ts.isIdentifier(expression)).map(([name, expression]) => [name, expression.text])), classValues: Object.fromEntries([...constants].map(([name, expression]) => [name, classStrings(expression, constants)])), classReferences: Object.fromEntries([...constants].map(([name, expression]) => [name, classStrings(expression, constants, new Set(), importedReferences)])) }
}

function walkSources(root, relative) {
  const found = [], absolute = path.join(root, relative)
  if (!existsSync(absolute)) return found
  for (const entry of readdirSync(absolute, { withFileTypes: true })) {
    if (entry.isSymbolicLink() || entry.name.startsWith(".") || ["node_modules", "target", "scratchpad"].includes(entry.name)) continue
    const child = posix(path.join(relative, entry.name))
    if (entry.isDirectory()) found.push(...walkSources(root, child))
    else if (entry.isFile() && /\.[cm]?[jt]sx?$/u.test(entry.name) && !/\.d\.[cm]?ts$/u.test(entry.name)) found.push(child)
  }
  return found
}

/** Scan Studio branches and their local runtime dependency graph, without executing product code. */
export function scanCodevalancheSharedUi({ root = REPO_ROOT, contract = JSON.parse(readFileSync(CONTRACT_PATH, "utf8")) } = {}) {
  root = path.resolve(root)
  validateExceptions(contract.exceptions ?? [])
  validateExceptions(contract.interactionExceptions ?? [], true)
  validateCanonicalAdapters(contract.canonicalAdapters ?? [])
  if (contract.schemaVersion !== 1 || !Array.isArray(contract.scopeRoots) || !Array.isArray(contract.entrypoints)) throw new Error("Invalid shared UI contract schema/scope")
  const configPath = ts.findConfigFile(root, ts.sys.fileExists, "tsconfig.json")
  const config = configPath ? ts.readConfigFile(configPath, ts.sys.readFile).config : {}
  const options = ts.parseJsonConfigFileContent(config, ts.sys, root).options
  const parsed = new Map(), edges = [], pending = [...new Set([...contract.scopeRoots.flatMap((scope) => walkSources(root, scope)), ...contract.entrypoints, ...(contract.auxiliaryPaths ?? [])])]
  const resolve = (specifier, from) => {
    const resolved = ts.resolveModuleName(specifier, path.join(root, from), options, ts.sys).resolvedModule?.resolvedFileName
    if (!resolved) return null
    const relative = posix(path.relative(root, resolved))
    return relative.startsWith("../") || relative.includes("node_modules/") || !/\.[cm]?[jt]sx?$/u.test(relative) || /\.d\.[cm]?ts$/u.test(relative) ? null : relative
  }
  while (pending.length) {
    const relative = pending.shift()
    if (parsed.has(relative) || !existsSync(path.join(root, relative))) continue
    const source = readFileSync(path.join(root, relative), "utf8")
    const record = analyzeCodevalancheSharedUiSource({ path: relative, source })
    parsed.set(relative, { source, record })
    for (const imported of record.runtimeImports) {
      const target = resolve(imported.specifier, relative)
      edges.push({ from: relative, to: target, ...imported })
      if (target && !parsed.has(target)) pending.push(target)
    }
  }
  const reachable = new Set(), queue = [...contract.entrypoints]
  while (queue.length) {
    const current = queue.shift()
    if (reachable.has(current)) continue
    reachable.add(current)
    for (const edge of edges) if (edge.from === current && edge.to) queue.push(edge.to)
  }
  const resolveBinding = (modulePath, exportName, visited = new Set()) => {
    const key = `${modulePath}:${exportName}`
    if (visited.has(key)) return null
    visited = new Set(visited).add(key)
    if (sharedFamily(modulePath)) return { family: sharedFamily(modulePath), imported: exportName }
    const record = parsed.get(modulePath)?.record
    let local = record?.localExports[exportName] ?? exportName
    const aliases = new Set()
    while (record?.localAliases[local] && !aliases.has(local)) { aliases.add(local); local = record.localAliases[local] }
    for (const edge of edges) if (edge.from === modulePath && edge.kind === "import" && edge.to) {
      const imported = edge.bindings.find((binding) => binding.local === local)
      if (imported) return resolveBinding(edge.to, imported.imported, visited)
    }
    for (const edge of edges) {
      if (edge.from !== modulePath || edge.kind !== "reexport" || !edge.to) continue
      const named = edge.bindings.find((binding) => binding.local === exportName)
      if (named || edge.bindings.length === 0) {
        const resolved = resolveBinding(edge.to, named?.imported ?? exportName, visited)
        if (resolved) return resolved
      }
    }
    return null
  }
  const resolveClasses = (modulePath, exportName, visited = new Set()) => {
    const key = `${modulePath}:${exportName}`
    if (visited.has(key) || canonicalPath(modulePath)) return []
    visited = new Set(visited).add(key)
    const record = parsed.get(modulePath)?.record
    let localName = record?.localExports[exportName] ?? exportName
    const aliases = new Set()
    while (record?.localAliases[localName]) {
      if (aliases.has(localName)) return []
      aliases.add(localName)
      localName = record.localAliases[localName]
    }
    const local = record?.classReferences[localName]?.flatMap((item) => {
      if (typeof item === "string") return [item]
      for (const edge of edges) if (edge.from === modulePath && edge.kind === "import" && edge.to) {
        const imported = edge.bindings.find((binding) => binding.local === item.imported)
        if (imported) return resolveClasses(edge.to, imported.imported, visited)
      }
      return []
    })
    if (local?.length) return local
    for (const edge of edges) if (edge.from === modulePath && edge.kind === "import" && edge.to) {
      const imported = edge.bindings.find((binding) => binding.local === localName)
      if (imported) {
        const classes = resolveClasses(edge.to, imported.imported, visited)
        if (classes.length) return classes
      }
    }
    for (const edge of edges) {
      if (edge.from !== modulePath || edge.kind !== "reexport" || !edge.to) continue
      const named = edge.bindings.find((binding) => binding.local === exportName)
      if (named || edge.bindings.length === 0) {
        const classes = resolveClasses(edge.to, named?.imported ?? exportName, visited)
        if (classes.length) return classes
      }
    }
    return []
  }
  const findings = [], nativeControls = [], sharedControls = [], modules = []
  for (const [relative, { source }] of [...parsed.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const canonicalBindings = {}, importedClassValues = {}
    for (const edge of edges) if (edge.from === relative && edge.kind === "import" && edge.to) for (const binding of edge.bindings) {
      const resolved = resolveBinding(edge.to, binding.imported)
      if (resolved) canonicalBindings[binding.local] = resolved
      const classes = resolveClasses(edge.to, binding.imported)
      if (classes.length) importedClassValues[binding.local] = classes
    }
    const reachability = reachable.has(relative) ? "module-reachable" : "source-only"
    const record = analyzeCodevalancheSharedUiSource({ path: relative, source, exceptions: contract.exceptions ?? [], interactionExceptions: contract.interactionExceptions ?? [], canonicalAdapters: contract.canonicalAdapters ?? [], mountingEvidence: contract.mountingEvidence ?? [...(contract.ordinaryPositions ?? []), ...(contract.canonicalAdapters ?? [])], reachability, canonicalBindings, importedClassValues })
    if (!canonicalPath(relative)) { findings.push(...record.findings); nativeControls.push(...record.nativeControls); sharedControls.push(...record.sharedControls) }
    modules.push({ path: relative, reachability, canonicalImplementation: canonicalPath(relative), runtimeImporters: edges.filter((edge) => edge.to === relative).map((edge) => ({ path: edge.from, line: edge.line, kind: edge.kind })) })
  }
  const used = new Set(nativeControls.filter((item) => item.exception).map((item) => item.exception.id))
  const interactionUsed = new Set(sharedControls.filter((item) => item.interactionException).map((item) => item.interactionException.id))
  const inventoryReconciliation = (contract.ordinaryPositions ?? []).map((position) => {
    const remaining = nativeControls.find((item) => item.path === position.path && JSON.stringify(item.selector) === JSON.stringify(position.selector))
    return { ...position, status: remaining ? "pending-native-adoption" : "source-changed-needs-adoption-proof", currentLine: remaining?.line ?? null }
  })
  return {
    schemaVersion: 1, root: posix(root), entrypoints: contract.entrypoints, scopeRoots: contract.scopeRoots,
    findings, nativeControls, sharedControls, modules, edges, inventoryReconciliation,
    exceptions: (contract.exceptions ?? []).map((item) => ({ ...item, matched: used.has(item.id) })),
    interactionExceptions: (contract.interactionExceptions ?? []).map((item) => ({ ...item, matched: interactionUsed.has(item.id) })),
    opaqueBoundaries: contract.opaqueBoundaries ?? [], namedExportExclusions: contract.namedExportExclusions ?? [],
    summary: { modules: modules.length, nativeControls: nativeControls.length, ordinaryNativeActions: findings.filter((item) => item.rule === "native-control" && item.tag === "button").length, inventoryPendingOrdinaryActions: inventoryReconciliation.filter((item) => item.family === "button" && item.status === "pending-native-adoption").length, inventoryPendingIconSwitches: inventoryReconciliation.filter((item) => item.family === "switch" && item.status === "pending-native-adoption").length, unreviewedNativeFields: findings.filter((item) => item.rule === "native-control" && item.tag !== "button").length, sharedControls: sharedControls.length, exceptionsMatched: used.size, exceptionsUnmatched: (contract.exceptions ?? []).length - used.size, interactionExceptionsMatched: interactionUsed.size, interactionExceptionsUnmatched: (contract.interactionExceptions ?? []).length - interactionUsed.size, findings: findings.length, byRule: Object.fromEntries([...new Set(findings.map((item) => item.rule))].map((rule) => [rule, findings.filter((item) => item.rule === rule).length])) },
    limits: ["Source/module reachability is not live DOM, visual, native or backend proof.", "All scoped Studio branches are checked, including source-only branches; opaque package/native/embedded DOM is excluded.", "Only literal runtime import/require/reexport edges and simple local control aliases are resolved; computed loaders and higher-order render selection remain uncertain."]
  }
}

function main(args) {
  let root = REPO_ROOT, contractPath = CONTRACT_PATH, json = false
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]
    if (arg === "--json") json = true
    else if (arg === "--root" && args[index + 1]) root = args[++index]
    else if (arg === "--contract" && args[index + 1]) contractPath = args[++index]
    else throw new Error(`Unknown or incomplete argument: ${arg}`)
  }
  const report = scanCodevalancheSharedUi({ root, contract: JSON.parse(readFileSync(contractPath, "utf8")) })
  if (json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
  else {
    console.log(`Shared UI source conformance: ${report.findings.length} finding(s); ${report.summary.ordinaryNativeActions} ordinary native action(s), ${report.summary.unreviewedNativeFields} unreviewed native field(s); ${report.summary.inventoryPendingOrdinaryActions} pending audit ordinary action(s), ${report.summary.inventoryPendingIconSwitches} pending icon switch(es); ${report.summary.exceptionsMatched} named exception(s).`)
    for (const item of report.findings) console.log(`${item.path}:${item.line}:${item.column} [${item.rule}] [${item.reachability}] ${item.context}: ${item.reason}`)
    for (const item of [...report.exceptions, ...report.interactionExceptions].filter((exception) => !exception.matched)) console.log(`UNMATCHED exception ${item.id}: ${item.path} — ${item.context}; review selector or remove after an approved migration.`)
    console.log(report.limits.join("\n"))
  }
  process.exitCode = report.findings.length ? 1 : 0
}

if (process.argv[1] && path.resolve(process.argv[1]) === SCRIPT_PATH) {
  try { main(process.argv.slice(2)) } catch (error) { console.error(error.message); process.exitCode = 2 }
}
