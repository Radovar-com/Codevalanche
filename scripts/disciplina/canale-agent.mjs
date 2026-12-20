#!/usr/bin/env node
// P15 (execuția 36): inventarul cozilor și canalelor de pe traseele native de agent.
//
//   node scripts/disciplina/canale-agent.mjs [--fata-de <commit>] [--schelet]
//
// Fiecare constructor de canal sau de coadă (VecDeque, BinaryHeap) din codul de producție al
// rădăcinilor de mai jos trebuie să aibă o intrare în garduri/canale-agent.json cu plafonul și
// politica de suprasarcină. Un canal fără plafon (mpsc::channel, unbounded...) e oprit mereu, fără
// excepții. O intrare care nu mai corespunde codului e oprită și ea, ca inventarul să rămână adevărat.
// Cheia include argumentele constructorului: o capacitate schimbată cere o intrare nouă.
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { tokenuriRust } from './scrieri-directe.mjs'
import { capatDeclaratie, cereTest, delimitatoriRust, sfarsitTest } from './structura-rust.mjs'

const NATIV = 'desktop/native/rust/'
const RUNTIME = NATIV + 'codevalanche-agent-runtime/src/'
const RADACINI = [
  'desktop/src-tauri/src/proxy/bodies.rs',
  'desktop/src-tauri/src/native_route_extensions/acp_connections.rs',
  NATIV + 'codevalanche-deepseek-launcher/src/native',
  ...['probe.rs', 'dedicated_probe.rs', 'user_antigravity.rs'].map(file => RUNTIME + 'acp_setup/' + file),
  ...['actors', 'runtime', 'sse', 'http/runs', 'opencode/http.rs', 'workspace/queue_tick.rs'].map(cale => RUNTIME + cale),
  ...['agent-process', 'agent-durable-writer', 'agent-control', 'codex-adapter', 'claude-adapter', 'acp-client']
    .map(crate => NATIV + 'codevalanche-' + crate + '/src'),
]
const FISIER_TEST = /(?:^|\/)(?:(?:[^/]+[_-])?tests?|__tests__|benches|examples|fixtures?|test_support)\/|(?:^|[/_.-])tests?\.rs$/u
const numeRust = /^[A-Za-z_]\w*$/u
const constructori = new Set([
  'std::sync::mpsc::channel',
  'std::sync::mpmc::channel',
  'tokio::sync::mpsc::unbounded_channel',
  'futures::channel::mpsc::unbounded',
  'futures_channel::mpsc::unbounded',
  'async_channel::unbounded',
  'crossbeam_channel::unbounded',
  'crossbeam::channel::unbounded',
  'flume::unbounded',
])

export function sursaCanaleAgent(cale) {
  return cale.endsWith('.rs') && !FISIER_TEST.test(cale)
    && RADACINI.some(radacina => cale === radacina || cale.startsWith(radacina + '/'))
}

function codProductie(tokens) {
  const cod = tokens.map(token => token.text)
  const { sfarsituri } = delimitatoriRust(cod)
  const productie = []
  for (let i = 0; i < cod.length; i++) {
    if (cod[i] !== '#') {
      productie.push(tokens[i])
      continue
    }
    const intern = cod[i + 1] === '!'
    const inceput = i + (intern ? 2 : 1)
    const sfarsit = sfarsituri.get(inceput)
    if (cod[inceput] !== '[' || sfarsit === undefined) continue
    const atribut = cod.slice(inceput + 1, sfarsit).join('')
    const doarTest = (cod[inceput + 1] === 'cfg' && cod[inceput + 2] === '('
      && cereTest(cod, sfarsituri, inceput + 3)) || /^(?:(?:tokio|async_std)::)?test(?:\(.*\))?$/u.test(atribut)
    if (doarTest && intern) return []
    i = doarTest ? sfarsitTest(cod, sfarsituri, sfarsit + 1) : sfarsit
  }
  return productie
}

function citesteCale(cod, i) {
  const parti = [cod[i++]]
  for (;;) {
    // `VecDeque::<T>::new`: argumentele de tip din mijlocul căii nu ascund constructorul.
    const generic = cod[i] === '::' && cod[i + 1] === '<' ? argumenteTip(cod, i) : i
    if (generic !== i && cod[generic] === '::' && numeRust.test(cod[generic + 1] ?? '')) i = generic
    if (cod[i] !== '::' || !numeRust.test(cod[i + 1] ?? '')) break
    parti.push(cod[i + 1])
    i += 2
  }
  return { parti, dupa: i }
}

/** Canale cu capacitate dată la construire: primul argument e plafonul. */
const cuPlafon = new Set([
  'std::sync::mpsc::sync_channel',
  'tokio::sync::mpsc::channel',
  'tokio::sync::broadcast::channel',
  'futures::channel::mpsc::channel',
  'futures_channel::mpsc::channel',
  'async_channel::bounded',
  'crossbeam_channel::bounded',
  'crossbeam::channel::bounded',
  'flume::bounded',
])
/** Cozi în memorie: plafonul lor e impus de codul care le umple; inventarul spune unde. */
const cozi = new Set(['VecDeque', 'BinaryHeap'].flatMap(tip =>
  ['new', 'with_capacity', 'from', 'from_iter', 'default'].map(fn => `std::collections::${tip}::${fn}`)))

const fabrici = [
  ...constructori,
  ...cuPlafon,
  ...[...cozi].map(fn => fn.slice(0, fn.lastIndexOf('::'))),
]

function califica(parti, cauta) {
  const rezolvate = new Set()
  while (!rezolvate.has(parti[0])) {
    const [primul, ...ramase] = parti
    const alias = cauta(primul)
    if (!alias) break
    rezolvate.add(primul)
    parti = [...alias.split('::'), ...ramase]
  }
  return parti.join('::')
}

function citesteImport(cod, start, aliasuri, cauta, prefix = []) {
  let i = start + Number(cod[start] === '::')
  const { parti, dupa } = numeRust.test(cod[i] ?? '') ? citesteCale(cod, i) : { parti: [], dupa: i }
  const cale = [...prefix, ...parti]
  i = dupa + Number(cod[dupa] === '::')
  if (cod[i] === '{') {
    for (i++; i < cod.length && !['}', ';'].includes(cod[i]);) {
      const sfarsit = citesteImport(cod, i, aliasuri, cauta, cale)
      if (sfarsit <= i) break
      i = sfarsit + Number(cod[sfarsit] === ',')
    }
    return i + Number(cod[i] === '}')
  }
  if (cale.at(-1) === 'self') cale.pop()
  const nume = cale.at(-1)
  if (cod[i] === '*') {
    const modul = califica(cale, cauta)
    for (const fabrica of fabrici) {
      const sfarsit = fabrica.lastIndexOf('::')
      if (fabrica.slice(0, sfarsit) === modul) aliasuri.set(fabrica.slice(sfarsit + 2), fabrica)
    }
    return i + 1
  }
  if (cod[i] === 'as') {
    aliasuri.set(cod[i + 1], cale.join('::'))
    return i + 2
  }
  if (nume) aliasuri.set(nume, cale.join('::'))
  return i
}

function argumenteTip(cod, i) {
  if (cod[i] !== '::' || cod[i + 1] !== '<') return i
  let nivel = 0
  for (let j = i + 1; j < cod.length; j++) {
    if (cod[j] === '<') nivel++
    if (cod[j] === '>' && cod[j - 1] !== '-' && --nivel === 0) return j + 1
  }
  return i
}

/** Constructorii de canale fără plafon (ce oprește poarta fără excepție). */
export function masoaraCanaleRust(cale, text) {
  return masoara(cale, text, constructori)
}

/** Toate canalele și cozile, fiecare cu felul ei: `fara-plafon`, `cu-plafon` sau `coada`. */
export function masoaraCoziRust(cale, text) {
  return masoara(cale, text, new Set([...constructori, ...cuPlafon, ...cozi])).map(gasit => ({
    ...gasit,
    fel: constructori.has(gasit.metoda) ? 'fara-plafon' : cuPlafon.has(gasit.metoda) ? 'cu-plafon' : 'coada',
  }))
}

function masoara(cale, text, cautate) {
  const tokens = codProductie(tokenuriRust(text))
  const cod = tokens.map(token => token.text)
  const { sfarsituri } = delimitatoriRust(cod)
  // Limite numerice locale, inclusiv 1_024. Nu evaluăm expresii Rust
  // și nu atribuim o valoare dacă mai multe definiții au același nume.
  const limite = new Map()
  for (let i = 0; i < cod.length; i++) {
    if (cod[i] !== 'const' || cod[i + 2] !== ':' || cod[i + 3] !== 'usize' || cod[i + 4] !== '=') continue
    const nume = cod[i + 1]
    const capat = cod.indexOf(';', i + 5)
    const valoare = cod.slice(i + 5, capat).join('')
    limite.set(nume, !limite.has(nume) && /^\d[\d_]*$/u.test(valoare) ? Number(valoare.replaceAll('_', '')) : null)
  }
  const importuri = new Map(), numeCorp = new Map(), domenii = [-1]
  function importuriDomeniu() {
    const domeniu = domenii.at(-1)
    if (!importuri.has(domeniu)) importuri.set(domeniu, new Map())
    return importuri.get(domeniu)
  }
  function cautaImport(nume, cadre) {
    const domeniu = cadre.findLast(start => importuri.get(start)?.has(nume))
    return importuri.get(domeniu)?.get(nume)
  }
  for (let i = 0; i < cod.length; i++) {
    if (cod[i] === 'use') {
      i = citesteImport(cod, i + 1, importuriDomeniu(), nume => cautaImport(nume, domenii)) - 1
    } else if (['fn', 'mod', 'impl', 'trait'].includes(cod[i])) {
      const corp = capatDeclaratie(cod, sfarsituri, i + 1, true)
      if (cod[corp] === '{') numeCorp.set(corp, cod.slice(i, corp).slice(0, 2).join(' '))
    } else if (cod[i] === '{') domenii.push(i)
    else if (cod[i] === '}') domenii.pop()
  }

  const gasite = [], domeniiApel = [{ start: -1, instructiune: 0 }]
  for (let i = 0; i < cod.length; i++) {
    if (cod[i] === 'use') {
      i = capatDeclaratie(cod, sfarsituri, i + 1, false)
      domeniiApel.at(-1).instructiune = i + 1
      continue
    }
    if (cod[i] === '{') domeniiApel.push({ start: i, instructiune: i + 1 })
    if (cod[i] === '}') domeniiApel.pop()
    if (cod[i] === ';' || cod[i] === '}') domeniiApel.at(-1).instructiune = i + 1
    if (!numeRust.test(cod[i] ?? '') || cod[i - 1] === '.') continue

    const { parti, dupa } = citesteCale(cod, i)
    const paranteza = argumenteTip(cod, dupa)
    if (cod[paranteza] !== '(' || !sfarsituri.has(paranteza)) {
      i = dupa - 1
      continue
    }
    const metoda = califica(parti, nume => cautaImport(nume, domeniiApel.map(({ start }) => start)))
    if (!cautate.has(metoda)) {
      i = dupa - 1
      continue
    }
    const proprietar = domeniiApel.map(({ start }) => numeCorp.get(start)).filter(Boolean)
    const inceput = cod.slice(domeniiApel.at(-1).instructiune, i)
    const egal = inceput.indexOf('=')
    const legare = inceput[0] === 'let' && egal !== -1 ? inceput.slice(0, egal) : []
    const segment = cod.slice(dupa, sfarsituri.get(paranteza) + 1)
    const id = createHash('sha256').update(JSON.stringify([proprietar, legare, segment])).digest('hex').slice(0, 20)
    const rand = text.slice(0, tokens[i].inceput).split('\n').length
    const argument = cod.slice(paranteza + 1, sfarsituri.get(paranteza)).join('')
    gasite.push({ cale, rand, metoda, argument, limitaLocala: limite.get(argument.split(',')[0]), cheie: [cale, metoda, id].join('|') })
    i = dupa - 1
  }
  return gasite
}

/** Ce poate face un traseu când plafonul e atins. */
export const POLITICI = {
  asteapta: 'producătorul așteaptă loc (presiune înapoi); oprirea rulării îl eliberează',
  refuza: 'trimiterea e refuzată pe loc (try_send / eroare către apelant), nimic nu crește',
  'arunca-vechi': 'cel mai vechi element e scos ca să intre cel nou',
  'arunca-nou': 'elementul nou e lăsat deoparte, cele vechi rămân',
  'un-raspuns': 'canal de un singur răspuns: un producător, un mesaj, plafon 1',
}
const SCHEMA = 'codevalanche.disciplina-canale-agent@2'
const LISTA = 'scripts/disciplina/garduri/canale-agent.json'

/** Verdictul porții pentru ce s-a găsit în cod față de inventar. Fără efecte, ca să poată fi testat. */
export function verificaInventar(gasite, lista) {
  const opriri = []
  if (lista?.schema !== SCHEMA || !lista.inventar || typeof lista.inventar !== 'object' || Array.isArray(lista.inventar)) {
    return { opriri: [`inventarul ${LISTA} nu are forma ${SCHEMA}.`], lipsa: [] }
  }
  const vazute = new Map()
  for (const gasit of gasite) vazute.set(gasit.cheie, (vazute.get(gasit.cheie) ?? 0) + 1)
  const lipsa = []
  for (const gasit of gasite) {
    const unde = `${gasit.cale}:${gasit.rand} (${gasit.metoda})`
    if (gasit.fel === 'fara-plafon') {
      opriri.push(`canal fără plafon în ${unde}. Alege capacitatea (sync_channel/bounded) și politica de suprasarcină.`)
      continue
    }
    const intrare = lista.inventar[gasit.cheie]
    if (!intrare) {
      opriri.push(`${gasit.fel === 'coada' ? 'coadă' : 'canal'} fără intrare în inventar: ${unde}, cheia ${gasit.cheie}.`)
      lipsa.push(gasit)
      continue
    }
    if (!Number.isSafeInteger(intrare.plafon) || intrare.plafon < 1) opriri.push(`intrarea ${gasit.cheie} nu are un plafon întreg pozitiv.`)
    if (!Object.hasOwn(POLITICI, intrare.suprasarcina)) opriri.push(`intrarea ${gasit.cheie} nu are o politică de suprasarcină cunoscută (${Object.keys(POLITICI).join(', ')}).`)
    if (typeof intrare.motiv !== 'string' || intrare.motiv.trim().length < 10) opriri.push(`intrarea ${gasit.cheie} nu spune ce transportă și unde e impus plafonul (motiv).`)
    const literal = /^\d[\d_]*$/u.test(gasit.argument.split(',')[0] ?? '') ? Number(gasit.argument.split(',')[0].replaceAll('_', '')) : gasit.limitaLocala ?? null
    if (gasit.fel === 'cu-plafon' && literal !== null && literal !== intrare.plafon) {
      opriri.push(`intrarea ${gasit.cheie} spune plafonul ${intrare.plafon}, codul construiește ${literal}.`)
    }
    if (intrare.suprasarcina === 'un-raspuns' && intrare.plafon !== 1) opriri.push(`intrarea ${gasit.cheie}: un canal de un singur răspuns are plafonul 1.`)
    if ((vazute.get(gasit.cheie) ?? 0) > 1) opriri.push(`cheia ${gasit.cheie} apare de ${vazute.get(gasit.cheie)} ori; numește legările diferit.`)
  }
  for (const cheie of Object.keys(lista.inventar)) {
    if (!vazute.has(cheie)) opriri.push(`intrarea ${cheie} nu mai corespunde niciunui constructor; scoate-o din inventar.`)
  }
  return { opriri: [...new Set(opriri)], lipsa }
}

function inventariazaCod(repo) {
  const cai = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...RADACINI], {
    cwd: repo, encoding: 'utf8', maxBuffer: 32 << 20,
  }).split('\0').filter(Boolean).filter(sursaCanaleAgent)
  return [...new Set(cai)].flatMap(cale => {
    let text
    try { text = readFileSync(path.join(repo, cale), 'utf8') } catch { return [] }
    return masoaraCoziRust(cale, text)
  })
}

function main(argv) {
  const repo = path.resolve(argv.includes('--repo') ? argv[argv.indexOf('--repo') + 1] : fileURLToPath(new URL('../..', import.meta.url)))
  const gasite = inventariazaCod(repo)
  const lista = JSON.parse(readFileSync(path.join(repo, LISTA), 'utf8'))
  const { opriri, lipsa } = verificaInventar(gasite, lista)
  if (argv.includes('--schelet')) {
    console.log(JSON.stringify(Object.fromEntries(lipsa.map(g => [g.cheie, { plafon: null, suprasarcina: null, motiv: `${g.cale}:${g.rand} ${g.metoda}(${g.argument})` }])), null, 1))
  }
  for (const oprire of opriri) console.error(`OPRIT: ${oprire}`)
  const fel = f => gasite.filter(g => g.fel === f).length
  console.log(`Cozi și canale pe traseele native de agent: ${gasite.length} inventariate (${fel('cu-plafon')} canale cu plafon, ${fel('coada')} cozi, ${fel('fara-plafon')} fără plafon), ${opriri.length} opriri.`)
  return opriri.length ? 1 : 0
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2))
  } catch (error) {
    console.error(`OPRIT: gardul cozilor și canalelor de agent: ${error.message.split('\n')[0]}`)
    process.exitCode = 1
  }
}
