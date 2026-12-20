import { existsSync, readFileSync, readdirSync, statSync, globSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { fromMarkdown } from 'mdast-util-from-markdown'
import { readVerificationScripts, VERIFICATION_ENTRY } from '../testing/verification-suites.mjs'

export function documentationFiles(root) {
  const walk = dir => existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const file = path.join(dir, entry.name)
    return entry.isDirectory() ? walk(file) : [path.relative(root, file).split(path.sep).join('/')]
  }) : []
  return walk(path.join(root, 'docs')).sort()
}

function visit(node, fn) {
  fn(node)
  for (const child of node.children ?? []) visit(child, fn)
}

function anchors(markdown) {
  const ids = new Set(), counts = new Map()
  visit(fromMarkdown(markdown), node => {
    if (node.type !== 'heading') return
    let text = ''
    visit(node, part => { if (part.type === 'text' || part.type === 'inlineCode') text += part.value })
    const slug = text.toLowerCase().replace(/[^\p{L}\p{N}\p{M}_\-\s]/gu, '').replace(/\s/gu, '-')
    let candidate = slug, count = counts.get(slug) ?? 0
    while (ids.has(candidate)) candidate = `${slug}-${++count}`
    counts.set(slug, count)
    ids.add(candidate)
  })
  for (const match of markdown.matchAll(/\b(?:id|name)=["']([^"']+)["']/gu)) ids.add(match[1])
  return ids
}

export function checkDocumentation(root) {
  const scripts = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).scripts ?? {}
  const suites = readVerificationScripts(root, scripts)
  const issues = new Map(), anchorCache = new Map()
  let files
  try { files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).split('\0') }
  catch { files = globSync('**/*', { cwd: root, exclude: ['node_modules/**', '.git/**'] }) }
  const basenames = new Set(files.filter(file => existsSync(path.join(root, file))).map(file => path.basename(file)))
  const add = (file, line, kind, target, detail, repair) => {
    const id = createHash('sha256').update(JSON.stringify([file, kind, target])).digest('hex').slice(0, 24)
    if (!issues.has(id)) issues.set(id, { id, file, line, kind, target, message: `${detail}; ${repair}.` })
  }
  const isInside = file => { const relative = path.relative(root, file); return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative) }
  const exists = file => isInside(file) && (/[?*{[]/u.test(file) ? globSync(file).length > 0 : existsSync(file))
  for (const file of documentationFiles(root).filter(file => /\.md$/iu.test(file))) {
    const source = readFileSync(path.join(root, file), 'utf8')
    const commandReferencesAreCurrent = !/^docs\/(?:archive|audits|superpowers)\//u.test(file)
    const tree = fromMarkdown(source), definitions = new Map()
    visit(tree, node => { if (node.type === 'definition') definitions.set(node.identifier.toLowerCase(), node.url) })
    const checkLink = (target, line) => {
      if (/^(?:[a-z][a-z0-9+.-]*:|\/\/)/iu.test(target)) return
      let decoded
      try { decoded = decodeURIComponent(target) } catch {
        add(file, line, 'link', target, `link cu codare invalidă „${target}”`, 'corectează codarea URL'); return
      }
      const [pathname, fragment] = decoded.split('#')
      const resolved = !pathname ? path.join(root, file) : pathname.startsWith('/') ? path.join(root, pathname) : path.resolve(root, path.dirname(file), pathname.split('?')[0])
      if (!exists(resolved)) {
        add(file, line, 'link', target, `link local inexistent „${target}”`, 'înlocuiește ținta cu un fișier existent sau elimină linkul'); return
      }
      if (fragment && /\.md$/iu.test(resolved) && statSync(resolved).isFile()) {
        if (!anchorCache.has(resolved)) anchorCache.set(resolved, anchors(readFileSync(resolved, 'utf8')))
        if (!anchorCache.get(resolved).has(fragment)) add(file, line, 'anchor', target, `ancoră inexistentă „${target}”`, 'corectează ancora după titlul documentului țintă')
      }
    }
    visit(tree, node => {
      if (node.type === 'link' || node.type === 'image') checkLink(node.url, node.position.start.line)
      if (node.type === 'linkReference' || node.type === 'imageReference') {
        const target = definitions.get(node.identifier.toLowerCase())
        if (target) checkLink(target, node.position.start.line)
      }
      if (node.type === 'html') for (const match of node.value.matchAll(/\b(?:href|src)=["']([^"']+)["']/gu)) checkLink(match[1], node.position.start.line)
    })
    source.split(/\r?\n/u).forEach((text, index) => {
      const line = index + 1
      const commands = commandReferencesAreCurrent
        ? text.matchAll(/\bnpm\s+(?:run(?:-script)?\s+)([\w:.-]+)(?:\s+--\s+--suita\s+([\w:.-]+))?/gu)
        : []
      for (const match of commands) {
        const name = match[1]
        if (!Object.hasOwn(scripts, name)) add(file, line, 'npm', name, `comandă npm absentă „${name}”`, 'folosește un script din package.json sau descrie comanda retrasă ca text istoric')
        if (name === VERIFICATION_ENTRY && match[2] && !Object.hasOwn(suites, match[2])) {
          add(file, line, 'npm', match[2], `suită de verificare absentă „${match[2]}”`, 'folosește o suită din catalog')
        }
      }
      // Only explicit repository roots or inline relative filenames are file claims.
      const candidates = [...text.matchAll(/(?<![\w/:.\\-])((?:@\/)?(?:app|components|lib|hooks|styles|scripts|desktop|tests|docs|public|schemas|contracts|data|wiki|\.github)\/[\w./*{}[\]@+-]+\.[\w*{}-]+)(?::\d+(?:-\d+)?)?/gu)].map(m => m[1])
      for (const match of text.matchAll(/`((?:(?:\.\.?\/)+[\w./@*{}[\]-]+|[\w.-]+)\.(?:md|mjs|mts|ts|tsx|json|yaml|yml|sh))(?::\d+)?`/gu)) {
        if (existsSync(path.join(root, match[1])) || (/\.(?:ts|tsx|mjs|mts|cjs|sh)$/u.test(match[1]) && !basenames.has(path.basename(match[1]))) || /(?:AGENTS|CLAUDE|README|package)\./u.test(match[1]) || /^\.\.?\//u.test(match[1])) candidates.push(match[1])
      }
      for (let target of candidates) {
        target = target.replace(/[.,;]+$/u, '')
        const claim = target.replace(/^@\//u, '')
        if (/^desktop\/.*\/target\//u.test(claim) || /^(?:\.\.?\/)*\.next\//u.test(claim)) continue
        const absolute = path.resolve(root, claim), local = path.resolve(root, path.dirname(file), claim)
        if (!exists(absolute) && !exists(local)) add(file, line, 'file', target, `cale de fișier inexistentă „${target}”`, 'corectează calea sau precizează că este un artefact generat ori istoric')
      }
    })
  }
  return [...issues.values()].sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.kind.localeCompare(b.kind))
}

export function exceptionAdditions(previous, next) {
  const known = new Set(previous.map(item => item.id)), seen = new Set()
  return next.filter(item => {
    const added = !known.has(item.id) || seen.has(item.id)
    seen.add(item.id)
    return added
  }).map(item => item.id)
}

export function applyExceptions(issues, exceptions) {
  const known = new Set(exceptions.filter(item => item.reason?.startsWith('ISTORIC:')).map(item => item.id))
  const active = new Set(issues.map(issue => issue.id))
  return { warnings: issues.filter(issue => !known.has(issue.id)), excepted: issues.filter(issue => known.has(issue.id)), stale: exceptions.filter(item => !active.has(item.id)) }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const rootIndex = process.argv.indexOf('--root')
  const root = rootIndex === -1 ? process.cwd() : path.resolve(process.argv[rootIndex + 1])
  const baseline = path.join(root, 'audit/astra116-documentation-exceptions.json')
  const exceptions = existsSync(baseline) ? JSON.parse(readFileSync(baseline, 'utf8')) : []
  const result = applyExceptions(checkDocumentation(root), exceptions)
  try {
    const git = args => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
    const baselinePath = 'audit/astra116-documentation-exceptions.json'
    const revisions = git(['log', '--first-parent', '--reverse', '--format=%H', '--', baselinePath]).trim().split('\n').filter(Boolean)
    let previous, additions = new Set()
    for (const revision of revisions) {
      const current = JSON.parse(git(['show', `${revision}:${baselinePath}`]))
      if (previous) for (const id of exceptionAdditions(previous, current)) additions.add(id)
      previous = current
    }
    if (previous) for (const id of exceptionAdditions(previous, exceptions)) additions.add(id)
    for (const id of additions) if (exceptions.some(item => item.id === id)) console.log(`AVERTISMENT ${baselinePath}:1: excepția „${id}” a fost adăugată sau dublată; păstrează numai excepțiile existente încă necesare.`)
  } catch { /* A standalone documentation fixture may have no Git history. */ }
  for (const issue of result.warnings) console.log(`AVERTISMENT ${issue.file}:${issue.line}: ${issue.message}`)
  for (const issue of result.stale) console.log(`AVERTISMENT ${issue.file}:${issue.line ?? 1}: excepția „${issue.id}” nu mai este necesară; elimină intrarea din lista de excepții.`)
  console.log(`Documentație: ${result.warnings.length} avertismente, ${result.excepted.length} excepții istorice, ${result.stale.length} excepții de eliminat.`)
}
