#!/usr/bin/env node
// Inventarul protecțiilor oprite: ce gard există, dar nu păzește, și până când.
//
//   node scripts/disciplina/protectii-oprite.mjs [--azi AAAA-LL-ZZ] [--fara-locale] [--fata-de <commit>] [--json]
//
// --fara-locale: sare protecțiile care țin doar de copia de pe disc (cârligele git). Îl dă verificarea de pe
// GitHub, unde setarea nu există. Vine ca argument, nu citit din mediu: uneltele nu citesc variabile pe ascuns.
//
// De ce există: pe 27 nov 2026 am găsit cârligele git oprite printr-o setare veche (nimic nu mai verifica
// cheile și parolele la commit) și 177 de fișiere de test „roșii cunoscute” din august. Nimeni nu le ținea
// socoteala. O protecție oprită fără dată de repornire rămâne oprită.
//
// Oprește (ieșire 1) când: data de repornire a trecut, cifra a crescut peste cea notată, sau măsura nu a
// putut fi făcută. Până la dată, doar le arată.
//
// O protecție repornită nu dispare din fișier: trece la „repornite”, iar de atunci verificarea oprește pe
// loc dacă e găsită din nou oprită. Altfel ar putea fi oprită la loc fără să afle nimeni.
import { STEPS, selectSteps } from '../ci/run-local-ci.mjs'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const aici = path.dirname(fileURLToPath(import.meta.url))
const repo = path.join(aici, '../..')

export function citesteProtectii(file = path.join(aici, 'protectii-oprite.json')) {
  return JSON.parse(readFileSync(file, 'utf8')).protectii
}

export function citesteRepornite(file = path.join(aici, 'protectii-oprite.json')) {
  return JSON.parse(readFileSync(file, 'utf8')).repornite ?? []
}

/** O protecție repornită trebuie să rămână pornită. `faraLocale`: cele care țin doar de copia de pe disc se sar. */
export function judecaRepornita(protectie, masurat, faraLocale) {
  if (protectie['doar-local'] && faraLocale) return { stare: 'sarita' }
  if (!masurat.eroare && (masurat.repornita || masurat.cifra === 0)) return { stare: 'pornita' }
  return { stare: 'oprita-din-nou', oprire: `${protectie.id}: a fost repornită la ${protectie['repornita-la']} și e din nou oprită. ${protectie.ce}` }
}

/** `masurat`: { repornita: true } | { cifra: n } | { eroare: text }. `azi` e AAAA-LL-ZZ. */
export function judeca(protectie, masurat, azi) {
  if (masurat.eroare) return { stare: 'nemasurata', oprire: `${protectie.id}: nu a putut fi măsurată (${masurat.eroare}).` }
  if (masurat.repornita) return { stare: 'repornita', nota: `${protectie.id}: e repornită; scoateți-o din inventar.` }
  if (typeof protectie.maxim === 'number' && masurat.cifra > protectie.maxim) return { stare: 'a-crescut', oprire: `${protectie.id}: ${masurat.cifra}, erau ${protectie.maxim}. ${protectie.ce}` }
  if (masurat.cifra === 0) return { stare: 'repornita', nota: `${protectie.id}: a ajuns la zero; scoateți-o din inventar.` }
  if (azi > protectie.repornire) return { stare: 'termen-trecut', oprire: `${protectie.id}: trebuia repornită sau hotărâtă din nou până la ${protectie.repornire}. ${protectie.ce}` }
  return { stare: 'oprita', cifra: masurat.cifra ?? null }
}

export const ZILE_PENTRU_O_INTRARE_NOUA = 3
/** Cele găsite oprite la 27 nov 2026. Doar ele își păstrează termenele lungi; lista nu se lungește. */
export const MOSTENITE = ['teste-rosii-cunoscute', 'pasi-doar-cu-avertisment', 'teste-rust-sarite', 'teste-ts-sarite']
// Maintainer, 21 dec 2026 („aprob tot”): skipped tests stay paused at the published count (77 Rust #[ignore]),
// to be decided again by 31 jan 2027.
const TERMENE = new Map(MOSTENITE.map(id => [id, ['teste-rust-sarite', 'teste-ts-sarite'].includes(id) ? '2027-01-31' : '2026-12-11']))
const zi = text => Date.parse(`${text}T00:00:00Z`)

function ziValida(text) {
  return /^\d{4}-\d{2}-\d{2}$/u.test(text) && Number.isFinite(zi(text))
    && new Date(zi(text)).toISOString().slice(0, 10) === text
}

function verificaRegistrul(protectii, repornite) {
  const toate = [...protectii, ...repornite]
  const probleme = []
  for (const id of MOSTENITE) {
    const intrari = toate.filter(p => p.id === id)
    if (intrari.length !== 1 || intrari[0]['doar-local']) probleme.push(`${id}: protecția obligatorie trebuie urmărită exact o dată, inclusiv în CI`)
  }
  // Limita și aria de măsurare anterioare lui 53dbfaa87b rămân obligatorii.
  // O scădere a plafonului este permisă. Mutarea în „repornite” cere zero.
  const rust = toate.find(p => p.id === 'teste-rust-sarite')
  const masura = rust?.masura
  if (masura?.fel !== 'grep' || masura.model !== '#\\[ignore'
    || !Array.isArray(masura.cai) || masura.cai.length !== 2
    || !masura.cai.includes('desktop/**/*.rs') || !masura.cai.includes('tests/**/*.rs')) {
    probleme.push('teste-rust-sarite: măsurarea trebuie să acopere atributele Rust din desktop și tests.')
  }
  if (rust && protectii.includes(rust) && (!Number.isSafeInteger(rust.maxim) || rust.maxim < 0 || rust.maxim > 77)) {
    probleme.push('teste-rust-sarite: plafonul trebuie să fie un număr întreg între 0 și 77.')
  }
  const pasi = repornite.find(p => p.id === 'pasi-doar-cu-avertisment')?.masura
  const obligatorii = ['test-organization', 'contracts', 'design-tokens', 'configuration']
  if (pasi?.fel !== 'pasi-ci' || !Array.isArray(pasi.ids) || pasi.ids.length !== obligatorii.length
    || obligatorii.some(id => !pasi.ids.includes(id))) probleme.push('Lista verificărilor CI obligatorii este incompletă.')
  const teste = repornite.find(p => p.id === 'teste-rosii-cunoscute')?.masura
  if (teste?.fel !== 'json-lungime' || teste.camp !== 'knownRed'
    || teste.fisier !== 'tests/super-regression/manifest/baseline.known-red.json') probleme.push('Lista testelor roșii trebuie verificată permanent, cu zero excepții.')
  return probleme
}

/** Față de baza schimbării, cifra unei protecții oprite poate doar să scadă, iar termenul nu se mută mai departe. */
export function judecaIntinderi(protectii, vechi) {
  const probleme = []
  for (const v of vechi) {
    const n = protectii.find(p => p.id === v.id)
    if (!n) continue
    if (typeof v.maxim === 'number' && !(n.maxim <= v.maxim)) probleme.push(`${v.id}: plafonul a fost ridicat de la ${v.maxim} la ${n.maxim ?? 'nimic'}`)
    if (n.repornire > v.repornire) probleme.push(`${v.id}: termenul a fost mutat de la ${v.repornire} la ${n.repornire}`)
    if (JSON.stringify(n.masura) !== JSON.stringify(v.masura)) probleme.push(`${v.id}: felul de a număra s-a schimbat`)
  }
  return probleme
}

/** `azi` e AAAA-LL-ZZ; fără el nu se judecă dacă „adaugata” e în viitor. */
export function formaProtectiilor(protectii, azi, repornite) {
  const probleme = repornite ? verificaRegistrul(protectii, repornite) : []
  const vazute = new Set()
  if (azi !== undefined && !ziValida(azi)) probleme.push('Ziua verificării nu este o dată validă.')
  for (const p of protectii) {
    if (TERMENE.has(p.id) && ziValida(p.repornire) && p.repornire > TERMENE.get(p.id)) probleme.push(`${p.id}: termenul nu poate depăși ${TERMENE.get(p.id)}`)
    if (p.mostenita) {
      if (!MOSTENITE.includes(p.id)) probleme.push(`${p.id}: e trecută ca moștenită, dar nu e una dintre cele găsite la 27 nov 2026; o intrare nouă are „adaugata” și cel mult ${ZILE_PENTRU_O_INTRARE_NOUA} zile`)
    } else if (!ziValida(p.adaugata)) probleme.push(`${p.id}: o intrare nouă spune ziua în care a fost adăugată („adaugata”: AAAA-LL-ZZ)`)
    else if (azi && p.adaugata > azi) probleme.push(`${p.id}: „adaugata” (${p.adaugata}) e în viitor`)
    else if (ziValida(p.repornire) && p.repornire < p.adaugata) probleme.push(`${p.id}: termenul precedă adăugarea`)
    else if (ziValida(p.repornire) && zi(p.repornire) - zi(p.adaugata) > ZILE_PENTRU_O_INTRARE_NOUA * 86_400_000) probleme.push(`${p.id}: o protecție oprită acum expiră în cel mult ${ZILE_PENTRU_O_INTRARE_NOUA} zile de la adăugare (${p.adaugata}); termenul ei e ${p.repornire}`)
    if (!/^[a-z0-9-]+$/.test(p.id ?? '') || vazute.has(p.id)) probleme.push(`id nepotrivit sau repetat: ${p.id}`)
    vazute.add(p.id)
    if (!ziValida(p.repornire)) probleme.push(`${p.id}: lipsește data de repornire (AAAA-LL-ZZ)`)
    if (!p.ce || !p['a-cui']) probleme.push(`${p.id}: lipsește „ce” sau „a-cui”`)
    if (!['git-config', 'json-lungime', 'grep'].includes(p.masura?.fel)) probleme.push(`${p.id}: măsură necunoscută`)
  }
  return probleme
}

function masoara(m) {
  const git = args => spawnSync('git', args, { cwd: repo, encoding: 'utf8', maxBuffer: 1 << 28 })
  if (m.fel === 'pasi-ci') {
    const active = selectSteps({}, [], STEPS)
    return { cifra: m.ids.filter(id => {
      const steps = active.filter(step => step.id === id)
      return steps.length !== 1 || steps[0].informational || !steps[0].command
    }).length }
  }
  if (m.fel === 'git-config') {
    const valoare = git(['config', '--get', m.cheie]).stdout.trim()
    return valoare.replaceAll('\\', '/').replace(/\/$/, '').endsWith(m.bun) ? { repornita: true } : { cifra: 1 }
  }
  if (m.fel === 'json-lungime') {
    try {
      const entries = JSON.parse(readFileSync(path.join(repo, m.fisier), 'utf8'))[m.camp]
      return Array.isArray(entries) ? { cifra: entries.length } : { eroare: 'lista lipsește sau are format greșit' }
    } catch (cauza) { return { eroare: String(cauza.message).split('\n')[0] } }
  }
  const r = git(['grep', '-I', '-c', '-E', m.model, '--', ...m.cai])
  if (r.error || ![0, 1].includes(r.status)) return { eroare: r.error?.message ?? (r.stderr || 'git grep întrerupt').trim().split('\n')[0] }
  return { cifra: r.stdout.split('\n').filter(Boolean).reduce((n, l) => n + Number(l.slice(l.lastIndexOf(':') + 1)), 0) }
}

function main(argv) {
  const i = argv.indexOf('--azi')
  const azi = i >= 0 ? argv[i + 1] : new Date().toISOString().slice(0, 10)
  const protectii = citesteProtectii()
  const repornite = citesteRepornite()
  const forma = formaProtectiilor(protectii, azi, repornite)
  const j = argv.indexOf('--fata-de'), baza = j >= 0 ? argv[j + 1] : undefined
  if (baza && !/^0+$/u.test(baza)) {
    const r = spawnSync('git', ['show', `${baza}:scripts/disciplina/protectii-oprite.json`], { cwd: repo, encoding: 'utf8' })
    if (r.status !== 0) forma.push(`--fata-de ${baza}: inventarul protecțiilor oprite nu poate fi citit acolo`)
    else forma.push(...judecaIntinderi(protectii, JSON.parse(r.stdout).protectii))
  }
  if (forma.length) { for (const p of forma) console.error(`OPRIT: ${p}`); return 1 }
  const rezultate = protectii.map(p => ({ id: p.id, ce: p.ce, repornire: p.repornire, ...judeca(p, masoara(p.masura), azi) }))
  const faraLocale = argv.includes('--fara-locale')
  for (const p of repornite) rezultate.push({ id: p.id, ce: p.ce, repornita: true, ...judecaRepornita(p, masoara(p.masura), faraLocale) })
  if (argv.includes('--json')) console.log(JSON.stringify({ azi, rezultate }, null, 1))
  else {
    for (const r of rezultate) {
      if (r.oprire) console.error(`OPRIT: ${r.oprire}`)
      else if (r.nota) console.log(`NOTĂ: ${r.nota}`)
      else if (r.repornita) console.log(`${r.stare === 'sarita' ? 'NEVERIFICATĂ aici' : 'PORNITĂ'}: ${r.ce}`)
      else console.log(`OPRITĂ până la ${r.repornire}: ${r.ce}${r.cifra !== null && r.cifra > 1 ? ` (${r.cifra})` : ''}`)
    }
    console.log(`Protecții oprite: ${rezultate.filter(r => !r.repornita && r.stare !== 'repornita').length}; cu termenul trecut, crescute sau oprite din nou: ${rezultate.filter(r => r.oprire).length}.`)
  }
  return rezultate.some(r => r.oprire) ? 1 : 0
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2))
