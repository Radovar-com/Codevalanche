#!/usr/bin/env node
// node scripts/testing/impact-benchmark.mjs <revision> [...]
// Replay the actual tree for each revision, never its executables. Report
// selection time separately from Git extraction and the independent oracle.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseSync } from 'oxc-parser'
import ts from 'typescript'
import { selectWithRust, referinte, TEST, COD, GENERATED } from './doar-schimbarea.mjs'
import { planRust } from './impact-rust.mjs'

const catalog = 'scripts/testing/verification-suites.json'
const special = ['package.json','tsconfig.json',catalog]
const ms = start => Math.round(performance.now() - start)

function snapshot(root, ref, blobs) {
  function git(args, input) {
    return execFileSync('git', args, { cwd: root, input, maxBuffer: 1 << 28, encoding: input ? undefined : 'utf8' })
  }
  const sha = git(['rev-parse','--verify','--end-of-options',ref + '^{commit}']).trim()
  const changed = git(['diff','--no-renames','--name-only','-z',sha+'^',sha,'--']).split('\0').filter(Boolean)
  const paths = [], wanted = new Map(), pending = new Set()
  for (const line of git(['ls-tree','-rz',sha]).split('\0')) {
    if (!line) continue
    const [mode, kind, oid] = line.slice(0,line.indexOf('\t')).split(' ')
    const file = line.slice(line.indexOf('\t')+1)
    paths.push(file)
    if (kind !== 'blob' || mode === '120000') continue
    if (!COD.test(file) && !GENERATED.test(file) && !special.includes(file) && !/\.rs$|(?:^|\/)Cargo\.toml$/u.test(file)) continue
    wanted.set(file,oid)
    if (!blobs.has(oid)) pending.add(oid)
  }
  const keep = new Set(wanted.values())
  for (const oid of blobs.keys()) if (!keep.has(oid)) blobs.delete(oid)
  const ids = [...pending]
  for (let i=0; i<ids.length; i+=1800) {
    const batch = ids.slice(i,i+1800)
    const data = git(['cat-file','--batch'],batch.join('\n') + '\n')
    let cursor = 0
    for (const oid of batch) {
      const end = data.indexOf(10,cursor)
      const [id,kind,length] = data.toString('ascii',cursor,end).split(' ')
      assert.equal(id,oid)
      assert.equal(kind,'blob')
      cursor = end + 1
      blobs.set(oid,data.toString('utf8',cursor,cursor+Number(length)))
      cursor += Number(length)+1
    }
    assert.equal(cursor,data.length)
  }
  const get = file => blobs.get(wanted.get(file))
  const pkg = { actual: get('package.json'), catalogActual: get(catalog) }
  if (changed.some(f => f === 'package.json' || f === catalog)) {
    pkg.inainte = git(['show',sha+'^:package.json'])
    if (git(['ls-tree','--name-only',sha+'^','--',catalog]).trim()) pkg.catalogInainte = git(['show',sha+'^:'+catalog])
  }
  const config = ts.parseConfigFileTextToJson('tsconfig.json', get('tsconfig.json') ?? '{}')
  if (config.error || config.config?.extends) throw new Error('Unsupported tsconfig in ' + sha)
  const code = Object.create(null), rust = Object.create(null), manifests = Object.create(null)
  for (const [file,oid] of wanted) {
    if (COD.test(file)) code[file] = blobs.get(oid)
    else if (GENERATED.test(file)) manifests[file] = blobs.get(oid)
    else if (!special.includes(file)) rust[file] = blobs.get(oid)
  }
  return { sha, paths, changed, code, rust, manifests, pkg, options: config.config.compilerOptions ?? {} }
}

// OXC rejects some generic arrows in .mts and misplaced hashbangs in
// historical tools. Recover only top-level runtime declarations, without
// sharing the selector's resolver or visitor.
function staticRequests(file, text, stats) {
  const parsed = parseSync(file,text)
  if (parsed.errors.length) {
    stats.recovered++
    const source = ts.createSourceFile(file,text,ts.ScriptTarget.Latest)
    if (source.parseDiagnostics.length) stats.diagnostics.push(file)
    const result = []
    for (const statement of source.statements) {
      if (!(ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement))) continue
      if (statement.importClause?.isTypeOnly || statement.isTypeOnly || !statement.moduleSpecifier) continue
      const names = statement.importClause?.namedBindings ?? statement.exportClause
      if (!statement.importClause?.name && names?.elements?.length && names.elements.every(e => e.isTypeOnly)) continue
      result.push(statement.moduleSpecifier.text)
    }
    return result
  }
  const requests = parsed.module.staticImports.filter(i => !i.entries.length || i.entries.some(e => !e.isType))
    .map(i => i.moduleRequest.value)
  for (const e of parsed.module.staticExports) for (const item of e.entries) {
    if (!item.isType && item.moduleRequest) requests.push(item.moduleRequest.value)
  }
  return requests
}

// Separate parser, TypeScript resolver and traversal. This is a lower bound:
// runtime static imports/re-exports and directly changed tests. Dynamic and
// generated edges, literal file reads and Cargo have separate fixture tests.
function oracle({ paths, code, changed, options }) {
  const edges = new Map(), files = new Set([...paths,...changed])
  const host = { fileExists: f => files.has(f.slice(1)), readFile: f => code[f.slice(1)] }
  const config = { moduleResolution: ts.ModuleResolutionKind.Bundler, allowJs: true, resolveJsonModule: true,
    paths: options.paths, baseUrl: path.posix.resolve('/',options.baseUrl ?? '.') }
  const cache = ts.createModuleResolutionCache('/',x => x,config)
  const stats = { recovered: 0, diagnostics: [] }
  for (const [file,text] of Object.entries(code)) {
    const requests = staticRequests(file,text,stats)
    for (const spec of requests) {
      if (!spec.startsWith('.') && !spec.startsWith('@/')) continue
      const resolved = ts.resolveModuleName(spec,'/'+file,config,host,cache).resolvedModule
      if (!resolved) continue
      const source = resolved.resolvedFileName.slice(1)
      if (!edges.has(source)) edges.set(source,[])
      edges.get(source).push(file)
    }
  }
  const seen = new Set(changed)
  for (const f of seen) for (const dependent of edges.get(f) ?? []) seen.add(dependent)
  return { required: Object.keys(code).filter(f => TEST.test(f) && seen.has(f)), stats }
}

function select(tree, previous = {}) {
  const start = performance.now()
  const refs = Object.create(null), entries = Object.create(null)
  let parsed = 0
  for (const [file,text] of Object.entries(tree.code)) {
    const key = createHash('sha256').update(text).digest('hex')
    if (previous[file]?.[0] === key) refs[file] = previous[file][1]
    else { refs[file] = referinte(text,file,true); parsed++ }
    entries[file] = [key, refs[file]]
  }
  const { paths, baseUrl } = tree.options
  const result = selectWithRust(Object.assign(refs,tree.manifests), tree.changed,
    { pachet: tree.pkg, cai: tree.paths, paths, baseUrl, strict: true }, changed => planRust(tree.rust,changed))
  const unknown = result.comuna ?? result.neacoperite
  return { duration: ms(start), parsed, entries, selection: [...result.teste?.keys() ?? []].sort(), unknown, groups: result.rust ?? [] }
}

export function measure(root, ref, { blobs = new Map(), baseline, state, witnesses = [] } = {}) {
  const start = performance.now()
  const tree = snapshot(root,ref,blobs)
  const gitMs = ms(start)
  const cold = select(tree)
  function replay(entries) {
    const run = select(tree,entries)
    assert.deepEqual(run.selection,cold.selection)
    assert.deepEqual(run.unknown,cold.unknown)
    assert.deepEqual(run.groups,cold.groups)
    return run
  }
  const warm = replay(cold.entries)
  let transition
  if (state?.entries) {
    const next = replay(state.entries)
    const removed = Object.keys(state.entries).filter(f => !Object.hasOwn(next.entries,f)).length
    transition = { from:state.sha, ms:next.duration, parsed:next.parsed, reused:cold.parsed-next.parsed, removed }
  }
  if (state) Object.assign(state,{ sha:tree.sha, entries:cold.entries })
  const { required: imports, stats } = oracle(tree)
  // Hand-checked witnesses cover non-import edges such as directory scans.
  for (const f of witnesses) assert.ok(Object.hasOwn(tree.code,f), "Unknown witness " + f)
  const required = [...new Set([...imports,...witnesses])]
  const selected = new Set(cold.selection)
  const row = {
    sha: tree.sha, files: tree.changed.length, gitMs, coldMs: cold.duration, warmMs: warm.duration,
    coldParsed: cold.parsed, warmParsed: warm.parsed,
    selected: selected.size, total: Object.keys(tree.code).filter(f => TEST.test(f)).length,
    cargoPackages: cold.groups.reduce((n,g) => n + g.packages.length,0),
    transition, witnesses: witnesses.length, fallback: cold.unknown, oracle: imports.length, oracleRecovery: stats,
    omitted: required.filter(f => !selected.has(f)),
  }
  if (baseline) {
    const before = performance.now()
    const old = baseline(tree.code, tree.changed, { pachet:tree.pkg, cai:tree.paths })
    row.baselineMs = ms(before)
    row.baselineTests = old.teste?.size ?? null
    row.baselineOmitted = old.teste ? required.filter(f => !old.teste.has(f)) : null
    row.lost = [...old.teste?.keys() ?? []].filter(f => !selected.has(f))
  }
  return row
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const blobs = new Map(), state = {}
  if (!process.argv[2]) throw new Error('Expected at least one commit')
  for (const ref of process.argv.slice(2)) {
    const row = measure(process.cwd(),ref,{blobs,state})
    console.log(JSON.stringify(row))
    if (row.omitted.length && !row.fallback.length) process.exitCode = 1
  }
}
