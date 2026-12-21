#!/usr/bin/env node
// P34: launches outside the common Windows process entry points can only decrease.
import { bazaRebazata } from './gard-nou.mjs'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { maskCommentsAndStrings } from '../platform-boundary-check.mjs'
import { tokenuriRust } from './scrieri-directe.mjs'
import { verificaRepo as verificaInventarLansari } from './inventar-lansari.mjs'

const ROOTS = ['app', 'components', 'desktop', 'hooks', 'lib', 'src', 'web-remote']
const LISTA = 'scripts/disciplina/porniri-shell.json'
const SCHEMA = 'codevalanche.disciplina-porniri-shell@2'
const CANDIDATE = 'child_process|node-pty|execa|cross-spawn|Command|CreateProcess|ShellExecute|cmd\\.exe|shell:|taskkill'
const TIPAR = /cmd\.exe|shell:\s*true|"taskkill"|'taskkill'/giu
const NODE_PROCESS = new Set(['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork'])
const RUST_PROCESS = new Set(['spawn', 'status', 'output'])
const WINDOWS_API = /^(?:CreateProcess(?:AsUser|WithLogon|WithToken)?[AW]|ShellExecute(?:Ex)?[AW])$/u
const SHELL = /(?:^|[\\/"'\s])(?:cmd|powershell|pwsh|taskkill)(?:\.exe)?(?:$|["'\s])/iu
const POSIX_EXECUTABLE = /^(?:\/(?:usr\/)?s?bin\/|\/System\/Library\/)/u
const BACKGROUND_PROCESS = 'lib/desktop/platform/codevalancheBackgroundProcess.ts'
const EXACT = new Map([
  [BACKGROUND_PROCESS, new Map([
    ['spawnCodevalancheBackgroundProcess', 'spawn'],
    ['readCodevalancheBackgroundProcess', 'execFile'],
  ])],
  ['lib/desktop/codevalancheUnixProcessGroupGuard.ts', new Map([['spawnCodevalancheGuardedHarnessChild', 'spawn']])],
  ['desktop/native/rust/engine-host/codevalanche-engine-control/src/contained_spawn.rs', new Map([['spawn', 'CreateProcessW']])],
  ['desktop/native/rust/process-supervisor/src/main.rs', new Map([['run', 'CreateProcessW']])],
  // P34 (execuție 36): the installer and the recovery executor, outside the app's package identity.
  ['desktop/native/rust/process-supervisor/src/windows_package_breakaway.rs', new Map([['create_outside_package', 'CreateProcessW']])],
  ['desktop/src-tauri/src/contained_process.rs', new Map([['create_suspended_inner', 'CreateProcessW']])],
  ['desktop/native/rust/pty-host/codevalanche-pty-host/src/conpty.rs', new Map([['spawn', 'CreateProcessW']])],
  ['desktop/native/rust/updater-verification/codevalanche-updater-verification/src/process_creation.rs', new Map([['shell_execute', 'ShellExecuteExW']])],
])
const NATIVE = 'desktop/native/rust/'
const TAURI = 'desktop/src-tauri/src/'
const CONTAINED_RUST = new Set([
  TAURI + 'contained_process.rs',
  TAURI + 'contained_process_guardian.rs',
  TAURI + 'platform/contained_process.rs',
  TAURI + 'platform/contained_process_gate.rs',
  TAURI + 'platform/contained_process_posix.rs',
])
const NON_PRODUCT_TARGETS = [
  [NATIVE + 'codevalanche-agent-runtime/examples/', NATIVE + 'codevalanche-agent-runtime/Cargo.toml'],
  [NATIVE + 'kernel/codevalanche-text-core/examples/', NATIVE + 'kernel/codevalanche-text-core/Cargo.toml'],
]
const MODULE_DECLARATIONS = new Map([
  [TAURI + 'contained_process_guardian.rs', [
    [TAURI + 'contained_process.rs', /#\[cfg\(unix\)\]\s*#\[path\s*=\s*"contained_process_guardian\.rs"\]\s*mod guardian\s*;/u],
  ]],
  [TAURI + 'platform/contained_process.rs', [
    [TAURI + 'contained_process.rs', /#\[cfg\(not\(windows\)\)\]\s*#\[path\s*=\s*"platform\/contained_process\.rs"\]\s*mod platform\s*;/u],
  ]],
  [TAURI + 'commands/authorities/update_handoff_tests/lifecycle.rs', [
    [TAURI + 'commands/authorities/update_handoff.rs', /#\[cfg\(test\)\]\s*#\[path\s*=\s*"update_handoff_tests\.rs"\]\s*mod tests\s*;/u],
    [TAURI + 'commands/authorities/update_handoff_tests.rs', /#\[path\s*=\s*"update_handoff_tests\/lifecycle\.rs"\]\s*mod lifecycle\s*;/u],
  ]],
])
const FILES_FOR_CLASSIFICATION = [...new Set([
  ...NON_PRODUCT_TARGETS.map(([, file]) => file),
  ...[...MODULE_DECLARATIONS.values()].flatMap(declarations => declarations.map(([file]) => file)),
])]
export const eDeProdus = f => ROOTS.includes(f.split('/')[0])
  && /\.(?:[cm]?[jt]sx?|rs)$/u.test(f)
  && !/(^|\/)(?:node_modules|dist|\.next|target|build|out|tests?|__tests__|test_support|e2e|fixtures|generated|vendor|third-party[^/]*)(?:\/|$)/u.test(f)
  && !/\.(?:test|spec)\.|\.d\.[cm]?ts$|\.min\.js$|_(?:tests?|test_fixtures)\.rs$|\/(?:test_[^/]+|tests)\.rs$/u.test(f)
const posixFile = cale => /(?:^|[/_.-])(?:posix|unix|linux|darwin|macos|ios)(?:[/_.-]|$)/iu.test(cale)

function autoritate(cale) {
  const autorizate = new Map(EXACT.get(cale))
  return (functie, apel) => {
    if (autorizate.get(functie) !== apel) return false
    autorizate.delete(functie)
    return true
  }
}

function doveditInAfaraProdusuluiWindows(cale, citeste) {
  if (NON_PRODUCT_TARGETS.some(([prefix, manifest]) => cale.startsWith(prefix)
    && /^\[package\]$/mu.test(citeste(manifest) ?? ''))) return true
  const declaratii = MODULE_DECLARATIONS.get(cale)
  return declaratii?.every(([parinte, contract]) =>
    contract.test(maskCommentsAndStrings(citeste(parinte) ?? '', true, true, parinte))) ?? false
}

function scaneazaNode(cale, text) {
  if (!/(?:child_process|node-pty|execa|cross-spawn)/u.test(text)) return []
  const sursa = ts.createSourceFile(cale, text, ts.ScriptTarget.Latest, true)
  const options = { noLib: true, noResolve: true, allowJs: true }
  const host = ts.createCompilerHost(options)
  host.getSourceFile = f => f === cale ? sursa : undefined
  const checker = ts.createProgram([cale], options, host).getTypeChecker()
  const autorizat = autoritate(cale)
  const decl = node => checker.getSymbolAtLocation(node)?.declarations?.[0]
  const nume = node => node && (ts.isStringLiteralLike(node) || ts.isIdentifier(node) || ts.isPrivateIdentifier(node)) ? node.text : undefined
  const literal = node => node && ts.isStringLiteralLike(node) ? node.text : undefined
  const pachet = node => {
    const spec = literal(node)
    if (['child_process', 'node:child_process', 'node-pty', '@lydell/node-pty'].includes(spec)) return 'process'
    if (['cross-spawn', 'execa', 'util', 'node:util'].includes(spec)) return spec.replace('node:', '')
    return undefined
  }
  const proprietate = (din, cheie) => {
    if (cheie === 'default') return din === 'cross-spawn' ? 'spawn' : din
    if (din === 'process' && NODE_PROCESS.has(cheie)) return cheie
    if (din === 'cross-spawn' && cheie === 'sync') return 'spawnSync'
    if (din === 'execa' && /^execa(?:Sync|Command|CommandSync|Node)?$/u.test(cheie ?? '')) return cheie
    if (din === 'util' && cheie === 'promisify') return 'promisify'
    return undefined
  }
  function origine(node, vizitate = new Set()) {
    if (!node || vizitate.has(node)) return undefined
    vizitate.add(node)
    if (ts.isParenthesizedExpression(node) || ts.isAwaitExpression(node) || ts.isAsExpression(node)
      || ts.isNonNullExpression(node) || ts.isTypeAssertionExpression(node)) return origine(node.expression, vizitate)
    if (ts.isPropertyAccessExpression(node)) return proprietate(origine(node.expression, vizitate), node.name.text)
    if (ts.isElementAccessExpression(node)) return proprietate(origine(node.expression, vizitate), literal(node.argumentExpression))
    if (ts.isCallExpression(node)) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword
        || ts.isIdentifier(node.expression) && node.expression.text === 'require' && !decl(node.expression)) return pachet(node.arguments[0])
      if (origine(node.expression, vizitate) === 'promisify') return origine(node.arguments[0], vizitate)
    }
    if (!ts.isIdentifier(node)) return undefined
    const d = decl(node)
    if (!d || vizitate.has(d)) return undefined
    vizitate.add(d)
    if (ts.isImportSpecifier(d)) return d.isTypeOnly || d.parent.parent.isTypeOnly ? undefined
      : proprietate(pachet(d.parent.parent.parent.moduleSpecifier), nume(d.propertyName ?? d.name))
    if (ts.isImportClause(d) || ts.isNamespaceImport(d)) {
      const clauza = ts.isImportClause(d) ? d : d.parent
      const din = pachet(clauza.parent.moduleSpecifier)
      return clauza.isTypeOnly ? undefined : ts.isImportClause(d) && din === 'cross-spawn' ? 'spawn' : din
    }
    if (ts.isVariableDeclaration(d)) return origine(d.initializer, vizitate)
    if (ts.isBindingElement(d) && ts.isObjectBindingPattern(d.parent) && ts.isVariableDeclaration(d.parent.parent)) {
      return proprietate(origine(d.parent.parent.initializer, vizitate), nume(d.propertyName ?? d.name))
    }
    return undefined
  }

  function functie(node) {
    for (let n = node.parent; n; n = n.parent) {
      if (ts.isFunctionDeclaration(n) || ts.isMethodDeclaration(n)) return nume(n.name)
      if (ts.isFunctionExpression(n) || ts.isArrowFunction(n)) {
        const p = n.parent
        // A native Promise executor runs immediately in the enclosing wrapper.
        // An ordinary nested callback has no launch permission of its own.
        if (cale === BACKGROUND_PROCESS && ts.isNewExpression(p) && p.arguments?.[0] === n
          && ts.isIdentifier(p.expression) && p.expression.text === 'Promise' && !decl(p.expression)) continue
        return nume(n.name) ?? (ts.isVariableDeclaration(n.parent) ? nume(n.parent.name) : undefined)
      }
    }
    return undefined
  }

  function conditieWindows(expresie) {
    if (ts.isParenthesizedExpression(expresie)) return conditieWindows(expresie.expression)
    if (!ts.isBinaryExpression(expresie)) return undefined
    const operator = expresie.operatorToken.kind
    const egal = operator === ts.SyntaxKind.EqualsEqualsEqualsToken
    if (!egal && operator !== ts.SyntaxKind.ExclamationEqualsEqualsToken) return undefined
    const platforma = n => ts.isPropertyAccessExpression(n) && n.name.text === 'platform'
      && ts.isIdentifier(n.expression) && n.expression.text === 'process' && !decl(n.expression)
    const tinta = platforma(expresie.left) ? literal(expresie.right)
      : platforma(expresie.right) ? literal(expresie.left) : undefined
    return tinta === undefined ? undefined : (tinta === 'win32') === egal
  }

  function inAfaraWindows(node) {
    for (let n = node; n.parent; n = n.parent) {
      const p = n.parent
      if (ts.isIfStatement(p) || ts.isConditionalExpression(p)) {
        const conditie = conditieWindows(ts.isIfStatement(p) ? p.expression : p.condition)
        const ramuraDa = ts.isIfStatement(p) ? p.thenStatement : p.whenTrue
        const ramuraNu = ts.isIfStatement(p) ? p.elseStatement : p.whenFalse
        if ((conditie === false && ramuraDa === n) || (conditie === true && ramuraNu === n)) return true
      }
      if (ts.isBlock(p)) {
        for (const anterior of p.statements) {
          if (anterior === n) break
          if (ts.isIfStatement(anterior) && conditieWindows(anterior.expression) === true
            && ts.isReturnStatement(anterior.thenStatement)) return true
        }
      }
      if (ts.isFunctionLike(p)) break
    }
    return false
  }

  function optiuneExplicita(optiuni, cheie, valoare) {
    if (!optiuni || !ts.isObjectLiteralExpression(optiuni)) return false
    for (let i = optiuni.properties.length - 1; i >= 0; i--) {
      const p = optiuni.properties[i]
      if (ts.isSpreadAssignment(p) || (p.name && ts.isComputedPropertyName(p.name))) return false
      if (nume(p.name) === cheie) return ts.isPropertyAssignment(p) && p.initializer.kind === valoare
    }
    return false
  }

  const apeluri = []
  function viziteaza(node) {
    if (ts.isCallExpression(node) && node.arguments.length) {
      const apel = origine(node.expression)
      if (apel && (NODE_PROCESS.has(apel) || apel.startsWith('execa'))) {
        const tinta = literal(node.arguments[0])
        const shell = /^(?:exec(?:Sync)?|execaCommand(?:Sync)?)$/u.test(apel)
          || SHELL.test(node.arguments[0].getText(sursa))
          || node.arguments.slice(1).some(a => ts.isObjectLiteralExpression(a) && a.properties.some(p =>
            ts.isPropertyAssignment(p) && nume(p.name) === 'shell' && p.initializer.kind !== ts.SyntaxKind.FalseKeyword))
        const respectaPolitica = cale !== BACKGROUND_PROCESS
          || (optiuneExplicita(node.arguments[2], 'shell', ts.SyntaxKind.FalseKeyword)
            && optiuneExplicita(node.arguments[2], 'windowsHide', ts.SyntaxKind.TrueKeyword))
        if (!POSIX_EXECUTABLE.test(tinta ?? '') && !inAfaraWindows(node)
          && !(respectaPolitica && autorizat(functie(node), apel))) {
          apeluri.push({ rand: sursa.getLineAndCharacterOfPosition(node.getStart(sursa)).line + 1, shell })
        }
      }
    }
    ts.forEachChild(node, viziteaza)
  }
  viziteaza(sursa)
  return apeluri
}

function inchide(cod, i, deschidere = '(', inchidere = ')') {
  let depth = 1
  for (let j = i + 1; j < cod.length; j++) {
    if (cod[j] === deschidere) depth++
    if (cod[j] === inchidere && --depth === 0) return j
  }
  return cod.length - 1
}

function comenziRust(cod) {
  const comenzi = new Set(['std::process::Command', 'tokio::process::Command', 'async_process::Command'])
  const api = new Map()
  let altCommand = false
  function importa(i, prefix) {
    const segmente = [...prefix]
    while (/^\w+$/u.test(cod[i] ?? '')) {
      segmente.push(cod[i++])
      if (cod[i] !== '::') break
      i++
    }
    if (cod[i] === '{') {
      let j = i + 1
      while (j < cod.length && cod[j] !== '}' && cod[j] !== ';') {
        const urmator = importa(j, segmente)
        if (urmator <= j) break
        j = urmator + Number(cod[urmator] === ',')
      }
      return j + Number(cod[j] === '}')
    }
    const origine = segmente.at(-1)
    const alias = cod[i] === 'as' ? cod[i + 1] : origine === 'self' ? segmente.at(-2) : origine
    const cale = (origine === 'self' ? segmente.slice(0, -1) : segmente).join('::')
    if (/(?:^(?:std|tokio)::process::Command|^async_process::Command)$/u.test(cale)) comenzi.add(alias)
    else if (alias === 'Command') altCommand = true
    if (/^(?:std|tokio)::process$/u.test(cale)) comenzi.add(alias + '::Command')
    if (WINDOWS_API.test(origine ?? '') && /(?:^windows|::win(?:::|$))/u.test(cale)) api.set(alias, origine)
    return i + (cod[i] === 'as' ? 2 : 0)
  }
  for (let i = 0; i < cod.length; i++) if (cod[i] === 'use') importa(i + 1, [])
  return { comenzi, api, altCommand }
}

function cfgWindows(atribut, toatePlatformele = false) {
  if (/^#\[(?:tokio::)?test\]$/u.test(atribut)) return false
  if (toatePlatformele && /^#\[(?:\w+::)?test(?:\(.*\))?\]$/u.test(atribut)) return false
  const corp = /^#\[cfg\((.*)\)\]$/u.exec(atribut)?.[1]
  const tokenuri = corp?.match(/[a-z_]\w*|"[^"]*"|[(),=]/gu)
  if (!tokenuri) return undefined
  let i = 0
  function valoare() {
    const nume = tokenuri[i++]
    if (tokenuri[i] === '(') {
      const valori = []
      i++
      while (i < tokenuri.length && tokenuri[i] !== ')') {
        valori.push(valoare())
        if (tokenuri[i] !== ',') break
        i++
      }
      if (tokenuri[i++] !== ')') return undefined
      if (nume === 'all') return valori.includes(false) ? false : valori.every(v => v === true) ? true : undefined
      if (nume === 'any') return valori.includes(true) ? true : valori.every(v => v === false) ? false : undefined
      if (nume === 'not' && valori.length === 1 && valori[0] !== undefined) return !valori[0]
      return undefined
    }
    if (tokenuri[i] === '=') {
      const valoare = tokenuri[i + 1]
      i += 2
      return !toatePlatformele && (nume === 'target_os' || nume === 'target_family') && /^".*"$/u.test(valoare ?? '')
        ? valoare === '"windows"' : undefined
    }
    if (nume === 'test') return false
    if (toatePlatformele) return undefined
    if (nume === 'windows') return true
    if (nume === 'unix') return false
    return undefined
  }
  const rezultat = valoare()
  return i === tokenuri.length ? rezultat : undefined
}

function corpFunctie(cod, i) {
  if (!/^\w+$/u.test(cod[i + 1] ?? '')) return undefined
  let parametri = false
  for (let j = i + 2; j < cod.length; j++) {
    if (cod[j] === '[') j = inchide(cod, j, '[', ']')
    else if (cod[j] === '(') { j = inchide(cod, j); parametri = true }
    else if (cod[j] === ';') return undefined
    else if (cod[j] === '{') return parametri ? j : undefined
  }
  return undefined
}

function scaneazaRust(cale, text, constructoare = false) {
  if (!/(?:Command|CreateProcess|ShellExecute)/u.test(text)) return []
  const faraComentarii = maskCommentsAndStrings(text, true, true, cale)
  const masca = maskCommentsAndStrings(text, false, true, cale)
  const tokens = [...masca.matchAll(/[A-Za-z_]\w*|::|\S/gu)]
  const cod = tokens.map(m => m[0])
  const { comenzi, api, altCommand } = comenziRust(cod)
  if (constructoare) {
    if (!altCommand && !cod.some((a, i) => ['struct', 'enum', 'union', 'trait', 'type'].includes(a) && cod[i + 1] === 'Command')) {
      comenzi.add('Command')
    }
    for (let i = 0; i < cod.length; i++) {
      if (cod[i] !== 'type' || !/^\w+$/u.test(cod[i + 1] ?? '') || cod[i + 2] !== '=') continue
      let j = i + 3
      while (cod[j + 1] === '::' && /^\w+$/u.test(cod[j + 2] ?? '')) j += 2
      if (cod[j + 1] === ';' && comenzi.has(cod.slice(i + 3, j + 1).join(''))) comenzi.add(cod[i + 1])
    }
  }
  const domenii = [{ nume: undefined, proprietari: [], local: new Map() }]
  const apeluri = []
  const autorizat = autoritate(cale)
  const functii = new Map()
  const proprietari = new Map()
  let excludere

  function retine(i, apel, shell) {
    if (!autorizat(domenii.at(-1).nume, apel)) {
      apeluri.push({ rand: text.slice(0, tokens[i].index).split('\n').length, shell })
    }
  }

  for (let i = 0; i < cod.length; i++) {
    if (cod[i] === '#' && cod[i + 1] === '[') {
      const end = inchide(cod, i + 1, '[', ']')
      const atribut = faraComentarii.slice(tokens[i].index, tokens[end].index + 1).replace(/\s+/gu, '')
      if (cfgWindows(atribut, constructoare) === false) excludere = true
      i = end
      continue
    }
    if (excludere) {
      if (cod[i] === '(') i = inchide(cod, i)
      else if (cod[i] === '[') i = inchide(cod, i, '[', ']')
      else if (cod[i] === '{') { i = inchide(cod, i, '{', '}'); excludere = false }
      else if (cod[i] === ';') excludere = false
      continue
    }
    if (cod[i] === 'fn') {
      const corp = corpFunctie(cod, i)
      if (corp !== undefined) functii.set(corp, cod[i + 1])
    }
    if (constructoare && ['mod', 'impl', 'trait'].includes(cod[i])) {
      const inceput = cod.indexOf('{', i + 1)
      const sfarsit = cod.indexOf(';', i + 1)
      if (inceput !== -1 && (sfarsit === -1 || inceput < sfarsit)) {
        proprietari.set(inceput, cod.slice(i, inceput).join(' '))
      }
    }
    if (cod[i] === '{') {
      const parinte = domenii.at(-1)
      const proprietar = proprietari.get(i)
      domenii.push({ nume: functii.get(i) ?? parinte.nume,
        proprietari: proprietar ? [...parinte.proprietari, proprietar] : parinte.proprietari, local: new Map() })
    }
    if (cod[i] === '}' && domenii.length > 1) domenii.pop()
    if (cod[i] === 'let') {
      const local = cod[i + (cod[i + 1] === 'mut' ? 2 : 1)]
      if (/^\w+$/u.test(local ?? '')) domenii.at(-1).local.set(local, null)
    }
    const absolut = constructoare && cod[i - 1] === '::'
      && (!/^\w+$/u.test(cod[i - 2] ?? '') || ['return', 'break'].includes(cod[i - 2]))
    if (!/^\w+$/u.test(cod[i]) || (cod[i - 1] === '::' && !absolut) || cod[i - 1] === '.' || cod[i - 1] === 'fn') continue
    let j = i
    while (cod[j + 1] === '::' && /^\w+$/u.test(cod[j + 2] ?? '')) j += 2
    if (constructoare) {
      const callee = cod.slice(i, j - 1).join('')
      const paranteza = cod[j + 1] === '::' && cod[j + 2] === '<' ? inchide(cod, j + 2, '<', '>') + 1 : j + 1
      if (cod[j] === 'new' && cod[j - 1] === '::' && comenzi.has(callee) && cod[paranteza] === '(') {
        const gata = inchide(cod, paranteza)
        const tinta = faraComentarii.slice(tokens[paranteza].index + 1, tokens[gata].index)
        const { nume, proprietari } = domenii.at(-1)
        apeluri.push({ rand: text.slice(0, tokens[i].index).split('\n').length,
          functie: [...proprietari, nume ?? '<modul>'].join('::'), tip: callee, argumente: tokenuriRust(tinta).map(t => t.text) })
      }
      continue
    }
    const apel = api.get(cod[j]) ?? cod[j]
    if (WINDOWS_API.test(apel) && cod[j + 1] === '(') {
      retine(i, apel, true)
      continue
    }
    if (cod[j] === 'new' && cod[j - 1] === '::' && comenzi.has(cod.slice(i, j - 1).join('')) && cod[j + 1] === '(') {
      const gata = inchide(cod, j + 1)
      const tinta = faraComentarii.slice(tokens[j + 1].index + 1, tokens[gata].index)
      const shell = SHELL.test(tinta)
      if (POSIX_EXECUTABLE.test(tinta.match(/^\s*"([^"]*)/u)?.[1] ?? '')) continue
      let p = gata + 1
      while (cod[p] === '.' && cod[p + 2] === '(') {
        if (RUST_PROCESS.has(cod[p + 1])) { retine(p + 1, cod[p + 1], shell); break }
        p = inchide(cod, p + 2) + 1
      }
      const local = cod[i - 2]
      if (cod[i - 1] === '=' && domenii.at(-1).local.has(local)) domenii.at(-1).local.set(local, { shell })
      continue
    }
    if (cod[i + 1] === '.' && RUST_PROCESS.has(cod[i + 2]) && cod[i + 3] === '(') {
      const d = domenii.findLast(x => x.local.has(cod[i]))
      const proces = d?.local.get(cod[i])
      if (proces) retine(i, cod[i + 2], proces.shell)
    }
  }
  return apeluri
}

export function masoaraConstructoriRust(cale, text) {
  if (!cale.startsWith('desktop/') || !cale.endsWith('.rs') || !eDeProdus(cale) || CONTAINED_RUST.has(cale)
    || /(?:^|\/)(?:examples|benches)(?:\/|$)/u.test(cale)) return []
  return scaneazaRust(cale, text, true)
}

export function numara(text, fisier) {
  const scara = (text.match(TIPAR) ?? []).length
  const apeluri = posixFile(fisier) ? [] : fisier.endsWith('.rs') ? scaneazaRust(fisier, text) : scaneazaNode(fisier, text)
  return { scara, porniri: apeluri.length, shell: apeluri.filter(a => a.shell).length, randuri: apeluri.map(a => a.rand) }
}

export function masoara(fisiere, citeste) {
  return fisiere.filter(f => eDeProdus(f) && !doveditInAfaraProdusuluiWindows(f, citeste))
    .map(f => ({ f, ...numara(citeste(f), f) })).filter(x => x.scara || x.porniri)
    .sort((a, b) => a.f.localeCompare(b.f))
}

export function verifica(masurat, plafon, plafonVechi) {
  const voie = new Map(plafon.map(x => [x.fisier, x]))
  const vechi = plafonVechi && new Map(plafonVechi.map(x => [x.fisier, x]))
  const opriri = []
  if (voie.size !== plafon.length) opriri.push('OPRIT fișier duplicat în plafonul pornirilor directe')
  for (const p of plafon) {
    if (!p.motiv || !eDeProdus(p.fisier) || !Number.isSafeInteger(p.porniri) || p.porniri < 1
      || !Number.isSafeInteger(p.shell) || p.shell < 0 || p.shell > p.porniri) opriri.push('OPRIT intrare invalidă în plafon: ' + p.fisier)
    const v = vechi?.get(p.fisier)
    if (vechi && (!v || p.porniri > v.porniri || p.shell > v.shell)) opriri.push('OPRIT plafon ridicat pentru porniri directe: ' + p.fisier)
  }
  for (const x of masurat.filter(x => x.porniri)) {
    const p = voie.get(x.f)
    if (!p || x.porniri > p.porniri || x.shell > p.shell) {
      opriri.push('OPRIT porniri directe noi în ' + x.f + ':' + x.randuri.join(',') + ' (' + x.porniri + '/' + (p?.porniri ?? 0)
        + ', dintre ele prin shell Windows ' + x.shell + '/' + (p?.shell ?? 0) + ') · folosește lansatorul platformei')
    }
  }
  return opriri
}

const git = (repo, argv, options) => execFileSync('git', argv, { cwd: repo, maxBuffer: 64 << 20, ...options })
const cai = b => b.toString('utf8').split('\0').filter(Boolean)
function laRevizie(repo, rev) {
  const r = spawnSync('git', ['grep', '-l', '-I', '-i', '-z', '-E', CANDIDATE, rev, '--', ...ROOTS], { cwd: repo, maxBuffer: 64 << 20 })
  if (r.status === 1) return []
  if (r.status !== 0) throw r.error ?? new Error(r.stderr.toString())
  const fisiere = cai(r.stdout).map(f => f.slice(rev.length + 1)).filter(eDeProdus)
  const referinte = cai(git(repo, ['ls-tree', '-z', '--name-only', '-r', rev, '--', ...FILES_FOR_CLASSIFICATION]))
  const necesare = [...new Set([...fisiere, ...referinte])]
  const lot = git(repo, ['cat-file', '--batch'], { input: necesare.map(f => rev + ':' + f + '\n').join('') })
  const surse = new Map()
  let offset = 0
  for (const f of necesare) {
    const antet = lot.indexOf(10, offset)
    const m = / blob (\d+)$/u.exec(lot.toString('ascii', offset, antet))
    if (!m) throw new Error('Nu se poate citi ' + f + ' la ' + rev)
    const corp = antet + 1
    offset = corp + Number(m[1]) + 1
    surse.set(f, lot.toString('utf8', corp, offset - 1))
  }
  return masoara(fisiere, f => surse.get(f))
}

function descrie(plafon) {
  return JSON.stringify({ schema: SCHEMA, plafon }, null, 1) + '\n'
}

function main(argv) {
  const opt = cheie => argv.includes(cheie) ? argv[argv.indexOf(cheie) + 1] : undefined
  const repo = path.resolve(opt('--repo') ?? fileURLToPath(new URL('../..', import.meta.url)))
  const initiala = opt('--lista-initiala-de-la')
  if (initiala) {
    console.log(descrie(laRevizie(repo, initiala).filter(x => x.porniri).map(x => ({
      fisier: x.f, porniri: x.porniri, shell: x.shell, motiv: 'Apeluri moștenite la ' + initiala,
    }))).trimEnd())
    return 0
  }
  const rev = opt('--rev')
  if (rev && !argv.includes('--cifre')) throw new Error('--rev se folosește numai cu --cifre')
  let masurat
  if (rev) masurat = laRevizie(repo, rev)
  else {
    const fisiere = [...new Set(cai(git(repo, ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...ROOTS])))]
      .filter(f => existsSync(path.join(repo, f)))
    const disponibile = new Set(fisiere)
    masurat = masoara(fisiere, f => disponibile.has(f) ? readFileSync(path.join(repo, f), 'utf8') : undefined)
  }
  const scara = masurat.reduce((n, x) => n + x.scara, 0)
  const porniri = masurat.reduce((n, x) => n + x.porniri, 0)
  const shell = masurat.reduce((n, x) => n + x.shell, 0)
  if (argv.includes('--cifre')) {
    console.log(JSON.stringify({ scara, porniri, shell, fisierePorniri: masurat.filter(x => x.porniri).length,
      pe: masurat.filter(x => x.porniri).map(x => [x.f, x.porniri, x.shell, x.randuri]) }, null, 1))
    return 0
  }

  const plafon = JSON.parse(readFileSync(path.join(repo, LISTA), 'utf8'))
  if (plafon.schema !== SCHEMA) throw new Error('Versiunea plafonului de porniri directe este necunoscută')
  const baza = opt('--fata-de')
  let vechi
  // A base the lists started again after (config/rebazari-liste.json) does not judge the ceiling.
  if (baza && !/^0+$/u.test(baza) && !bazaRebazata(repo, baza, 'porniri-shell') && git(repo, ['ls-tree', baza, '--', LISTA]).length) {
    const registru = JSON.parse(git(repo, ['show', baza + ':' + LISTA], { encoding: 'utf8' }))
    if (registru.schema !== SCHEMA) throw new Error('Versiunea plafonului de bază este necunoscută')
    vechi = registru.plafon
  }
  // P34: each launch outside the common launcher also has a validated reason.
  const opriri = [...verifica(masurat, plafon.plafon, vechi), ...verificaInventarLansari(repo).opriri]
  for (const o of opriri) console.error(o)
  if (opriri.length) return 1
  if (argv.includes('--scrie')) {
    const valori = new Map(masurat.map(x => [x.f, x]))
    const coborat = plafon.plafon.filter(p => valori.get(p.fisier)?.porniri).map(p => ({
      ...p, porniri: valori.get(p.fisier).porniri, shell: valori.get(p.fisier).shell,
    }))
    writeFileSync(path.join(repo, LISTA), descrie(coborat))
  }
  console.log('porniri-shell: ' + porniri + ' porniri directe în afara stratului comun, ' + shell + ' prin shell Windows · verde')
  return 0
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2))
