import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { statSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'

const hash = data => createHash('sha256').update(data).digest('hex')

function load(file, version) {
  try {
    const raw = readFileSync(file, 'utf8')
    const body = raw.slice(65)
    if (hash(body) === raw.slice(0,64)) {
      const cache = JSON.parse(body)
      if (cache.version === version && cache.entries) return cache.entries
    }
  } catch { /* Missing or truncated caches are cold starts. */ }
  return Object.create(null)
}

function save(file, version, entries) {
  const temp = file + '.' + randomUUID() + '.tmp'
  try {
    const body = JSON.stringify({ version, entries })
    writeFileSync(temp, hash(body) + '\n' + body, { flag: 'wx' })
    renameSync(temp, file)
  } catch { /* Read-only Git directory or a concurrent writer. */ }
}

// Only cache syntax, never resolutions or verdicts. The file set, aliases,
// package exports and deleted paths must be resolved afresh for every diff.
export function readSources(root, { version, accepts, parse, cache = true }) {
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 1 << 28 })
  const gitDir = path.resolve(root, '.git')
  const file = statSync(gitDir,{throwIfNoEntry:false})?.isDirectory()
    ? path.join(gitDir, 'impact-refs.json')
    : path.resolve(root, git('rev-parse','--git-path','impact-refs.json').trim())
  version += ':' + hash(readFileSync(new URL(import.meta.url)))
  const previous = cache ? load(file, version) : Object.create(null)
  const files = Object.create(null), entries = Object.create(null), paths = new Set()
  let parsed = 0, reused = 0
  for (const name of git('ls-files','-z','--cached','--others','--exclude-standard').split('\0')) {
    if (!name) continue
    paths.add(name)
    if (!accepts(name)) continue
    try {
      // Even Git may miss a same-size edit with restored mtime on Windows.
      const content = readFileSync(path.join(root, name), 'utf8')
      const key = hash(content)
      let refs
      if (previous[name]?.[0] === key) {
        refs = previous[name][1]
        reused++
      } else {
        refs = parse(content, name)
        parsed++
      }
      entries[name] = [key, refs]
      files[name] = refs
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
      // Deleted paths remain resolvable but never executable.
    }
  }
  if (cache && (parsed || reused !== Object.keys(previous).length)) save(file, version, entries)
  return { files, paths: [...paths], cache: { parsed, reused, file } }
}
