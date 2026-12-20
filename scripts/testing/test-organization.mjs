import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import ts from 'typescript'
import zonePolicy from './zones.json' with { type: 'json' }

export const ZONES = Object.freeze(['chat', 'agents', 'local-models', 'voice', 'limits', 'settings', 'updates', 'plugins', 'automations', 'git', 'localization', 'adapters', 'diagnostics', 'contracts', 'shared'])
const ZONE_ALIASES = { 'modele-locale': 'local-models', agenti: 'agents', voce: 'voice', limite: 'limits', setari: 'settings', actualizari: 'updates', pluginuri: 'plugins', automatizari: 'automations', localizare: 'localization', adaptoare: 'adapters', diagnostic: 'diagnostics', contracte: 'contracts', comune: 'shared' }
export const TEST = /\.(test|spec)\.[cm]?[jt]sx?$/u
export function walk(root, directory) {
  const found = []
  if (!existsSync(path.join(root, directory))) return found
  for (const entry of readdirSync(path.join(root, directory), { withFileTypes: true })) {
    if (entry.isSymbolicLink() || ['node_modules', 'target', '.git', '.next'].includes(entry.name)) continue
    const file = `${directory}/${entry.name}`
    if (entry.isDirectory()) found.push(...walk(root, file))
    else if (entry.isFile()) found.push(file)
  }
  return found.sort()
}
export function hash(text) { return createHash('sha256').update(text).digest('hex') }
export function proposedZone(file, modules = []) {
  const rules = [
    ['local-models', /local.?model|local.?engine|engine.?host|engine.?control|deepseek|llama|mlx|gguf|hardware|prefix.?cache|local.?ai/u],
    ['voice', /voice|speech|whisper|dictation|audio|annotat/u],
    ['limits', /quota|usage|rate.?limit|budget|context.?window/u],
    ['updates', /updat|release|install|whats.?new/u],
    ['automations', /automation|scheduler|cron/u], ['plugins', /plugin|mcp/u],
    ['localization', /localiz|locale|plural|i18n/u],
    ['diagnostics', /diagnostic|logging|log.?pack|disk.?cleanup/u],
    ['git', /git|workspace.*(?:mutation|diff|snapshot|file|tree|revision|archive)/u],
    ['chat', /chat|conversation|composer|transcript|timeline|markdown|attachment|message/u],
    ['agents', /agent|harness|codex|claude|queue|durab|recovery|runstate/u],
    ['settings', /setting|preference|theme|appearance|keymap|shortcut/u],
    ['adapters', /browser|mobile|companion|terminal|pty|native|rust|host|boot|power/u],
    ['contracts', /contract|wire|schema|type/u],
  ]
  const named = rules.find(([, pattern]) => pattern.test(path.posix.basename(file).toLowerCase()))?.[0]
  if (named) return named
  const owned = modules.map(module => zonePolicy.owners[module]).filter(zone => zone && zone !== 'shared')
  if (owned.length) return owned.sort((a, b) => owned.filter(x => x === b).length - owned.filter(x => x === a).length)[0]
  return rules.find(([, pattern]) => pattern.test(modules.join(' ').toLowerCase()))?.[0] ?? 'shared'
}
export function isProtected(file, modules = []) {
  return /project|connection|connections|ai-provider/u.test(`${file} ${modules.join(' ')}`.toLowerCase())
}
function resolveSource(root, file, specifier) {
  const clean = specifier.split(/[?#]/u)[0]
  if (!clean.startsWith('.') && !clean.startsWith('@/')) return null
  const target = clean.startsWith('@/') ? clean.slice(2) : path.posix.normalize(path.posix.join(path.posix.dirname(file), clean))
  const candidates = [target, ...['.ts', '.tsx', '.mts', '.mjs', '.js', '/index.ts', '/index.tsx'].map(ext => target + ext)]
  if (target.endsWith('.js')) candidates.push(target.slice(0, -3) + '.ts', target.slice(0, -3) + '.tsx')
  const found = candidates.find(value => existsSync(path.join(root, value)) && statSync(path.join(root, value)).isFile())
  return { target, resolved: found ?? null }
}
const casePrinter = ts.createPrinter({ removeComments: true })
function caseSignature(node, source) {
  return hash(casePrinter.printNode(ts.EmitHint.Unspecified, node, source))
}
export function inspect(root, file) {
  const text = readFileSync(path.join(root, file), 'utf8')
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
  const imports = [], reads = [], cases = []
  const visit = node => {
    if (ts.isStringLiteralLike(node) && /^(lib|app|desktop|scripts|cloudflare|components)\//u.test(node.text) && existsSync(path.join(root, node.text)) && statSync(path.join(root, node.text)).isFile()) reads.push(node.text)
    let specifier
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) specifier = node.moduleSpecifier
    else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || (node.expression.getText(source) === 'require' || (ts.isCallExpression(node.expression) && node.expression.expression.getText(source) === 'createRequire') || /(?:^|\.)mock\.module$/u.test(node.expression.getText(source))))) specifier = node.arguments[0]
    if (specifier && ts.isStringLiteralLike(specifier)) {
      const result = resolveSource(root, file, specifier.text)
      if (result) imports.push({ specifier: specifier.text, ...result, line: source.getLineAndCharacterOfPosition(specifier.getStart(source)).line + 1 })
    }
    if (ts.isNewExpression(node) && node.expression.getText(source) === 'URL' && node.arguments?.[1]?.getText(source) === 'import.meta.url') {
      const argument = node.arguments[0]
      if (ts.isStringLiteralLike(argument)) {
        const result = resolveSource(root, file, argument.text)
        if (result) reads.push(result.resolved ?? result.target)
      }
    }
    if (ts.isCallExpression(node) && /^(test|it|describe)(\.(only|skip|todo))?$/u.test(node.expression.getText(source)) && node.arguments[0] && ts.isStringLiteralLike(node.arguments[0])) {
      cases.push({ name: node.arguments[0].text, line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1, hash: caseSignature(node, source) })
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  const modules = [...new Set([...imports.map(x => x.resolved).filter(Boolean), ...reads].filter(x => !x.startsWith('tests/')))].sort()
  return { file, hash: hash(text), imports, modules, missingImports: imports.filter(x => !x.resolved), cases }
}
// Cargo permits a test source outside its crate. Resolve an external path only
// when a target declares it explicitly. A shared file may have several owners.
function externalRustTargets(root, sources) {
  const crates = new Map()
  for (const file of sources.filter(file => file.endsWith('/Cargo.toml'))) {
    const directory = path.posix.dirname(file)
    let target = false
    for (const line of readFileSync(path.join(root, file), 'utf8').split(/\r?\n/u)) {
      if (/^\s*\[/u.test(line)) target = /^\s*\[\[(?:test|bench|example|bin)\]\]/u.test(line)
      if (!target) continue
      const match = /^\s*path\s*=\s*["']([^"']+\.rs)["']\s*(?:#.*)?$/u.exec(line)
      if (!match) continue
      const source = path.posix.join(directory, match[1])
      if (!crates.has(source)) crates.set(source, new Set())
      crates.get(source).add(directory)
    }
  }
  return crates
}

// Rust paths are relative to the source file for include! and #[path],
// or to the owning Cargo.toml when joined to CARGO_MANIFEST_DIR.
function rustFixturePaths(root, file, text, external) {
  const values = []
  const source = text.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/gu, '')
  const directory = path.posix.dirname(file)
  for (const match of source.matchAll(/(?:\binclude(?:_str|_bytes)?!\s*\(\s*|#\[\s*path\s*=\s*)"([^"\n]+)"/gu)) {
    values.push(path.posix.join(directory, match[1]))
  }
  if (!source.includes('CARGO_MANIFEST_DIR')) return values
  let crate = directory
  while (crate !== '.' && !existsSync(path.join(root, crate, 'Cargo.toml'))) crate = path.posix.dirname(crate)
  const owners = external.get(file) ?? (crate === '.' ? [] : [crate])
  for (const match of source.matchAll(/env!\(\s*"CARGO_MANIFEST_DIR"\s*\)(?:\s*\)\s*\.join\(\s*|\s*,\s*)"([^"\n]+)"/gu)) {
    for (const owner of owners) values.push(path.posix.join(owner, match[1]))
  }
  return values
}

export function inventory(root, { details = true } = {}) {
  const files = walk(root, 'tests')
  const inspected = new Map()
  const inspectCached = file => {
    if (!inspected.has(file)) inspected.set(file, inspect(root, file))
    return inspected.get(file)
  }
  const helperModules = (row, seen = new Set()) => {
    if (seen.has(row.file)) return []
    seen.add(row.file)
    return [...row.modules, ...(row.imports ?? []).filter(x => x.resolved?.startsWith('tests/') && /\.[cm]?[jt]sx?$/u.test(x.resolved)).flatMap(x => helperModules(inspectCached(x.resolved), seen))]
  }
  const tests = files.filter(file => TEST.test(file) && !/\/(?:_fixtures|fixtures|_helpers|helpers)\//u.test(file)).map(file => {
    const row = details ? inspectCached(file) : { file, modules: [], cases: [] }
    row.modules = [...new Set(helperModules(row))].sort()
    return { ...row, zone: ZONES.includes(file.split('/')[1]) ? file.split('/')[1] : null, proposedZone: proposedZone(file, row.modules), protected: isProtected(file, row.modules) }
  })
  const fixtureFiles = files.filter(file => /^tests\/(?:_fixtures|fixtures)\//u.test(file))
  const references = new Map(fixtureFiles.map(file => [file, new Set()]))
  const possible = new Map(fixtureFiles.map(file => [file, new Set()]))
  const sources = [...files, ...['scripts', 'tools', 'app', 'lib', 'components', 'desktop', 'cloudflare'].flatMap(directory => walk(root, directory))]
  const external = externalRustTargets(root, sources)
  for (const file of sources.filter(file => /\.[cm]?[jt]sx?$|\.json$|\.rs$/u.test(file) && !file.startsWith('scripts/testing/'))) {
    const text = readFileSync(path.join(root, file), 'utf8')
    if (!['_fixtures', '/fixtures', 'fixtures/', '"fixtures"', "'fixtures'", '`fixtures`'].some(marker => text.includes(marker))) continue
    const tree = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
    const literals = file.endsWith('.rs') ? rustFixturePaths(root, file, text, external).map(value => ({ value })) : []
    const visit = node => {
      if (ts.isCallExpression(node) && /^(?:path\.)?(?:join|resolve)$/u.test(node.expression.getText(tree))) {
        const parts = node.arguments.filter(ts.isStringLiteralLike).map(argument => argument.text)
        const start = parts.findIndex(part => /^(?:tests\/|(?:\.\.?\/)*_?fixtures|tests$)/u.test(part))
        if (start >= 0) literals.push({ value: parts.slice(start).join('/') })
      }
      if (ts.isStringLiteralLike(node) && !(ts.isPropertyAssignment(node.parent) && node.parent.name === node)) literals.push({ value: node.text })
      if (ts.isTemplateExpression(node)) literals.push({ value: node.head.text })
      ts.forEachChild(node, visit)
    }
    visit(tree)
    for (const { value } of literals) {
      // Resolve ../../tests/fixtures from a script's own directory. In Rust a
      // similar literal can be relative to CARGO_MANIFEST_DIR instead, so only
      // accept it through the explicit Rust target resolution above.
      const scriptPath = /\.[cm]?[jt]sx?$/u.test(file) && /^(?:\.\.?\/)+tests\/_?fixtures(?:\/|$)/u.test(value)
      if (!scriptPath && !/^(?:tests\/|(?:\.\.?\/)*)(?:_fixtures|fixtures)(?:\/|$)/u.test(value)) continue
      if (value.includes('*')) continue
      const raw = value.split(/[?$]/u)[0].replace(/\/$/u, '')
      const target = raw.startsWith('tests/') ? raw : raw.startsWith('.') ? path.posix.normalize(path.posix.join(path.posix.dirname(file), raw)) : 'tests/' + raw
      const destination = /^tests\/(?:_fixtures|fixtures)$/u.test(target) ? possible : references
      for (const fixture of fixtureFiles) if (fixture !== file && (fixture === target || fixture.startsWith(target + '/'))) destination.get(fixture).add(file)
    }
  }
  const fixtures = fixtureFiles.map(file => ({ file, references: [...references.get(file)].sort(), possibleReferences: [...possible.get(file)].sort() }))
  const helperGroups = new Map()
  for (const file of files.filter(file => file.startsWith('tests/_helpers/'))) {
    const digest = hash(readFileSync(path.join(root, file)))
    helperGroups.set(digest, [...(helperGroups.get(digest) ?? []), file])
  }
  const duplicateTests = [], caseGroups = new Map()
  for (const row of tests) for (const entry of row.cases) {
    const key = `${row.modules.join(',')}:${entry.hash}`
    caseGroups.set(key, [...(caseGroups.get(key) ?? []), { file: row.file, ...entry }])
  }
  for (const group of caseGroups.values()) if (group.length > 1) duplicateTests.push(group)
  return { tests, fixtures, duplicateHelpers: [...helperGroups.values()].filter(x => x.length > 1), duplicateTests }
}
export function findWarnings(report, { covered, exceptions = [] }) {
  const known = new Set(exceptions), warnings = []
  function add(kind, file, repair) {
    const id = `${kind}:${file}`
    if (!known.has(id)) warnings.push({ id, kind, file, message: `AVERTISMENT ${kind}: ${file}; ${repair}.` })
  }
  for (const row of report.tests) {
    if (!covered.has(row.file)) add('test-unrun', row.file, 'adaugă testul într-o comandă npm executabilă')
    if (!row.zone) add('test-without-zone', row.file, 'mută testul în zona corespunzătoare din tests')
  }
  for (const row of report.fixtures) if (!row.references.length) add('fixture-unused', row.file, 'nu s-a găsit un consumator static, verifică încărcarea dinamică și leagă fixture-ul sau șterge-l după confirmare')
  return warnings
}
export function selectZone(root, zone) {
  zone = Object.hasOwn(ZONE_ALIASES, zone) ? ZONE_ALIASES[zone] : zone
  if (!ZONES.includes(zone)) throw new Error(`Zonă necunoscută: ${zone}; folosește ${ZONES.join(', ')}.`)
  const files = walk(root, `tests/${zone}`).filter(file => TEST.test(file) && !/\/(?:_helpers|_fixtures|fixtures|helpers)\//u.test(file))
  if (!files.length) throw new Error(`Zona ${zone} nu are niciun test; verifică numele și inventarul.`)
  return files
}
export function addedExceptions(original, current) {
  const allowed = new Set(original)
  return current.filter(id => !allowed.has(id)).sort()
}
