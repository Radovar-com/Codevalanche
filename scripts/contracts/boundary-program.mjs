// Read-only TypeScript program. Resolve the project's pinned compiler even when
// the guard is invoked from a separate review directory.
import { createRequire } from "node:module"
import { resolve, relative } from "node:path"
import { createHash } from "node:crypto"
import { API_PREFIX } from "./workspace-routes-gen.mjs"

export const ts = createRequire(resolve("package.json"))("typescript")
const roots = ["app", "lib", "components", "hooks", "web-remote"]
const extensions = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"]
const slash = file => file.replaceAll("\\", "/")
const diagnostic = item => ts.flattenDiagnosticMessageText(item.messageText, "\n")
export const digest = data => createHash("sha256").update(data).digest("hex")
export const clientFile = "lib/generated/contracts/agent-actions/index.ts"
export const routesFile = "lib/generated/contracts/agent-message/index.ts"
export const repliesFile = "lib/agent/codevalancheAgentMessage.generated.ts"
export const pilot = Object.freeze({
  "runs.approve": "approveRun", "runs.question": "answerQuestion", "runs.cancel": "cancelRun",
})
export const access = node => ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)
export const cast = node => ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)
export const unwrap = node => {
  while (ts.isParenthesizedExpression(node) || ts.isNonNullExpression(node) || cast(node)
    || ts.isSatisfiesExpression(node) || ts.isAwaitExpression(node)) node = node.expression
  return node
}
export function parentFunction(node) {
  while (node && !ts.isFunctionLike(node)) node = node.parent
  return node
}

function createBoundaryProgram(root, fixtures) {
  const virtual = fixtures && new Map(Object.entries(fixtures).map(([name, text]) => [slash(resolve(root, name)), text]))
  const names = virtual ? [...virtual.keys()] : roots.flatMap(dir =>
    ts.sys.readDirectory(resolve(root, dir), extensions, ["**/node_modules/**"]).map(slash))
  if (!names.length) throw Error("No UI sources")
  const config = virtual ? { config: { compilerOptions: {
    lib: ["dom", "esnext"], target: "ESNext", module: "ESNext", moduleResolution: "bundler", strict: true,
    paths: { "@/*": ["./*"] }, jsx: "react-jsx", types: [], allowImportingTsExtensions: true,
  } } } : ts.readConfigFile(resolve(root, "tsconfig.json"), ts.sys.readFile)
  if (config.error) throw Error(diagnostic(config.error))
  const { options, errors } = ts.convertCompilerOptionsFromJson(config.config.compilerOptions, root)
  if (errors.length) throw Error(errors.map(diagnostic).join("\n"))
  const settings = { ...options, allowJs: true, noEmit: true, incremental: false, tsBuildInfoFile: undefined, skipLibCheck: true }
  const host = ts.createCompilerHost(settings, true)
  if (virtual) {
    const { fileExists, readFile, directoryExists } = host
    host.fileExists = name => virtual.has(slash(name)) || fileExists(name)
    host.readFile = name => virtual.get(slash(name)) ?? readFile(name)
    host.directoryExists = dir => names.some(name => name.startsWith(slash(dir) + "/")) || directoryExists(dir)
  }
  const program = ts.createProgram([...new Set(names)].sort(), settings, host)
  const files = names.map(name => {
    const file = program.getSourceFile(name)
    if (!file) throw Error("Unreadable source " + name)
    return file
  })
  return { files, program }
}

function add(map, key, value) {
  if (!key) return
  if (!map.has(key)) map.set(key, [])
  map.get(key).push(value)
}

export function boundaryModel(root, fixtures) {
  const { files, program } = createBoundaryProgram(root, fixtures)
  const checker = program.getTypeChecker()
  const byName = new Map(files.map(file => [slash(relative(root, file.fileName)), file]))
  const path = node => slash(relative(root, node.getSourceFile().fileName))
  const pos = node => {
    const sf = node.getSourceFile()
    const { line, character } = sf.getLineAndCharacterOfPosition(node.getStart(sf))
    return { file: path(node), line: line + 1, column: character + 1 }
  }
  const issues = []
  for (const error of [...program.getOptionsDiagnostics(), ...program.getGlobalDiagnostics(), ...program.getSyntacticDiagnostics()]) {
    const where = error.file && error.start != null ? error.file.getLineAndCharacterOfPosition(error.start) : null
    issues.push({ file: error.file && path(error.file), line: where && where.line + 1, code: error.code, detail: diagnostic(error) })
  }
  const resolved = new WeakMap()
  function symbol(node) {
    if (!node) return
    if (!resolved.has(node)) {
      let value = checker.getSymbolAtLocation(ts.isPropertyAccessExpression(node) ? node.name : node)
      if (value && value.flags & ts.SymbolFlags.Alias) value = checker.getAliasedSymbol(value)
      resolved.set(node, value)
    }
    return resolved.get(node)
  }
  const identifiers = new Map(), writes = new Map(), returns = new Map(), aliases = new Map()
  const calls = [], types = [], uses = [], casts = [], shapes = [], keys = [], imports = []
  function visit(n) {
    if (ts.isIdentifier(n)) add(identifiers, n.text, n)
    if (ts.isImportSpecifier(n) || ts.isExportSpecifier(n) || ts.isImportClause(n) && n.name) {
      add(aliases, symbol(n.name), n.name.text)
    }
    if (ts.isImportDeclaration(n) || ts.isExportDeclaration(n) && n.moduleSpecifier) imports.push(n)
    if (ts.isReturnStatement(n) && n.expression) add(returns, parentFunction(n), n.expression)
    if (ts.isArrowFunction(n) && !ts.isBlock(n.body)) add(returns, n, n.body)
    if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken) add(writes, symbol(n.left), n.right)
    if (ts.isCallExpression(n) || ts.isNewExpression(n)) calls.push(n)
    if (cast(n) || ts.isSatisfiesExpression(n)) casts.push(n)
    if (ts.isTypeAliasDeclaration(n) || ts.isInterfaceDeclaration(n)) types.push(n)
    if (ts.isInterfaceDeclaration(n) || ts.isTypeLiteralNode(n) || ts.isIntersectionTypeNode(n)) shapes.push(n)
    if (ts.isElementAccessExpression(n) || ts.isBindingElement(n) && n.propertyName) uses.push(n)
    if (ts.isTemplateExpression(n) || ts.isStringLiteralLike(n) && n.text.includes(API_PREFIX)) keys.push(n)
    ts.forEachChild(n, visit)
  }
  for (const file of files) visit(file)
  const bySymbol = new Map()
  function refs(key) {
    if (!key || !key.declarations?.length) return []
    if (!bySymbol.has(key)) {
      const nodes = new Set()
      for (const name of new Set([key.name, ...(aliases.get(key) || [])])) {
        for (const id of identifiers.get(name) || []) {
          const owner = id.parent
          if (ts.isBinaryExpression(owner) && owner.left === id && owner.operatorToken.kind === ts.SyntaxKind.EqualsToken) continue
          if ((ts.isImportSpecifier(owner) || ts.isExportSpecifier(owner) || ts.isImportClause(owner))
            || owner.name === id && !ts.isPropertyAccessExpression(owner) && !ts.isShorthandPropertyAssignment(owner)
            || ts.isTypeNode(owner) || ts.isQualifiedName(owner)) continue
          const candidate = ts.isShorthandPropertyAssignment(owner) ? checker.getShorthandAssignmentValueSymbol(owner) : symbol(id)
          if (candidate === key) nodes.add(ts.isPropertyAccessExpression(owner) && owner.name === id ? owner : id)
        }
      }
      bySymbol.set(key, [...nodes])
    }
    return bySymbol.get(key)
  }
  function exported(file, name) {
    const sf = byName.get(file)
    const mod = sf && symbol(sf)
    if (!mod) return
    return checker.getExportsOfModule(mod).find(value => value.name === name)
  }
  return { checker, files, byName, pos, symbol, refs, path, issues, calls, casts, types, shapes, uses, keys,
    imports, returns, writes, exported, identifiers }
}
