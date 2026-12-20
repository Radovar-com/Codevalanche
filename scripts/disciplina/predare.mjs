#!/usr/bin/env node
// Verificarea unei predări (un dosar cu patch-uri) înainte să fie dată și înainte să fie aplicată.
//
//   node scripts/disciplina/predare.mjs verifica <dosar> [--pe <commit>] [--la-aplicare] [--repo <depozit>]
//   Pentru o remediere Neon declarată la aplicare: --remediere-neon <rând> --candidat <SHA integral>
//   PROBA-NEON.json: format „node-exact”, „mounted-chromium”, „rustc-exact” sau „cargo-exact”, rand, candidat, test, caz și surse.
//   Pentru cargo-exact se declară și pachetCargo și tintaCargo din workspace-ul Rust nativ.
//   Pentru node-exact și mounted-chromium, "arbore": true folosește câte un snapshot Git complet.
//   Verificare Neon: predare.mjs verifica-neon <dosar-extern> <SHA integral> [--remediere-neon <rând>].
//   Integrare coordonată: predare.mjs integreaza-neon <dosar-extern> <SHA integral> --remediere-neon <rând> --chitanta <JSON>.
//   Din checkoutul acceptat, această comandă cere poarta și dovada înainte de FF. Un git merge direct nu apelează verificarea.
//   Retragerile din lista montată cer MONTATE-STRICT.json, emisă de montate.mjs pe candidatul exact.
//   node scripts/disciplina/predare.mjs scrie-baza <dosar> <commit> [--repo <depozit>]
//
// Ce oprește (ieșire 1):
//   - dosarul nu spune pe ce bază a fost făcut (lipsește BAZA.txt);
//   - un patch nu se mai aplică pe commit-ul cerut (ramura s-a mutat);
//   - un patch atinge o zonă înghețată fără aprobarea scrisă a proprietarului.
//
// Verificarea predării încearcă patch-urile pe un index temporar, în afara depozitului.
// Doar integrarea coordonată avansează checkoutul acceptat, prin fast-forward.
import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { pasi } from './poarta.mjs'
import { isDeepStrictEqual } from 'node:util'
import { FISIER_CHITANTA_MONTATE_STRICT, FORMAT_CHITANTA_MONTATE_STRICT } from '../testing/montate.mjs'

const aici = path.dirname(fileURLToPath(import.meta.url))
const FISIER_PROBA_NEON = 'PROBA-NEON.json'
const REF_NEON = 'refs/heads/sol/tablou-29n'
const ROSII_MONTATE = 'scripts/testing/montate-rosii.json'
const RAND_NEON = /^[a-z][\w.-]*$/iu
const SHA_INTEGRAL = /^[\da-f]{40}$/u
export const FISIER_BAZA = 'BAZA.txt'
export const FISIER_APROBARE = 'APROBARE.md'
export const FISIER_SEMNATURI = 'CITIT.md'

/**
 * Al doilea ochi: o predare e citită de altcineva decât autorul ei înainte să fie aplicată.
 * CITIT.md din dosar poartă trei rânduri: `autor: <nume>`, `cititor: <alt nume>`, `verificat: <ce anume>`.
 * Cititorul scrie ce a verificat el, nu că „arată bine”.
 */
export function semnaturi(dosar) {
  const file = path.join(dosar, FISIER_SEMNATURI)
  if (!existsSync(file)) return { probleme: [`lipsește ${FISIER_SEMNATURI}: predarea nu a fost citită de un al doilea ochi.`] }
  const text = readFileSync(file, 'utf8')
  const rand = cheie => new RegExp(`^\\s*${cheie}:\\s*(.+?)\\s*$`, 'imu').exec(text)?.[1] ?? ''
  const autor = rand('autor'), cititor = rand('cititor'), verificat = rand('verificat')
  const probleme = []
  if (!autor) probleme.push(`${FISIER_SEMNATURI}: lipsește rândul „autor:”.`)
  if (!cititor) probleme.push(`${FISIER_SEMNATURI}: lipsește rândul „cititor:”.`)
  if (autor && cititor && autor.toLowerCase() === cititor.toLowerCase()) probleme.push(`${FISIER_SEMNATURI}: cititorul e aceeași persoană ca autorul (${autor}); al doilea ochi trebuie să fie altcineva.`)
  if (verificat.length < 12) probleme.push(`${FISIER_SEMNATURI}: rândul „verificat:” trebuie să spună ce anume a verificat cititorul.`)
  return { probleme, autor, cititor, verificat }
}

export function citesteZone(file = path.join(aici, 'zone-inghetate.json')) {
  return JSON.parse(readFileSync(file, 'utf8')).zone
}

/** Șablon simplu: `*` = orice în afară de `/`, `**` = orice. */
export function sePotriveste(sablon, cale) {
  const rx = sablon.split('**').map(part => part.split('*').map(s => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*')).join('.*')
  return new RegExp(`^${rx}$`).test(cale)
}

export function zoneAtinse(cai, zone) {
  return zone.map(zona => ({ zona, cai: cai.filter(cale => zona.cai.some(sablon => sePotriveste(sablon, cale))) })).filter(hit => hit.cai.length)
}

/** Aprobările din dosar: rânduri `zonă: <id>` în APROBARE.md. */
export function aprobari(dosar) {
  const file = path.join(dosar, FISIER_APROBARE)
  if (!existsSync(file)) return new Set()
  return new Set([...readFileSync(file, 'utf8').matchAll(/^\s*zon[ăa]:\s*([a-z0-9-]+)/gim)].map(m => m[1].toLowerCase()))
}

function patchuri(dosar) {
  const found = []
  const walk = (dir, depth) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name)
      if (e.isDirectory() && depth < 3) walk(full, depth + 1)
      else if (e.name.endsWith('.patch')) found.push(full)
    }
  }
  walk(dosar, 0)
  return found.sort()
}

function citesteProbaNeon(fisier, remediere) {
  if (!existsSync(fisier)) throw new Error(`lipsește ${FISIER_PROBA_NEON} pentru ${remediere}.`)
  return JSON.parse(readFileSync(fisier, 'utf8'))
}

function verificaProbaNeon({ proba, rand = proba?.rand, candidat, arboreAplicat, tinta, repo, git }) {
  if (!RAND_NEON.test(rand ?? '')) throw new Error(`${FISIER_PROBA_NEON}: declară rândul remedierii Neon.`)
  if (!['node-exact', 'mounted-chromium', 'rustc-exact', 'cargo-exact'].includes(proba?.format)) {
    throw new Error(`${FISIER_PROBA_NEON}: format neacoperit. Sunt admise cazuri Node, Chromium, rustc sau Cargo native, câte unul.`)
  }
  if (proba.rand !== rand) throw new Error(`${FISIER_PROBA_NEON}: dovada aparține altui rând Neon.`)
  if (proba.candidat !== candidat) throw new Error(`${FISIER_PROBA_NEON}: dovada indică alt commit candidat.`)
  if (proba.arbore !== undefined && (proba.arbore !== true || !['node-exact', 'mounted-chromium'].includes(proba.format))) {
    throw new Error(`${FISIER_PROBA_NEON}: arbore: true este disponibil pentru un caz Node sau un caz montat în Chromium.`)
  }
  if (arboreAplicat !== undefined && git(['rev-parse', '--verify', '--end-of-options', `${candidat}^{tree}`]) !== arboreAplicat) {
    throw new Error('Commitul candidat trebuie să aibă arborele patchului aplicat ca o singură serie pe țintă.')
  }
  const { test, caz, surse } = proba
  if (typeof test !== 'string' || !test || typeof caz !== 'string' || !caz
    || !Array.isArray(surse) || !surse.length || surse.some(sursa => typeof sursa !== 'string' || !sursa)) {
    throw new Error(`${FISIER_PROBA_NEON}: declară fișierul test, numele exact al cazului și sursele.`)
  }
  const modificate = git(['diff', '--name-only', '--no-renames', '-z', tinta, candidat]).split('\0')
  if (!surse.some(sursa => modificate.includes(sursa))) {
    throw new Error(`${FISIER_PROBA_NEON}: cel puțin o sursă declarată trebuie schimbată de patch.`)
  }
  const cargoArgs = proba.format === 'cargo-exact' ? [`--cargo-package=${proba.pachetCargo ?? ''}`, `--cargo-target=${proba.tintaCargo ?? ''}`] : []
  const executie = spawnSync(process.execPath, [path.join(aici, '../testing/proba-regresie.mjs'), ...cargoArgs,
    ...(proba.arbore ? ['--arbore'] : []),
    `--format=${proba.format}`, `--candidat=${candidat}`, `--test=${test}`, `--caz=${caz}`, ...surse.map(sursa => `--sursa=${sursa}`),
  ], { cwd: repo, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 })
  let rezultat
  try { rezultat = JSON.parse(executie.stdout) } catch {
    throw new Error(executie.stderr?.split(/\r?\n/u).find(linie => linie.startsWith('OPRIT: '))?.slice(7)
      ?? 'Executantul nu a produs o dovadă de regresie.')
  }
  if (executie.status !== 0 || rezultat.format !== proba.format || !rezultat.proved || rezultat.candidate.revision !== candidat) {
    const stare = proba => {
      const explicatie = [proba.reason, proba.detail].filter(Boolean).join(': ')
      return explicatie ? `${proba.outcome} (${explicatie})` : proba.outcome
    }
    throw new Error(`Cazul declarat nu dovedește remedierea: bază ${stare(rezultat.base)}, candidat ${stare(rezultat.candidate)}.`)
  }
  let arbori = ''
  if (proba.arbore) {
    if (!rezultat.snapshots?.base?.files || !rezultat.snapshots?.candidate?.files) throw new Error('Dovada nu indică ambii arbori Git.')
    arbori = ` · arbori Git ${rezultat.snapshots.base.files}/${rezultat.snapshots.candidate.files} fișiere`
  }
  return `${rand} · bază ${rezultat.base.revision.slice(0, 10)} cu aserțiune eșuată · candidat ${candidat.slice(0, 10)} verde · test SHA-256 ${rezultat.testSha256}${arbori}`
}

function gitPredare(repo) {
  return (argv, env) => execFileSync('git', argv, { cwd: repo, encoding: 'utf8', env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] }).trim()
}

function curatareMontate(git, tinta, candidat) {
  const schimbari = git(['diff', '--raw', '--no-renames', '-z', tinta, candidat]).split('\0').slice(0, -1)
  const cai = schimbari.filter((_, i) => i % 2 === 1)
  const modificareObisnuita = /^:100644 100644 [\da-f]+ [\da-f]+ M$/u
  if (!cai.includes(ROSII_MONTATE) || schimbari.some((valoare, i) => i % 2 === 0 && !modificareObisnuita.test(valoare))) return false

  const { fisiere: vechi, ...metaVeche } = JSON.parse(git(['show', `${tinta}:${ROSII_MONTATE}`]))
  const { fisiere: noi, ...metaNoua } = JSON.parse(git(['show', `${candidat}:${ROSII_MONTATE}`]))
  if (!vechi || !noi || Array.isArray(vechi) || Array.isArray(noi)
    || typeof vechi !== 'object' || typeof noi !== 'object' || !isDeepStrictEqual(metaVeche, metaNoua)) return false
  if (!Object.entries(noi).every(([cale, motiv]) => Object.hasOwn(vechi, cale) && vechi[cale] === motiv)) return false

  const retrase = Object.keys(vechi).filter(cale => !Object.hasOwn(noi, cale))
  return retrase.length > 0
    && cai.every(cale => cale === ROSII_MONTATE || retrase.includes(cale))
    && retrase.every(cale => /^tests\/.+-mounted\.test\.mts$/u.test(cale)
      && git(['ls-tree', candidat, '--', `:(literal)${cale}`]).startsWith('100644 blob '))
    ? retrase : false
}

function verificaChitantaMontata(dosar, candidat, retrase) {
  const fisier = path.join(dosar, FISIER_CHITANTA_MONTATE_STRICT)
  if (!existsSync(fisier)) throw new Error(`lipsește ${FISIER_CHITANTA_MONTATE_STRICT} pentru retragerea excepțiilor montate.`)
  let dovada
  try { dovada = JSON.parse(readFileSync(fisier, 'utf8')) } catch {
    throw new Error(`${FISIER_CHITANTA_MONTATE_STRICT}: chitanța nu poate fi citită ca JSON.`)
  }
  if (dovada?.format !== FORMAT_CHITANTA_MONTATE_STRICT || dovada.candidat !== candidat) {
    throw new Error(`${FISIER_CHITANTA_MONTATE_STRICT}: chitanța trebuie să provină de la candidatul exact.`)
  }
  const lipsesc = new Set(retrase)
  if (!Array.isArray(dovada.rezultate)) throw new Error(`${FISIER_CHITANTA_MONTATE_STRICT}: lipsesc rezultatele montate.`)
  for (const rezultat of dovada.rezultate) {
    if (!lipsesc.delete(rezultat?.fisier)) {
      throw new Error(`${FISIER_CHITANTA_MONTATE_STRICT}: fișier neașteptat sau duplicat (${rezultat?.fisier ?? 'fără cale'}).`)
    }
    if (rezultat.stare !== 'trece' || !Number.isSafeInteger(rezultat.trec) || rezultat.trec < 1 || rezultat.pica !== 0) {
      throw new Error(`${FISIER_CHITANTA_MONTATE_STRICT}: rezultatul nu este verde pentru ${rezultat.fisier}.`)
    }
  }
  if (lipsesc.size) throw new Error(`${FISIER_CHITANTA_MONTATE_STRICT}: lipsesc rezultate pentru ${[...lipsesc].join(', ')}.`)
  return `curățare strictă a excepțiilor din ${ROSII_MONTATE}, ${retrase.length} fișiere dovedite`
}

function verificaIntegrareNeon({ dosar, repo, candidat, remediereNeon }) {
  if (!SHA_INTEGRAL.test(candidat)) throw new Error('Candidatul Neon trebuie dat prin SHA-ul integral.')
  if (remediereNeon !== undefined && !RAND_NEON.test(remediereNeon)) throw new Error('Declară rândul corect în --remediere-neon.')
  const git = gitPredare(repo)
  const varf = () => git(['rev-parse', '--verify', `${REF_NEON}^{commit}`])
  const tinta = varf()
  const parinti = git(['show', '-s', '--format=%P', candidat])
  if (parinti !== tinta) throw new Error(`Pentru candidat, singurul părinte trebuie să fie vârful actual sol/tablou-29n (${tinta}).`)

  const fisier = path.join(dosar, FISIER_PROBA_NEON)
  const retrase = remediereNeon === undefined && !existsSync(fisier) && curatareMontate(git, tinta, candidat)
  const nota = retrase
    ? verificaChitantaMontata(dosar, candidat, retrase)
    : verificaProbaNeon({
        proba: citesteProbaNeon(fisier, remediereNeon ? `remedierea ${remediereNeon}` : `candidatul ${candidat}`),
        rand: remediereNeon, candidat, tinta, repo, git,
      })
  if (varf() !== tinta) throw new Error('Vârful sol/tablou-29n s-a schimbat în timpul verificării. Refă predarea pe baza actuală.')
  return `${tinta} -> ${candidat} · ${nota}`
}

export function verifica({ dosar, repo, pe, zone = citesteZone(), laAplicare = false, remediereNeon, candidatNeon }) {
  const git = gitPredare(repo)
  const merge = (argv, env) => spawnSync('git', argv, { cwd: repo, encoding: 'utf8', env: { ...process.env, ...env } })
  const probleme = [], note = [], randuri = []
  const fisierBaza = path.join(dosar, FISIER_BAZA)
  let baza = null
  if (!existsSync(fisierBaza)) probleme.push(`lipsește ${FISIER_BAZA}: predarea nu spune pe ce commit a fost făcută. Scrieți-l cu „scrie-baza”.`)
  else {
    baza = readFileSync(fisierBaza, 'utf8').trim().split(/\s+/)[0]
    if (merge(['cat-file', '-e', `${baza}^{commit}`]).status !== 0) { probleme.push(`baza ${baza} din ${FISIER_BAZA} nu există în depozit.`); baza = null }
  }
  const tinta = pe ?? baza
  if (!tinta) return { ok: false, probleme, note, randuri, tinta: null }
  const tintaSha = git(['rev-parse', `${tinta}^{commit}`])
  if (baza && pe && merge(['merge-base', '--is-ancestor', baza, tintaSha]).status !== 0) note.push(`baza ${baza.slice(0, 10)} nu e strămoș al țintei ${tintaSha.slice(0, 10)}: ramura a fost refăcută, nu doar a înaintat.`)
  const files = patchuri(dosar)
  if (!files.length) note.push('dosarul nu are niciun patch.')
  const fisierProba = path.join(dosar, FISIER_PROBA_NEON)
  const verificaNeon = laAplicare && (remediereNeon !== undefined || candidatNeon !== undefined || existsSync(fisierProba))
  const tmp = mkdtempSync(path.join(tmpdir(), 'predare-'))
  const atinse = new Set()
  let arboreAplicat
  try {
    const bazaIdx = path.join(tmp, 'baza.idx')
    git(['read-tree', tintaSha], { GIT_INDEX_FILE: bazaIdx })
    // Patch-urile din același subdosar sunt o serie: se aplică pe rând, pe același index.
    const serii = Map.groupBy(files, f => path.dirname(f))
    for (const [, serie] of serii) {
      const idx = path.join(tmp, 'serie.idx')
      copyFileSync(bazaIdx, idx)
      const env = { GIT_INDEX_FILE: idx }
      for (const file of serie) {
        const nume = path.relative(dosar, file)
        const stat = merge(['apply', '--numstat', '-z', file])
        for (const cale of stat.stdout.split('\0').map(r => r.split('\t').pop()).filter(Boolean)) atinse.add(cale)
        if (merge(['apply', '--cached', '--check', '-R', file], env).status === 0) { randuri.push({ nume, stare: 'deja în cod' }); continue }
        const r = merge(['apply', '--cached', file], env)
        if (r.status === 0) randuri.push({ nume, stare: 'se aplică' })
        else {
          randuri.push({ nume, stare: 'NU se aplică' })
          probleme.push(`${nume} nu se mai aplică pe ${tintaSha.slice(0, 10)}: ${r.stderr.split('\n').find(Boolean) ?? 'fără mesaj de la git'}`)
        }
      }
      if (verificaNeon && serii.size === 1 && !probleme.length) arboreAplicat = git(['write-tree'], env)
    }
  } finally { rmSync(tmp, { recursive: true, force: true }) }
  const date = aprobari(dosar)
  for (const { zona, cai } of zoneAtinse([...atinse], zone)) {
    const mesaj = `zona „${zona.id}” (${zona.ce}) e atinsă de ${cai.length} fișier(e): ${cai.slice(0, 3).join(', ')}${cai.length > 3 ? ', …' : ''}`
    if (zona.nivel !== 'inghetat') note.push(`${mesaj}. ${zona.regula}`)
    else if (!date.has(zona.id)) probleme.push(`${mesaj}. Zonă înghețată: ${zona.regula} Lipsește rândul „zonă: ${zona.id}” în ${FISIER_APROBARE}.`)
    else note.push(`${mesaj}. Aprobare găsită în ${FISIER_APROBARE}.`)
  }
  // La predare, autorul nu are încă un cititor: lipsa e o notă. La aplicare, fără al doilea ochi nu intră.
  const ochi = semnaturi(dosar)
  if (laAplicare) probleme.push(...ochi.probleme)
  else if (ochi.probleme.length) note.push(`încă necitită de un al doilea ochi (${FISIER_SEMNATURI}); la aplicare e obligatoriu.`)
  if (verificaNeon && !probleme.length) {
    try {
      if (!RAND_NEON.test(remediereNeon ?? '') || !SHA_INTEGRAL.test(candidatNeon ?? '')) {
        throw new Error('Declară --remediere-neon și --candidat cu SHA-ul integral înainte de aplicare.')
      }
      const proba = citesteProbaNeon(fisierProba, `remedierea ${remediereNeon}`)
      note.push(verificaProbaNeon({ proba, rand: remediereNeon, candidat: candidatNeon,
        arboreAplicat: arboreAplicat ?? '', tinta: tintaSha, repo, git }))
    } catch (error) { probleme.push(`C5.6 · ${error.message}`) }
  }
  return { ok: probleme.length === 0, probleme, note, randuri, tinta: tintaSha, baza }
}

export function scrieBaza({ dosar, repo, commit }) {
  const sha = execFileSync('git', ['rev-parse', `${commit}^{commit}`], { cwd: repo, encoding: 'utf8' }).trim()
  const subiect = execFileSync('git', ['log', '-1', '--format=%s', sha], { cwd: repo, encoding: 'utf8' }).trim()
  writeFileSync(path.join(dosar, FISIER_BAZA), `${sha}\n${subiect}\n`)
  return sha
}

function varfNeonCurat(git) {
  if (git(['rev-parse', '--symbolic-full-name', 'HEAD']) !== REF_NEON) {
    throw new Error('Integrarea trebuie pornită din checkoutul ramurii sol/tablou-29n.')
  }
  if (git(['status', '--porcelain=v1', '--untracked-files=normal'])) {
    throw new Error('Checkoutul sol/tablou-29n trebuie să fie curat înainte de fast-forward.')
  }
  return git(['rev-parse', '--verify', 'HEAD^{commit}'])
}

function verificaChitantaPortii(fisier, tinta, candidat) {
  let chitanta
  try {
    chitanta = JSON.parse(readFileSync(fisier, 'utf8'))
  } catch {
    throw new Error('Nu se poate citi chitanța porții ca JSON.')
  }
  const rezultate = chitanta?.pasi
  const ids = new Set(Array.isArray(rezultate) ? rezultate.map(pas => pas?.id) : [])
  if (chitanta?.schema !== 'codevalanche.disciplina-chitanta@1' || chitanta.commit !== candidat
      || chitanta.comparatCu !== tinta || chitanta.arboreCurat !== true || chitanta.ok !== true
      || !Array.isArray(chitanta.rosii) || chitanta.rosii.length
      || !Array.isArray(chitanta.faraLista) || chitanta.faraLista.length
      || !Array.isArray(rezultate) || ids.size !== rezultate.length
      || !rezultate.every(pas => typeof pas?.id === 'string' && !pas.faraLista && pas.iesire === 0)
      || !pasi(() => true, tinta).every(pas => ids.has(pas.id))) {
    throw new Error('Folosește chitanța porții complete și verzi pentru candidatul și baza exacte, pe arbore curat.')
  }
}

export function integreazaNeon({ dosar, repo, candidat, remediereNeon, chitanta }, ruleaza = spawnSync) {
  if (!SHA_INTEGRAL.test(candidat ?? '')) throw new Error('Candidatul Neon trebuie dat prin SHA-ul integral.')
  if (!RAND_NEON.test(remediereNeon ?? '')) throw new Error('Integrarea cere rândul în --remediere-neon.')
  const git = gitPredare(repo)
  const tinta = varfNeonCurat(git)
  verificaChitantaPortii(chitanta, tinta, candidat)
  const nota = verificaIntegrareNeon({ dosar, repo, candidat, remediereNeon })
  if (varfNeonCurat(git) !== tinta) {
    throw new Error('Vârful sol/tablou-29n s-a schimbat înainte de fast-forward. Refă predarea pe baza actuală.')
  }
  const rezultat = ruleaza('git', ['merge', '--ff-only', candidat], { cwd: repo, encoding: 'utf8' })
  const iesire = [rezultat.stdout?.trim(), rezultat.stderr?.trim()].filter(Boolean).join('\n')
  if (rezultat.error || rezultat.status !== 0) {
    const stare = rezultat.status ?? rezultat.signal ?? "nu a pornit"
    throw new Error(['git merge --ff-only a eșuat (' + stare + ').', rezultat.error?.message, iesire].filter(Boolean).join('\n'))
  }
  if (varfNeonCurat(git) !== candidat) {
    throw new Error('După fast-forward, sol/tablou-29n nu este pe candidatul verificat.')
  }
  return { nota, iesire }
}

function main(argv) {
  const [comanda, dosarArg, ...rest] = argv
  if (comanda === 'integreaza-neon') {
    const [candidat, argument, remediereNeon, optiuneChitanta, chitanta] = rest
    if (!dosarArg || rest.length !== 5 || argument !== '--remediere-neon' || optiuneChitanta !== '--chitanta' || !chitanta) {
      console.error('Folosire: predare.mjs integreaza-neon <dosar-extern> <SHA integral> --remediere-neon <rând> --chitanta <JSON>')
      return 2
    }
    try {
      const { nota, iesire } = integreazaNeon({ dosar: path.resolve(dosarArg), repo: process.cwd(), candidat,
        remediereNeon, chitanta: path.resolve(chitanta) })
      if (iesire) console.log(iesire)
      console.log('C5.6 · ' + nota)
      return 0
    } catch (error) {
      console.error('OPRIT: C5.6 · ' + error.message)
      return 1
    }
  }
  if (comanda === 'verifica-neon') {
    const [candidat, argument, remediereNeon] = rest
    const marcata = rest.length === 3 && argument === '--remediere-neon'
    if (!dosarArg || (rest.length !== 1 && !marcata)) {
      console.error('Folosire: predare.mjs verifica-neon <dosar-extern> <SHA integral> [--remediere-neon <rând>]')
      return 2
    }
    try {
      const nota = verificaIntegrareNeon({ dosar: path.resolve(dosarArg), repo: process.cwd(), candidat, remediereNeon })
      console.log(`C5.6 · ${nota}`)
      return 0
    } catch (error) {
      console.error(`OPRIT: C5.6 · ${error.message}`)
      return 1
    }
  }
  const opt = name => { const i = rest.indexOf(`--${name}`); return i >= 0 ? rest[i + 1] : undefined }
  const repo = path.resolve(opt('repo') ?? process.cwd())
  if (!dosarArg || !['verifica', 'scrie-baza'].includes(comanda)) {
    console.error('Folosire: predare.mjs verifica <dosar> [--pe <commit>] [--la-aplicare] [--repo <depozit>]\n'
      + '           la aplicarea unei remedieri Neon: --remediere-neon <rând> --candidat <SHA integral>\n'
      + '           predare.mjs scrie-baza <dosar> <commit> [--repo <depozit>]')
    return 2
  }
  const dosar = path.resolve(dosarArg)
  if (comanda === 'scrie-baza') {
    console.log(`${FISIER_BAZA}: ${scrieBaza({ dosar, repo, commit: rest[0] })}`)
    return 0
  }
  const laAplicare = rest.includes('--la-aplicare')
  const remediereNeon = rest.includes('--remediere-neon') ? opt('remediere-neon') ?? '' : undefined
  const candidatNeon = rest.includes('--candidat') ? opt('candidat') ?? '' : undefined
  if (!laAplicare && (remediereNeon !== undefined || candidatNeon !== undefined)) {
    console.error('OPRIT: declarația remedierii Neon se verifică la --la-aplicare.')
    return 1
  }
  const rezultat = verifica({ dosar, repo, pe: opt('pe'), laAplicare, remediereNeon, candidatNeon })
  for (const r of rezultat.randuri) console.log(`  ${r.stare.padEnd(13)} ${r.nume}`)
  for (const nota of rezultat.note) console.log(`NOTĂ: ${nota}`)
  for (const problema of rezultat.probleme) console.error(`OPRIT: ${problema}`)
  console.log(rezultat.ok ? `Predarea e bună pe ${rezultat.tinta.slice(0, 10)}.` : `Predarea NU e bună: ${rezultat.probleme.length} problemă(e).`)
  return rezultat.ok ? 0 : 1
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2))
