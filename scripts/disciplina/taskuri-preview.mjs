#!/usr/bin/env node
import { createHash } from 'node:crypto'
import { ruleazaGardApeluri } from './plafon-apeluri.mjs'
import { tokenuriRust } from './scrieri-directe.mjs'
import { capatDeclaratie, cereTest, delimitatoriRust, sfarsitTest } from './structura-rust.mjs'

const RADACINA = 'desktop/native/rust/browser-runtime/src'
const LISTA = 'scripts/disciplina/garduri/taskuri-preview.json'
const RADACINA_SPATIU = 'desktop/native/rust/codevalanche-workspace-preview/src'
const LISTA_SPATIU = 'scripts/disciplina/garduri/taskuri-preview-spatiu.json'
const PROXY = `${RADACINA_SPATIU}/proxy.rs`
const SESIUNE_CODEX = 'desktop/native/rust/codevalanche-codex-adapter/src/session.rs'
const LISTA_PROXY = 'scripts/disciplina/garduri/taskuri-preview-proxy.json'
const STARE_PROXY = new Set(['state', 'copy'])
const LANSARI = new Set(['spawn', 'spawn_blocking', 'spawn_local'])
const RUNTIME = new Set(['thread', 'tokio', 'task', 'async_runtime'])
const HANDLE_TOKIO_CURENT = ['tokio', '::', 'runtime', '::', 'Handle', '::', 'current']
const RUTE_LANSARE = new Set([
  'std::thread::spawn', 'tokio::spawn', 'tokio::task::spawn', 'tokio::task::spawn_blocking',
  'tokio::task::spawn_local', 'tauri::async_runtime::spawn', 'tauri::async_runtime::spawn_blocking',
])
const CONFIGURARI_BUILDER = new Set(['name', 'stack_size'])
const IDENTIFICATOR = /^[A-Za-z_]\w*$/u
const FISIER_TEST = /(?:^|\/)(?:tests?|fixtures)\/|(?:^|[/_])tests?\.rs$|\/test_.*\.rs$/u

// These modules own preview capabilities, including their scoped download dispatch.
// The global event pump and generic Rust task launchers have other owners.
const sursa = cale => cale.startsWith(RADACINA + '/') && !FISIER_TEST.test(cale)
  && /^(?:policy\.rs|preview\.rs|preview\/.+\.rs)$/u.test(cale.slice(RADACINA.length + 1))
const sursaImplicita = cale => cale === SESIUNE_CODEX || sursa(cale)
// PreviewService owns the launch token. Its runtime consumes the same token until Stop.
const sursaSpatiu = cale => cale === `${RADACINA_SPATIU}/lib.rs` || cale === `${RADACINA_SPATIU}/runtime.rs`

function inceputLansare(cod, inceputuri, i) {
  if (cod[i - 1] === '::') return RUNTIME.has(cod[i - 2]) ? i - 2 : undefined
  if (cod[i - 1] !== '.') return cod[i - 1] === 'fn' ? undefined : i
  const parantezaHandle = inceputuri.get(i - 2)
  if (cod[i] === 'spawn' && parantezaHandle === i - 3) {
    const inceput = parantezaHandle - HANDLE_TOKIO_CURENT.length
    if (HANDLE_TOKIO_CURENT.every((token, pas) => cod[inceput + pas] === token)) return inceput
  }
  // Recognize an inline thread Builder, without interpreting arbitrary receiver methods.
  let receptor = i - 2
  while (inceputuri.has(receptor)) {
    const paranteza = inceputuri.get(receptor)
    if (cod.slice(paranteza - 3, paranteza).join('') === 'Builder::new') return paranteza - 3
    if (cod[paranteza - 2] !== '.') break
    receptor = paranteza - 3
  }
  return undefined
}

function sfarsitAtribut(cod, delimitatori, i, ultimulDinModul) {
  const intern = cod[i + 1] === '!'
  const deschis = i + (intern ? 2 : 1)
  const inchis = delimitatori.get(deschis)
  if (cod[deschis] !== '[' || inchis === undefined) return i
  const atribut = cod[deschis + 1]
  const test = atribut === 'test' || (atribut === 'cfg' && cereTest(cod, delimitatori, deschis + 3))
    || cod.slice(deschis + 1, deschis + 4).join('') === 'tokio::test'
  if (!test) return inchis
  return intern ? ultimulDinModul : sfarsitTest(cod, delimitatori, inchis + 1)
}

function esteLegaturaProxy(cod, start) {
  const grup = cod[start] === '('
  const primul = grup ? start + 1 : start
  const nume = cod[primul] === 'mut' ? primul + 1 : primul
  return STARE_PROXY.has(cod[nume])
    && (!grup || cod[nume + 1] === ')' || (cod[nume + 1] === ',' && cod[nume + 2] === ')'))
}

function citesteNume(cod, i) {
  const pozitie = cod[i] === 'r' && cod[i + 1] === '#' ? i + 2 : i
  const nume = cod[pozitie] ?? ''
  return IDENTIFICATOR.test(nume) ? { nume, dupa: pozitie + 1 } : undefined
}

function citesteImport(cod, limite, start, importuri, prefix = []) {
  let i = start + Number(cod[start] === '::')
  const ruta = [...prefix]
  for (let segment = citesteNume(cod, i); segment; segment = citesteNume(cod, i)) {
    ruta.push(segment.nume)
    i = segment.dupa
    if (cod[i] !== '::') break
    i++
  }
  if (cod[i] === '{' && limite.has(i)) {
    const capat = limite.get(i)
    for (let j = i + 1; j < capat;) {
      const dupa = citesteImport(cod, limite, j, importuri, ruta)
      if (dupa <= j) break
      j = dupa + Number(cod[dupa] === ',')
    }
    return capat + 1
  }
  if (cod[i] === '*') return i + 1
  if (ruta.at(-1) === 'self') ruta.pop()
  const alias = cod[i] === 'as' ? citesteNume(cod, i + 1) : undefined
  const nume = alias?.nume ?? ruta.at(-1)
  if (nume) {
    if (!importuri.has(nume)) importuri.set(nume, new Set())
    importuri.get(nume).add(ruta.join('::'))
  }
  return alias?.dupa ?? i
}

function legaturaSimpla(cod, i) {
  while (cod[i] === 'mut' || cod[i] === 'ref') i++
  return citesteNume(cod, i)
}

function parametriSimpli(cod, limite, i) {
  let deschis = i + 2
  if (cod[deschis] === '<') {
    let generic = 1
    for (deschis++; deschis < cod.length && generic; deschis = (limite.get(deschis) ?? deschis) + 1) {
      if (cod[deschis] === '<') generic++
      if (cod[deschis] === '>' && cod[deschis - 1] !== '-') generic--
    }
  }
  const capat = limite.get(deschis)
  if (cod[deschis] !== '(' || capat === undefined) return []
  const nume = []
  for (let j = deschis + 1; j < capat; j = (limite.get(j) ?? j) + 1) {
    if (cod[j - 1] !== '(' && cod[j - 1] !== ',') continue
    const legatura = legaturaSimpla(cod, j)
    if (legatura && cod[legatura.dupa] === ':') nume.push(legatura.nume)
  }
  return nume
}

function radacinaStdUmbrita(bloc) {
  for (let curent = bloc; curent; curent = curent.parinte) {
    if (curent.module?.has('std')) return true
    const importuri = curent.importuri.get('std')
    if (importuri) return importuri.size !== 1 || !importuri.has('std')
  }
  return false
}

function modulThreadImportat(bloc, nume) {
  for (let curent = bloc; curent; curent = curent.parinte) {
    if (curent.module?.has(nume)) return false
    const importuri = curent.importuri.get(nume)
    if (importuri) return importuri.size === 1 && importuri.has('std::thread') && !radacinaStdUmbrita(curent)
  }
  return false
}

// Only bind an immutable builder declaration immediately before its use.
function builderLocal(cod, inceputuri, bloc, i) {
  const receptor = i - 2
  if (!IDENTIFICATOR.test(cod[receptor] ?? '')) return undefined
  const atribuire = cod[receptor - 3] === 'let' && IDENTIFICATOR.test(cod[receptor - 2] ?? '')
    && cod[receptor - 1] === '='
  const separator = receptor - (atribuire ? 4 : 1)
  if (cod[separator] !== ';') return undefined

  let inchis = separator - 1
  let deschis = inceputuri.get(inchis)
  while (deschis !== undefined && cod[deschis - 2] === '.' && CONFIGURARI_BUILDER.has(cod[deschis - 1])) {
    inchis = deschis - 3
    deschis = inceputuri.get(inchis)
  }
  if (deschis === undefined || deschis !== inchis - 1
    || cod.slice(deschis - 4, deschis).join(' ') !== ':: Builder :: new') return undefined
  let ruta = deschis - 5
  if (cod.slice(ruta - 2, ruta + 1).join(' ') === 'std :: thread') {
    ruta -= 2
    if (cod[ruta - 1] === '::') ruta--
    else if (radacinaStdUmbrita(bloc)) return undefined
  } else if (!modulThreadImportat(bloc, cod[ruta])) {
    return undefined
  }
  if (cod[ruta - 3] !== 'let' || cod[ruta - 2] !== cod[receptor] || cod[ruta - 1] !== '=') return undefined
  return { receptor, declaratie: cod.slice(ruta - 3, separator) }
}

// A use item is visible throughout its block. A child module has its own imports.
function legaturiLansare(cod, limite, inceputuri, includeBuilderi) {
  const radacina = { capat: cod.length, importuri: new Map(), locale: new Map() }
  const blocuri = [radacina], parametri = new Map(), apeluri = [], apeluriBuilder = []
  for (let i = 0; i < cod.length; i++) {
    while (blocuri.length > 1 && i >= blocuri.at(-1).capat) blocuri.pop()
    let bloc = blocuri.at(-1)
    if (cod[i] === '{' && limite.has(i)) {
      const modul = cod[i - 2] === 'mod' || cod.slice(i - 4, i - 1).join(' ') === 'mod r #'
      const parinte = modul ? undefined : bloc
      bloc = { capat: limite.get(i), parinte, importuri: new Map(), locale: parametri.get(i) ?? new Map() }
      blocuri.push(bloc)
    }
    if (cod[i] === '#') {
      i = sfarsitAtribut(cod, limite, i, bloc.capat)
    } else if (cod[i] === 'use') {
      citesteImport(cod, limite, i + 1, bloc.importuri)
      i = capatDeclaratie(cod, limite, i + 1, false)
    } else if (includeBuilderi && cod[i] === 'mod') {
      const modul = citesteNume(cod, i + 1)
      if (modul) (bloc.module ??= new Set()).add(modul.nume)
    } else if (cod[i] === 'fn' && IDENTIFICATOR.test(cod[i + 1] ?? '')) {
      const capat = capatDeclaratie(cod, limite, i + 2, true)
      if (cod[capat] === '{') parametri.set(capat, new Map(parametriSimpli(cod, limite, i).map(nume => [nume, capat])))
    } else if (cod[i] === 'let') {
      const nume = legaturaSimpla(cod, i + 1)?.nume
      if (nume && !bloc.locale.has(nume)) bloc.locale.set(nume, capatDeclaratie(cod, limite, i + 1, false))
    } else if (cod[i + 1] === '(' && IDENTIFICATOR.test(cod[i])) {
      const brut = cod[i - 2] === 'r' && cod[i - 1] === '#'
      if (!['fn', '.', '::'].includes(cod[i - (brut ? 3 : 1)])) apeluri.push({ i, bloc, nume: cod[i] })
      if (includeBuilderi && cod[i] === 'spawn' && cod[i - 1] === '.') apeluriBuilder.push({ i, bloc })
    }
  }
  const lansari = new Map()
  for (const { i, bloc, nume } of apeluri) {
    for (let curent = bloc; curent; curent = curent.parinte) {
      if ((curent.locale.get(nume) ?? Infinity) < i) break
      const importuri = curent.importuri.get(nume)
      if (!importuri) continue
      const rute = [...importuri].filter(ruta => RUTE_LANSARE.has(ruta)).sort()
      if (rute.length) lansari.set(i, rute)
      break
    }
  }
  const builderi = new Map()
  for (const { i, bloc } of apeluriBuilder) {
    const legatura = builderLocal(cod, inceputuri, bloc, i)
    if (legatura) builderi.set(i, legatura)
  }
  return { aliasuri: lansari, builderi }
}

export function masoaraTaskuriPreview(cale, text) {
  const proxy = cale === PROXY
  if (!sursaImplicita(cale) && !sursaSpatiu(cale) && !proxy) return []
  const tokens = tokenuriRust(text), cod = tokens.map(token => token.text)
  const { sfarsituri, inceputuri } = delimitatoriRust(cod)
  const { aliasuri, builderi } = legaturiLansare(cod, sfarsituri, inceputuri, !proxy)
  const functii = [], blocuri = [], lansari = []
  for (let i = 0; i < cod.length; i++) {
    while (functii.length && i > functii.at(-1).capat) functii.pop()
    while (blocuri.length && i >= blocuri.at(-1)) blocuri.pop()
    if (cod[i] === '{' && sfarsituri.has(i)) blocuri.push(sfarsituri.get(i))
    if (cod[i] === '#') {
      i = sfarsitAtribut(cod, sfarsituri, i, blocuri.at(-1) ?? cod.length)
      continue
    }
    if (cod[i] === 'fn' && /^[A-Za-z_]\w*$/u.test(cod[i + 1] ?? '')) {
      const corp = capatDeclaratie(cod, sfarsituri, i + 2, true)
      if (cod[corp] === '{' && sfarsituri.has(corp)) {
        functii.push({ capat: sfarsituri.get(corp), nume: cod[i + 1], semnatura: cod.slice(i, corp), legaturi: [] })
      }
    }
    const functie = functii.at(-1)
    // The proxy's listener and handler both capture state bound before their spawn.
    const pornesteProxy = proxy && functie?.nume === 'from_listener_target'
    if (pornesteProxy && cod[i] === 'let' && esteLegaturaProxy(cod, i + 1)) {
      const capat = capatDeclaratie(cod, sfarsituri, i + 1, false)
      functie.legaturi.push(cod.slice(i, capat + 1))
    }
    const direct = LANSARI.has(cod[i])
    const rute = direct ? undefined : aliasuri.get(i)
    if ((!rute && !direct) || cod[i + 1] !== '(' || !sfarsituri.has(i + 1)) continue
    const builder = builderi.get(i)
    const start = builder?.receptor ?? inceputLansare(cod, inceputuri, i)
    if (start === undefined) continue
    const apel = cod.slice(start, sfarsituri.get(i + 1) + 1)
    const amprenta = [functii.map(f => f.semnatura), apel]
    if (pornesteProxy) amprenta.push(functie.legaturi)
    if (rute) amprenta.push(rute)
    if (builder) amprenta.push(builder.declaratie)
    const id = createHash('sha256').update(JSON.stringify(amprenta)).digest('hex').slice(0, 20)
    const rand = text.slice(0, tokens[i].inceput).split('\n').length
    lansari.push({ cale, rand, functie: functie?.nume, cheie: [cale, cod[i], id].join('|') })
  }
  return lansari
}

const domenii = new Map([
  ['--spatiu', { lista: LISTA_SPATIU, schema: 'codevalanche.disciplina-taskuri-preview-spatiu@1', radacini: [RADACINA_SPATIU], sursa: sursaSpatiu, nume: 'preview ale spațiului' }],
  ['--proxy', { lista: LISTA_PROXY, schema: 'codevalanche.disciplina-taskuri-preview-proxy@1', radacini: [PROXY], sursa: cale => cale === PROXY, nume: 'ale proxy-ului preview' }],
])
const optiune = process.argv.find(arg => domenii.has(arg))
const configuratie = domenii.get(optiune) ?? {
  lista: LISTA, schema: 'codevalanche.disciplina-taskuri-preview@1', radacini: [RADACINA, SESIUNE_CODEX], sursa: sursaImplicita, nume: 'preview',
}
const { nume, ...domeniu } = configuratie
ruleazaGardApeluri(import.meta.url, {
  ...domeniu, cuvant: 'spawn', masoara: masoaraTaskuriPreview,
  titlu: `Lansări de taskuri ${optiune ? nume : 'preview și Codex'}`, subiect: `taskurilor ${nume}`,
  mesajNou: ({ cale, rand, functie }) => `lansare directă de task ${cale === SESIUNE_CODEX ? 'Codex' : nume} în ${cale}:${rand} (${functie ?? 'modul'}). Folosește o intrare cu tokenul sesiunii.`,
  mesajScade: `scade lista pentru lansările ${nume} eliminate cu taskuri-preview.mjs${optiune ? ` ${optiune}` : ''} --scrie.`,
})
