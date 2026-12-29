#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { lstatSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { cheiApeluri, comparaPlafon } from './fs-sync-ui.mjs'
import { tokenuriRust } from './scrieri-directe.mjs'
import { capatDeclaratie, cereTest, delimitatoriRust, sfarsitTest } from './structura-rust.mjs'

const TEST = /(?:^|\/)(?:tests?|__tests__|test_support|test-fixtures|benches|examples|fixtures?|vendor|target)\/|(?:^|[/_.-])tests?\.rs$/u
const AUTORITATE = /^(?:desktop\/domains\/settings\/src\/|desktop\/native\/rust\/codevalanche-safe-reset\/src\/)/u
const PORTURI = new Set([
  'desktop/native/rust/codevalanche-native-host/src/desktop_diagnostic_collector.rs',
  'desktop/src-tauri/src/native_route_diagnostic_export.rs',
  'desktop/native/rust/codevalanche-store/src/import/catalog.rs',
])
const MOBILE = 'desktop/src-tauri/src/commands/authorities/mobile_bridge/access_preferences.rs'
const GEMINI = 'desktop/native/rust/codevalanche-agent-runtime/src/http/metadata/gemini_settings.rs'
const GEMINI_SHELL = 'desktop/src-tauri/src/native_composition/agents_owners_gemini.rs'
const CLAUDE = 'desktop/native/rust/codevalanche-claude-adapter/src/launch.rs'
const GEMINI_SYSTEM = new Set([
  '/Library/Application Support/GeminiCli/settings.json',
  'C:\\ProgramData\\gemini-cli\\settings.json',
  '/etc/gemini-cli/settings.json',
])
const CORPURI = new Set(['fn', 'mod', 'impl', 'trait'])
const LIMITE = new Set([';', '{', '}', '=>', '='])
const sursa = cale => /^desktop\/.*\.rs$/u.test(cale)
  && !TEST.test(cale) && !AUTORITATE.test(cale) && !PORTURI.has(cale)

function literalRust(token) {
  const brut = /^(?:br|r)(#*)"([\s\S]*)"\1$/u.exec(token)
  if (brut) return brut[2]
  const sir = /^b?"([\s\S]*)"$/u.exec(token)
  return sir?.[1].replace(/\\(?:\r?\n\s*|x([\da-f]{2})|u\{([\da-f_]{1,11})\}|(["'\\0nrt]))/giu,
    (_, ascii, unicode, special) => {
      if (ascii) return String.fromCodePoint(Number.parseInt(ascii, 16))
      if (unicode) return String.fromCodePoint(Number.parseInt(unicode.replaceAll('_', ''), 16))
      return ({ 0: '\0', n: '\n', r: '\r', t: '\t' })[special] ?? special ?? ''
    })
}

function altaConfiguratie(cale, literal, context, proprietar) {
  // Mobile Bridge owns <profile>/mobile-bridge/settings.json, not the application document.
  if (cale === MOBILE) return literal === 'settings.json'
    && context.endsWith('user_data_path.join("mobile-bridge").join(')
  // Gemini CLI's platform, user and repository documents are owned by the provider.
  if (cale === GEMINI) return GEMINI_SYSTEM.has(literal) || (literal === 'settings.json'
    && (/join\(&gemini_dir,$/u.test(context) || /join\(&join\(workspace_root,"\.gemini",platform\),$/u.test(context)))
  if (cale === GEMINI_SHELL) return literal === 'settings.json'
    && (context.endsWith('workspace.join(".gemini").join(')
      || (proprietar === 'fn selected_auth_type' && context.endsWith('root.join(')))
  // Claude Code's own user and project documents, only read, to learn whether the person set a value there.
  if (cale === CLAUDE) return literal === 'settings.json' && proprietar === 'fn wait_for_the_person'
    && (context.endsWith('own.map(|own|own.join(') || context.endsWith('.chain([project.join('))
  return false
}

export function masoaraSetari(cale, text) {
  if (!sursa(cale)) return []
  const tokens = tokenuriRust(text)
  const cod = tokens.map(token => token.text)
  const { sfarsituri } = delimitatoriRust(cod)
  const numeCorp = new Map(), corpuri = [], gasite = []
  for (let i = 0; i < cod.length; i++) {
    if (cod[i] === '#') {
      const intern = cod[i + 1] === '!'
      const inceput = i + (intern ? 2 : 1), sfarsit = sfarsituri.get(inceput)
      if (cod[inceput] !== '[' || sfarsit === undefined) continue
      const atribut = cod.slice(inceput + 1, sfarsit).join('')
      const doarTest = (cod[inceput + 1] === 'cfg' && cod[inceput + 2] === '('
        && cereTest(cod, sfarsituri, inceput + 3)) || /^(?:(?:tokio|async_std)::)?test(?:\(.*\))?$/u.test(atribut)
      if (doarTest && intern && !corpuri.length) break
      i = doarTest ? (intern ? corpuri.at(-1).capat - 1 : sfarsitTest(cod, sfarsituri, sfarsit + 1)) : sfarsit
      continue
    }
    if (CORPURI.has(cod[i]) && (cod[i] === 'impl' || /^\w+$/u.test(cod[i + 1] ?? ''))) {
      const capat = capatDeclaratie(cod, sfarsituri, i + 1, true)
      if (cod[capat] === '{' && !numeCorp.has(capat)) {
        numeCorp.set(capat, cod[i] + ' ' + (cod[i] === 'impl' ? cod.slice(i + 1, capat).join(' ') : cod[i + 1]))
      }
    }
    if (cod[i] === '{') corpuri.push({ nume: numeCorp.get(i), capat: sfarsituri.get(i) })
    if (cod[i] === '}') corpuri.pop()
    const literal = literalRust(cod[i])
    if (!literal || !/(?:^|[\\/])settings\.json$/iu.test(literal)) continue
    const proprietari = corpuri.map(corp => corp.nume).filter(Boolean)
    const prefix = cod.slice(Math.max(0, i - 16), i)
    const expresie = prefix.slice(prefix.findLastIndex(token => LIMITE.has(token)) + 1)
    if (altaConfiguratie(cale, literal, expresie.join(''), proprietari.at(-1))) continue
    const rand = text.slice(0, tokens[i].inceput).split('\n').length
    gasite.push({ cale, rand, cheie: JSON.stringify([cale, proprietari, expresie, literal]) })
  }
  return gasite
}

function main(argv) {
  if (argv.length !== 2 || argv[0] !== '--fata-de') {
    throw new Error('folosiți --fata-de <revizie> din rădăcina depozitului')
  }
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 32 << 20 })
  const baza = git('rev-parse', '--verify', '--end-of-options', argv[1] + '^{commit}').trim()
  const schimbari = git('diff', '--name-status', '--no-renames', '--diff-filter=AMT', '-z', baza, '--', 'desktop')
    .split('\0').filter(Boolean)
  const noi = []
  for (let i = 0; i < schimbari.length; i += 2) {
    const [stare, cale] = schimbari.slice(i, i + 2)
    if (!sursa(cale)) continue
    if (!lstatSync(cale).isFile()) throw new Error('sursă Rust neregulată: ' + cale)
    const curente = masoaraSetari(cale, readFileSync(cale, 'utf8'))
    if (!curente.length) continue
    const vechi = stare === 'A' ? [] : masoaraSetari(cale, git('show', baza + ':' + cale))
    noi.push(...comparaPlafon(curente, cheiApeluri(vechi)).noi)
  }
  for (const { cale, rand } of noi) {
    console.error('OPRIT: acces nou direct la settings.json în ' + cale + ':' + rand + '. Folosiți SettingsStore.')
  }
  console.log('Calea setărilor: ' + noi.length + ' utilizări noi în afara autorității.')
  return Number(noi.length > 0)
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2))
  } catch (error) {
    console.error('OPRIT: garda căii setărilor: ' + error.message.split('\n')[0])
    process.exitCode = 1
  }
}
