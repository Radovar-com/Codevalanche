import { execFileSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import path from "node:path"
import ts from "typescript"

export const REPO_ROOT = path.resolve(import.meta.dirname, "../..")
const PRODUCT_ROOT = /^(?:app|lib|components|hooks|data|src|desktop\/bridge|desktop\/src-tauri\/src|desktop\/native\/rust)\//u
const JS_SOURCE = /\.(?:[cm]?[jt]s|[jt]sx)$/u
const PRODUCT_SOURCE = /\.(?:[cm]?[jt]s|[jt]sx|rs|css)$/u
const TEST_PATH = /(?:^|\/)(?:tests|__tests__|e2e)\/|\.(?:test|spec)\.[cm]?[jt]sx?$|_tests\.rs$/u
const GENERATED_TRANSLATION = /^lib\/localization\/bundles\//u
const MODULE_SUFFIXES = ["", ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", "/index.ts", "/index.tsx", "/index.js", "/index.mjs"]

export type ModuleGraph = {
  embeddedScripts?: Set<string>
  files: string[]
  source: Map<string, string>
  runtime: Map<string, Set<string>>
  types: Map<string, Set<string>>
  libApiImports: string[]
  libDynamicHoles: string[]
}

export function trackedFiles(root = REPO_ROOT): string[] {
  const names = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
    cwd: root, encoding: "utf8", maxBuffer: 64 << 20,
  }).split("\0").filter(Boolean).map((name) => name.replaceAll("\\", "/"))
  return [...new Set(names)].filter((name) => existsSync(path.join(root, name))).sort()
}

export function isProductSource(file: string): boolean {
  return PRODUCT_ROOT.test(file) && PRODUCT_SOURCE.test(file) && !TEST_PATH.test(file) && !GENERATED_TRANSLATION.test(file)
}

export function isGraphSource(file: string): boolean {
  return isProductSource(file) && JS_SOURCE.test(file) && !/\.d\.[cm]?ts$/u.test(file)
}

export function physicalLines(source: string): number {
  const lines = source.split(/\r?\n/u).length
  return source.endsWith("\n") ? lines - 1 : lines
}

export function sizeViolations(actual: ReadonlyMap<string, number>, caps: Readonly<Record<string, number>>, newFileCap = 1000): string[] {
  const failures: string[] = []
  for (const [file, count] of actual) {
    const ceiling = caps[file] ?? newFileCap
    if (count > ceiling) failures.push(`${file}: ${count} > ${ceiling}`)
  }
  return failures.sort()
}

function relativeCandidate(from: string, specifier: string): string | null {
  if (specifier.startsWith("@/")) return specifier.slice(2)
  if (specifier.startsWith("./") || specifier.startsWith("../")) {
    return path.posix.normalize(path.posix.join(path.posix.dirname(from), specifier))
  }
  return null
}

function resolveModule(from: string, specifier: string, files: ReadonlySet<string>): { candidate: string; resolved: string | null } | null {
  const candidate = relativeCandidate(from, specifier)
  if (candidate === null) return null
  const alternates = [candidate]
  if (/\.(?:js|jsx|mjs|cjs)$/u.test(candidate)) {
    const stem = candidate.replace(/\.(?:js|jsx|mjs|cjs)$/u, "")
    alternates.push(`${stem}.ts`, `${stem}.tsx`, `${stem}.mts`, `${stem}.cts`)
  }
  for (const base of alternates) {
    for (const suffix of MODULE_SUFFIXES) {
      const target = `${base}${suffix}`
      if (files.has(target)) return { candidate, resolved: target }
    }
  }
  return { candidate, resolved: null }
}

export function buildModuleGraph(root = REPO_ROOT, files = trackedFiles(root)): ModuleGraph {
  const graphFiles = files.filter((file) => JS_SOURCE.test(file) && !TEST_PATH.test(file) && !/\.d\.[cm]?ts$/u.test(file))
  const fileSet = new Set(graphFiles)
  const source = new Map<string, string>()
  const runtime = new Map<string, Set<string>>()
  const types = new Map<string, Set<string>>()
  const libApiImports: string[] = []
  const libDynamicHoles: string[] = []
  for (const file of graphFiles) {
    const code = readFileSync(path.join(root, file), "utf8")
    source.set(file, code)
    const rt = new Set<string>(), ty = new Set<string>()
    runtime.set(file, rt); types.set(file, ty)
    const kind = /\.[jt]sx$/u.test(file) ? ts.ScriptKind.TSX : /\.[cm]?js$/u.test(file) ? ts.ScriptKind.JS : ts.ScriptKind.TS
    const tree = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true, kind)
    const add = (specifier: string, typeOnly: boolean) => {
      const target = resolveModule(file, specifier, fileSet)
      if (!target) return
      if (file.startsWith("lib/") && target.candidate.startsWith("app/api/")) {
        libApiImports.push(`${file} -> ${target.candidate}`)
      }
      if (target.resolved) (typeOnly ? ty : rt).add(target.resolved)
    }
    const visit = (node: ts.Node): void => {
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
        const clause = node.importClause
        const names = clause?.namedBindings
        const namedTypes = names && ts.isNamedImports(names) && names.elements.length > 0 && names.elements.every((entry) => entry.isTypeOnly)
        add(node.moduleSpecifier.text, Boolean(clause?.isTypeOnly || (!clause?.name && namedTypes)))
      } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
        const names = node.exportClause
        const namedTypes = names && ts.isNamedExports(names) && names.elements.length > 0 && names.elements.every((entry) => entry.isTypeOnly)
        add(node.moduleSpecifier.text, Boolean(node.isTypeOnly || namedTypes))
      } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)) {
        add(node.argument.literal.text, true)
      } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference) && ts.isStringLiteral(node.moduleReference.expression)) {
        add(node.moduleReference.expression.text, false)
      } else if (ts.isCallExpression(node)) {
        const callee = node.expression
        const isImport = callee.kind === ts.SyntaxKind.ImportKeyword
        const isRequire = ts.isIdentifier(callee) && callee.text === "require"
        const isRequireResolve = ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && callee.expression.text === "require" && callee.name.text === "resolve"
        if ((isImport || isRequire || isRequireResolve) && node.arguments.length > 0) {
          const argument = node.arguments[0]
          if (ts.isStringLiteral(argument) || ts.isNoSubstitutionTemplateLiteral(argument)) add(argument.text, false)
          else if (file.startsWith("lib/")) {
            const expression = ts.createPrinter({ removeComments: true }).printNode(ts.EmitHint.Unspecified, node, tree)
            libDynamicHoles.push(`${file} ${expression.slice(0, 100)}`)
          }
        }
      } else if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "URL" && node.arguments && node.arguments.length >= 2) {
        const [specifier, base] = node.arguments
        if ((ts.isStringLiteral(specifier) || ts.isNoSubstitutionTemplateLiteral(specifier)) && /import\.meta\.url/u.test(base.getText(tree))) {
          add(specifier.text, false)
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(tree)
  }
  // Rust embeds JS at compile time. Follow literal includes relative to the
  // owning module and exclude comments, string contents and test-only files.
  const embeddedScripts = new Set<string>()
  const rustTokens = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|r(#*)"(?:[\s\S]*?)"\1|"(?:\\.|[^"\\])*"|\binclude_str!\s*\(\s*"([^"]+\.js)"\s*\)/gu
  for (const file of files) {
    if (!file.startsWith("desktop/src-tauri/src/") || !file.endsWith(".rs") || TEST_PATH.test(file) || path.posix.basename(file) === "tests.rs") continue
    const code = readFileSync(path.join(root, file), "utf8")
    if (!code.includes("include_str!")) continue
    for (const match of code.matchAll(rustTokens)) {
      if (!match[2]) continue
      const target = path.posix.join(path.posix.dirname(file), match[2])
      if (fileSet.has(target)) embeddedScripts.add(target)
    }
  }
  return { files, source, runtime, types, embeddedScripts, libApiImports: [...new Set(libApiImports)].sort(), libDynamicHoles: [...new Set(libDynamicHoles)].sort() }
}

export function runtimeCycles(graph: ModuleGraph): string[][] {
  let index = 0
  const indices = new Map<string, number>(), low = new Map<string, number>()
  const stack: string[] = [], onStack = new Set<string>(), cycles: string[][] = []
  const visit = (file: string): void => {
    indices.set(file, index); low.set(file, index); index += 1
    stack.push(file); onStack.add(file)
    for (const target of graph.runtime.get(file) ?? []) {
      if (!isGraphSource(target) || !graph.runtime.has(target)) continue
      if (!indices.has(target)) {
        visit(target)
        low.set(file, Math.min(low.get(file)!, low.get(target)!))
      } else if (onStack.has(target)) low.set(file, Math.min(low.get(file)!, indices.get(target)!))
    }
    if (low.get(file) !== indices.get(file)) return
    const component: string[] = []
    while (stack.length > 0) {
      const target = stack.pop()!
      onStack.delete(target); component.push(target)
      if (target === file) break
    }
    if (component.length > 1 || graph.runtime.get(file)?.has(file)) cycles.push(component.sort())
  }
  for (const file of graph.runtime.keys()) if (isGraphSource(file) && !indices.has(file)) visit(file)
  return cycles.sort((left, right) => left.join("|").localeCompare(right.join("|")))
}

/**
 * The RUNTIME import closure of `root`: every file it can load, each with the
 * file that first reached it (breadth first, so the chain back is a shortest
 * one). Type-only edges are not followed: they are erased before anything runs.
 */
export function runtimeImportClosure(graph: ModuleGraph, root: string): Map<string, string | null> {
  const parents = new Map<string, string | null>([[root, null]])
  const queue = [root]
  for (let index = 0; index < queue.length; index += 1) {
    const file = queue[index]!
    for (const target of [...(graph.runtime.get(file) ?? [])].sort()) {
      if (parents.has(target)) continue
      parents.set(target, file)
      queue.push(target)
    }
  }
  return parents
}

function importChain(closure: ReadonlyMap<string, string | null>, file: string): string {
  const chain = [file]
  for (let parent = closure.get(file); parent; parent = closure.get(parent)) chain.unshift(parent)
  return chain.join(" -> ")
}

/**
 * P4 owner policy (9 Oct 2026): what an OBSERVATION module may load. Each
 * observer's runtime import closure must not contain a mutator; a type-only
 * edge from inside that closure into a mutator must be an exact, listed
 * exception (types are erased, but a new one is still reviewed). A computed
 * import inside the closure is a hole the graph cannot see through, so it is
 * refused as well. A listed observer or mutator that no longer exists, and an
 * exception that no longer matches an edge, are refused too: the policy cannot
 * go silently vacuous after a rename.
 */
export type AuthorityBoundaryPolicy = {
  observers: Readonly<Record<string, string>>
  mutators: Readonly<Record<string, string>>
  allowedTypeEdges: Readonly<Record<string, string>>
}

export function authorityBoundaryViolations(graph: ModuleGraph, policy: AuthorityBoundaryPolicy): string[] {
  const violations: string[] = []
  for (const file of Object.keys(policy.observers)) if (!graph.runtime.has(file)) violations.push(`observer_missing ${file}`)
  for (const file of Object.keys(policy.mutators)) if (!graph.runtime.has(file)) violations.push(`mutator_missing ${file}`)
  const holes = new Set(graph.libDynamicHoles.map((hole) => hole.split(" ")[0]!))
  const usedExceptions = new Set<string>()
  for (const observer of Object.keys(policy.observers)) {
    if (!graph.runtime.has(observer)) continue
    if (policy.mutators[observer]) violations.push(`observer_is_mutator ${observer}`)
    const closure = runtimeImportClosure(graph, observer)
    for (const file of closure.keys()) {
      if (file !== observer && policy.mutators[file]) violations.push(`runtime ${importChain(closure, file)}`)
      if (holes.has(file)) violations.push(`computed_import ${importChain(closure, file)}`)
      for (const target of graph.types.get(file) ?? []) {
        if (!policy.mutators[target] || closure.has(target)) continue
        const edge = `${file} -type-> ${target}`
        if (policy.allowedTypeEdges[edge]) usedExceptions.add(edge)
        else violations.push(`type ${importChain(closure, file)} -type-> ${target}`)
      }
    }
  }
  for (const edge of Object.keys(policy.allowedTypeEdges)) if (!usedExceptions.has(edge)) violations.push(`stale_type_exception ${edge}`)
  return [...new Set(violations)].sort()
}

/**
 * Rust visibility prefix of a top-level item: nothing, `pub`, or
 * `pub(crate)` / `pub(super)` / `pub(in path)`. A shell constant that is
 * private is still the constant its handshake sends.
 */
const RUST_VISIBILITY = "(?:pub(?:\\([^)]*\\))?\\s+)?"

/** A Rust integer expression: unsuffixed literals joined by `*` / `+`, nothing else. */
function evaluateRustInteger(expression: string): number | null {
  const text = expression.trim()
  if (!/^\d[\d_]*(?:\s*[*+]\s*\d[\d_]*)*$/u.test(text)) return null
  const terms = text.split("+").map((term) => term.split("*").reduce((product, factor) => product * Number(factor.trim().replaceAll("_", "")), 1))
  return terms.reduce((total, term) => total + term, 0)
}

function evaluateTypeScriptNumber(node: ts.Expression): number | null {
  if (ts.isNumericLiteral(node)) return Number(node.text)
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node)) return evaluateTypeScriptNumber(node.expression)
  if (ts.isBinaryExpression(node)) {
    const left = evaluateTypeScriptNumber(node.left), right = evaluateTypeScriptNumber(node.right)
    if (left === null || right === null) return null
    if (node.operatorToken.kind === ts.SyntaxKind.AsteriskToken) return left * right
    if (node.operatorToken.kind === ts.SyntaxKind.PlusToken) return left + right
    if (node.operatorToken.kind === ts.SyntaxKind.LessThanLessThanToken) return left << right
  }
  return null
}

/** The initializers of every top-level `const NAME = ...` of a TypeScript source (exported or not). */
function topLevelConstInitializers(file: string, source: string, name: string): ts.Expression[] {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const found: ts.Expression[] = []
  for (const statement of tree.statements) {
    if (!ts.isVariableStatement(statement) || !(statement.declarationList.flags & ts.NodeFlags.Const)) continue
    for (const declaration of statement.declarationList.declarations) {
      if (!ts.isIdentifier(declaration.name) || declaration.name.text !== name || !declaration.initializer) continue
      found.push(declaration.initializer)
    }
  }
  return found
}

/**
 * The numeric value of a top-level constant, read from the source's syntax
 * and evaluated: `export const NAME = 384 * 1024` in TypeScript (AST), or
 * `pub const NAME: usize = 384 * 1024;` in Rust (integer literals joined by
 * `*` / `+`, nothing else; the item may also be private or `pub(crate)`).
 * `null` when the declaration is absent, is declared more than once, or is not
 * such a constant expression -- a pin then fails instead of guessing.
 */
export function readSourceNumericConstant(file: string, name: string, root = REPO_ROOT): number | null {
  const source = readFileSync(path.join(root, file), "utf8")
  if (file.endsWith(".rs")) {
    const matches = [...source.matchAll(new RegExp(`^\\s*${RUST_VISIBILITY}const\\s+${name}\\s*:\\s*[A-Za-z0-9_]+\\s*=\\s*([^;]+);`, "gmu"))]
    return matches.length === 1 ? evaluateRustInteger(matches[0]![1]!) : null
  }
  const initializers = topLevelConstInitializers(file, source, name)
  return initializers.length === 1 ? evaluateTypeScriptNumber(initializers[0]!) : null
}

/**
 * The elements of a top-level constant list of numbers, in declaration order,
 * read from the source's syntax: `export const NAME = [2] as const` in
 * TypeScript (AST), or `const NAME: [i64; 1] = [2];` / `const NAME: &[i64] =
 * &[2];` in Rust (each element an integer expression as in
 * {@link readSourceNumericConstant}; one trailing comma is allowed and the array
 * length in the type must equal the element count). `null` when the
 * declaration is absent, is declared more than once, or has any other shape (a
 * spread, a reference to another constant, a repeat expression `[0; 3]`, a
 * suffixed literal) -- the caller's pin then fails instead of guessing.
 */
export function readSourceNumericList(file: string, name: string, root = REPO_ROOT): number[] | null {
  const source = readFileSync(path.join(root, file), "utf8")
  if (file.endsWith(".rs")) {
    const matches = [...source.matchAll(new RegExp(`^\\s*${RUST_VISIBILITY}const\\s+${name}\\s*:\\s*([^=]+?)\\s*=\\s*([^;]+);`, "gmu"))]
    if (matches.length !== 1) return null
    const type = matches[0]![1]!.trim(), initializer = matches[0]![2]!.trim()
    const sized = /^\[\s*[A-Za-z0-9_]+\s*;\s*(\d[\d_]*)\s*\]$/u.exec(type)
    const body = sized !== null
      ? /^\[([^[\]]*)\]$/u.exec(initializer)
      : /^&\s*(?:'static\s+)?\[\s*[A-Za-z0-9_]+\s*\]$/u.test(type) ? /^&\s*\[([^[\]]*)\]$/u.exec(initializer) : null
    if (body === null) return null
    const terms = body[1]!.split(",").map((term) => term.trim())
    if (terms.length > 0 && terms[terms.length - 1] === "") terms.pop()
    const values = terms.map(evaluateRustInteger)
    if (values.some((value) => value === null)) return null
    if (sized !== null && Number(sized[1]!.replaceAll("_", "")) !== values.length) return null
    return values as number[]
  }
  const initializers = topLevelConstInitializers(file, source, name)
  if (initializers.length !== 1) return null
  let node: ts.Expression = initializers[0]!
  while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node)) node = node.expression
  if (!ts.isArrayLiteralExpression(node)) return null
  const values = node.elements.map((element) => ts.isSpreadElement(element) || ts.isOmittedExpression(element) ? null : evaluateTypeScriptNumber(element))
  return values.some((value) => value === null) ? null : (values as number[])
}

export function unreachableProductFiles(graph: ModuleGraph): string[] {
  const appEntry = /^(?:desktop\/studio-static\/)?app\/(?:.*\/)?(?:page|layout|route|loading|error|not-found|global-not-found|forbidden|unauthorized|template|default|global-error|opengraph-image|twitter-image|icon|apple-icon|sitemap|robots)\.(?:t|j)sx?$/u
  const rootEntry = /^(?:instrumentation|instrumentation-client|proxy|middleware|next\.config)\.[cm]?[jt]s$/u
  const entries = [...graph.runtime.keys()].filter((file) => appEntry.test(file) || rootEntry.test(file) || file.startsWith("scripts/") || file.startsWith("desktop/scripts/") || graph.embeddedScripts?.has(file))
  const seen = new Set(entries), stack = [...entries]
  while (stack.length) {
    const file = stack.pop()!
    for (const target of [...(graph.runtime.get(file) ?? []), ...(graph.types.get(file) ?? [])]) {
      if (seen.has(target)) continue
      seen.add(target); stack.push(target)
    }
  }
  return [...graph.runtime.keys()].filter((file) => isGraphSource(file) && !seen.has(file)).sort()
}

export function uncalledRoutes(graph: ModuleGraph, root = REPO_ROOT): string[] {
  const routes = graph.files.filter((file) => /^app\/.*\/route\.[jt]sx?$/u.test(file))
  const corpus = graph.files.filter((file) => !TEST_PATH.test(file) && /\.(?:[cm]?[jt]s|[jt]sx|rs|json)$/u.test(file)
    && /^(?:app|lib|components|hooks|data|src|desktop|scripts)\//u.test(file))
  const referenceOnly = /(?:routeInventory|RouteInventory|[Rr]oute[Cc]ensus|proxy\/policy\.rs|desktopRequestGuard|StartupDiagnostics|BootModuleWarmup|BootRequestTiming|prewarm\.rs)/u
  const text = new Map(corpus.map((file) => [file, graph.source.get(file) ?? readFileSync(path.join(root, file), "utf8")]))
  const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")
  const missing: string[] = []
  for (const route of routes) {
    const segments = route.replace(/^app\//u, "").replace(/\/route\.[jt]sx?$/u, "").split("/").filter((segment) => !/^\(.*\)$/u.test(segment))
    const pattern = segments.map((segment) => /^\[\[?\.\.\./u.test(segment)
      ? "[^\"'`\\s]*"
      : /^\[/u.test(segment)
        ? "(?:\\$\\{[^}]+\\}|\\{[^}]+\\}|[^/\"'`\\s?]+)"
        : escape(segment)).join("/")
    const url = `/${segments.join("/")}`
    const matcher = new RegExp(`/${pattern}(?![\\w-])`, "u")
    const ownDir = path.posix.dirname(route)
    const callers = corpus.filter((file) => file !== route && !file.startsWith(`${ownDir}/`) && !referenceOnly.test(file) && matcher.test(text.get(file) ?? ""))
    const imported = [...graph.runtime.entries()].some(([file, targets]) => file !== route && !TEST_PATH.test(file) && targets.has(route))
    if (callers.length === 0 && !imported) missing.push(`${route} ${url}`)
  }
  return missing.sort()
}
