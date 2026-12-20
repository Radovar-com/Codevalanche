#!/usr/bin/env node
/** Advisory lexical guard. Existing decisions are compared as a per-file multiset,
 * so moving a line does not warn and duplicating a decision does. No exit blocks. */
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

export const DEFAULT_BASE = '9ae39371a6b20e7871fb238a351240736b563892'
export const PLATFORM_LAYERS = new Set([
  'lib/desktop/codevalancheDesktopPlatform.ts',
  'desktop/src-tauri/src/platform.rs',
  'desktop/src-tauri/src/platform/pty.rs',
  'desktop/src-tauri/src/platform/power.rs',
  'desktop/src-tauri/src/platform/power_observation.rs',
  'desktop/src-tauri/src/platform/power_observation_policy.rs',
  'desktop/src-tauri/src/platform/power_observation_windows.rs',
  'desktop/src-tauri/src/platform/power_observation_macos.rs',
  'desktop/native/rust/codevalanche-native-secret-store/src/platform/secrets.rs',
  'desktop/src-tauri/src/platform/contained_process.rs',
  'desktop/src-tauri/src/platform/contained_process_posix.rs',
  'desktop/src-tauri/src/platform/contained_process_gate.rs',
  'desktop/native/rust/engine-host/codevalanche-engine-control/src/platform/contained_spawn.rs',
  'desktop/native/rust/engine-host/codevalanche-engine-control/src/platform/contained_spawn_posix.rs',
  'desktop/native/rust/engine-host/codevalanche-engine-control/src/platform/process_identity.rs',
  'desktop/native/rust/engine-host/codevalanche-engine-host/src/platform/backing_process.rs',
  'desktop/native/rust/engine-host/codevalanche-engine-host/src/platform/backing_process_direct.rs',
  'desktop/native/rust/engine-host/codevalanche-engine-host/src/platform/backing_process_posix.rs',
  'desktop/native/rust/engine-host/codevalanche-engine-host/src/platform/backing_process_test_fixtures.rs',
  'lib/desktop/platform/paths.ts',
  'lib/desktop/platform/commands.ts',
  'lib/desktop/platform/process.ts',
  'lib/desktop/platform/cliDiscovery.ts',
  'lib/desktop/platform/updates.ts',
  'lib/desktop/platform/terminal.ts',
  'lib/desktop/platform/filesystem.ts',
  'lib/desktop/platform/nativeEnvironment.ts',
  'lib/desktop/platform/codevalancheNativeSecretProtector.ts',
  'desktop/native/rust/codevalanche-account-credential-authority/src/platform_secrets.rs',
  'desktop/native/rust/codevalanche-account-credential-authority/src/platform_secrets_linux.rs',
])

const PLATFORM_LAYER_DIRECTORIES = [
  'desktop/src-tauri/src/platform/power/',
  'desktop/native/rust/process-supervisor/src/platform/',
  'desktop/native/rust/codevalanche-cli-discovery/src/platform/',
  'desktop/native/rust/codevalanche-windows-power/src/platform/',
  'desktop/native/rust/pty-host/codevalanche-pty-host/src/platform/',
]
export function isPlatformLayer(file) {
  return PLATFORM_LAYERS.has(file) || PLATFORM_LAYER_DIRECTORIES.some((directory) => file.startsWith(directory))
}

export function sourceKind(file) {
  if (!/^(app|components|lib|desktop)\//.test(file)) return null
  if (/(^|\/)(tests?|[^/]*_tests|__tests__|fixtures|target|vendor|node_modules)(\/|$)/.test(file) || /(?:[._-]tests?|[._-]spec)\.[^.]+$/.test(file)) return null
  if (/(^|\/)(?:tests?|test_[^/]+)\.rs$/.test(file)) return null
  if (/\.(?:ts|tsx|mts)$/.test(file)) return 'TS'
  if (file.endsWith('.rs')) return 'Rust'
  return null
}

// Tooling only: let the TS parser distinguish regex, JSX prose and template
// segments from expression tokens. No type checking or product import is involved.
function maskTypeScriptSource(source, keepStrings, file) {
  let tree = ts.createSourceFile(file || 'source.ts', source, ts.ScriptTarget.Latest, true)
  if (!file && tree.parseDiagnostics.length) {
    const jsx = ts.createSourceFile('source.tsx', source, ts.ScriptTarget.Latest, true)
    if (jsx.parseDiagnostics.length < tree.parseDiagnostics.length) tree = jsx
  }
  const pieces = []
  let offset = 0
  const blank = (text) => text.replace(/[^\r\n]/g, ' ')
  function visit(node) {
    // getChildren exposes JSDoc ASTs; prose must never re-enter the code mask.
    if (ts.isJSDoc(node)) return
    const children = node.getChildren(tree)
    if (children.length) { for (const child of children) visit(child); return }
    const start = node.getStart(tree), end = node.end
    if (start < offset || start === end) return
    pieces.push(blank(source.slice(offset, start)))
    const prose = node.kind === ts.SyntaxKind.JsxText || node.kind === ts.SyntaxKind.JsxTextAllWhiteSpaces
    const literal = ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node)
      || node.kind === ts.SyntaxKind.RegularExpressionLiteral
    pieces.push(prose || (!keepStrings && literal) ? blank(source.slice(start, end)) : source.slice(start, end))
    offset = end
  }
  visit(tree)
  pieces.push(blank(source.slice(offset)))
  return pieces.join('')
}

// Preserve UTF-16 offsets and newlines. This recognizes syntax, not the semantic
// origin of arbitrary aliases or indirect dispatch; malformed source uses parser recovery.
export function maskCommentsAndStrings(source, keepStrings = false, rust = false, file) {
  if (!rust) return maskTypeScriptSource(source, keepStrings, file)
  let result = '', state = 'code', quote = '', blockDepth = 0, rawTerminator = ''
  const templates = []
  for (let i = 0; i < source.length; i++) {
    const c = source[i], n = source[i + 1]
    if (state === 'line') { if (c === '\n') { state = 'code'; result += c } else result += ' '; continue }
    if (state === 'block') {
      if (c === '/' && n === '*') { blockDepth++; result += '  '; i++ }
      else if (c === '*' && n === '/') { blockDepth--; result += '  '; i++; if (!blockDepth) state = 'code' }
      else result += c === '\n' ? c : ' '
      continue
    }
    if (state === 'raw') {
      if (source.startsWith(rawTerminator, i)) {
        result += keepStrings ? rawTerminator : ' '.repeat(rawTerminator.length)
        i += rawTerminator.length - 1
        state = 'code'
      } else result += keepStrings || c === '\n' || c === '\r' ? c : ' '
      continue
    }
    if (state === 'string') {
      if (!keepStrings && quote === '`' && c === '$' && n === '{') { templates.push(1); state = 'code'; result += '  '; i++; continue }
      result += keepStrings || c === '\n' ? c : ' '
      if (c === '\\') { i++; if (i < source.length) result += keepStrings || source[i] === '\n' ? source[i] : ' ' }
      else if (c === quote) state = 'code'
      continue
    }
    if (c === '/' && n === '/') { state = 'line'; result += '  '; i++; continue }
    if (c === '/' && n === '*') { state = 'block'; blockDepth = 1; result += '  '; i++; continue }
    if ((c === 'r' || c === 'b' || c === 'c') && (i === 0 || !/[\w]/.test(source[i - 1]))) {
      const raw = /^(?:br|cr|r)(#*)"/.exec(source.slice(i))
      if (raw) {
        rawTerminator = `"${raw[1]}`
        result += keepStrings ? raw[0] : ' '.repeat(raw[0].length)
        i += raw[0].length - 1
        state = 'raw'
        continue
      }
    }
    if (templates.length) {
      if (c === '{') templates[templates.length - 1]++
      if (c === '}' && --templates[templates.length - 1] === 0) { templates.pop(); state = 'string'; quote = '`'; result += ' '; continue }
      if (c !== '}' && c !== '{') { /* expression token; depth unchanged */ }
    }
    // A Rust lifetime ('a, 'static) is not a quoted character/string.
    if (c === '"' || c === '`' || (c === "'" && (!rust || !/^'[a-zA-Z_]\w*\b(?!')/.test(source.slice(i))))) {
      state = 'string'; quote = c; result += keepStrings ? c : ' '; continue
    }
    result += c
  }
  return result
}

export function scanPlatformDecisions(file, source) {
  const kind = sourceKind(file)
  if (!kind) return []
  const masked = maskCommentsAndStrings(source, false, kind === 'Rust', file)
  const matches = []
  function add(index, signal, fullExpression) {
    const line = source.slice(0, index).split('\n').length
    const lines = source.split('\n')
    const text = lines[line - 1].trim()
    let compared = fullExpression || text
    if (!fullExpression && kind === 'TS') {
      for (let next = line; next < lines.length && /^[\s]*[=!?|&.:]/.test(lines[next]); next++) compared += ` ${lines[next].trim()}`
    }
    if (!matches.some((m) => m.line === line)) matches.push({ file, line, kind, signal, text, fingerprint: compared.replace(/\s+/g, ' ').trim() })
  }
  if (kind === 'TS') {
    const pattern = /\b(?:process\s*(?:\?\.|\.)\s*(?:platform|arch)|(?:os|nodeOs)\s*(?:\?\.|\.)\s*(?:platform|type|arch)|navigator\s*(?:\?\.|\.)\s*(?:platform|userAgent|userAgentData)|Deno\s*\.\s*build\s*\.\s*os)(?![\w$])/g
    for (const m of masked.matchAll(pattern)) add(m.index, 'platform selector')
    for (const m of masked.matchAll(/\b(?:isWindows|isWin32|isMacOS|isMacOs|isMac|isLinux)\b/g)) add(m.index, 'named or injected platform selector')
    const withStrings = maskCommentsAndStrings(source, true, false, file)
    for (const m of withStrings.matchAll(/\bplatform\s*(?:===?|!==?)\s*["'](?:win32|darwin|linux|windows|macos|mac)["']/g)) {
      if (masked.slice(m.index, m.index + 1).trim()) add(m.index, 'injected OS comparison')
    }
    const escapedIdentifier = (name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    for (const imp of withStrings.matchAll(/import\s+(?:\*\s+as\s+)?([\w$]+)\s+from\s*["'](?:node:)?os["']/g)) {
      if (masked.slice(imp.index, imp.index + 6) !== 'import') continue
      for (const m of masked.matchAll(new RegExp(`(?<![\\w$])${escapedIdentifier(imp[1])}\\s*(?:\\?\\.|\\.)\\s*(?:platform|type|arch)(?![\\w$])`, 'g'))) add(m.index, 'node:os namespace selector')
    }
    for (const imp of withStrings.matchAll(/import\s*\{([^}]+)\}\s*from\s*["'](?:node:)?os["']/g)) {
      if (masked.slice(imp.index, imp.index + 6) !== 'import') continue
      for (const item of imp[1].split(',')) {
        const names = item.trim().split(/\s+as\s+/)
        if (!['platform', 'type', 'arch'].includes(names[0])) continue
        const alias = names.at(-1).replace(/[^\w$]/g, '')
        if (!alias) continue
        for (const m of masked.matchAll(new RegExp(`(?<![\\w$])${escapedIdentifier(alias)}\\s*(?:\\?\\.)?\\s*\\(`, 'g'))) add(m.index, `node:os ${names[0]}()`)
      }
    }
  } else {
    const commentsOnly = maskCommentsAndStrings(source, true, true)
    for (const m of commentsOnly.matchAll(/(?:#\s*\[\s*cfg(?:_attr)?\s*\(|\bcfg!\s*\()/g)) {
      if (!masked.slice(m.index, m.index + 1).trim()) continue
      let depth = 1, end = m.index + m[0].length
      for (; end < commentsOnly.length && depth; end++) {
        if (commentsOnly[end] === '(') depth++
        else if (commentsOnly[end] === ')') depth--
      }
      const expression = commentsOnly.slice(m.index, end)
      if (/\b(?:windows|unix)\b|target_(?:os|family|arch|env)\s*=/.test(expression)) add(m.index, 'Rust cfg platform selector', expression)
    }
  }
  return matches.sort((a, b) => a.line - b.line)
}

function git(root, args) {
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  if (result.status !== 0) throw new Error(result.stderr.trim() || `git ${args[0]} failed`)
  return result.stdout
}
export function checkPlatformBoundary(root, base = DEFAULT_BASE) {
  try {
    const resolvedBase = git(root, ['rev-parse', '--verify', `${base}^{commit}`]).trim()
    const files = git(root, ['ls-files', '--cached', '--others', '--exclude-standard', '-z']).split('\0').filter(Boolean)
    const warnings = []
    let scannedFiles = 0
    for (const file of [...new Set(files)].sort()) {
      if (!sourceKind(file) || isPlatformLayer(file)) continue
      const full = path.join(root, file)
      if (!fs.existsSync(full) || !fs.statSync(full).isFile()) continue
      scannedFiles++
      const current = scanPlatformDecisions(file, fs.readFileSync(full, 'utf8'))
      if (!current.length) continue
      const old = spawnSync('git', ['show', `${resolvedBase}:${file}`], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
      const remaining = new Map()
      for (const entry of scanPlatformDecisions(file, old.status === 0 ? old.stdout : '')) remaining.set(entry.fingerprint, (remaining.get(entry.fingerprint) || 0) + 1)
      for (const entry of current) {
        const count = remaining.get(entry.fingerprint) || 0
        if (count > 0) remaining.set(entry.fingerprint, count - 1)
        else { const { fingerprint, ...warning } = entry; warnings.push(warning) }
      }
    }
    return { mode: 'WARNING_ONLY', base: resolvedBase, platformLayers: [...PLATFORM_LAYERS, ...PLATFORM_LAYER_DIRECTORIES], scannedFiles, warnings }
  } catch (error) {
    return { mode: 'WARNING_ONLY', base, warnings: [], diagnostic: `Unable to compare base reference: ${error.message}` }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  const option = (name, fallback) => args.lastIndexOf(name) < 0 ? fallback : args[args.lastIndexOf(name) + 1]
  const report = checkPlatformBoundary(path.resolve(option('--root', process.cwd())), option('--base', DEFAULT_BASE))
  if (args.includes('--json')) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
  else {
    process.stdout.write(`Platform boundary WARNING ONLY; base ${report.base}; ${report.warnings.length} new lexical decision line(s).\n`)
    if (report.diagnostic) process.stdout.write(`WARNING: ${report.diagnostic}\n`)
    for (const warning of report.warnings) process.stdout.write(`WARNING ${warning.file}:${warning.line}: ${warning.text}\n`)
  }
  process.exitCode = 0
}
