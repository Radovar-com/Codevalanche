#!/usr/bin/env node
// Proba de sabotaj: tăiem intenționat câte un fir și vedem dacă sună vreo alarmă.
//
//   node scripts/disciplina/sabotaj.mjs [--fel node|cargo] [--doar <id>] [--raport <fișier.json>]
//
// De ce există: în noiembrie 2026 actualizarea a fost stricată trei versiuni la rând cu toate testele
// verzi. Testele verificau o dublură, nu firul adevărat. Singurul fel de a ști dacă un gard vede e să
// strici lucrul pe care îl păzește și să te uiți dacă se înroșește.
//
// Ce face, pentru fiecare fir din scripts/disciplina/sabotaj.json:
//   1. rulează comanda pe codul NEATINS; trebuie să iasă verde. Dacă e roșie de la început, firul e
//      „invalid”: o comandă care pică oricum ar „suna” la orice tăietură și nu dovedește nimic;
//   2. schimbă un singur loc dintr-un singur fișier (textul căutat trebuie să apară exact o dată);
//   3. rulează din nou comanda, care acum ar trebui să prindă stricăciunea;
//   4. pune fișierul la loc, octet cu octet, orice s-ar întâmpla;
//   5. notează: a sunat (comanda a ieșit cu eroare) sau NU a sunat (a rămas verde).
// La sfârșit spune cifra: „din N fire tăiate, M au sunat”. Iese cu 1 dacă vreun fir nu a sunat, dacă
// un fir nu a mai putut fi tăiat (lista a rămas în urmă față de cod) sau dacă o comandă era roșie
// înainte de tăietură.
//
// Rulează DOAR într-o copie de lucru curată, a lui: strică fișiere cât timp lucrează. Refuză să
// pornească dacă fișierul pe care urmează să-l strice are deja modificări.
import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const aici = path.dirname(fileURLToPath(import.meta.url))

export function citesteFire(file = path.join(aici, 'sabotaj.json')) {
  return JSON.parse(readFileSync(file, 'utf8')).fire
}

/** Greșeli de formă ale listei, fără să atingă nimic. */
export function formaFirelor(fire) {
  const probleme = [], vazute = new Set()
  for (const fir of fire) {
    if (!/^[a-z0-9-]+$/.test(fir.id ?? '')) probleme.push(`id nepotrivit: ${fir.id}`)
    if (vazute.has(fir.id)) probleme.push(`id repetat: ${fir.id}`)
    vazute.add(fir.id)
    for (const camp of ['ce', 'defect', 'fisier', 'cauta', 'comanda']) if (!fir[camp] || (Array.isArray(fir[camp]) && !fir[camp].length)) probleme.push(`${fir.id}: lipsește „${camp}”`)
    if (typeof fir.pune !== 'string') probleme.push(`${fir.id}: lipsește „pune”`)
    if (fir.cauta === fir.pune) probleme.push(`${fir.id}: nu schimbă nimic`)
    if (!['node', 'cargo'].includes(fir.fel)) probleme.push(`${fir.id}: fel necunoscut „${fir.fel}”`)
  }
  return probleme
}

/**
 * Taie un fir și spune ce s-a întâmplat. `ruleaza(comanda, faza)` întoarce codul de ieșire sau null dacă nu s-a încheiat normal; `faza` e
 * 'baza' (cod neatins) sau 'taiat'. Fișierul e pus la loc întotdeauna.
 */
export function taie(fir, repo, ruleaza) {
  const cale = path.join(repo, fir.fisier)
  let original
  try { original = readFileSync(cale, 'utf8') } catch { return { id: fir.id, stare: 'netaiat', de_ce: `fișierul ${fir.fisier} nu există` } }
  const aparitii = original.split(fir.cauta).length - 1
  if (aparitii !== 1) return { id: fir.id, stare: 'netaiat', de_ce: `textul căutat apare de ${aparitii} ori în ${fir.fisier}, nu o dată` }
  const baza = ruleaza(fir.comanda, 'baza')
  if (baza === null) return { id: fir.id, stare: 'invalid', iesireBaza: baza, de_ce: 'comanda de bază nu s-a încheiat normal' }
  if (baza !== 0) return { id: fir.id, stare: 'invalid', iesireBaza: baza, de_ce: 'comanda e roșie și pe codul neatins' }
  try {
    writeFileSync(cale, original.replace(fir.cauta, () => fir.pune))
    const iesire = ruleaza(fir.comanda, 'taiat')
    if (iesire === null) return { id: fir.id, stare: 'invalid', iesire, de_ce: 'comanda nu s-a încheiat normal după tăiere' }
    return iesire === 0 ? { id: fir.id, stare: 'nu-a-sunat', iesire } : { id: fir.id, stare: 'a-sunat', iesire }
  } finally {
    writeFileSync(cale, original)
  }
}

/** Scrie raportul; dosarul lui se face dacă lipsește (prima rulare într-o copie de lucru nouă). */
export function scrieRaport(fisier, raport) {
  mkdirSync(path.dirname(fisier), { recursive: true })
  writeFileSync(fisier, JSON.stringify(raport, null, 1) + '\n')
}

export function cifra(rezultate) {
  const cate = stare => rezultate.filter(r => r.stare === stare).length
  const cu = stare => rezultate.filter(r => r.stare === stare).map(r => r.id)
  return { taiate: cate('a-sunat') + cate('nu-a-sunat'), auSunat: cate('a-sunat'), nuAuSunat: cu('nu-a-sunat'), netaiate: cu('netaiat'), invalide: cu('invalid') }
}

function main(argv) {
  const opt = name => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : undefined }
  const repo = path.join(aici, '../..')
  const toate = citesteFire()
  const probleme = formaFirelor(toate)
  if (probleme.length) { for (const p of probleme) console.error(`OPRIT: ${p}`); return 1 }
  const fire = toate.filter(f => (!opt('fel') || f.fel === opt('fel')) && (!opt('doar') || f.id === opt('doar')))
  if (!fire.length) {
    console.error('OPRIT: selecția nu conține niciun fir.')
    return 1
  }
  const rezultate = []
  // Două fire pot avea aceeași comandă; pe codul neatins o rulăm o singură dată.
  const bazaVazuta = new Map()
  const ruleaza = fir => (comanda, faza) => {
    const cheie = JSON.stringify(comanda)
    if (faza === 'baza' && bazaVazuta.has(cheie)) return bazaVazuta.get(cheie)
    const executabil = comanda[0] === 'node' ? process.execPath : comanda[0]
    const executie = spawnSync(executabil, comanda.slice(1), {
      cwd: repo, stdio: 'ignore', windowsHide: true, timeout: (fir.minute ?? 20) * 60_000,
    })
    const iesire = executie.error || executie.signal ? null : executie.status
    if (faza === 'baza') bazaVazuta.set(cheie, iesire)
    return iesire
  }
  for (const fir of fire) {
    const murdar = spawnSync('git', ['status', '--porcelain', '--', fir.fisier], { cwd: repo, encoding: 'utf8' }).stdout.trim()
    if (murdar) { rezultate.push({ id: fir.id, stare: 'netaiat', de_ce: `${fir.fisier} are modificări nesalvate` }); console.log(`NETĂIAT   ${fir.id}: ${fir.fisier} are modificări nesalvate`); continue }
    const r = taie(fir, repo, ruleaza(fir))
    rezultate.push({ ...r, ce: fir.ce, defect: fir.defect })
    console.log(`${r.stare === 'a-sunat' ? 'A SUNAT  ' : r.stare === 'nu-a-sunat' ? 'NU A SUNAT' : r.stare === 'invalid' ? 'INVALID  ' : 'NETĂIAT  '} ${fir.id}: ${fir.ce}${r.de_ce ? ` (${r.de_ce})` : ''}`)
  }
  const c = cifra(rezultate)
  if (opt('raport')) scrieRaport(path.resolve(opt('raport')), { schema: 'codevalanche.sabotaj@1', facut: new Date().toISOString(), commit: spawnSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).stdout.trim(), ...c, fire: rezultate })
  console.log(`Sabotaj: din ${c.taiate} fire tăiate, ${c.auSunat} au sunat.${c.nuAuSunat.length ? ` Nu au sunat: ${c.nuAuSunat.join(', ')}.` : ''}${c.netaiate.length ? ` Netăiate: ${c.netaiate.join(', ')}.` : ''}${c.invalide.length ? ` Invalide (comanda era roșie înainte de tăietură): ${c.invalide.join(', ')}.` : ''}`)
  return c.nuAuSunat.length || c.netaiate.length || c.invalide.length ? 1 : 0
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2))
