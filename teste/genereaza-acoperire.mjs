import { readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import manifest from './mapare-acoperire.mjs'

const lineAt = (source, index) => source.slice(0, index).split('\n').length
const ref = (path, source, index) => ({ path, line: lineAt(source, index) })

// Keep offsets stable when removing comments or string literals.
const lexical = /\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|"(?:\\[\s\S]|[^"\\\r\n])*"|'(?:\\[\s\S]|[^'\\\r\n])*'|\x60(?:\\[\s\S]|[^\x60\\])*\x60/g
const blank = text => text.replace(/[^\r\n]/g, ' ')
const withoutComments = text => text.replace(lexical, token => token.startsWith('/') ? blank(token) : token)
const codeOnly = text => text.replace(lexical, blank)

function sectionItems(path, source, declaration, prefix = '', allowIncomplete = false) {
  const section = declaration.exec(withoutComments(source))
  if (!section && allowIncomplete) return []
  if (!section) throw new Error('Declarație de inventar lipsă în ' + path)
  const offset = section.index + section[0].indexOf(section[1])
  const values = [...section[1].matchAll(/"([\w-]+)"/g)]
  if (!values.length && !allowIncomplete) throw new Error('Inventar gol în ' + path)
  return values.map(match => ({ id: prefix + match[1], sources: [ref(path, source, offset + match.index)] }))
}

function canonicalRoute(value) {
  return value.replace(/\/api\/creator(?=-desktop\/|\/)/, '/api/codevalanche')
    .replace(/\$\{[^{}]*\}/g, ':param')
    .split('?')[0].split('#')[0]
    .replace(/\[\.\.\.[\w]+\]/g, ':rest')
    .replace(/\[[\w]+\]|\{[\w]+\}/g, ':param')
    .replace(/\/+$/, '')
}

function routeReferences(entries, native) {
  const references = new Map()
  for (const [path, source] of entries) {
    const code = withoutComments(source)
    const add = (value, index) => {
      const id = canonicalRoute(value)
      if (!/^\/api(?:\/[\w:-]+)+$/.test(id) || id === '/api/codevalanche' || id === '/api/codevalanche-desktop') return
      if (!references.has(id)) references.set(id, ref(path, source, index))
    }
    for (const match of source.matchAll(lexical)) {
      if (!/^["'\x60]\/api\//.test(match[0])) continue
      // Equality and prefix comparisons in renderer-side policy are not callers.
      const before = code.slice(code.lastIndexOf('\n', match.index) + 1, match.index)
      if (!native && /(?:[!=]==?|\.startsWith\()\s*$/.test(before)) continue
      add(match[0].slice(1, -1), match.index)
    }
    if (native) {
      for (const match of code.matchAll(/\broute!\(\s*"([a-z][\w/\[\].-]*)"/g)) {
        add('/api/codevalanche-desktop/' + match[1], match.index)
      }
    } else {
      const concat = /(["'])(\/api\/[\w/-]+\/)\1\s*\+\s*(?:encodeURIComponent\([^)\r\n]+\)|[\w.]+)\s*\+\s*(["'])(\/[\w/?-]+)\3/g
      for (const match of code.matchAll(concat)) add(match[2] + ':param' + match[4], match.index)
    }
  }
  return references
}

export function findRoutes(uiEntries, nativeEntries, composed = []) {
  const ui = routeReferences(uiEntries, false)
  const native = routeReferences(nativeEntries, true)
  for (const { id, source, uiSource } of composed) {
    native.set(id, source)
    if (uiSource) ui.set(id, uiSource)
  }
  return [...native.keys()].sort().filter(id => ui.has(id)).map(id => ({ id, sources: [ui.get(id), native.get(id)] }))
}

const javascriptDisabled = /\b(?:test|it|describe|t)\s*\.\s*(?:skip|fixme|todo|only)\s*\(|\b(?:skip|todo|only)\s*:\s*(?!false\b)[^,}]+/
const assertion = /\b(?:assert(?:\.\w+)?|expect(?:\.poll|\.soft)?|assert(?:_eq|_ne|_matches)!)\s*\(/

export function inspectCase(source, mapped, language = 'js') {
  const code = withoutComments(source)
  const syntax = codeOnly(source)
  const cases = language === 'rs'
    ? [...code.matchAll(/^([ \t]*)((?:#\[[^\r\n]+\]\s*)+)(?:async\s+)?fn\s+(\w+)\s*\(/gm)]
      .filter(match => match[3] === mapped.test && /#\[(?:[\w:]+::)?test\]/.test(match[2]) && !/\bignore\b/.test(match[2]))
    : [...code.matchAll(/^([ \t]*)(?:test|it)\s*\(\s*(["'])([^\r\n]*?)\2\s*,/gm)]
      .filter(match => match[3] === mapped.test)
  if (cases.length !== 1) return null
  const [match] = cases
  const start = match.index + match[0].length
  const end = new RegExp('^' + match[1] + (language === 'rs' ? '}' : '}\\s*\\)'), 'gm')
  end.lastIndex = start
  const stop = end.exec(syntax)?.index
  if (stop === undefined) return null
  const body = code.slice(start, stop)
  const executable = syntax.slice(start, stop)
  if (language !== 'rs' && !/=>\s*\{|function\s*\([^)]*\)\s*\{/.test(executable)) return null
  if (language !== 'rs' && (javascriptDisabled.test(executable)
    || /\b(?:describe|test\.describe)\s*\.\s*(?:skip|fixme|only)\s*\(/.test(syntax))) return null
  const witness = body.indexOf(mapped.witness)
  const exercise = body.indexOf(mapped.exercise)
  if (witness < 0 || exercise < 0 || !assertion.test(syntax.slice(start + witness, start + witness + mapped.witness.length))
    || !syntax.slice(start + exercise, start + exercise + mapped.exercise.length).trim()) return null
  return {
    line: lineAt(source, match.index + (language === 'rs' ? match[0].lastIndexOf('fn ') : match[1].length)),
    body: body.split(/\r?\n/).map(line => line.trim()).filter(Boolean).join('\n'),
  }
}

export function caseLine(source, mapped, language = 'js') {
  return inspectCase(source, mapped, language)?.line ?? null
}

function filesUnder(root, directory) {
  return readdirSync(join(root, directory), { withFileTypes: true }).flatMap(entry => {
    const path = directory + '/' + entry.name
    if (entry.isDirectory()) return filesUnder(root, path)
    return entry.isFile() ? [path] : []
  })
}

export function readInventory(root, read, { files, allowIncomplete = false } = {}) {
  const list = directory => files ? files.filter(path => path.startsWith(directory + '/')) : filesUnder(root, directory)
  const items = (path, declaration, prefix) => {
    const source = read(path)
    return source === null && allowIncomplete ? [] : sectionItems(path, source, declaration, prefix, allowIncomplete)
  }
  const appFiles = list('app')
  const pages = appFiles.filter(path => /\/page\.[jt]sx?$/.test(path))
    .filter(path => !/export default function \w+\(\)\s*\{\s*redirect\([^;\r\n]+\);?\s*\}\s*$/.test(withoutComments(read(path))))
    .map(path => ({ id: path.slice(3).replace(/\/page\.[jt]sx?$/, '') || '/', sources: [{ path, line: 1 }] }))
  const screens = [
    ...pages,
    ...items('app/studio/_components/codevalancheStudioHomeBoardsStore.ts',
      /export type CodevalancheStudioHomeBoard\s*=\s*([^\r\n]+)/, 'Studio / Panou / '),
  ]
  const panePath = 'app/studio/_components/codevalancheStudioPaneRegistry.ts'
  const paneCode = withoutComments(read(panePath) ?? '')
  const panes = [...paneCode.matchAll(/\bkind:\s*"([\w-]+)",\s*labelKey:\s*"[^"]+",\s*available:\s*true\b/g)]
  if (!panes.length && !allowIncomplete) throw new Error('Inventar gol în ' + panePath)
  screens.push(...panes.map(match => ({
    id: 'Studio / Panou lateral / ' + match[1],
    sources: [ref(panePath, paneCode, match.index)],
  })))
  const sections = items('app/studio/_components/codevalancheDesktopSettingsPanelModel.ts',
    /CODEVALANCHE_DESKTOP_SETTINGS_SECTIONS\s*=\s*\[([\s\S]*?)\]\s*as const/)
  const tools = items('desktop/native/rust/codevalanche-missions/src/tools.rs',
    /pub const NAMES:\s*\[&str;\s*\d+\]\s*=\s*\[([\s\S]*?)\]/)
  const anchored = ({ id, path, anchor }) => {
    const code = withoutComments(read(path) ?? '')
    const index = code.indexOf(anchor)
    if (index < 0 && allowIncomplete) return null
    if (index < 0) throw new Error('Ancoră de inventar lipsă pentru ' + id + ' în ' + path)
    return ref(path, code, index)
  }
  const supplemental = entries => entries.flatMap(entry => {
    const source = anchored(entry)
    return source ? [{ id: entry.id, sources: [source] }] : []
  })
  const ui = [...appFiles, ...['components', 'hooks', 'lib'].flatMap(list)].sort()
    .filter(path => /\.(?:tsx?|jsx?|mjs)$/.test(path) && !/\.(?:test|spec)\./.test(path))
    .map(path => [path, read(path)])
  const rust = [...manifest.routeFiles].sort().map(path => [path, read(path)]).filter(([, code]) => code !== null)
  const routes = findRoutes(ui, rust, manifest.composedRoutes.flatMap(({ id, rust, renderer }) => {
    const source = anchored({ id, ...rust })
    const uiSource = renderer ? anchored({ id, ...renderer }) : undefined
    return source ? [{ id, source, uiSource }] : []
  }))
  return [
    { key: 'screens', title: 'Ecrane', rows: [...screens, ...supplemental(manifest.screens)] },
    { key: 'settings', title: 'Setări', rows: [...sections, ...supplemental(manifest.settings)] },
    { key: 'routes', title: 'Rute HTTP UI ↔ Rust', rows: routes },
    { key: 'tools', title: 'Unelte Misiuni', rows: tools },
  ]
}

function mapEvidence(group, read, playlist) {
  const entries = manifest.evidence[group.key] ?? {}
  const rows = new Map(group.rows.map(row => [row.id, row]))
  if (rows.size !== group.rows.length) throw new Error('Identificator de inventar duplicat în ' + group.title)
  for (const [id, items] of Object.entries(entries)) {
    const row = rows.get(id)
    if (!row) throw new Error('Dovadă pentru o intrare absentă din inventar: ' + id)
    row.evidence = items.map(item => {
      if (item.playlistId && !playlist.has(item.playlistId)) return { ...item, line: null }
      const source = read(item.path)
      const line = source === null ? null : caseLine(source, item, item.path.endsWith('.rs') ? 'rs' : 'js')
      return { ...item, line }
    })
  }
  return group
}

const cell = value => value.replace(/[\\|]/g, '\\$&').replace(/\r?\n/g, ' ')
const link = (ref, label = ref.path) => '[' + cell(label) + '](../' + ref.path + '#L' + ref.line + ')'

function evidenceStatus(item, results) {
  if (!item.line) return 'cazul activ sau aserțiunea nu mai există'
  if (!item.playlistId || !results) return null
  const status = results.get(item.playlistId)
  return status === 'passed' || status === 'failed' ? null : (status ?? 'absent din rulare')
}

export function renderReport(groups, results) {
  const lines = [
    '# Harta de acoperire a testelor',
    '',
    '<!-- Generat de teste/genereaza-acoperire.mjs. Editează sursele sau maparea. -->',
    '',
    'Regenerare din rădăcina repo-ului `node teste/genereaza-acoperire.mjs`.',
    '',
    '🟢 Există cel puțin o dovadă pentru comportamentul descris. 🔴 Lipsește o dovadă eligibilă.',
    'Procentele măsoară intrări inventariate cu dovadă punctuală. Verdictul unei rulări și acoperirea fiecărei ramuri se măsoară separat.',
    '',
    '- Ecranele includ paginile din `app`, panourile Home și laterale active și suprafețele interne ancorate în mapare. Redirecturile simple și aliasurile către același panou sunt excluse.',
    '- Setările includ ID-urile secțiunilor și subsecțiunile AI distincte ancorate în interfață. Aliasurile folosesc secțiunea canonică.',
    '- Rutele sunt căi HTTP distincte. Inventarul intersectează referințele statice din `app`, `components`, `hooks` și `lib` cu declarațiile Rust enumerate în mapare. Metoda testată apare în dovadă. Concatenările arbitrare, apelurile Tauri IPC și suprafețele din afara acestui renderer sunt în afara inventarului automat.',
    '- Uneltele provin din `tools::NAMES`. Dovezile Rust exercită dispecerul cu motorul de test.',
    '- Maparea este revizuită la nivel de caz și aserțiune. Marcajele statice de sărire detectate exclud cazul. Pentru statusurile Playwright dintr-o rulare, adaugă `--playlist-report <cale-la-rezultat.json>`.',
    '',
    '| Categorie | Cu dovadă / inventar | Procent |',
    '| --- | ---: | ---: |',
  ]
  for (const group of groups) {
    const count = group.rows.filter(row => row.evidence?.some(item => evidenceStatus(item, results) === null)).length
    const total = group.rows.length
    const percent = total ? (count * 100 / total).toFixed(1).replace('.', ',') + '%' : '—'
    lines.push('| ' + group.title + ' | ' + count + '/' + total + ' | ' + percent + ' |')
  }
  for (const group of groups) {
    lines.push('', '## ' + group.title, '', '| Intrare | Sursă | Dovadă și comportament verificat |', '| --- | --- | --- |')
    for (const row of [...group.rows].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)) {
      const code = row.sources.map((source, index) => link(source, group.key === 'routes' ? ['UI', 'Rust'][index] : 'Cod')).join(' · ') || '—'
      const proofs = row.evidence?.map(item => {
        const problem = evidenceStatus(item, results)
        const label = item.playlistId ?? item.test
        return problem ? '🔴 ' + cell(label + ' (' + problem + ')') : '🟢 ' + link(item, label) + ' — ' + cell(item.scope)
      })
      lines.push('| ' + cell(row.id) + ' | ' + code + ' | ' + (proofs?.join('<br>') ?? '🔴 Fără dovadă mapată') + ' |')
    }
  }
  return lines.join('\n') + '\n'
}

function renderIpcReport({ rows, summary, dynamic, plugins }) {
  const percent = summary.percent === null ? '—' : String(summary.percent).replace('.', ',') + '%'
  const lines = [
    '', '## Comenzi Tauri IPC', '',
    `Comenzi statice cu dovadă punctuală **${summary.covered}/${summary.total} (${percent})**.`,
    'Contractele bridge compară comanda și payloadul. Verificarea pe EXE are raport separat.',
    '', '| Comandă | Apel, registru și definiție | Dovadă |', '| --- | --- | --- |',
  ]
  for (const row of rows) {
    const sources = [link(row.callers[0], 'UI'), link(row.registry, 'Registru'), link(row.definition, 'Rust')]
    const proofs = row.evidence.map(proof => '🟢 ' + link(proof, proof.test) + ' — ' + cell(proof.scope))
    lines.push('| ' + cell(row.id) + ' | ' + sources.join(' · ') + ' | ' + (proofs.join('<br>') || '🔴 Fără dovadă mapată') + ' |')
  }
  lines.push('', 'Apeluri raportate separat de totalul static', '')
  for (const call of dynamic) lines.push('- Dinamic · ' + link(call, cell(call.expression)))
  for (const plugin of plugins) lines.push('- Plugin · ' + link(plugin.callers[0], cell(plugin.id)))
  return lines.join('\n') + '\n'
}

async function main() {
  const { values } = parseArgs({ options: {
    root: { type: 'string' },
    output: { type: 'string' },
    check: { type: 'boolean' },
    'playlist-report': { type: 'string' },
  } })
  const root = resolve(values.root ?? join(dirname(fileURLToPath(import.meta.url)), '..'))
  const output = resolve(values.output ?? join(root, 'teste/ACOPERIRE.md'))
  const read = path => readFileSync(join(root, path), 'utf8')
  const readEvidence = path => {
    try { return read(path) } catch (error) {
      if (error.code === 'ENOENT') return null
      throw error
    }
  }
  const playlist = new Set([...read('teste/PLAYLIST.md').matchAll(/^\|\s*(T\d{3,})\s*\|/gm)].map(match => match[1]))
  const results = values['playlist-report'] === undefined ? undefined
    : new Map(JSON.parse(readFileSync(values['playlist-report'], 'utf8')).tests.map(row => [row.id, row.status]))
  const { inventarIpc } = await import('./inventar-ipc.mjs')
  const report = renderReport(readInventory(root, read).map(group => mapEvidence(group, readEvidence, playlist)), results)
    + renderIpcReport(inventarIpc(root))
  if (values.check) {
    if (readFileSync(output, 'utf8').replace(/\r\n/g, '\n') !== report) {
      throw new Error('Raportul diferă de generator. Regenerează ' + relative(root, output))
    }
  } else {
    writeFileSync(output, report, 'utf8')
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => { console.error(error.message); process.exitCode = 1 })
}
