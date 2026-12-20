import { execFileSync, spawnSync } from "node:child_process"
import { lstatSync, readFileSync } from "node:fs"
import { isBuiltin } from "node:module"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { cruise } from "dependency-cruiser"
import ts from "typescript"
import architecture from "../../.dependency-cruiser.cjs"
import { tokenuriRust } from "./scrieri-directe.mjs"
import { cereTest, delimitatoriRust, sfarsitTest } from "./structura-rust.mjs"

const mainEntries = /^app\/(?:[^/]+\/)*(?:page|layout)\.[cm]?[jt]sx?$/u
// The two browser bundles have renderer roots even without Next page/layout files.
const standaloneScreenEntries = new Set([
  "app/browser-remote/browserEntry.tsx",
  "web-remote/browserEntry.tsx",
])
const vitrinaEntries = /^app\/vitrina\//u
const serverEntries = /^app\/(?:[^/]+\/)*route\.[cm]?[jt]sx?$/u
const guardedPath = /^(?:lib|app|components)\//u
const guardedModule = /\.[cm]?[jt]sx?$/u
const modulePath = /\.(?:[cm]?[jt]s|tsx)$/u
const productModule = /\.(?:ts|tsx|mjs|cjs)$/u
const productPath = /^(?:lib|app|components|desktop)\//u
const testPath = /(?:^|\/)(?:tests?|__tests__|fixtures?|examples?)(?:\/|$)|[._-](?:test|spec)\.[cm]?[jt]sx?$/u
const typeDeclarations = /\.d\.[cm]?ts$/u
const typeScriptModule = /\.(?:[cm]?ts|tsx)$/u
const valueEdge = dependency => dependency.preCompilationOnly !== undefined
  ? !dependency.preCompilationOnly : !dependency.dependencyTypes?.includes("type-only")

function reachable(roots, edges) {
  const visited = new Set(roots)
  const pending = [...visited]
  while (pending.length) {
    for (const dependency of edges.get(pending.pop()) ?? []) {
      if (visited.has(dependency)) continue
      visited.add(dependency)
      pending.push(dependency)
    }
  }
  return visited
}

/** Classify tracked product modules without promising that C is safe to remove. */
export function classifyNodeMotor({ source, modules, buildRoots, addedFiles }) {
  const edges = new Map()
  const importers = new Map()
  const nodeImports = new Map()
  const unresolved = []
  for (const { source: from, dependencies } of modules) {
    const targets = []
    const builtins = new Set()
    for (const dependency of dependencies.filter(valueEdge)) {
      if (isBuiltin(dependency.module)) builtins.add(dependency.module)
      if (dependency.couldNotResolve && /^(?:@\/|\.)/u.test(dependency.module)) {
        unresolved.push({ from, specifier: dependency.module })
      }
      if (!dependency.resolved || dependency.couldNotResolve) continue
      targets.push(dependency.resolved)
      const incoming = importers.get(dependency.resolved) ?? new Set()
      incoming.add(from)
      importers.set(dependency.resolved, incoming)
    }
    edges.set(from, targets)
    nodeImports.set(from, [...builtins].sort())
  }

  const screens = [
    ...source.filter(file => mainEntries.test(file) && !vitrinaEntries.test(file)),
    ...[...edges.keys()].filter(file => standaloneScreenEntries.has(file)),
  ]
  const vitrina = source.filter(file => vitrinaEntries.test(file) && (mainEntries.test(file) || serverEntries.test(file)))
  const build = new Set([...buildRoots, ...vitrina])
  const fromScreens = reachable(screens, edges)
  const fromBuild = reachable(build, edges)
  const A = [], B = [], C = []
  for (const file of [...new Set(source)].sort()) {
    if (fromScreens.has(file)) A.push(file)
    else if (fromBuild.has(file)) B.push(file)
    else C.push({ path: file, nodeImports: nodeImports.get(file) ?? [],
      valueImporters: [...(importers.get(file) ?? [])].sort(), replacement: null,
      question: "Trebuie portat sau e mort?" })
  }
  unresolved.sort((left, right) => left.from.localeCompare(right.from) || left.specifier.localeCompare(right.specifier))
  const report = { A, B, C, roots: { screens: screens.sort(), build: [...build].sort() },
    unscanned: source.filter(file => !edges.has(file)).sort(), unresolved }
  if (addedFiles === undefined) return report

  const fromOtherConsumers = reachable([...edges.keys()].filter(file =>
    !fromBuild.has(file) || (serverEntries.test(file) && !vitrinaEntries.test(file))), edges)
  report.newNodeModuleViolations = []
  for (const [file, nodeImports] of addedFiles) {
    if (!nodeImports || !edges.has(file)) {
      report.newNodeModuleViolations.push({ path: file, reason: "unscanned" })
      continue
    }
    if (fromBuild.has(file) && !fromScreens.has(file) && !fromOtherConsumers.has(file)) continue
    if (nodeImports.length) report.newNodeModuleViolations.push({ path: file, nodeImports })
  }
  return report
}

function isProductSource(file) {
  return productPath.test(file) && productModule.test(file) && !testPath.test(file) && !typeDeclarations.test(file)
}

function readNodeImports(file) {
  if (!lstatSync(file).isFile()) return null
  // The graph deduplicates "fs" and "node:fs". The source retains each spelling.
  const imports = ts.preProcessFile(readFileSync(file, "utf8"), true, true).importedFiles
  return [...new Set(imports.map(entry => entry.fileName)
    .filter(specifier => specifier.startsWith("node:")))].sort()
}

function knownBuildRoots(files) {
  // Match package commands that build or generate deliverables. Retain the
  // helper entry points launched by the native builder via child processes.
  const scripts = JSON.parse(readFileSync("package.json", "utf8")).scripts ?? {}
  const commands = Object.entries(scripts).filter(([name]) => /(?:^|:)(?:build|prebuild|generate|prepare)(?:$|:)/u.test(name))
  const called = commands.flatMap(([, command]) => [...command.matchAll(/\b((?:scripts|desktop|web-remote)\/[\w./-]+\.(?:mjs|cjs|mts|ts))\b/gu)].map(match => match[1]))
  return files.filter(file => file === "next.config.mjs" || file === "web-remote/build.mjs" || called.includes(file)
    || /^desktop\/studio-static\/(?:next|postcss)\.config\.mjs$/u.test(file)
    || /^scripts\/(?:[^/]+\/)*(?:build|prepare|stage|generate|export)-.+\.(?:mjs|cjs|mts|ts)$/u.test(file))
}

function addLiteralBuildInputs(modules, buildRoots, files) {
  const available = new Set(files.filter(file => modulePath.test(file)))
  const bySource = new Map(modules.map(module => [module.source, module]))
  for (const root of buildRoots) {
    const module = bySource.get(root)
    if (!module) continue
    // Bundlers receive file paths as well as importing files themselves.
    const tree = ts.createSourceFile(root, readFileSync(root, "utf8"), ts.ScriptTarget.Latest, true)
    const visit = node => {
      if (ts.isPropertyAssignment(node) && ["entry", "input"].includes(node.name.getText(tree))) {
        const request = node.initializer
        if (ts.isCallExpression(request) && request.expression.getText(tree) === "fileURLToPath") {
          const [url] = request.arguments
          if (url && ts.isNewExpression(url) && url.expression.getText(tree) === "URL") {
            const [file, base] = url.arguments ?? []
            if (file && ts.isStringLiteralLike(file) && /^\.{1,2}\//u.test(file.text)
              && base?.getText(tree) === "import.meta.url") {
              const resolved = path.posix.join(path.posix.dirname(root), file.text)
              if (available.has(resolved)) module.dependencies.push({ module: file.text, resolved })
            }
          }
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(tree)
  }
}

function productionRustComments(source) {
  const comments = []
  const tokens = tokenuriRust(source, { comentariiLinie: comments })
  const code = tokens.map(token => token.text)
  const { sfarsituri } = delimitatoriRust(code)
  const blocks = [], testRanges = []
  for (let i = 0; i < code.length; i++) {
    if (code[i] === "{") blocks.push(i)
    if (code[i] === "}") blocks.pop()
    if (code[i] !== "#") continue
    const inner = code[i + 1] === "!"
    const start = i + (inner ? 2 : 1)
    const end = sfarsituri.get(start)
    if (code[start] !== "[" || end === undefined) continue
    const attribute = code.slice(start + 1, end).join("")
    const testOnly = /^(?:(?:tokio|async_std)::)?test(?:\(.*\))?$/u.test(attribute)
      || (code[start + 1] === "cfg" && code[start + 2] === "(" && cereTest(code, sfarsituri, start + 3))
    if (testOnly) {
      const first = inner ? blocks.at(-1) : i - 1
      const last = inner ? sfarsituri.get(first) : sfarsitTest(code, sfarsituri, end + 1)
      const before = tokens[first], after = tokens[last]
      testRanges.push([before ? before.inceput + before.text.length : 0, after?.inceput ?? source.length])
    }
    i = end
  }

  return comments.filter(({ inceput }) => !testRanges.some(([start, end]) => inceput >= start && inceput < end))
}

function rustPortNames(comments) {
  return comments.flatMap(({ text }) => {
    const exact = /^\/\/[/!]?\s*@ts-port\s+([A-Za-z_$][\w$]*)\s*$/u.exec(text)
    if (exact) return [exact[1]]
    const doc = /^\/\/[/!]\s*(.*)$/u.exec(text)
    if (!doc) return []
    const claims = doc[1].matchAll(/(?:^|[.!?:]\s+)(?:(?:this is a|the|a)\s+)?(?:(?:native|direct|rust)\s+)*port(?:ed)?\s+(?:of|from)\s+(?:(node(?:'s)?|typescript|ts)\s+)?`([A-Za-z_$][\w$]*)`(?=$|[\s.,:;()])/giu)
    // Historical Rust docs also declare camelCase names without a language label.
    return [...claims].filter(([, language, name]) => language || /^[a-z][\w$]*[A-Z]/u.test(name))
      .map(([, , name]) => name)
  })
}

function rustPortFiles(source, comments) {
  const paths = []
  const claim = /(?:^|[.!?:;,]\s+)(?:(?:this is a|the|a)\s+)?(?:(?:native|direct|rust)\s+)*port(?:ed)?\s+(?:of|from)\s+(?:(?:node(?:'s)?|typescript|ts)\s+)?(?:`((?:lib|app)\/[^\x60]+\.tsx?)`|`[A-Za-z_$][\w$]*`\s+\(`((?:lib|app)\/[^\x60]+\.tsx?)`\))(?=$|[\s.,:;()])/giu
  for (const [index, comment] of comments.entries()) {
    const doc = /^(\/\/[/!])\s*(.*)$/u.exec(comment.text)
    if (!doc) continue
    const next = comments[index + 1]
    // A wrapped Rust doc claim can place its quoted path on the very next line.
    const continuation = next?.text.startsWith(doc[1])
      && /^\r?\n[ \t]*$/u.test(source.slice(comment.inceput + comment.text.length, next.inceput))
      ? /^\(?`.*$/u.exec(next.text.slice(doc[1].length).trim())?.[0] : undefined
    const clause = continuation ? doc[2] + " " + continuation : doc[2]
    for (const [, direct, fromFunction] of clause.matchAll(claim)) paths.push(direct ?? fromFunction)
  }
  return paths
}

function functionDefinitions(file, contents) {
  const tree = ts.createSourceFile(file, contents, ts.ScriptTarget.Latest, true)
  const found = []
  const visit = node => {
    let name
    if ((ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) && node.body) {
      name = node.name
    } else if (ts.isVariableDeclaration(node) && node.initializer) {
      const initializer = ts.skipOuterExpressions(node.initializer)
      if (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer)) name = node.name
    }
    if (name && (ts.isIdentifier(name) || ts.isStringLiteral(name))) {
      const line = tree.getLineAndCharacterOfPosition(name.getStart(tree)).line + 1
      found.push({ path: file, name: name.text, line })
    }
    ts.forEachChild(node, visit)
  }
  visit(tree)
  return found
}

function rustPortPaths(wanted) {
  const allCandidates = wanted === undefined
  const pattern = allCandidates ? "@ts-port|port(ed)?[[:space:]]+(of|from)" : "@ts-port|port(ed)? (of|from)"
  const rust = spawnSync("git", ["grep", "-l", "-I", "-z", "-i", "-E", pattern,
    "--", ":(glob)desktop/**/*.rs"], { encoding: "utf8", maxBuffer: 32 << 20 })
  const ports = new Map(), filePorts = new Map()
  if (rust.status === 1) return { ports, filePorts }
  if (rust.status !== 0) throw rust.error ?? new Error(rust.stderr.trim())
  for (const file of rust.stdout.split("\0").filter(Boolean)) {
    if (testPath.test(file) || /(?:^|[/_.-])tests?\.rs$|(?:^|\/)(?:test_support|vendor|target)\//u.test(file)) continue
    const source = readFileSync(file, "utf8")
    const comments = productionRustComments(source)
    const claims = [[ports, rustPortNames(comments)]]
    if (allCandidates) claims.push([filePorts, rustPortFiles(source, comments)])
    for (const [map, names] of claims) {
      for (const name of names) {
        if (wanted && !wanted.has(name)) continue
        const paths = map.get(name)
        if (!paths) map.set(name, [file])
        else if (allCandidates && paths.at(-1) !== file) paths.push(file)
      }
    }
  }
  return { ports, filePorts }
}

function annotateRustPortCandidates(entries) {
  if (!entries.length) return
  const { ports, filePorts } = rustPortPaths()
  for (const entry of entries) {
    const file = entry.path
    const definitions = ports.size && typeScriptModule.test(file) && lstatSync(file, { throwIfNoEntry: false })?.isFile()
      ? functionDefinitions(file, readFileSync(file, "utf8")) : []
    entry.rustPortCandidates = definitions.filter(({ name }) => ports.has(name))
      .map(({ name, line }) => ({ name, line, rustPaths: ports.get(name) }))
    entry.rustPortFileCandidates = filePorts.get(file) ?? []
    // These claims are leads for inspection. They never set replacement.
    if (entry.rustPortFileCandidates.length > 1 || entry.rustPortCandidates.some(({ rustPaths }) => rustPaths.length > 1)) {
      entry.portStatus = "revendicări ambigue"
    } else {
      const hasClaim = entry.rustPortFileCandidates.length || entry.rustPortCandidates.length
      entry.portStatus = hasClaim ? "revendicare neconfirmată" : "fără pereche confirmată"
    }
  }
}

function newTsPorts(git, base) {
  const changes = git("diff", "--name-status", "--no-renames", "--diff-filter=AMT", "-z", base, "--", "app", "lib", "components", "desktop")
    .split("\0").filter(Boolean)
  const added = []
  for (let i = 0; i < changes.length; i += 2) {
    const [status, file] = changes.slice(i, i + 2)
    if (!typeScriptModule.test(file) || testPath.test(file) || typeDeclarations.test(file)) continue
    if (!lstatSync(file).isFile()) throw new Error("sursă TypeScript neregulată: " + file)
    const prior = new Map()
    if (status !== "A") {
      for (const { name } of functionDefinitions(file, git("show", base + ":" + file))) {
        prior.set(name, (prior.get(name) ?? 0) + 1)
      }
    }
    for (const definition of functionDefinitions(file, readFileSync(file, "utf8"))) {
      const remaining = prior.get(definition.name) ?? 0
      if (remaining > 0) prior.set(definition.name, remaining - 1)
      else added.push(definition)
    }
  }
  if (!added.length) return []

  const { ports } = rustPortPaths(new Set(added.map(({ name }) => name)))
  return added.filter(({ name }) => ports.has(name)).map(definition => ({ ...definition, rustPath: ports.get(definition.name)[0] }))
}

async function main() {
  const git = (...args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 32 << 20 })
  const args = process.argv.slice(2)
  if (args.length && (args.length !== 2 || args[0] !== "--fata-de")) {
    process.stderr.write("Utilizare: node scripts/disciplina/motor-node-reachability.mjs [--fata-de <revizie>].\n")
    process.exitCode = 1
    return
  }
  const baseCommit = args.length
    ? git("rev-parse", "--verify", "--end-of-options", args[1] + "^{commit}").trim()
    : undefined
  const addedFiles = baseCommit === undefined ? undefined
    : new Map(git("diff", "--name-only", "--no-renames", "--diff-filter=A", "-z", baseCommit, "--", "lib", "app", "components")
      .split("\0").filter(file => guardedPath.test(file) && guardedModule.test(file)
        && !testPath.test(file) && !typeDeclarations.test(file))
      .sort().map(file => [file, readNodeImports(file)])
      .filter(([, imports]) => imports === null || imports.length > 0))
  const newTsPortViolations = baseCommit === undefined ? undefined : newTsPorts(git, baseCommit)
  for (const { path, line, name, rustPath } of newTsPortViolations ?? []) {
    process.stderr.write("OPRIT: " + path + ":" + line + " definește din nou " + name + ", portat în " + rustPath + ".\n")
    process.exitCode = 1
  }
  const commit = git("rev-parse", "HEAD").trim()
  if (addedFiles?.size === 0) {
    process.stdout.write(JSON.stringify({ commit, baseCommit, newNodeModuleViolations: [], newTsPortViolations }) + "\n")
    return
  }
  const files = git("ls-files", "--cached", "-z", "--", "lib", "app", "components", "desktop", "scripts", "web-remote", "next.config.mjs")
    .split("\0").filter(Boolean)
  const source = [...new Set([...files.filter(isProductSource), ...(addedFiles?.keys() ?? [])])]
  const buildRoots = knownBuildRoots(files)
  // Include non-build scripts as reverse consumers. Their presence does not
  // make a module B, but warns us that moving it would break a tool.
  const tools = files.filter(file => /^(?:scripts|web-remote)\//u.test(file) && modulePath.test(file) && !testPath.test(file))
  const graph = await cruise([...new Set([...source, ...buildRoots, ...tools])], {
    ...architecture.options, outputType: "json", validate: false,
  })
  const { modules } = JSON.parse(graph.output)
  addLiteralBuildInputs(modules, buildRoots, files)
  const report = classifyNodeMotor({ source, modules, buildRoots, addedFiles })
  if (baseCommit === undefined) annotateRustPortCandidates(report.C)
  process.stdout.write(JSON.stringify({ commit, baseCommit, newTsPortViolations, mode: "value-edges",
    sourceCount: source.length, counts: { A: report.A.length, B: report.B.length, C: report.C.length }, ...report }, null, 2) + "\n")
  for (const violation of report.newNodeModuleViolations ?? []) {
    const detail = violation.nodeImports?.join(", ") ?? "fișierul nu apare în graful analizat"
    process.stderr.write(`OPRIT: import Node nepermis în fișier nou ${violation.path} (${detail}).\n`)
    process.exitCode = 1
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main()
