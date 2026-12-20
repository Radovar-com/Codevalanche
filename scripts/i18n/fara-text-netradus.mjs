#!/usr/bin/env node
// Regula „fără text netradus” (Ș6, 28 nov 2026).
//
//   node scripts/i18n/fara-text-netradus.mjs            verifică; iese cu 1 la orice problemă
//   node scripts/i18n/fara-text-netradus.mjs --scrie    scoate de pe listă ce a dispărut (doar scade)
//
// Oprește patru feluri de text pe care omul l-ar vedea greșit în limba lui:
//   1. o cheie lipsă sau goală într-una din cele 17 limbi;
//   2. o cheie în plus, care nu există în engleză;
//   3. un loc de completat ({count}, {retry}...) pierdut, inventat sau stricat într-o traducere,
//      care ar apărea pe ecran ca acoladă sau ar lăsa cifra afară;
//   4. un text scris direct în ecran, în afara traducerilor.
// Un text direct trece doar dacă e de un fel care nu e cuvânt pentru om (TIPARE, cu motivul scris)
// sau dacă e pe lista `fara-text-netradus.lista.json`, tot cu motivul scris. Lista poate doar să
// scadă: `--scrie` scoate ce a dispărut și nu adaugă nimic.
import fs from 'node:fs'
import { mayOmitParameter } from '../localization/audit.mts'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const aici = path.dirname(fileURLToPath(import.meta.url))
export const FISIER_LISTA = path.join(aici, 'fara-text-netradus.lista.json')
const LOC = /\{([^{}]*)\}/g
const NUME_LOC = /^[a-zA-Z][a-zA-Z0-9_]*$/

function forme(mesaj) {
  if (typeof mesaj === 'string') return [mesaj]
  if (!mesaj || typeof mesaj !== 'object') return []
  return Object.values(mesaj).filter(forma => typeof forma === 'string')
}

/** Locurile de completat dintr-un mesaj: numele bune și acoladele stricate (un nume cu semne invizibile). */
export function locuri(mesaj) {
  const nume = new Set()
  const stricate = []
  for (const forma of forme(mesaj)) {
    for (const potrivire of forma.matchAll(LOC)) {
      const continut = potrivire[1]
      if (NUME_LOC.test(continut)) nume.add(continut)
      else if (NUME_LOC.test(continut.replace(/[\p{Cf}\s]/gu, ''))) stricate.push(potrivire[0])
    }
  }
  return { nume: [...nume].sort(), stricate }
}

function gol(mesaj) {
  const toate = forme(mesaj)
  return toate.length === 0 || toate.some(forma => !forma.trim())
}

const CATEGORII = new Set(['zero', 'one', 'two', 'few', 'many', 'other'])

function problemaForma(cheie, mesaj, plural, asteptate) {
  if (plural !== (typeof mesaj === 'object')) return 'tip diferit de cel din engleză'
  if (plural && (Array.isArray(mesaj) || !Object.hasOwn(mesaj, 'other'))) return 'lipsește forma other'
  for (const [categorie, text] of plural ? Object.entries(mesaj) : [['text', mesaj]]) {
    if (typeof text !== 'string' || (plural && !CATEGORII.has(categorie))) return 'formă invalidă: ' + categorie
    if (/[{}]/.test(text.replace(LOC, ''))) return 'acolade nepereche: ' + categorie
    if (!plural) continue
    for (const nume of asteptate) {
      if (mayOmitParameter(cheie, categorie, nume)) continue
      if (!text.includes('{' + nume + '}')) return 'lipsește {' + nume + '} în ' + categorie
    }
  }
}

function textDin(id) { return id.replace(/^ui:/, '').split(':').slice(1).join(':') }

/**
 * Feluri de text direct care nu sunt cuvinte pentru om, fiecare cu motivul scris.
 * Orice alt text direct se traduce, sau se trece pe listă de mână, cu motivul lui.
 */
export const TIPARE = [
  {
    nume: 'doar-dezvoltare',
    motiv: 'pagină internă de verificare (Vitrina, design tokens): în versiunea instalată răspunde „nu există” și nu ajunge la om',
    potriveste: id => /^ui:app\/(?:studio\/vitrina|vitrina|internal)\//u.test(id),
  },
  {
    nume: 'cod-intern',
    motiv: 'cod de eroare sau de stare pentru program (litere mici și „_”, fără spații); ecranul arată propoziția tradusă a codului',
    // Un cuvânt sau un cod ajuns ca atare în ecran nu mai este intern.
    // Marcajele scurte (v, x, px și simbolul LinkedIn) rămân nemodificate.
    potriveste: (id, afisate) => (!afisate?.has(id) || /^(?:v|x|px|in)$/u.test(textDin(id))) && /^[a-z][a-z0-9_]*(?:[:_][a-z0-9_{}…]*)*$/u.test(textDin(id)),
  },
]

export function motivDinTipar(id, afisate) { return TIPARE.find(tipar => tipar.potriveste(id, afisate)) ?? null }

/**
 * Verifică pachetele de limbă și textele directe.
 * bundles: [{ locale, messages }], cu „en” printre ele. texteDirecte: id-uri găsite azi.
 * permise: { id: motiv } de pe listă.
 */
export function verifica({ bundles, texteDirecte = [], afisate = new Set(), permise = {} }) {
  const en = bundles.find(b => b.locale === 'en')
  if (!en) throw new Error('lipsește pachetul en')
  const probleme = []
  const contracte = Object.entries(en.messages).map(([cheie, mesaj]) => ({
    cheie, plural: typeof mesaj === 'object', asteptate: locuri(mesaj).nume,
  }))
  for (const bundle of bundles) {
    for (const { cheie, plural, asteptate } of contracte) {
      const mesaj = bundle.messages[cheie]
      if (mesaj === undefined || gol(mesaj)) { probleme.push({ fel: 'lipsa', limba: bundle.locale, cheie }); continue }
      const al = locuri(mesaj)
      for (const stricat of al.stricate) probleme.push({ fel: 'loc-stricat', limba: bundle.locale, cheie, text: stricat })
      if (asteptate.join(',') !== al.nume.join(',')) {
        probleme.push({ fel: 'loc-diferit', limba: bundle.locale, cheie, asteptate, gasite: al.nume })
        continue
      }
      const eroare = problemaForma(cheie, mesaj, plural, asteptate)
      if (eroare) probleme.push({ fel: 'forma', limba: bundle.locale, cheie, eroare })
    }
    for (const cheie of Object.keys(bundle.messages)) {
      if (!Object.hasOwn(en.messages, cheie)) probleme.push({ fel: 'cheie-in-plus', limba: bundle.locale, cheie })
    }
  }
  const pe = { tipar: {}, permise: 0 }
  const azi = new Set(texteDirecte)
  for (const id of [...azi].sort()) {
    const tipar = motivDinTipar(id, afisate)
    if (tipar) { pe.tipar[tipar.nume] = (pe.tipar[tipar.nume] ?? 0) + 1; continue }
    if (Object.hasOwn(permise, id)) { pe.permise++; continue }
    probleme.push({ fel: 'text-direct-nou', id })
  }
  for (const [id, motiv] of Object.entries(permise)) {
    if (azi.has(id) && !String(motiv ?? '').trim()) probleme.push({ fel: 'fara-motiv', id })
  }
  const disparute = Object.keys(permise).filter(id => !azi.has(id) || motivDinTipar(id, afisate)).sort()
  return { probleme, disparute, pe }
}

export function descrie(problema) {
  const id = problema.id?.replace(/^ui:/, '')
  switch (problema.fel) {
    case 'apel': return problema.mesaj
    case 'forma': return `${problema.limba}/${problema.cheie}: ${problema.eroare}`
    case 'lipsa': return `${problema.limba}/${problema.cheie}: lipsește traducerea (sau e goală)`
    case 'loc-stricat': return `${problema.limba}/${problema.cheie}: locul de completat ${JSON.stringify(problema.text)} e stricat și ar apărea așa pe ecran`
    case 'loc-diferit': return `${problema.limba}/${problema.cheie}: locuri de completat [${problema.gasite}] în loc de [${problema.asteptate}] ca în engleză`
    case 'cheie-in-plus': return `${problema.limba}/${problema.cheie}: cheie care nu există în engleză`
    case 'text-direct-nou': return `text scris direct în ecran, netradus: ${id} (traduce-l în cele 17 limbi, sau trece-l pe listă cu motivul scris)`
    case 'fara-motiv': return `${id}: e pe listă fără motiv scris`
    default: return JSON.stringify(problema)
  }
}

async function citesteRepo(repo) {
  const { collectUiFindings } = await import(pathToFileURL(path.join(repo, 'scripts/localization/check.mts')).href)
  const constatari = collectUiFindings(repo)
  const texteDirecte = constatari.filter(f => f.kind === 'ui').map(f => f.id)
  const afisate = new Set(constatari.filter(f => f.rendered).map(f => f.id))
  const apeluri = constatari.filter(f => f.kind === 'ui-call')
  const { CODEVALANCHE_UI_LOCALE_TAGS: limbi } = await import(pathToFileURL(path.join(repo, 'lib/localization/codevalancheLocaleCatalog.ts')).href)
  const tulpini = { 'pt-BR': 'ptBR', 'zh-Hans': 'zhHans', 'zh-Hant': 'zhHant' }
  const bundles = []
  for (const limba of limbi) {
    const modul = await import(pathToFileURL(path.join(repo, `lib/localization/bundles/${tulpini[limba] ?? limba}.ts`)).href)
    const bundle = Object.values(modul).find(v => v && typeof v === 'object' && v.locale === limba)
    if (!bundle) throw new Error(`nu găsesc pachetul ${limba}`)
    bundles.push(bundle)
  }
  return { bundles, apeluri, afisate, texteDirecte: [...new Set(texteDirecte)] }
}

export function citesteLista(fisier = FISIER_LISTA) {
  if (!fs.existsSync(fisier)) return { despre: '', permise: {} }
  const document = JSON.parse(fs.readFileSync(fisier, 'utf8'))
  return { despre: document.despre ?? '', permise: document.permise ?? {} }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const repo = path.resolve(aici, '../..')
  const inceput = performance.now()
  const { bundles, apeluri, afisate, texteDirecte } = await citesteRepo(repo)
  const { despre, permise } = citesteLista()
  if (process.argv.includes('--scrie')) {
    const noua = Object.fromEntries(Object.entries(permise)
      .filter(([id]) => texteDirecte.includes(id) && !motivDinTipar(id, afisate))
      .sort(([a], [b]) => a.localeCompare(b)))
    fs.writeFileSync(FISIER_LISTA, JSON.stringify({ despre, permise: noua }, null, 1) + '\n')
    console.log(`Lista: ${Object.keys(noua).length} texte directe permise, fiecare cu motivul lui (era ${Object.keys(permise).length}).`)
    process.exit(0)
  }
  const { probleme, disparute, pe } = verifica({ bundles, texteDirecte, afisate, permise })
  for (const apel of apeluri) probleme.push({ fel: 'apel', mesaj: apel.message })
  for (const problema of probleme) console.error(`OPRIT ${descrie(problema)}`)
  if (disparute.length) console.log(`${disparute.length} texte de pe listă au dispărut între timp; rulează cu --scrie ca lista să scadă.`)
  const secunde = ((performance.now() - inceput) / 1000).toFixed(1)
  const tipare = Object.entries(pe.tipar).map(([nume, n]) => `${n} ${nume}`).join(', ')
  console.log(`Fără text netradus: ${bundles.length} limbi, ${Object.keys(bundles[0].messages).length} chei; texte directe: ${pe.permise} permise cu motiv, ${tipare}; ${probleme.length} probleme, ${secunde} s.`)
  process.exit(probleme.length ? 1 : 0)
}
