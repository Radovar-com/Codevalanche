// From the repository root: node tools/unused-sources.mjs [--json] [--max-files=N]
// A review queue, never a deletion list. Dynamic names, external runners and
// source inspections still need review. Type-only edges are reported separately for the compiler check.
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { posix as path } from 'node:path'
import ts from 'typescript'

const tracked = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8', maxBuffer: 32 << 20 }).split('\0').filter(Boolean)
const source = tracked.filter(file =>
  /^(?:(?:app|lib|components|hooks|scripts|tools|tests|teste|desktop|web-remote)\/|[^/]+$)/u.test(file)
  && /\.[cm]?[jt]sx?$/u.test(file) && !/\.d\.[cm]?ts$|\/(?:fixtures|_fixtures)\//u.test(file))
const files = new Set(source)
const subject = /^(?:app|lib|components|scripts|tools)\//u
const isTest = file => /(?:^|\/)(?:__tests__|tests?|teste)\/|\.(?:spec|test)\./u.test(file)
const read = file => readFileSync(file, 'utf8')
const edges = new Map()
const types = new Map()
const lines = new Map()

function resolve(from, specifier) {
  const request = specifier.split('?')[0]
  if (!request.startsWith('.') && !request.startsWith('@/')) return
  const base = request.startsWith('@/') ? request.slice(2) : path.join(path.dirname(from), request)
  if (files.has(base)) return base
  for (const ext of ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']) {
    const target = base.replace(/\.[cm]?jsx?$/u, '') + ext
    if (files.has(target)) return target
    if (files.has(base + '/index' + ext)) return base + '/index' + ext
  }
}

// Include literal paths used by child processes, bundlers and source tests.
// Inventory JSON and comments are not entry points.
function paths(text) {
  const matches = text.replaceAll('\\', '/').matchAll(/\b(?:app|lib|components|hooks|scripts|tools|desktop|web-remote|tests|teste)\/[\w./@[\]()-]+\.[cm]?[jt]sx?\b/gu)
  return Array.from(matches, match => match[0]).filter(file => files.has(file))
}

for (const file of source) {
  const text = read(file)
  lines.set(file, text.split('\n').length - Number(text.endsWith('\n')))
  const dependencies = new Set()
  const typeOnly = new Set()
  const visit = node => {
    if (ts.isStringLiteralLike(node)) {
      const parent = node.parent
      if (ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent)
          || ts.isExternalModuleReference(parent) || ts.isLiteralTypeNode(parent) && ts.isImportTypeNode(parent.parent)
          || ts.isCallExpression(parent) && /^(?:import|require|require\.resolve)$/u.test(parent.expression.getText())
          || ts.isNewExpression(parent) && parent.expression.getText() === 'URL') {
        const target = resolve(file, node.text)
        if (target) {
          const bindings = parent.importClause?.namedBindings ?? parent.exportClause
          const erased = parent.isTypeOnly || parent.importClause?.isTypeOnly || ts.isLiteralTypeNode(parent)
            || (!parent.importClause?.name && bindings?.elements?.length && bindings.elements.every(entry => entry.isTypeOnly))
          if (erased) typeOnly.add(target)
          else dependencies.add(target)
          return
        }
      }
      for (const target of paths(node.text)) dependencies.add(target)
    }
    ts.forEachChild(node, visit)
  }
  visit(ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true))
  edges.set(file, [...dependencies])
  if (typeOnly.size) types.set(file, [...typeOnly])
}

function closure(roots, skip = () => false) {
  const seen = new Set()
  const pending = [...roots]
  while (pending.length) {
    const file = pending.pop()
    if (seen.has(file) || skip(file)) continue
    seen.add(file)
    pending.push(...edges.get(file) ?? [])
  }
  return seen
}

const roots = source.filter(file => /^(?:desktop\/studio-static\/)?app\/(?:[^/]+\/)*(?:page|layout|route|default|template|loading|global-error|error|not-found)\.[jt]sx?$/u.test(file)
  || /^(?:desktop\/studio-static\/)?(?:next|postcss)\.config\.mjs$/u.test(file)
  || /^(?:web-remote|app\/browser-remote)\/browserEntry\.tsx$/u.test(file)
  || file === 'web-remote/build.mjs' || file === 'tools/unused-sources.mjs')
const nativeTests = []
for (const file of tracked.filter(f => /^desktop\/.*\.(?:rs|toml|nsh|nsi)$|^\.github\/workflows\/.*\.ya?ml$|^desktop\/.*tauri.*\.json$/u.test(f))) {
  const targets = paths(read(file).replace(/^\s*(?:\/\/|# ).*$/gmu, ''))
  if (isTest(file) || /_tests?\.rs$/u.test(file)) nativeTests.push(...targets)
  else roots.push(...targets)
}
const commands = Object.entries(JSON.parse(read('package.json')).scripts)
for (const [name, command] of commands) {
  if (/build|publish|supply-chain|prepar|update-feed|release|manifest|sign/u.test(name) && !/test|bench|probe|check/u.test(name)) roots.push(...paths(command))
}
const live = closure(roots, isTest)
// A test is mixed if it consumes any live module, including via local test helpers.
// Do not promote a retired implementation simply because it imports shared code.
const tests = source.filter(isTest)
const liveTests = tests.filter(test => [...closure([test], f => !isTest(f))]
  .some(file => edges.get(file).some(target => live.has(target))))
const retained = closure([...live, ...nativeTests, ...roots.filter(isTest), ...liveTests])
const typesNeeded = new Set([...retained].flatMap(file => types.get(file) ?? []))
for (const file of typesNeeded) {
  for (const dep of [...edges.get(file), ...types.get(file) ?? []]) typesNeeded.add(dep)
}
const candidates = source.filter(file => subject.test(file) && !retained.has(file) && !typesNeeded.has(file))
  .map(file => ({ file, lines: lines.get(file) }))
const summary = { files: candidates.length, lines: candidates.reduce((n, item) => n + item.lines, 0) }
if (process.argv.includes('--json')) {
  console.log(JSON.stringify({ summary, candidates, typesNeeded: [...typesNeeded], live: [...live], liveTests, types: Object.fromEntries(types), edges: Object.fromEntries(edges) }))
} else {
  for (const item of candidates) console.log(item.lines + '\t' + item.file)
  console.log(JSON.stringify(summary))
}
const limit = process.argv.find(arg => arg.startsWith('--max-files='))?.split('=')[1]
if (limit !== undefined && (!/^\d+$/u.test(limit) || candidates.length > Number(limit))) process.exitCode = 1
