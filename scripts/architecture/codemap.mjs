#!/usr/bin/env node
// Harta codului pentru agenți (docs/codemap): ține-o adevărată.
//
//   node scripts/architecture/codemap.mjs            verifică harta față de HEAD (ieșire 1 la o minciună)
//   node scripts/architecture/codemap.mjs --scrie    reface numerele (fișiere, tree), data și baza; rescrie lock-ul și pagina
//
// De ce există (28 nov 2026): harta era scrisă de mână pe 8 nov și nimic nu o verifica. Un agent care o citește
// trebuie să găsească ce scrie acolo. Aici se verifică:
//   - fiecare modul există la calea lui;
//   - fiecare legătură TypeScript → TypeScript desenată există în cod (un import la rulare, în sensul desenat);
//   - fiecare legătură între crate-uri Rust desenată există în manifestul crate-ului (Cargo.toml);
//   - fiecare nume de fișier sau de funcție pomenit în rezumate și în fluxuri există în depozit.
// Numerele (fișiere, tree) se schimbă la fiecare commit; ele se reîmprospătează cu --scrie și nu opresc nimic.
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { parse as parseToml } from 'smol-toml'
import { cereri, rezolva } from '../testing/doar-schimbarea.mjs'

const aici = path.dirname(fileURLToPath(import.meta.url))
const repo = path.join(aici, '../..')
const DOSAR = path.join(repo, 'docs/codemap')
const git = (...a) => execFileSync('git', a, { cwd: repo, encoding: 'utf8', maxBuffer: 1 << 28 })
const TS = /\.(?:[cm]?[jt]sx?)$/u
const RUST = /^(?:Rust)/u

/** Numele pomenite într-un text care pot fi verificate: fișiere (x.rs, y.ts, a/b.rs) și identificatori lungi în CamelCase. */
export function numePomenite(text) {
  const fisiere = [...text.matchAll(/[A-Za-z0-9_./-]*[A-Za-z0-9_-]+\.(?:rs|tsx?|mts|mjs|json|toml)\b/gu)].map(m => m[0].replace(/^\.?\//u, ''))
  const functii = [...text.matchAll(/\b(?:[a-z]+[A-Z][A-Za-z0-9]{6,}|Codevalanche[A-Z][A-Za-z0-9]+|[A-Z][a-z]+[A-Z][A-Za-z0-9]{8,})\b/gu)].map(m => m[0])
  return { fisiere: [...new Set(fisiere)], functii: [...new Set(functii)] }
}

/** Modulul unui fișier: calea cea mai lungă care îl conține. */
export function modulDe(moduleCai, fisier) {
  let ales = null
  for (const [id, cale] of moduleCai) if ((fisier === cale || fisier.startsWith(cale + '/')) && (!ales || cale.length > ales[1].length)) ales = [id, cale]
  return ales?.[0] ?? null
}

/** The Send label must resolve to a call from the Studio send operation. */
export function verificaIntrareaTrimite(harta) {
  const sumar = harta.modules.find(modul => modul.id === 'agentjs')?.summary ?? ''
  const pas = harta.flows.find(flux => flux.id === 'send')?.steps.find(([modul]) => modul === 'agentjs')?.[1]
  const nume = pas?.match(/^([\w$]+):/u)?.[1]
  if (!nume || !numePomenite(sumar).functii.includes(nume)) {
    return 'Intrarea Trimite trebuie numită în rezumatul agentului și în flux'
  }
  const protocol = path.join(repo, 'lib/agent/codevalancheAgentProtocolClient.ts')
  const client = path.join(repo, 'lib/agent/codevalancheAgentStudioClient.ts')
  const program = ts.createProgram([protocol, client], {
    module: ts.ModuleKind.NodeNext, noLib: true, noResolve: true, types: [],
  })
  const functieExportata = (fisier, numeFunctie) => program.getSourceFile(fisier)?.statements.find(
    nod => ts.isFunctionDeclaration(nod) && nod.name?.text === numeFunctie
      && nod.modifiers?.some(modificator => modificator.kind === ts.SyntaxKind.ExportKeyword),
  )
  const declaratie = functieExportata(protocol, nume)
  const apelant = functieExportata(client, 'startCodevalancheAgentStudioExternalRun')
  const tipuri = program.getTypeChecker()
  const definitie = declaratie && tipuri.getSymbolAtLocation(declaratie.name)

  function apeleaza(nod) {
    if (ts.isCallExpression(nod)) {
      const simbol = tipuri.getSymbolAtLocation(nod.expression)
      if (simbol && (simbol.flags & ts.SymbolFlags.Alias ? tipuri.getAliasedSymbol(simbol) : simbol) === definitie) return true
    }
    return ts.forEachChild(nod, apeleaza)
  }
  return definitie && apelant?.body && apeleaza(apelant.body)
    ? null
    : `Intrarea Trimite „${nume}” nu este apelată din clientul Studio`
}

// The crossing needs an imported binding, a live call expression and the
// generated route itself. Quoted examples and commented code are not calls.
function importedCall(file, text, specifier, name, matches) {
  const source = ts.createSourceFile(file,text,ts.ScriptTarget.Latest)
  const declaration = source.statements.find(s => ts.isImportDeclaration(s)
    && s.moduleSpecifier.text === specifier && !s.importClause?.isTypeOnly)
  const bindings = declaration?.importClause?.namedBindings
  if (!bindings || !ts.isNamedImports(bindings)) return false
  const binding = bindings.elements.find(e => !e.isTypeOnly && (e.propertyName ?? e.name).text === name)
  if (!binding) return false
  const options = { noResolve:true, noLib:true, types:[] }
  const host = ts.createCompilerHost(options)
  host.getSourceFile = name => name === file ? source : undefined
  const checker = ts.createProgram([file], options, host).getTypeChecker()
  const imported = checker.getSymbolAtLocation(binding.name)
  if (!imported) return false
  function visit(node) {
    if (ts.isCallExpression(node)) {
      const reference = matches(node,binding.name.text,checker)
      if (reference && checker.getSymbolAtLocation(reference) === imported) return true
    }
    return ts.forEachChild(node,visit)
  }
  return Boolean(visit(source))
}

function constValue(id, checker) {
  if (!ts.isIdentifier(id)) return
  const decl = checker.getSymbolAtLocation(id)?.valueDeclaration
  if (decl && ts.isVariableDeclaration(decl) && ts.isIdentifier(decl.name)
      && (decl.parent.flags & ts.NodeFlags.Const)) return decl.initializer
}

function routeBinding(access, name) {
  return ts.isElementAccessExpression(access) && ts.isIdentifier(access.expression)
    && access.expression.text === name && ts.isStringLiteralLike(access.argumentExpression)
    && access.argumentExpression.text === 'runs.cancel' && access.expression
}

// Stop prepares a request once and passes its path and init together to fetch.
// Follow actual bindings, including aliases, so a detached route or a shadowed
// variable cannot validate the link. Restrict this to the two live request shapes.
function preparedCancel(call, name, checker) {
  const [path, init] = call.arguments
  if (!path || !ts.isPropertyAccessExpression(path) || path.name.text !== 'path'
      || !ts.isIdentifier(path.expression) || !init || !ts.isObjectLiteralExpression(init)) return false
  const [spread, ...rest] = init.properties
  if (!spread || !ts.isSpreadAssignment(spread)
      || rest.some(p => !ts.isShorthandPropertyAssignment(p) || p.name.text !== 'signal')) return false
  const options = spread.expression
  if (!ts.isPropertyAccessExpression(options) || options.name.text !== 'init'
      || !ts.isIdentifier(options.expression)
      || checker.getSymbolAtLocation(options.expression) !== checker.getSymbolAtLocation(path.expression)) return false
  const value = constValue(path.expression, checker)
  if (!value || !ts.isConditionalExpression(value) || !ts.isCallExpression(value.whenTrue)) return false
  const { condition, whenTrue, whenFalse } = value
  const same = (left, right) => left && right && ts.isIdentifier(left) && ts.isIdentifier(right)
    && checker.getSymbolAtLocation(left) && checker.getSymbolAtLocation(left) === checker.getSymbolAtLocation(right)
  if (!ts.isBinaryExpression(condition) || condition.operatorToken.kind !== ts.SyntaxKind.InKeyword
      || condition.left.text !== 'runId' || !same(condition.right, whenTrue.arguments[0])
      || !ts.isPropertyAccessExpression(whenFalse) || whenFalse.name.text !== 'started'
      || !same(condition.right, whenFalse.expression)) return false
  const prepare = checker.getSymbolAtLocation(whenTrue.expression)?.valueDeclaration
  if (!prepare || !ts.isFunctionDeclaration(prepare) || !prepare.body
      || prepare.name?.text !== 'prepareCodevalancheAgentRunCancel') return false
  const returns = []
  function collect(node) {
    if (ts.isFunctionLike(node)) return
    if (ts.isReturnStatement(node)) returns.push(node.expression)
    else ts.forEachChild(node,collect)
  }
  collect(prepare.body)
  if (returns.length !== 1) return false
  function property(object, field) {
    if (!object || !ts.isObjectLiteralExpression(object)
        || object.properties.some(p => !p.name || ts.isComputedPropertyName(p.name))) return
    const props = object.properties.filter(p => p.name.text === field)
    return props.length === 1 && ts.isPropertyAssignment(props[0]) ? props[0].initializer : undefined
  }
  const routeCall = property(returns[0], 'path')
  const method = property(property(returns[0], 'init'), 'method')
  if (!routeCall || !ts.isCallExpression(routeCall) || !ts.isPropertyAccessExpression(routeCall.expression)
      || routeCall.expression.name.text !== 'path' || !method || !ts.isPropertyAccessExpression(method)
      || method.name.text !== 'method') return false
  const run = routeCall.arguments[0]
  if (!run || !ts.isPropertyAccessExpression(run) || run.name.text !== 'runId'
      || !same(run.expression, prepare.parameters[0]?.name)) return false
  const route = constValue(routeCall.expression.expression, checker)
  return route && route === constValue(method.expression, checker) && routeBinding(route, name)
}

function cancelCall(call, name, checker) {
  if (!ts.isIdentifier(call.expression) || call.expression.text !== 'fetchImpl') return false
  const arg = call.arguments[0]
  if (!arg || !ts.isCallExpression(arg) || !ts.isPropertyAccessExpression(arg.expression)) {
    return preparedCancel(call, name, checker)
  }
  return arg.expression.name.text === 'path' && routeBinding(arg.expression.expression, name)
}

function cancelDefinition(file, text) {
  const source = ts.createSourceFile(file,text,ts.ScriptTarget.Latest)
  const exported = source.statements.filter(s => ts.isVariableStatement(s)
    && s.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword))
  const declaration = exported.flatMap(s => [...s.declarationList.declarations])
    .find(d => d.name.text === 'agentMessageRoutes')
  const prop = (obj,key) => obj?.properties?.find(p => p.name?.text === key)?.initializer
  const route = prop(declaration?.initializer && ts.skipOuterExpressions(declaration.initializer), 'runs.cancel')
  const fn = prop(route,'path')
  if (prop(route,'method')?.text !== 'POST' || !fn || !ts.isArrowFunction(fn)) return false
  const plus = node => ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken
  if (!plus(fn.body) || !plus(fn.body.left)) return false
  const encode = fn.body.left.right
  return fn.body.left.left.text === '/api/codevalanche-desktop/agent/runs/'
    && ts.isCallExpression(encode) && encode.expression.text === 'encodeURIComponent'
    && encode.arguments[0]?.text === fn.parameters[0]?.name.text && fn.body.right.text === '/cancel'
}

// A witness names both files, in source → target order. Unknown kinds fail closed.
function referinteNative(a, b, citeste, testOnly) {
  const din = f => a.path + '/' + f
  const la = f => b.path + '/' + f
  const rust = f => citeste(f).replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/gu, '')
  const manifest = f => parseToml(citeste(f))
  const depinde = (cargo, tinta) => {
    const nume = manifest(tinta).package?.name
    return nume && Object.entries(manifest(cargo)[testOnly ? "dev-dependencies" : "dependencies"] ?? {}).some(([alias, dep]) =>
      (dep.package ?? alias) === nume && typeof dep.path === 'string'
      && path.posix.join(path.posix.dirname(cargo), dep.path, 'Cargo.toml') === tinta)
  }
  if (a.layer === 'Rust crate' && b.layer === 'Rust crate') {
    const pereche = [din('Cargo.toml'), la('Cargo.toml')]
    return depinde(...pereche) && pereche
  }
  const cheie = a.id + '>' + b.id
  if (cheie === 'shell>comp') {
    const src = din('bootstrap.rs'), dst = la('mod.rs')
    return /\bcrate::native_composition::compose_at_boot\s*\(/u.test(rust(src))
      && /\bfn compose_at_boot\s*\(/u.test(rust(dst)) && [src, dst]
  }
  if (a.id === 'comp' && b.layer === 'Rust crate') {
    const cargo = la('Cargo.toml')
    const src = din(({ rt: 'agents', projc: 'projects', miss: 'missions' })[b.id] + '.rs')
    const name = manifest(cargo).package.name.replaceAll('-', '_')
    return depinde(path.posix.join(a.path, '../../Cargo.toml'), cargo)
      && rust(src).includes('use ' + name + '::') && [src, cargo]
  }
  if (cheie === 'shell>host' || cheie === 'shell>updv') {
    const host = b.id === 'host'
    const src = din(host ? 'sidecar.rs' : 'commands/authorities/update_handoff.rs')
    const cargo = la(host ? 'Cargo.toml' : 'codevalanche-updater-verification/Cargo.toml')
    const target = manifest(cargo)
    const name = target.package.name
    const binary = target.bin?.find(x => x.name === name)
    const main = path.posix.join(path.posix.dirname(cargo), binary?.path ?? 'src/main.rs')
    const ref = host ? 'segments: &["runtime", "kernel-host", "' + name + '"]' : 'VERIFIER_EXE_STEM: &str = "' + name + '"'
    return rust(src).includes(ref) && /\bfn main\s*\(/u.test(rust(main)) && [src, main]
  }
  if (cheie === 'agentjs>shell') {
    const src = din('codevalancheAgentProtocolClient.ts'), dst = la('proxy/http_ingress/mod.rs')
    const route = 'lib/generated/contracts/agent-message/index.ts'
    return importedCall(src, citeste(src), '../generated/contracts/agent-message/index.ts', 'agentMessageRoutes', cancelCall)
      && cancelDefinition(route, citeste(route))
      && rust(dst).includes('AGENT_STOP: &str = "/api/codevalanche-desktop/agent/runs/[runId]/cancel"')
      && rust(dst).includes('matched.definition.path != AGENT_STOP') && [src, dst, route]
  }
  if (cheie === 'lproj>shell') {
    const src = din('codevalancheProjectsAttentionView.ts'), dst = la('native_route_extensions/missions.rs')
    const route = 'lib/generated/contracts/workspace-routes/index.ts'
    const template = '/api/codevalanche/workspaces/:param/projects/attention'
    if (!importedCall(src, citeste(src), '../generated/contracts/workspace-routes/index.ts', 'codevalancheRoutePath',
      (call,name) => ts.isIdentifier(call.expression) && call.expression.text === name
        && call.arguments[0]?.text === template && call.expression)) return false
    const source = ts.createSourceFile(route,citeste(route),ts.ScriptTarget.Latest)
    const catalog = source.statements.filter(ts.isVariableStatement).flatMap(s => [...s.declarationList.declarations])
      .find(d => d.name.text === 'CODEVALANCHE_ROUTES')?.initializer
    const routes = catalog && ts.skipOuterExpressions(catalog)
    return routes && ts.isArrayLiteralExpression(routes) && routes.elements.some(e => ts.isStringLiteralLike(e) && e.text === template)
      && source.statements.some(s => ts.isFunctionDeclaration(s) && s.name?.text === 'codevalancheRoutePath'
        && s.body && s.modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword))
      && rust(dst).includes('path.strip_prefix("/api/codevalanche/workspaces/")')
      && rust(dst).includes('"projects/attention" => Kind::Attention') && [src, dst, route]
  }
}

export function trackedPaths(run = git) {
  const removed = new Set(run('ls-files', '--deleted', '-z').split('\0'))
  return run('ls-files', '-z').split('\0').filter(file => file && !removed.has(file))
}

export function verificaLegaturi(harta, urmarite, citeste) {
  const probleme = [], dovezi = new Map()
  const byId = new Map(harta.modules.map(m => [m.id, m]))
  const caiTs = harta.modules.filter(m => !RUST.test(m.layer)).map(m => [m.id, m.path])
  const tsIds = new Set(caiTs.map(([id]) => id))
  const pending = new Map()
  for (const {from,to} of harta.edges) {
    if (!tsIds.has(from) || !tsIds.has(to)) continue
    if (!pending.has(from)) pending.set(from,new Set())
    pending.get(from).add(to)
  }
  const set = new Set(urmarite)
  const exista = f => set.has(f)
  for (const f of urmarite) {
    if (!pending.size) break
    if (!TS.test(f) || /\.d\.[cm]?ts$|\.test\.|\/__tests__\//u.test(f)) continue
    const din = modulDe(caiTs, f)
    if (!pending.has(din)) continue
    for (const c of cereri(citeste(f), f, { modulesOnly:true })) {
      const t = rezolva(f, c, exista)
      const la = t && modulDe(caiTs, t)
      const k = din + '>' + la
      if (la && la !== din && pending.get(din).delete(la)) dovezi.set(k, [f, t])
      if (!pending.get(din).size) { pending.delete(din); break }
    }
  }
  for (const e of harta.edges) {
    const a = byId.get(e.from), b = byId.get(e.to)
    const k = e.from + '>' + e.to
    try {
      if (!a || !b) throw new Error('modul necunoscut')
      if (RUST.test(a.layer) || RUST.test(b.layer)) {
        const pereche = referinteNative(a, b, citeste, e.testOnly)
        if (pereche && pereche.every(exista)) dovezi.set(k, pereche)
      }
      if (!dovezi.has(k)) throw new Error('lipsește referința în sensul desenat')
    } catch (error) { probleme.push('legătura ' + k + ': ' + error.message) }
  }
  return { probleme, dovezi }
}

function verifica(harta, urmarite) {
  const probleme = []
  const intrare = verificaIntrareaTrimite(harta)
  if (intrare) probleme.push(intrare)
  probleme.push(...verificaLegaturi(harta, urmarite, f => readFileSync(path.join(repo, f), 'utf8')).probleme)
  // Numele pomenite.
  const baze = new Set(urmarite.map(f => path.posix.basename(f)))
  const texte = [...harta.modules.map(m => [`modulul ${m.id}`, m.summary ?? '']), ...harta.flows.flatMap(fl => fl.steps.map(([id, t]) => [`fluxul „${fl.title}” (${id})`, t]))]
  const functii = new Map()
  for (const [unde, text] of texte) {
    const { fisiere, functii: f } = numePomenite(text)
    for (const n of fisiere) if (!baze.has(path.posix.basename(n)) && !urmarite.some(u => u.endsWith('/' + n) || u === n)) probleme.push(`${unde}: fișierul „${n}” nu există`)
    for (const n of f) { if (!functii.has(n)) functii.set(n, []); functii.get(n).push(unde) }
  }
  if (functii.size) {
    const cuvinte = new Set()
    const gasite = git('grep', '-o', '-h', '-w', '-I', '-E', [...functii.keys()].join('|'), '--', 'app', 'components', 'lib', 'hooks', 'desktop').split('\n')
    for (const g of gasite) if (g) cuvinte.add(g.trim())
    for (const [n, unde] of functii) if (!cuvinte.has(n) && !baze.has(n + '.ts') && !baze.has(n + '.tsx')) probleme.push(`${unde[0]}: „${n}” nu există în cod`)
  }
  return probleme
}

function improspateaza(harta, urmarite) {
  const head = git('rev-parse', '--short=9', 'HEAD').trim()
  for (const m of harta.modules) {
    m.files = urmarite.filter(f => f.startsWith(m.path + '/')).length
    try { m.tree = git('rev-parse', `HEAD:${m.path}`).trim() } catch { m.tree = null }
  }
  harta.base = head
  harta.generated = new Date().toISOString().slice(0, 10)
  return harta
}

function scrie(harta) {
  const json = JSON.stringify(harta, null, 1) + '\n'
  writeFileSync(path.join(DOSAR, 'codemap.json'), json)
  const lock = [`# codemap.lock: git tree hash per module at base ${harta.base}`, '# Regenerate: node scripts/architecture/codemap.mjs --scrie', `base ${harta.base}`,
    ...harta.modules.map(m => `${m.tree ?? '-'.repeat(40)}  ${String(m.files).padStart(5)}  ${m.path}`)].join('\n') + '\n'
  writeFileSync(path.join(DOSAR, 'codemap.lock'), lock)
  const pagina = path.join(DOSAR, 'codemap.html')
  const html = readFileSync(pagina, 'utf8')
  const nou = html.replace(/^const D=.*$/mu, () => `const D=${JSON.stringify(harta)};`)
  if (nou === html && !html.includes(`const D=${JSON.stringify(harta)};`)) throw new Error('codemap.html: rândul „const D=” nu a fost găsit')
  writeFileSync(pagina, nou)
}

function main(argv) {
  const harta = JSON.parse(readFileSync(path.join(DOSAR, 'codemap.json'), 'utf8'))
  const urmarite = trackedPaths()
  if (argv.includes('--scrie')) { scrie(improspateaza(harta, urmarite)); console.log(`Harta: numere refăcute la ${harta.base}.`) }
  const probleme = verifica(harta, urmarite)
  const html = readFileSync(path.join(DOSAR, 'codemap.html'), 'utf8')
  if (!html.includes(`const D=${JSON.stringify(harta)};`)) probleme.push('codemap.html nu afișează datele din codemap.json')
  for (const p of probleme) console.error(`OPRIT: ${p}`)
  console.log(`Harta codului: ${harta.modules.length} module, ${harta.edges.length} legături, ${harta.flows.length} fluxuri; ${probleme.length} lucruri care nu mai sunt adevărate.`)
  return probleme.length ? 1 : 0
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2))
