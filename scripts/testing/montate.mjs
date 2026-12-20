#!/usr/bin/env node
// Testele „montate” (componenta reală pornită într-un Chromium fără aplicație), rulate toate, pe rând.
//
//   node scripts/testing/montate.mjs                 rulează toate; oprește (ieșire 1) la orice roșu
//   node scripts/testing/montate.mjs --felie 2 4     doar a doua pătrime (pentru patru benzi)
//   node scripts/testing/montate.mjs --doar composer doar fișierele al căror nume conține textul
//   node scripts/testing/montate.mjs --din lista.txt doar fișierele scrise în listă, câte unul pe rând
//   node scripts/testing/montate.mjs --din lista.txt --chitanta-stricta <dosar>/MONTATE-STRICT.json
//   Aceleași opțiuni cu --reuneste-chitante prima.json --reuneste-chitante a-doua.json reunesc chitanțe strict verzi.
//   node scripts/testing/montate.mjs --verifica-lista     oprește o excepție adăugată după lista de pornire
//
// De ce există (27 nov 2026): aceste teste nu aveau nicio comandă a lor. Fiecare își ține un registru de mână
// cu piesele componentei, iar când componenta primește o piesă nouă testul nu mai pornește deloc. Pe 26 nov
// icoanele s-au mutat și zeci de fișiere au rămas roșii fără să oprească nimic. Orice caz nereușit oprește comanda.
//
// Nu citește mediul. Scrie doar chitanța (test-results/montate/).
import { spawn, spawnSync } from 'node:child_process'
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const aici = path.dirname(fileURLToPath(import.meta.url))
const repo = path.join(aici, '../..')
const CALEA_LISTEI = 'scripts/testing/montate-rosii.json'
export const LISTA = path.join(repo, CALEA_LISTEI)
export const FISIER_CHITANTA_MONTATE_STRICT = 'MONTATE-STRICT.json'
export const FORMAT_CHITANTA_MONTATE_STRICT = 'montate-strict-v1'
const LIMITA_MS = 300_000

/** Fișierele de test montate, din cele urmărite de git. */
export function fisiereMontate(urmarite) {
  return urmarite.filter(fisier => /^tests\/.*mounted[^/]*\.test\.mts$/u.test(fisier)).sort()
}

// Node calls the reporter outside the test worker. Only its final summary goes to stdout.
export default async function* rezumatMontat(evenimente) {
  let esec
  for await (const { type, data } of evenimente) {
    if (type === 'test:fail' && !esec && typeof data.name === 'string') {
      const nume = data.name.replace(/\s+/gu, ' ').trim().slice(0, 160)
      if (nume) esec = { nume, linie: data.line }
    }
    if (type === 'test:summary' && !data.file) yield JSON.stringify({ ...data.counts, esec }) + '\n'
  }
}

const CAUZE = [
  /Unexpected [^\n"']*dependency: [^\s"'\]]+/u,
  /unknown dependency [^\s"'\]]+/iu,
  /Range out of order in character class/u,
  /Cannot find module [^\n]{0,120}/u,
]

/** Primul rând care spune de ce a picat, scurtat; gol dacă nu e recunoscut. */
export function primaEroare(text) {
  for (const cauza of CAUZE) {
    const gasit = cauza.exec(text)
    if (gasit) return gasit[0].slice(0, 200)
  }
  const rand = text.split('\n').find(candidat => /^\s+(\w*Error\b|page\.|locator\.|browser\.)/u.test(candidat))
  return rand ? rand.trim().slice(0, 200) : ''
}

/**
 * Eșecurile din fișierele rulate.
 * `rezultate`: { fișier: { stare: 'trece' | 'pica' | 'nu-termina', eroare } }, doar pentru fișierele rulate.
 */
export function judeca(rezultate) {
  return Object.entries(rezultate).filter(([, r]) => r.stare !== 'trece').map(([fisier, r]) =>
    `${fisier} · ${r.stare === 'nu-termina' ? 'nu termină' : 'pică'}${r.eroare ? ' · ' + r.eroare : ''}`
  ).sort()
}

function citesteLista(text) {
  const lista = JSON.parse(text)?.fisiere
  if (lista === null || typeof lista !== 'object' || Array.isArray(lista)) {
    throw new Error(`Lipsește obiectul „fisiere” din ${CALEA_LISTEI}.`)
  }
  return lista
}

function gitMontate(depozit, argv) {
  const rezultat = spawnSync('git', argv, { cwd: depozit, encoding: 'utf8' })
  if (rezultat.status !== 0) throw new Error(rezultat.stderr?.trim() || 'Nu pot citi depozitul Git pentru testele montate.')
  return rezultat.stdout.trim()
}

function candidatCurat() {
  const candidat = gitMontate(repo, ['rev-parse', '--verify', 'HEAD^{commit}'])
  if (gitMontate(repo, ['status', '--porcelain=v1', '--untracked-files=normal'])) {
    throw new Error('Chitanța montată cere un arbore curat înainte și după execuție.')
  }
  const istoric = gitMontate(repo, ['reflog', 'show', '--format=%H', 'HEAD'])
  if (!istoric) throw new Error('Chitanța montată cere istoricul local HEAD al checkoutului.')
  return { candidat, istoric }
}

function optiuniChitantaStricta(argv, reuneste = false) {
  const { values } = parseArgs({ args: argv, options: {
    din: { type: 'string', multiple: true },
    'chitanta-stricta': { type: 'string', multiple: true },
    ...(reuneste ? { 'reuneste-chitante': { type: 'string', multiple: true } } : {}),
  } })
  const chitante = values['chitanta-stricta']
  if (values.din?.length !== 1 || !values.din[0] || chitante?.length !== 1 || !chitante[0]) {
    throw new Error(`Folosește --din <listă> --chitanta-stricta <dosar>/${FISIER_CHITANTA_MONTATE_STRICT}.`)
  }
  return { cale: path.resolve(chitante[0]), lista: values.din[0], parti: values['reuneste-chitante'], ...candidatCurat() }
}

function scrieChitantaStricta({ cale, candidat, istoric, parti }, rezultate) {
  const final = candidatCurat()
  const moment = parti ? 'în timpul reunirii chitanțelor' : 'în timpul execuției montate'
  if (final.candidat !== candidat) throw new Error(`Commitul testat s-a schimbat ${moment}.`)
  if (final.istoric !== istoric) throw new Error(`Istoricul HEAD s-a schimbat ${moment}.`)
  writeFileSync(cale, JSON.stringify({
    format: FORMAT_CHITANTA_MONTATE_STRICT, candidat, rezultate,
  }, null, 2) + '\n', { flag: 'wx' })
  console.log(`Chitanța strictă: ${cale}`)
}

function selecteazaMontate(fisiere, cale, strict) {
  const selectate = readFileSync(cale, 'utf8').split(/\r?\n/u).map(rand => rand.trim()).filter(Boolean)
  const cerute = new Set(selectate)
  const selectie = fisiere.filter(fisier => cerute.has(fisier))
  if (strict && (!selectie.length || selectie.length !== selectate.length)) {
    throw new Error('Pentru chitanță, selecția strictă cere fișiere montate urmărite, câte o singură dată.')
  }
  return selectie
}

function reunesteChitante(argv) {
  const optiuni = optiuniChitantaStricta(argv, true)
  const { candidat, lista, parti } = optiuni
  if (!parti || parti.length < 2 || !parti.every(Boolean)) throw new Error('Reunirea cere cel puțin două chitanțe stricte.')
  const urmarite = gitMontate(repo, ['ls-tree', '-r', '--full-tree', '--name-only', '-z', candidat, '--', 'tests']).split('\0')
  const fisiere = selecteazaMontate(fisiereMontate(urmarite), lista, true)
  const cerute = new Set(fisiere)
  const rezultate = new Map()
  for (const parte of parti) {
    const dovada = JSON.parse(readFileSync(parte, 'utf8'))
    if (dovada?.format !== FORMAT_CHITANTA_MONTATE_STRICT || dovada.candidat !== candidat
      || !Array.isArray(dovada.rezultate) || !dovada.rezultate.length || Object.keys(dovada).length !== 3) {
      throw new Error(`Fișierul ${parte} nu este o chitanță strictă cu rezultate pentru candidatul exact.`)
    }
    for (const rezultat of dovada.rezultate) {
      if (!cerute.has(rezultat?.fisier)) throw new Error(`Fișier montat neașteptat: ${rezultat?.fisier ?? 'lipsă'}.`)
      if (rezultate.has(rezultat.fisier)) throw new Error(`Fișier montat duplicat: ${rezultat.fisier}.`)
      if (rezultat.stare !== 'trece' || !Number.isSafeInteger(rezultat.trec) || rezultat.trec < 1 || rezultat.pica !== 0
        || !Number.isSafeInteger(rezultat.secunde) || rezultat.secunde < 0 || rezultat.eroare !== ''
        || Object.keys(rezultat).length !== 6) {
        throw new Error(`Rezultatul nu este verde și complet pentru ${rezultat.fisier}.`)
      }
      rezultate.set(rezultat.fisier, rezultat)
    }
  }
  const lipsesc = fisiere.filter(fisier => !rezultate.has(fisier))
  if (lipsesc.length) throw new Error(`Din chitanțe lipsesc rezultate pentru ${lipsesc.join(', ')}.`)
  scrieChitantaStricta(optiuni, fisiere.map(fisier => rezultate.get(fisier)))
  return 0
}

function verificaLista(depozit) {
  const git = argv => gitMontate(depozit, argv)
  if (git(['rev-parse', '--is-shallow-repository']) !== 'false') {
    throw new Error('Istoricul Git incomplet ascunde lista inițială a testelor montate.')
  }
  const istoric = git(['log', '--first-parent', '--reverse', '--format=%H', '--', CALEA_LISTEI]).split(/\s+/u).filter(Boolean)
  const [prima, ...schimbari] = istoric
  if (!prima) throw new Error('Lista de pornire a testelor montate lipsește din istoricul Git.')
  let veche = citesteLista(git(['show', `${prima}:${CALEA_LISTEI}`]))
  const compara = (lista, versiune) => {
    const noi = Object.keys(lista).filter(fisier => !Object.hasOwn(veche, fisier))
    if (noi.length) throw new Error(`Excepții montate noi la ${versiune}: ${noi.join(', ')}.`)
    veche = lista
  }
  for (const rev of schimbari) compara(citesteLista(git(['show', `${rev}:${CALEA_LISTEI}`])), rev.slice(0, 12))
  compara(citesteLista(readFileSync(path.join(depozit, CALEA_LISTEI), 'utf8')), 'arborele de lucru')
  console.log(`LISTA MONTATE: VERDE · ${Object.keys(veche).length} fișiere exceptate.`)
  return 0
}

export function ruleazaProcesTest(executable, args, { cwd, env, timeout, killTree = false }) {
  return new Promise(gata => {
    const inceput = Date.now()
    const detached = killTree && process.platform !== 'win32'
    const copil = spawn(executable, args, { cwd, env, detached, stdio: ['ignore', 'pipe', 'pipe'] })
    let text = '', stdout = '', error
    copil.stdout.setEncoding('utf8').on('data', bucata => { text += bucata; stdout += bucata })
    copil.stderr.setEncoding('utf8').on('data', bucata => { text += bucata })
    copil.on('error', eroare => { error = eroare.code ?? eroare.message })
    let depasit = false
    const ceas = setTimeout(() => {
      depasit = true
      // Doar arborele acestui test, după numărul lui de proces.
      if (process.platform === 'win32' && copil.pid) spawnSync('taskkill', ['/PID', String(copil.pid), '/T', '/F'], { stdio: 'ignore' })
      else if (detached && copil.pid) {
        try { process.kill(-copil.pid, 'SIGKILL') } catch (error) { if (error.code !== 'ESRCH') throw error }
      }
      else copil.kill('SIGKILL')
    }, timeout)
    copil.on('close', (status, signal) => {
      clearTimeout(ceas)
      gata({ status, signal, depasit, error, stdout, text, secunde: Math.round((Date.now() - inceput) / 1000) })
    })
  })
}

function ruleazaProces(fisier, { radacina = repo, caz, strict = false } = {}) {
  const pregatire = caz === undefined
    ? ['--import', './scripts/prepare-contained-fs-test-probe.mjs']
    : ['--test-reporter', new URL('./proba-regresie.mjs', import.meta.url).href,
      `--test-name-pattern=^${RegExp.escape(caz)}$`]
  if (strict) pregatire.push('--test-reporter', import.meta.url, '--test-reporter-destination', 'stdout',
    '--test-reporter', 'spec', '--test-reporter-destination', 'stderr')
  return ruleazaProcesTest(process.execPath, [
    '--experimental-strip-types', '--experimental-specifier-resolution=node', '--experimental-test-module-mocks',
    ...pregatire, '--test', '--test-concurrency=1', '--', fisier,
  ], { cwd: radacina, timeout: LIMITA_MS })
}

function citesteRezumat(stdout) {
  try {
    const rezumat = JSON.parse(stdout)
    const contoare = [rezumat.passed, rezumat.failed, rezumat.skipped, rezumat.todo, rezumat.cancelled]
    if (contoare.every(n => Number.isSafeInteger(n) && n >= 0)
      && rezumat.tests === contoare.reduce((a, n) => a + n, 0)) return rezumat
  } catch { return null }
  return null
}

async function ruleaza(fisier, cereToateCazurile) {
  const { text, stdout, status, depasit, secunde } = await ruleazaProces(fisier, { strict: true })
  const rezumat = citesteRezumat(stdout)
  const trec = rezumat?.passed ?? -1
  const pica = rezumat?.failed ?? -1
  let incomplet = ''
  if (!depasit) {
    if (!rezumat) incomplet = 'Lipsește rezumatul valid al probelor.'
    else if (rezumat.cancelled || (cereToateCazurile && (rezumat.skipped || rezumat.todo))) {
      incomplet = `Suita nu a rulat integral · ${rezumat.skipped} sărite, ${rezumat.todo} marcate TODO, ${rezumat.cancelled} anulate.`
    }
  }
  const stare = depasit ? 'nu-termina' : status === 0 && pica === 0 && trec > 0 && !incomplet ? 'trece' : 'pica'
  let caz = ''
  if (typeof rezumat?.esec?.nume === 'string') {
    caz = `Cazul „${rezumat.esec.nume}”`
    if (Number.isSafeInteger(rezumat.esec.linie)) caz += `, linia ${rezumat.esec.linie}`
  }
  const eroare = stare === 'trece' ? '' : [caz, incomplet || primaEroare(text)].filter(Boolean).join(' · ')
  return { fisier, stare, trec, pica, secunde, eroare }
}

async function main(argv) {
  if (argv[0] === '--caz-autonom') {
    const [, fisier, caz] = argv
    if (argv.length !== 3 || !fisiereMontate([fisier]).length || !caz
      || fisier.includes('\\') || fisier.split('/').includes('..')) return 2
    const { status, signal, depasit, error, stdout } = await ruleazaProces(fisier, { radacina: process.cwd(), caz })
    console.log(JSON.stringify({ status, signal, depasit, error, stdout }))
    return status === 0 && !depasit && !error ? 0 : 1
  }
  const dupa = nume => { const i = argv.indexOf(`--${nume}`); return i >= 0 ? argv.slice(i + 1) : null }
  if (argv.includes('--lungeste') || argv.includes('--scrie')) { console.error('OPRIT: registrul testelor montate rămâne gol.'); return 1 }
  const reuneste = argv.some(arg => arg === '--reuneste-chitante' || arg.startsWith('--reuneste-chitante='))
  let stricta
  try {
    if (!reuneste) {
      if (argv.some(arg => arg === '--chitanta-stricta' || arg.startsWith('--chitanta-stricta='))) stricta = optiuniChitantaStricta(argv)
      if (argv.includes('--verifica-lista')) return verificaLista(path.resolve(dupa('repo')?.[0] ?? repo))
    }
    const exceptate = Object.keys(citesteLista(readFileSync(LISTA, 'utf8')))
    if (exceptate.length) throw new Error(`Registrul montatelor trebuie să fie gol: ${exceptate.join(', ')}.`)
    if (reuneste) return reunesteChitante(argv)
  } catch (eroare) {
    console.error(`OPRIT: ${eroare.message}`)
    return 1
  }
  const urmarite = spawnSync('git', ['ls-files', 'tests'], { cwd: repo, encoding: 'utf8', maxBuffer: 1 << 28 })
  if (urmarite.status !== 0) { console.error('OPRIT: nu pot citi fișierele urmărite de git.'); return 2 }
  let fisiere = fisiereMontate(urmarite.stdout.split('\n'))
  const toate = fisiere.length
  const felie = dupa('felie')
  if (felie) fisiere = fisiere.filter((_, index) => index % Number(felie[1]) === Number(felie[0]) - 1)
  const doar = dupa('doar')
  if (doar) fisiere = fisiere.filter(fisier => fisier.includes(doar[0]))
  const din = dupa('din')
  if (din || stricta) {
    try {
      fisiere = selecteazaMontate(fisiere, stricta?.lista ?? din[0], Boolean(stricta))
    } catch (eroare) {
      if (!stricta) throw eroare
      console.error(`OPRIT: ${eroare.message}`)
      return 1
    }
  }
  if (!fisiere.length) { console.error('OPRIT: selecția nu conține niciun test montat.'); return 1 }
  console.log(`Teste montate: ${toate}. De rulat acum: ${fisiere.length}.`)
  const dosar = path.join(repo, 'test-results', 'montate')
  mkdirSync(dosar, { recursive: true })
  const chitanta = path.join(dosar, `montate-${new Date().toISOString().replace(/[:.]/gu, '-')}.jsonl`)
  const rezultate = {}
  let index = 0
  for (const fisier of fisiere) {
    index += 1
    const r = await ruleaza(fisier, Boolean(stricta))
    rezultate[fisier] = r
    appendFileSync(chitanta, JSON.stringify(r) + '\n')
    console.log(`${index}/${fisiere.length} ${r.stare} ${r.trec}/${r.pica} ${r.secunde}s ${fisier}${r.eroare ? ' · ' + r.eroare : ''}`)
  }
  const probleme = judeca(rezultate)
  if (probleme.length) {
    for (const rand of probleme) console.error(`OPRIT: ${rand}`)
    console.error(`MONTATE: ROȘU · ${probleme.length} fișiere pică · chitanța: ${chitanta}`)
    return 1
  }
  if (stricta) {
    try {
      scrieChitantaStricta(stricta, Object.values(rezultate))
    } catch (eroare) {
      console.error(`OPRIT: ${eroare.message}`)
      return 1
    }
  }
  console.log(`MONTATE: VERDE · ${fisiere.length} fișiere trec · chitanța: ${chitanta}`)
  return 0
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main(process.argv.slice(2))
