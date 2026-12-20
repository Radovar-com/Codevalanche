import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, readdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

export async function inventoryPayload(root) {
  const files = []
  async function walk(relative) {
    const current = path.join(root, relative)
    const stat = await lstat(current)
    if (stat.isSymbolicLink()) throw new Error('payload_link_refused')
    if (stat.isDirectory()) {
      for (const name of (await readdir(current)).sort()) await walk(path.join(relative, name))
    } else {
      if (!stat.isFile()) throw new Error('payload_special_file_refused')
      const hash = createHash('sha256')
      for await (const chunk of createReadStream(current)) hash.update(chunk)
      const name = relative.split(path.sep).join('/')
      const component = name.startsWith('resources/runtime/') ? name.split('/').slice(1, 3).join('/')
        : name.startsWith('resources/app/') ? 'app'
        : name.startsWith('resources/native/') ? 'native' : 'metadata-shell'
      files.push({ path: name, component, sizeBytes: stat.size, sha256: hash.digest('hex') })
    }
  }
  await walk('')
  return files
}

export function comparePayloads(before, after) {
  const empty = () => ({ beforeBytes: 0, afterBytes: 0, unchangedFiles: 0, unchangedBytes: 0,
    changedFiles: 0, addedFiles: 0, removedFiles: 0, downloadBytes: 0 })
  const total = empty(), components = {}, changes = []
  const old = new Map(before.map(f => [f.path, f]))
  const next = new Map(after.map(f => [f.path, f]))
  for (const name of [...new Set([...old.keys(), ...next.keys()])].sort()) {
    const a = old.get(name), b = next.get(name), file = b ?? a
    const group = components[file.component] ??= empty()
    const kind = !a ? 'added' : !b ? 'removed' : a.sha256 === b.sha256 && a.sizeBytes === b.sizeBytes ? 'unchanged' : 'changed'
    for (const row of [total, group]) {
      row.beforeBytes += a?.sizeBytes ?? 0
      row.afterBytes += b?.sizeBytes ?? 0
      row[`${kind}Files`]++
      if (kind === 'unchanged') row.unchangedBytes += b.sizeBytes
      if (kind === 'added' || kind === 'changed') row.downloadBytes += b.sizeBytes
    }
    if (kind !== 'unchanged') changes.push({ path: name, kind, beforeBytes: a?.sizeBytes ?? 0, afterBytes: b?.sizeBytes ?? 0 })
  }
  return { total, components, changes }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const [mode, a, b, out] = process.argv.slice(2)
  if (mode === 'inventory' && a && b) await writeFile(b, `${JSON.stringify(await inventoryPayload(a), null, 2)}\n`)
  else if (mode === 'compare' && a && b && out) {
    const result = comparePayloads(JSON.parse(await readFile(a, 'utf8')), JSON.parse(await readFile(b, 'utf8')))
    await writeFile(out, `${JSON.stringify(result, null, 2)}\n`)
  } else throw new Error('Usage: inventory ROOT OUTPUT | compare BEFORE.json AFTER.json OUTPUT')
}
