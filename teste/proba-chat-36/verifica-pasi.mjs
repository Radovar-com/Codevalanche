// COR-T (execuția 36, 5 dec 2026) · Verdictul probei Coordonator, calculat DOAR din pasi.jsonl de pe disc.
// Folosit de două ori, independent: la finalul testului Playwright (care pică dacă verdictul e roșu) și de
// Proba-Coordonator.ps1 după ce Playwright a ieșit (care întoarce cod nenul dacă verdictul e roșu).
//
// Verde cere, în ACEEAȘI rulare (același câmp `rulare` pe toate liniile):
//   - fiecare pas obligatoriu înscris EXACT o dată, cu ok === true (boolean, nu "true"), fără `eroare`, fără `stare`;
//   - pregătirea (`pornire`) înscrisă cu ok === true;
//   - filmarea (`video`) înscrisă cu ok === true;
//   - nicio injecție controlată (`injectie`) declarată în rulare.
// Orice altceva e roșu: pas fals, excepție, timp expirat, pas neexecutat, pas lipsă, pas dublu, linie stricată.
//
//   node verifica-pasi.mjs <pasi.jsonl> [--obligatorii=a,b,c]   -> verdictul JSON; cod 0 verde, 1 roșu, 2 fișier lipsă/ilizibil
//   (fără --obligatorii: cei nouă pași ai probei Coordonator; scenariile 1.1.78.6 își dau lista lor)
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

export const PASI_OBLIGATORII = Object.freeze(['misiune', 'stop-export', 'raport-terminat', 'revenire', 'dock', 'decizii-2-1-0', 'rezultat', 'dovada', 'reopen'])

/** @param {string} text conținutul lui pasi.jsonl */
export function verdictPasi(text, obligatorii = PASI_OBLIGATORII) {
  const motive = []
  const linii = []
  for (const [i, brut] of String(text ?? '').split(/\r?\n/u).entries()) {
    if (!brut.trim()) continue
    try {
      const l = JSON.parse(brut)
      if (!l || typeof l !== 'object' || typeof l.pas !== 'string') { motive.push(`linia ${i + 1}: fără câmpul „pas”`); continue }
      linii.push(l)
    } catch { motive.push(`linia ${i + 1}: JSON stricat`) }
  }
  if (!linii.length) motive.push('pasi.jsonl e gol')
  const rulari = [...new Set(linii.map(l => l.rulare ?? '<fără rulare>'))]
  if (rulari.length !== 1 || rulari[0] === '<fără rulare>') motive.push(`liniile nu sunt dintr-o singură rulare identificată (${rulari.join(', ') || 'niciuna'})`)
  const injectii = linii.filter(l => l.injectie).map(l => String(l.injectie))
  if (injectii.length) motive.push(`rulare cu injecție controlată (${[...new Set(injectii)].join(', ')})`)

  const verde = (l) => l.ok === true && l.eroare === undefined && l.stare === undefined
  const rezumat = {}
  const cere = (pas, eticheta) => {
    const ale = linii.filter(l => l.pas === pas)
    if (ale.length === 0) { rezumat[pas] = 'LIPSĂ'; motive.push(`${eticheta} „${pas}” lipsește din jurnal`); return }
    if (ale.length > 1) { rezumat[pas] = `DUBLU×${ale.length}`; motive.push(`${eticheta} „${pas}” apare de ${ale.length} ori`); return }
    const l = ale[0]
    if (verde(l)) { rezumat[pas] = 'ok'; return }
    const stare = l.stare ?? (l.eroare !== undefined ? 'eroare' : 'fals')
    rezumat[pas] = stare
    motive.push(`${eticheta} „${pas}”: ${stare}${l.eroare ? ` (${String(l.eroare).slice(0, 160)})` : l.motiv ? ` (${String(l.motiv).slice(0, 160)})` : l.cauza ? ` (cauza: ${String(l.cauza).slice(0, 160)})` : ''}`)
  }
  cere('pornire', 'pregătirea')
  for (const pas of obligatorii) cere(pas, 'pasul obligatoriu')
  cere('video', 'filmarea')

  const primaCauza = linii.find(l => l.pas !== 'video' && l.pas !== 'verdict' && !verde(l) && l.stare !== 'neexecutat')
  return {
    ok: motive.length === 0,
    rulare: rulari.length === 1 ? rulari[0] : null,
    obligatoriiVerzi: obligatorii.filter(p => rezumat[p] === 'ok').length,
    obligatoriiTotal: obligatorii.length,
    pasi: rezumat,
    primaCauza: primaCauza ? { pas: primaCauza.pas, eroare: primaCauza.eroare ?? primaCauza.motiv ?? null } : (motive[0] ? { pas: null, eroare: motive[0] } : null),
    motive,
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const fis = process.argv[2]
  let text
  try { text = readFileSync(fis, 'utf8') } catch (c) {
    console.log(JSON.stringify({ ok: false, motive: [`nu pot citi ${fis}: ${c instanceof Error ? c.message : c}`] }))
    process.exit(2)
  }
  const lista = process.argv.find(a => a.startsWith('--obligatorii='))?.slice('--obligatorii='.length).split(',').map(x => x.trim()).filter(Boolean)
  const v = verdictPasi(text, lista?.length ? lista : PASI_OBLIGATORII)
  console.log(JSON.stringify(v))
  process.exit(v.ok ? 0 : 1)
}
