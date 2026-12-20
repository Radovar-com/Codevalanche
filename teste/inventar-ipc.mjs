import { readFileSync, readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, posix } from 'node:path'
import { pathToFileURL } from 'node:url'
import { caseLine } from './genereaza-acoperire.mjs'

const ts = createRequire(import.meta.url)('typescript')
const crate = 'desktop/src-tauri'
const bridgePath = crate + '/src/desktop-host-bridge.js'
const coreModule = '@tauri-apps/api/core'
const location = (path, source, offset) => ({ path, line: source.slice(0, offset).split('\n').length })
const textName = node => node && (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) ? node.text : undefined
const property = node => ts.isPropertyAccessExpression(node) ? node.name.text
  : ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression) ? node.argumentExpression.text : undefined
const initializer = declaration => declaration && ts.isVariableDeclaration(declaration)
  && (declaration.parent.flags & ts.NodeFlags.Const) ? declaration.initializer : undefined

function unwrap(node) {
  while (node && (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node))) node = node.expression
  return node
}

function bridgeMethod(call) {
  const names = []
  for (let owner = call.parent; owner; owner = owner.parent) {
    if (ts.isPropertyAssignment(owner)) {
      const name = textName(owner.name)
      if (name === undefined) return undefined
      names.unshift(name)
    }
    if (ts.isVariableDeclaration(owner) && textName(owner.name) === 'api') return names.length ? names.join('.') : undefined
  }
}

function scanInvokeFile(path, source) {
  const options = { allowJs: true, noLib: true, noResolve: true, types: [], jsx: ts.JsxEmit.Preserve }
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true)
  if (file.parseDiagnostics.length) throw new Error('Sintaxă IPC invalidă în ' + path)
  const host = ts.createCompilerHost(options)
  host.getSourceFile = name => name === path ? file : undefined
  const checker = ts.createProgram([path], options, host).getTypeChecker()
  const declaration = node => checker.getSymbolAtLocation(node)?.valueDeclaration
    ?? checker.getSymbolAtLocation(node)?.declarations?.[0]

  function importFromCore(binding) {
    if (!binding) return false
    if (ts.isImportSpecifier(binding) && binding.isTypeOnly) return false
    const clause = ts.isNamespaceImport(binding) ? binding.parent : binding.parent.parent
    return ts.isImportClause(clause) && !clause.isTypeOnly && textName(clause.parent.moduleSpecifier) === coreModule
  }

  function receiver(raw, seen) {
    const node = unwrap(raw)
    if (!node || seen.has(node)) return false
    if (property(node) === '__TAURI_INTERNALS__') {
      return ['window', 'globalThis', 'self'].includes(textName(node.expression)) && !declaration(node.expression)
    }
    if (!ts.isIdentifier(node)) return false
    const binding = declaration(node)
    if (node.text === '__TAURI_INTERNALS__' && !binding) return true
    if (binding && ts.isNamespaceImport(binding)) return importFromCore(binding)
    return receiver(initializer(binding), new Set([...seen, node]))
  }

  function invokeTarget(raw, seen = new Set()) {
    const node = unwrap(raw)
    if (!node || seen.has(node)) return null
    const next = new Set([...seen, node])
    if (property(node) === 'invoke' && receiver(node.expression, new Set())) return {}
    const binding = declaration(ts.isPropertyAccessExpression(node) ? node.name : node)
    if (!binding) return null
    if (ts.isImportSpecifier(binding)) {
      return textName(binding.propertyName ?? binding.name) === 'invoke' && importFromCore(binding) ? {} : null
    }
    if (ts.isBindingElement(binding) && ts.isObjectBindingPattern(binding.parent)
      && textName(binding.propertyName ?? binding.name) === 'invoke'
      && receiver(initializer(binding.parent.parent), new Set())) return {}
    const value = unwrap(initializer(binding) ?? (ts.isPropertyAssignment(binding) ? binding.initializer : binding))
    if (value !== binding && value && (ts.isIdentifier(value) || property(value) !== undefined)) return invokeTarget(value, next)
    if (!value || !ts.isFunctionLike(value) || !value.body) return null

    // A same-file helper forwards its first argument directly to Tauri.
    const body = value.body
    const call = unwrap(ts.isBlock(body) && body.statements.length === 1 && ts.isReturnStatement(body.statements[0])
      ? body.statements[0].expression : body)
    if (!call || !ts.isCallExpression(call)) return null
    const arg = unwrap(call.arguments[0])
    if (!arg || !ts.isIdentifier(arg) || declaration(arg) !== value.parameters[0]) return null
    return invokeTarget(call.expression, next) ? { forwarded: call } : null
  }

  function staticName(raw, seen = new Set()) {
    const node = unwrap(raw)
    if (!node || seen.has(node)) return undefined
    const next = new Set([...seen, node])
    if (ts.isStringLiteralLike(node)) return node.text
    if (ts.isIdentifier(node)) return staticName(initializer(declaration(node)), next)
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const left = staticName(node.left, next)
      const right = staticName(node.right, next)
      if (left !== undefined && right !== undefined) return left + right
    }
    return undefined
  }

  const sites = []
  const wrappers = new Set()
  function visit(node) {
    if (ts.isCallExpression(node)) {
      const target = invokeTarget(node.expression)
      if (target) {
        if (target.forwarded) wrappers.add(target.forwarded)
        sites.push(node)
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(file)

  const calls = []
  const dynamic = []
  const forwarders = []
  for (const site of sites) {
    const ref = location(path, source, site.getStart(file))
    const arg = site.arguments[0]
    const command = staticName(arg)
    if (command !== undefined) {
      const method = bridgeMethod(site)
      calls.push({ ...ref, command, ...(method ? { method } : {}) })
    } else {
      const unresolved = { ...ref, expression: arg?.getText(file) ?? '(argument lipsă)' }
      if (wrappers.has(site)) forwarders.push(unresolved)
      else dynamic.push(unresolved)
    }
  }
  return { calls, dynamic, forwarders }
}

export function findInvokeCalls(uiEntries) {
  const result = { calls: [], dynamic: [], forwarders: [] }
  for (const [path, source] of uiEntries) {
    if (!/__TAURI_INTERNALS__|@tauri-apps\/api\/core/.test(source)) continue
    const file = scanInvokeFile(path, source)
    for (const key of Object.keys(result)) result[key].push(...file[key])
  }
  return result
}

// Preserve offsets when blanking comments and strings in the registration
// source. The handler uses module paths and the host shims use host_commands!.
const rustCode = (source, keepStrings = false) => source.replace(
  /\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|(?:br|r)(#*)"[\s\S]*?"\1|"(?:\\[\s\S]|[^"\\])*"|'(?:[^'\\\r\n]|\\.)'/g,
  value => keepStrings && !value.startsWith('/') ? value : value.replace(/[^\r\n]/g, ' '),
)

function rustDefinitions(path, source) {
  const code = rustCode(source)
  const definitions = new Map()
  const command = /#\[\s*tauri::command(?:\s*\([^)]*\))?\s*\]\s*(?:#\[[^\]]*\]\s*)*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+(\w+)\s*\(/g
  for (const match of code.matchAll(command)) definitions.set(match[1], location(path, source, match.index))

  if (/\bmacro_rules!\s*host_commands\b/.test(code) && /#\[\s*tauri::command\s*\]\s*pub\s+async\s+fn\s+\$fn_name\b/.test(code)) {
    for (const invocation of code.matchAll(/\bhost_commands!\s*\{([^}]*)\}/g)) {
      const offset = invocation.index + invocation[0].indexOf('{') + 1
      for (const match of invocation[1].matchAll(/\b(\w+)\s*=>\s*\(/g)) {
        definitions.set(match[1], location(path, source, offset + match.index))
      }
    }
  }
  return definitions
}

function readRegistry(path, read) {
  const source = read(path)
  if (source === undefined) throw new Error('Lipsește registrul Tauri ' + path)
  const code = rustCode(source)
  const handlers = [...code.matchAll(/\.invoke_handler\s*\(\s*tauri::generate_handler!\s*\[([^\]]*)\]\s*\)/g)]
  if (!handlers.length) throw new Error('Lipsește blocul invoke_handler din ' + path)
  const modules = new Map()
  const registry = new Map()
  for (const handler of handlers) {
    const offset = handler.index + handler[0].indexOf('[') + 1
    for (const item of handler[1].matchAll(/[^,]+/g)) {
      const registration = item[0].trim()
      if (!registration) continue
      if (!/^(?:\w+\s*::\s*)*\w+$/.test(registration)) throw new Error('Intrare Tauri neacceptată în ' + path + ': ' + registration)
      const parts = registration.split(/\s*::\s*/)
      const id = parts.pop()
      if (parts[0] === 'crate') parts.shift()
      const module = parts.join('/')
      if (registry.has(id)) throw new Error('Comandă Tauri duplicată în registru: ' + id)
      if (!modules.has(module)) {
        const base = posix.join(posix.dirname(path), module)
        const candidates = module ? [base + '.rs', base + '/mod.rs'] : [path]
        const definitions = new Map()
        for (const file of candidates) {
          const body = read(file)
          if (body !== undefined) {
            for (const [name, ref] of rustDefinitions(file, body)) definitions.set(name, ref)
          }
        }
        modules.set(module, definitions)
      }
      registry.set(id, {
        id,
        registry: location(path, source, offset + item.index + item[0].indexOf(registration)),
        definition: modules.get(module).get(id) ?? null,
      })
    }
  }
  if (!registry.size) throw new Error('Registrul Tauri este gol în ' + path)
  return registry
}

export function buildIpcInventory({ registryPath, read, uiEntries }) {
  const registry = readRegistry(registryPath, read)
  const { calls, dynamic, forwarders } = findInvokeCalls(uiEntries)
  const byId = new Map()
  for (const { command, ...caller } of calls) {
    if (!byId.has(command)) byId.set(command, [])
    byId.get(command).push(caller)
  }
  const rows = []
  const plugins = []
  const unregistered = []
  const unresolvedDefinitions = []
  for (const id of [...byId.keys()].sort()) {
    const callers = byId.get(id)
    const entry = registry.get(id)
    if (id.startsWith('plugin:')) plugins.push({ id, callers })
    else if (!entry) unregistered.push({ id, callers })
    else if (!entry.definition) unresolvedDefinitions.push({ ...entry, callers })
    else rows.push({ ...entry, callers, sources: [callers[0], entry.registry, entry.definition], evidence: [] })
  }
  const unusedRegistered = [...registry.values()].filter(entry => !byId.has(entry.id))
  return { rows, dynamic, forwarders, plugins, unregistered, unresolvedDefinitions, unusedRegistered }
}

function verifiedCase(proof, read) {
  const source = read(proof.path)
  if (source === undefined) return null
  const language = proof.path.endsWith('.rs') ? 'rs' : 'js'
  let normalized = source.replace(/\r\n/g, '\n')
  let anchor = proof
  // The shared matcher recognizes Rust assert_eq! but not plain assert!.
  // Normalize the spelling for the matcher while keeping original line offsets.
  if (language === 'rs' && /^assert!\s*\(/.test(proof.witness)) {
    normalized = normalized.replace(/\bassert!(?=\s*\()/g, 'assert_eq!')
    anchor = { ...proof, witness: proof.witness.replace(/^assert!/, 'assert_eq!') }
  }
  const line = caseLine(normalized, anchor, language)
  return line ? { path: proof.path, line, test: proof.test, scope: proof.scope } : null
}

export function bridgeEvidence(row, { bridgePath, fixture, proof, read, fixturePath }) {
  const witnesses = row.callers.filter(site => {
    const capture = site.path === bridgePath && site.method && fixture?.methods?.[site.method]
    return capture && capture.command === row.id && Object.hasOwn(capture, 'args') && !Object.hasOwn(capture, 'error')
  })
  if (!witnesses.length) return []
  const evidence = verifiedCase(proof, read)
  return evidence ? [{ ...evidence, ...(fixturePath ? { fixture: fixturePath } : {}), methods: [...new Set(witnesses.map(site => site.method))] }] : []
}

const parity = {
  path: crate + '/tests/bridge_parity.rs',
  test: 'the_bridge_invokes_the_command_and_payload_the_fixture_pins',
  exercise: 'let problems = diff_section(\n        &bridge_execution()["methods"],\n        &expected_fixture()["methods"],',
  witness: 'assert!(\n        problems.is_empty(),',
  scope: 'Bridge executat cu IPC simulat. Contractul compară comanda și payloadul metodei cu fixture-ul.',
}
const parityFixture = crate + '/tests/bridge-execution.expected.json'

function wiringProof(id, test, witness, scope) {
  return { ids: [id], path: crate + '/tests/command_wiring.rs', test, exercise: 'let bridge = read("src/desktop-host-bridge.js")', witness, scope }
}

const additionalProofs = [
{
    "ids": [
      "diagnostic_export_save"
    ],
    "path": "teste/contracte/ipc-gaps.test.mjs",
    "test": "diagnostic_export_save sends the ZIP and title as top-level Tauri arguments",
    "exercise": "await bridge.windowControls.saveDiagnosticPack(zip, title)",
    "witness": "assert.deepEqual(calls, [{ command: 'diagnostic_export_save', args: { zip: 'UEsDBA==', title: 'Salvează diagnosticul' } }])",
    "scope": "Bridge-ul real trimite ZIP-ul și titlul ca argumente Tauri de nivel superior și păstrează răspunsul de anulare. Verificare nativă rămasă. Autorizarea apelantului, validarea ZIP-ului, dialogul nativ și scrierea la destinație."
  },
  {
    "ids": [
      "user_browser_agent"
    ],
    "path": "teste/contracte/ipc-gaps.test.mjs",
    "test": "user_browser_agent wraps the complete request and returns the native reply unchanged",
    "exercise": "await bridge.userBrowser.agent(request)",
    "witness": "assert.deepEqual(calls, [{ command: 'user_browser_agent', args: { request: {",
    "scope": "Bridge-ul real trimite cererea completă sub request și păstrează răspunsul nativ de refuz. Verificare nativă rămasă. Autorizarea, izolarea workspace-ului și a filei și execuția în WebView2."
  },
  {
    "ids": [
      "playlist_action"
    ],
    "path": "teste/contracte/ipc-gaps.test.mjs",
    "test": "playlist_action sends the document receipt and a test-ID click with distinct payloads",
    "exercise": "runInNewContext(read('playlist_mode/initialization.js'),",
    "witness": "assert.deepEqual(calls, [\n    { command: 'playlist_action', args: {",
    "scope": "Scriptul real de inițializare trimite recepția documentului și clickul cu data-testid prin comanda IPC exactă. Verificare nativă rămasă. Autorizarea profilului de test, validarea recepției și persistența în jurnal."
  },
  {
    "ids": [
      "playlist_action"
    ],
    "path": "teste/contracte/ipc-gaps.test.mjs",
    "test": "playlist_action is the bootstrap receipt command only in Playlist mode",
    "exercise": "runInNewContext(read('proxy/bootstrap_handoff.js'),",
    "witness": "assert.deepEqual(calls, enabled ? [{ command: 'playlist_action', args: {",
    "scope": "Bootstrap-ul real emite recepția cu comanda IPC exactă numai în modul Playlist. Verificare nativă rămasă. Autorizarea profilului de test, validarea recepției și persistența în jurnal."
  },

  {
    ids: ['secrets_connection_delete'],
    path: crate + '/src/commands/authorities/connections_authority_tests.rs',
    test: 'delete_request_is_a_distinct_strict_instance_command',
    exercise: 'a.invoke("secrets.connectionDelete", &request)',
    witness: 'assert_eq!(a.invoke("secrets.connectionDelete", &request)["error"], "connection_revision_conflict")',
    scope: 'Autoritatea nativă refuză ștergerea la o revizie greșită și păstrează conexiunea.',
  },
  wiringProof('sidecar_request_restart', 'the_sidecar_recovery_is_enumerated_everywhere_and_is_not_a_contract_method',
    "assert!(\n        bridge.contains(\"restartSidecar: (confirmation) => invokeRaw('sidecar_request_restart', typeof confirmation === 'string' ? { confirmation } : {})\")",
    'Contract de cablare. Bridge-ul trimite doar tichetul de confirmare.'),
  wiringProof('menu_run_shell_action', 'the_keyboard_menu_door_is_enumerated_everywhere_and_is_not_a_contract_method',
    "assert!(\n        controls.contains(\n            \"runMenuShellAction: (menuId) => invokeRaw('menu_run_shell_action', { menuId: typeof menuId === 'string' ? menuId : '' })\"",
    'Contract de cablare. Bridge-ul trimite ID-ul acțiunii de meniu.'),
  wiringProof('window_close_gate', 'the_close_question_is_enumerated_everywhere_and_is_not_a_contract_method',
    "assert!(\n        controls.contains(\n            \"closeGate: (signal) => invokeRaw('window_close_gate', { signal: typeof signal === 'string' ? signal : '' })\"",
    'Contract de cablare. Bridge-ul trimite semnalul de închidere ca text.'),
  wiringProof('window_page_heartbeat', 'the_page_heartbeat_is_enumerated_everywhere_and_is_not_a_contract_method',
    "assert!(\n        controls.contains(\n            \"pageHeartbeat: (note) => invokeRaw('window_page_heartbeat', { note: note && typeof note === 'object' && !Array.isArray(note) ? note : {} })\"",
    'Contract de cablare. Bridge-ul trimite doar un obiect mic cu starea paginii.'),
]

function filesUnder(root, directory, extension) {
  let entries
  try {
    entries = readdirSync(join(root, directory), { withFileTypes: true })
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw error
  }
  return entries.flatMap(entry => {
    const path = directory + '/' + entry.name
    if (entry.isDirectory() && !entry.name.startsWith('.') && !['node_modules', '__tests__', '__fixtures__'].includes(entry.name)) {
      return filesUnder(root, path, extension)
    }
    return entry.isFile() && extension.test(entry.name) && !/\.(?:d|spec|test)\.[^.]+$/.test(entry.name) ? [path] : []
  })
}

// Static inventory of the desktop renderer and scripts included by the Tauri
// crate. Exported bridge methods can still be gated at runtime.
export function inventarIpc(root = join(import.meta.dirname, '..')) {
  const read = path => {
    try {
      return readFileSync(join(root, path), 'utf8')
    } catch (error) {
      if (error.code === 'ENOENT') return undefined
      throw error
    }
  }
  const renderer = ['app', 'components', 'hooks', 'lib', 'desktop/studio-static/app']
    .flatMap(directory => filesUnder(root, directory, /\.(?:[cm]?[jt]s|[jt]sx)$/))
  const injected = filesUnder(root, crate + '/src', /\.rs$/).flatMap(path =>
    [...rustCode(read(path) ?? '', true).matchAll(/\binclude_str!\(\s*"([^"]+\.js)"\s*\)/g)]
      .map(match => posix.normalize(posix.join(posix.dirname(path), match[1]))))
  const uiEntries = [...new Set([...renderer, ...injected])].sort()
    .map(path => [path, read(path)]).filter(([, source]) => source !== undefined)
  const inventory = buildIpcInventory({ registryPath: crate + '/src/lib.rs', read, uiEntries })
  const raw = read(parityFixture)
  const fixture = raw === undefined ? undefined : JSON.parse(raw)
  const verified = additionalProofs.map(proof => ({ ids: proof.ids, evidence: verifiedCase(proof, read) }))
  for (const row of inventory.rows) {
    row.evidence = bridgeEvidence(row, { bridgePath, fixture, fixturePath: parityFixture, proof: parity, read })
    for (const { ids, evidence } of verified) {
      if (evidence && ids.includes(row.id)) row.evidence.push(evidence)
    }
  }
  const total = inventory.rows.length
  const covered = inventory.rows.filter(row => row.evidence.length).length
  return { ...inventory, summary: { covered, total, percent: total ? Number((100 * covered / total).toFixed(1)) : null } }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.log(JSON.stringify(inventarIpc(), null, 2))
}
