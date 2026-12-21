#!/usr/bin/env node
// Verifică offline lockfile-urile de produs, versiunile fixate, sumele de control,
// versiunile duplicate și avertismentele din snapshotul revizuit.
// Cu --cifre afișează numai inventarul curent, inclusiv numărul de lockfile-uri.
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const aici = path.dirname(fileURLToPath(import.meta.url))
const repoImplicit = path.join(aici, '../..')
const LISTA = 'biblioteci.json'
const AVERTISMENTE = 'biblioteci-avertismente.json'

const deProba = file => /^(tests|teste|audit)\//.test(file) || /^scripts\//.test(file)

const EXACT_NPM = /^(?:npm:[@\w./-]+@)?\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?$/

/** O specificație npm e fixată când numește o singură versiune (sau un alias npm: pe o versiune). */
function specFixataNpm(spec) {
  if (typeof spec !== 'string') return true // obiectele din overrides se verifică pe frunze
  if (spec.startsWith('$')) return true // override care trimite la dependența directă
  if (spec.startsWith('file:') || spec.startsWith('link:') || spec.startsWith('workspace:')) return true
  if (/^(?:git\+|git:|github:|https?:)/.test(spec)) return /#[0-9a-f]{40}$/.test(spec)
  return EXACT_NPM.test(spec)
}

function frunzeOverrides(obj, prefix = '') {
  const out = []
  for (const [k, v] of Object.entries(obj ?? {})) {
    if (typeof v === 'string') out.push([`${prefix}${k}`, v])
    else if (v && typeof v === 'object') out.push(...frunzeOverrides(v, `${prefix}${k}>`))
  }
  return out
}

/** Intervalele din package.json: `nume@spec`, pe fiecare secțiune. */
export function nefixateNpm(pkg) {
  const out = []
  for (const sec of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
    for (const [name, spec] of Object.entries(pkg[sec] ?? {})) if (!specFixataNpm(spec)) out.push(`${name}@${spec}`)
  }
  for (const [name, spec] of frunzeOverrides(pkg.overrides)) if (!specFixataNpm(spec)) out.push(`overrides:${name}@${spec}`)
  return out
}

/** Pachetele unui package-lock.json (v2/v3): nume, versiune, dacă are integrity. */
function pacheteNpm(lock) {
  const out = []
  for (const [key, v] of Object.entries(lock.packages ?? {})) {
    if (!key || v.link) continue
    const name = v.name ?? key.slice(key.lastIndexOf('node_modules/') + 'node_modules/'.length)
    out.push({ name, version: v.version, integrity: Boolean(v.integrity) || Boolean(v.inBundle), resolved: v.resolved ?? '' })
  }
  return out
}

function toatePacheteCargo(text) {
  return text.split('[[package]]').slice(1).map(b => ({
    name: (b.match(/^name = "(.*)"/m) ?? [])[1],
    version: (b.match(/^version = "(.*)"/m) ?? [])[1],
    source: (b.match(/^source = "(.*)"/m) ?? [])[1],
    checksum: /^checksum = "/m.test(b),
  }))
}

/** Pachetele de registru dintr-un Cargo.lock. */
function pacheteCargo(text) {
  return toatePacheteCargo(text).filter(p => p.source)
}

/** Dependențele dintr-un Cargo.toml care nu pot fi fixate de lacăt: `*`, git, registru străin. */
export function nefixateCargo(toml) {
  const out = []
  let sectiune = ''
  for (const line of toml.split(/\r?\n/)) {
    const header = line.match(/^\s*\[([^\]]+)\]\s*(?:#.*)?$/)
    if (header) {
      sectiune = header[1]
      continue
    }
    const dep = sectiune.match(/(?:^|\.)(?:dev-|build-)?dependencies(?:\.([A-Za-z0-9_-]+))?$/)
    if (!dep) continue
    const entry = line.match(/^\s*([A-Za-z0-9_-]+)\s*=\s*(.+)$/)
    if (!entry) continue
    const [, key, value] = entry
    const name = dep[1] ?? key
    const fields = dep[1] ? entry[0] : value
    if ((!dep[1] && /^["']\*["']/.test(value)) || /\bversion\s*=\s*["']\*["']/.test(fields)) out.push(name + '=*')
    if (/\bgit\s*=/.test(fields)) out.push(name + '=git')
    if (/\bregistry\s*=/.test(fields)) out.push(name + '=registry')
  }
  return out
}

function versiuniPeNume(pachete) {
  const m = new Map()
  for (const p of pachete) (m.get(p.name) ?? m.set(p.name, new Set()).get(p.name)).add(p.version)
  return Object.fromEntries([...m].map(([n, s]) => [n, [...s].sort()]).sort(([a], [b]) => a.localeCompare(b)))
}

function dubluri(pachete) {
  return Object.fromEntries(Object.entries(versiuniPeNume(pachete)).filter(([, versiuni]) => versiuni.length > 1))
}

function dubluraMostenitaIntreLacate(s, name, versiuni, mostenite, plafon) {
  if (versiuni.length !== mostenite.length) return false
  const peLacat = s.versiuniCargoPeLacat ?? {}
  if (!s.lacateCargo.every(lacat => Object.hasOwn(peLacat, lacat))) return false
  const grupuri = s.lacateCargo.map(lacat => peLacat[lacat][name] ?? []).filter(grup => grup.length > 0)
  if (grupuri.length < 2 || grupuri.some(grup => grup.length > plafon)) return false
  const uniune = new Set(grupuri.flat())
  return uniune.size === versiuni.length && versiuni.every(versiune => uniune.has(versiune))
}

// O versiune acceptată într-un proiect nu devine permisă în celelalte.
// Orice schimbare de combinație cere actualizarea inventarului, inclusiv
// la retragerea unei versiuni. Nu păstrăm locuri libere pentru viitor.
function verificaDubluraRevizuita(s, nume, regula) {
  const { peLacat, motiv } = regula ?? {}
  if (!motiv?.trim() || !peLacat || !s.versiuniCargoPeLacat) return false
  if (Object.keys(peLacat).some(lacat => !s.lacateCargo.includes(lacat))) return false
  const toate = new Set()
  for (const lacat of s.lacateCargo) {
    const pachete = s.versiuniCargoPeLacat[lacat]
    if (!pachete) return false
    const asteptate = peLacat[lacat] ?? []
    const gasite = pachete[nume] ?? []
    if (!Array.isArray(asteptate) || gasite.length !== asteptate.length) return false
    if (new Set(asteptate).size !== asteptate.length || !asteptate.every(v => gasite.includes(v))) return false
    for (const v of asteptate) toate.add(v)
  }
  const versiuni = s.dubluriCargo[nume] ?? []
  return toate.size > 1 && toate.size === versiuni.length && versiuni.every(v => toate.has(v))
}

/** Starea de azi a depozitului: lacătele, versiunile, dublurile și intervalele. */
function stare(repo = repoImplicit) {
  const git = args => execFileSync('git', args, { cwd: repo, encoding: 'utf8', maxBuffer: 1 << 26 })
  const fisiere = git(['ls-files', '-z', '--', '*package-lock.json', '*Cargo.lock', '*package.json', '*Cargo.toml']).split('\0').filter(Boolean)
  const citeste = f => readFileSync(path.join(repo, f), 'utf8')
  const produs = fisiere.filter(f => !deProba(f) && !f.includes('node_modules/'))
  const lacateNpm = produs.filter(f => f.endsWith('package-lock.json'))
  const lacateCargo = produs.filter(f => f.endsWith('Cargo.lock'))
  const npm = lacateNpm.flatMap(f => pacheteNpm(JSON.parse(citeste(f))).map(p => ({ ...p, lacat: f })))
  const cargo = lacateCargo.flatMap(f => pacheteCargo(citeste(f)).map(p => ({ ...p, lacat: f })))
  const nefixate = [
    ...produs.filter(f => f.endsWith('package.json')).flatMap(f => nefixateNpm(JSON.parse(citeste(f))).map(x => `${f}: ${x}`)),
    ...produs.filter(f => f.endsWith('Cargo.toml')).flatMap(f => nefixateCargo(citeste(f)).map(x => `${f}: ${x}`)),
  ].sort()
  const faraSuma = [
    ...npm.filter(p => !p.integrity && !p.resolved.startsWith('file:')).map(p => `${p.lacat}: ${p.name}@${p.version}`),
    ...cargo.filter(p => p.source.startsWith('registry+') && !p.checksum).map(p => `${p.lacat}: ${p.name}@${p.version}`),
  ]
  const surseStraine = cargo.filter(p => p.source !== 'registry+https://github.com/rust-lang/crates.io-index').map(p => `${p.lacat}: ${p.name}@${p.version} (${p.source})`)
  const versiuni = {
    npm: [...new Set(npm.map(p => `${p.name}@${p.version}`))].sort(),
    'crates.io': [...new Set(cargo.map(p => `${p.name}@${p.version}`))].sort(),
  }
  const versiuniCargoPeLacat = Object.fromEntries(lacateCargo.map(lacat => [lacat, versiuniPeNume(cargo.filter(p => p.lacat === lacat))]))
  return { lacateNpm, lacateCargo, dubluriNpm: dubluri(npm), dubluriCargo: dubluri(cargo), versiuniCargoPeLacat, nefixate, faraSuma, surseStraine, versiuni }
}

function cifre(s) {
  return {
    lacateNpm: s.lacateNpm.length,
    lacateCargo: s.lacateCargo.length,
    versiuniNpm: s.versiuni.npm.length,
    versiuniCargo: s.versiuni['crates.io'].length,
    dubluriNpm: Object.keys(s.dubluriNpm).length,
    dubluriCargo: Object.keys(s.dubluriCargo).length,
    nefixate: s.nefixate.length,
    faraSuma: s.faraSuma.length,
    surseStraine: s.surseStraine.length,
  }
}

/** Opririle: tot ce e nou față de listă, plus vulnerabilitățile fără motiv. */
export function verifica(s, lista, avertismente) {
  const opriri = []
  const permise = { npm: new Set(lista.lacate?.npm ?? []), cargo: new Set(lista.lacate?.cargo ?? []) }
  for (const [eco, files] of [['npm', s.lacateNpm], ['Cargo', s.lacateCargo]]) {
    const allowed = permise[eco.toLowerCase()]
    for (const file of files) if (!allowed.has(file)) opriri.push('OPRIT lacăt ' + eco + ' în plus: ' + file)
    for (const file of allowed) if (!files.includes(file)) opriri.push('OPRIT lipsește lacătul ' + eco + ': ' + file)
  }
  for (const x of s.nefixate) opriri.push(`OPRIT dependență nefixată: ${x}`)
  for (const x of s.faraSuma) opriri.push(`OPRIT fără sumă de control în lacăt: ${x}`)
  for (const x of s.surseStraine) opriri.push(`OPRIT sursă din afara registrului: ${x}`)
  const revizuite = lista.dubluriCargoRevizuite ?? {}
  for (const [nume, regula] of Object.entries(revizuite)) {
    if (lista.dubluri?.cargo?.[nume] || lista.dubluriCargoIntreLacate?.versiuni?.[nume]) {
      opriri.push(`OPRIT două reguli Cargo pentru ${nume}`)
    }
    if (!verificaDubluraRevizuita(s, nume, regula)) {
      opriri.push(`OPRIT combinație Cargo diferită de inventarul revizuit pentru ${nume}`)
    }
  }
  for (const [eco, dub] of [['npm', s.dubluriNpm], ['cargo', s.dubluriCargo]]) {
    const voie = lista.dubluri?.[eco] ?? {}
    for (const [name, versiuni] of Object.entries(dub)) {
      if (eco === 'cargo' && Object.hasOwn(revizuite, name)) continue
      const v = voie[name]
      const plafon = v?.motiv ? v.versiuni ?? 2 : 1
      const mostenite = eco === 'cargo' ? lista.dubluriCargoIntreLacate?.versiuni?.[name] : undefined
      if (Array.isArray(mostenite)) {
        const noi = versiuni.filter(versiune => !mostenite.includes(versiune))
        if (noi.length) {
          opriri.push(`OPRIT versiune Cargo în afara setului moștenit pentru ${name}: ${noi.join(' + ')}`)
          continue
        }
        if (dubluraMostenitaIntreLacate(s, name, versiuni, mostenite, plafon)) continue
      }
      if (!v?.motiv) opriri.push(`OPRIT bibliotecă dublată nouă (${eco}): ${name} ${versiuni.join(' + ')}`)
      else if (versiuni.length > plafon) opriri.push(`OPRIT încă o versiune pentru ${name} (${eco}): ${versiuni.join(' + ')}`)
    }
  }
  for (const [eco, list] of Object.entries(s.versiuni)) {
    const vazute = new Set(avertismente.verificate?.[eco] ?? [])
    const noi = list.filter(v => !vazute.has(v))
    for (const v of noi) opriri.push(`OPRIT versiune neverificată de baza de vulnerabilități (${eco}): ${v} · actualizează snapshotul revizuit`)
    for (const [v, ids] of Object.entries(avertismente.vulnerabile?.[eco] ?? {})) {
      if (!list.includes(v)) continue
      const motive = lista.vulnerabilitati?.[eco]?.[v] ?? {}
      for (const id of ids) {
        if (typeof motive[id] !== 'string' || !motive[id].trim()) {
          opriri.push('OPRIT vulnerabilitate cunoscută (' + eco + '): ' + v + ' · ' + id)
        }
      }
    }
  }
  return opriri
}

function main(argv) {
  const s = stare(repoImplicit)
  if (argv.length === 1 && argv[0] === '--cifre') {
    console.log(JSON.stringify(cifre(s), null, 2))
    return 0
  }
  if (argv.length) throw new Error('Utilizare: biblioteci.mjs [--cifre]')
  const lista = JSON.parse(readFileSync(path.join(aici, LISTA), 'utf8'))
  const avert = JSON.parse(readFileSync(path.join(aici, AVERTISMENTE), 'utf8'))
  if (lista.schema !== 'codevalanche.biblioteci@2' ||
      avert.schema !== 'codevalanche.biblioteci-avertismente@1') {
    throw new Error('Schema listei de biblioteci sau a avertismentelor este necunoscută.')
  }
  const opriri = verifica(s, lista, avert)
  for (const o of opriri) console.log(o)
  const c = cifre(s)
  console.log(`${opriri.length ? 'ROȘU' : 'VERDE'} biblioteci · lacăte npm ${c.lacateNpm}, Cargo ${c.lacateCargo} · dubluri npm ${c.dubluriNpm}, Cargo ${c.dubluriCargo} · nefixate ${c.nefixate}`)
  return opriri.length ? 1 : 0
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2))
