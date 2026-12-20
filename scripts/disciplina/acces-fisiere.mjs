#!/usr/bin/env node
// P23 (execuția 36): fiecare cale de acces la fișiere, fiecare CLI și fiecare mod de permisiune
// are o politică scrisă în config/file-access-policy.json, iar matricea de evadări le încearcă pe toate.
//
//   node scripts/disciplina/acces-fisiere.mjs [--lista]
//
// Roșu când:
//  - o funcție-gardian nouă din Rust (după nume: checked_/resolve_/validate_/verify_/ensure_/assert_
//    … inside/within/contained/relative/under/escape/discard) nu e în inventar, ca gardian sau ca „nu e gardian” cu motiv;
//  - un gardian din inventar nu mai există în fișierul lui;
//  - un gardian cu `matrice: true` lipsește din testul matricei sau matricea încearcă unul neinventariat;
//  - o variantă a lui NativeActorPlan (un CLI lansat de motor) nu are politică, sau un mod nu are politica ieșirii din rădăcină;
//  - modurile ZCode din inventar diferă de cele pe care le oferă motorul;
//  - ieșirile încă deschise (KNOWN_OPEN din matrice) diferă de `iesiriDeschise` din inventar sau n-au cerere către proprietar.
import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const repo = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..')
const POLITICI_IESIRE = new Set(['refuzata', 'cere-aprobare', 'autorizata-de-utilizator', 'granita-cli'])
const GARDIAN = /^\s*(?:pub(?:\([^)]*\))?\s+)?fn\s+((?:checked|resolve|validate|verify|ensure|assert)_[a-z0-9_]*(?:inside|within|contained|relative|under|escape|discard)[a-z0-9_]*|refuses_[a-z0-9_]*outside[a-z0-9_]*|checked_path|resolve_inside[a-z_]*)\s*[<(]/u

/** Funcțiile-gardian din Rustul de produs, ca „cale#funcție”. */
export function gasesteGardieni(radacina = repo) {
  const gasite = []
  const umbla = (dosar) => {
    for (const nume of readdirSync(dosar)) {
      if (['target', 'node_modules', 'tests', '.git', 'examples', 'benches'].includes(nume)) continue
      const cale = path.join(dosar, nume)
      if (statSync(cale).isDirectory()) umbla(cale)
      else if (nume.endsWith('.rs') && !/(?:^|_)tests?\.rs$/u.test(nume)) {
        const relativ = path.relative(radacina, cale).split(path.sep).join('/')
        const randuri = readFileSync(cale, 'utf8').split('\n')
        let inTeste = false
        for (const [i, rand] of randuri.entries()) {
          // Un modul de teste de nivel superior (`#[cfg(test)] mod x { … }`) nu e produs.
          if (inTeste) { if (/^\}\s*$/u.test(rand)) inTeste = false; continue }
          if (/^#\[cfg\(test\)\]\s*$/u.test(rand) && /^mod [^;]*\{\s*$/u.test(randuri[i + 1] ?? '')) { inTeste = true; continue }
          const potrivire = rand.match(GARDIAN)
          if (potrivire) gasite.push(`${relativ}#${potrivire[1]}`)
        }
      }
    }
  }
  umbla(path.join(radacina, 'desktop'))
  return [...new Set(gasite)].sort()
}

/** „cale#funcție” există când fișierul o definește (și metodele, pe care scanarea după nume nu le prinde). */
function existaFunctiaInRepo(loc) {
  const [cale, functie] = loc.split('#')
  try { return new RegExp(`\\bfn\\s+${functie}\\s*[<(]`, 'u').test(readFileSync(path.join(repo, cale), 'utf8')) } catch { return false }
}

export function verifica({ inventar, gardieni, matrice, deschiseInMatrice, variantePlan, moduriZcode, existaFunctia = existaFunctiaInRepo }) {
  const erori = []
  const declarate = new Map()
  for (const g of inventar.gardieni) {
    for (const loc of g.locuri) declarate.set(loc, g.id)
    if (!g.politica || !g.radacina || !g.operatii?.length) erori.push(`gardianul ${g.id} nu are politică, rădăcină sau operații`)
    if (g.matrice && !matrice.includes(g.id)) erori.push(`gardianul ${g.id} lipsește din matricea de evadări`)
    const deschise = (deschiseInMatrice ?? []).filter(([id]) => id === g.id).map(([, fel]) => fel).sort()
    if (JSON.stringify(deschise) !== JSON.stringify([...(g.iesiriDeschise ?? [])].sort())) erori.push(`gardianul ${g.id}: ieșirile deschise din inventar (${g.iesiriDeschise ?? []}) diferă de KNOWN_OPEN din matrice (${deschise})`)
    if (g.iesiriDeschise?.length && !g.cerere) erori.push(`gardianul ${g.id} are ieșiri deschise fără cererea către proprietar`)
  }
  for (const loc of Object.keys(inventar.nuSuntGardieni)) declarate.set(loc, null)
  for (const [loc, motiv] of Object.entries(inventar.nuSuntGardieni)) if (!motiv) erori.push(`${loc}: lipsește motivul pentru care nu e gardian`)
  for (const gasit of gardieni) if (!declarate.has(gasit)) erori.push(`funcție-gardian neinventariată: ${gasit} (adaug-o în config/file-access-policy.json și în matrice)`)
  for (const loc of declarate.keys()) if (!gardieni.includes(loc) && !existaFunctia(loc)) erori.push(`inventarul numește ${loc}, care nu mai există`)
  const ids = new Set(inventar.gardieni.map(g => g.id))
  for (const id of matrice) if (!ids.has(id)) erori.push(`matricea încearcă ${id}, care nu e în inventar`)
  const cliuri = new Map(inventar.cliuri.map(c => [c.plan, c]))
  for (const varianta of variantePlan) if (!cliuri.has(varianta)) erori.push(`CLI fără politică: NativeActorPlan::${varianta}`)
  for (const c of inventar.cliuri) {
    if (!variantePlan.includes(c.plan)) erori.push(`inventarul numește NativeActorPlan::${c.plan}, care nu mai există`)
    if (!c.moduri?.length) erori.push(`${c.plan}: niciun mod de permisiune inventariat`)
    for (const m of c.moduri ?? []) {
      if (!POLITICI_IESIRE.has(m.iesireDinRadacina)) erori.push(`${c.plan}/${m.mod}: politica ieșirii din rădăcină lipsește sau e necunoscută`)
      if (!m.cineAplica) erori.push(`${c.plan}/${m.mod}: nu spune cine aplică granița`)
    }
  }
  const zcode = cliuri.get('ZCode')?.moduri.map(m => m.mod) ?? []
  if (JSON.stringify(zcode) !== JSON.stringify(moduriZcode)) erori.push(`modurile ZCode din inventar (${zcode}) diferă de cele oferite de motor (${moduriZcode})`)
  return erori
}

function citesteSursele() {
  const inventar = JSON.parse(readFileSync(path.join(repo, 'config/file-access-policy.json'), 'utf8'))
  const testMatrice = readFileSync(path.join(repo, 'desktop/native/rust/codevalanche-projects/tests/path_escape_matrix.rs'), 'utf8')
  const matrice = [...testMatrice.matchAll(/Guard \{ id: "([^"]+)"/gu)].map(m => m[1])
  const deschiseInMatrice = [...(testMatrice.match(/const KNOWN_OPEN[^=]*=\s*&\[([\s\S]*?)\];/u)?.[1] ?? '').matchAll(/\("([^"]+)",\s*"([^"]+)"\)/gu)].map(m => [m[1], m[2]])
  const owners = readFileSync(path.join(repo, 'desktop/native/rust/codevalanche-agent-runtime/src/runtime/owners.rs'), 'utf8')
  const corp = owners.match(/pub enum NativeActorPlan \{([^}]*)\}/u)?.[1] ?? ''
  const variantePlan = [...corp.matchAll(/^\s*([A-Z][A-Za-z]*)\(/gmu)].map(m => m[1])
  const permisiuni = readFileSync(path.join(repo, 'desktop/native/rust/codevalanche-agent-runtime/src/http/metadata/permissions.rs'), 'utf8')
  const moduriZcode = JSON.parse((permisiuni.match(/if selected == "zcode" \{[\s\S]*?(\[[^\]]*\])/u)?.[1] ?? '[]'))
  return { inventar, gardieni: gasesteGardieni(), matrice, deschiseInMatrice, variantePlan, moduriZcode }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const surse = citesteSursele()
  if (process.argv.includes('--lista')) { console.log(surse.gardieni.join('\n')); process.exit(0) }
  const erori = verifica(surse)
  if (erori.length) {
    console.error(`acces-fisiere: ${erori.length} probleme\n- ${erori.join('\n- ')}`)
    process.exit(1)
  }
  console.log(`acces-fisiere: ${surse.inventar.gardieni.length} gardieni (${surse.matrice.length} în matrice), ${surse.inventar.cliuri.length} CLI-uri, ${surse.inventar.cliuri.reduce((n, c) => n + c.moduri.length, 0)} moduri, toate cu politică.`)
}
