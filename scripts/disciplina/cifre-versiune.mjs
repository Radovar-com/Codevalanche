#!/usr/bin/env node
// Cifrele unei versiuni pe aplicația instalată: cât durează pornirea, câtă memorie ține, cât de mare e pachetul.
//
//   node scripts/disciplina/cifre-versiune.mjs <dosar cu profiluri de probă> [...] [--pachet <installer.exe>] [--versiune <text>] [--chitanta <fișier.json>]
//
// Citește doar jurnalele `main.log` lăsate de probe și mărimea installerului. Nu pornește nimic.
// Ia mediana pe toate pornirile găsite (o pornire lentă izolată nu judecă versiunea) și compară cu
// scripts/disciplina/praguri-versiune.json. O cifră peste prag oprește (ieșire 1). Fără nicio pornire
// găsită oprește și ea: nemăsurat nu înseamnă bun.
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const aici = path.dirname(fileURLToPath(import.meta.url))
const EVENIMENTE = { primaImagineMs: 'main.first-paint', paginaIncarcataMs: 'studio.did-finish-load', sesiuneRefacutaMs: 'session.restored' }

/** Cifrele pornirilor dintr-un jurnal; `versiune` păstrează doar pornirile acelei versiuni. */
export function porniri(text, versiune) {
  const gasite = []
  for (const bucata of text.split(/(?=^.*boot\.main\.start)/mu)) {
    if (!bucata.includes('boot.main.start')) continue
    if (versiune && !bucata.split('\n', 1)[0].includes(versiune)) continue
    const pornire = {}
    for (const [cheie, eveniment] of Object.entries(EVENIMENTE)) {
      const m = new RegExp(`"event":"${eveniment.replaceAll('.', '\\.')}"[^}]*"elapsedMs":([0-9.]+)`).exec(bucata)
      if (m) pornire[cheie] = Number(m[1])
    }
    const memorie = /"afterBootS":30,"privateMb":(\d+)/.exec(bucata)
    if (memorie) pornire.memorieLa30sMb = Number(memorie[1])
    gasite.push(pornire)
  }
  return gasite
}

export const mediana = valori => { const s = [...valori].sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : null }

/** Mediana fiecărei cifre și verdictul față de praguri. */
export function judeca(toate, praguri, pachetMb = null) {
  const cifre = { porniri: toate.length }
  for (const cheie of [...Object.keys(EVENIMENTE), 'memorieLa30sMb']) {
    const valori = toate.map(p => p[cheie]).filter(v => typeof v === 'number')
    cifre[cheie] = valori.length ? Math.round(mediana(valori)) : null
  }
  if (pachetMb !== null) cifre.pachetMb = Math.round(pachetMb)
  const probleme = []
  if (!toate.length) probleme.push('nicio pornire găsită în jurnale; nemăsurat nu înseamnă bun.')
  for (const [cheie, prag] of Object.entries(praguri)) {
    if (cifre[cheie] === undefined || cifre[cheie] === null) { if (cheie !== 'pachetMb' && toate.length) probleme.push(`${cheie}: nu apare în niciun jurnal.`); continue }
    if (cifre[cheie] > prag) probleme.push(`${cheie}: ${cifre[cheie]}, pragul e ${prag}.`)
  }
  return { ok: probleme.length === 0, cifre, probleme }
}

function jurnale(cale, adancime = 0) {
  const s = statSync(cale, { throwIfNoEntry: false })
  if (!s) return []
  if (s.isFile()) return path.basename(cale) === 'main.log' ? [cale] : []
  if (adancime > 6) return []
  return readdirSync(cale, { withFileTypes: true }).filter(e => !['webview2', 'acp-auto', 'acp-homes', 'node_modules'].includes(e.name)).flatMap(e => jurnale(path.join(cale, e.name), adancime + 1))
}

function main(argv) {
  const opt = name => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : undefined }
  const cuValoare = new Set(['--pachet', '--versiune', '--chitanta'])
  const cai = argv.filter((a, i) => !a.startsWith('--') && !cuValoare.has(argv[i - 1]))
  if (!cai.length) { console.error('Folosire: cifre-versiune.mjs <dosar cu profiluri de probă> [...] [--pachet <installer.exe>] [--versiune <text>] [--chitanta <fișier.json>]'); return 2 }
  const praguri = JSON.parse(readFileSync(path.join(aici, 'praguri-versiune.json'), 'utf8')).praguri
  const toate = cai.flatMap(c => jurnale(path.resolve(c))).flatMap(f => porniri(readFileSync(f, 'utf8'), opt('versiune')))
  const pachet = opt('pachet') ? statSync(opt('pachet')).size / 1e6 : null
  const rezultat = judeca(toate, praguri, pachet)
  for (const p of rezultat.probleme) console.error(`OPRIT: ${p}`)
  const c = rezultat.cifre
  console.log(`Cifrele versiunii: ${c.porniri} porniri; prima imagine ${c.primaImagineMs} ms, pagina încărcată ${c.paginaIncarcataMs} ms, sesiunea refăcută ${c.sesiuneRefacutaMs} ms, memorie la 30 s ${c.memorieLa30sMb} MB${c.pachetMb !== undefined ? `, pachet ${c.pachetMb} MB` : ''}.`)
  if (opt('chitanta')) {
    const fisier = path.resolve(opt('chitanta'))
    mkdirSync(path.dirname(fisier), { recursive: true })
    writeFileSync(fisier, JSON.stringify({ schema: 'codevalanche.cifre-versiune@1', facut: new Date().toISOString(), versiune: opt('versiune') ?? null, praguri, ...rezultat }, null, 1) + '\n')
  }
  return rezultat.ok ? 0 : 1
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2))
