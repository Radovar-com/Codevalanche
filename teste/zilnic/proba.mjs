// Proba zilnică: aplicația construită, pornită ca la om, cu modele false. Rulează înaintea fiecărui instalator.
//   node teste/zilnic/proba.mjs --exe <aplicația despachetată> --precedenta <aplicația versiunii dinainte> [--chitanta <fișier>]
//   --puncte voce,plus probează numai acele puncte și nu scrie chitanță.
// Chitanța spune commitul din care e făcută aplicația; scripts/release/daily-probe-gate.mjs o cere.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseArgs } from 'node:util'

import { getEnvironment } from '../../lib/config/environment.ts'
import { Aplicatie } from './aplicatie.mjs'
import { pornesteServerulCodex } from './codex-fals.mjs'
import { pornesteServiciulDeConturi } from './cont-fals.mjs'
import { Drum } from './drum.mjs'
import { Incarcare, PREA_INCARCAT_MS } from './incarcare.mjs'
import { scoateLegaturile } from './legaturi.mjs'
import { foldereleSistemului } from './programe.mjs'
import { puncteDeProbat } from './puncte.mjs'

const RADACINA = path.join(import.meta.dirname, '../..')
const PLATFORMA = process.platform
const { values: optiuni } = parseArgs({ options: { exe: { type: 'string' }, precedenta: { type: 'string' }, chitanta: { type: 'string' }, puncte: { type: 'string' } } })

function citesteAplicatia(exe, optiune) {
  if (!exe || !existsSync(exe)) throw new Error(`${optiune}: lipsește aplicația ${exe ?? ''}`)
  const { commit, version } = JSON.parse(readFileSync(path.join(path.dirname(exe), 'resources', 'build-info', 'creator-desktop-build-info.json'), 'utf8'))
  return { commit, versiune: version, sha256: createHash('sha256').update(readFileSync(exe)).digest('hex') }
}

const exe = path.resolve(optiuni.exe ?? ''), precedenta = path.resolve(optiuni.precedenta ?? '')
const aplicatie = citesteAplicatia(exe, '--exe'), dinainte = citesteAplicatia(precedenta, '--precedenta')
if (dinainte.commit === aplicatie.commit) throw new Error('--precedenta: e aceeași aplicație, deci actualizarea nu se poate proba')

const doar = optiuni.puncte?.split(',') ?? null
const puncte = puncteDeProbat(PLATFORMA).filter(punct => !doar || doar.includes(punct.id))
if (!puncte.length) throw new Error(`--puncte: niciunul cunoscut în ${optiuni.puncte}`)

foldereleSistemului(getEnvironment().Path ?? getEnvironment().PATH)

const inceput = new Date()
// Nu în /tmp: aplicația refuză acolo profilul pe Linux.
const parinte = PLATFORMA === 'win32' ? os.tmpdir() : path.join(os.homedir(), '.cache')
mkdirSync(parinte, { recursive: true })
const lucru = mkdtempSync(path.join(parinte, 'cv-zilnic-'))
// Fiecare rulare își are folderul ei: dovada unei căderi rare nu are voie să fie ștearsă de rularea următoare.
const dovezi = path.join(RADACINA, 'test-results', 'zilnic', `${aplicatie.commit.slice(0, 12)}-${PLATFORMA}-${inceput.toISOString().replace(/\D/gu, '').slice(0, 14)}`)
mkdirSync(dovezi, { recursive: true })

const codex = await pornesteServerulCodex(path.join(lucru, 'codex.jsonl'))
const cont = PLATFORMA === 'linux' ? await pornesteServiciulDeConturi(exe) : null
const incarcare = new Incarcare().porneste()
const deschise = new Set()
async function profilNou(nume, felul = {}) {
  const folder = path.join(lucru, nume)
  mkdirSync(folder)
  const una = new Aplicatie({ folder, codex, cont, ...felul })
  una.pregateste()
  deschise.add(una)
  return una
}
async function inchideTot() {
  incarcare.opreste()
  for (const una of deschise) await una.inchide().catch(() => {})
  deschise.clear()
  await codex.opreste()
  await cont?.opreste()
  // Un rest rămas pe disc nu schimbă ce a văzut proba.
  try { if (PLATFORMA === 'win32') scoateLegaturile(lucru); rmSync(lucru, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }) } catch (cauza) { console.log(`de șters de mână: ${lucru} (${cauza.code || cauza.message})`) }
}
for (const semnal of ['SIGINT', 'SIGTERM']) process.once(semnal, () => inchideTot().finally(() => process.exit(130)))

async function pastreaza(una, nume) {
  await una.pagina?.poza(path.join(dovezi, `${nume}.png`)).catch(() => {})
  for (const [de, catre] of [[una.jurnalApp, 'aplicatie.log'], [path.join(una.agent, 'jurnal.jsonl'), 'agent.jsonl']]) if (existsSync(de)) copyFileSync(de, path.join(dovezi, `${nume}-${catre}`))
}

const rezultate = []
try {
  const principala = await profilNou('zi'), d = new Drum(principala, codex)
  let pregatire = null, pregatireIncarcata = 0
  try {
    await principala.porneste(exe)
    await d.intraCaGuest()
    await d.opresteMascota()
    d.proiectul = await d.proiect('zilnic')
  } catch (cauza) { pregatire = `aplicația nu a ajuns gata de lucru: ${cauza.message}`; pregatireIncarcata = incarcare.iaMaximul(); await pastreaza(principala, 'pregatire') }
  let claude = false
  for (const punct of puncte) {
    const la = Date.now()
    // Viteza se măsoară singură, fără programul mărunt pornit alături; o rundă proastă o judecă ea.
    if (punct.id === 'viteza') incarcare.opreste()
    incarcare.iaMaximul()
    let ok = false, spus = pregatire, masurat, defect, nemasurat = false, incarcat = pregatireIncarcata
    if (!pregatire) try {
      if (punct.id !== 'codex' && !claude) { await d.conversatie(d.proiectul, 'Alege'); await d.alege('Haiku 4.5'); claude = true }
      spus = await punct.probeaza(d, { exe, precedenta, profilNou, pastreaza, noteaza: ce => { masurat = ce; writeFileSync(path.join(dovezi, `${punct.id}.json`), `${JSON.stringify(ce, null, 2)}\n`) } })
      ok = true
    } catch (cauza) { spus = cauza.message.split('\n')[0]; defect = cauza.defect; nemasurat = cauza.nemasurat === true; incarcat = punct.id === 'viteza' ? 0 : incarcare.iaMaximul(); await pastreaza(principala, punct.id) }
    // Tot un punct căzut, care oprește instalatorul; numai motivul e altul.
    const aglomerat = !ok && !defect && incarcat > PREA_INCARCAT_MS, neverificat = aglomerat || nemasurat
    if (aglomerat) spus = `calculatorul era prea încărcat (un program mărunt a pornit în ${(incarcat / 1000).toFixed(0)} s); reia proba. S-a văzut: ${spus}`
    rezultate.push({ id: punct.id, nume: punct.nume, ok, spus, ms: Date.now() - la, ...(masurat ? { masurat } : {}), ...(defect ? { defect } : {}), ...(neverificat ? { neverificat } : {}) })
    console.log(`${ok ? 'VERDE' : neverificat ? 'NEVERIFICAT' : 'ROȘU '} ${punct.nume}: ${spus}${defect ? ` [defect: ${defect}]` : ''}`)
  }
} finally {
  await inchideTot()
}

const ok = rezultate.length === puncte.length && rezultate.every(rezultat => rezultat.ok)
const secunde = Math.round((Date.now() - inceput) / 1000)
if (!doar) {
  // Proba e bună numai cu punctele din același commit cu aplicația.
  const git = (...argumente) => spawnSync('git', argumente, { cwd: RADACINA, encoding: 'utf8', windowsHide: true }).stdout.trim()
  const chitanta = path.resolve(optiuni.chitanta ?? `${dovezi}.json`)
  mkdirSync(path.dirname(chitanta), { recursive: true })
  writeFileSync(chitanta, `${JSON.stringify({
    schema: 'codevalanche.proba-zilnica@1', platforma: PLATFORMA, commit: aplicatie.commit, puncteDin: git('rev-parse', 'HEAD'), arboreCurat: git('status', '--porcelain') === '',
    aplicatie, dinainte, facut: inceput.toISOString(), secunde, ok, puncte: rezultate,
  }, null, 2)}\n`)
  console.log(`chitanța: ${chitanta}`)
}
console.log(`${ok ? 'VERDE' : rezultate.some(rezultat => !rezultat.ok && !rezultat.neverificat) ? 'ROȘU' : 'NEVERIFICAT'}: ${rezultate.filter(rezultat => rezultat.ok).length} din ${puncte.length} puncte, ${secunde} s${ok ? '' : `; dovezi în ${dovezi}`}`)
process.exit(ok ? 0 : 1)
