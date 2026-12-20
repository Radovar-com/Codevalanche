import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'

const lotBytes = 64 * 1024 * 1024

function citesteArbore(repo, revision) {
  const records = execFileSync('git', ['--no-replace-objects', 'ls-tree', '-rlz', revision], {
    cwd: repo, maxBuffer: 32 * 1024 * 1024,
  })
  const paths = new Map()
  return new TextDecoder('utf-8', { fatal: true }).decode(records).split('\0').filter(Boolean).map(record => {
    const tab = record.indexOf('\t')
    const file = record.slice(tab + 1)
    const header = /^(100644|100755) blob ([a-f0-9]+) +(\d+)$/u.exec(record.slice(0, tab))
    if (!header) throw new Error(`Snapshotul nu acceptă obiectul Git ${file}.`)
    const [, mode, oid, sizeText] = header
    const size = Number(sizeText)
    const parts = file.split('/')
    if (!Number.isSafeInteger(size) || parts.some(part => !part || part === '.' || part === '..' || part.toLowerCase() === '.git'
      || part.includes('\\') || (process.platform === 'win32' && /[<>:"|?*\x00-\x1f]|[. ]$|^(?:con|aux|prn|nul|com[0-9]|lpt[0-9])(?:\.|$)/iu.test(part)))) {
      throw new Error(`Cale de snapshot Git neacceptată: ${file}`)
    }
    if (process.platform === 'win32') {
      let prefix = ''
      for (const part of parts) {
        prefix = prefix ? `${prefix}/${part}` : part
        const key = prefix.toLowerCase()
        if (paths.has(key) && paths.get(key) !== prefix) throw new Error(`Coliziune de nume Windows în snapshot: ${file}`)
        paths.set(key, prefix)
      }
    }
    return { file, mode, oid, size }
  })
}

function scrieLot(repo, root, entries, bytes) {
  const objects = execFileSync('git', ['--no-replace-objects', 'cat-file', '--batch'], {
    cwd: repo, input: entries.map(entry => entry.oid).join('\n') + '\n', maxBuffer: bytes,
  })
  let cursor = 0
  for (const { file, mode, oid, size } of entries) {
    const headerEnd = objects.indexOf(10, cursor)
    if (headerEnd < 0 || objects.toString('ascii', cursor, headerEnd) !== `${oid} blob ${size}`) {
      throw new Error(`Blob Git neașteptat pentru ${file}.`)
    }
    const start = headerEnd + 1
    const end = start + size
    if (objects[end] !== 10) throw new Error(`Blob Git incomplet pentru ${file}.`)
    const destination = path.join(root, file)
    mkdirSync(path.dirname(destination), { recursive: true })
    writeFileSync(destination, objects.subarray(start, end), { flag: 'wx' })
    if (mode === '100755') chmodSync(destination, 0o755)
    cursor = end + 1
  }
  if (cursor !== objects.length) throw new Error('Lotul Git conține octeți neașteptați după ultimul blob.')
}

export function materializeGitTree(repo, revision, root) {
  if (!/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/u.test(revision)) throw new Error('Snapshotul cere un SHA Git integral.')
  const entries = citesteArbore(repo, revision)
  mkdirSync(root)
  let lot = []
  let bytes = 0
  let total = 0
  for (const entry of entries) {
    // Header and one newline after the exact blob body, in addition to the body size.
    const frameBytes = entry.size + `${entry.oid} blob ${entry.size}\n\n`.length
    if (lot.length && bytes + frameBytes > lotBytes) {
      scrieLot(repo, root, lot, bytes)
      lot = []
      bytes = 0
    }
    lot.push(entry)
    bytes += frameBytes
    total += entry.size
  }
  if (lot.length) scrieLot(repo, root, lot, bytes)
  return { files: entries.length, bytes: total }
}
