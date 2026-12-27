#!/usr/bin/env node
// Propoziții în engleză scrise direct în codul Rust de producție.
//
//   node scripts/disciplina/texte-rust.mjs [--rev <commit>] [--scrie-lista] [--json]
//
// Poarta și auditul de limbi folosesc același inventar. Un text pus direct într-un răspuns
// din Rust poate ajunge pe ecran doar în engleză, iar regula produsului e: în toate limbile aplicației.
// Regula de aici: Rust întoarce un COD, iar textul se scrie în fișierele de limbi. Ce există deja
// rămâne pe listă (scripts/disciplina/texte-rust-lista.json) și poate doar să scadă; o propoziție
// NOUĂ oprește verificarea (ieșire 1).
//
// Nu judecă dacă o propoziție chiar ajunge pe ecran: asta se stabilește când se arde lista.
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { numara, pornireDinNouPermisa, verificaIstoriculListei } from './gard-nou.mjs'

const aici = path.dirname(fileURLToPath(import.meta.url))
export const FISIER_LISTA = path.join(aici, 'texte-rust-lista.json')
const REPO_LISTA = path.resolve(aici, '../..')
const CALE_LISTA = 'scripts/disciplina/texte-rust-lista.json'
// Ultima recalibrare aprobată a inventarului, după mutările istorice între fișiere.
const LISTA_INITIALA = 'd79675bf89bd3d398dbaf2fe86ffb799ee71f886'

// Un literal care arată a propoziție: începe cu majusculă, are cel puțin trei spații.
const PROPOZITIE = /"((?:[^"\\]|\\.)*)"/g
const ARATA_A_PROPOZITIE = /^[A-Z][A-Za-z0-9'’,;:()\-/ ]*(?: [A-Za-z0-9'’,;:()\-/]+){3,}[.!?…]?$/
// Rânduri care nu ajung la om: jurnale, panici, aserțiuni, documentație, teste.
// Jurnalul shell-ului (`crate::logging::info(…)`) e tot un jurnal: nu ajunge pe ecran.
const NU_AJUNGE = /^\s*(?:\/\/|\*|#\[|#!\[)|\b(?:log|tracing)::|\blogging::(?:trace|debug|info|warn|error)\s*\(|\b(?:trace|debug|info|warn|error|panic|todo|unimplemented|unreachable|assert|assert_eq|assert_ne|debug_assert|debug_assert_eq|eprintln|println|print|eprint|write|writeln|compile_error)!\s*\(|\.expect\(|\.expect_err\(|\bexpect\s*=|\breason\s*=/
// O propoziție care se adresează cuiva: îi spune „you”, îi cere ceva („Sign in…”, „Choose…”) sau îl trimite în Settings.
// ATENȚIE: „cineva” e omul SAU agentul. Instrucțiunile pentru agent rămân în engleză cu bună știință; forma textului nu le
// poate deosebi. Citite de mână pe 26 nov 2026: din 105, cam 38 sunt pentru om, cam 25 pentru agent, restul refuzuri.
// Restul listei sunt refuzuri de protocol („Invalid … request”), pe care omul le vede cel mult ca detaliu când ceva se strică.
const PENTRU_OM = /\b(?:you|your|yours)\b|^(?:Sign in|Sign out|Try|Choose|Check|Open|Restart|Reconnect|Start|Stop|Wait|Pick|Select|Install|Update|Allow|Enable|Turn|Use|Add|Remove|Close|Run|Ask|Retry|Connect)\b|\b(?:Settings|try again|please)\b/i
// Tabele care țin deja toate cele 17 limbi în Rust (paginile arătate înainte să existe fereastra).
const TABEL_TRADUS = /(?:^|\/)(?:fatal_page|stopped_page)\.rs$/
export const pentruOm = text => PENTRU_OM.test(text)

/** Împărțirea listei: câte propoziții se adresează cuiva (om sau agent), câte sunt refuzuri de protocol, câte stau în tabele deja traduse. */
export function imparte(lista) {
  const parti = { pentruOm: 0, protocol: 0, tabeleTraduse: 0, fisierePentruOm: 0 }
  for (const [cale, texte] of Object.entries(lista)) {
    if (TABEL_TRADUS.test(cale)) { parti.tabeleTraduse += texte.length; continue }
    const om = texte.filter(pentruOm).length
    parti.pentruOm += om; parti.protocol += texte.length - om
    if (om) parti.fisierePentruOm++
  }
  return parti
}
const FISIER_DE_TEST = /(?:^|\/)(?:tests?|benches|examples|fixtures?)\/|_tests\/|_tests?\.rs$|(?:^|\/)tests?\.rs$|^tests\/|^teste\//

const INCEPE_TEST = /^\s*#\[cfg\((?:all\()?test\b/
// Pentru numărat acolade: fără șiruri, caractere și comentarii de rând.
const faraLiterali = rand => rand.replace(/"(?:[^"\\]|\\.)*"/g, '""').replace(/'(?:[^'\\]|\\.)'/g, "''").replace(/\/\/.*$/, '')

/**
 * Rândurile unui fișier Rust, cu fiecare bloc de test golit (numerele rândurilor rămân). Un bloc de test e ce urmează
 * după `#[cfg(test)]`: un modul sau o funcție până la acolada care îl închide, ori o singură linie terminată cu `;`.
 * Până pe 28 nov 2026 numărătoarea se oprea la primul bloc de test, deci nu vedea nimic din ce era scris după el.
 */
export function randuriFaraTeste(text) {
  const randuri = text.split(/\r?\n/)
  for (let i = 0; i < randuri.length; i++) {
    if (!INCEPE_TEST.test(randuri[i])) continue
    let adanc = 0, deschis = false, capat = randuri.length - 1
    cauta: for (let j = i; j < randuri.length; j++) {
      const rand = faraLiterali(j === i ? randuri[j].replace(/^\s*#\[[^\]]*\]/, '') : randuri[j])
      for (const semn of rand) {
        if (semn === '{') { adanc++; deschis = true }
        else if (semn === '}') adanc--
        else if (semn === ';' && !deschis) { capat = j; break cauta }
        if (deschis && adanc <= 0) { capat = j; break cauta }
      }
    }
    for (let j = i; j <= capat; j++) randuri[j] = ''
    i = capat
  }
  return randuri
}

/** Propozițiile dintr-un fișier Rust, cu rândul lor. Blocurile de test sunt sărite; ce e scris după ele se numără. */
export function propozitii(text) {
  const gasite = []
  const randuri = randuriFaraTeste(text)
  for (let i = 0; i < randuri.length; i++) {
    const rand = randuri[i]
    if (NU_AJUNGE.test(rand)) continue
    for (const m of rand.matchAll(PROPOZITIE)) {
      const literal = m[1]
      if (ARATA_A_PROPOZITIE.test(literal)) gasite.push({ rand: i + 1, text: literal })
    }
  }
  return gasite
}

/** Numără propozițiile pe fișier; lista ține doar textul, nu rândul, ca să nu se strice la fiecare mutare. */
export function inventar(fisiere) {
  const lista = {}
  for (const [cale, text] of fisiere) {
    if (!cale.endsWith('.rs') || FISIER_DE_TEST.test(cale)) continue
    const texte = propozitii(text).map(p => p.text).sort()
    if (texte.length) lista[cale] = texte
  }
  return lista
}

/** Ce e nou față de listă (oprește) și ce a dispărut (lista se poate scurta). */
export function compara(acum, lista) {
  const noi = [], disparute = []
  for (const [cale, texte] of Object.entries(acum)) {
    const vechi = [...(lista[cale] ?? [])]
    for (const text of texte) {
      const i = vechi.indexOf(text)
      if (i >= 0) vechi.splice(i, 1)
      else noi.push({ cale, text })
    }
    for (const text of vechi) disparute.push({ cale, text })
  }
  for (const [cale, texte] of Object.entries(lista)) if (!(cale in acum)) for (const text of texte) disparute.push({ cale, text })
  return { noi, disparute }
}

function citeste(repo, rev) {
  const git = (argv, opts = {}) => execFileSync('git', argv, { cwd: repo, maxBuffer: 1 << 30, ...opts })
  const cai = (rev ? git(['ls-tree', '-r', '--name-only', '-z', rev, '--', 'desktop']) : git(['ls-files', '-z', '--', 'desktop'])).toString('utf8').split('\0').filter(c => c.endsWith('.rs') && !FISIER_DE_TEST.test(c))
  if (!rev) return cai.filter(c => existsSync(path.join(repo, c))).map(c => [c, readFileSync(path.join(repo, c), 'utf8')])
  // Un singur proces git pentru toate fișierele.
  const out = git(['cat-file', '--batch'], { input: cai.map(c => `${rev}:${c}`).join('\n') + '\n' })
  const fisiere = []
  let pos = 0
  for (const cale of cai) {
    const capat = out.indexOf(10, pos)
    const marime = Number(out.subarray(pos, capat).toString('latin1').split(' ')[2])
    fisiere.push([cale, out.subarray(capat + 1, capat + 1 + marime).toString('utf8')])
    pos = capat + 1 + marime + 1
  }
  return fisiere
}

function listaCurenta() {
  return existsSync(FISIER_LISTA) ? JSON.parse(readFileSync(FISIER_LISTA, 'utf8')).fisiere : {}
}

function limiteTexte(fisiere) {
  return numara(Object.entries(fisiere).flatMap(([cale, texte]) => texte.map(text => JSON.stringify([cale, text]))))
}

export function propozitiiNoiRust(repo) {
  return compara(inventar(citeste(repo)), listaCurenta()).noi
}

function main(argv) {
  const opt = name => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : undefined }
  const repo = path.resolve(opt('repo') ?? process.cwd())
  const lista = listaCurenta()
  verificaIstoriculListei({
    repo: REPO_LISTA, cale: CALE_LISTA, lista: limiteTexte(lista),
    initiala: LISTA_INITIALA, limite: document => limiteTexte(document.fisiere),
  })
  const acum = inventar(citeste(repo, opt('rev')))
  const total = Object.values(acum).reduce((n, t) => n + t.length, 0)
  const { noi, disparute } = compara(acum, lista)
  if (argv.includes('--scrie-lista') && (!noi.length || (argv.includes('--porneste-din-nou') && pornireDinNouPermisa(REPO_LISTA, 'texte-rust')))) {
    writeFileSync(FISIER_LISTA, JSON.stringify({ despre: 'Propoziții în engleză din Rust de producție, moștenite. Lista poate doar să scadă.', fisiere: acum }, null, 1) + '\n')
    console.log(`Listă scrisă: ${total} propoziții în ${Object.keys(acum).length} fișiere.`)
    return 0
  }
  if (argv.includes('--json')) console.log(JSON.stringify({ total, fisiere: Object.keys(acum).length, parti: imparte(acum), noi, disparute }, null, 1))
  else {
    for (const n of noi) console.error(`OPRIT: propoziție nouă în Rust, ${n.cale}: „${n.text}”. Întoarceți un cod și scrieți textul în fișierele de limbi.`)
    if (disparute.length) console.log(`NOTĂ: ${disparute.length} propoziții de pe listă nu mai există; scurtați lista cu --scrie-lista.`)
    const parti = imparte(acum)
    console.log(`Texte Rust: ${total} propoziții în ${Object.keys(acum).length} fișiere; ${noi.length} noi. Se adresează cuiva (om sau agent): ${parti.pentruOm} în ${parti.fisierePentruOm} fișiere; refuzuri de protocol: ${parti.protocol}; în tabele deja traduse: ${parti.tabeleTraduse}.`)
  }
  return noi.length ? 1 : 0
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = main(process.argv.slice(2)) }
  catch (error) {
    console.error(`OPRIT: gardul textelor Rust: ${error.message.split('\n')[0]}`)
    process.exitCode = 1
  }
}
