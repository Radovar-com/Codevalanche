#!/usr/bin/env node
// Un gard care doar avertiza devine gard care oprește CE E NOU.
//
//   node scripts/disciplina/gard-nou.mjs <gard> [--scrie] [--repo <depozit>] [--fata-de <commit>]
//   garduri: configurare | contracte | arhitectura | organizare | tokenuri
//
// Unele verificatoare emit avertismente fără să oprească apelanții informativi.
// Pe 26 nov 2026 gardul de configurare dădea 2.162 de avertismente pe ramura versiunii și
// nimeni nu le mai citea. Aici avertismentele de azi se scriu o dată într-o listă
// (scripts/disciplina/garduri/<gard>.json). De acolo înainte:
//   - un avertisment care nu e pe listă oprește (ieșire 1);
//   - lista poate doar să scadă, inclusiv între commiturile din istoric.
// O verificare întreruptă oprește poarta chiar dacă nu a apucat să scrie avertismente.
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const aici = path.dirname(fileURLToPath(import.meta.url))
// Inventarul de configurare a fost refăcut integral înainte de intrarea regulii în vigoare.
const INITIALA_CONFIGURARE = '806f4ab5069eef001f68c8dc2c71d6dc84cbb083'
// Reperul contractelor include mutările de schemă ale cozii.
const INITIALA_CONTRACTE = '0a48a87dbce6245b2aa6602f60ee398c188a7086'

/**
 * Rebazare înainte: o versiune mai veche a unei liste are altă „revizieInitiala”, iar aceea e strămoșul celei de acum.
 * Lista a fost atunci pornită din nou de la o stare livrată (`--lista-initiala-de-la <commit>`); versiunile dinainte nu mai
 * judecă plafoanele de acum. Contează doar o rebazare scrisă în config/rebazari-liste.json (revizia, versiunea și
 * motivul ei), fișier păzit ca zonă protejată: fără o intrare acolo, o listă regenerată ca să-și ridice plafoanele rămâne oprită.
 * O revizie care nu e strămoș (altă ramură, sau mai nouă) rămâne eroare, ca până acum.
 */
export function esteRebazareInainte(repo, veche, curenta) {
  if (!veche || !curenta || veche === curenta || !rebazareInregistrata(repo, curenta)) return false
  // The public repository starts at one commit with no parent: a list anchored before it points at history
  // this repository does not have. A registered rebase at that root covers every such older anchor, also
  // for a list restarted again later from a registered commit that descends from the root.
  const exista = spawnSync('git', ['cat-file', '-e', veche + '^{commit}'], { cwd: repo, encoding: 'utf8' })
  if (exista.status !== 0) {
    const radacini = spawnSync('git', ['rev-list', '--max-parents=0', curenta], { cwd: repo, encoding: 'utf8' })
    const unice = radacini.status === 0 ? radacini.stdout.trim().split(/\s+/u).filter(Boolean) : []
    return unice.length === 1 && rebazareInregistrata(repo, unice[0])
  }
  const r = spawnSync('git', ['merge-base', '--is-ancestor', veche, curenta], { cwd: repo, encoding: 'utf8' })
  if (r.error) throw r.error
  if (r.status !== 0 && r.status !== 1) throw new Error(r.stderr.trim() || 'istoricul reviziei inițiale este incomplet')
  return r.status === 0
}

// Registrul rebazărilor: stări livrate de la care o listă de plafoane poate fi pornită din nou.
// Fișierul registrului (config/rebazari-liste.json) e zonă protejată; aici doar se citește.
const REGISTRU = 'config/rebazari-liste.json'

function intrari(repo) {
  const fisier = path.join(repo, REGISTRU)
  if (!existsSync(fisier)) return []
  const { rebazari } = JSON.parse(readFileSync(fisier, 'utf8'))
  return Array.isArray(rebazari) ? rebazari.filter(r => r?.revizie && r.versiune && r.motiv) : []
}

/** Revizia e trecută în registru, cu versiune și motiv. */
export function rebazareInregistrata(repo, revizie) {
  return intrari(repo).some(r => r.revizie === revizie)
}

/**
 * Baza comparației (--fata-de) e chiar starea livrată de la care gardul `gard` a fost pornit din nou,
 * așa că plafoanele lui nu se mai judecă față de ea: de acolo ele pot doar să scadă.
 */
export function bazaRebazata(repo, baza, gard) {
  if (!baza || /^0+$/u.test(baza)) return false
  let revizie
  try { revizie = execFileSync('git', ['rev-parse', '--verify', '--end-of-options', `${baza}^{commit}`], { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() } catch { return false }
  if (intrari(repo).some(r => r.revizie === revizie && Array.isArray(r.liste) && r.liste.includes(gard))) return true
  // A base that does not yet contain the public restart of the lists does not judge them: they
  // started again after it (an older base, or a main that moved on in parallel before the restart landed).
  if (!pornireDinNouPermisa(repo, gard)) return false
  const reper = reperDinDepozit(repo, '0'.repeat(40), gard)
  if (!/^[a-f0-9]{40}$/u.test(reper) || reper === revizie) return false
  const r = spawnSync('git', ['merge-base', '--is-ancestor', reper, revizie], { cwd: repo, encoding: 'utf8' })
  return r.status === 1
}

/**
 * Commitul cu care se compară gardul `gard`: baza cerută sau, când lista a fost pornită din nou după ea, commitul
 * înregistrat în care lista a fost scrisă din nou. Așa o creștere de după pornire e oprită și față de o bază mai veche.
 */
export function bazaDeJudecat(repo, baza, gard) {
  if (!bazaRebazata(repo, baza, gard)) return baza
  const reper = reperDinDepozit(repo, '0'.repeat(40), gard)
  if (!/^(?!0{40})[a-f0-9]{40}$/u.test(reper)) return undefined
  const revizie = execFileSync('git', ['rev-parse', '--verify', '--end-of-options', `${baza}^{commit}`], { cwd: repo, encoding: 'utf8' }).trim()
  return reper === revizie ? undefined : reper
}

/**
 * Reperul din care se citește istoricul listei de la `cale`: cel mai nou commit înregistrat pentru `gard` în istoricul
 * lui HEAD care chiar a scris lista. Fără el, lista își păstrează reperul dinainte. De la reper, lista poate doar să scadă.
 */
export function reperInregistrat(repo, gard, cale) {
  const git = argv => spawnSync('git', argv, { cwd: repo, encoding: 'utf8' })
  const repere = intrari(repo)
    .filter(r => Array.isArray(r.liste) && r.liste.includes(gard)
      && git(['merge-base', '--is-ancestor', r.revizie, 'HEAD']).status === 0
      && git(['diff-tree', '--no-commit-id', '--name-only', '-r', '--root', r.revizie, '--', cale]).stdout.trim())
    .map(({ revizie }) => ({ revizie, adancime: Number(git(['rev-list', '--count', revizie]).stdout) }))
  return repere.sort((a, b) => b.adancime - a.adancime)[0]?.revizie
}

/** Cheia unui avertisment: fără numere de rând și fără cifre care se mișcă la fiecare editare. */
export const cheieText = rand => rand.replace(/^AVERTISMENT:?\s*/u, '').replace(/:\d+(?::\d+)?:/gu, ':').replace(/\d+/gu, 'N').replace(/\s+/gu, ' ').trim()

export function numara(chei) {
  const lista = {}
  for (const cheie of chei) lista[cheie] = (lista[cheie] ?? 0) + 1
  return Object.fromEntries(Object.entries(lista).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
}

function locuriDeContractRetrase(cheie, veche) {
  const [locuri, contract] = cheie.split(' definesc ')
  const [locuriVechi, contractVechi] = veche.split(' definesc ')
  const [descriere, verdict] = contract?.split(' de mai multe ori') ?? []
  const [descriereVeche, verdictVechi] = contractVechi?.split(' de mai multe ori') ?? []
  if (!verdict || verdict !== verdictVechi) return false
  const ramase = locuri.split(', ')
  const initiale = locuriVechi.split(', ')
  if (ramase.length >= initiale.length) return false
  const grupDeNume = descriere !== descriereVeche
  const nume = descriere.split('/')
  const numeVechi = descriereVeche.split('/')
  if (grupDeNume && (nume.length !== ramase.length || numeVechi.length !== initiale.length
    || [...nume, ...numeVechi].some(n => !/^[$\w]+$/u.test(n)))) return false
  let pas = 0
  for (const [index, loc] of initiale.entries()) {
    if (loc === ramase[pas] && (!grupDeNume || numeVechi[index] === nume[pas])) pas++
  }
  return pas === ramase.length
}

/** Ce depășește lista (oprește) și ce a scăzut sub ea (lista se poate scurta). */
export function compara(acum, lista) {
  const noi = [], scazute = []
  const mostenite = Object.entries(lista)
    .map(([cheie, cate]) => [cheie, cate - (acum[cheie] ?? 0)])
    .filter(([cheie, cate]) => cate > 0 && cheie.includes(' definesc '))
  for (const [cheie, cate] of Object.entries(acum)) {
    let peLista = lista[cheie] ?? 0
    if (cate > peLista && cheie.includes(' definesc ')) {
      for (const intrare of mostenite) {
        if (intrare[1] === 0 || !locuriDeContractRetrase(cheie, intrare[0])) continue
        const folosite = Math.min(cate - peLista, intrare[1])
        intrare[1] -= folosite
        peLista += folosite
        if (peLista === cate) break
      }
    }
    if (cate > peLista) noi.push({ cheie, acum: cate, peLista })
  }
  for (const [cheie, cate] of Object.entries(lista)) if ((acum[cheie] ?? 0) < cate) scazute.push({ cheie, acum: acum[cheie] ?? 0, peLista: cate })
  return { noi, scazute }
}

// Citim muchiile reale, fără filtrare după cale: Git poate simplifica tocmai
// părintele al cărui rezultat a fost ignorat la integrare. Citim fiecare blob o dată.
function verificaDeLaReper({ git, initiala, cale, citeste, verifica }) {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(initiala) || git(['cat-file', '--batch-check=%(objecttype)'], initiala + '\n') !== 'commit') {
    throw new Error('reper invalid pentru ' + cale)
  }
  const graf = git(['rev-list', '--parents', '--topo-order', '--reverse', 'HEAD', '--not', initiala + '^@'])
    .split('\n').map(linie => linie.split(' '))
  const adoptare = graf.find(([rev]) => rev === initiala)
  if (!adoptare) throw new Error('reperul nu este strămoș al HEAD pentru ' + cale)

  const revizii = [...new Set(graf.flat())]
  const obiecte = git(['cat-file', '--batch-check=%(objectname) %(objecttype) %(objectmode)'],
    revizii.map(rev => rev + ':' + cale + '\n').join('')).split('\n')
  if (obiecte.length !== revizii.length) throw new Error('istoricul listei este incomplet')
  const bloburi = new Map(revizii.map((rev, i) => {
    const [id, tip, mod] = obiecte[i].split(' ')
    if (tip === 'missing' && !git(['ls-tree', rev, '--', cale])) return [rev, null]
    if (tip !== 'blob' || !/^100(?:644|755)$/u.test(mod)) throw new Error('listă invalidă la ' + rev)
    return [rev, id]
  }))
  const memorate = new Map()
  const la = rev => {
    const id = bloburi.get(rev)
    if (!id) throw new Error('listă absentă la ' + rev)
    if (!memorate.has(id)) memorate.set(id, citeste(id))
    return memorate.get(id)
  }
  const reper = la(initiala)
  if (adoptare[1] && bloburi.get(adoptare[1]) === bloburi.get(initiala)) {
    throw new Error('reperul nu modifică lista ' + cale)
  }
  const adoptate = new Set([initiala])
  for (const [rev, ...parinti] of graf) {
    if (rev === initiala) continue
    if (!parinti.length) throw new Error('ramură neînrudită cu reperul listei')
    if (parinti.some(p => adoptate.has(p))) adoptate.add(rev)
    // Întâi verificăm toți părinții care cunosc reperul. Niciunul nu
    // poate reintroduce ceea ce a retras altul, nici la un merge neutru.
    for (const p of parinti) {
      if (adoptate.has(rev) && !adoptate.has(p)) continue
      if (bloburi.get(p) === bloburi.get(rev)) continue
      if (!bloburi.get(p)) { la(rev); continue }
      verifica(la(rev), la(p), rev.slice(0, 12) + ' față de ' + p.slice(0, 12))
    }
    if (!adoptate.has(rev)) continue
    const ceilalti = parinti.filter(p => !adoptate.has(p))
    if (ceilalti.length && !parinti.some(p => bloburi.get(p) === bloburi.get(initiala) && adoptate.has(p))) {
      verifica(la(rev), reper, rev.slice(0, 12) + ' față de reperul ' + initiala.slice(0, 12))
    }
    for (const p of ceilalti) {
      // Pe ramura fără reper păstrăm toate retragerile de la despărțire.
      // Doar diferența introdusă chiar de reper lipsește din inventarul ei.
      // Rezultatul este deja limitat și de fiecare părinte cu reper.
      for (const baza of git(['merge-base', '--all', p, initiala]).split('\n')) {
        if (!bloburi.has(baza)) throw new Error('istoricul listei este incomplet la ' + baza)
        const comuna = bloburi.get(baza) ? la(baza) : {}
        const plafon = { ...(bloburi.get(p) ? la(p) : {}) }
        for (const { cheie, acum, peLista } of compara(reper, comuna).noi) {
          if ((plafon[cheie] ?? 0) >= (comuna[cheie] ?? 0)) plafon[cheie] = (plafon[cheie] ?? 0) + acum - peLista
        }
        verifica(la(rev), plafon, rev.slice(0, 12) + ' față de ' + p.slice(0, 12))
      }
    }
  }
  return la(git(['rev-parse', 'HEAD']))
}

/**
 * A fixed anchor from the private history does not exist in the public repository, which starts at one commit
 * with no parent. Its place goes to the newest registered rebase in HEAD's history, as long as the oldest commit of
 * that history (the public root) is registered too; otherwise the anchor stays as it is and the usual checks reject it.
 * With `gard`, only the rebases that name that list count, so a restart of some lists leaves the others where they were.
 * Without it (or for a list no rebase names) the anchor is the first rebase after the root, and never moves again.
 * With `cale`, the rebase must also be the commit that wrote the list.
 */
/**
 * `--porneste-din-nou`: write a list from the current state even when it grows. Allowed only in a repository
 * whose single root commit is a registered rebase that names the list (the public source release); the rebase
 * after the lists are rewritten is registered the same way, and from there the lists can only shrink again.
 */
export function pornireDinNouPermisa(repo, nume) {
  const radacini = spawnSync('git', ['rev-list', '--max-parents=0', 'HEAD'], { cwd: repo, encoding: 'utf8' })
  const unice = radacini.status === 0 ? radacini.stdout.trim().split(/\s+/u).filter(Boolean) : []
  return unice.length === 1 && intrari(repo).some(r => r.revizie === unice[0] && Array.isArray(r.liste) && r.liste.includes(nume))
}

export function reperDinDepozit(repo, rev, gard, cale) {
  if (!rev || spawnSync('git', ['cat-file', '-e', rev + '^{commit}'], { cwd: repo }).status === 0) return rev
  const git = argv => spawnSync('git', argv, { cwd: repo, encoding: 'utf8' })
  const radacini = git(['rev-list', '--max-parents=0', 'HEAD'])
  const unice = radacini.status === 0 ? radacini.stdout.trim().split(/\s+/u).filter(Boolean) : []
  if (unice.length !== 1 || !rebazareInregistrata(repo, unice[0])) return rev
  const dupaRadacina = intrari(repo)
    .filter(({ revizie }) => revizie !== unice[0] && git(['merge-base', '--is-ancestor', revizie, 'HEAD']).status === 0)
    .map(r => ({ ...r, adancime: Number(git(['rev-list', '--count', r.revizie]).stdout.trim()) }))
    .sort((a, b) => a.adancime - b.adancime)
  const aleGardului = dupaRadacina.filter(r => Array.isArray(r.liste) && r.liste.includes(gard))
  if (!aleGardului.length) return dupaRadacina[0]?.revizie ?? unice[0]
  return aleGardului.findLast(r => !cale || scrieLista(repo, r.revizie, cale))?.revizie ?? aleGardului[0].revizie
}

function scrieLista(repo, revizie, cale) {
  const atinse = spawnSync('git', ['diff-tree', '--no-commit-id', '--name-only', '-r', '--root', revizie, '--', cale], { cwd: repo, encoding: 'utf8' })
  return atinse.status === 0 && Boolean(atinse.stdout.trim())
}

/** Numele din registru al listei de la `cale`. */
const gardulListei = cale => cale === 'scripts/architecture/exceptions.json' ? 'arhitectura' : path.basename(cale, '.json').replace(/-lista$/u, '')

/** The public rebase, when that commit is the one that wrote the list again; otherwise the list keeps its whole history. */
function reperCareScrieLista(repo, cale) {
  const reper = reperDinDepozit(repo, '0'.repeat(40), gardulListei(cale), cale)
  if (!/^[a-f0-9]{40}$/u.test(reper) || /^0+$/u.test(reper)) return undefined
  return scrieLista(repo, reper, cale) ? reper : undefined
}

export function verificaIstoriculListei({ repo, cale, lista, baza, initiala: reper, limite, reperInitialPentruBaza = false }) {
  const initiala = reper === undefined ? undefined : reperDinDepozit(repo, reper, gardulListei(cale), cale)
  const git = (argv, input) => execFileSync('git', ['--no-replace-objects', '--no-lazy-fetch', ...argv],
    { cwd: repo, input, encoding: 'utf8', maxBuffer: 32 << 20 }).trim()
  if (git(['rev-parse', '--is-shallow-repository']) !== 'false') throw new Error('istoricul listei este incomplet')
  const citeste = obiect => {
    const valori = limite(JSON.parse(git(['cat-file', 'blob', obiect])))
    if (!valori || typeof valori !== 'object' || Array.isArray(valori) ||
        Object.values(valori).some(n => !Number.isSafeInteger(n) || n < 0)) throw new Error('listă invalidă la ' + obiect)
    return valori
  }
  const probleme = []
  const verifica = (acum, inainte, versiune) => {
    const { noi } = compara(acum, inainte)
    if (noi.length) probleme.push(`lista a crescut la ${versiune}: ${noi.map(item => item.cheie).slice(0, 4).join(', ')}`)
  }
  let inainte
  if (initiala !== undefined) {
    inainte = verificaDeLaReper({ git, initiala, cale, citeste, verifica })
  } else {
    const istoric = git(['log', '--first-parent', '--reverse', '--format=%H', '--', cale]).split(/\s+/u).filter(Boolean)
    for (const rev of istoric) {
      const acum = citeste(rev + ':' + cale)
      if (inainte) verifica(acum, inainte, rev.slice(0, 12))
      inainte = acum
    }
  }
  if (inainte) verifica(lista, inainte, 'arborele de lucru')
  let referinta
  if (baza && !/^0+$/u.test(baza)) {
    const rev = git(['rev-parse', '--verify', '--end-of-options', `${baza}^{commit}`])
    referinta = rev
    // O revizie anterioară adoptării folosește primul registru verificat.
    if (reperInitialPentruBaza && initiala !== undefined) {
      const relatie = spawnSync('git', ['--no-replace-objects', '--no-lazy-fetch', 'merge-base', '--is-ancestor', rev, initiala], { cwd: repo, encoding: 'utf8' })
      if (relatie.error) throw relatie.error
      if (relatie.status !== 0 && relatie.status !== 1) throw new Error(relatie.stderr.trim() || 'istoricul bazei este incomplet')
      if (relatie.status === 0) referinta = initiala
    }
    if (git(['ls-tree', referinta, '--', cale])) verifica(lista, citeste(referinta + ':' + cale), referinta.slice(0, 12))
  }
  if (probleme.length) throw new Error(probleme.join(' · '))
  return referinta
}

function limiteBucle({ maxim, permise }) {
  if (!Number.isSafeInteger(maxim) || maxim < 0 || !Array.isArray(permise) ||
      permise.some(bucla => typeof bucla !== 'string' || !bucla.trim())) {
    throw new Error('plafonul sau lista buclelor la rulare nu este validă')
  }
  return { 'plafon bucle la rulare': maxim, ...numara(permise.map(bucla => `buclă permisă: ${bucla}`)) }
}

const GARDURI = {
  // Întoarce avertismente cu cod și fișier: cheia e exactă, fără text.
  configurare: async repo => {
    const { runCheck } = await import(pathToFileURL(path.join(repo, 'scripts/configuration/check.mjs')).href)
    const tacut = { warn: console.warn, log: console.log }
    console.warn = console.log = () => {}
    try { return runCheck(repo).warnings.map(w => `${w.code}|${w.file}`) } finally { Object.assign(console, tacut) }
  },
  organizare: async repo => {
    const { inspectOrganization } = await import(pathToFileURL(path.join(repo, 'scripts/testing/check-test-organization.mjs')).href)
    const { warnings } = inspectOrganization(repo)
    const missed = warnings.filter(w => w.kind === 'test-unrun')
    if (missed.length) throw new Error(missed.map(w => w.message).join('\n'))
    return warnings.map(w => w.id)
  },
  tokenuri: async repo => {
    const { inspectTokens } = await import(pathToFileURL(path.join(repo, 'scripts/design-tokens/check.mjs')).href)
    const result = inspectTokens(repo)
    if (result.errors.length) throw new Error(result.errors.join('\n'))
    if (result.additions.length) throw new Error(`Excepții de design noi: ${result.additions.map(f => f.path).join(', ')}`)
    if (result.stale.length) throw new Error(`Eliminați ${result.stale.length} excepții vechi din scripts/design-tokens/exceptions.json.`)
    // Numeric literals are part of the violation, never fold 12px into 13px.
    return result.keys
  },
  // Scriu rânduri „AVERTISMENT …”; cheia e rândul fără cifre.
  contracte: async (repo, baza) => {
    const referinta = baza && !/^0+$/u.test(baza)
      ? execFileSync('git', ['rev-parse', '--verify', '--end-of-options', `${baza}^{commit}`], { cwd: repo, encoding: 'utf8' }).trim()
      : undefined
    return randuri(repo, ['scripts/contracts/guard.mjs', ...(referinta ? [`--fata-de=${referinta}`] : [])])
  },
  arhitectura: async (repo, baza) => randuri(repo, [
    'scripts/architecture/check.mjs', ...(baza && !/^0+$/u.test(baza) ? ['--fata-de', baza] : []),
  ]),
}

function randuri(repo, argv) {
  const r = spawnSync(process.execPath, argv, { cwd: repo, encoding: 'utf8', maxBuffer: 1 << 28 })
  if (r.error) throw r.error
  if (r.status !== 0) {
    const oprire = [r.stdout, r.stderr].join('\n').split(/\r?\n/u)
      .find(rand => /^(?:OPRIT|AVERTISMENT)/u.test(rand))
    throw new Error(`verificatorul a ieșit cu ${r.status ?? r.signal ?? 'stare necunoscută'}${oprire ? ` · ${oprire}` : ''}`)
  }
  const text = `${r.stdout}\n${r.stderr}`
  // Un gard care nu a putut rula nu e „fără avertismente”.
  if (/NERULAT|nu a putut fi (?:citit|verificat)/u.test(text)) throw new Error('gardul nu a rulat întreg; reparați mediul și reluați')
  return text.split(/\r?\n/u).filter(l => l.startsWith('AVERTISMENT')).map(cheieText)
}

async function main(argv) {
  const [gard, ...rest] = argv
  const opt = name => { const i = rest.indexOf(`--${name}`); return i >= 0 ? rest[i + 1] : undefined }
  if (!GARDURI[gard]) { console.error(`Folosire: gard-nou.mjs <${Object.keys(GARDURI).join('|')}> [--scrie] [--repo <depozit>] [--fata-de <commit>]`); return 2 }
  if (rest.includes('--lungeste')) { console.error(`OPRIT: lista gardului „${gard}” poate doar să scadă.`); return 1 }
  const repo = path.resolve(opt('repo') ?? path.join(aici, '../..'))
  const fisier = path.join(aici, 'garduri', `${gard}.json`)
  const lista = existsSync(fisier) ? JSON.parse(readFileSync(fisier, 'utf8')).avertismente : null
  const porneste = rest.includes('--porneste-din-nou') && pornireDinNouPermisa(repo, gard)
  const scrie = rest.includes('--scrie') || porneste
  // Lists with no fixed anchor read their whole history; in the public repository that history starts again
  // at the newest registered rebase that names the list.
  const initiala = reperInregistrat(repo, gard, `scripts/disciplina/garduri/${gard}.json`)
    ?? (gard === 'configurare' ? INITIALA_CONFIGURARE : gard === 'contracte' ? INITIALA_CONTRACTE
      : pornireDinNouPermisa(repo, gard) ? reperCareScrieLista(repo, `scripts/disciplina/garduri/${gard}.json`) : undefined)
  if (!lista && initiala) { console.error(`OPRIT: lista gardului „${gard}” cu reper lipsește sau este invalidă.`); return 1 }
  if (!lista && !scrie) { console.error(`OPRIT: gardul „${gard}” nu are listă (${path.relative(repo, fisier)}); scrieți-o o dată cu --scrie.`); return 1 }
  // O listă pornită din nou de la baza comparației nu se judecă față de ea.
  const baza = bazaDeJudecat(repo, opt('fata-de'), gard)
  let acum
  let istoricInvalid = false
  try {
    if (gard === 'arhitectura') {
      const cale = 'scripts/disciplina/garduri/bucle.json'
      const listaBucle = limiteBucle(JSON.parse(readFileSync(path.join(repo, cale), 'utf8')))
      verificaIstoriculListei({ repo, cale, lista: listaBucle, baza, initiala: reperInregistrat(repo, 'arhitectura', cale), limite: limiteBucle })
    }
    acum = numara(await GARDURI[gard](repo, baza))
    if (lista && !porneste) verificaIstoriculListei({
      repo: path.join(aici, '../..'),
      cale: `scripts/disciplina/garduri/${gard}.json`,
      lista, baza,
      initiala,
      limite: document => document.avertismente,
    })
  } catch (error) {
    console.error(`OPRIT: gardul „${gard}”: ${error.message}.`)
    // O măsurătoare completă rămâne vizibilă chiar când istoricul refuză lista.
    if (!acum || scrie) return 1
    istoricInvalid = true
  }
  const total = Object.values(acum).reduce((a, b) => a + b, 0)
  if (scrie) {
    if (lista && !porneste && compara(acum, lista).noi.length) {
      console.error(`OPRIT: lista gardului „${gard}” poate doar să scadă; ${compara(acum, lista).noi.length} avertismente sunt noi. Reparați-le înainte de a actualiza lista.`)
      return 1
    }
    mkdirSync(path.dirname(fisier), { recursive: true })
    writeFileSync(fisier, JSON.stringify({ despre: `Avertismentele gardului „${gard}” moștenite. Lista poate doar să scadă.`, total, avertismente: acum }, null, 1) + '\n')
    console.log(`Gard „${gard}”: listă scrisă, ${total} avertismente moștenite.`)
    return 0
  }
  const { noi, scazute } = compara(acum, lista)
  for (const n of noi) console.error(`OPRIT: avertisment nou la gardul „${gard}”: ${n.cheie} (acum ${n.acum}, pe listă ${n.peLista})`)
  if (scazute.length) console.log(`NOTĂ: ${scazute.length} avertismente de pe listă au scăzut sau au dispărut; scurtați lista cu --scrie.`)
  console.log(`Gard „${gard}”: ${total} avertismente, ${noi.length} noi față de listă.`)
  return noi.length || istoricInvalid ? 1 : 0
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main(process.argv.slice(2))
